// Cloudflare-Chat Worker 入口：只做路由分发，业务逻辑在 ./src/ 各模块中。

import { CORS_HEADERS, TEXT_HEADERS, HTML_HEADERS, SSE_HEADERS, PNG_HEADERS,
  MANIFEST_HEADERS, SW_HEADERS, HEALTH_HEADERS } from './src/constants.js';
import { denyUnauthorized } from './src/auth.js';
import { hitRateLimit } from './src/rate-limit.js';
import { getChannelConfig, buildAIRequest, probeChannel } from './src/channel.js';
import { requestUpstream, makeUpstreamError } from './src/upstream-client.js';
import { handleWebAgent } from './src/web-agent.js';
import { handleKbList, handleKbDoc } from './src/kb/api.js';
import { handleTgWebhook } from './src/telegram/handler.js';
import { handleWxWebhook, handleWxApi, handleWxScheduled, maybeWakeWxDaemon } from './src/wechat/handler.js';
import { evolveStatusText, runEvolveScheduled } from './src/evolve/index.js';
import { ICON_B64, getIconBytes } from './src/pwa/icons.js';
import { runImageRequest } from './src/image-task.js';
import { MANIFEST_JSON } from './src/pwa/manifest.js';
import { SW_JS } from './src/pwa/service-worker.js';
import { getPwaVersion } from './src/pwa/version.js';
import { renderIndexHtml } from './src/ui/index.js';

