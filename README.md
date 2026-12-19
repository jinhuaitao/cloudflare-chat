<div align="center">

# ⚡ Cloudflare-Chat `v7.53.0`

**一个 Worker，跑通 Web / Telegram / 微信三端 AI 对话**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jinhuaitao/cloudflare-chat)
![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js)
![Tests](https://img.shields.io/badge/tests-648%20passed-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)

零依赖 · 流式 SSE · PWA 离线 · R2 持久化 · 单 Worker 全栈

</div>

---

## 🧩 一句话架构

```mermaid
flowchart LR
    A["🌐 Web / PWA"] --> C
    B["🤖 Telegram"] --> C
    D["🟢 微信 ClawBot"] --> C
    C["ReAct Agent<br/>19 项零密钥工具"] --> E["模型通道 ×20<br/>多 Key 轮询"]
    C --> F[("R2<br/>记忆 · 知识库 · 进化")]
```

| 模块 | 能力 |
| :--- | :--- |
| 🌐 **三端** | Web/PWA 流式对话（会话搜索 / 重命名 / 导出、消息编辑重发、主题三态、知识库只读预览）、Telegram 私聊群聊、微信 iLink 官方通道；共用同一 Agent 内核 |
| 🛠️ **Agent** | 搜索 / 抓取 / 百科 / GitHub / arXiv / 计算 / 汇率 / 天气 / 记忆 / 知识库，全部免额外 Key |
| 🧭 **专家人格** | 研究 / 编程 / 写作 / 分析 / 运维 / 教学 / 产品 / 审查 / 翻译 / 规划 / 设计 / 通用 |
| 🧠 **三层记忆** | 会话要点 → 长期事实 → 历史归档；单对象 CAS 原子写，冷读只需 1 次 GET |
| 📚 **知识库** | 写入模式、版本快照、指纹去重、标签检索；Web 只读，机器人可写 |
| 🧬 **自我进化** | 观测 → 提案 → 审批 → 灰度 → 回测 → 回滚；只动配置，不改代码 |

---

## 🧭 12 位专家人格

> 默认 `auto`：关键词 + 结构特征确定性打分（零额外往返）；`/agent <id>` 可固定。短追问自动承接，多阶段任务自动接力；网页端固定自动。

| 人格 | id | 擅长 | 工作方式 | 步数 / 上下文 |
| :--- | :--- | :--- | :--- | :---: |
| 🔬 研究员 | `research` | 调研核实 | 多源交叉、区分事实与推断 | 8 / 32K |
| 🧑‍💻 编程工程师 | `coder` | 写代码、排错 | 先定环境、查文档、定位根因 | 7 / 28K |
| ✍️ 写作编辑 | `writer` | 文案润色 | 定读者语气、去 AI 味 | 5 / 20K |
| 📊 数据分析师 | `analyst` | 指标报表 | 先对齐口径、计算走工具 | 6 / 26K |
| 🛠️ 运维排障 | `ops` | 故障定位 | 分层排查、修复可回滚 | 8 / 26K |
| 🎓 学习教练 | `tutor` | 概念讲解 | 直觉→例子→定义→自测 | 6 / 22K |
| 📋 产品经理 | `product` | PRD 需求 | 落到可验收的需求与边界 | 7 / 28K |
| 🧐 代码审查员 | `reviewer` | 审查风险 | 先找会出事的地方、结论分级 | 7 / 30K |
| 🌏 翻译与本地化 | `translator` | 互译校对 | 术语统一、逐段校对 | 5 / 24K |
| 🗓️ 项目规划师 | `planner` | 排期拆解 | 依赖排序、关键路径、风险预案 | 6 / 26K |
| 🎨 体验设计师 | `designer` | 界面交互 | 场景先行、状态完整、可解释 | 6 / 24K |
| 🤖 通用助手 | `general` | 闲聊常识 | 不限制工具，回落项 | 6 / 24K |

---

## 🚀 三步上线

1. **部署**：点上方按钮；或在 Cloudflare 控制台 → Workers & Pages → 连接 Git（构建留空，部署命令 `npx wrangler deploy`）。R2 与每分钟 Cron 已在 `wrangler.toml` 配好。
2. **配模型**：设置 `API_URL_1` · `API_KEY_1` · `MODEL_1=gpt-4o:GPT-4o`（最多 20 组通道；多 Key 逗号分隔，自动轮询与故障切流）。
3. **绑通道**（可选）：微信开启「设置 → 插件 → ClawBot」，网页左下角 ⚙️ 设置 → 「微信 ClawBot」分类扫码绑定；Telegram 配 `TG_BOT_TOKEN` + `TG_WEBHOOK_SECRET` 后访问：
   ```text
   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<你的域名>/tg-webhook&secret_token=<SECRET>
   ```

> 🔒 公开部署请设置 `ACCESS_PASSWORD` 与 `WX_ADMIN_SECRET`：微信绑定需管理员密钥、一次绑定加锁、扫码人自动锁定。

## 🖥️ Web 端体验

- **会话管理**：侧栏实时搜索（标题 + 消息正文，`Ctrl/⌘ + K` 聚焦）、会话重命名（内联编辑）、**消息数与最近时间**、导出当前对话 Markdown / 全部对话 JSON、**导入对话 JSON（校验字段并合并，不覆盖现有会话）**、清空本地对话（二次确认）；多标签页通过 `storage` 事件自动同步会话变更。
- **多模态输入**：回形针选择 / 直接粘贴图片 / 拖拽文件；图片自动压缩（最长边 1280px）后随消息发送给视觉模型，文本文件（`.txt/.md/.csv/.json`/代码等）内容并入消息；用户气泡展示缩略图（点击灯箱放大）与文件标签，编辑重发 / 重新生成 / 失败重试会还原附件；**语音输入**按钮（浏览器支持 Web Speech API 时显示）。
- **断点续做**：Agent 任务超时或步数用尽暂停时，气泡底部出现「继续执行」按钮（或手动发送「继续」），从 R2 断点存档接着做；网页端与 Telegram / 微信行为一致。
- **设置中心**：左侧分类导航 + 右侧面板（通用 / 外观 / 对话数据 / 访问口令 / 微信 ClawBot），微信通道管理（密码门禁、扫码绑定、状态、同步、诊断）已并入设置分类，侧栏设置按钮保留在线角标。
- **消息操作**：用户消息「编辑并重发」、**失败回复一键重试**（Agent 报错 / 断线 / 仅生成部分内容）、Esc 中止生成、发送方式可配置（Enter / Ctrl+Enter）；**移动端回复完成自动收起软键盘**并贴回底部，桌面端保持聚焦输入框；`/` 快速聚焦输入框，移动端头部提供「新对话」快捷按钮。
- **外观与阅读**：主题三态（跟随系统 / 浅色 / 深色，自动跟随系统切换）、外链新标签打开、代码语言名安全转义、图片懒加载、回复图片点击放大；轻量 Toast 结果提示（导出 / 导入 / 清空 / 重命名），不再使用原生 alert；移动端以 `visualViewport` 同步可视高度，软键盘弹出不遮挡输入框。
- **知识库只读面板**：按标题/标签筛选，点击文档预览正文（`GET /api/kb/doc`，剥离 frontmatter、长文截断标注，与列表同一口令策略），预览页支持一键复制正文 Markdown。

## ⚙️ 常用变量

| 变量 | 作用 | 默认 |
| :--- | :--- | :--- |
| `ACCESS_PASSWORD` | Web 访问口令（`X-Access-Token`） | 免密 |
| `TG_BOT_TOKEN` / `TG_WEBHOOK_SECRET` | Telegram 机器人与 webhook 校验 | — |
| `WX_ADMIN_SECRET` | 微信绑定 / 解绑管理员密钥 | 回退 `ACCESS_PASSWORD` |
| `BRAVE_API_KEY` | 官方搜索 API（不填走零密钥多后端） | — |
| `AGENT_MAX_STEPS` / `AGENT_CONTEXT_BUDGET` | 覆盖人格默认预算 | 按人格 |
| `SEARCH_PREVIEW_WAIT_MS` | `web_search` 自动预读最多等待毫秒数（搜索结果先返回，慢页面后台继续预热缓存） | 2500 |
| `EVO_ENABLED` / `EVO_ADMIN_CHAT_ID` | 进化开关与审批管理员 | 开启 / 未配 |
| `RATE_LIMIT_PER_MIN` | 单 IP Web 请求限流 | 60 |
| `API_RETRY_MAX_ATTEMPTS` | 上游 429/限流/5xx 最大尝试次数（自动轮换多 Key 并退避） | 按 Key 数 5~10 |

<details>
<summary>📖 完整配置与性能分析</summary>

- [README.full.md](README.full.md)：环境变量全表、三端指令、知识库链路、进化机制、已知限制
- [R2-PERFORMANCE.md](R2-PERFORMANCE.md)：存储瓶颈、CAS / 单飞 / 缓存优化与量化对比

</details>

## 🧪 本地开发

```bash
cp .dev.vars.example .dev.vars   # 本地密钥
npx wrangler dev                 # http://localhost:8787
npm run verify                   # 一致性检查 + 全量回归
npm test  # 648 个用例
npm run check                    # 版本号 / 语法 / 演示页 / 用例数
npm run bench:cpu                # 每轮 CPU 热路径基准（可选）
npm run build:tts-demo           # 重新生成 TTS 演示页
```

---

<div align="center">

MIT License · Powered by Cloudflare Workers + R2 ✨

</div>
