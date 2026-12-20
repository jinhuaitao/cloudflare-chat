// 限流与并发防护回归测试（v7.53.0）：
//   1) 429 / Throttling.ServiceOverloaded 退避基数放大 3 倍（不再 400ms 连打 5 次）；
//   2) 调用方取消信号（客户端断开）立刻中止在飞请求且不再重试；
//   3) 已取消的 Agent 请求不发起任何上游调用；
//   4) 同一会话并发两轮串行执行，不出现并发上游请求；
//   5) Agent 多步之间保留 AGENT_STEP_GAP_MS 间隔；
//   6) Web Agent 客户端断开后不再请求上游。

import test from 'node:test';
import assert from 'node:assert/strict';

import { tgAgentChat } from '../src/agent/loop.js';
import { requestUpstream } from '../src/upstream-client.js';
import { buildAIRequest, resetChannelConfigCache } from '../src/channel.js';
import { handleWebAgent } from '../src/web-agent.js';

const THROTTLE_BODY = JSON.stringify({
  error: {
    message: 'An error occurred in model serving, error message is: [Too many requests.]',
    id: '937d79c3-89a7-99d9-a7b4-72cf17730d6d',
    type: 'Throttling.ServiceOverloaded',
    code: 'Throttling.ServiceOverloaded',
  },
});

const noopTgApi = async () => ({ ok: true, json: async () => ({}) });

function baseEnv(extra) {
  resetChannelConfigCache();
  return {
    API_URL_1: 'https://mock.local/v1/chat/completions',
    API_KEY_1: 'k1',
    MODEL_1: 'mock-model:Mock',
    API_RETRY_BASE_MS: '1',
    API_RETRY_MAX_WAIT_MS: '20',
    API_RETRY_JITTER: '0',
    AGENT_STEP_GAP_MS: '0',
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
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('限流重试退避基数放大 3 倍（不再短间隔连打）', async () => {
  const env = baseEnv({ API_RETRY_BASE_MS: '100', API_RETRY_MAX_WAIT_MS: '5000' });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true, []);
  const infos = [];
  let n = 0;
  const r = await requestUpstream(env, cfg, {
    deadline: Date.now() + 15000,
    timeoutMs: 2000,
    onRetry: (info) => infos.push(info),
    fetchImpl: async () => {
      n += 1;
      if (n <= 2) return new Response(THROTTLE_BODY, { status: 429 });
      return sse([delta('ok')]);
    },
  });
  assert.equal(r.ok, true);
  assert.ok(infos.length >= 2, '应至少有两次退避等待');
  assert.ok(infos[0].waitMs >= 300, '首次限流退避应 ≥ 3×base(100)=300ms，实际 ' + infos[0].waitMs);
  assert.ok(infos[1].waitMs >= 600, '第二次限流退避应 ≥ 600ms，实际 ' + infos[1].waitMs);
});

test('调用方取消信号立刻中止在飞请求且不再重试', async () => {
  const env = baseEnv({ API_RETRY_BASE_MS: '50', API_RETRY_MAX_WAIT_MS: '2000' });
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true, []);
  const ac = new AbortController();
  let calls = 0;
  const r = await requestUpstream(env, cfg, {
    deadline: Date.now() + 8000,
    timeoutMs: 5000,
    signal: ac.signal,
    fetchImpl: (url, init) => {
      calls += 1;
      return new Promise((_, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal.aborted) { onAbort(); return; }
        init.signal.addEventListener('abort', onAbort, { once: true });
        setTimeout(() => ac.abort(), 20);
      });
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.aborted, true);
  assert.equal(calls, 1, '取消后不应继续重试');
});

test('已取消的 Agent 请求不发起任何上游调用', async () => {
  const env = baseEnv();
  await withFetch(async () => sse([delta('不该出现')]), async (calls) => {
    const ac = new AbortController();
    ac.abort();
    const r = await tgAgentChat(env, noopTgApi, 'abort-chat', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000, signal: ac.signal });
    assert.equal(r.aborted, true);
    assert.equal(calls.length, 0, '已取消的请求不应打上游');
  });
});

test('同一会话并发两轮串行执行，不出现并发上游请求', async () => {
  const env = baseEnv();
  let inFlight = 0;
  let maxInFlight = 0;
  await withFetch(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 40));
    inFlight -= 1;
    return sse([delta('ok')]);
  }, async () => {
    const p1 = tgAgentChat(env, noopTgApi, 'same-chat', 'mock-model',
      [{ role: 'user', content: '第一条' }], false, null, { maxRuntimeMs: 10000 });
    const p2 = tgAgentChat(env, noopTgApi, 'same-chat', 'mock-model',
      [{ role: 'user', content: '第二条' }], false, null, { maxRuntimeMs: 10000 });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.error, undefined, r1.error);
    assert.equal(r2.error, undefined, r2.error);
    assert.equal(maxInFlight, 1, '同会话两轮不应并发请求上游');
  });
});

