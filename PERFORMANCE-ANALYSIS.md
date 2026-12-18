# 性能分析与优化报告（v7.49.0）

> 对象：`cloudflare-chat`（Cloudflare Worker + R2，Web / Telegram / 微信三端共用一条 ReAct Agent 链路）
> 方法：先沿真实请求链路逐层拆解开销，再用内存桶 / 微基准 / 差分测试验证；不改变任何对外行为与数据格式。
> 基线：v7.48.0（617 个用例中的原 608 个全部通过）。

---

## 一、请求链路与开销地图

```text
Web POST /api/chat ─┐
Telegram webhook   ─┼─► 入口解析 / 鉴权 / 限流
微信长轮询/推送     ─┘        │
                             ▼
              ┌── 第一批状态读取（模型 / 开关 / 历史）
              │
              ├── Agent 第二批（记忆快照 / 知识库注册表 / 人格 / 进化配置，可预取）
              │
              ├── 系统提示词（稳定前缀缓存 + 动态尾部：KB 列表 / 三层记忆 / 时间）
              │
              └── ReAct 循环（最多 5~8 步）
                    ├─ buildAIRequest → requestUpstream（SSE 流式）
                    ├─ 解析 tool_calls（DSML 兜底）→ 参数修复
                    ├─ 并发闸门内执行工具（搜索/抓取/计算/记忆/知识库…）
                    └─ 收尾作答 / 断点存档
                             │
                             ▼
              收尾写入（历史 / 断点清理 / L1 工作记忆 / 进化指标）→ waitUntil
```

性能成本可以分成四类：

| 类别 | 主要位置 | 特点 |
| :--- | :--- | :--- |
| **R2 往返** | 记忆单对象、KB 注册表与正文、人格/开关、历史、进化配置 | 每次 30~120ms（跨区域更高），已在 v7.20~v7.47 大量并行化 / 缓存 / 单飞 / CAS |
| **上游 LLM 延迟** | 每步一次流式请求 | 占端到端时间大头，靠前缀缓存、工具白名单、步数与上下文预算控制 |
| **每轮重复 CPU** | 记忆分词/归一化/排序、工具参数解析、KB 正文滑窗检索、人格打分、JSON 序列化 | 单次毫秒级，但**每轮 / 每步都发生**，且随记忆条数、文档体积线性放大 |
| **前端渲染** | 流式正文每 60ms 整段 Markdown 重解析 + DOMPurify 清洗 | 长回答时 O(n²)，移动端主线程压力明显 |

v7.48.0 时前三类里的 R2 编排已经比较紧凑（`node scripts/bench-r2.mjs` 稳态冷启动 7 GET / 2.1 RTT，保存覆盖 0 list / 4 操作），本次重点转向 **每轮重复 CPU** 与 **少量仍串行的关键路径**。

---

## 二、本次识别并修复的瓶颈

### 1. L2 长期记忆每轮被重复分词、重复归一化、重复排序

**问题**：一轮对话里 `memoryLoad` 先 `pickLongterm`（给 `ltTouch` 记命中）排一次序，随后 `memoryPromptBlock` 又 `pickLongterm` 排第二次；`rankLongterm` 每次都对全部 240 条记忆 `memTokens()`（正则切分 + 中文 2-gram）并建 `Set`。同时 `ltGet` 的 `dedupeEntries`、`ltTouch` 还会反复 `memNorm`。按 240 条估算，单轮有近 500 次重复分词。

**改动**（`src/memory/longterm.js`、`layers.js`、`index.js`）：
- 按 `fact` 原文缓存分词集合（上限 1000，满则清空），`rankLongterm` 直接复用；
- `memNorm` 增加有界缓存（超长文本不缓存，避免大字符串占内存）；
- `memoryLoad` 把本轮 L2 挑选结果放进 `bundle.pickedLongterm`，`memoryPromptBlock` 在**同一提问**下直接复用（换提问仍重新排序，行为不变）；
- `ltGet` 返回 `dedupeEntries` 已生成的新对象，不再做第二次全量克隆；
- `memorySearchText` 直接对已加载的 `lt` 排序并 `ltTouch`，不再调用内部会二次 `ltGet` 的 `ltSearch`。

**量化**（240 条 L2，Node 22 微基准）：单次排序 **1.07ms → 0.30ms**；叠加"每轮两次排序变一次 + 分词缓存"，单轮 L2 排序相关 CPU 约 **2.1ms → 0.3ms（约 7×）**。

### 2. 同一份工具参数 JSON 每步被解析 4 次

**问题**：`loop.js` 对每个 `tool_call` 依次在 `toolCallSignature`、回灌的 `assistant.tool_calls`、进度描述 `describeToolCall`、并发闸门内的执行阶段各调用一次 `parseToolArguments`（含修复逻辑）。普通参数感知不强，但 `save_doc` 带整篇正文（可达 20 万字符）时，这 4 次 `JSON.parse` 是实打实的每步 CPU。

**改动**（`src/agent/loop.js`、`src/agent/stability.js`）：
- 每步先统一 `parsedCalls = toolCalls.map(parseToolArguments)`，后续四处共用；
- `toolCallSignature(tc, parsedResult)` 支持传入已解析结果，旧单参调用保持兼容。

**量化**：每个工具调用的参数解析次数 **4 → 1**（新测试用计数型 `JSON.parse` 断言）。

### 3. 上游重试 / 切 Key 时重复序列化整个请求体

**问题**：`requestUpstream` 每次尝试都在 `fetch` 前 `JSON.stringify(cfg.payload)`。多步 Agent 的上下文常有数万字符，429 重试或轮换多 Key 时同一份 payload 会被反复序列化。

**改动**（`src/upstream-client.js`）：进入重试循环前序列化一次，后续所有尝试复用；序列化失败按 `config` 类错误直接返回。

