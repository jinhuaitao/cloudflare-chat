// 上游 429 / 限流重试回归测试（v7.46.0）
// 覆盖：错误分类、Retry-After、多 Key 切换、Key 冷却、单 Key 退避、同模型备用通道、
// HTTP 200 错误体、SSE 流中途 error 事件回滚、收尾作答重试、Web 非 Agent 路径、全失败提示。

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../_worker.js';
import { tgAgentChat } from '../src/agent/loop.js';
import { buildAIRequest, resetChannelConfigCache, markKeyCooldown, keyCooldownRemaining } from '../src/channel.js';
import {
  requestUpstreamJson, classifyUpstreamFailure, parseRetryAfterMs, makeUpstreamError, buildCandidates,
} from '../src/upstream-client.js';

const THROTTLE_OBJ = {
  error: {
    message: 'An error occurred in model serving, error message is: [Too many requests.]',
    id: '937d79c3-89a7-99d9-a7b4-72cf17730d6d',
    type: 'Throttling.ServiceOverloaded',
    code: 'Throttling.ServiceOverloaded',
  },
};
const THROTTLE_BODY = JSON.stringify(THROTTLE_OBJ);

const noopTgApi = async () => ({ ok: true, json: async () => ({}) });

function fastEnv(extra) {
  resetChannelConfigCache();
  return {
    API_URL_1: 'https://mock.local/v1/chat/completions',
    API_KEY_1: 'k1',
    MODEL_1: 'mock-model:Mock',
    AGENT_MAX_STEPS: '6',
    API_RETRY_BASE_MS: '1',
    API_RETRY_MAX_WAIT_MS: '20',
    API_RETRY_JITTER: '0',
    ...extra,
  };
}

function sse(events) {
  const body = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function delta(content) {
  return { choices: [{ delta: { content } }] };
}

function toolDelta(index, id, name, args) {
  return {
    choices: [{
      delta: {
        tool_calls: [{ index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
  };
}

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const auth = init && init.headers ? (init.headers.Authorization || init.headers.authorization) : '';
    calls.push({ url: String(url), auth: auth || '' });
    return handler(String(url), init, calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// ==================== 错误分类与头解析 ====================

test('429 限流错误分类：识别 Throttling.ServiceOverloaded 与 Too many requests', () => {
  const cls = classifyUpstreamFailure(429, THROTTLE_BODY, null);
  assert.equal(cls.throttled, true);
  assert.equal(cls.retryable, true);
  assert.equal(cls.retryAfterMs, 0);

  // 400 参数错误不能误判为可重试（否则会白白重试并拖慢首字）
  const bad = classifyUpstreamFailure(400, '{"error":"tools not supported"}', null);
  assert.equal(bad.throttled, false);
  assert.equal(bad.retryable, false);

  // 瞬时 5xx 可重试
  assert.equal(classifyUpstreamFailure(503, 'busy', null).retryable, true);
  assert.equal(classifyUpstreamFailure(502, 'bad gateway', null).retryable, true);

  // HTTP 200 响应体里包着限流错误：同样识别为限流
  const wrapped = classifyUpstreamFailure(200, THROTTLE_BODY, null);
  assert.equal(wrapped.throttled, true);
  assert.equal(wrapped.retryable, true);
});

test('parseRetryAfterMs 解析秒数 / retry-after-ms / HTTP 日期 / 响应体 retry_after', () => {
  const r1 = new Response('', { status: 429, headers: { 'Retry-After': '2' } });
  assert.equal(parseRetryAfterMs(r1, ''), 2000);

  const r2 = new Response('', { status: 429, headers: { 'retry-after-ms': '1500' } });
  assert.equal(parseRetryAfterMs(r2, ''), 1500);

  const r3 = new Response('', { status: 429, headers: { 'Retry-After': new Date(Date.now() + 3000).toUTCString() } });
  const ms3 = parseRetryAfterMs(r3, '');
  assert.ok(ms3 >= 1000 && ms3 <= 4000, 'HTTP 日期应换算为剩余毫秒：' + ms3);

  const r4 = new Response('', { status: 429 });
  assert.equal(parseRetryAfterMs(r4, '{"error":{"retry_after":1.5}}'), 1500);
});

test('makeUpstreamError 保留上游错误类型并标记可重试', () => {
  const e = makeUpstreamError(THROTTLE_OBJ.error, 200);
  assert.equal(e.name, 'UpstreamSSEError');
  assert.equal(e.throttled, true);
  assert.equal(e.retryable, true);
  assert.equal(e.upstreamType, 'Throttling.ServiceOverloaded');
  assert.equal(e.upstreamCode, 'Throttling.ServiceOverloaded');
  assert.match(e.message, /Too many requests/);
});

// ==================== 通道配置与 Key 冷却 ====================

test('buildAIRequest 在 Key 冷却期内跳过被限流的 Key', () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  const url = env.API_URL_1;
  const r1 = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(r1.currentApiKey, 'k1');

  markKeyCooldown(url, 'k2', 10000);
  const r2 = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(r2.currentApiKey, 'k1', '轮询到冷却中的 k2 时应跳过');
  assert.ok(keyCooldownRemaining(url, 'k2') > 0);

  resetChannelConfigCache();
  assert.equal(keyCooldownRemaining(url, 'k2'), 0, 'reset 应清空冷却表');
});

test('只探测通道类型的 buildAIRequest 不消耗多 Key 轮询位', () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  const probe = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], false, undefined, { advanceKey: false });
  assert.equal(probe.currentApiKey, 'k1');
  const real1 = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(real1.currentApiKey, 'k1', '探测不应把第一把 Key 轮空');
  const real2 = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(real2.currentApiKey, 'k2');
});

test('buildCandidates 覆盖主通道全部 Key 与同模型备用通道', () => {
  const env = fastEnv({
    API_KEY_1: 'k1,k2',
    API_URL_2: 'https://backup.local/v1/chat/completions',
    API_KEY_2: 'k3',
    MODEL_2: 'mock-model:Mock',
  });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(cfg.currentApiKey, 'k1');
  const cands = buildCandidates(cfg);
  assert.deepEqual(cands.map(c => c.key), ['k1', 'k2', 'k3']);
  assert.equal(cands[2].url, 'https://backup.local/v1/chat/completions');
});

// ==================== Agent 主循环：多 Key / 单 Key / 各种 429 形态 ====================

test('Agent 遇到 429 自动切换下一个 Key 并成功', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 429, headers: { 'Content-Type': 'application/json' } });
    return sse([delta('切换 Key 后成功')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-multi', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('切换 Key 后成功'));
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].auth, calls[1].auth, '第二次请求必须换用另一个 Key');
    assert.deepEqual(calls.map(c => c.auth).sort(), ['Bearer k1', 'Bearer k2']);
  });
});

