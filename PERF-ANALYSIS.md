# 性能分析与优化记录

> 对象：`cloudflare-chat` v7.45.0（Cloudflare Worker + R2，Web / Telegram / 微信三端共用一条 Agent 链路）
> 范围：在不改变任何功能与数据语义的前提下，找出仍然留在关键路径上的重复计算、重复克隆、串行往返与无效传输，并逐项修复。

---

## 一、先看结论：一轮对话的时间花在哪

| 阶段 | 主要成本 | 现状（本次改动前） | 本次处理 |
| :--- | :--- | :--- | :--- |
| 首字前的状态加载 | R2 往返 | 记忆 / 注册表 / 人格 / 进化配置已 `Promise.all` 并行，稳态 1 个 RTT 波次 | 不动（已到位） |
| 每步上游请求 | 模型 prefill + 生成 | 稳定前缀 + 工具 schema 缓存 + 工具输出分摊已做 | 不动（已到位） |
| 每步纯 CPU | 裁剪、请求构建、DSML 扫描 | 单步 < 0.5ms（Node 基准），不是瓶颈 | 微调 DSML 扫描快速排除 |
| 记忆读写（每轮） | 快照克隆 + L2 排序 | 同一份快照被深拷贝 **3 遍**；240 条 L2 每轮重新分词建 Set **2 遍** | 只读共享快照 + 分词集合缓存 + 命中列表复用 |
| 首页 `/` | 每次 152KB HTML 两次 `replaceAll` + 整页重传 | 每次访问都重新拼字符串、无法协商缓存 | 按通道配置缓存渲染 + ETag/304 |
| 管理面 `/evolve` 状态、每日周期 | R2 往返 | 7~14 天日聚合 **串行** GET，再串行读提案 / state | 全部并行，14+ 次串行 RTT → 1 个波次 |
| `/sw.js` | 每次 `replaceAll` 版本号 | 每次重算 | 按版本缓存 + ETag/304 |

**一句话**：这个项目在 R2 往返、前缀缓存、流式批量下发上已经做过很多轮优化（见 `R2-PERFORMANCE.md`），
本次的剩余收益集中在 **重复深拷贝 / 重复分词**（每轮 CPU）、**串行日聚合读取**（管理面延迟）和 **首页无效重传**（首屏带宽）。

---

## 二、本次改动清单

### 1. 首页 HTML 与 Service Worker：渲染缓存 + ETag/304
- 文件：`_worker.js`、`src/constants.js`
- 问题：`HTML_CONTENT` 约 152KB，每次 `GET /` 都做两次全串 `replaceAll` 并分配新字符串；响应既没有
  `Cache-Control` 也没有 `ETag`，浏览器每次刷新都整页重下。
- 改法：
  - 以 `getChannelConfig(env)` 返回的配置对象为缓存键（配置缓存重置时对象身份变化，自动失效），
    缓存渲染后的 HTML 与 ETag（`版本号 + 下拉框内容哈希`）；
  - 命中 `If-None-Match` 直接返回 `304` + 空响应体；
  - `HTML_HEADERS` 增加 `Cache-Control: no-cache`（允许浏览器存副本，但每次带 ETag 回来校验）；
  - `/sw.js` 同理按 PWA 版本号缓存渲染结果并支持 304。
- 收益：缓存命中后首页渲染 0 字符串拷贝；重复访问省掉整页 152KB 传输（Cloudflare 仍会自动压缩首次响应）。
- 验证：`test/perf.test.mjs` 新增「首页 HTML 按通道配置缓存渲染，并支持 ETag 304」「`/sw.js` 渲染结果按版本缓存并支持 ETag 304」。

### 2. 三层记忆读取：共享只读快照，去掉 3 次整份深拷贝
- 文件：`src/memory/store.js`、`src/memory/working.js`、`src/memory/longterm.js`、`src/memory/archive.js`
- 问题：`memoryLoad` 并行调用 `wmGet / ltGet / arGet`，三者各自调 `memSnapshot()` → 各自执行一次
  `cloneSnap()`。而 `cloneSnap` 会把整份统一对象（L1 + L2 最多 240 条 + L3 最多 400 条）全部深拷贝一遍。
  一轮对话等于把同一份快照拷贝 **3 遍**；`ltGet` 末尾还再 `cloneList` 一遍（第 4 遍）。
