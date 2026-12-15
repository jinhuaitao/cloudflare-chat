// v7.8.0 性能回归测试：固定开销体积、提示词前缀稳定性、工具输出预算分摊、
// 流式增量批量化、DSML 跨分片拦截。
// 这些不是功能正确性，而是"每步都发生"的开销 —— 一旦回退，用户体感就是变慢、变贵。

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAgentTools } from '../src/agent/tools.js';
import { buildAgentSystemPrompt } from '../src/agent/prompt.js';
import { toolResultCap } from '../src/agent/limits.js';
import { readUpstreamMessage } from '../src/agent/upstream.js';
import { tgAgentChat, tgAgentRunLoop } from '../src/agent/loop.js';
import { personaById } from '../src/agent/personas.js';
import { toolWebFetch } from '../src/agent/tools-web.js';
import { handleWebAgent } from '../src/web-agent.js';
import { memTokens, memNorm } from '../src/memory/layers.js';
import { memoryLoad, memoryPromptBlock } from '../src/memory/index.js';
import { ltSave, ltGet } from '../src/memory/longterm.js';
import { wmGet } from '../src/memory/working.js';
import { arGet } from '../src/memory/archive.js';
import { resetChannelConfigCache } from '../src/channel.js';

const ENV = {
  API_URL_1: 'https://mock.local/v1/chat/completions',
  API_KEY_1: 'k1',
  MODEL_1: 'mock-model:Mock',
  AGENT_MAX_STEPS: '6',
};

function sseResp(events) {
  const body = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const noopTgApi = async () => ({ ok: true, json: async () => ({}) });

function gate() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// 只排空有限的 Promise/流读取链，不推进时钟，也不依赖机器的墙钟速度。
async function flushMicrotasks() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

const CLOCK_START = 1800000000000;
function freezeTimers(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: CLOCK_START });
  return {
    set: t.mock.method(globalThis, 'setTimeout'),
    clear: t.mock.method(globalThis, 'clearTimeout'),
  };
}

function assertTimersCleared(timers) {
  const cleared = new Set(timers.clear.mock.calls.map(c => c.arguments[0]));
  for (const call of timers.set.mock.calls) {
    assert.ok(cleared.has(call.result), '完成/取消后必须清理每个超时 timer');
  }
}

for (const persona of ['writer', 'auto']) {
  test('显式 persona=' + persona + ' 不读取悬挂的人格存档', async (t) => {
    freezeTimers(t);
    const personaRead = gate();
    const reads = [];
    const chatId = 'perf-explicit-persona-' + persona;
    const personaKey = 'agent_persona_' + chatId;
    const env = {
      ...ENV,
      R2: {
        async get(key) { reads.push(key); return key === personaKey ? personaRead.promise : null; },
        async list() { return { objects: [], truncated: false }; },
      },
    };
    const upstream = t.mock.method(globalThis, 'fetch', async () =>
      sseResp([{ choices: [{ delta: { content: '完成。' } }] }]));
    let result;
    const pending = tgAgentChat(env, noopTgApi, chatId, 'mock-model',
      [{ role: 'user', content: '服务器 502 怎么排查' }], true, null,
      { persona, workingMemory: false }).then(r => { result = r; });
    try {
      await flushMicrotasks();
      assert.equal(reads.includes(personaKey), false, '显式人格不应访问 agent_persona 键');
      assert.equal(upstream.mock.callCount(), 1, '不释放存档 gate、不推进时钟也应请求上游');
      assert.equal(result?.personaId, persona === 'auto' ? 'ops' : 'writer');
      assert.equal(result.text, '完成。');
      assert.equal(Date.now(), CLOCK_START);
    } finally {
      personaRead.resolve(null);
      await pending;
    }
  });
}

for (const persona of [undefined, '', null, false, 0]) {
  test('未指定或 falsy persona=' + String(persona) + ' 保留存档偏好', async (t) => {
    freezeTimers(t);
    const reads = [];
    const chatId = 'perf-saved-persona-' + String(persona);
    const personaKey = 'agent_persona_' + chatId;
    const env = {
      ...ENV,
      R2: {
        async get(key) {
          reads.push(key);
          return key === personaKey ? { text: async () => 'writer' } : null;
        },
        async list() { return { objects: [], truncated: false }; },
      },
    };
    t.mock.method(globalThis, 'fetch', async () =>
      sseResp([{ choices: [{ delta: { content: '按存档作答。' } }] }]));
    const opts = { workingMemory: false };
    if (persona !== undefined) opts.persona = persona;
    const result = await tgAgentChat(env, noopTgApi, chatId, 'mock-model',
      [{ role: 'user', content: '服务器 502 怎么排查' }], true, null, opts);
    assert.equal(reads.filter(k => k === personaKey).length, 1);
    assert.equal(result.personaId, 'writer', '存档偏好必须优先于当前提问的自动路由');
  });
}

function toolEvent(index, name, args) {
  return { choices: [{ delta: { tool_calls: [{
    index, id: 'budget-' + index, type: 'function',
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  }] } }] };
}

const PAGE_BODY = 'A complete page with enough useful content to avoid the fallback chain. '.repeat(3);

test('工具队列按执行时刻缩短超时并跳过过期调用，保留各类短路', async (t) => {
  const timers = freezeTimers(t);
  const first = gate();
  const second = gate();
  const urls = ['first', 'second', 'skipped'].map(s => 'https://budget.example.com/' + s);
  const pageCalls = [];
  const upstreamCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) === ENV.API_URL_1) {
      upstreamCalls.push(JSON.parse(init.body));
      if (upstreamCalls.length === 1) return sseResp([
        toolEvent(0, 'calculate', { expression: '7*7' }),
        toolEvent(1, 'web_fetch', { url: urls[0] }),
        toolEvent(2, 'web_fetch', { url: urls[1] }),
        toolEvent(3, 'web_fetch', { url: urls[2] }),
        toolEvent(4, 'calculate', { expression: '7*7' }),
        toolEvent(5, 'net_lookup', { target: 'example.com' }),
        toolEvent(6, 'web_fetch', '{"url":invalid}'),
      ]);
      return sseResp([{ choices: [{ delta: { content: '已有结果。' } }] }]);
    }
    pageCalls.push(String(url));
    if (url === urls[0]) await first.promise;
    if (url === urls[1]) await second.promise;
    return new Response(PAGE_BODY, { headers: { 'content-type': 'text/html' } });
  });
  const env = { ...ENV, AGENT_MAX_STEPS: '1', AGENT_TOOL_CONCURRENCY: '1', AGENT_WRAP_RESERVE_MS: '1500' };
  const persona = personaById('coder');
  const pending = tgAgentRunLoop(env, noopTgApi, 'perf-tool-queue', 'mock-model',
    [{ role: 'system', content: 'sys' }, { role: 'user', content: '读取网页' }],
    getAgentTools(false, { persona }), true, null, CLOCK_START + 20000,
    null, false, undefined, null, null, false, '读取网页', false, persona);
  try {
    await flushMicrotasks();
    assert.deepEqual(pageCalls, [urls[0]], '并发闸门必须先阻塞后续工具');
    t.mock.timers.setTime(CLOCK_START + 11000);
    first.resolve();
    await flushMicrotasks();
    assert.deepEqual(pageCalls, urls.slice(0, 2));
    // calculate 和第一篇网页上限 18500；第二篇入队等待了 11000，只剩 7500。
    // 8800 是 web_fetch 自身的直连 timer，不是循环层的执行上限。
    assert.deepEqual(timers.set.mock.calls.map(c => c.arguments[1]), [18500, 8800, 18500, 8800, 7500]);
    t.mock.timers.setTime(CLOCK_START + 18001); // 剩余 1999ms，第三个真实工具必须跳过
    second.resolve();
    const result = await pending;
    assert.equal(result.text, '已有结果。');
    assert.deepEqual(pageCalls, urls.slice(0, 2), '过期的排队工具不得发起请求');
    const results = upstreamCalls[1].messages.filter(m => m.role === 'tool');
    assert.deepEqual(results.map(m => m.tool_call_id), Array.from({ length: 7 }, (_, i) => 'budget-' + i));
    assert.match(results[3].content, /剩余时间不足/);
    assert.match(results[4].content, /已执行过完全相同的调用/);
    assert.match(results[5].content, /不适用于当前专家角色/);
    assert.match(results[6].content, /参数解析失败/);
    assert.equal(timers.set.mock.callCount(), 5, '短路分支不得启动执行 timer');
    assertTimersCleared(timers);
  } finally {
    first.resolve();
    second.resolve();
    await pending;
  }
});

