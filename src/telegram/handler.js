// Telegram Webhook：命令、模型选择、群组 @提及与引用回复识别、文件/图片多模态处理、Agent 对话与回复发送
// v7.4.0 增强：
// 1) 原生支持 Telegram 群组（group / supergroup）智能触发：默认仅在被 @提及、回复机器人消息或发送 /命令 时响应；
// 2) 新增私聊管理员专属微信 ClawBot 绑定命令（/wxlogin、/wxstatus、/wxunbind），无需打开网页即可在 Telegram 私聊中安全完成微信扫码绑定。

import { APP_VERSION } from '../constants.js';
import { mapSetBounded, mapGetBounded, parseCommaSeparated, safeEqual, deferOrAwait } from '../utils.js';
import { storeGet, storePut, storePutChecked } from '../store/r2.js';
import { getChannelConfig, buildAIRequest } from '../channel.js';
import { tgTrimHistory, tgGetHistory, tgSaveHistory, tgClearHistory } from '../tg-history.js';
import { agentForgetMemory } from '../agent/memory.js';
import { memoryReport, memoryClearSession, memoryStats } from '../memory/index.js';
import { agentGetMode, agentSetMode, agentGetPersona, agentSetPersona } from '../agent/mode.js';
import {
  PERSONA_COUNT, formatPersonaList, formatPersonaBadge, formatRouteWhy, getPersona, personaById,
  personaCatalogText, personaIdListText, personaFullListText
} from '../agent/personas.js';
import { AGENT_TOOL_COUNT } from '../agent/tools.js';
import { lastUserText } from '../agent/history.js';
import { agentLoadResumeState, agentClearResumeState, tgAgentResumeKey } from '../agent/resume.js';
import { tgAgentChat, tgAgentResume } from '../agent/loop.js';
import { prefetchAgentContext } from '../agent/prefetch.js';
import { readErrorBody } from '../agent/stability.js';
import { toolListDocs, toolSaveDoc, toolReadDoc, toolDeleteDoc } from '../kb/doc-tools.js';
import { autoOrganizeAndSaveKbDoc, deriveFileDocTitle } from '../kb/organize.js';
import { isEvolveAdmin, handleEvolveCommand, evolveKbDoc } from '../evolve/index.js';
import {
  DEFAULT_ILINK_BASE_URL,
  DEFAULT_ILINK_CDN_URL,
  DEFAULT_ILINK_CHANNEL_VERSION,
  normalizeBaseUrl,
  ilinkGetQrCode,
  ilinkGetQrStatus,
  ilinkNotifyStart,
  ilinkNotifyStop,
} from '../wechat/ilink.js';
import {
  getWxCredentials,
  saveWxCredentials,
  clearWxCredentials,
  saveWxCursor,
  kickWxAutoDaemon,
} from '../wechat/handler.js';

// 全局内存缓存（L1 缓存，带 60s TTL）
const tgUserModels = new Map();
const tgUserModelsExp = new Map();
// update_id 去重缓存（L1 内存）：
const seenUpdateIds = new Map();
let warnedNoWebhookSecret = false;

// 缓存机器人自身信息（由 getMe 自动探测或环境变量 TG_BOT_USERNAME 提供）
let cachedBotIdentity = null;
let cachedBotTokenRef = '';

async function getBotIdentity(env, tgApi) {
  const envUser = String((env && env.TG_BOT_USERNAME) || '').replace(/^@/, '').trim().toLowerCase();
  const token = String((env && env.TG_BOT_TOKEN) || '');
  if (cachedBotIdentity && cachedBotTokenRef === token) {
    if (envUser && !cachedBotIdentity.username) cachedBotIdentity.username = envUser;
    return cachedBotIdentity;
  }
  try {
    const res = await tgApi('getMe', {});
    if (res && res.ok) {
      const data = await res.json();
      if (data && data.result) {
        cachedBotIdentity = {
          id: data.result.id || null,
          username: String(data.result.username || envUser || '').toLowerCase()
        };
        cachedBotTokenRef = token;
        return cachedBotIdentity;
      }
    }
  } catch (e) {}
  return { id: null, username: envUser };
}

// ================= update_id 去重（L1 内存 + L2 R2 滚动窗口） =================
const TG_DEDUP_KEY = 'tg_updates_dedup';
const TG_DEDUP_WINDOW_MS = 10 * 60 * 1000;
const TG_DEDUP_MAX = 200;
// 去重窗口的 isolate 级读缓存：旧版每条消息一次 R2 GET + 一次 PUT，
// 连续/批量消息时全是重复往返。TTL 10 秒足以合并连续消息，
// 跨实例去重的最坏退化是 10 秒内漏判一次重复投递（与 R2「读-改-写」
// 本就存在的并发间隙同级），可接受。
const TG_DEDUP_CACHE_TTL_MS = 10000;
let tgDedupCache = null; // { ts, win }
async function loadDedupWindow(env) {
  const now = Date.now();
  if (tgDedupCache && now - tgDedupCache.ts < TG_DEDUP_CACHE_TTL_MS) return tgDedupCache.win;
  let win = [];
  try {
    const raw = await storeGet(env, TG_DEDUP_KEY);
    if (raw) { const p = JSON.parse(raw); if (Array.isArray(p)) win = p; }
  } catch (e) {}
  tgDedupCache = { ts: now, win };
  return win;
}
// 去重窗口的落盘按调用顺序串行（mark / release 共用一条链），但 mark 不再等 PUT 完成：
// 内存窗口同步更新，R2 写入挂到 ctx.waitUntil 后台跑。旧版每条消息在进入 LLM 请求前
// 都要先等一次 R2 写（Class A，约 50~150ms），纯属挡在关键路径上的固定开销。
let tgDedupWriteChain = Promise.resolve();
function persistDedupWindow(env, win, ctx) {
  const body = JSON.stringify(win);
  const task = tgDedupWriteChain.then(() => storePutChecked(env, TG_DEDUP_KEY, body)).catch(() => {});
  tgDedupWriteChain = task;
  if (ctx && typeof ctx.waitUntil === 'function') {
    try { ctx.waitUntil(task); } catch (e) {}
  }
  return task;
}
async function markUpdateSeen(env, uid, ctx) {
  if (uid === undefined || uid === null) return false;
  const now = Date.now();
  if (seenUpdateIds.has(uid)) return true;
  const win = await loadDedupWindow(env);
  const fresh = win.filter(e => e && e.id !== undefined && e.id !== null && now - (e.ts || 0) < TG_DEDUP_WINDOW_MS);
  if (fresh.some(e => e.id === uid)) {
    seenUpdateIds.set(uid, now);
    return true;
  }
  fresh.push({ id: uid, ts: now });
  if (fresh.length > TG_DEDUP_MAX) fresh.splice(0, fresh.length - TG_DEDUP_MAX);
  // 先更新本 isolate 的内存窗口再异步落盘：后续消息立即看到最新窗口
  tgDedupCache = { ts: now, win: fresh };
  seenUpdateIds.set(uid, now);
  for (const [k, t] of seenUpdateIds) { if (now - t > TG_DEDUP_WINDOW_MS) seenUpdateIds.delete(k); }
  persistDedupWindow(env, fresh, ctx);
  return false;
}
async function releaseUpdateForRetry(env, uid) {
  if (uid === undefined || uid === null) return;
  seenUpdateIds.delete(uid);
  try {
    const win = await loadDedupWindow(env);
    const fresh = win.filter(e => !(e && e.id === uid));
    if (fresh.length !== win.length) {
      tgDedupCache = { ts: Date.now(), win: fresh };
      // 等前面排队的写入落完再写删除结果，避免旧的 mark 写入后到把 uid 又写回去
      await tgDedupWriteChain;
      await storePutChecked(env, TG_DEDUP_KEY, JSON.stringify(fresh));
    }
  } catch (e) {}
}

