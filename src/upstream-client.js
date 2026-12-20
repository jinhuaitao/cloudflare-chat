// 统一上游请求重试与限流切换层（v7.46.0）
//
// 背景：上游（OpenAI 兼容网关 / 厂商模型服务）在高峰期会返回 429 与
//   {"error":{"message":"... [Too many requests.]","type":"Throttling.ServiceOverloaded",...}}
// 有的网关以 HTTP 200 返回同样的 JSON 错误体，或在 SSE 流里下发 error 事件。
// 旧版只有 Agent 主循环里两行简单的 2 次尝试：不认 Retry-After、不识别 200/SSE 错误、
// 多 Key 时最多只试 2 把 Key、收尾作答/Web/TG/微信非 Agent/知识库整理/进化复核/生图
// 更是完全没有重试或切 Key。结果是一次抖动就直接把 429 抛给用户。
//
// 本模块统一承担：
//   1) 失败分类：429 / 限流关键字 / Throttling.* 一律视为限流；408/425/5xx/52x 视为瞬时错误；
//      401/403 在多 Key 时视为 Key 级错误；其余 4xx 立即返回不浪费重试；
//   2) 多 Key 轮换：按当前 Key 起依次尝试同通道全部 Key，再尝试同模型的备用通道；
//   3) Key 冷却：被限流的 Key 按 Retry-After 或指数退避进入冷却，后续请求跳过它；
//   4) 退避等待：指数退避 + 抖动，遵守 Retry-After（秒数 / HTTP 日期 / retry-after-ms），
//      全部受单轮 deadline 约束，绝不把收尾时间睡光；
//   5) 响应处理回调：调用方把「读流 / 解析 JSON」放进 handleResponse，
//      这样 200 JSON 错误体、SSE error 事件也能被识别为可重试错误并切 Key 重来。

import { readErrorBody } from './agent/stability.js';
import { markKeyCooldown, keyCooldownRemaining } from './channel.js';

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

