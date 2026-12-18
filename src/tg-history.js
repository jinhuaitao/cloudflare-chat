// Telegram 多轮对话历史（内存 L1 + R2 L2）（_worker.js 原第 166-167,174-190,303-321 行）

import { mapSetBounded, mapGetBounded } from './utils.js';
import { storeGet, storePutChecked, storeDelete } from './store/r2.js';

// ======= Telegram 多轮对话历史（内存 L1 + R2 L2） =======
const tgHistories = new Map();
const tgHistoriesExp = new Map();
// v7.47.0：最近一次已知落盘内容（读回或写入后的 JSON），内容未变时跳过重复 PUT
const tgHistoriesPersisted = new Map();
function tgHistoryKey(chatId) { return 'tg_hist_' + chatId; }

function tgTrimHistory(history, env) {
  // v6.9.5：先浅拷贝再裁剪，绝不原地修改调用方或缓存中的数组引用
  const list = Array.isArray(history) ? history.slice() : [];
  let maxRounds = parseInt(env.TG_HISTORY_ROUNDS || '10', 10);
  if (!(maxRounds > 0)) maxRounds = 10;
  if (maxRounds > 30) maxRounds = 30;
  const maxMsgs = maxRounds * 2;
  while (list.length > maxMsgs) list.shift();
  // 字符预算：超长历史从最旧开始成对丢弃（user+assistant 一起），
  // 保证剩余序列仍以 user 开头、按轮次交替，上游不会因消息序列非法而报错
  const budget = 12000;
  let total = 0;
  for (let i = 0; i < list.length; i++) total += String(list[i].content || '').length;
  while (list.length > 2 && total > budget) {
    let dropCount = 1;
    if (list[0].role === 'user' && list.length > 1 && list[1].role === 'assistant') dropCount = 2;
    let droppedChars = 0;
    for (let d = 0; d < dropCount && list.length > 2; d++) {
      const dropped = list.shift();
      droppedChars += String(dropped.content || '').length;
    }
    total -= droppedChars;
  }
  return list;
}

async function tgGetHistory(env, chatId) {
  const cached = mapGetBounded(tgHistories, chatId, tgHistoriesExp);
  // v6.9.5：返回浅拷贝，避免外部 history.push() 原地污染缓存（若本轮请求失败会导致脏 user 消息残留）
  if (Array.isArray(cached)) return cached.slice();
  const raw = await storeGet(env, tgHistoryKey(chatId));
  if (raw) {
    try {
      const h = JSON.parse(raw);
      if (Array.isArray(h)) {
        // 缓存直接持有刚解析出来的数组（外部拿到的是拷贝，不会污染缓存），
        // 旧版这里连做两次 copy：一次进缓存、一次返回
        mapSetBounded(tgHistories, chatId, h, undefined, tgHistoriesExp);
        mapSetBounded(tgHistoriesPersisted, chatId, raw, undefined);
        return h.slice();
      }
    } catch (e) {}
  }
  return [];
}

async function tgSaveHistory(env, chatId, history) {
  const clean = Array.isArray(history) ? history.slice() : [];
  mapSetBounded(tgHistories, chatId, clean, undefined, tgHistoriesExp);
  const json = JSON.stringify(clean);
  const prevJson = tgHistoriesPersisted.get(chatId);
  if (prevJson === json) return true;
  // v7.51.0：写入成功后才记「已落盘」。旧版先写标记再走静默 storePut ——
  // R2 抖动导致写入失败时，标记已经更新，下一次保存同样内容会被误判成已保存而永久跳过。
  const ok = await storePutChecked(env, tgHistoryKey(chatId), json);
  if (ok) {
    mapSetBounded(tgHistoriesPersisted, chatId, json, undefined);
  } else {
    // 没落盘就清掉标记（内存缓存仍保留，当前会话照常可读），下次保存会真正重试写入
    tgHistoriesPersisted.delete(chatId);
  }
  return ok;
}

async function tgClearHistory(env, chatId) {
  tgHistories.delete(chatId);
  tgHistoriesExp.delete(chatId);
  tgHistoriesPersisted.delete(chatId);
  await storeDelete(env, tgHistoryKey(chatId));
}

export {
  tgHistoryKey,
  tgTrimHistory,
  tgGetHistory,
  tgSaveHistory,
  tgClearHistory,
};