test('单 Key 连续 429 按退避重试后成功', async () => {
  const env = fastEnv();
  await withFetch(async (url, init, n) => {
    if (n <= 2) return new Response(THROTTLE_BODY, { status: 429 });
    return sse([delta('重试成功')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-single', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('重试成功'));
    assert.equal(calls.length, 3);
  });
});

test('网络异常自动重试并切换 Key', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) throw new Error('fetch failed');
    return sse([delta('网络恢复')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-net', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('网络恢复'));
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].auth, calls[1].auth, '网络失败后应切换另一个 Key');
  });
});

test('上游以 HTTP 200 返回 Throttling 错误体时自动重试', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
    return sse([delta('200 错误体重试成功')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-200', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('200 错误体重试成功'));
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].auth, calls[1].auth, '200 错误体也应触发切 Key 重试');
  });
});

test('SSE 流中途下发限流 error 事件时回滚已输出内容并切 Key 重试', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) {
      return sse([
        delta('半截内容'),
        { error: { message: 'Too many requests.', type: 'Throttling.ServiceOverloaded', code: 'Throttling.ServiceOverloaded' } },
      ]);
    }
    return sse([delta('完整回答')]);
  }, async (calls) => {
    const deltas = [];
    let resets = 0;
    const r = await tgAgentChat(env, noopTgApi, 'retry-sse', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, {
        maxRuntimeMs: 30000,
        onDelta: async (t) => { deltas.push(t); },
        onReset: async () => { resets += 1; },
      });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.text, '完整回答');
    assert.equal(resets, 1, '已透传内容后遇到限流必须先回滚');
    assert.ok(deltas.includes('半截内容') && deltas.includes('完整回答'));
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].auth, calls[1].auth);
  });
});

test('全部 Key 持续 429 时按上限重试并给出友好提示', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2', API_RETRY_MAX_ATTEMPTS: '4' });
  await withFetch(async () => new Response(THROTTLE_BODY, { status: 429 }), async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-all-fail', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.match(r.error || '', /API 报错 \(429\)/);
    assert.match(r.error || '', /限流|繁忙/);
    // 前 4 次是 Agent 步内的重试（按上限轮换 Key），之后是 v7.53.1 的轻量兜底请求（最多 2 次）
    assert.equal(calls.length, 6);
    assert.deepEqual(calls.slice(0, 4).map(c => c.auth).sort(), ['Bearer k1', 'Bearer k1', 'Bearer k2', 'Bearer k2']);
    assert.notEqual(calls[0].auth, calls[1].auth, '重试应在 Key 之间轮换');
    assert.equal(calls[2].auth, calls[0].auth, '第二轮回到第一个 Key');
  });
});

