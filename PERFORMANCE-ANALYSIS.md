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
| Worker 侧 HTML 页面按模型配置缓存 | 首页少一次 150KB 字符串拷贝 | **v7.52.0 已做**（见下节） |

---

## 五、v7.52.0 全链路提速（服务端 + 前端 + 工具）

v7.48~v7.49 已经把 R2 编排与每轮 CPU 压到较低水平（`bench-r2` 稳态冷启动 7 GET / 2.1 RTT，
热轮次 0 操作；`bench-cpu` 每轮固定 CPU 约 2ms）。本轮不再改存储编排，而是沿
「页面加载 → 请求入口 → 流式渲染 → 消息通道 → 工具等待」逐段找剩余可感知延迟。

### 1. 首页 HTML：缓存整页渲染 + ETag/304

**问题**：`GET /` 每次都对 19.6 万字符的整页模板做两次 `replaceAll`，且响应既没有 `ETag`
也没有 `Cache-Control` —— 每次打开页面浏览器都要重新下载整页（压缩后仍约 45KB）。

**改动**（`src/ui/index.js`、`_worker.js`）：
- `renderIndexHtml(optionsHtml)` 按「`APP_VERSION` + 模型下拉串」缓存整页字符串与 ETag；
  命中时直接返回同一对象，0 次大字符串拷贝；
- ETag 由「版本号 + 模型串」的 djb2 哈希派生（不对 19 万字符整页做哈希，避免首次渲染多花 ~1.5ms）；
- 响应带 `Cache-Control: no-cache` + `ETag`，`If-None-Match` 命中（支持 `W/` 前缀与 `*`）直接回 304。

**量化**（`node scripts/bench-cpu.mjs`）：

| 场景 | 改前 | 改后 |
| :--- | :--- | :--- |
| 首页渲染（模型串不变） | 0.37ms / 次（2 次 19.6 万字符 replaceAll） | **0.0002ms**（缓存命中，≈1/1800） |
| 重复访问 `GET /` | 200 + 整页 19.6 万字符 | **304，空响应体**（仅几百字节响应头） |

### 2. Web Agent 请求：先轻量探测再分派，不再重复构建 payload

**问题**：`POST /api/chat` 在分派给 `handleWebAgent` 之前先 `buildAIRequest(env, body.model, safeMessages, …)`
把整段历史消息映射成 payload，只为了读一个 `isImageAPI` 布尔值；随后 `tgAgentChat` 又构建一遍。
`tgAgentChat` 每轮的生图探测同样用 `buildAIRequest` 构建了一份 1 条消息的 payload（仅作探测）。

**改动**（`src/channel.js`、`_worker.js`、`src/agent/loop.js`）：
- `channel.js` 抽出 `resolveChannel`（通道解析与错误文案唯一来源），新增 `probeChannel`：
  只返回 `{ apiUrl, isImageAPI, isModelScope, key, id }`，不构建 payload、不消耗多 Key 轮询位；
- `/api/chat` 的 `agent:true` 请求先 `probeChannel`：非生图直接进 `handleWebAgent`，
  只有生图模型才继续构建完整 `aiConfig` 走生图分支；
- `tgAgentChat` 的生图短路探测改用 `probeChannel`，确认是生图通道后才 `buildAIRequest`。

**量化**：同一份 40 条 × 1000 字历史，`buildAIRequest` 0.0015ms / 次 → `probeChannel` 0.0005ms / 次，
且不再为每次 Agent 请求分配整份 payload 对象（公开入口 messages 上限 40 条 × 2 万字符）。

### 3. 前端流式 Markdown：增量渲染（O(n²) → 接近 O(n)）

**问题**：流式期间每 60~150ms 对累积正文做一次整段 `marked.parse` + `DOMPurify.sanitize`。
一段 1 万字回答按 100 字符一帧推送时，累计送入解析的字符量约是回答长度的 50 倍，
手机端主线程压力明显（v7.49 的自适应节流只是降低频率，没有改变单次成本随正文增长的事实）。

**改动**（`src/ui/app-send.js`）：
- 新增 `findStreamingMarkdownCut(md)`：逐行扫描（跳过围栏代码块内部），返回最后一个
  「围栏之外的空行」之后的字符位置 —— 该位置之前的内容在 append-only 流式输出里不会再变；
- `renderStreamingMarkdown(md)`：稳定块只在首次出现时渲染并缓存 HTML；每次刷新只重新
  解析 `md.slice(cut)` 这一个未完成块。检测到流重置 / 内容回退（重试、`agent_reset`）时清空缓存；
- 收尾仍执行一次整段 `safeHtml(aiContent)`，最终结果与静态渲染逐字节一致；
- `resetStreamedText` / `resetStreamUI` 同步清空增量缓存。

**量化**（确定性模拟，100 字符一帧、约 7.3K 字回答）：送入 Markdown 解析的字符量为
朴素整段重解析的 **4.9%**（约 1/20）；刷新频率与节流策略保持不变。

### 4. 消息通道：少等一个网络往返 + 状态命令并行

- **Telegram 回复**：旧版先 `await deleteMessage(占位消息)` 再 `sendMessage(回复)`，每条回复串行
  等两个 Telegram 往返；现在删除先发不等待，回复紧接着发出（占位消息先删后回，最坏只是极短
  瞬间两条并存）。每条回复少等约 1 个 Telegram RTT。