// 限流/过载关键字：覆盖英文错误码与常见中文网关文案
const THROTTLE_RE = /(too many requests|throttl|rate[\s_-]?limit|ratelimit|overloaded|over capacity|server is busy|concurrency|requests per minute|tokens per minute|\bqps\b|\brpm\b|\btpm\b|quota|请求过于频繁|请求太频繁|访问频繁|操作频繁|频率限制|限流|服务繁忙|服务过载|负载过高|繁忙)/i;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envInt(env, name, fallback, min, max) {
  const raw = env && env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function isAbortError(e) {
  const nm = e && e.name ? String(e.name) : '';
  const msg = String((e && e.message) || '');
  return nm === 'AbortError' || nm === 'TimeoutError' || /abort/i.test(msg);
}

function parseRetryAfterHeader(resp) {
  let ms = 0;
  try {
    const h = resp && resp.headers;
    if (!h) return 0;
    const ra = h.get('retry-after') || h.get('Retry-After');
    if (ra) {
      const s = String(ra).trim();
      if (/^\d+(\.\d+)?$/.test(s)) {
        ms = Math.max(ms, Math.round(parseFloat(s) * 1000));
      } else {
        const t = Date.parse(s);
        if (Number.isFinite(t)) ms = Math.max(ms, t - Date.now());
      }
    }
    const ram = h.get('retry-after-ms') || h.get('x-retry-after-ms');
    if (ram && /^\d+(\.\d+)?$/.test(String(ram).trim())) {
      ms = Math.max(ms, Math.round(parseFloat(String(ram).trim())));
    }
  } catch (e) {}
  return ms;
}

// 解析 Retry-After：响应头优先，其次 JSON 响应体里的 retry_after 字段
function parseRetryAfterMs(resp, bodyText) {
  let ms = parseRetryAfterHeader(resp);
  if (!ms && bodyText) {
    try {
      const j = JSON.parse(bodyText);
      const cand = j && (j.retry_after || j.retryAfter
        || (j.error && (j.error.retry_after || j.error.retryAfter)));
      if (typeof cand === 'number' && cand > 0) {
        ms = Math.round(cand < 1000 ? cand * 1000 : cand);
      } else if (typeof cand === 'string' && /^\d+(\.\d+)?$/.test(cand.trim())) {
        ms = Math.round(parseFloat(cand.trim()) * 1000);
      }
    } catch (e) {}
  }
  if (!(ms > 0)) return 0;
  return Math.min(ms, 60000);
}

function classifyUpstreamFailure(status, bodyText, resp) {
  const code = Number(status) || 0;
  const text = String(bodyText || '');
  const throttled = code === 429 || THROTTLE_RE.test(text);
  const transient = RETRYABLE_STATUS.has(code) || (code >= 520 && code <= 529);
  const keyError = code === 401 || code === 403;
  return {
    status: code,
    throttled,
    transient,
    keyError,
    retryable: throttled || transient || keyError,
    retryAfterMs: parseRetryAfterMs(resp, text),
  };
}

// 把上游 error 对象/字符串（HTTP 错误体、SSE error 事件、200 JSON 错误体）统一成带元数据的 Error
function makeUpstreamError(errLike, status, extra) {
  let message = '';
  let type = '';
  let code = '';
  let retryAfter = 0;
  if (typeof errLike === 'string') {
    message = errLike;
  } else if (errLike && typeof errLike === 'object') {
    message = errLike.message || errLike.msg || '';
    type = errLike.type || '';
    code = errLike.code || '';
    const ra = errLike.retry_after || errLike.retryAfter;
    if (typeof ra === 'number' && ra > 0) retryAfter = Math.round(ra < 1000 ? ra * 1000 : ra);
    else if (typeof ra === 'string' && /^\d+(\.\d+)?$/.test(ra.trim())) retryAfter = Math.round(parseFloat(ra.trim()) * 1000);
    if (!message) {
      try { message = JSON.stringify(errLike); } catch (e) { message = String(errLike); }
    }
  }
  const st = Number(status) || 0;
  const probe = [message, type, code].join(' ');
  const cls = classifyUpstreamFailure(st, probe, null);
  const err = new Error(message || ('上游返回错误' + (st ? ' (' + st + ')' : '')));
  err.name = 'UpstreamSSEError';
  err.upstreamStatus = st;
  err.upstreamType = type;
  err.upstreamCode = code;
  err.throttled = cls.throttled;
  err.retryable = cls.retryable;
  err.retryAfterMs = Math.min(60000, Math.max(retryAfter, (extra && extra.retryAfterMs) || 0));
  return err;
}

function isRetryableUpstreamError(e) {
  if (!e) return false;
  if (typeof e.retryable === 'boolean') return e.retryable;
  const text = [e.message, e.upstreamType, e.upstreamCode, e.name].join(' ');
  return THROTTLE_RE.test(text);
}

function buildCandidates(cfg) {
  const list = [];
  const seen = new Set();
  const push = (url, key) => {
    if (!url || !key) return;
    const id = String(url) + '\0' + String(key);
    if (seen.has(id)) return;
    seen.add(id);
    list.push({ url: String(url), key: String(key) });
  };
  const primaryKeys = Array.isArray(cfg.channelKeys) && cfg.channelKeys.length
    ? cfg.channelKeys
    : (cfg.currentApiKey ? [cfg.currentApiKey] : []);
  const start = Math.max(0, primaryKeys.indexOf(cfg.currentApiKey));
  for (let i = 0; i < primaryKeys.length; i++) {
    push(cfg.apiUrl, primaryKeys[(start + i) % primaryKeys.length]);
  }
  const fallback = Array.isArray(cfg.fallbackChannels) ? cfg.fallbackChannels : [];
  for (const ch of fallback) {
    if (!ch || !ch.url || !Array.isArray(ch.keys)) continue;
    for (const k of ch.keys) push(ch.url, k);
  }
  return list;
}

function backoffDelay(round, baseDelayMs, jitterOn) {
  const exp = Math.min(Math.max(0, round), 4);
  const raw = baseDelayMs * Math.pow(2, exp);
  if (!jitterOn) return Math.round(raw);
  const j = raw * 0.2 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(raw + j));
}

