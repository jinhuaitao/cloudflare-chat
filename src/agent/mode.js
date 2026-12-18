// Agent 模式开关（默认开启）与专家人格选择（v7.13.0）

import { mapSetBounded, mapGetBounded } from '../utils.js';
import { storeGet, storePutChecked } from '../store/r2.js';
import { normalizePersonaId } from './personas.js';

const tgAgentModeCache = new Map();
const tgAgentModeExp = new Map();
// 开关与人格都是「极少改、每轮读」的配置：写入是穿透更新缓存的，
// 所以缓存可以放长到 3 分钟 —— 跨实例的最坏情况是别人刚改了人格，本实例最多晚 3 分钟生效。
const MODE_CACHE_TTL_MS = 180 * 1000;

// 获取 Agent 模式开关（默认开启）
async function agentGetMode(env, chatId) {
  const cached = mapGetBounded(tgAgentModeCache, chatId, env && env.R2 ? tgAgentModeExp : null);
  if (typeof cached === 'boolean') return cached;
  let on = true; // 默认开启 Agent 模式
  const v = await storeGet(env, 'agent_mode_' + chatId);
  on = v !== '0';
  mapSetBounded(tgAgentModeCache, chatId, on, undefined, tgAgentModeExp, MODE_CACHE_TTL_MS);
  return on;
}

// v7.47.0：同步读缓存（未命中返回 null）。供预取决策使用：只有明确缓存为关闭时
// 才跳过 Agent 上下文预热，避免非 Agent 模式白白读取记忆/注册表。
function agentGetModeCached(env, chatId) {
  const cached = mapGetBounded(tgAgentModeCache, chatId, env && env.R2 ? tgAgentModeExp : null);
  return typeof cached === 'boolean' ? cached : null;
}

async function agentSetMode(env, chatId, on) {
  const val = !!on;
  const prev = mapGetBounded(tgAgentModeCache, chatId, env && env.R2 ? tgAgentModeExp : null);
  // 缓存里已是同一个值时不重复写 R2（重复点击 / 幂等设置）
  if (typeof prev === 'boolean' && prev === val) return true;
  // 未绑定 R2：退化为纯内存模式，直接更新缓存
  if (!env || !env.R2) {
    mapSetBounded(tgAgentModeCache, chatId, val, undefined, tgAgentModeExp, MODE_CACHE_TTL_MS);
    return true;
  }
  // v7.51.0：写入成功后才更新缓存并返回 true。旧版先改缓存再走静默 storePut——
  // R2 抖动时写入失败，缓存却已是新值，再次设置同一值会被「幂等跳过」而永不重试落盘。
  const ok = await storePutChecked(env, 'agent_mode_' + chatId, val ? '1' : '0');
  if (ok) mapSetBounded(tgAgentModeCache, chatId, val, undefined, tgAgentModeExp, MODE_CACHE_TTL_MS);
  return ok;
}

// ==================== 专家人格 ====================
// 存的是 'auto' 或人格 id。'auto' 表示每轮按提问自动路由；
// 显式指定一次就固定，直到用户发 /agent auto 恢复自动。
const tgPersonaCache = new Map();
const tgPersonaExp = new Map();
const PERSONA_KEY_PREFIX = 'agent_persona_';

async function agentGetPersona(env, chatId) {
  const cached = mapGetBounded(tgPersonaCache, chatId, env && env.R2 ? tgPersonaExp : null);
  if (typeof cached === 'string') return cached;
  const raw = await storeGet(env, PERSONA_KEY_PREFIX + chatId);
  // 存档里可能是旧版 id 或手改的脏值：不认识就回落 auto，绝不把脏值带进提示词
  const id = normalizePersonaId(raw) || 'auto';
  mapSetBounded(tgPersonaCache, chatId, id, undefined, tgPersonaExp, MODE_CACHE_TTL_MS);
  return id;
}

async function agentSetPersona(env, chatId, id) {
  const raw = String(id || '').trim().toLowerCase();
  const value = (!raw || raw === 'auto' || raw === '自动') ? 'auto' : (normalizePersonaId(raw) || 'auto');
  const prev = mapGetBounded(tgPersonaCache, chatId, env && env.R2 ? tgPersonaExp : null);
  if (typeof prev === 'string' && prev === value) return true;
  if (!env || !env.R2) {
    mapSetBounded(tgPersonaCache, chatId, value, undefined, tgPersonaExp, MODE_CACHE_TTL_MS);
    return true;
  }
  // 与 agentSetMode 同口径：落盘成功才更新缓存并返回 true，失败保留旧缓存以便下次真正重试
  const ok = await storePutChecked(env, PERSONA_KEY_PREFIX + chatId, value);
  if (ok) mapSetBounded(tgPersonaCache, chatId, value, undefined, tgPersonaExp, MODE_CACHE_TTL_MS);
  return ok;
}

export {
  agentGetMode,
  agentGetModeCached,
  agentSetMode,
  agentGetPersona,
  agentSetPersona,
};