function archiveResponse(target) {
  return Response.json({ archived_snapshots: { closest: {
    available: true,
    url: 'https://web.archive.org/web/20250101000000/' + target,
    timestamp: '20250101000000',
  } } });
}

for (const stage of ['available', 'snapshot']) {
  test('Jina 完整正文立即返回并取消挂起的 Wayback ' + stage, async (t) => {
    const timers = freezeTimers(t);
    const jina = gate();
    const archive = gate();
    const target = 'https://fallback.example.com/fast-jina-' + stage;
    const body = '有效实时正文内容'.repeat(10); // 恰好 80 字符，验证 >=80 边界
    const waybackSignals = [];
    let archiveStarted = false;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url === target) return new Response('blocked', { status: 403 });
      if (String(url).startsWith('https://r.jina.ai/')) {
        await jina.promise;
        return new Response('Markdown Content:\n' + body);
      }
      waybackSignals.push(init.signal);
      const isAvailable = String(url).startsWith('https://archive.org/wayback/available');
      if ((stage === 'available') === isAvailable) {
        archiveStarted = true;
        init.signal.addEventListener('abort', () => archive.reject(init.signal.reason), { once: true });
        await archive.promise;
      }
      return isAvailable ? archiveResponse(target) : new Response(PAGE_BODY);
    });
    let result;
    const pending = toolWebFetch(target).then(r => { result = r; });
    try {
      await flushMicrotasks();
      assert.equal(archiveStarted, true, 'Jina 未完成时 Wayback 应已并发启动');
      jina.resolve();
      await flushMicrotasks();
      assert.equal(result, body, '不能等待快照 gate 或任意超时 timer 才返回正文');
      assert.equal(waybackSignals.length, stage === 'available' ? 1 : 2);
      assert.ok(waybackSignals.every(s => s === waybackSignals[0] && s.aborted));
      assert.equal(Date.now(), CLOCK_START);
      assert.equal(timers.set.mock.callCount(), 3);
      assertTimersCleared(timers);
    } finally {
      jina.resolve();
      archive.resolve();
      await pending;
    }
  });
}

const shortJina = 's'.repeat(79);
const jinaCases = [
  ['short', () => new Response('Title: ' + 'metadata'.repeat(20) + '\n\nMarkdown Content:\n' + shortJina), shortJina],
  ['empty', () => new Response('Title: ' + 'metadata'.repeat(20) + '\n\nMarkdown Content:\n  '), ''],
  ['error-page', () => new Response('Warning: Target URL returned error 403\n\nMarkdown Content:\n' + PAGE_BODY), ''],
  ['http-failure', () => new Response(PAGE_BODY, { status: 503 }), ''],
  ['network-failure', () => { throw new Error('reader unavailable'); }, ''],
];
for (const [label, response, fallback] of jinaCases) {
  for (const hasSnapshot of [true, false]) {
    test('Jina ' + label + ' 等待 Wayback，快照' + (hasSnapshot ? '优先' : '不可用才回落'), async (t) => {
      const timers = freezeTimers(t);
      const archive = gate();
      const target = 'https://fallback.example.com/' + label + '-' + hasSnapshot;
      let waybackSignal;
      let jinaRead = false;
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === target) return new Response('blocked', { status: 403 });
        if (String(url).startsWith('https://r.jina.ai/')) { jinaRead = true; return response(); }
        if (String(url).startsWith('https://archive.org/wayback/available')) {
          waybackSignal = init.signal;
          await archive.promise;
          return hasSnapshot ? archiveResponse(target) : Response.json({ archived_snapshots: {} });
        }
        return new Response('<p>' + PAGE_BODY + '</p>');
      });
      let result;
      const pending = toolWebFetch(target).then(r => { result = r; });
      try {
        await flushMicrotasks();
        assert.equal(jinaRead, true);
        assert.ok(waybackSignal);
        assert.equal(result, undefined, '短/空/错误 Jina 不能提前当完整正文返回');
        assert.equal(waybackSignal.aborted, false, 'Jina 不足时必须继续等待快照');
        archive.resolve();
        await pending;
        if (hasSnapshot) {
          assert.match(result, /网页快照 20250101000000/);
          assert.ok(result.includes(PAGE_BODY.trim()), '应返回历史快照而不是短 Jina');
        } else if (fallback) {
          assert.equal(result, fallback, '快照不可用时才使用短 Jina');
        } else {
          assert.match(result, /^抓取失败/);
          assert.equal(result.includes(PAGE_BODY), false, 'Jina HTTP/200 错误页不能作为正文回落');
        }
        assertTimersCleared(timers);
      } finally {
        archive.resolve();
        await pending;
      }
    });
  }
}

// 每步都要重发的固定开销：工具定义 + 系统提示
// v7.10.0：断言从「总量 < 6000」改为「单工具平均 < 340 字符」。
// 总量是快照，加一个工具就得改数字；单工具均值才是真正要守的纪律——
// 它能在新增工具时立刻发现"描述写太啰嗦"，又不会因为工具数量合理增长而误报。
test('工具定义体积受控（每步重发的固定成本）', () => {
  const tools = getAgentTools(false, { hasKbDocs: true });
  const size = JSON.stringify(tools).length;
  const perTool = Math.round(size / tools.length);
  assert.ok(perTool < 340, '工具定义平均 ' + perTool + ' 字符/个（总量 ' + size + '），单步固定开销过高');
  assert.equal(tools.length, 19, '工具数量变化时请同步复核体积预算');
});

