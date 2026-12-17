// 网页端「📚 知识库」只读清单接口：GET /api/kb/list
//
// 为什么单独开一个接口而不是让 Agent 在对话里回答：知识库文档全部落在 R2 的 kb/docs/ 下，
// 写入入口只有 Telegram 与微信 ClawBot。网页端如果只能靠模型"说"库里有几篇，
// 一旦模型答错（或压根没存进去），用户无从核对 —— 这就是「提示已保存、知识库里却没有」的来源。
// 这里直接把真实清单摊开：标题 / 大小 / 字符数 / 更新时间 / 标签。
//
// 两点设计取舍：
// 1) 固定 verify:true。这是用户主动点开面板触发的低频请求（不是 Agent 每轮的 list_docs），
//    顺手核对索引与 kb/docs/ 实际文件，才能保证"显示的就是 R2 里真实存在的"。
// 2) R2 未绑定时返回 ok:true + r2Bound:false，而不是 ok:false —— 前端对这两种情况
//    有各自的文案（前者指向"去控制台绑 R2"，后者才是"读取失败"），不要混成一条。
import { denyUnauthorized } from '../auth.js';
import { CORS_HEADERS } from '../constants.js';
import { kbGetRegistry, kbTakeRepairCount, kbFindRegEntry, KB_DOCS_PREFIX } from './registry.js';
import { kbReadDocTextCached } from './doc-tools.js';

// 与 toolListDocs 的上限保持一致：按更新时间倒序取最近 60 篇。
// 前端会显示"共 N 篇（按更新时间显示最近 60 篇）"，不会让人误以为库里只有这些。
const KB_LIST_MAX = 60;
// 网页端只读预览单次最多返回的正文长度（字符）。文档可以到 20 万字符，
// 整篇塞进 JSON 既拖慢首屏也没必要：预览先给前 2 万字，并明确标注已截断。
const KB_DOC_PREVIEW_MAX = 20000;

// 去掉文档头部的 frontmatter（title / saved_at / tags 等元信息），只留正文给前端渲染。
// 关闭分隔线后的那一个空行一并去掉，避免预览正文开头多出一行空白。
function kbStripFrontmatter(text) {
  return String(text || '')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
    .replace(/^\r?\n/, '');
}

function kbJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({}, CORS_HEADERS, { 'Cache-Control': 'no-store' }),
  });
}

function kbListEntry(e) {
  return {
    title: String(e.title || e.file || ''),
    file: String(e.file || ''),
    size: Number(e.size) || 0,
    chars: Number(e.chars) || 0,
    updated_at: String(e.updated_at || ''),
    tags: Array.isArray(e.tags) ? e.tags.slice(0, 8) : [],
  };
}

async function handleKbList(request, env) {
  const denied = denyUnauthorized(env, request);
  if (denied) return denied;

  if (!env || !env.R2) {
    return kbJson({ ok: true, r2Bound: false, count: 0, docs: [], repaired: 0 });
  }

  let reg = [];
  try {
    reg = await kbGetRegistry(env, { verify: true });
  } catch (e) {
    return kbJson({ ok: false, error: (e && e.message) || '读取知识库索引失败' }, 500);
  }
  const repaired = kbTakeRepairCount();

  const ordered = reg.slice().sort((a, b) => {
    const ta = Date.parse(a.updated_at || '') || 0;
    const tb = Date.parse(b.updated_at || '') || 0;
    return tb - ta;
  });

  return kbJson({
    ok: true,
    r2Bound: true,
    count: reg.length,
    repaired: repaired,
    docs: ordered.slice(0, KB_LIST_MAX).map(kbListEntry),
  });
}

// 网页端知识库正文只读预览：GET /api/kb/doc?title=<标题或关键词>
// 与 /api/kb/list 同一套口令策略，只读、不写 R2；正文读取复用 kbReadDocTextCached
// 的 L1 缓存（与 Agent 的 read_doc 共享），同一篇文档反复预览不会重复打 R2。
async function handleKbDoc(request, env, url) {
  const denied = denyUnauthorized(env, request);
  if (denied) return denied;

  if (!env || !env.R2) {
    return kbJson({ ok: false, error: '服务端未绑定 R2 存储桶，无法读取文档正文' }, 503);
  }

  const title = String((url && url.searchParams && url.searchParams.get('title')) || '').trim().slice(0, 200);
  if (!title) {
    return kbJson({ ok: false, error: '缺少文档标题参数 title' }, 400);
  }

  let reg = [];
  try {
    reg = await kbGetRegistry(env);
  } catch (e) {
    return kbJson({ ok: false, error: (e && e.message) || '读取知识库索引失败' }, 500);
  }
  let hit = kbFindRegEntry(reg, title);
  if (!hit) {
    // 索引可能落后于实际文件（别的实例刚写入）：按需核对一次，与 read_doc 同口径
    try { reg = await kbGetRegistry(env, { verify: 'auto' }); } catch (e) {}
    hit = kbFindRegEntry(reg, title);
  }
  if (!hit) {
    return kbJson({ ok: false, error: '未找到文档：' + title }, 404);
  }

  let fullText = null;
  try {
    fullText = await kbReadDocTextCached(env, KB_DOCS_PREFIX + hit.file, hit.updated_at);
  } catch (e) {}
  if (fullText === null) {
    return kbJson({ ok: false, error: '文档读取失败：' + (hit.title || hit.file) }, 500);
  }

  const body = kbStripFrontmatter(fullText);
  const truncated = body.length > KB_DOC_PREVIEW_MAX;
  return kbJson({
    ok: true,
    title: String(hit.title || hit.file || ''),
    file: String(hit.file || ''),
    tags: Array.isArray(hit.tags) ? hit.tags.slice(0, 8) : [],
    updated_at: String(hit.updated_at || ''),
    chars: body.length,
    truncated: truncated,
    content: truncated ? body.slice(0, KB_DOC_PREVIEW_MAX) : body,
  });
}

export { handleKbList, handleKbDoc, KB_LIST_MAX, KB_DOC_PREVIEW_MAX };