// 从「把 XXX 存进知识库」这类说明里抽出文档标题；抽不出来就用文件名去掉扩展名。
// 标题直接决定知识库里的 slug，所以必须短、不能带换行、不能是空串。
// 命令解析：兼容群组里的 /cmd@botname 写法与命令后带参数。
function parseCommand(t, botUsername) {
  const m = /^(\/[a-zA-Z]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(String(t || '').trim());
  if (!m) return null;
  const targetBot = m[2] ? m[2].toLowerCase() : '';
  if (targetBot && botUsername && targetBot !== botUsername.toLowerCase()) {
    return { cmd: m[1].toLowerCase(), rest: (m[3] || '').trim(), forOtherBot: true };
  }
  return { cmd: m[1].toLowerCase(), rest: (m[3] || '').trim(), forOtherBot: false };
}

// botUser 在 isolate 生命周期内基本不变，@提及正则按用户名缓存，
// 不再每条群消息都重新编译两个 RegExp。
// 注意：带 g 标志的正则复用会携带 lastIndex 状态，
// mentionRe 仅用于 test（去掉 g 规避）；anyAtRe 用于 test + replace，
// 每次使用前显式重置 lastIndex（replace 自身会从 0 开始并复位，只有 test 需要兜底）。
let mentionReCache = { user: '', mentionRe: null, anyAtRe: null };
function getMentionRegexes(botUser) {
  if (mentionReCache.user === botUser && mentionReCache.mentionRe) return mentionReCache;
  const esc = botUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  mentionReCache = {
    user: botUser,
    mentionRe: new RegExp('(?:^|\\s)@' + esc + '(?=\\s|$|[，,。！？!?:：;；])', 'i'),
    anyAtRe: new RegExp('@' + esc + '\\b', 'gi'),
  };
  return mentionReCache;
}

// 判定群组消息是否应当触发机器人响应，并剥离文本中的 @bot_username
function inspectGroupTrigger(msg, botIdentity, replyAllInGroup) {
  const chatType = (msg && msg.chat && msg.chat.type) || 'private';
  const isGroup = chatType === 'group' || chatType === 'supergroup';
  const rawText = typeof msg.text === 'string' ? msg.text : (typeof msg.caption === 'string' ? msg.caption : '');
  const botUser = (botIdentity && botIdentity.username) ? String(botIdentity.username).toLowerCase() : '';
  const botId = (botIdentity && botIdentity.id) || null;

  if (!isGroup) {
    return { shouldHandle: true, isGroup: false, cleanedText: rawText };
  }

  const cmdCheck = parseCommand(rawText, botUser);
  if (cmdCheck) {
    if (cmdCheck.forOtherBot) return { shouldHandle: false, isGroup: true, cleanedText: rawText };
    return { shouldHandle: true, isGroup: true, cleanedText: rawText };
  }

  let mentioned = false;
  let cleaned = rawText;
  if (botUser) {
    const { mentionRe, anyAtRe } = getMentionRegexes(botUser);
    anyAtRe.lastIndex = 0;
    if (mentionRe.test(rawText) || anyAtRe.test(rawText)) {
      mentioned = true;
      cleaned = rawText.replace(anyAtRe, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    }
  }
  const entities = (Array.isArray(msg.entities) ? msg.entities : []).concat(Array.isArray(msg.caption_entities) ? msg.caption_entities : []);
  if (!mentioned && entities.length) {
    for (const ent of entities) {
      if (ent && ent.type === 'text_mention' && ent.user && botId && ent.user.id === botId) {
        mentioned = true;
      } else if (ent && ent.type === 'mention' && !botUser) {
        mentioned = true;
        cleaned = rawText.replace(/@[a-zA-Z0-9_]+/, ' ').trim();
      }
    }
  }

  let repliedToBot = false;
  const rtm = msg && msg.reply_to_message;
  if (rtm && rtm.from) {
    if (botId && rtm.from.id === botId) {
      repliedToBot = true;
    } else if (botUser && rtm.from.username && String(rtm.from.username).toLowerCase() === botUser) {
      repliedToBot = true;
    } else if (!botId && !botUser && rtm.from.is_bot) {
      repliedToBot = true;
    }
  }

  const shouldHandle = !!(replyAllInGroup || mentioned || repliedToBot);
  return { shouldHandle, isGroup: true, cleanedText: cleaned, mentioned, repliedToBot };
}

// 长消息按 3980 字符切分，自动闭合跨分片的 ``` 代码块
function splitTelegramMarkdown(text, maxLength = 3980) {
  const chunks = [];
  let remaining = String(text || '');
  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }
    let sliceLength = maxLength;
    const lastNewline = remaining.lastIndexOf('\n', maxLength);
    if (lastNewline > 3000) {
      sliceLength = lastNewline;
    }
    let chunk = remaining.slice(0, sliceLength);
    remaining = remaining.slice(sliceLength);
    const fences = chunk.match(/```[^\n]*/g);
    if (fences && fences.length % 2 === 1) {
      const lastFence = fences[fences.length - 1];
      const lang = lastFence.slice(3).trim();
      chunk += '\n```';
      remaining = '```' + (lang ? lang : '') + '\n' + remaining.replace(/^\n/, '');
    }
    chunks.push(chunk);
  }
  return chunks;
}

// ================= Telegram 文件直传与图片多模态辅助 =================
const SUPPORTED_DOC_EXT_RE = /\.(md|markdown|txt|csv|tsv|json|jsonl|log|py|js|mjs|ts|tsx|jsx|html|htm|css|xml|yaml|yml|toml|ini|conf|sh|bash|sql|go|rs|java|c|cpp|h)$/i;

