// Agent 断点续做：ReAct 循环状态存档（_worker.js 原第 1280-1309 行）

import { storeGet, storePutChecked, storeDelete } from '../store/r2.js';

// ==================== Agent 断点续做 ====================
// webhook 内单轮预算约 55 秒（Telegram 约 60 秒无响应会重发 update；
// 客户端断开后 worker 会被 cancel，靠"不断开赌长连接"是不可靠的）。
// 预算耗尽不再终结任务，而是把 ReAct 循环的 messages 存到 R2，
// 用户发「继续」即用全新预算接着跑，超长任务可分多段完成。
//
// v7.47.0：跳过无意义的 R2 DELETE。
// 两条回复路径每条 Agent 消息都会调 1~2 次 agentClearResumeState（发送前兜底一次、
// 完成后收尾一次），而绝大多数会话根本没有断点存档 —— 旧版每次都真打一次 R2 DELETE
// （Class A 操作）。现在按桶记录「本 isolate 已确认不存在断点的 chatId」：
//   · 清理成功后记入，后续清理直接跳过；
//   · 保存断点成功、或读到一份有效断点时移除标记（之后的清理会真的删掉它）；
//   · 读失败 / 无 R2 不记入，避免把抖动当成「不存在」。
// 跨实例最坏情况：别的实例刚存了断点，本实例的兜底清理会跳过（该断点仍保留在 R2）；
// 用户发「继续」时走 agentLoadResumeState 真正读 R2 并移除标记，续做不受影响。
function tgAgentResumeKey(chatId) { return 'tg_agent_' + chatId; }

const resumeAbsentBuckets = new WeakMap();
const RESUME_ABSENT_MAX = 2000;

function absentFor(env) {
  const bucket = env && env.R2;
  if (!bucket || (typeof bucket !== 'object' && typeof bucket !== 'function')) return null;
  let set = resumeAbsentBuckets.get(bucket);
  if (!set) {
    set = new Set();
    resumeAbsentBuckets.set(bucket, set);
  }
  return set;
}

async function agentSaveResumeState(env, chatId, state) {
  if (!env.R2) return false;
  // v6.8.9：改用 checked 写入。旧版经 storePut 转发，而 storePut 静默吞错，
  // 这里永远返回 true —— 断点实际没存上时仍告诉用户「发送继续可接着做」
  const ok = await storePutChecked(env, tgAgentResumeKey(chatId), JSON.stringify(state));
  if (ok) {
    const absent = absentFor(env);
    if (absent) absent.delete(chatId);
  }
  return ok;
}

async function agentLoadResumeState(env, chatId) {
  const raw = await storeGet(env, tgAgentResumeKey(chatId));
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.messages) || !s.messages.length) return null;
    // 30 分钟过期：太旧的任务上下文已无意义
    if (Date.now() - (s.savedAt || 0) > 30 * 60 * 1000) {
      await agentClearResumeState(env, chatId);
      return null;
    }
    // 读到有效断点：清除「不存在」标记，续做完成后收尾清理才会真的删除
    const absent = absentFor(env);
    if (absent) absent.delete(chatId);
    return s;
  } catch (e) { return null; }
}

async function agentClearResumeState(env, chatId) {
  const absent = absentFor(env);
  if (absent && absent.has(chatId)) return;
  try {
    const ok = await storeDelete(env, tgAgentResumeKey(chatId));
    if (ok && absent) {
      if (absent.size >= RESUME_ABSENT_MAX) absent.clear();
      absent.add(chatId);
    }
  } catch (e) {}
}

export {
  tgAgentResumeKey,
  agentSaveResumeState,
  agentLoadResumeState,
  agentClearResumeState,
};