test('工具定义按权限组合缓存复用，不再每轮重建', () => {
  const a = getAgentTools(false, { hasKbDocs: true });
  const b = getAgentTools(false, { hasKbDocs: true });
  assert.equal(a, b, '同一权限组合应返回同一份定义（也是上游前缀缓存的前提）');
  assert.notEqual(a, getAgentTools(true, { hasKbDocs: true }));
  assert.equal(getAgentTools(false, { hasKbDocs: false }).length, 17);
});

// 系统提示按「稳定前缀 + 动态尾部」排列，多轮对话才能命中上游前缀缓存
test('系统提示的稳定前缀不受记忆/知识库/时间影响', () => {
  const a = buildAgentSystemPrompt([{ fact: '用户喜欢手冲咖啡', ts: 1 }], '咖啡', [{ title: 'A' }], false);
  const b = buildAgentSystemPrompt([{ fact: '用户住在杭州', ts: 2 }], '杭州', [{ title: 'B' }], false);

  const firstDynamic = (s) => {
    const marks = ['【知识库文档列表】', '【关于用户的长期记忆】', '【当前时间】']
      .map(m => s.indexOf(m))
      .filter(i => i >= 0);
    return marks.length ? Math.min(...marks) : s.length;
  };
  const headA = a.slice(0, firstDynamic(a));
  const headB = b.slice(0, firstDynamic(b));
  assert.equal(headA, headB, '稳定前缀被动态内容污染，前缀缓存会失效');
  assert.ok(headA.length > 900, '稳定前缀太短（' + headA.length + ' 字符），缓存收益有限');
});

test('当前时间放在提示词末尾，不在开头', () => {
  const p = buildAgentSystemPrompt([], '现在几点', [], false);
  const idx = p.indexOf('【当前时间】');
  assert.ok(idx > 0);
  assert.ok(idx > p.length - 160, '时间应位于提示词尾部，放在开头会让每一分钟都整段缓存失效');
});

// 单步工具输出分摊：一步吐很多工具时不能把上下文一次顶满
test('工具结果预算按工具数分摊', () => {
  // 默认 24000 预算：1~4 个工具时仍是完整的 4000 字符
  assert.equal(toolResultCap(24000, 1), 4000);
  assert.equal(toolResultCap(24000, 4), 4000);
  // 8 个工具时按剩余预算均分，避免 8×4000 直接击穿预算
  assert.equal(toolResultCap(24000, 8), 2000);
  // 小预算场景有下限，不会把结果截成没有信息量的碎片
  assert.ok(toolResultCap(6000, 8) >= 800);
  // 工具总输出 + 固定开销应能装进预算
  const cap = toolResultCap(24000, 8);
  assert.ok(cap * 8 + 8000 <= 24000);
});

// 流式增量批量化：逐 token 一个 SSE 事件会让浏览器解析上千个包
test('Web 端流式正文按批下发，内容不丢不重', async () => {
  const original = globalThis.fetch;
  const tokens = Array.from({ length: 300 }, (_, i) => String.fromCharCode(0x4e00 + (i % 200)));
  const body = tokens.map(t => 'data: ' + JSON.stringify({ choices: [{ delta: { content: t } }] }) + '\n\n').join('')
    + 'data: [DONE]\n\n';
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  try {
    const res = await handleWebAgent(ENV, {
      model: 'mock-model',
      session_id: 'perf1',
      messages: [{ role: 'user', content: '说点什么' }],
    });
    const text = await res.text();
    const events = text.split('\n\n').filter(l => l.startsWith('data: ') && l.trim() !== 'data: [DONE]');
    const contentEvents = events
      .map(l => { try { return JSON.parse(l.slice(6)); } catch (e) { return null; } })
      .filter(o => o && o.choices && o.choices[0].delta && typeof o.choices[0].delta.content === 'string');

    assert.ok(contentEvents.length < 20, '正文分了 ' + contentEvents.length + ' 个事件下发，批量合并失效');
    const joined = contentEvents.map(o => o.choices[0].delta.content).join('');
    assert.equal(joined, tokens.join(''), '批量下发后正文出现丢失或重复');
  } finally {
    globalThis.fetch = original;
  }
});

// 增量扫描窗口不能漏掉被切在两个分片之间的 DSML 标记
test('DSML 标记跨分片时仍能拦截，不再向前端透传', async () => {
  const enc = new TextEncoder();
  const chunks = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '先说明一下<|DS' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'ML|>调用工具<|/DSML|>' } }] }) + '\n\n',
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); }
  });
  const deltas = [];
  const msg = await readUpstreamMessage(
    new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    async (t) => { deltas.push(t); }
  );
  assert.ok(msg.content.includes('<|DSML|>'));
  // 标记被切开时，标记出现前的正文已经外发（这是必然的），关键是标记一旦成形就立刻停止外发
  assert.deepEqual(deltas, ['先说明一下<|DS'], '标记出现后的正文必须立即停止外发');
});

test('普通正文不会因为增量扫描窗口被误判为工具调用', async () => {
  const enc = new TextEncoder();
  const plain = '这是一段完全正常的回答，里面提到了 DSML 这个词但并不是标记。';
  const chunks = [];
  for (let i = 0; i < plain.length; i += 7) {
    chunks.push('data: ' + JSON.stringify({ choices: [{ delta: { content: plain.slice(i, i + 7) } }] }) + '\n\n');
  }
  chunks.push('data: [DONE]\n\n');
  const stream = new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close(); }
  });
  const msg = await readUpstreamMessage(new Response(stream, { status: 200 }), null);
  assert.equal(msg.content, plain);
  assert.equal(msg.forwarded, true, '普通正文必须正常透传');
});

// 思维链回灌是上下文膨胀的隐形大头：推理模型一步几千字，逐轮累积直接击穿预算
test('思维链默认不回灌上下文，AGENT_KEEP_REASONING=1 才回灌', async () => {
  const original = globalThis.fetch;
  const runOnce = async (env) => {
    let i = 0;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      i += 1;
      if (i === 1) {
        return sseResp([
          { choices: [{ delta: { reasoning_content: '先想想这道题该怎么算……' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'calculate', arguments: '{"expression":"1+1"}' } }] } }] },
        ]);
      }
      return sseResp([{ choices: [{ delta: { content: '等于 2。' } }] }]);
    };
    await tgAgentChat(env, noopTgApi, 'perf2', 'mock-model',
      [{ role: 'user', content: '1+1' }], true, null, { maxRuntimeMs: 30000 });
    return calls;
  };
  try {
    const off = await runOnce({ ...ENV });
    const assistantOff = off[1].messages.find(m => m.role === 'assistant');
    assert.equal(assistantOff.reasoning_content, undefined, '默认不该把思维链塞回上下文');

    const on = await runOnce({ ...ENV, AGENT_KEEP_REASONING: '1' });
    const assistantOn = on[1].messages.find(m => m.role === 'assistant');
    assert.equal(assistantOn.reasoning_content, '先想想这道题该怎么算……');
  } finally {
    globalThis.fetch = original;
  }
});