test('Agent 多步之间保留 AGENT_STEP_GAP_MS 间隔', async () => {
  const env = baseEnv({ AGENT_STEP_GAP_MS: '120' });
  const times = [];
  await withFetch(async () => {
    times.push(Date.now());
    if (times.length === 1) return sse([toolDelta(0, 'c1', 'calculate', { expression: '1+1' })]);
    return sse([delta('答案是 2')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'gap-chat', 'mock-model',
      [{ role: 'user', content: '算一下 1+1' }], true, null, { maxRuntimeMs: 10000 });
    assert.equal(r.error, undefined, r.error);
    assert.ok(String(r.text).includes('答案是 2'), r.text);
    assert.equal(calls.length, 2);
    assert.ok(times[1] - times[0] >= 100, '两步上游请求之间应至少间隔约 120ms，实际 ' + (times[1] - times[0]));
  });
});

test('Agent 撞 429 重试耗尽后自动降级为轻量单次请求并成功', async () => {
  const env = baseEnv({ API_RETRY_MAX_ATTEMPTS: '2' });
  await withFetch(async (url, init, n) => {
    if (n <= 2) return new Response(THROTTLE_BODY, { status: 429 });
    return sse([delta('轻量兜底回答')]);
  }, async (calls) => {
    const r = await tgAgentChat(env, noopTgApi, 'light-fallback', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.degraded, true);
    assert.ok(String(r.text).includes('轻量兜底回答'), r.text);
    assert.ok(String(r.text).includes('轻量模式'), r.text);
    assert.equal(calls.length, 3);
    const body = JSON.parse(calls[2].init.body);
    assert.equal(body.tools, undefined, '轻量兜底请求不应携带 tools schema');
    assert.ok(body.max_tokens <= 2048, '轻量兜底请求应压低 max_tokens：' + body.max_tokens);
    assert.ok(String(body.messages[0].content).length < 200, '轻量兜底应使用精简系统提示');
  });
});

test('限流后的 60 秒内下一轮直接走轻量模式', async () => {
  const env = baseEnv({ API_RETRY_MAX_ATTEMPTS: '2' });
  await withFetch(async (url, init, n) => {
    if (n <= 2) return new Response(THROTTLE_BODY, { status: 429 });
    return sse([delta('回答')]);
  }, async (calls) => {
    const r1 = await tgAgentChat(env, noopTgApi, 'light-sticky-1', 'mock-model',
      [{ role: 'user', content: '第一问' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r1.degraded, true, r1.error);
    const afterFirst = calls.length;
    const r2 = await tgAgentChat(env, noopTgApi, 'light-sticky-2', 'mock-model',
      [{ role: 'user', content: '第二问' }], true, null, { maxRuntimeMs: 30000 });
    assert.equal(r2.error, undefined, r2.error);
    assert.equal(r2.degraded, true);
    assert.equal(calls.length - afterFirst, 1, '轻量模式窗口内下一轮应只发 1 次请求');
    const body = JSON.parse(calls[calls.length - 1].init.body);
    assert.equal(body.tools, undefined, '轻量模式请求不应携带 tools');
  });
});

test('上游并发闸门：默认按 URL 串行（并发=1），UPSTREAM_CONCURRENCY 可调大', async () => {
  const env = baseEnv();
  const cfg = buildAIRequest(env, 'mock-model', [{ role: 'user', content: 'hi' }], true, []);
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(r => setTimeout(r, 30));
    inFlight -= 1;
    return sse([delta('ok')]);
  };
  const run = () => requestUpstream(env, cfg, { deadline: Date.now() + 5000, timeoutMs: 2000, fetchImpl });
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(maxInFlight, 1, '默认并发=1 时同一 URL 不应有重叠请求');

  const env2 = baseEnv({ UPSTREAM_CONCURRENCY: '2' });
  const cfg2 = buildAIRequest(env2, 'mock-model', [{ role: 'user', content: 'hi' }], true, []);
  inFlight = 0;
  maxInFlight = 0;
  const run2 = () => requestUpstream(env2, cfg2, { deadline: Date.now() + 5000, timeoutMs: 2000, fetchImpl });
  const [c, d] = await Promise.all([run2(), run2()]);
  assert.equal(c.ok, true);
  assert.equal(d.ok, true);
  assert.equal(maxInFlight, 2, 'UPSTREAM_CONCURRENCY=2 应允许两个并发');
});

test('Web Agent 客户端已断开时不再请求上游', async () => {
  const env = baseEnv();
  await withFetch(async () => sse([delta('不该出现')]), async (calls) => {
    const ac = new AbortController();
    ac.abort();
    const resp = await handleWebAgent(env, {
      messages: [{ role: 'user', content: '你好' }],
      session_id: 'web-abort-1',
    }, {}, ac.signal);
    const text = await resp.text();
    assert.equal(calls.length, 0, '客户端已断开不应再打上游');
    assert.ok(text.includes('data: [DONE]'));
    assert.ok(!text.includes('agent_error'));
  });
});