async function tgFetchFileBytes(env, fileId, maxBytes, timeoutMs) {
  const metaRes = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`, {
    signal: AbortSignal.timeout(timeoutMs || 15000)
  });
  if (!metaRes.ok) throw new Error('获取文件信息失败 (HTTP ' + metaRes.status + ')');
  const meta = await metaRes.json();
  const filePath = meta && meta.result && meta.result.file_path;
  if (!filePath) throw new Error('Telegram 未返回有效文件路径');
  if (meta.result.file_size && maxBytes && meta.result.file_size > maxBytes) {
    throw new Error('文件体积超过上限（最大支持 ' + Math.round(maxBytes / 1024) + ' KB）');
  }
  const fileRes = await fetch(`https://api.telegram.org/file/bot${env.TG_BOT_TOKEN}/${filePath}`, {
    signal: AbortSignal.timeout(timeoutMs || 15000)
  });
  if (!fileRes.ok) throw new Error('下载文件失败 (HTTP ' + fileRes.status + ')');
  const buf = await fileRes.arrayBuffer();
  if (maxBytes && buf.byteLength > maxBytes) {
    throw new Error('文件体积超过上限（最大支持 ' + Math.round(maxBytes / 1024) + ' KB）');
  }
  return new Uint8Array(buf);
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function handleTgWebhook(request, env, ctx) {
  if (env.TG_WEBHOOK_SECRET) {
    const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!safeEqual(got, env.TG_WEBHOOK_SECRET)) {
      return new Response('Forbidden', { status: 403 });
    }
  } else if (env.TG_BOT_TOKEN && !warnedNoWebhookSecret) {
    warnedNoWebhookSecret = true;
    console.log('⚠️ [cloudflare-chat] 未配置 TG_WEBHOOK_SECRET，/tg-webhook 处于开放状态；强烈建议配置 secret_token 并用 setWebhook 重新绑定，同时可配 TG_ALLOWED_CHAT_IDS 白名单只允许自己的聊天。');
  }

  try {
    const update = await request.json();
    if (!env.TG_BOT_TOKEN) return new Response('OK', { status: 200 });

    let tgApiTimeoutMs = parseInt(env.TG_API_TIMEOUT_MS || '15000', 10);
    if (!(tgApiTimeoutMs > 0)) tgApiTimeoutMs = 15000;
    const tgApi = (method, body) => fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(tgApiTimeoutMs)
    });

    async function processTelegramUpdate(env, update, tgApi) {
      let pendingCleanup = null;
      try {
        const { models: modelObjList } = getChannelConfig(env);
        if (modelObjList.length === 0) return;

        const allowedChatIds = parseCommaSeparated(env.TG_ALLOWED_CHAT_IDS);
        const isChatAllowed = (cid) => !allowedChatIds.length || allowedChatIds.indexOf(String(cid)) !== -1;

        if (update.callback_query) {
          const cb = update.callback_query;
          const chatId = cb.message && cb.message.chat ? cb.message.chat.id : undefined;
          if (chatId === undefined || !isChatAllowed(chatId)) {
            try { await tgApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {}); } catch (e) {}
            return;
          }
          const data = cb.data;

          if (data.startsWith('M:')) {
            const index = parseInt(data.substring(2), 10);
            if (modelObjList[index]) {
              const selected = modelObjList[index];
              mapSetBounded(tgUserModels, chatId, selected.key, undefined, tgUserModelsExp);
              await storePut(env, `tg_user_${chatId}`, selected.key);

              const safeModelName = String(selected.name || selected.id).replace(/`/g, "'");
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: `✅ **已切换模型为:** \n\`${safeModelName}\``,
                parse_mode: "Markdown"
              }).catch(() => {});
            }
          }

          await tgApi('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
          return;
        }

        const msg = update.message;
        if (!msg || !msg.chat) return;
        const chatId = msg.chat.id;
        if (!isChatAllowed(chatId)) return;

        // v7.3.0：群组（group / supergroup）智能触发检测与 @bot_username 剥离
        const chatType = msg.chat.type || 'private';
        const isGroupChat = chatType === 'group' || chatType === 'supergroup';
        let botIdentity = null;
        if (isGroupChat) {
          botIdentity = await getBotIdentity(env, tgApi);
        }
        const groupInfo = inspectGroupTrigger(msg, botIdentity, env.TG_GROUP_REPLY_ALL === '1');
        if (!groupInfo.shouldHandle) return;

        // 群内回复默认带上 reply_to_message_id，清晰指示回复哪位群友
        const replyExtra = isGroupChat && msg.message_id
          ? { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }
          : {};

        // 提取消息内容：支持纯文本、文本文档直传（.md/.txt/.csv/.json/代码）、图片（Vision 多模态）
        let userText = typeof msg.text === 'string' ? groupInfo.cleanedText : '';
        const cleanedCaption = typeof msg.caption === 'string' ? groupInfo.cleanedText : '';
        let multimodalContent = null;
        let historyUserText = userText;

        // 群聊里只发了一个 "@bot" 而没有任何问题文字、图片或文件时，给出友好引导
        if (isGroupChat && !userText && !msg.document && !(Array.isArray(msg.photo) && msg.photo.length > 0)) {
          await tgApi('sendMessage', {
            chat_id: chatId,
            text: '👋 我在！请在 @我 后面直接输入你的问题（或直接回复我的消息继续追问），也可以发送 /help 查看全部功能。',
            ...replyExtra
          });
          return;
        }

        if (!userText && msg.document) {
          const doc = msg.document;
          const fileName = String(doc.file_name || 'document.txt');
          const mime = String(doc.mime_type || '');
          const isTextDoc = mime.startsWith('text/') || /json|xml|javascript|csv|yaml/i.test(mime) || SUPPORTED_DOC_EXT_RE.test(fileName);
          if (!isTextDoc) {
            await tgApi('sendMessage', {
              chat_id: chatId,
              text: '⚠️ 暂仅支持文本类文档（如 .md / .txt / .csv / .json / 代码文件），当前文件类型：' + (mime || fileName),
              ...replyExtra
            });
            return;
          }
          try {
            const bytes = await tgFetchFileBytes(env, doc.file_id, 512 * 1024, tgApiTimeoutMs);
            const rawText = new TextDecoder('utf-8').decode(bytes);
            const caption = cleanedCaption.trim();
            // v7.11.0：只要用户说了「存/入库/保存/知识库」，就先把全文确定性入库，
            // 不再赌模型会不会记得调用 save_doc。入库用全文，但塞进上下文的只截前 2 万字符——
            // 旧版把 6 万字符整段塞进 user 消息，一步就吃掉大半上下文预算，
            // 后面的工具调用必然触发压缩，前面读到的内容反而被折叠掉。
            const wantSave = /(入库|存进|存入|保存|收藏|知识库)/.test(caption);
            let saveNote = '';
            if (wantSave) {
              const docTitle = deriveFileDocTitle(caption, fileName);
              const saveRes = await toolSaveDoc(env, chatId, {
                title: docTitle,
                content: rawText,
                source: 'telegram_file:' + fileName,
                tags: '文件上传'
              });
              saveNote = '\n\n【系统提示】该文件已尝试存入知识库：' + saveRes
                + '。全文已按标题《' + docTitle + '》入库，需要细节时直接用 read_doc 读取，不要重复调用 save_doc。';
            }
            const inlineLimit = wantSave ? 20000 : 60000;
            const docText = rawText.length > inlineLimit
              ? rawText.slice(0, inlineLimit) + '\n\n…（文件较长，已截取前 ' + inlineLimit + ' 字符）'
              : rawText;
            const captionForModel = caption || '请阅读并总结这份文档的核心内容。';
            userText = `【上传文件：《${fileName}》】\n用户说明：${captionForModel}\n\n文件内容如下：\n\`\`\`\n${docText}\n\`\`\`${saveNote}`;
            historyUserText = `【上传文件：《${fileName}》】${captionForModel}`;
          } catch (e) {
            await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 读取上传文件失败：' + (e && e.message ? e.message : String(e)), ...replyExtra });
            return;
          }
        } else if (!userText && Array.isArray(msg.photo) && msg.photo.length > 0) {
          try {
            const candidates = msg.photo.filter(p => !p.file_size || p.file_size <= 1024 * 1024);
            const picked = candidates.length ? candidates[candidates.length - 1] : msg.photo[msg.photo.length - 1];
            const bytes = await tgFetchFileBytes(env, picked.file_id, 2 * 1024 * 1024, tgApiTimeoutMs);
            const dataUrl = 'data:image/jpeg;base64,' + uint8ToBase64(bytes);
            const caption = cleanedCaption.trim() || '请详细查看并分析这张图片的内容。';
            userText = caption;
            historyUserText = '[图片] ' + caption;
            multimodalContent = [
              { type: 'text', text: caption },
              { type: 'image_url', image_url: { url: dataUrl } }
            ];
          } catch (e) {
            await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 读取图片失败：' + (e && e.message ? e.message : String(e)), ...replyExtra });
            return;
          }
        }

        if (userText) {
          const cmd = !multimodalContent ? parseCommand(userText, botIdentity && botIdentity.username) : null;
          if (cmd && cmd.forOtherBot) return;

          // ===== 新增：Telegram 私聊安全管理微信 ClawBot（/wxstatus, /wxlogin, /wxunbind） =====
          if (cmd && (cmd.cmd === '/wxstatus' || cmd.cmd === '/wxlogin' || cmd.cmd === '/wxunbind')) {
            if (isGroupChat) {
              await tgApi('sendMessage', { chat_id: chatId, text: '🔒 为保护你的微信账号隐私，请在与我的【私聊】窗口中使用微信 ClawBot 绑定命令。', ...replyExtra });
              return;
            }
            const chanVer = String((env && env.WX_CHANNEL_VERSION) || DEFAULT_ILINK_CHANNEL_VERSION).trim();
            const defaultBase = normalizeBaseUrl((env && env.WX_BASE_URL) || DEFAULT_ILINK_BASE_URL);

            if (cmd.cmd === '/wxstatus') {
              const creds = await getWxCredentials(env, true);
              if (creds && creds.bot_token && !creds.expired) {
                await tgApi('sendMessage', {
                  chat_id: chatId,
                  text: `🟢 微信 ClawBot 状态：已连接（已加锁保护）\n`
                    + `• 机器人 ID：${creds.ilink_bot_id || '-'}\n`
                    + `• 唯一绑定微信用户：${creds.ilink_user_id || '-'}\n`
                    + `• 来源：${creds.source === 'env' ? '环境变量 WX_BOT_TOKEN' : 'R2 扫码持久化'}\n`
                    + `• 如需解绑重绑，请发 /wxunbind`,
                  ...replyExtra
                });
              } else if (creds && creds.expired) {
                await tgApi('sendMessage', { chat_id: chatId, text: `⚠️ 微信 ClawBot 会话已过期 (ret=-14)，请发送 /wxlogin 重新扫码绑定。`, ...replyExtra });
              } else {
                await tgApi('sendMessage', { chat_id: chatId, text: `⚪ 微信 ClawBot 尚未绑定。发送 /wxlogin 即可在私聊中获取专属绑定二维码。`, ...replyExtra });
              }
              return;
            }

            if (cmd.cmd === '/wxunbind') {
              const creds = await getWxCredentials(env, true);
              if (creds && creds.source === 'env') {
                await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 当前通过环境变量 WX_BOT_TOKEN 固定绑定，请在 Cloudflare 控制台移除该变量。', ...replyExtra });
                return;
              }
              if (creds && creds.bot_token) {
                await ilinkNotifyStop(creds.baseurl, creds.bot_token, chanVer, 5000);
              }
              await clearWxCredentials(env);
              await tgApi('sendMessage', { chat_id: chatId, text: '✅ 已解绑并清除微信 ClawBot 登录凭证。如需重新绑定请发 /wxlogin。', ...replyExtra });
              return;
            }

            if (cmd.cmd === '/wxlogin') {
              const existing = await getWxCredentials(env, true);
              if (existing && existing.bot_token && !existing.expired) {
                await tgApi('sendMessage', {
                  chat_id: chatId,
                  text: `🔒 当前已绑定微信账号（${existing.ilink_user_id || existing.ilink_bot_id}）。为防误覆盖，请先发送 /wxunbind 解绑后再执行 /wxlogin。`,
                  ...replyExtra
                });
                return;
              }
              try {
                const qrData = await ilinkGetQrCode(defaultBase, chanVer, 12000);
                if (!qrData || !qrData.qrcode) {
                  await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 获取微信二维码失败，请稍后重试。', ...replyExtra });
                  return;
                }
                const qrUrl = qrData.qrcode_img_content || '';
                const statusMsgRes = await tgApi('sendMessage', {
                  chat_id: chatId,
                  text: `📱 请在 45 秒内打开下方官方链接并用手机微信扫码确认连接：\n${qrUrl}\n\n⏳ 正在等待你扫码确认…`,
                  ...replyExtra
                });
                let statusMsgId = null;
                if (statusMsgRes && statusMsgRes.ok) {
                  try { const d = await statusMsgRes.json(); statusMsgId = d && d.result && d.result.message_id; } catch (e) {}
                }
                const deadline = Date.now() + 50000;
                let pollBase = defaultBase;
                while (Date.now() < deadline) {
                  await new Promise(r => setTimeout(r, 2000));
                  const st = await ilinkGetQrStatus(pollBase, qrData.qrcode, chanVer, 6000);
                  if (st && st.redirect_baseurl) {
                    pollBase = st.redirect_baseurl;
                  }
                  if (st && st.status === 'confirmed' && st.bot_token) {
                    const newCreds = {
                      bot_token: st.bot_token,
                      ilink_bot_id: st.ilink_bot_id || 'wx_bot',
                      ilink_user_id: st.ilink_user_id || '',
                      baseurl: normalizeBaseUrl(st.redirect_baseurl || st.baseurl || pollBase || defaultBase),
                      cdn_url: String((env && env.WX_CDN_BASE_URL) || DEFAULT_ILINK_CDN_URL).trim(),
                      expired: false,
                      errmsg: '',
                      updated_at: new Date().toISOString(),
                    };
                    await saveWxCredentials(env, newCreds);
                    newCreds.relay_origin = new URL(request.url).origin;
                    await saveWxCredentials(env, newCreds);
                    await saveWxCursor(env, newCreds.ilink_bot_id, '');
                    await ilinkNotifyStart(newCreds.baseurl, newCreds.bot_token, chanVer, 6000);
                    kickWxAutoDaemon(env, null, newCreds.relay_origin);
                    const okText = `🎉 微信 ClawBot 绑定成功并已自动加锁！\n• 机器人 ID：${newCreds.ilink_bot_id}\n• 唯一授权微信用户：${newCreds.ilink_user_id}\n现在可以直接在手机微信 ClawBot 中与我对话了。`;
                    if (statusMsgId) {
                      await tgApi('editMessageText', { chat_id: chatId, message_id: statusMsgId, text: okText }).catch(() => {});
                    } else {
                      await tgApi('sendMessage', { chat_id: chatId, text: okText, ...replyExtra });
                    }
                    return;
                  } else if (st && st.status === 'expired') {
                    break;
                  }
                }
                const timeoutText = '⌛ 扫码等待窗口已结束。如尚未完成确认，请重新发送 /wxlogin 获取新二维码。';
                if (statusMsgId) {
                  await tgApi('editMessageText', { chat_id: chatId, message_id: statusMsgId, text: timeoutText }).catch(() => {});
                } else {
                  await tgApi('sendMessage', { chat_id: chatId, text: timeoutText, ...replyExtra });
                }
              } catch (e) {
                await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 微信扫码绑定异常：' + (e && e.message ? e.message : String(e)), ...replyExtra });
              }
              return;
            }
          }

          if (cmd && (cmd.cmd === '/start' || cmd.cmd === '/model')) {
            const inline_keyboard = modelObjList.map((model, index) => {
              // 同名模型来自不同通道时补主机名，否则按钮文案完全一样、用户无从区分
              const label = model.channelHint ? model.name + ' @' + model.channelHint : model.name;
              return [{ text: label, callback_data: `M:${index}` }];
            });

            await tgApi('sendMessage', {
              chat_id: chatId,
              text: "⚙️ **请选择对话要使用的 AI 模型:**\n\n_支持多轮对话（最近 " + (parseInt(env.TG_HISTORY_ROUNDS || '10', 10) || 10) + " 轮），群聊中直接 @我 或回复我的消息即可对话，支持发送图片识图或上传 .md/.txt/.csv 文档，发送 /clear 可清空上下文。_\n\n🤖 **Agent 模式**（默认开启）：我会自主规划、调用 " + AGENT_TOOL_COUNT + " 项工具（🔍 搜索、📄 网页、🌐 维基百科、🐙 GitHub、📑 arXiv 论文、📰 HackerNews、💱 实时汇率/币价、🛰️ DNS/IP 诊断、🧮 科学计算、🧰 实用工具箱、🌤 天气、🕐 时间/日期推算），并用 🧠🗑️ 管理长期记忆、🔎 检索三层记忆、用 💾📚📖 存取知识库文档。发送 /agent 可切换模式，/agent list 选择专家人格（共 " + PERSONA_COUNT + " 位：" + personaCatalogText(' / ') + "），/help 查看全部命令。",
              parse_mode: "Markdown",
              reply_markup: { inline_keyboard },
              ...replyExtra
            });
            return;
          }

          if (cmd && (cmd.cmd === '/clear' || cmd.cmd === '/new')) {
            // 三次互不依赖的 R2 操作并行：清空语义必须等它们落地，但没必要串行等
            await Promise.all([
              tgClearHistory(env, chatId),
              agentClearResumeState(env, chatId),
              // v7.10.0：/clear 语义是"换个话题"，所以连 L1 工作记忆一起清；
              // L2 长期事实与 L3 归档保留——用户不会因为清空上下文就想把"我叫什么"忘掉。
              memoryClearSession(env, chatId),
            ]);
            await tgApi('sendMessage', { chat_id: chatId, text: "🧹 上下文已清空（含本会话工作记忆），长期记忆与归档保留，可以开始新的话题了。", ...replyExtra });
            return;
          }

          if (cmd && cmd.cmd === '/help') {
            await tgApi('sendMessage', {
              chat_id: chatId,
              text: "🤖 命令列表：\n\n"
                + "/start、/model —— 选择对话模型\n"
                + "/agent —— 切换 Agent / 普通对话模式\n"
                + "/agent list —— 查看全部专家人格\n"
                + "/agent <id> —— 固定专家（" + personaIdListText('｜') + "）\n"
                + "/agent auto —— 恢复按问题自动选择专家\n"
                + "/agent why —— 复盘上一次为什么选这位专家（可带文本单独复盘）\n"
                + "/clear —— 清空当前对话上下文（含 L1 工作记忆，保留长期记忆与归档）\n"
                + "/memory —— 查看三层记忆（L1 会话要点 / L2 长期事实 / L3 归档）\n"
                + "/forget 关键词 —— 删除包含关键词的长期记忆\n"
                + "/kb —— 知识库总览（文档列表 + 三层记忆统计）\n"
                + "/savekb [标题] —— 把最近这段对话自动整理成结构化文档入库\n"
                + "/readdoc 标题关键词 —— 精读某篇知识库文档\n"
                + "/deldoc 标题关键词 —— 删除某篇知识库文档\n"
                + "/evolve —— 自我进化状态（仅管理员，见 /evolve 说明）\n"
                + "/evolve kb <主题> —— 为缺失主题从最近对话整理建档\n"
                + "/evolve kb-draft <id> —— 确认 KB 草稿并从最近对话建档（草稿见 /evolve list）\n"
                + "/wxlogin、/wxstatus、/wxunbind ——（私聊专属）安全扫码绑定/查看/解绑微信 ClawBot\n"
                + "任务太长被暂停时，发送「继续」（群聊可 @我 继续 或直接回复我「继续」）可接着做\n\n"
                + "👥 群聊用法：在群里直接 `@机器人 你的问题`，或直接「回复（Reply）」机器人的上一条消息即可连续对话（传图/传文件同理）。\n"
                + "✨ 支持直接发送图片（多模态识图 + 工具协同）或上传文本文件（.md/.txt/.csv/.json 等，可直接总结或说“存进知识库”）。\n"
                + "🛠️ Agent 工具箱（" + AGENT_TOOL_COUNT + " 项零密钥工具）：🔍 联网搜索（一步深读）、📄 结构化网页阅读（0ms 缓存翻页）、🌐 维基百科、🐙 GitHub 仓库/发版检索、📑 arXiv 论文检索、📰 HackerNews 热榜、💱 实时汇率/加密币价、🛰️ DNS/IP 网络诊断、🧮 科学计算器、🧰 全能工具箱（单位换算/SHA哈希/Base64/UUID/字数统计）、🌤 天气预报、🕐 时间与日期差推算、🧠🗑️ 长期记忆存取、🔎 三层记忆检索、💾📚📖 知识库文档分页精读与多关键词检索。"
                + "\n\n🧭 专家人格（共 " + PERSONA_COUNT + " 位）：" + personaFullListText(' / ') + "。默认按提问自动匹配，也可用 /agent <id> 固定；每个角色有自己的工作流、输出契约与工具白名单。"
                + "\n\n🧠 三层记忆：L1 记录本会话要点（超出 12 条自动沉淀），L2 存跨会话事实/偏好（带权重与衰减，满 240 条淘汰最弱的），L3 是自动归档，随时可用「查一下你记得的…」检索。"
                + "\n\n📌 当前版本 v" + APP_VERSION + "（当前会话 ID: " + chatId + "）",
              ...replyExtra
            });
            return;
          }

          if (cmd && cmd.cmd === '/memory') {
            const text = await memoryReport(env, chatId);
            for (let s = 0; s < text.length; s += 4000) {
              await tgApi('sendMessage', { chat_id: chatId, text: text.slice(s, s + 4000), ...replyExtra });
            }
            return;
          }

          if (cmd && cmd.cmd === '/kb') {
            const st = await memoryStats(env, chatId);
            let text = '📚 知识库总览\n\n';
            text += '🧠 三层记忆：L1 工作记忆 ' + st.l1Items + ' 个话题 / ' + st.l1Pins + ' 条固定；'
              + 'L2 长期记忆 ' + st.l2 + ' 条；L3 归档 ' + st.l3 + ' 条（/memory 查看，/forget 关键词 删除）\n\n';
            text += await toolListDocs(env, { verify: true });
            text += '\n\n💡 快捷操作：\n'
              + '• /savekb [标题] —— 把最近这段对话自动整理成结构化文档入库\n'
              + '• /readdoc 标题关键词 —— 精读某篇文档全文\n'
              + '• /deldoc 标题关键词 —— 删除某篇文档\n'
              + '• 直接上传 .md/.txt/.csv/.json 文件并附言「存进知识库」即全文入库；说「把…存成知识库文档」也可以';
            for (let s = 0; s < text.length; s += 4000) {
              await tgApi('sendMessage', { chat_id: chatId, text: text.slice(s, s + 4000), ...replyExtra });
            }
            return;
          }

          // v7.22.0 自我进化管理：仅 EVO_ADMIN_CHAT_ID 配置的管理员可用。
          // 命令处理收敛在 src/evolve/index.js 的 handleEvolveCommand，
          // 与微信端共用同一份逻辑；群聊里非管理员只会看到一句提示，
          // 不会泄露提案细节。
          if (cmd && cmd.cmd === '/evolve') {
            if (!isEvolveAdmin(env, chatId)) {
              await tgApi('sendMessage', { chat_id: chatId, text: '🔒 自我进化管理仅限管理员使用。请先在 Worker 环境变量里配置 EVO_ADMIN_CHAT_ID（你的 Telegram user_id），再发 /evolve。', ...replyExtra });
              return;
            }
            const args = String(cmd.rest || '').trim().split(/\s+/).filter(Boolean);
            let outText = '';
            try {
              // v7.25.0 /evolve kb <主题>：KB 缺失主题一键建档。
              // 需要最近对话记录，所以只在 Telegram 分支做（共享的
              // handleEvolveCommand 拿不到 history）。
              if ((args[0] || '').toLowerCase() === 'kb') {
                const topic = args.slice(1).join(' ').trim();
                if (!topic) {
                  outText = '用法：/evolve kb <主题>\n例如：/evolve kb 失传秘籍\n（从最近 12 轮对话整理成文档入库）';
                } else {
                  const hist = await tgGetHistory(env, chatId);
                  let kbModelId = mapGetBounded(tgUserModels, chatId, env && env.R2 ? tgUserModelsExp : null);
                  if (!kbModelId) kbModelId = (await storeGet(env, `tg_user_${chatId}`)) || '';
                  await tgApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
                  const kbRes = await evolveKbDoc(env, chatId, kbModelId, topic, hist);
                  outText = kbRes.ok
                    ? '📚 已为「' + topic + '」建档：《' + (kbRes.title || topic) + '》\n'
                      + '────────────\n' + (kbRes.organizedSummary || '（无摘要）') + '\n────────────\n✅ ' + (kbRes.saveResult || '')
                    : '⚠️ 建档失败：' + (kbRes.error || kbRes.saveResult || '未知原因');
                }
              } else if ((args[0] || '').toLowerCase() === 'kb-draft') {
                // v7.31.0 /evolve kb-draft <id>：确认 KB 草稿并建档。
                // 同样需要最近对话记录：先在这里取 history 与模型，
                // 再交给共用的 handleEvolveCommand（确认逻辑在里面）。
                if (!args[1]) {
                  outText = '用法：/evolve kb-draft <草稿 id>\n（草稿见 /evolve list，从最近 12 轮对话整理成文档入库）';
                } else {
                  const hist = await tgGetHistory(env, chatId);
                  let kbModelId = mapGetBounded(tgUserModels, chatId, env && env.R2 ? tgUserModelsExp : null);
                  if (!kbModelId) kbModelId = (await storeGet(env, `tg_user_${chatId}`)) || '';
                  await tgApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
                  outText = await handleEvolveCommand(env, args, 'tg:' + chatId, { history: hist, modelId: kbModelId, chatId });
                }
              } else {
                outText = await handleEvolveCommand(env, args, 'tg:' + chatId);
              }
            } catch (e) {
              outText = '⚠️ 自我进化操作失败：' + (e && e.message ? e.message : String(e));
            }
            for (let s = 0; s < outText.length; s += 4000) {
              await tgApi('sendMessage', { chat_id: chatId, text: outText.slice(s, s + 4000), ...replyExtra });
            }
            return;
          }

          // 整理知识库：把最近若干轮对话交给模型提炼成结构化档案再入库。
          // 微信端一直有这个能力（发「整理知识库 标题」），Telegram 端此前完全没有入口。
          if (cmd && cmd.cmd === '/savekb') {
            const hist = await tgGetHistory(env, chatId);
            if (!hist.length) {
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: '⚠️ 当前会话还没有可整理的对话内容。你可以先聊几句再发 /savekb，或者直接上传文件（附言「存进知识库」）让我入库。',
                ...replyExtra
              });
              return;
            }
            const recentTurns = hist.slice(-12)
              .map(m => (m.role === 'assistant' ? 'AI' : '用户') + '：' + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
              .join('\n\n');
            // 命令分支在 targetModelId 解析之前，这里单独取一次（缓存 → R2 → 交给下游默认第一个模型）
            let kbModelId = mapGetBounded(tgUserModels, chatId, env && env.R2 ? tgUserModelsExp : null);
            if (!kbModelId) kbModelId = (await storeGet(env, `tg_user_${chatId}`)) || '';
            const customTitle = (cmd.rest || '').trim() || ('对话知识整理_' + new Date().toISOString().slice(0, 10));
            await tgApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
            let orgRes;
            try {
              orgRes = await autoOrganizeAndSaveKbDoc(env, chatId, kbModelId, customTitle, recentTurns, 'telegram_chat_summary');
            } catch (e) {
              orgRes = { ok: false, title: customTitle, organizedSummary: '', saveResult: '⚠️ 整理失败：' + (e && e.message ? e.message : String(e)) };
            }
            const outText = '📚 知识库整理完成：《' + orgRes.title + '》\n'
              + '────────────\n'
              + (orgRes.organizedSummary || '（无摘要）') + '\n'
              + '────────────\n'
              + '✅ ' + orgRes.saveResult;
            for (let s = 0; s < outText.length; s += 4000) {
              await tgApi('sendMessage', { chat_id: chatId, text: outText.slice(s, s + 4000), ...replyExtra });
            }
            return;
          }

          if (cmd && cmd.cmd === '/readdoc') {
            const q = (cmd.rest || '').trim();
            if (!q) {
              await tgApi('sendMessage', { chat_id: chatId, text: '📖 用法：/readdoc 标题关键词\n例如：/readdoc R2 配置', ...replyExtra });
              return;
            }
            const content = await toolReadDoc(env, { query: q, offset: 0 });
            for (let s = 0; s < content.length; s += 4000) {
              await tgApi('sendMessage', { chat_id: chatId, text: content.slice(s, s + 4000), ...replyExtra });
            }
            return;
          }

          if (cmd && cmd.cmd === '/deldoc') {
            const q = (cmd.rest || '').trim();
            if (!q) {
              await tgApi('sendMessage', { chat_id: chatId, text: '🗑️ 用法：/deldoc 标题关键词\n例如：/deldoc 部署笔记', ...replyExtra });
              return;
            }
            const res = await toolDeleteDoc(env, { query: q });
            await tgApi('sendMessage', { chat_id: chatId, text: '🗑️ ' + res, ...replyExtra });
            return;
          }

          if (cmd && cmd.cmd === '/forget') {
            const kw = cmd.rest;
            if (!kw) {
              await tgApi('sendMessage', { chat_id: chatId, text: "用法：/forget 关键词\n例如：/forget 猫 —— 删除所有包含「猫」的记忆", ...replyExtra });
            } else {
              const rr = await agentForgetMemory(env, chatId, kw);
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: rr.persistError ? '⚠️ ' + rr.persistError : (rr.removed > 0 ? '🗑 已删除 ' + rr.removed + ' 条包含「' + kw + '」的记忆。' : '没有找到包含「' + kw + '」的记忆。'),
                ...replyExtra
              });
            }
            return;
          }

          if (cmd && cmd.cmd === '/agent') {
            // 无参数：沿用老语义「切换 Agent / 普通对话」；带参数：管理专家人格。
            // 这样旧用户肌肉记忆不变，新能力也不需要再记一个新命令。
            const arg = (cmd.rest || '').trim();
            const argLower = arg.toLowerCase();

            if (!arg) {
              const cur = await agentGetMode(env, chatId);
              await agentSetMode(env, chatId, !cur);
              const curPersona = await agentGetPersona(env, chatId);
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: !cur
                  ? "🤖 **Agent 模式已开启**\n\n我会自主规划、调用 " + AGENT_TOOL_COUNT + " 项工具（🔍 搜索、📄 网页、🌐 维基百科、🐙 GitHub、📑 arXiv、📰 HackerNews、💱 汇率/币价、🛰️ DNS/IP、🧮 计算、🧰 工具箱、🌤 天气、🕐 时间），分三层记住你告诉我的重要信息（本会话要点 / 长期事实 / 历史归档），还能用 💾 保存、📚 查阅知识库文档。\n\n🧭 当前专家：" + formatPersonaBadge(personaById(curPersona)) + "\n发送 /agent list 查看全部专家，/agent <id> 可固定角色。"
                  : "💬 **已切换为普通对话模式**\n\n单轮问答，不调用工具、不使用长期记忆。如需 Agent 能力再发送 /agent 切回。",
                parse_mode: "Markdown",
                ...replyExtra
              });
              return;
            }

            if (argLower === 'list' || argLower === '列表' || argLower === 'ls') {
              const curPersona = await agentGetPersona(env, chatId);
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: formatPersonaList(curPersona),
                ...replyExtra
              });
              return;
            }

            if (argLower === 'auto' || argLower === '自动') {
              const prev = await agentGetPersona(env, chatId);
              await agentSetPersona(env, chatId, 'auto');
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: '🧭 已恢复**自动选择**专家人格' + (prev !== 'auto' ? '（原为 ' + formatPersonaBadge(personaById(prev)) + '）' : '')
                  + '\n\n之后每轮会根据你的提问自动匹配（' + personaCatalogText('/') + '），拿不准时用通用助手。\n发送 /agent list 查看全部。',
                parse_mode: "Markdown",
                ...replyExtra
              });
              return;
            }

            if (argLower === 'status' || argLower === '状态') {
              const curPersona = await agentGetPersona(env, chatId);
              const useAgent = await agentGetMode(env, chatId);
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: '🧭 Agent 模式：' + (useAgent ? '已开启' : '已关闭（/agent 开启）')
                  + '\n当前专家：' + (curPersona === 'auto' ? '自动选择' : formatPersonaBadge(personaById(curPersona)))
                  + '\n发送 /agent list 查看全部，/agent why 复盘上一次为什么选这位专家。',
                ...replyExtra
              });
              return;
            }

            // /agent why [任意文本]：复盘路由决策。路由器是确定性的，
            // 把最后一句提问重新打分即可还原「为什么选 TA」，不需要存任何状态。
            if (argLower === 'why' || argLower === '为什么' || argLower.startsWith('why ') || argLower.startsWith('为什么 ')) {
              const curPersona = await agentGetPersona(env, chatId);
              let q = arg.replace(/^(why|为什么)\s*/i, '').trim();
              let hist = null;
              if (!q) {
                hist = await tgGetHistory(env, chatId);
                q = lastUserText(hist);
              }
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: formatRouteWhy(q, curPersona, hist),
                ...replyExtra
              });
              return;
            }

            const picked = getPersona(argLower);
            if (!picked) {
              const curPersona = await agentGetPersona(env, chatId);
              await tgApi('sendMessage', {
                chat_id: chatId,
                text: '🤔 没有「' + arg + '」这个专家。\n\n' + formatPersonaList(curPersona),
                ...replyExtra
              });
              return;
            }

            await agentSetPersona(env, chatId, picked.id);
            // 固定人格时顺手确保 Agent 模式开着：否则用户以为切了角色，实际走的是普通问答
            const wasOn = await agentGetMode(env, chatId);
            if (!wasOn) await agentSetMode(env, chatId, true);
            await tgApi('sendMessage', {
              chat_id: chatId,
              text: '✅ 已切换到 ' + picked.emoji + ' **' + picked.name + '**（' + picked.id + '）'
                + (wasOn ? '' : '，并已开启 Agent 模式')
                + '\n\n' + picked.tagline + '。' + picked.useWhen + '。'
                + '\n\n工具与预算已按该角色收敛；发送 /agent auto 可恢复自动选择。',
              parse_mode: "Markdown",
              ...replyExtra
            });
            return;
          }

          // 冷启动预热：记忆 / 注册表 / 人格 / 进化配置与下面三项互不依赖，提前发起（不 await），
          // 首轮 tgAgentChat 的加载直接命中在飞请求或内存缓存，冷缓存时少等一个 R2 往返波次
          prefetchAgentContext(env, chatId);

          let targetModelId = mapGetBounded(tgUserModels, chatId, env && env.R2 ? tgUserModelsExp : null);
          // 三个互不依赖的状态读取并行（模型选择 / Agent 开关 / 会话历史），
          // 冷缓存时省掉两个串行 R2 往返，直接反映到首字延迟上
          const [storedModel, useAgent, baseHistory] = await Promise.all([
            targetModelId ? Promise.resolve(null) : storeGet(env, `tg_user_${chatId}`),
            agentGetMode(env, chatId),
            tgGetHistory(env, chatId),
          ]);
          if (!targetModelId && storedModel) {
            targetModelId = storedModel;
            mapSetBounded(tgUserModels, chatId, targetModelId, undefined, tgUserModelsExp);
          }

          const wantResume = useAgent && !multimodalContent && userText.trim() === '继续';
          let resumeState = null;
          if (wantResume) resumeState = await agentLoadResumeState(env, chatId);
          // 清残留断点只是兜底清理，后面有秒级 AI 调用，不需要串行等待这次 R2 删除
          if (useAgent && !resumeState) agentClearResumeState(env, chatId).catch(() => {});

          // tgGetHistory 返回的已是独立拷贝，tgTrimHistory 内部也会再拷贝，
          // 这里用 concat 追加当前提问，baseHistory 保持不被污染（下方 finalHist 还要用）
          const history = resumeState
            ? baseHistory
            : tgTrimHistory(baseHistory.concat([{ role: "user", content: multimodalContent || userText }]), env);

          // 占位消息与 typing 状态只是给用户看的反馈，不等待它们完成：
          // 旧版在发 LLM 请求前 await 一次 sendMessage（Telegram API 往返 100~300ms），
          // 白白推迟首字。pendingMsgReady 在真正需要 message_id 时（进度编辑/流式预览/收尾）再取。
          tgApi('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
          const pendingMsgPromise = tgApi('sendMessage', {
            chat_id: chatId,
            text: "⏳ _正在思考并生成内容，请稍候..._",
            parse_mode: "Markdown",
            ...replyExtra
          }).then(async res => {
            if (res.ok) {
              const data = await res.json();
              return data.result?.message_id;
            }
            return null;
          }).catch(() => null);
          let pendingMsgId = null;
          const pendingMsgReady = pendingMsgPromise.then(id => {
            pendingMsgId = id || null;
            return pendingMsgId;
          });

          // 最终回答流式预览：把生成中的正文按 1.5 秒节流编辑到占位消息上，
          // 用户不必等整段生成完才看到第一个字（旧版 TG 要等全文结束才发答复）。
          // 预览只发纯文本（不带 parse_mode），避免半截 Markdown 触发 Telegram 解析报错；
          // 收尾仍走原来的「删除占位 + Markdown 分片发送」，格式与长文切分逻辑不变。
          let liveText = '';
          let liveEditAt = 0;
          let liveEditing = false;
          const renderLive = (force) => {
            if (!pendingMsgId || liveEditing) return;
            const now = Date.now();
            if (!force && now - liveEditAt < 1500) return;
            liveEditing = true;
            liveEditAt = now;
            const body = String(liveText || '').trim();
            const shown = body
              ? (body.length > 3900 ? body.slice(body.length - 3900) : body)
              : '⏳ 正在思考并生成内容，请稍候...';
            tgApi('editMessageText', { chat_id: chatId, message_id: pendingMsgId, text: shown })
              .catch(() => {})
              .then(() => { liveEditing = false; });
          };

          pendingCleanup = async (err) => {
            const pid = pendingMsgId || await pendingMsgReady;
            if (pid) tgApi('deleteMessage', { chat_id: chatId, message_id: pid }).catch(() => {});
            tgApi('sendMessage', { chat_id: chatId, text: '⚠️ 处理消息时出错：' + (err && err.message ? err.message : String(err)), ...replyExtra }).catch(() => {});
          };

          let replyText = null;
          let agentErr = null;

          let webhookBudgetMs = parseInt(env.TG_WEBHOOK_BUDGET_MS || '55000', 10);
          if (!(webhookBudgetMs >= 10000)) webhookBudgetMs = 55000;
          if (webhookBudgetMs > 240000) webhookBudgetMs = 240000;
          const agentOpts = {
            maxRuntimeMs: webhookBudgetMs, resumeKey: tgAgentResumeKey(chatId), origUserText: historyUserText, ctx: ctx || null, channel: 'tg',
            onDelta: async (text, kind) => {
              if (kind !== 'content' || !text) return;
              liveText += text;
              renderLive(false);
            },
            onReset: async () => {
              liveText = '';
              liveEditAt = 0;
              renderLive(true);
            }
          };

          if (useAgent) {
            let lastProgressEdit = 0;
            const onProgress = async (text, force) => {
              const pid = pendingMsgId || await pendingMsgReady;
              if (!pid) return;
              const now = Date.now();
              if (!force && now - lastProgressEdit < 1500) return;
              lastProgressEdit = now;
              try {
                await tgApi('editMessageText', { chat_id: chatId, message_id: pid, text: String(text).slice(0, 4000) });
              } catch (e) {}
            };
            const runAgentTurn = (allowTools) => {
              if (resumeState) {
                return tgAgentResume(env, tgApi, chatId, {
                  targetModelId: resumeState.targetModelId || targetModelId,
                  allowTools: allowTools,
                  messages: resumeState.messages,
                  loopStartIdx: resumeState.loopStartIdx,
                  origUserText: resumeState.origUserText || '',
                  // v7.5.0：续做时恢复原轮的只读权限位与知识库可用性，避免恢复后工具集与首次不一致
                  kbReadOnly: !!resumeState.kbReadOnly,
                  hasKbDocs: resumeState.hasKbDocs
                }, onProgress, agentOpts);
              }
              return tgAgentChat(env, tgApi, chatId, targetModelId, history, allowTools, onProgress, agentOpts);
            };
            let r;
            try {
              r = await runAgentTurn(true);
              if (r.fallback) r = await runAgentTurn(false);
            } catch (e) {
              r = { error: '⚠️ Agent 执行出错：' + (e && e.message ? e.message : String(e)) };
            }
            if (r.error) {
              agentErr = multimodalContent && /400|404|415|422|image|vision/i.test(r.error)
                ? '⚠️ 当前模型可能不支持图片识别（请用 /model 切换到支持视觉的多模态模型，如 GPT-4o / Qwen-VL）。' + r.error
                : r.error;
            } else {
              replyText = r.text;
              if (!r.paused) {
                const deferred = [];
                if (!r.isImage && replyText) {
                  let finalHist = baseHistory.slice();
                  const qToSave = resumeState ? (resumeState.origUserText || '') : historyUserText;
                  if (qToSave) finalHist.push({ role: "user", content: qToSave });
                  finalHist.push({ role: "assistant", content: replyText });
                  finalHist = tgTrimHistory(finalHist, env);
                  deferred.push(tgSaveHistory(env, chatId, finalHist));
                }
                deferred.push(agentClearResumeState(env, chatId));
                // 历史保存与断点清理不挡回复：挂 waitUntil 后台跑，用户立刻看到答复
                await deferOrAwait(ctx, deferred);
              }
            }
          } else {
            // 普通非 Agent 模式
            const aiConfig = buildAIRequest(env, targetModelId, history, false);
            if (aiConfig.error) {
              const pid = pendingMsgId || await pendingMsgReady;
              if (pid) {
                tgApi('deleteMessage', { chat_id: chatId, message_id: pid }).catch(() => {});
              }
              await tgApi('sendMessage', { chat_id: chatId, text: '⚠️ ' + aiConfig.error, ...replyExtra });
              return;
            }
            const { apiUrl, currentApiKey, payload } = aiConfig;
            let aiResponse = null;
            for (let tgAttempt = 1; tgAttempt <= 2; tgAttempt++) {
              try {
                aiResponse = await fetch(apiUrl, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${currentApiKey}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify(payload),
                  signal: AbortSignal.timeout(60000)
                });
                break;
              } catch (e) {
                aiResponse = null;
                if (tgAttempt >= 2) { agentErr = '上游接口请求失败，请稍后再试。'; break; }
                await new Promise(function (r) { setTimeout(r, 1500); });
              }
            }
            if (!agentErr) {
              if (aiResponse && aiResponse.ok) {
                const aiData = await aiResponse.json();
                if (aiData.choices && aiData.choices[0]?.message) {
                  replyText = aiData.choices[0].message.content;
                } else if (aiData.data && aiData.data[0]?.url) {
                  replyText = `[🖼️ 点击查看生成的图片](${aiData.data[0].url})`;
                } else {
                  replyText = "AI 没有返回有效内容。";
                }
                if (aiData.choices && aiData.choices[0]?.message && replyText) {
                  let finalHist = baseHistory.slice();
                  finalHist.push({ role: "user", content: historyUserText });
                  finalHist.push({ role: "assistant", content: replyText });
                  finalHist = tgTrimHistory(finalHist, env);
                  // 与 Agent 路径一致：保存不挡回复
                  await deferOrAwait(ctx, tgSaveHistory(env, chatId, finalHist));
                }
              } else {
                let diag = '';
                if (aiResponse) {
                  try {
                    diag = '（HTTP ' + aiResponse.status + (aiResponse.statusText ? ' ' + aiResponse.statusText : '')
                      + '：' + await readErrorBody(aiResponse, 300) + '）';
                  } catch (e) {}
                }
                agentErr = (multimodalContent ? "⚠️ 当前模型可能不支持图片识别（请用 /model 切换到支持视觉的多模态模型，如 GPT-4o / Qwen-VL）。" : "⚠️ AI 接口请求失败，请稍后再试。") + diag;
              }
            }
          }

          // 删除占位与发送最终答复并行：旧版先 await 删除（一次 Telegram API 往返）
          // 再发答复，用户看到最终答案的时点被白白推迟一个 RTT。
          const finalPendingId = pendingMsgId || await pendingMsgReady;
          const delPending = finalPendingId
            ? tgApi('deleteMessage', { chat_id: chatId, message_id: finalPendingId }).catch(() => {})
            : null;

          if (agentErr) {
            await tgApi('sendMessage', { chat_id: chatId, text: agentErr, ...replyExtra });
            if (delPending) await delPending;
            return;
          }

          if (replyText) {
            const sendReplyChunk = async (text, useMarkdown) => {
              for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                  const r = await tgApi('sendMessage', useMarkdown
                    ? { chat_id: chatId, text, parse_mode: "Markdown", ...replyExtra }
                    : { chat_id: chatId, text, ...replyExtra });
                  if (r.ok || attempt === 2) return r;
                } catch (e) {
                  if (attempt === 2) return { ok: false };
                }
                await new Promise(function (rr) { setTimeout(rr, 800); });
              }
              return { ok: false };
            };
            const chunks = splitTelegramMarkdown(replyText, 3980);
            for (const chunk of chunks) {
              const tgRes = await sendReplyChunk(chunk, true);
              if (!tgRes.ok) {
                await sendReplyChunk(chunk, false);
              }
            }
          }
          if (delPending) await delPending;
        }
      } catch (err) {
        console.log("后台处理异常:", err);
        if (pendingCleanup) { try { await pendingCleanup(err); } catch (e) {} }
        throw err;
      }
    }

    const uid = update && update.update_id;
    // ctx 传下去：去重窗口的 R2 落盘挂 waitUntil，不再挡在消息处理之前
    if (uid !== undefined && uid !== null && await markUpdateSeen(env, uid, ctx)) {
      return new Response('OK', { status: 200 });
    }

    try {
      await processTelegramUpdate(env, update, tgApi);
    } catch (err) {
      await releaseUpdateForRetry(env, uid);
      console.log("处理 Telegram 更新异常:", err);
    }

    return new Response('OK', { status: 200 });
  } catch (error) {
    return new Response('Error', { status: 500 });
  }
}

export {
  parseCommand,
  inspectGroupTrigger,
  splitTelegramMarkdown,
  markUpdateSeen,
  releaseUpdateForRetry,
};
