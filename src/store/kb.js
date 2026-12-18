// R2 文件夹布局与知识库记忆的 Markdown 镜像辅助（_worker.js 原第 196-275 行）

import { storePut, storeList, storeListAll, storeDelete } from './r2.js';

// ---------- R2 文件夹布局（v6.6.6 起，v6.6.7 补充 md 镜像，v7.1.0 性能优化） ----------
// R2 没有真正的目录，用 key 前缀 + '/' 模拟文件夹，控制台按此展示层级。
// 「知识库」（Agent 长期记忆）独立存放在 kb/ 文件夹下，与其它数据隔离，
// 便于在控制台单独浏览、备份或设置生命周期规则；其余数据保持原样不动。
//
//   kb/agent_mem_<chatId>   知识库索引：长期记忆 JSON 数组 [{fact, ts, file}]（唯一可信源）
//   kb/mem/<chatId>/*.md    知识库镜像：每条记忆一个 Markdown 文件（frontmatter + 正文），供控制台浏览
//   kb/docs/<标题>.md       知识库文档：save_doc 工具写入的长篇 Markdown（全局共享）
//   kb/docs/registry.json   文档注册表：标题/来源/大小/时间的索引（去重与列表的唯一依据，损坏自动重建）
//   tg_hist_<chatId>         Telegram 对话历史（根目录，保持原样）
//   tg_user_<chatId>         用户模型选择（根目录，保持原样）
//   agent_mode_<chatId>      Agent 开关（根目录，保持原样）
//   tg_agent_<chatId>        Agent 断点续做（根目录，保持原样）
//
// 注意：md 镜像只是"可读副本"，机器人只读 JSON 索引。手动在控制台改 md
// 不会生效；以索引为准，缺失 file 字段的旧条目会在首次加载时自动补建。
const KB_PREFIX = 'kb/';
function agentMemKey(chatId) { return KB_PREFIX + 'agent_mem_' + chatId; }
function agentMemKeyLegacy(chatId) { return 'agent_mem_' + chatId; } // v6.6.5 及更早的旧 key（根目录），仅用于兼容迁移
// chatId 清洗：只允许字母数字、下划线、中划线，防路径遍历（如 ../）污染 kb/mem/ 目录
function kbSafeChatId(chatId) { return String(chatId == null ? '' : chatId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64); }
function kbMemDir(chatId) { return KB_PREFIX + 'mem/' + kbSafeChatId(chatId) + '/'; }
// md 文件名：时间戳（36 进制，可按字典序排列）+ 随机后缀防同毫秒碰撞
function kbNewMemFile() { return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '.md'; }
// md 镜像正文。v7.10.0 起支持 meta（kind / weight），
// 让控制台里翻到的每条记忆自带类型与权重，不用再回 JSON 索引里对照。
function kbMemMarkdown(chatId, fact, ts, meta) {
  let d = '';
  try { d = new Date(ts || Date.now()).toISOString(); } catch (e) { d = new Date().toISOString(); }
  let extra = '';
  if (meta && typeof meta === 'object') {
    const kind = String(meta.kind || '').replace(/[^a-z]/g, '');
    if (kind) extra += 'kind: ' + kind + '\n';
    const w = parseInt(meta.weight, 10);
    if (w >= 1 && w <= 5) extra += 'weight: ' + w + '\n';
  }
  return '---\nchat_id: "' + kbSafeChatId(chatId) + '"\nsaved_at: ' + d + '\n' + extra + '---\n\n' + String(fact == null ? '' : fact) + '\n';
}
// R2 批量删除（delete 支持字符串数组，一次最多 1000 个）
async function kbDeleteKeys(env, keys) {
  if (!env.R2 || !keys || !keys.length) return;
  try { await storeDelete(env, keys.slice(0, 1000)); } catch (e) {}
  if (keys.length > 1000) await kbDeleteKeys(env, keys.slice(1000));
}
// 清空某用户的整个 md 镜像目录（删 Web 会话时用）
async function kbDeleteMemDir(env, chatId) {
  if (!env.R2) return;
  try {
    const prefix = kbMemDir(chatId);
    let cursor;
    for (let page = 0; page < 50; page++) {
      const listed = await storeList(env, { prefix: prefix, cursor: cursor, limit: 1000 });
      if (!listed || listed.failed) break;
      const keys = (listed.objects || []).map(function (o) { return o.key; });
      if (keys.length) await storeDelete(env, keys);
      if (!listed.truncated || !listed.cursor || listed.cursor === cursor) break;
      cursor = listed.cursor;
    }
  } catch (e) {}
}
// 回补 md 镜像：给缺 file 字段的老条目分配文件名，并补建 R2 里缺失的 md 文件。
// v7.1.0 性能优化：当所有记忆条目均已具备 file 字段且未显式要求全量校验时，
// 直接跳过昂贵的 R2.list（Class A 操作），消除每次 L1 缓存过期时的额外 R2 列表扫描延迟。
async function kbBackfillMd(env, chatId, arr, forceVerify) {
  if (!env.R2 || !Array.isArray(arr) || !arr.length) return false;
  const dir = kbMemDir(chatId);
  let indexChanged = false;
  const need = [];
  for (const m of arr) {
    if (!m || !m.fact) continue;
    if (!m.file) {
      m.file = kbNewMemFile();
      indexChanged = true;
      need.push(m);
    } else if (forceVerify) {
      need.push(m);
    }
  }
  if (!need.length) return indexChanged;
  // 若仅回补新分配了 file 的旧条目，直接并发写入即可，无需先 list 扫描
  if (!forceVerify) {
    const puts = need.map(m => storePut(env, dir + m.file, kbMemMarkdown(chatId, m.fact, m.ts)));
    if (puts.length) await Promise.all(puts);
    return indexChanged;
  }
  // 显式全量校验模式：查目录找出 R2 里缺失的 md（统一走 storeListAll，列失败时不做盲目回补）
  let existing = null;
  try {
    const all = await storeListAll(env, { prefix: dir, limit: 1000 });
    if (!all.failed) existing = new Set(all.objects.map(o => o.key));
  } catch (e) {}
  if (!existing) return indexChanged;
  const puts = [];
  for (const m of need) {
    const key = dir + m.file;
    if (!existing.has(key)) puts.push(storePut(env, key, kbMemMarkdown(chatId, m.fact, m.ts)));
  }
  if (puts.length) await Promise.all(puts);
  return indexChanged;
}

export {
  KB_PREFIX,
  agentMemKey,
  agentMemKeyLegacy,
  kbSafeChatId,
  kbMemDir,
  kbNewMemFile,
  kbMemMarkdown,
  kbDeleteKeys,
  kbDeleteMemDir,
  kbBackfillMd,
};