// CORS_ORIGIN 跨域白名单：配置为完整域名列表（多个域名用逗号分隔）后，
// Access-Control-Allow-Origin 只回显名单内的 Origin，
// 名单外的跨站请求拿不到 CORS 头 —— 别的网站即使拿到了泄露的访问令牌，
// 也无法从浏览器直接调用 /api/chat。未配置时保持 *，与旧部署完全兼容。
// 在 fetch 顶层统一改写，覆盖包括 web-agent / auth 等所有子模块的响应。
async function routeRequest(request, env, ctx) {
  // 顶层兜底：任何路由内未捕获的异常都以 JSON 500 返回，
  // 而不是让 Worker 直接崩成 Cloudflare 的 1101 错误页（前端无从显示原因）
  try {
    const url = new URL(request.url);

    // 可选域名所有权验证文件：支持通过环境变量 VERIFY_FILE_PATH / VERIFY_FILE_CONTENT 配置
    if (request.method === 'GET' && env && env.VERIFY_FILE_PATH && url.pathname === env.VERIFY_FILE_PATH) {
      return new Response(String(env.VERIFY_FILE_CONTENT || ''), { headers: TEXT_HEADERS });
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // ================= PWA 路由 =================
    if (request.method === 'GET' && url.pathname === '/manifest.webmanifest') {
      return new Response(MANIFEST_JSON, { headers: MANIFEST_HEADERS });
    }

    if (request.method === 'GET' && url.pathname === '/sw.js') {
      return new Response(SW_JS.replaceAll('{{PWA_VERSION}}', getPwaVersion()), { headers: SW_HEADERS });
    }

    if (request.method === 'GET' && ICON_B64[url.pathname]) {
      const bytes = getIconBytes(url.pathname);
      if (bytes) return new Response(bytes, { headers: PNG_HEADERS });
    }

    // 健康探针：供前端与 Service Worker 判断服务端是否可达。
    // ⚠️ SW 中必须显式放行该路径且绝不缓存，否则探针会被缓存应答 →
    //    永远「探测成功」→ 自动重连逻辑形同虚设。
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return new Response(JSON.stringify({ ok: true, t: Date.now() }), { headers: HEALTH_HEADERS });
    }

    // 微信 ClawBot (iLink) Web 管理与扫码绑定接口（内部由 checkWxAdminAuth 强制校验 WX_ADMIN_SECRET 或 ACCESS_PASSWORD）
    if (url.pathname !== '/wx-webhook') {
      maybeWakeWxDaemon(request, env, ctx);
    }

    if (url.pathname.startsWith('/api/wx/')) {
      return await handleWxApi(request, env, url, ctx);
    }

    // 网页端「📚 知识库」只读清单（面板 UI 在 src/ui/app-kb.js）。
    // 只读：写入入口仍只在 Telegram / 微信 ClawBot，这里不提供任何写操作。
    if (request.method === 'GET' && url.pathname === '/api/kb/list') {
      return await handleKbList(request, env);
    }

    // 网页端知识库正文只读预览（面板点击某篇文档时调用；同样只读、同样口令校验）。
    if (request.method === 'GET' && url.pathname === '/api/kb/doc') {
      return await handleKbDoc(request, env, url);
    }

    // v7.22.0 自我进化只读状态：聚合计数 + 提案清单，不含用户原文与密钥。
    // 与 /api/chat 同一套口令策略：配了 ACCESS_PASSWORD 就要带 X-Access-Token。
    // 审批/回滚只在 Telegram 管理员命令里做，网页端不提供写入口。
    if (request.method === 'GET' && url.pathname === '/api/evolve/status') {
      const denied = denyUnauthorized(env, request);
      if (denied) return denied;
      const text = await evolveStatusText(env);
      return new Response(JSON.stringify({ ok: true, status: text }), { headers: CORS_HEADERS });
    }

    if (request.method === 'POST' && url.pathname === '/api/chat') {
      const denied = denyUnauthorized(env, request);
      if (denied) return denied;

      if (hitRateLimit(request, env)) {
        return new Response(JSON.stringify({ error: "请求过于频繁，请稍后再试", code: "RATE_LIMITED" }), {
          status: 429, headers: CORS_HEADERS,
        });
      }

      try {
        let body;
        try {
          body = await request.json();
        } catch (e) {
          return new Response(JSON.stringify({ error: "无效的请求格式" }), { status: 400, headers: CORS_HEADERS });
        }

        // v7.9.0：messages 缺失时不要直接把 undefined 传下去 —— buildAIRequest 内部会读
        // messagesArray.length，抛 TypeError 后被顶层 catch 变成含义不明的 500
        const safeMessages = Array.isArray(body.messages) ? body.messages : [];
        // v7.52.0：Agent 模式先走轻量探测（只判断是否生图通道），不构建整份 payload。
        // 旧版在这里先 buildAIRequest 映射全部历史消息，随后 handleWebAgent → tgAgentChat
        // 又完整构建一遍，前一份结果直接丢弃。
        if (body.agent === true) {
          const probe = probeChannel(env, body.model);
          if (probe.error) {
            return new Response(JSON.stringify({ error: probe.error }), { status: 500, headers: CORS_HEADERS });
          }
          if (!probe.isImageAPI) return await handleWebAgent(env, body, ctx, request.signal);
        }
        const aiConfig = buildAIRequest(env, body.model, safeMessages, body.agent !== true);
        if (aiConfig.error) {
          return new Response(JSON.stringify({ error: aiConfig.error }), { status: 500, headers: CORS_HEADERS });
        }

        const { isImageAPI } = aiConfig;

        // v6.6.0: Web 端 Agent 模式 —— 复用 Telegram 同一套 ReAct 循环 + 工具链，
        // 进度通过 SSE 事件推送。Web 端对知识库只读（kbReadOnly: true），优先检索知识库文档。
        // （非生图的 Agent 请求已在上面直接分派；这里保留判定以覆盖生图通道直通分支）
        if (body.agent === true && !isImageAPI) {
          return await handleWebAgent(env, body, ctx, request.signal);
        }

        if (!isImageAPI) {
          // v7.46.0：非 Agent 网页对话同样走统一重试层——429/限流/5xx 自动轮换 Key 并退避，
          // 兼容「HTTP 200 返回 {"error":...}」的网关错误体，不再把 429 原样甩给前端。
          const req = await requestUpstream(env, aiConfig, {
            deadline: Date.now() + 90000,
            timeoutMs: 60000,
            handleResponse: async (resp) => {
              const ct = String(resp.headers.get('content-type') || '');
              if (/application\/json/i.test(ct) && !/event-stream/i.test(ct)) {
                const text = await resp.text();
                let j = null;
                try { j = JSON.parse(text); } catch (e) {}
                if (j && j.error && !j.choices && !j.data) throw makeUpstreamError(j.error, resp.status);
                return { text };
              }
              return { resp };
            },
          });
          if (!req.ok) {
            const status = req.status && req.status >= 400 ? req.status : (req.throttled ? 429 : 502);
            const detail = req.bodyText || req.error || '';
            return new Response(JSON.stringify({ error: `API 报错 (${status}):${String(detail).slice(0, 2048)}` }), {
              status,
              headers: CORS_HEADERS,
            });
          }
          const out = req.result;
          if (out && out.resp) return new Response(out.resp.body, { headers: SSE_HEADERS });
          return new Response(out && out.text != null ? out.text : '', { headers: SSE_HEADERS });
        }

        // 生图通道：统一走 runImageRequest（提交 + ModelScope 异步轮询 + 多结构解析）
        const imageResult = await runImageRequest({ cfg: aiConfig, env });
        const imageUrlOrText = imageResult.url
          ? `![生成结果](${imageResult.url})`
          : (imageResult.text || `图片生成失败：${imageResult.error || '未知原因'}`);

        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            const fakeChunk = JSON.stringify({ choices: [{ delta: { content: imageUrlOrText + "\n\n" } }] });
            controller.enqueue(encoder.encode(`data: ${fakeChunk}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          }
        });

        return new Response(stream, { headers: SSE_HEADERS });
      } catch (error) {
        return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: CORS_HEADERS });
      }
    }

    if (request.method === 'GET' && url.pathname === '/') {
      const { models } = getChannelConfig(env);

      const escHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

      let optionsHtml = '';
      for (let i = 0; i < models.length; i++) {
        const item = models[i];
        let displayName = item.name;
        if (!item.original.includes(':')) {
          displayName = item.id.length > 24 ? item.id.substring(0, 22) + '...' : item.id;
        }
        // 同名模型来自不同通道时补主机名 —— 否则下拉框里会出现两个完全一样的选项
        if (item.channelHint) displayName += ' · ' + item.channelHint;
        optionsHtml += `<option value="${escHtml(item.key)}" ${i === 0 ? 'selected' : ''}>${escHtml(displayName)}</option>`;
      }

      if (models.length === 0) {
        optionsHtml = '<option value="" disabled selected>未配置模型，请检查环境变量</option>';
      }

      const page = renderIndexHtml(optionsHtml);
      const htmlHeaders = { ...HTML_HEADERS, 'Cache-Control': 'no-cache', 'ETag': page.etag };
      // v7.52.0：条件请求命中（If-None-Match 与当前 ETag 一致）直接回 304，
      // 重复打开页面不再传输 19 万字符的整页 HTML；模型/版本变化时 ETag 随之变化。
      const inm = request.headers.get('If-None-Match') || '';
      if (inm && inm.split(',').some(t => {
        const v = t.trim();
        return v === page.etag || v === 'W/' + page.etag || v === '*';
      })) {
        return new Response(null, { status: 304, headers: htmlHeaders });
      }
      return new Response(page.html, { headers: htmlHeaders });
    }

    // Telegram Bot Webhook：命令、Agent 对话与回复发送都在该模块内处理
    // ctx 一路传下去：记忆写入等收尾工作挂 waitUntil，不再拖住最终回复
    if (request.method === 'POST' && url.pathname === '/tg-webhook') {
      return await handleTgWebhook(request, env, ctx);
    }

    // 微信 ClawBot (iLink) Webhook：支持第三方 iLink 网关推送消息
    if ((request.method === 'POST' || request.method === 'GET') && url.pathname === '/wx-webhook') {
      return await handleWxWebhook(request, env, url, ctx);
    }

    return new Response('Not Found', { status: 404 });
  } catch (error) {
    return new Response(JSON.stringify({ error: error && error.message ? error.message : String(error) }), { status: 500, headers: CORS_HEADERS });
  }
}

export default {
  async fetch(request, env, ctx) {
    const res = await routeRequest(request, env, ctx);
    if (!env || !env.CORS_ORIGIN) return res;
    if (!res.headers.has('Access-Control-Allow-Origin')) return res;
    const allowed = String(env.CORS_ORIGIN).split(',').map(s => s.trim()).filter(Boolean);
    const origin = request.headers.get('Origin');
    const h = new Headers(res.headers);
    if (origin && allowed.includes(origin)) {
      h.set('Access-Control-Allow-Origin', origin);
      h.set('Vary', 'Origin');
    } else {
      h.delete('Access-Control-Allow-Origin');
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },

  // Cloudflare Cron Triggers：后台自动长轮询微信 ClawBot (iLink) 新消息并回复；
  // v7.22.0 再加每天一次的自我进化周期（runEvolveScheduled 内部按 UTC 日期去重，
  // 其余分钟直接跳过；失败绝不影响微信轮询）。
  async scheduled(event, env, ctx) {
    await handleWxScheduled(event, env, ctx);
    try { await runEvolveScheduled(env, ctx); } catch (e) {}
  },
};