test('主通道 429 时自动切换到同模型的备用通道', async () => {
  const env = fastEnv({
    API_URL_1: 'https://primary.local/v1/chat/completions',
    API_KEY_1: 'k1',
    API_URL_2: 'https://backup.local/v1/chat/completions',
    API_KEY_2: 'k2',
    MODEL_2: 'mock-model:Mock',
  });
  await withFetch(async (url) => {
    if (url.includes('primary.local')) return new Response(THROTTLE_BODY, { status: 429 });
    return sse([delta('备用通道成功')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-fallback', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('备用通道成功'));
    assert.deepEqual(calls.map(c => c.url), [
      'https://primary.local/v1/chat/completions',
      'https://backup.local/v1/chat/completions',
    ]);
  });
});

test('收尾作答遇到 429 会重试并保留最终答案', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2', AGENT_MAX_STEPS: '1' });
  await withFetch(async (url, init, n) => {
    if (n === 1) return sse([toolDelta(0, 'c1', 'calculate', { expression: '1+1' })]);
    if (n === 2) return new Response(THROTTLE_BODY, { status: 429 });
    return sse([delta('收尾成功：答案是 2。')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'retry-wrap', 'mock-model',
      [{ role: 'user', content: '算一下 1+1' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(r.text.includes('收尾成功'), r.text);
    assert.equal(calls.length, 3);
  });
});

// ==================== 非流式 JSON 路径 ====================

test('429 携带 Retry-After 时按其时长等待后再重试', async () => {
  const env = fastEnv({ API_RETRY_MAX_WAIT_MS: '1000' });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], false);
  const retryInfos = [];
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 429, headers: { 'Retry-After': '0.05' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }, async (calls) => {
    const r = await requestUpstreamJson(env, cfg, {
      deadline: Date.now() + 5000,
      timeoutMs: 2000,
      onRetry: (info) => retryInfos.push(info),
    });
    assert.equal(r.ok, true);
    assert.equal(r.data.choices[0].message.content, 'ok');
    assert.equal(calls.length, 2);
    assert.ok(retryInfos.length >= 1, '应触发一次重试等待');
    assert.ok(retryInfos[0].waitMs >= 40, '应按 Retry-After 等待约 50ms：' + JSON.stringify(retryInfos[0]));
  });
});

test('requestUpstreamJson 识别 HTTP 200 限流错误体并重试成功', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], false);
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'json-ok' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }, async (calls) => {
    const r = await requestUpstreamJson(env, cfg, { deadline: Date.now() + 5000, timeoutMs: 2000 });
    assert.equal(r.ok, true);
    assert.equal(r.data.choices[0].message.content, 'json-ok');
    assert.equal(calls.length, 2);
  });
});

test('非限流的 400 不重试，直接返回错误', async () => {
  const env = fastEnv();
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], false);
  await withFetch(async () => new Response('{"error":"tools not supported"}', { status: 400 }), async (calls) => {
    const r = await requestUpstreamJson(env, cfg, { deadline: Date.now() + 5000, timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(calls.length, 1);
  });
});

// ==================== Web 非 Agent 路径 ====================

test('/api/chat 非 Agent 路径遇到 429 自动切 Key 重试成功', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 429, headers: { 'Content-Type': 'application/json' } });
    return sse([delta('网页端重试成功')]);
  }, async (calls) => {
    const req = new Request('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    });
    const resp = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.ok(text.includes('网页端重试成功'), text.slice(0, 200));
    assert.deepEqual(calls.map(c => c.auth), ['Bearer k1', 'Bearer k2']);
  });
});

test('/api/chat 识别 HTTP 200 的限流错误体并重试成功', async () => {
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  await withFetch(async (url, init, n) => {
    if (n === 1) return new Response(THROTTLE_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok-json' } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }, async (calls) => {
    const req = new Request('https://example.com/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    });
    const resp = await worker.fetch(req, env, { waitUntil() {} });
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.ok(text.includes('ok-json'), text.slice(0, 200));
    assert.equal(calls.length, 2);
  });
});

test('重试 / 切 Key 时请求体只序列化一次', async () => {
  resetChannelConfigCache();
  const env = fastEnv({ API_KEY_1: 'k1,k2' });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: '你好' }], true);
  const marker = '__SERIALIZE_ONCE__';
  cfg.payload = { ...cfg.payload, marker };
  let stringifies = 0;
  const origStringify = JSON.stringify;
  JSON.stringify = function (value, ...rest) {
    if (value && typeof value === 'object' && value.marker === marker) stringifies += 1;
    return origStringify.call(JSON, value, ...rest);
  };
  try {
    await withFetch(async (url, init, n) => {
      if (n === 1) return new Response('too many requests', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }, async () => {
      const r = await requestUpstreamJson(env, cfg, {
        deadline: Date.now() + 5000, timeoutMs: 1000, maxAttempts: 3,
      });
      assert.equal(r.ok, true);
    });
    assert.equal(stringifies, 1, '两次尝试应共用同一份请求体字符串，实际序列化 ' + stringifies + ' 次');
  } finally {
    JSON.stringify = origStringify;
  }
});