- **状态类命令**：微信 `/status` 旧版串行 4 次 R2 读取（模式 / 人格 / 记忆统计 / 历史），
  改为 `Promise.all`；微信 `/kb` 与 Telegram `/kb` 的「记忆统计 + 文档列表」同样并行。
  命令响应从 3~4 个 R2 RTT 收敛到 1 个。

### 5. 生图轮询：首个周期拆成四段快查

**问题**：ModelScope 异步任务固定 8 秒轮询一次；3~6 秒就完成的任务也要等满 8 秒才被发现。

**改动**（`src/image-task.js`）：新增 `nextPollDelay(pollIndex, intervalMs)`，默认 8 秒周期拆成
`1.5 + 2.5 + 2 + 2 = 8` 秒四段（比例为 `[0.1875, 0.3125, 0.25, 0.25]`），之后回到 8 秒。
四段之和恰好等于一个完整周期，**之后的轮询点与旧版网格完全重合**，任何时刻都不会比旧版
更晚发现结果；5 分钟窗口只多 3 次轮询（约 40 次 + 1 次提交 = 41 < 免费版 50 次子请求上限）。
配置更小间隔（< 800ms）时直接沿用配置值。

### 6. web_search 预读等待上限：慢页面不拖住搜索结果

**问题**：搜索结果已经拿到，但自动预读前 2 条正文 `await Promise.all(...)` 最长等 4.2 秒；
遇到 403 走阅读器/快照回退的慢站，整次 `web_search` 被拖到 4 秒以上。

**改动**（`src/agent/tools-web.js`）：预读最多阻塞 `SEARCH_PREVIEW_WAIT_MS`（默认 2500ms，可调 200~4200）；
没赶上的抓取**继续在后台跑完并写入页面缓存**（`getOrFetchPageText` 的缓存写入发生在 pending
resolve 之后，与是否被 await 无关），后续 `web_fetch` 或下一轮搜索直接命中。

### 7. 热路径小优化与可复现基准

- **归档检索**（`src/memory/archive.js`）：`rankArchive` 对最多 400 条归档正文的小写副本按原文缓存
  （有界 1000 条），每轮少做 400 次 `toLowerCase`；400 条归档打分 0.38ms → 0.31ms。
- **HTML 正文提取**（`src/agent/tools-web.js`）：块级标签清理合并为一条带反向引用的正则
  （闭标签必须与开标签同名），`meta`/`link` 合并，`h1~h4` 四次扫描合并为一次，空白折叠 4 遍
  收敛到 3 遍；12 万字符 HTML 4.7ms → 4.1ms（约 -13%），现有正文提取用例逐条通过。
- **基准脚本**（`scripts/bench-cpu.mjs`，`npm run bench:cpu`）：与 `scripts/bench-r2.mjs` 互补，
  覆盖每轮/每步 CPU 热路径（记忆加载与提示词渲染、裁剪、payload 序列化、进化计数、归档打分、
  HTML 提取、首页渲染、流式渲染字符量）。

### 8. 验证结果

| 检查 | 结果 |
| :--- | :--- |
| `npm test` | **641 通过 / 0 失败**（原 628 + 新增 13 个回归用例 `test/speed.test.mjs`） |
| `npm run check` | 版本号三处对齐（7.52.0）、全量语法检查、tts-demo 同步、用例数一致，全部通过 |
| `node scripts/bench-r2.mjs` | R2 操作编排与 v7.51.0 持平（本轮无 R2 读写变更） |
| `node scripts/bench-cpu.mjs` | 每轮固定 CPU 约 2.0ms（记忆加载 0.72 + 提示词 0.36 + 系统提示 0.39 + 收尾写入 0.58） |

新增回归用例覆盖：`probeChannel` 与 `buildAIRequest` 错误文案/生图判定同源且不消耗轮询位；
首页渲染缓存对象复用与 ETag 变化、Worker `GET /` 200/304/弱 ETag；流式切分点（围栏内不切、
闭合后可切、未闭合围栏不切）与增量渲染字符量（< 10% 朴素量）；`nextPollDelay` 四段快查
之和等于周期、轮询点不晚于旧版网格、总次数不超子请求上限；搜索预读等待上限（慢页面不拖住、
后台继续）；`rankArchive` 小写缓存结果一致；Telegram 占位删除不阻塞、状态命令并行、
Web Agent 先探测后分派（源码断言）。

### 9. 后续可选方向（本轮未做）

| 方向 | 预期收益 | 暂不做的原因 |
| :--- | :--- | :--- |
| 流式渲染按块复用 DOM 节点（而非整段 innerHTML 替换） | 长回答减少重排、保留滚动位置 | 需要维护块级 DOM diff 与代码高亮/复制按钮事件重绑，改动面大；当前增量解析已消除主要 CPU |
| 记忆三层投影（wmGet/ltGet/arGet）按快照缓存 | 每轮再省约 0.3ms | `ltTouch` 原地更新 hits 会让缓存失效，需要拆出不可变投影与版本号，收益小 |
| 搜索后端跨源并行竞速 | 失败时更快回退 | 会牺牲结果质量排序（Brave 明显好于 Bing），按质量串行是有意取舍 |
| `web_fetch` 直连与回退链更早并发 | 403 页面更快 | 直连失败前的请求是浪费，且 Jina 有速率限制；当前 55% 预算分配已较均衡 |