// 收尾持久化（历史保存 / 断点清理）不该挡在用户看回复的关键路径上：
// 有 ctx 时挂 waitUntil 立即返回，没有时也要并行等（不再逐个串行 await）。
test('deferOrAwait：有 ctx 挂 waitUntil 立即返回，任务仍跑完', async () => {
  const { deferOrAwait } = await import('../src/utils.js');
  const a = gate();
  const b = gate();
  const order = [];
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  let returned = false;
  let finished = false;
  const pending = deferOrAwait(ctx, [a.promise.then(() => order.push('a')), b.promise.then(() => order.push('b'))])
    .then(() => { returned = true; });
  try {
    await flushMicrotasks();
    assert.equal(returned, true, '后台任务尚未完成时调用方就应继续');
    assert.equal(held.length, 1, '必须真的挂进 waitUntil');
    held[0].then(() => { finished = true; });
    b.resolve();
    await flushMicrotasks();
    assert.deepEqual(order, ['b']);
    assert.equal(finished, false, 'waitUntil 必须等待所有后台任务');
    a.resolve();
    await held[0];
    assert.deepEqual(order, ['b', 'a']);
  } finally {
    a.resolve();
    b.resolve();
    await pending;
    await Promise.all(held);
  }
});

test('deferOrAwait：无 ctx 时等待所有任务，允许逆序完成', async () => {
  const { deferOrAwait } = await import('../src/utils.js');
  const a = gate();
  const b = gate();
  let returned = false;
  const pending = deferOrAwait(null, [a.promise, b.promise]).then(() => { returned = true; });
  try {
    await flushMicrotasks();
    assert.equal(returned, false);
    b.resolve();
    await flushMicrotasks();
    assert.equal(returned, false, '不能只等一个任务就提前返回');
    a.resolve();
    await pending;
    assert.equal(returned, true);
  } finally {
    a.resolve();
    b.resolve();
    await pending;
  }
});

