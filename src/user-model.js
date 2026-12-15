// 用户模型选择（tg_user_<chatId>）的读写与 isolate 缓存（v7.47.0）
//
// 背景：Telegram 与微信两个处理器各自维护一份 Map 缓存模型选择，只缓存「有值」的结果、
// 默认 TTL 60 秒。于是从未选过模型的用户（走默认第一个通道，占绝大多数）每条消息都要
// storeGet 一次 tg_user_<chatId>：返回 null 不进缓存，下一条消息再读一次。微信端还把它
// 放在消息处理开头串行 await，等于每条消息白等一个 R2 往返。
//
// 现在统一收口到这里：
//   1) 负结果也缓存（'' 表示「已确认未设置」），默认模型用户 0 次 R2 读；
//   2) TTL 180 秒（与 agent 开关 / 人格缓存同口径），写入穿透更新，选完模型本实例立即生效；
//   3) 读失败（R2 抖动）不写缓存，不会把一次抖动固化成 3 分钟的「没选过模型」；
//   4) 缓存按 R2 桶隔离（WeakMap），不同环境 / 测试互不串档；未绑定 R2 时直接读（返回空串）。

import { mapSetBounded, mapGetBounded } from './utils.js';
import { storeGetMeta, storePut } from './store/r2.js';

const USER_MODEL_TTL_MS = 180 * 1000;
const USER_MODEL_MAX = 2000;
const bucketStates = new WeakMap();

function stateFor(env) {
  const bucket = env && env.R2;
  if (!bucket || (typeof bucket !== 'object' && typeof bucket !== 'function')) return null;
  let state = bucketStates.get(bucket);
  if (!state) {
    state = { cache: new Map(), exp: new Map() };
    bucketStates.set(bucket, state);
  }
  return state;
}

// 返回选中模型的 key；'' 表示该会话未设置模型（用默认通道）。
async function getUserModel(env, chatId) {
  const state = stateFor(env);
  if (!state) {
    const meta = await storeGetMeta(env, 'tg_user_' + chatId);
    return typeof meta.text === 'string' ? meta.text : '';
  }
  const hit = mapGetBounded(state.cache, chatId, state.exp);
  if (typeof hit === 'string') return hit;
  const meta = await storeGetMeta(env, 'tg_user_' + chatId);
  // 读失败不缓存：下一次继续尝试，避免把 R2 抖动当成「未设置模型」
  if (meta.failed) return '';
  const val = typeof meta.text === 'string' ? meta.text : '';
  mapSetBounded(state.cache, chatId, val, USER_MODEL_MAX, state.exp, USER_MODEL_TTL_MS);
  return val;
}

async function setUserModel(env, chatId, key) {
  const val = String(key || '');
  const state = stateFor(env);
  if (state) mapSetBounded(state.cache, chatId, val, USER_MODEL_MAX, state.exp, USER_MODEL_TTL_MS);
  await storePut(env, 'tg_user_' + chatId, val);
}

export { getUserModel, setUserModel, USER_MODEL_TTL_MS };