- 改法：
  - 新增 `memSnapshotRaw()` 返回内部只读快照；`wmGet / ltGet / arGet` 改为读它——
    三者后续都会把用到的层重新归一化成新对象（`normalizeWm` / `dedupeEntries` / `normalizeArchive` 均不修改入参），
    天然与缓存隔离；
  - `ltGet` 直接返回 `dedupeEntries` 产出的新数组，删掉多余的 `cloneList`；
  - 对外 `memSnapshot()` 语义不变（仍返回深拷贝）。
- 收益：每轮记忆加载的对象分配从「3×整份快照 + 1×L2」降到「每层各 1 份」。
- 验证：新增「记忆层读取不共享可变引用：修改返回对象不会污染缓存」。

### 3. L2 长期记忆排序：分词集合缓存 + 同轮命中列表复用
- 文件：`src/memory/longterm.js`、`src/memory/index.js`
- 问题：
  - `rankLongterm` 对每条事实都执行 `new Set(memTokens(fact))`（小写 + 正则切分 + 2-gram 展开 + Set 构建），
    L2 满载 240 条时每轮执行两次（`memoryLoad` 记命中计数一次、`memoryPromptBlock` 渲染一次）；
  - 两次调用输入完全相同（同一批 L2 + 同一句提问），第二次是纯重复排序。
- 改法：
  - `factTokenSet` 有界缓存（上限 600 条，满了整体清空），只缓存纯函数结果，排序口径不变；
  - `memoryLoad` 把按本次提问算出的 L2 命中列表随 bundle 带出（`l2Picked` / `l2Query`），
    `memoryPromptBlock` 在 query 一致时直接复用，不一致或 bundle 来自其他调用方时回退现场排序。
- 收益：基准中 240 条 L2 排序 **1.39ms → 0.12ms**（约 11 倍），每轮少一次完整打分排序。
- 验证：新增「memoryPromptBlock 复用 memoryLoad 的 L2 命中列表，与现场重算结果一致」（含不同 query 回退分支）。

### 4. 自我进化：日聚合与配置读取全部并行
- 文件：`src/evolve/index.js`
- 问题：
  - `loadRecentDays` 逐天 `await` 读日聚合：每日周期 7 次、`/evolve` 状态 14 次，全是串行 RTT；
  - `evolveStatusText` 读完日聚合再串行读 `loadEvolveState`；
  - `runEvolveCycle` / `buildEvolveWeeklyReport` 读完日聚合再串行读提案文件。
- 改法：`loadRecentDays` 改为 `Promise.all`（读次数与返回顺序「今天在前」不变，失败的天仍跳过）；
  status 的「日聚合 + 提案配置 + state」、周期与周报的「日聚合 + 提案」各自 `Promise.all`。
- 收益：`/evolve` 状态从约 16 次串行 R2 GET 降为 1 个并行波次；每日周期少 1 个往返。
- 验证：新增「loadRecentDays 并行读取多天日聚合且保持日期顺序」（断言最大并发 ≥ 7 且顺序正确）。

### 5. 其它小而确定的清理
| 位置 | 改动 | 说明 |
| :--- | :--- | :--- |
| `src/agent/upstream.js` | DSML 增量扫描先做 `indexOf('<', from)` 快速排除 | 普通正文的每个分片不再 `slice` + 正则 |
| `src/channel.js` | `getChannelConfig` 额外构建 `byKey/byId/byName` 三张索引 | `findModelEntry` 由最多 3 次线性扫描变 O(1)；对外 `models/modelMap` 结构不变 |
| `src/rate-limit.js` | 窗口过期时间戳原地压缩 | 旧版每次请求 `filter` 分配新数组，热路径零分配 |
| `src/ui/head.js` | 增加 `preconnect` / `dns-prefetch` 到 `cdn.jsdelivr.net` | 4 个渲染阻塞 CDN 资源提前建连 |
| `scripts/bench-hotpath.mjs` | 新增热点微基准脚本 | `node scripts/bench-hotpath.mjs` 可复现下表数据 |