test('收尾写入延后已接到 TG / 微信双端的四条回复路径', async () => {
  const fs = await import('node:fs');
  const tg = fs.readFileSync(new URL('../src/telegram/handler.js', import.meta.url), 'utf8');
  const wx = fs.readFileSync(new URL('../src/wechat/handler.js', import.meta.url), 'utf8');
  for (const [name, src] of [['telegram', tg], ['wechat', wx]]) {
    // Agent 路径：保存历史 + 清断点一起延后
    assert.ok(src.includes('deferred.push(tgSaveHistory('), name + '：Agent 路径未延后历史保存');
    assert.ok(src.includes('deferred.push(agentClearResumeState('), name + '：Agent 路径未延后断点清理');
    assert.ok(src.includes('await deferOrAwait(ctx, deferred)'), name + '：Agent 路径未走 deferOrAwait');
    // 普通对话路径：保存历史同样延后
    assert.ok(src.includes('await deferOrAwait(ctx, tgSaveHistory('), name + '：普通路径未延后历史保存');
    // 旧的串行写法不允许再出现（在这两个收尾块里）
    assert.equal(src.includes('await tgSaveHistory('), false, name + '：仍存在关键路径上的串行历史保存');
    // /clear 三次清理并行（语义要等待，但不必串行）
    assert.ok(/\/clear[\s\S]{0,600}Promise\.all\(\[/.test(src), name + '：/clear 未并行化');
  }
  // 微信专属：诊断日志落盘必须按时间合并，否则每条回复都多一次 R2 写
  assert.ok(wx.includes('WX_DIAG_PERSIST_MIN_MS'), 'wechat：诊断落盘未做时间合并');
  assert.ok(wx.includes('WX_DIAG_ALWAYS_PERSIST_KINDS'), 'wechat：error/login 应保持立即落盘');
  // 回复分片复用 context_token，不再每片读一次 R2
  assert.ok(wx.includes('replyCtxToken === null'), 'wechat：回复分片未复用 context_token');
});

// ==================== v7.46.0 性能回归 ====================

// 首页整页约 170KB：旧版每次 GET / 都重新 replaceAll 两遍且无 ETag，SW 的 network-first
// 导航每次都要重下整页。现在缓存整页渲染结果，并用 ETag / 304 省掉重复传输。
test('首页整页渲染缓存复用且 ETag 命中返回 304', async () => {
  const { default: worker } = await import('../_worker.js');
  resetChannelConfigCache();
  const env = { API_URL_1: 'https://mock.local/v1/chat/completions', API_KEY_1: 'k1', MODEL_1: 'mock-model:Mock' };
  const ctx = { waitUntil() {} };
  const home = 'https://chat.example.com/';
  try {
    const r1 = await worker.fetch(new Request(home), env, ctx);
    assert.equal(r1.status, 200);
    const etag = r1.headers.get('ETag');
    assert.ok(etag && etag.startsWith('"'), '首页必须带 ETag');
    assert.equal(r1.headers.get('Cache-Control'), 'no-cache');
    const html1 = await r1.text();
    assert.ok(html1.includes('<option value="mock-model" selected>Mock</option>'));
    assert.equal(html1.includes('{{MODEL_OPTIONS}}'), false, '模型下拉占位符必须已替换');
    assert.equal(html1.includes('{{APP_VERSION}}'), false, '版本号占位符必须已替换');

    // 再次访问（无 If-None-Match）：正文一致（走整页缓存）
    const r2 = await worker.fetch(new Request(home), env, ctx);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('ETag'), etag);
    assert.equal(await r2.text(), html1);

    // 带上 If-None-Match → 304 空正文，省掉整页传输
    const r3 = await worker.fetch(new Request(home, { headers: { 'If-None-Match': etag } }), env, ctx);
    assert.equal(r3.status, 304);
    assert.equal(await r3.text(), '');
    assert.equal(r3.headers.get('ETag'), etag);
    assert.equal(r3.headers.get('Cache-Control'), 'no-cache');

    // Cloudflare 压缩后可能把强校验器弱化成 W/，同样要命中
    const r4 = await worker.fetch(new Request(home, { headers: { 'If-None-Match': 'W/' + etag } }), env, ctx);
    assert.equal(r4.status, 304);

    // 模型列表变化：缓存键含下拉选项，必须重新渲染并给出新 ETag
    resetChannelConfigCache();
    const env2 = { ...env, MODEL_1: 'other-model:Other' };
    const r5 = await worker.fetch(new Request(home, { headers: { 'If-None-Match': etag } }), env2, ctx);
    assert.equal(r5.status, 200);
    assert.notEqual(r5.headers.get('ETag'), etag);
    assert.ok((await r5.text()).includes('<option value="other-model" selected>Other</option>'));
  } finally {
    resetChannelConfigCache();
  }
});

function sseContentResponse(parts) {
  const body = parts.map(t => 'data: ' + JSON.stringify({ choices: [{ delta: { content: t } }] }) + '\n\n').join('')
    + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('流式增量派发保序：同步回调零等待、异步回调严格串行', async () => {
  // 同步回调：全部增量在 readUpstreamMessage 返回前就已按顺序收到
  const seenSync = [];
  const syncMsg = await readUpstreamMessage(sseContentResponse(['甲', '乙', '丙']), (t, k) => { seenSync.push(k + ':' + t); });
  assert.deepEqual(seenSync, ['content:甲', 'content:乙', 'content:丙']);
  assert.equal(syncMsg.content, '甲乙丙');

  // 同步回调抛错不阻断后续增量
  const seenThrow = [];
  const throwMsg = await readUpstreamMessage(sseContentResponse(['x', 'y']), (t) => {
    if (t === 'x') throw new Error('boom');
    seenThrow.push(t);
  });
  assert.deepEqual(seenThrow, ['y']);
  assert.equal(throwMsg.content, 'xy');

  // 异步回调：前一个 Promise 未 resolve 前不得开始下一个增量（顺序不能乱）
  const seenAsync = [];
  let inflight = 0;
  let maxInflight = 0;
  const pending = [];
  const done = readUpstreamMessage(sseContentResponse(['A', 'B', 'C']), (t) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    return new Promise((resolve) => {
      pending.push(() => { inflight -= 1; seenAsync.push(t); resolve(); });
    });
  });
  try {
    await flushMicrotasks();
    assert.equal(pending.length, 1, '异步回调挂起时不得并行派发下一个增量');
    pending.shift()();
    await flushMicrotasks();
    assert.equal(pending.length, 1);
    pending.shift()();
    await flushMicrotasks();
    assert.equal(pending.length, 1);
    pending.shift()();
    const asyncMsg = await done;
    assert.deepEqual(seenAsync, ['A', 'B', 'C']);
    assert.equal(maxInflight, 1, '同一时刻最多只有一个异步回调在飞');
    assert.equal(asyncMsg.content, 'ABC');
  } finally {
    while (pending.length) pending.shift()();
    await done.catch(() => {});
  }
});

test('memTokens / memNorm 记忆化结果稳定且返回缓存', () => {
  const a = memTokens('北京今天天气怎么样');
  const b = memTokens('北京今天天气怎么样');
  assert.deepEqual(a, b);
  assert.equal(a, b, '同一输入应命中缓存，不再重新分词');
  assert.equal(memNorm('  我 养了 一只猫 '), '我养了一只猫');
  assert.equal(memNorm('  我 养了 一只猫 '), memNorm('  我 养了 一只猫 '));
  assert.notEqual(memTokens('北京今天天气怎么样'), memTokens('上海明天天气'));
});

function makePerfR2() {
  const data = new Map();
  const etags = new Map();
  let seq = 0;
  const bump = (key) => { seq += 1; etags.set(key, 'e' + seq); return etags.get(key); };
  return {
    data,
    async get(key) {
      if (!data.has(key)) return null;
      const text = String(data.get(key));
      return { key, size: text.length, etag: etags.get(key), text: async () => text };
    },
    async put(key, value, opts) {
      if (opts && opts.onlyIf && ((opts.onlyIf.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches)
        || (opts.onlyIf.etagDoesNotMatch === '*' && data.has(key)))) return null;
      data.set(key, String(value));
      return { key, etag: bump(key) };
    },
    async delete(key) {
      if (Array.isArray(key)) key.forEach(k => { data.delete(k); etags.delete(k); });
      else { data.delete(key); etags.delete(key); }
    },
    async list() { return { objects: [], truncated: false }; },
  };
}

test('memoryLoad 已挑好的 L2 随 bundle 复用，换 query 才重新打分', async () => {
  const env = { R2: makePerfR2() };
  const chatId = 'perf-mem-reuse';
  await ltSave(env, chatId, '用户住在杭州');
  await ltSave(env, chatId, '用户喜欢手冲咖啡');

  const bundle = await memoryLoad(env, chatId, '杭州');
  assert.equal(bundle.pickedL2.length, 2, 'L2 挑选结果应挂在 bundle 上');
  assert.ok(bundle.pickedL2[0].fact.includes('杭州'), '相关条目应排在前面');

  // 同 query：直接复用 pickedL2，不再重算（手动换掉 pickedL2 即可观测到确实走了复用分支）
  const marker = [{ fact: '复用标记', kind: 'fact', weight: 3, ts: 1 }];
  const reused = memoryPromptBlock({ ...bundle, pickedL2: marker }, '杭州');
  assert.ok(reused.includes('复用标记'), '同 query 应复用 bundle.pickedL2');
  assert.ok(!reused.includes('手冲咖啡'), '不应重新挑出未被 pickedL2 选中的条目');

  // 换 query：重新打分
  const fresh = memoryPromptBlock({ ...bundle, pickedL2: marker }, '咖啡');
  assert.ok(fresh.includes('用户喜欢手冲咖啡'), 'query 变化时必须重新打分');
  assert.ok(!fresh.includes('复用标记'));
});

test('记忆投影返回独立对象，不因只读快照而共享缓存引用', async () => {
  const env = { R2: makePerfR2() };
  const chatId = 'perf-mem-isolation';
  await ltSave(env, chatId, '用户住在杭州');

  const a1 = await ltGet(env, chatId);
  const a2 = await ltGet(env, chatId);
  assert.notEqual(a1[0], a2[0], '两次读取不得返回同一个条目对象');
  a1[0].fact = '被外部改掉';
  assert.equal((await ltGet(env, chatId))[0].fact, '用户住在杭州', '修改返回值不得污染缓存快照');

  const wm = await wmGet(env, chatId);
  wm.items.push({ t: '外部写入', g: '', ts: 1 });
  assert.equal((await wmGet(env, chatId)).items.length, 0, 'L1 返回值不得污染缓存快照');

  const ar = await arGet(env, chatId);
  ar.items.push({ type: 'session', text: '外部写入', ts: 1 });
  assert.equal((await arGet(env, chatId)).items.length, 0, 'L3 返回值不得污染缓存快照');
});

// ==================== v7.47.0 R2 读写与知识库读取优化 ====================

test('getUserModel 负结果也缓存：默认模型用户后续消息不再读 R2', async () => {
  const { getUserModel, setUserModel } = await import('../src/user-model.js');
  let gets = 0;
  let puts = 0;
  const r2 = {
    async get() { gets += 1; return null; },
    async put() { puts += 1; return { etag: 'e' + puts }; },
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { R2: r2 };
  assert.equal(await getUserModel(env, 'perf-model-a'), '');
  assert.equal(gets, 1);
  assert.equal(await getUserModel(env, 'perf-model-a'), '', '第二次应命中负缓存');
  assert.equal(gets, 1, '负结果必须缓存，默认模型用户不得每条消息都读 R2');

  // 设置模型：写穿透缓存，本实例立刻读到新值且不产生额外 GET
  await setUserModel(env, 'perf-model-a', 'gpt-4o');
  assert.equal(puts, 1);
  assert.equal(await getUserModel(env, 'perf-model-a'), 'gpt-4o');
  assert.equal(gets, 1, '写穿透后不应再读 R2');

  // 不同会话互不影响
  assert.equal(await getUserModel(env, 'perf-model-b'), '');
  assert.equal(gets, 2);

  // 读失败不缓存：R2 抖动后下一次仍会尝试读取，不会把抖动固化成「未设置」
  let failOnce = true;
  const flaky = {
    async get() {
      if (failOnce) { failOnce = false; throw new Error('Access denied'); }
      return { etag: 'e1', size: 11, text: async () => 'saved-model' };
    },
    async put() { return { etag: 'e2' }; },
    async list() { return { objects: [], truncated: false }; },
  };
  assert.equal(await getUserModel({ R2: flaky }, 'perf-model-c'), '');
  assert.equal(await getUserModel({ R2: flaky }, 'perf-model-c'), 'saved-model');
});

test('断点清理跳过已知不存在的 R2 DELETE，保存/读取断点后恢复删除', async () => {
  const { agentSaveResumeState, agentLoadResumeState, agentClearResumeState } = await import('../src/agent/resume.js');
  const data = new Map();
  let deletes = 0;
  const r2 = {
    async get(key) {
      const v = data.get(key);
      return v === undefined ? null : { etag: 'e', size: v.length, text: async () => v };
    },
    async put(key, val) { data.set(key, String(val)); return { etag: 'e' + (data.size + 1) }; },
    async delete(key) { deletes += 1; data.delete(key); },
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { R2: r2 };
  const id = 'perf-resume-skip';
  await agentClearResumeState(env, id);
  assert.equal(deletes, 1, '首次清理会真正打一次 DELETE');
  await agentClearResumeState(env, id);
  await agentClearResumeState(env, id);
  assert.equal(deletes, 1, '已知无断点后不得重复 DELETE');

  // 保存断点后标记解除，清理必须真的删除
  assert.equal(await agentSaveResumeState(env, id, { messages: [{ role: 'user', content: 'hi' }], savedAt: Date.now() }), true);
  assert.ok(data.has('tg_agent_' + id));
  await agentClearResumeState(env, id);
  assert.equal(deletes, 2);
  assert.equal(data.has('tg_agent_' + id), false);

  // 别的实例写入断点：本实例读到有效断点后解除标记，续做完成后的清理会真正删除
  const id2 = 'perf-resume-skip-2';
  await agentClearResumeState(env, id2);
  const deletesAfterFirst = deletes;
  data.set('tg_agent_' + id2, JSON.stringify({ messages: [{ role: 'user', content: 'x' }], savedAt: Date.now() }));
  const loaded = await agentLoadResumeState(env, id2);
  assert.ok(loaded, '应读到别的实例写入的断点');
  await agentClearResumeState(env, id2);
  assert.equal(deletes, deletesAfterFirst + 1);
  assert.equal(data.has('tg_agent_' + id2), false, '续做完成后必须真正删除断点');
});

test('loadRecentDays 并行读取全部日期，结果仍按从新到旧排序', async () => {
  const { loadRecentDays } = await import('../src/evolve/index.js');
  const { evolveDayKey } = await import('../src/evolve/metrics.js');
  const pending = [];
  const r2 = {
    get(key) {
      return new Promise((resolve) => { pending.push({ key, resolve }); });
    },
    async list() { return { objects: [], truncated: false }; },
  };
  const now = Date.UTC(2026, 0, 10, 12, 0, 0);
  const p = loadRecentDays({ R2: r2 }, now, 7);
  await flushMicrotasks();
  assert.equal(pending.length, 7, '7 天的读取必须全部并发发出，而不是串行等待');
  // 按逆序返回，结果仍应保持输入顺序（从新到旧）
  for (const item of pending.slice().reverse()) {
    const date = item.key.slice('kb/evolve/metrics/'.length, -'.json'.length);
    item.resolve({ etag: 'e', size: 20, text: async () => JSON.stringify({ date, total: 1 }) });
  }
  const days = await p;
  assert.equal(days.length, 7);
  assert.equal(days[0].date, evolveDayKey(new Date(now)));
  assert.ok(days[0].date > days[6].date, '结果顺序应保持从新到旧');
});

test('知识库全文检索：查询含未出现词时仍命中已出现词，全不命中返回 null', async () => {
  const { kbSearchDocBodyEx } = await import('../src/kb/doc-tools.js');
  const docText = '---\ntitle: "性能测试文档"\n---\n\n这里讲的是 R2 存储与缓存策略，包含性能调优细节。';
  const r2 = {
    async get(key) {
      if (key === 'kb/docs/性能测试文档.md') {
        return { etag: 'e1', size: docText.length, text: async () => docText };
      }
      return null;
    },
    async put() { return { etag: 'e2' }; },
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { R2: r2 };
  const reg = [{ file: '性能测试文档.md', title: '性能测试文档', updated_at: 'v1' }];
  const hit = await kbSearchDocBodyEx(env, reg, '不存在的词 R2缓存');
  assert.ok(hit.snippet && hit.snippet.includes('R2 存储与缓存策略'), '已出现的词应能命中并返回片段');
  const miss = await kbSearchDocBodyEx(env, reg, '完全无关的查询词汇');
  assert.equal(miss.snippet, null, '一个词都没出现时应直接排除整篇');
});

test('入站去重落盘走后台队列：TG 有 ctx 不等写入，无 ctx 等写完', async () => {
  const { markUpdateSeen } = await import('../src/telegram/handler.js');
  let releasePut;
  const putGate = new Promise((res) => { releasePut = res; });
  let puts = 0;
  const r2 = {
    async get() { return null; },
    async put() { puts += 1; await putGate; return { etag: 'e1' }; },
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { R2: r2, TG_BOT_TOKEN: 'perf-token' };
  const held = [];
  const ctx = { waitUntil: (p) => held.push(p) };
  let returned = null;
  const p = markUpdateSeen(env, 990001, ctx).then((r) => { returned = r; });
  await flushMicrotasks();
  assert.equal(returned, false, 'ctx 存在时不得等待 R2 写入完成');
  assert.equal(held.length, 1, '后台写入必须挂进 waitUntil');
  releasePut();
  await Promise.all(held);
  await p;
  assert.equal(puts, 1, '后台仍要真的写入一次');

  // 无 ctx（测试 / 直接调用）：保持旧语义，返回前已写完
  let puts2 = 0;
  const r2b = {
    async get() { return null; },
    async put() { puts2 += 1; return { etag: 'e2' }; },
    async list() { return { objects: [], truncated: false }; },
  };
  assert.equal(await markUpdateSeen({ R2: r2b, TG_BOT_TOKEN: 'perf-token' }, 990002), false);
  assert.equal(puts2, 1, '无 ctx 时必须等待写入完成再返回');
});

test('微信去重落盘同样走后台队列', async () => {
  const fs = await import('node:fs');
  const wx = fs.readFileSync(new URL('../src/wechat/handler.js', import.meta.url), 'utf8');
  assert.ok(wx.includes('deferOrAwait(ctx, persistWxDedupWindow(env, fresh))'), '微信去重写入未走 deferOrAwait');
  assert.ok(wx.includes('await persistWxDedupWindow(env, fresh)'), '失败回滚未等待前序落盘链');
  const tg = fs.readFileSync(new URL('../src/telegram/handler.js', import.meta.url), 'utf8');
  assert.ok(tg.includes('deferOrAwait(ctx, persistDedupWindow(env, fresh))'), 'TG 去重写入未走 deferOrAwait');
  assert.ok(tg.includes('await persistDedupWindow(env, fresh)'), 'TG 失败回滚未等待前序落盘链');
});

// ==================== v7.48.0 回复速度与读写续作 ====================

test('Web 端流式：首字节立即写出 SSE 注释，尾增量由定时器兜底下发', async () => {
  const original = globalThis.fetch;
  const enc = new TextEncoder();
  let streamCtrl = null;
  const stream = new ReadableStream({ start(c) { streamCtrl = c; } });
  globalThis.fetch = async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  try {
    const res = await handleWebAgent(ENV, {
      model: 'mock-model',
      session_id: 'perf-flush-timer',
      messages: [{ role: 'user', content: '你好' }],
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    const t0 = Date.now();
    let all = '';
    let tailAt = -1;
    let closedAt = -1;
    const pump = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) { closedAt = Date.now() - t0; break; }
        const chunk = dec.decode(value, { stream: true });
        all += chunk;
        if (tailAt < 0 && chunk.includes('尾增量')) tailAt = Date.now() - t0;
      }
    })();
    // 首段立即下发（首字不缓冲），随后只来一小段增量，然后上游停顿一段时间不结束流
    streamCtrl.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '首段' } }] }) + '\n\n'));
    await new Promise(r => setTimeout(r, 25));
    streamCtrl.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '尾增量' } }] }) + '\n\n'));
    await new Promise(r => setTimeout(r, 300));
    streamCtrl.enqueue(enc.encode('data: [DONE]\n\n'));
    streamCtrl.close();
    await pump;
    assert.ok(all.startsWith(': connected'), '响应体应先写出 SSE 注释，让 fetch 尽早 resolve');
    assert.ok(all.includes('首段'), '首段正文不能丢');
    assert.ok(tailAt >= 0, '尾增量应已下发');
    assert.ok(closedAt - tailAt >= 80,
      '尾增量必须在流结束前由 60ms 定时器下发，而不是等到下一个增量/流关闭（尾增量比流关闭早 ' + (closedAt - tailAt) + 'ms）');
  } finally {
    globalThis.fetch = original;
  }
});