// 限流退避基数：429/Throttling.* 不是普通抖动，400ms 起的连打只会把限流窗口一直顶满。
// 把限流类的退避基数放大到 3 倍（默认 400 → 1200ms，之后 2.4s / 4.8s / 8s），
// 仍受 API_RETRY_BASE_MS / API_RETRY_MAX_WAIT_MS 控制（测试里可压到毫秒级）。
function throttleBaseMs(baseDelayMs) {
  return Math.min(Math.max(baseDelayMs * 3, baseDelayMs), 3000);
}

// 合并「单次尝试超时」与「调用方取消信号」；返回 cleanup 用于移除监听，避免长生命周期
// 的 request.signal 上挂满监听器（客户端断开时请求必须立刻停止，不能继续在后台打上游）。
function combineAttemptSignal(timeoutMs, external) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return { signal: timeout, cleanup: null };
  if (typeof AbortSignal.any === 'function') {
    try { return { signal: AbortSignal.any([timeout, external]), cleanup: null }; } catch (e) {}
  }
  const ctrl = new AbortController();
  const onAbort = () => { try { ctrl.abort(); } catch (e) {} };
  if (external.aborted) onAbort();
  else external.addEventListener('abort', onAbort, { once: true });
  timeout.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      try { external.removeEventListener('abort', onAbort); } catch (e) {}
      try { timeout.removeEventListener('abort', onAbort); } catch (e) {}
    },
  };
}

/**
 * 带重试/多 Key 轮换/冷却/退避的上游 POST 请求。
 *
 * @param {object} env
 * @param {object} cfg buildAIRequest 的返回值
 * @param {object} opts
 *   deadline      绝对时间戳（毫秒），超过后不再发起新尝试
 *   timeoutMs     单次尝试超时（默认 60000，会被剩余时间收紧）
 *   reserveMs     预留给调用方收尾的时间（默认 0）
 *   maxAttempts   总尝试次数上限（默认按候选数计算：单 Key 4 次，多 Key 每 Key 约 2 次，最多 8 次）
 *   handleResponse async (resp, meta) => result，解析/读取响应；抛出的可重试错误会触发换 Key 重试
 *   onRetry       (info) => void，每次等待/切换前回调（用于进度提示）
 *   signal        可选 AbortSignal：调用方取消（如浏览器断开）时立刻中止在飞请求且不再重试
 *   fetchImpl     可选 fetch 注入（测试用）
 * @returns {Promise<object>} 成功：{ ok:true, resp, result?, key, url, attempts }；
 *   失败：{ ok:false, kind:'http'|'network'|'handler'|'config', status, bodyText, error, errorObj?, throttled, retryable, attempts }
 */
