// Agent 断点续做：ReAct 循环状态存档（_worker.js 原第 1280-1309 行）

import { storeGet, storePutChecked, storeDelete } from '../store/r2.js';

// ==================== Agent 断点续做 ====================
// webhook 内单轮预算约 55 秒（Telegram 约 60 秒无响应会重发 update；
// 客户端断开后 worker 会被 cancel，靠"不断开赌长连接"是不可靠的）。
// 预算耗尽不再终结任务，而是把 ReAct 循环的 messages 存到 R2，
// 用户发「继续」即用全新预算接着跑，超长任务可分多段完成。
function tgAgentResumeKey(chatId) { return 'tg_agent_' + chatId; }
async function agentSaveResumeState(env, chatId, state) {
  if (!env.R2) return false;
  // v6.8.9：改用 checked 写入。旧版经 storePut 转发，而 storePut 静默吞错，
  // 这里永远返回 true —— 断点实际没存上时仍告诉用户「发送继续可接着做」
  return await storePutChecked(env, tgAgentResumeKey(chatId), JSON.stringify(state));
}
async function agentLoadResumeState(env, chatId) {
  const raw = await storeGet(env, tgAgentResumeKey(chatId));
  if (!raw) return null;
  let s = null;
  try {
    s = JSON.parse(raw);
  } catch (e) {
    // 存档 JSON 已损坏：清掉，避免每次「继续」都白读一次坏档
    await agentClearResumeState(env, chatId);
    return null;
  }
  if (!s || typeof s !== 'object' || !Array.isArray(s.messages) || !s.messages.length) {
    await agentClearResumeState(env, chatId);
    return null;
  }
  // 30 分钟过期：太旧的任务上下文已无意义
  if (Date.now() - (s.savedAt || 0) > 30 * 60 * 1000) {
    await agentClearResumeState(env, chatId);
    return null;
  }
  // v7.51.0：存档结构校验。断点直接作为 messages 送给上游，损坏 / 被改写的存档
  // 会导致「继续」必然 400；这里要求首条是 system 且每条都有合法 role 与 content，
  // 不合法就清掉并当作没有断点（回到普通提问流程）。
  const validRoles = { system: 1, user: 1, assistant: 1, tool: 1 };
  const msgs = s.messages.filter(m => m && typeof m === 'object'
    && validRoles[m.role]
    && (typeof m.content === 'string' || Array.isArray(m.content)));
  if (msgs.length !== s.messages.length || !msgs.length || msgs[0].role !== 'system') {
    await agentClearResumeState(env, chatId);
    return null;
  }
  s.messages = msgs;
  return s;
}
async function agentClearResumeState(env, chatId) {
  try { await storeDelete(env, tgAgentResumeKey(chatId)); } catch (e) {}
}

export {
  tgAgentResumeKey,
  agentSaveResumeState,
  agentLoadResumeState,
  agentClearResumeState,
};