test('Web 端 onDelta 为同步回调，走上游增量零 Promise 快路径', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/web-agent.js', import.meta.url), 'utf8');
  assert.equal(src.includes('onDelta: async'), false, 'async 回调会让每个 token 都分配 Promise，零 Promise 快路径失效');
  assert.ok(src.includes('onDelta: (text, kind) => {'), 'onDelta 应为同步函数');
  assert.ok(src.includes('flushTimer = setTimeout('), '缺少尾增量定时 flush');
});

test('probeAIChannel 轻量探测通道类型，与 buildAIRequest 判定一致', async () => {
  const { probeAIChannel, buildAIRequest } = await import('../src/channel.js');
  resetChannelConfigCache();
  try {
    const textEnv = { API_URL_1: 'https://a.com/v1/chat/completions', API_KEY_1: 'k', MODEL_1: 'm:模型' };
    const probe = probeAIChannel(textEnv, 'm');
    assert.equal(probe.error, undefined);
    assert.equal(probe.isImageAPI, false);
    assert.equal(probe.apiUrl, 'https://a.com/v1/chat/completions');
    assert.equal(probe.key, 'm');
    assert.equal(buildAIRequest(textEnv, 'm', [{ role: 'user', content: 'hi' }], true).isImageAPI, false);

    const imgEnv = { API_URL_1: 'https://img.com/v1/images/generations', API_KEY_1: 'k', MODEL_1: 'sensenova:文生图' };
    resetChannelConfigCache();
    assert.equal(probeAIChannel(imgEnv, 'sensenova').isImageAPI, true);
    assert.equal(buildAIRequest(imgEnv, 'sensenova', [{ role: 'user', content: '一只猫' }], false).isImageAPI, true);

    resetChannelConfigCache();
    const err = probeAIChannel({}, 'x');
    assert.match(err.error, /未配置任何可用模型/);
  } finally {
    resetChannelConfigCache();
  }
});