async function requestUpstreamInner(env, cfg, opts = {}) {
  if (!cfg || cfg.error || !cfg.apiUrl) {
    return {
      ok: false, kind: 'config', status: 0, attempts: 0, throttled: false, retryable: false,
      error: (cfg && cfg.error) || '上游地址缺失',
    };
  }
  const candidates = buildCandidates(cfg);
  if (!candidates.length) {
    return { ok: false, kind: 'config', status: 0, attempts: 0, throttled: false, retryable: false, error: '没有可用的 API Key' };
  }

  const now0 = Date.now();
  const deadline = Number(opts.deadline) > 0 ? Number(opts.deadline) : now0 + 60000;
  const reserveMs = Math.max(0, Number(opts.reserveMs) || 0);
  const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 60000);
  const baseDelayMs = envInt(env, 'API_RETRY_BASE_MS', 400, 0, 10000);
  const maxWaitMs = envInt(env, 'API_RETRY_MAX_WAIT_MS', 8000, 1, 60000);
  const jitterOn = !(env && String(env.API_RETRY_JITTER) === '0');
  const defaultMaxAttempts = Math.min(10, Math.max(5, candidates.length * 2));
  const maxAttempts = opts.maxAttempts > 0
    ? Math.max(1, Math.min(12, Math.floor(opts.maxAttempts)))
    : envInt(env, 'API_RETRY_MAX_ATTEMPTS', defaultMaxAttempts, 1, 12);
  const fetchImpl = opts.fetchImpl || fetch;
  // 请求体只序列化一次：重试/切 Key 时 payload 完全相同，旧版每次尝试都重新
  // JSON.stringify 整个上下文（多步 Agent 的长上下文在 429 重试时是纯浪费）。
  let payloadBody;
  try {
    payloadBody = JSON.stringify(cfg.payload);
  } catch (e) {
    return { ok: false, kind: 'config', status: 0, attempts: 0, throttled: false, retryable: false, error: '请求体序列化失败' };
  }
  const extraHeaders = opts.headers && typeof opts.headers === 'object' ? opts.headers : null;
  const handleResponse = typeof opts.handleResponse === 'function' ? opts.handleResponse : null;
  const onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null;
  const externalSignal = opts.signal && typeof opts.signal.aborted === 'boolean' ? opts.signal : null;

  const notifyRetry = (info) => {
    if (!onRetry) return;
    try { onRetry(info); } catch (e) {}
  };
  const canWait = (ms) => {
    const remain = deadline - Date.now() - reserveMs;
    return remain > 0 && ms <= remain;
  };

  let attempts = 0;
  let cursor = 0;
  let round = 0;
  let sinceSleep = 0;
  let lastFailure = {
    kind: 'network', status: 0, throttled: false, retryable: true,
    error: '上游请求失败', bodyText: '',
  };

  // 选下一个候选：优先未冷却的 Key；全部冷却则返回最早到期的时间用于等待
  const pick = () => {
    const n = candidates.length;
    let freeIdx = -1;
    let minRem = Infinity;
    let minIdx = cursor % n;
    for (let off = 0; off < n; off++) {
      const i = (cursor + off) % n;
      const rem = keyCooldownRemaining(candidates[i].url, candidates[i].key);
      if (rem <= 0) {
        if (freeIdx < 0) freeIdx = i;
      } else if (rem < minRem) {
        minRem = rem;
        minIdx = i;
      }
    }
    if (freeIdx >= 0) return { index: freeIdx, waitMs: 0 };
    return { index: minIdx, waitMs: minRem === Infinity ? 0 : minRem };
  };

  const throttleAttemptCap = (env && env.API_RETRY_MAX_ATTEMPTS !== undefined && env.API_RETRY_MAX_ATTEMPTS !== '')
    ? maxAttempts : Math.min(maxAttempts, 3);

  const afterFailureSleep = async () => {
    if (attempts >= maxAttempts) return false;
    // 限流（RPM/TPM 类）默认最多打 3 次：重试本身也计入上游的请求速率，5 次连打会把
    // 限流窗口顶满、连兜底请求也一起 429。显式配置 API_RETRY_MAX_ATTEMPTS 时尊重配置。
    if (lastFailure.throttled && attempts >= throttleAttemptCap) return false;
    if (sinceSleep < candidates.length) return true;
    let minRem = Infinity;
    for (const c of candidates) {
      const r = keyCooldownRemaining(c.url, c.key);
      if (r > 0 && r < minRem) minRem = r;
    }
    const backoff = backoffDelay(round, lastFailure.throttled ? throttleBaseMs(baseDelayMs) : baseDelayMs, jitterOn);
    let wait = Math.max(backoff, minRem === Infinity ? 0 : minRem);
    if (wait > maxWaitMs) wait = maxWaitMs;
    if (wait > 0) {
      if (!canWait(wait)) return false;
      notifyRetry({
        attempt: attempts, status: lastFailure.status || 0,
        throttled: !!lastFailure.throttled, waitMs: wait, kind: lastFailure.kind,
      });
      await sleepMs(wait);
    }
    sinceSleep = 0;
    round += 1;
    return true;
  };

  while (attempts < maxAttempts) {
    if (externalSignal && externalSignal.aborted) {
      lastFailure = { ...lastFailure, aborted: true, timeout: false, retryable: false, error: '请求已取消' };
      break;
    }
    if (Date.now() >= deadline - reserveMs) {
      lastFailure = { ...lastFailure, aborted: true, timeout: true };
      break;
    }
    const pk = pick();
    if (pk.waitMs > 0) {
      const wait = Math.min(Math.ceil(pk.waitMs), maxWaitMs > 0 ? maxWaitMs : Math.ceil(pk.waitMs));
      if (!canWait(wait)) {
        lastFailure = { ...lastFailure, aborted: true, timeout: true };
        break;
      }
      notifyRetry({
        attempt: attempts, status: lastFailure.status || 0,
        throttled: !!lastFailure.throttled, waitMs: wait, kind: 'cooldown',
      });
      if (wait > 0) await sleepMs(wait);
      cursor = pk.index;
      sinceSleep = 0;
      round += 1;
      continue;
    }

    const cand = candidates[pk.index];
    cursor = (pk.index + 1) % candidates.length;
    attempts += 1;
    sinceSleep += 1;

    const remain = deadline - Date.now() - reserveMs;
    if (remain <= 0) {
      lastFailure = { ...lastFailure, aborted: true, timeout: true };
      break;
    }
    const attemptTimeout = Math.max(1000, Math.min(timeoutMs, remain));

    let resp = null;
    const attemptSig = combineAttemptSignal(attemptTimeout, externalSignal);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (extraHeaders) {
        for (const k of Object.keys(extraHeaders)) headers[k] = extraHeaders[k];
      }
      headers['Authorization'] = 'Bearer ' + cand.key;
      resp = await fetchImpl(cand.url, {
        method: 'POST',
        headers,
        body: payloadBody,
        signal: attemptSig.signal,
      });
    } catch (e) {
      const aborted = isAbortError(e) || !!(externalSignal && externalSignal.aborted);
      const msg = (e && e.message) ? String(e.message) : String(e);
      lastFailure = {
        kind: 'network', error: (externalSignal && externalSignal.aborted) ? '请求已取消' : (msg || '网络错误'), errorObj: e, status: 0,
        aborted, timeout: aborted && !(externalSignal && externalSignal.aborted), throttled: false, retryable: !aborted,
        key: cand.key, url: cand.url, bodyText: '',
      };
      if (aborted) break;
      if (!(await afterFailureSleep())) break;
      continue;
    } finally {
      if (attemptSig.cleanup) attemptSig.cleanup();
    }

    if (resp && resp.ok) {
      if (!handleResponse) {
        return { ok: true, resp, key: cand.key, url: cand.url, attempts };
      }
      try {
        const result = await handleResponse(resp, { attempt: attempts, key: cand.key, url: cand.url });
        return { ok: true, resp, result, key: cand.key, url: cand.url, attempts };
      } catch (e) {
        try { if (resp.body && !resp.bodyUsed) await resp.body.cancel(); } catch (e2) {}
        const retryable = isRetryableUpstreamError(e);
        const st = Number(e && e.upstreamStatus) || resp.status;
        const throttled = !!(e && e.throttled);
        const msg = (e && e.message) ? String(e.message) : String(e);
        if (!retryable) {
          return {
            ok: false, kind: 'handler', status: st, bodyText: msg, error: msg,
            errorObj: e, throttled, retryable: false, key: cand.key, url: cand.url, attempts,
          };
        }
        lastFailure = {
          kind: 'handler', status: st, bodyText: msg, error: msg,
          errorObj: e, throttled, retryable: true, key: cand.key, url: cand.url,
        };
        const cooldown = Number(e && e.retryAfterMs) > 0
          ? Number(e.retryAfterMs)
          : backoffDelay(round, throttled ? throttleBaseMs(baseDelayMs) : baseDelayMs, jitterOn);
        markKeyCooldown(cand.url, cand.key, cooldown);
      }
    } else if (resp) {
      const bodyText = await readErrorBody(resp, 2048);
      const cls = classifyUpstreamFailure(resp.status, bodyText, resp);
      lastFailure = {
        kind: 'http', status: resp.status, bodyText,
        error: bodyText || ('HTTP ' + resp.status),
        throttled: cls.throttled, retryable: cls.retryable, keyError: cls.keyError,
        key: cand.key, url: cand.url,
      };
      if (!cls.retryable) break;
      if (cls.keyError && candidates.length <= 1) break;
      if (cls.retryAfterMs > 0 || cls.throttled) {
        const cooldown = cls.retryAfterMs > 0 ? cls.retryAfterMs
          : backoffDelay(round, cls.throttled ? throttleBaseMs(baseDelayMs) : baseDelayMs, jitterOn);
        markKeyCooldown(cand.url, cand.key, cooldown);
      }
    }

    if (!(await afterFailureSleep())) break;
  }

  const out = { ok: false, ...lastFailure, attempts };
  if (out.throttled && (!out.status || out.status < 400)) out.status = 429;
  return out;
}