**量化**：2 次尝试的请求体序列化次数 **2 → 1**（新测试断言）。

### 4. 知识库全库正文检索：逐窗全量扫描

**问题**：`kbSearchDocBodyEx` 对每篇文档按 800 字步长、1200 字窗口逐窗 `slice`，并对全部分词做 `indexOf` 计数。20 万字文档 × 十余个分词就是数千次 1200 字扫描；而查询命中稀疏时，绝大多数窗口 `matchedLongTokens === 0`，本来就不可能得分。

**改动**（`src/kb/doc-tools.js`）：先扫描长词出现位置，按步长映射到候选窗口（只评估真正含长词命中的窗口），再按位置升序用**完全相同的打分函数**评估。窗口映射对"长词起点落在前一个窗口末尾 400 字内"的跨窗情形同时标记前窗，并用「同窗口内跳过」保证扫描次数与文档长度线性；纯单字查询没有长词可剪枝，保留原逐窗路径。并列得分仍取最早窗口。

**正确性**：用旧算法参考实现做随机差分测试（500 组随机文档/查询，含中文、英文、单字、跨窗边界、并列分数），**片段与 offset 逐字节一致**。

**量化**（20 万字文档、稀疏命中，Node 22 微基准）：窗口打分阶段 **0.140ms → 0.035ms（约 4×）**。

### 5. 人格路由打分明细重复计算

**问题**：`resolvePersona` 已经对 12 个角色 × 全部关键词打了一次分，`personaRouteDetail`（网页端徽标明细）又调 `explainRoute(text)` 把同样的分再打一遍。

**改动**（`src/agent/personas.js`）：`routePersona` 用 `WeakMap` 把本次 `ranked` 明细挂在裁决对象上，`personaRouteDetail` 优先复用；手工构造的 `route` 无缓存时仍回退现算。不改对外对象结构。

**量化**：选中非通用人格的每一轮少一次完整路由打分（约 150 词 × 12 角色）。

### 6. Telegram 冷启动：占位消息要等第一批 R2 读完才发

**问题**：`handleTgWebhook` 先 `await Promise.all([模型, 开关, 历史])`（冷启动 1 个 R2 RTT），然后才发 typing 与「正在思考」占位消息，再预取第二批。用户看到反馈前白等一个 R2 往返，且这段等待没有和任何网络请求重叠。

**改动**（`src/telegram/handler.js`）：占位消息与 `sendChatAction` 不依赖任何读取结果，提前到第一批读取之前发起，让 Telegram 网络往返与第一批 R2 读取重叠；后续预取与删除占位逻辑不变。

**量化**：冷启动首字前少等约 1 个 R2 RTT（同区域约 30ms，跨区域可达 100ms+）。

### 7. Web 流式长回答：每 60ms 整段重解析 Markdown

**问题**：流式期间 `scheduleUpdateUI` 每 60ms 对累积的 `aiContent` 做一次 `marked.parse` + `DOMPurify.sanitize`，长回答时总成本近似 O(n²)，手机端容易掉帧。

**改动**（`src/ui/app-send.js`）：按当前正文长度自适应节流——≤2K 字符保持 60ms，2K~6K 放宽到 90ms，>6K 放宽到 150ms；收尾 `force=true` 仍立即渲染最终结果。

**量化**：长回答流式阶段整段 Markdown 重解析次数约降到 **1/2.5**，短回答体验不变。

---

## 三、验证结果

| 检查 | 结果 |
| :--- | :--- |
| `npm test` | **617 通过 / 0 失败**（原 608 + 新增 9 个回归用例） |
| `npm run check` | 版本号三处对齐、71 个模块语法检查、tts-demo 同步、用例数一致，全部通过 |
| KB 检索差分测试 | 500 组随机样例与旧算法片段/offset 逐字节一致 |
| `node scripts/bench-r2.mjs` | R2 操作编排与 v7.48.0 持平（无新增 R2 读写） |

新增回归用例覆盖：
- 工具参数只解析一次（计数型 `JSON.parse`）；
- 重试/切 Key 请求体只序列化一次（计数型 `JSON.stringify`）；
- KB 稀疏命中 / 跨窗口边界 / 纯单字查询 / 并列取最早窗口；
- `memoryLoad` 复用 L2 挑选结果且换提问重新排序；
- `memorySearchText` 正常命中 L2；
- Telegram 占位消息先于第一批 R2 读取发起。

---

## 四、后续可选优化（本次未做，附原因）

| 方向 | 预期收益 | 暂不做的原因 |
| :--- | :--- | :--- |
| KB 正文倒排索引（保存时落 token 统计） | 冷检索从 N 篇正文读取降为命中篇读取 | 需要索引一致性、增量更新与体积控制设计，当前 4 秒预算 + 正文缓存已够用 |
| 对话历史按轮分片 | 避免整对象重写 | 读取要 list 分片，读写成本互换，需线上实测 |
| 记忆快照增量写（只写 work 段） | 每轮少克隆/序列化 240 条 L2 + 400 条 L3 | 破坏单对象 CAS 的原子性优势，收益约 0.2~0.5ms/轮，性价比低 |
| 首次新会话的 5 个旧键迁移探测合并 | 新用户冷启动少 5 次 GET（并行 1 RTT） | 旧数据可能存在于任意旧键，合并需写入标记对象，与"读路径零写"约定冲突 |
| 搜索后端并行竞速 | 搜索失败时更快回退 | 会牺牲结果质量排序（Brave/Bing 质量差异明显），当前按质量串行是有意取舍 |
| Worker 侧 HTML 页面按模型配置缓存 | 首页少一次 150KB 字符串拷贝 | 单次开销 <1ms，收益有限 |