test('/api/chat Agent 请求经轻量探测直接走 Web Agent 流式输出', async () => {
  const { default: worker } = await import('../_worker.js');
  resetChannelConfigCache();
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === ENV.API_URL_1) return sseResp([{ choices: [{ delta: { content: '路由正常' } }] }]);
    throw new Error('unexpected fetch: ' + url);
  };
  try {
    const env = { API_URL_1: ENV.API_URL_1, API_KEY_1: 'k1', MODEL_1: 'mock-model:Mock' };
    const res = await worker.fetch(new Request('https://chat.example.com/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: true, session_id: 'perf-route', messages: [{ role: 'user', content: '你好' }] }),
    }), env, { waitUntil() {} });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('路由正常'), text.slice(0, 200));
  } finally {
    globalThis.fetch = original;
    resetChannelConfigCache();
  }
});

test('Web 只读端默认不读工作记忆（0 次 mem3 GET），显式开启时仍读 L1', async () => {
  const reads = [];
  const r2 = {
    async get(key) { reads.push(key); return null; },
    async put() { return { etag: 'e1' }; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { ...ENV, EVO_ENABLED: '0', R2: r2 };
  const original = globalThis.fetch;
  globalThis.fetch = async () => sseResp([{ choices: [{ delta: { content: '好的。' } }] }]);
  try {
    const r1 = await tgAgentChat(env, noopTgApi, 'web_perf_nomem', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null,
      { kbReadOnly: true, workingMemory: false, persona: 'auto' });
    assert.equal(r1.text, '好的。');
    assert.equal(reads.filter(k => k.startsWith('kb/mem3/')).length, 0, '默认 Web 会话不应读取任何记忆对象');
    assert.equal(reads.filter(k => k.startsWith('kb/evolve/')).length, 0, 'EVO_ENABLED=0 时不应读取进化提案');

    // 显式开启工作记忆：恢复读取 L1（主键 + 旧键探测）
    const reads2 = [];
    const r2b = {
      async get(key) { reads2.push(key); return null; },
      async put() { return { etag: 'e1' }; },
      async delete() {},
      async list() { return { objects: [], truncated: false }; },
    };
    const env2 = { ...ENV, EVO_ENABLED: '0', WEB_WORKING_MEMORY: '1', R2: r2b };
    const r2res = await tgAgentChat(env2, noopTgApi, 'web_perf_withmem', 'mock-model',
      [{ role: 'user', content: '你好' }], true, null,
      { kbReadOnly: true, workingMemory: true, persona: 'auto' });
    assert.equal(r2res.text, '好的。');
    assert.ok(reads2.some(k => k.startsWith('kb/mem3/')), '开启工作记忆后应读取记忆对象');
  } finally {
    globalThis.fetch = original;
  }
});

test('ltSave：md 镜像与索引 CAS 并行在飞，重复记忆会清理孤儿镜像', async () => {
  const { ltSave } = await import('../src/memory/longterm.js');
  const data = new Map();
  const etags = new Map();
  let seq = 0;
  let mdStarted = false;
  let indexStarted = false;
  let indexPutResolve = null;
  const indexGate = new Promise(r => { indexPutResolve = r; });
  const putOrder = [];
  const r2 = {
    async get(key) {
      if (!data.has(key)) return null;
      const text = String(data.get(key));
      return { key, size: text.length, etag: etags.get(key), text: async () => text };
    },
    async put(key, value, opts) {
      if (opts && opts.onlyIf && ((opts.onlyIf.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches)
        || (opts.onlyIf.etagDoesNotMatch === '*' && data.has(key)))) return null;
      const isIndex = key.startsWith('kb/mem3/') && key.endsWith('.json');
      if (isIndex) {
        indexStarted = true;
        putOrder.push('index');
        await indexGate;
      } else if (key.startsWith('kb/mem/')) {
        mdStarted = true;
        putOrder.push('md');
      }
      seq += 1;
      etags.set(key, 'e' + seq);
      data.set(key, String(value));
      return { key, etag: etags.get(key) };
    },
    async delete(key) {
      if (Array.isArray(key)) key.forEach(k => { data.delete(k); etags.delete(k); });
      else { data.delete(key); etags.delete(key); }
    },
    async list() { return { objects: [], truncated: false }; },
  };
  const env = { R2: r2 };
  const id = 'perf-lt-parallel';
  const pending = ltSave(env, id, '用户喜欢手冲咖啡');
  await flushMicrotasks();
  assert.equal(mdStarted, true, 'md 镜像必须在索引 PUT 完成之前就已发出');
  assert.equal(indexStarted, true, '索引 CAS PUT 应已发出');
  indexPutResolve();
  const msg = await pending;
  assert.ok(msg.startsWith('已记住'), msg);
  const mdKeys = () => [...data.keys()].filter(k => k.startsWith('kb/mem/' + id + '/'));
  assert.equal(mdKeys().length, 1, '成功保存应只有 1 份镜像');
  assert.deepEqual(putOrder.slice(0, 2).sort(), ['index', 'md'], '索引与镜像应同时发起');

  // 重复保存同一条事实：不新增索引，并行写出的孤儿镜像应被清理
  const dupMsg = await ltSave(env, id, '用户喜欢手冲咖啡');
  assert.ok(dupMsg.includes('无需重复保存'), dupMsg);
  assert.equal(mdKeys().length, 1, '重复记忆不得留下未被索引引用的孤儿镜像');
});

test('知识库同步预热带版本号：随后按 updated_at 读取正文命中缓存不额外回源', async () => {
  const { toolSaveDoc, kbReadDocTextCached } = await import('../src/kb/doc-tools.js');
  const { loadAllKbDocsForSync } = await import('../src/wechat/handler.js');
  const { kbGetRegistry } = await import('../src/kb/registry.js');
  const data = new Map();
  const etags = new Map();
  let seq = 0;
  const bump = (key) => { seq += 1; etags.set(key, 'e' + seq); return etags.get(key); };
  const makeBucket = () => {
    const stats = { get: 0 };
    return {
      stats,
      async get(key) {
        stats.get += 1;
        if (!data.has(key)) return null;
        const text = String(data.get(key));
        return { key, size: text.length, etag: etags.get(key), text: async () => text };
      },
      async put(key, value, opts) {
        if (opts && opts.onlyIf && ((opts.onlyIf.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches)
          || (opts.onlyIf.etagDoesNotMatch === '*' && data.has(key)))) return null;
        data.set(key, String(value));
        return { key, etag: bump(key) };
      },
      async delete(key) { data.delete(key); etags.delete(key); },
      async list() { return { objects: [], truncated: false }; },
    };
  };
  const envA = { R2: makeBucket() };
  const saved = await toolSaveDoc(envA, 'perf-sync', { title: '缓存预热文档', content: '正文内容：R2 与缓存。' });
  assert.ok(saved.startsWith('已保存为知识库文档'), saved);

  // 换一个桶实例（同一份底层数据）：模块级正文缓存对该桶是冷的
  const bucketB = makeBucket();
  const envB = { R2: bucketB };
  const reg = await kbGetRegistry(envB, { fresh: true });
  assert.equal(reg.length, 1);
  const docKey = 'kb/docs/' + reg[0].file;

  bucketB.stats.get = 0;
  const synced = await loadAllKbDocsForSync(envB);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].content, '正文内容：R2 与缓存。');
  const getsAfterSync = bucketB.stats.get;
  assert.ok(getsAfterSync >= 1, '冷缓存同步应至少读一次正文');

  // 同步时若把版本号传对，这里带 updated_at 校验应直接命中内存缓存
  const text = await kbReadDocTextCached(envB, docKey, reg[0].updated_at);
  assert.ok(text && text.includes('正文内容：R2 与缓存。'));
  assert.equal(bucketB.stats.get, getsAfterSync, '同步预热过的正文不应因版本号不匹配被丢弃重读');
});