// ==================== 上游并发闸门（v7.53.2） ====================
// 默认按上游 URL 全局串行（UPSTREAM_CONCURRENCY=1）：同一时刻只允许 1 个在飞请求。
// ModelScope API-Inference 等免费/低档位推理「原则上以保障单开发者单并发正常使用为目标」，
// 同一账号只要有两个请求重叠（多标签页、多会话、多端、重试与上一步的流式连接重叠）就会 429。
// 单用户自托管场景下串行几乎没有代价，却能彻底消除「自己撞自己」；多用户并发场景可调大（1~8）。
const upstreamSlots = new Map();
function upstreamConcurrency(env) {
  const n = parseInt(env && env.UPSTREAM_CONCURRENCY, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(8, n);
}
async function withUpstreamSlot(env, url, fn) {
  const limit = upstreamConcurrency(env);
  const key = String(url || 'default');
  let slot = upstreamSlots.get(key);
  if (!slot) { slot = { active: 0, queue: [] }; upstreamSlots.set(key, slot); }
  if (slot.active >= limit) {
    await new Promise((resolve) => slot.queue.push(resolve));
  } else {
    slot.active += 1;
  }
  try {
    return await fn();
  } finally {
    const next = slot.queue.shift();
    if (next) {
      next(); // 名额直接转交给下一个等待者（active 不变）
    } else {
      slot.active -= 1;
      if (slot.active <= 0 && upstreamSlots.get(key) === slot) upstreamSlots.delete(key);
    }
  }
}

// 统一入口：先拿到上游并发名额，再进入重试/轮换逻辑
async function requestUpstream(env, cfg, opts = {}) {
  const url = (cfg && cfg.apiUrl) || '';
  if (!url) return requestUpstreamInner(env, cfg, opts);
  return withUpstreamSlot(env, url, () => requestUpstreamInner(env, cfg, opts));
}

// 非流式 JSON 上游调用：解析响应体并识别「200 里包着 error」的网关错误体
async function requestUpstreamJson(env, cfg, opts = {}) {
  const r = await requestUpstream(env, cfg, {
    ...opts,
    handleResponse: async (resp) => {
      const text = await resp.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (e) {
        const err = new Error('上游返回了无法解析的响应');
        err.retryable = false;
        throw err;
      }
      if (data && data.error && !data.choices && !data.data) {
        throw makeUpstreamError(data.error, resp.status);
      }
      return data;
    },
  });
  if (!r.ok) return r;
  return { ok: true, data: r.result, resp: r.resp, key: r.key, url: r.url, attempts: r.attempts };
}

export {
  requestUpstream,
  requestUpstreamJson,
  classifyUpstreamFailure,
  parseRetryAfterMs,
  makeUpstreamError,
  isRetryableUpstreamError,
  buildCandidates,
  THROTTLE_RE,
};