---

## 三、量化结果（Node 22 本地基准，`scripts/bench-hotpath.mjs`）

| 场景 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 首页 HTML 每次请求 | 2 次全串 `replaceAll`（约 0.37ms）+ 152KB 响应体 | 缓存命中约 0ms；重复访问 304 空体 |
| 240 条 L2 相关性排序（含分词） | 约 1.39 ms/次，每轮 2 次 | 约 0.12 ms/次，每轮 1 次 + 1 次复用 |
| 每轮记忆快照深拷贝 | 3 次整份 `cloneSnap` + 1 次 `cloneList` | 0 次整份拷贝（各层归一化时新建对象） |
| `/evolve` 状态读取 | 14 天日聚合串行 + state 串行 | 三路并行，1 个 RTT 波次 |
| 每日进化周期 | 7 天日聚合串行 → 提案串行 | 日聚合与提案并行 |
| 单步 41 条消息裁剪 / 请求构建 | 0.12 ms / 0.10 ms | 未变（已足够快，不是瓶颈） |

> 绝对毫秒数仅为同机对比；线上主要延迟仍是 R2 RTT 与上游模型生成。本次改动的线上收益主要来自
> **少一次深拷贝/排序**、**管理面少十几个串行 RTT** 和 **首页重复访问零响应体**。

---

## 四、验证

```bash
npm test          # 588 个用例全部通过（新增 10 个性能回归用例）
npm run check     # 版本号 / 语法 / tts-demo / 用例数 全部一致
npm run bench     # 复现第三节基准（scripts/bench-hotpath.mjs）
```

---

## 五、第二轮优化：消息入口去重落盘与前端渲染

第一轮解决的是「每轮重复 CPU / 管理面串行读 / 首页重传」；第二轮聚焦 **每条消息进入 LLM 之前的阻塞写** 与 **浏览器端流式渲染**。

### 1. Telegram / 微信：去重窗口落盘移出关键路径
- 文件：`src/telegram/handler.js`、`src/wechat/handler.js`
- 问题：`markUpdateSeen` / `markWxMsgSeen` 在消息处理**之前** `await` 一次 `storePutChecked`（R2 Class A 写，约 50~150ms）。
  每条消息都要先等这次写完成，才进入 Agent / 上游请求 —— 纯属挡在首字延迟前的固定开销。
- 改法：
  - 内存去重窗口先同步更新（重复投递仍能立刻判重），R2 写入改为按调用顺序串行的后台任务，
    有 `ctx` 时挂 `ctx.waitUntil`，不再等待；
  - `releaseUpdateForRetry` / `releaseWxMsgForRetry`（处理失败释放去重）先等排队中的写入落完，
    再写删除结果，避免旧的 mark 写入后到把 id 又写回去；
  - 微信入站 `context_token` 的落盘同样改为挂 `ctx.waitUntil`（内存缓存已同步更新，后续回复直接命中）；
    没有 `ctx` 时保持原来的等待语义（单测 / 直接调用不变）。
- 收益：Telegram 与微信每条消息在进入 LLM 前各少等 1 次 R2 写往返（微信少 2 次：去重 + token）。
- 验证：新增「TG 去重窗口落盘不阻塞消息处理，写入挂 waitUntil 且重复投递仍能判重」
  「微信去重窗口落盘不阻塞消息处理，重复消息仍判重」（用未释放的 gate 证明 mark 不等待 PUT）。

### 2. 微信冷启动：模型选择与 Agent 开关 / 会话历史并行读取
- 文件：`src/wechat/handler.js`
- 问题：非口令文本消息先 `await storeGet(tg_user_<chatId>)` 读模型选择，之后再并行读
  `agentGetMode` + `tgGetHistory`；冷 isolate 上等于 2 个串行 R2 往返。