test('TG / 微信 / 循环关键路径接线：占位消息重叠、context_token 后台落盘、轻量探测', async () => {
  const fs = await import('node:fs');
  const tg = fs.readFileSync(new URL('../src/telegram/handler.js', import.meta.url), 'utf8');
  assert.equal(tg.includes('const [, pendingMsgId] = await Promise.all'), false, 'TG 仍串行等待占位消息');
  assert.ok(tg.includes('const pendingReady = Promise.all([sendActionPromise, pendingMsgPromise])'), 'TG 占位消息未与 Agent 重叠');
  assert.ok(tg.includes('pendingProgress = { text: String(text), force: !!force }'), '占位消息就绪前的进度未暂存');
  assert.ok(tg.includes('ctx.waitUntil(delTask)'), 'TG 占位消息删除未移出回复关键路径');

  const wx = fs.readFileSync(new URL('../src/wechat/handler.js', import.meta.url), 'utf8');
  assert.ok(wx.includes('await deferOrAwait(ctx, ctxPersist)'), '微信 context_token 落盘未移出关键路径');
  assert.ok(wx.includes('await deferOrAwait(opts.ctx, tokenTasks)'), '微信轮询批量 token 未并行/后台落盘');
  assert.ok(wx.includes('kbReadDocTextCached(env, KB_DOCS_PREFIX + entry.file, entry.updated_at)'), '同步预热未传版本号');

  const loop = fs.readFileSync(new URL('../src/agent/loop.js', import.meta.url), 'utf8');
  assert.ok(loop.includes('probeAIChannel(env, targetModelId)'), 'loop 生图预判未改用轻量探测');
  assert.ok(loop.includes('workingMemory: opts && opts.workingMemory'), 'loop 未把 workingMemory 传给 memoryLoad');
  const worker = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  assert.ok(worker.includes('probeAIChannel(env, body.model)'), '/api/chat Agent 分支未改用轻量探测');
});
