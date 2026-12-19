// Web 端 Agent：与 Telegram 共用循环，进度与正文走 SSE（_worker.js 原第 1823-1897 行）

import { SSE_HEADERS } from './constants.js';
import { tgAgentChat, tgAgentResume } from './agent/loop.js';
import { agentLoadResumeState, agentClearResumeState, tgAgentResumeKey } from './agent/resume.js';
import { lastUserText } from './agent/history.js';

// ==================== Web 端 Agent（v6.6.0，v6.9.3 只读权限分域） ====================
// 与 Telegram 共用 tgAgentChat（提供联网搜索、网页抓取、计算、天气、时间及知识库只读检索），
// Web 端对知识库只读（kbReadOnly: true），不暴露写入工具，也不再读取/产生 Web 会话记忆。
// 进度通过 SSE 自定义事件推送：{"agent_progress": "..."} / {"agent_error": "..."}，
// 正文走标准 OpenAI delta 事件，最后 data: [DONE] 结束。
// ctx（Workers 执行上下文）可选：传入后记忆写入挂 waitUntil，不拖住 SSE 收尾
async function handleWebAgent(env, body, ctx) {
  const sid = String(body.session_id || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'default';
  const webChatId = 'web_' + sid;
  const history = Array.isArray(body.messages) ? body.messages : [];
  // v7.53.0：网页端支持断点续做。前端在暂停消息上点「继续执行」会带 resume:true；
  // 手动输入「继续」也按续做处理（与 Telegram / 微信一致），找不到断点时给出明确提示。
  const wantResume = body.resume === true || String(lastUserText(history) || '').trim() === '继续';
  // 专家人格固定「自动」：网页端是公开入口，不做人格选择器，也不读请求体里的 persona ——
  // 每轮由提问内容确定性路由（零额外往返），避免公开页面被传参固定成某个角色。
  const personaId = 'auto';
  // 模型同样收口：默认忽略 body.model、固定走第一个已配置通道，公开入口少一条外部可控参数。
  // 自托管想让网页端模型下拉框在 Agent 模式下生效时设 WEB_AGENT_ALLOW_MODEL=1
  // （仍只认白名单内已配置的模型，非法值由 buildAIRequest 兜底到默认通道）。
  const targetModelId = env.WEB_AGENT_ALLOW_MODEL === '1' ? body.model : null;
  const encoder = new TextEncoder();
  // Web 无 Telegram 上下文：typing 心跳直接 no-op
  const noOpTgApi = () => Promise.resolve({ ok: true });

  // Web 单轮预算：浏览器是长连接，不需要 Telegram 那套 55 秒妥协，但沿用
  // AGENT_TIMEOUT_MS 的 240 秒默认值会让用户对着"思考中"干等 4 分钟。
  // 90 秒足以覆盖绝大多数问题，超时立刻给明确结论。可用 WEB_AGENT_TIMEOUT_MS 覆盖。
  let webBudgetMs = parseInt(env.WEB_AGENT_TIMEOUT_MS || '90000', 10);
  if (!(webBudgetMs >= 10000)) webBudgetMs = 90000;
  if (webBudgetMs > 240000) webBudgetMs = 240000;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj) => {
        try { controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n')); } catch (e) {}
      };
      const done = () => {
        try { controller.enqueue(encoder.encode('data: [DONE]\n\n')); } catch (e) {}
        try { controller.close(); } catch (e) {}
      };
      // 保活心跳：每 15 秒发一个以 ':' 开头的 SSE 注释行
      const ka = setInterval(() => {
        try { controller.enqueue(encoder.encode(': keep-alive ' + Date.now() + '\n\n')); } catch (e) {}
      }, 15000);
      // v7.8.0：正文增量批量下发。
      // 旧版每个 token 都单独 enqueue 一个 SSE 事件，2000 字回答就是 2000 个包 + 2000 次
      // JSON.stringify / UTF-8 编码 / 浏览器解析，手机端会明显掉帧。
      // 现在按「160 字符 或 60ms」聚合，首字仍然立即发出，后续合批推送，前端观感不变但开销降一个量级。
      let bufContent = '';
      let bufReasoning = '';
      let lastFlushAt = 0;
      let sentAnyDelta = false;
      const flushDelta = (force) => {
        if (!bufContent && !bufReasoning) return;
        const now = Date.now();
        const size = bufContent.length + bufReasoning.length;
        if (!force && sentAnyDelta && size < 160 && now - lastFlushAt < 60) return;
        if (bufReasoning) { send({ choices: [{ delta: { reasoning_content: bufReasoning } }] }); bufReasoning = ''; }
        if (bufContent) { send({ choices: [{ delta: { content: bufContent } }] }); bufContent = ''; }
        lastFlushAt = now;
        sentAnyDelta = true;
      };
      const webOpts = {
        maxRuntimeMs: webBudgetMs,
        persona: personaId,
        ctx: ctx || null,
        channel: 'web',
        // v7.53.0：暂停时把断点存到 R2（tg_agent_web_<sid>），网页端也能「继续」续做
        resumeKey: tgAgentResumeKey(webChatId),
        // v6.9.3：Web 端对知识库只读——写入（remember / save_doc / delete_doc）
        // 仅 Telegram / 微信端开放，Web 访客无法污染全局知识库
        kbReadOnly: true,
        // v7.10.0：L1 工作记忆默认不写。L1 按会话（web_<sid>）隔离，不涉及全局知识库，
        // 但公开网页每轮都往 R2 写一次没有收益；需要网页端也保留会话脉络时设 WEB_WORKING_MEMORY=1。
        workingMemory: env.WEB_WORKING_MEMORY === '1',
        onDelta: async (text, kind) => {
          if (kind === 'reasoning') bufReasoning += text;
          else bufContent += text;
          flushDelta(false);
        },
        onReset: async () => { bufContent = ''; bufReasoning = ''; send({ agent_reset: true }); }
      };
      try {
        const onProgress = async (text) => { send({ agent_progress: String(text).slice(0, 500) }); };
        let r = null;
        if (wantResume) {
          const saved = await agentLoadResumeState(env, webChatId).catch(() => null);
          if (saved) {
            r = await tgAgentResume(env, noOpTgApi, webChatId, saved, onProgress, webOpts);
          } else if (body.resume === true) {
            r = { error: '⚠️ 没有可继续的任务（断点可能已过期或已完成），请重新提问。' };
          }
        }
        if (!r) {
          r = await tgAgentChat(env, noOpTgApi, webChatId, targetModelId, history, true, onProgress, webOpts);
          if (r.fallback) r = await tgAgentChat(env, noOpTgApi, webChatId, targetModelId, history, false, onProgress, webOpts);
        }
        // 本轮结束（完成或出错）就清掉断点；暂停时保留给下一次「继续」使用
        if (r && !r.paused) {
          try { await agentClearResumeState(env, webChatId); } catch (e) {}
        }
        // 本轮由哪位专家处理：正文流式推完后进度条会收起，补一条可留存的摘要，
        // 前端把它插到消息顶部（与 Telegram/微信进度条里的角色信息对齐）。
        if (r && r.personaTrace && !r.error) send({ agent_persona: { trace: r.personaTrace, detail: r.personaDetail || null } });
        if (r && r.paused) send({ agent_paused: true });
        if (r.error) {
          send({ agent_error: r.error });
        } else if (r.paused && r.text) {
          // v7.53.0：网页端已支持续做（前端收到 agent_paused 后显示「继续执行」按钮），
          // 暂停文案保持循环侧原文，不再改写成「网页端不支持断点续做」。
          const t = String(r.text);
          for (let i = 0; i < t.length; i += 2000) {
            send({ choices: [{ delta: { content: t.slice(i, i + 2000) } }] });
          }
        } else if (r.streamed) {
          // 正文已经在流式过程中逐字推完了，这里什么都不用补，直接收尾
        } else if (r.text) {
          const t = r.text;
          for (let i = 0; i < t.length; i += 2000) {
            send({ choices: [{ delta: { content: t.slice(i, i + 2000) } }] });
          }
        } else {
          send({ agent_error: 'AI 没有返回有效内容' });
        }
      } catch (e) {
        send({ agent_error: '⚠️ Agent 执行出错：' + (e && e.message ? e.message : String(e)) });
      } finally {
        clearInterval(ka);
        // 把最后不足一批的残留推完，否则回答结尾会少几个字
        try { flushDelta(true); } catch (e) {}
      }
      done();
    }
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

export {
  handleWebAgent,
};