- 改法：解析口令后，非口令消息在读取模型选择的同时提前发起 `agentGetMode` / `tgGetHistory`，
  下方原有的 `Promise.all` 直接复用同一批 Promise；口令消息不预取（避免 `/clear` 等路径多打无用 GET）。
- 收益：冷启动首条微信消息少 1 个 R2 往返波次。

### 3. 前端流式渲染：按内容长度自适应节流 + 尾定时器
- 文件：`src/ui/app-send.js`
- 问题：流式期间固定 60ms 重绘一次，每次都 `safeHtml(整段已生成内容)`（`marked.parse` + DOMPurify +
  `innerHTML` 全量替换）。长回答（数千字、几十秒）下这是 O(n²) 的重复解析，手机上明显掉帧。
- 改法：按当前内容长度自适应间隔（≤800 字 60ms → ≤2500 字 100ms → ≤6000 字 150ms → 更长 240ms），
  并加尾定时器保证最后一段增量不会因节流被丢弃（仅在流式进行中补渲染，收尾/出错不会被覆盖）。
- 收益：长回答的流式重绘次数从约每 60ms 一次降到约每 240ms 一次，单次解析量不变但总量约为原来的 1/4；
  短回答体验不变。

### 4. 前端历史渲染：`safeHtml` 结果有界缓存
- 文件：`src/ui/app-core.js`
- 问题：切换会话 / 重绘历史时，每条 AI 消息都会重新 `marked.parse` + DOMPurify + hljs；
  来回切会话会反复解析同一批内容。
- 改法：`safeHtml` 按输入文本缓存渲染结果（上限 60 条，满了整体清空）；
  **流式期间不缓存**（流式时代码块走未高亮快速路径，缓存会让最终渲染丢高亮）。
- 收益：切换会话 / 重复渲染直接命中缓存，长会话切换不再重复解析 Markdown。

### 5. 项目完善
- 新增 `.dev.vars.example`（README 一直引用但仓库里缺失的本地密钥模板）与 `.gitignore`（忽略 `.dev.vars`、`node_modules`、`.wrangler` 等）；
- `package.json` 增加 `npm run bench` 脚本；README 补充基准命令与 `PERF-ANALYSIS.md` 入口；
- 微信 handler 导出 `markWxMsgSeen` / `releaseWxMsgForRetry` 供回归测试直接验证。

---

## 六、后续可选方向（本次未做）

| 方向 | 潜在收益 | 暂不做的原因 |
| :--- | :--- | :--- |
| 首页 CSS/JS 拆分为外链静态资源并长缓存 | 首次访问传输从 152KB 降到 10KB 级 | 现有 UI 回归测试强约束「页面只有一个内联脚本块」且直接断言 `HTML_CONTENT` 内容，拆分需同步改多组测试与 SW 预缓存清单，风险高于收益；当前 ETag/304 已覆盖重复访问 |
| CDN 脚本改 `defer` + 应用初始化延后 | 消除 4 个渲染阻塞请求 | 内联脚本目前依赖同步加载的 `marked/DOMPurify/hljs`，需调整初始化时序，风险高于收益（已加 preconnect 提前建连） |
| 会话切换时增量渲染消息列表 | 超长会话切回不卡顿 | 需引入消息 DOM 复用/虚拟列表；`safeHtml` 缓存已解决大部分解析开销 |
| 记忆快照改为按层分片存储 | 单轮写入体积更小 | 与 v7.20.0「单对象 + 原子 CAS」设计冲突，读写成本互换需实测 |
| `toolDeleteDoc` 去掉删除前强制 LIST | 删除少一次 Class A 操作 | 现有回归测试明确约定「删除前强制核对」，行为变更需产品确认 |
| 首页 `Cache-Control` 加 `max-age` 短期强缓存 | 60 秒内重复访问免 304 往返 | 改环境变量后模型下拉框最长 60 秒不更新，容易造成「改了配置没生效」的困惑，保持 `no-cache` 更稳 |
