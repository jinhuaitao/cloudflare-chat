// v7.20.0 R2 提速回归测试：把「每次对话/每次保存到底打了几次 R2」变成断言。
//
// 为什么要有这一组：R2 的延迟（尤其跨区域）是这类项目里最大的固定成本之一，
// 但它不会体现在任何功能测试里 —— 少一次 list、少一次串行往返，用户只是"感觉快了点"。
// 这里用带计数与模拟 RTT 的内存桶，把操作数钉死，回退就报红。
//
// 覆盖：
//   1) 单飞：并发读同一个 key 只打一次 R2；
//   2) 重试：瞬时错误自动重试一次，不再把"读失败"当成"没有数据"；
//   3) 条件写（CAS）：etag 变了就写不进去，绝不覆盖别人刚写入的条目；
//   4) save_doc 不再 list（旧版每次保存一次全量目录扫描）；
//   5) 记忆冷启动后，同一 isolate 的后续读取零 R2 往返。

import test from 'node:test';
import assert from 'node:assert/strict';

import { storeGet, storeGetMeta, storeGetRange, storePutCas, storePutChecked, storeList, storeListAll, r2Snapshot, r2ResetStats } from '../src/store/r2.js';
import { tgSaveHistory } from '../src/tg-history.js';
import { agentSaveResumeState, agentLoadResumeState, tgAgentResumeKey } from '../src/agent/resume.js';
import { kbGetRegistry, kbGetRegistryEx, kbSaveRegistry, kbMutateRegistry } from '../src/kb/registry.js';
import { toolSaveDoc } from '../src/kb/doc-tools.js';
import { memoryLoad } from '../src/memory/index.js';
import { memKey } from '../src/memory/layers.js';
import { memSnapshot } from '../src/memory/store.js';
import { wmGet } from '../src/memory/working.js';
import { ltGet } from '../src/memory/longterm.js';
import { arGet } from '../src/memory/archive.js';
import { tgAgentChat, prefetchAgentContext } from '../src/agent/loop.js';
import { agentSetMode, agentSetPersona, agentGetMode, agentGetPersona } from '../src/agent/mode.js';
import { loadEvolveConfig, __resetEvolveConfigCache } from '../src/evolve/store.js';
import { markUpdateSeen } from '../src/telegram/handler.js';
import { resetChannelConfigCache } from '../src/channel.js';

// 带 etag / onlyIf / 操作计数的内存桶，并给每次访问加 1ms 模拟 RTT
function makeR2(initial = {}) {
  const data = new Map();
  const etags = new Map();
  const stats = { get: 0, put: 0, list: 0, del: 0, casFail: 0, getKeys: [] };
  let seq = 0;
  const bytes = (s) => new TextEncoder().encode(String(s)).byteLength;
  const bump = (key) => { seq += 1; etags.set(key, 'e' + seq); return etags.get(key); };
  for (const [k, v] of Object.entries(initial)) { data.set(k, String(v)); bump(k); }
  return {
    stats,
    data,
    etags,
    async get(key, opts) {
      stats.get += 1;
      stats.getKeys.push(key);
      await new Promise(r => setTimeout(r, 1));
      if (!data.has(key)) return null;
      const etag = etags.get(key);
      if (opts && opts.onlyIf && opts.onlyIf.etagMatches && opts.onlyIf.etagMatches !== etag) return null;
      const text = String(data.get(key));
      return { key, size: bytes(text), etag, text: async () => text };
    },
    async put(key, value, opts) {
      stats.put += 1;
      await new Promise(r => setTimeout(r, 1));
      if (opts && opts.onlyIf && ((opts.onlyIf.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches)
        || (opts.onlyIf.etagDoesNotMatch === '*' && data.has(key)))) {
        stats.casFail += 1;
        return null;
      }
      data.set(key, String(value));
      return { key, etag: bump(key) };
    },
    async delete(key) {
      stats.del += 1;
      if (Array.isArray(key)) key.forEach(k => { data.delete(k); etags.delete(k); });
      else { data.delete(key); etags.delete(key); }
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      stats.list += 1;
      const keys = [...data.keys()].filter(k => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + limit);
      return {
        objects: page.map(k => ({ key: k, size: bytes(data.get(k)) })),
        truncated: start + limit < keys.length,
        cursor: start + limit < keys.length ? String(start + limit) : undefined,
      };
    },
  };
}

test('单飞按桶隔离：相同 key 不共享不同桶的数据', async () => {
  const a = { R2: makeR2({ same: '甲' }) };
  const b = { R2: makeR2({ same: '乙' }) };
  const values = await Promise.all([storeGet(a, 'same'), storeGet(b, 'same')]);
  assert.deepEqual(values, ['甲', '乙']);
});

test('正文与元数据并发读取共享一次 GET', async () => {
  const env = { R2: makeR2({ meta: '正文' }) };
  const [text, meta] = await Promise.all([storeGet(env, 'meta'), storeGetMeta(env, 'meta')]);
  assert.equal(text, '正文');
  assert.equal(meta.text, text);
  assert.ok(meta.etag);
  assert.equal(env.R2.stats.get, 1);
});

test('首次 CAS 创建只允许一个写入者成功', async () => {
  const env = { R2: makeR2() };
  const results = await Promise.all([
    storePutCas(env, 'new', '甲', ''), storePutCas(env, 'new', '乙', '')
  ]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.conflict).length, 1);
});

test('条件写异常不能退回无条件写', async () => {
  const env = { R2: makeR2({ guarded: '原始内容' }) };
  const put = env.R2.put;
  let attempts = 0;
  env.R2.put = async (key, value, opts) => {
    attempts += 1;
    if (opts?.onlyIf) throw new Error('permission denied');
    return put(key, value, opts);
  };
  const result = await storePutCas(env, 'guarded', '不应覆盖', env.R2.etags.get('guarded'));
  assert.equal(result.ok, false);
  assert.equal(env.R2.data.get('guarded'), '原始内容');
  assert.equal(attempts, 1);
});

test('写入后读取不复用写入前尚未完成的 GET', async () => {
  const env = { R2: makeR2({ changing: '旧正文' }) };
  const get = env.R2.get;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  env.R2.get = async (key, opts) => {
    const obj = await get(key, opts);
    if (first) {
      first = false;
      started.resolve();
      await release.promise;
    }
    return obj;
  };
  const old = storeGet(env, 'changing');
  try {
    await started.promise;
    await storePutChecked(env, 'changing', '新正文');
    const current = storeGet(env, 'changing');
    release.resolve();
    assert.equal(await current, '新正文');
    assert.equal(await old, '旧正文');
  } finally { release.resolve(); }
});

test('正文消费失败会重新 GET，指标包含实际重试与 list', async () => {
  const env = { R2: makeR2({ retryBody: '完整正文' }) };
  const get = env.R2.get;
  let first = true;
  env.R2.get = async (key, opts) => {
    const obj = await get(key, opts);
    if (first) {
      first = false;
      obj.text = async () => { throw new Error('network connection lost'); };
    }
    return obj;
  };
  r2ResetStats();
  assert.equal(await storeGet(env, 'retryBody'), '完整正文');
  await storeList(env, {});
  assert.equal(r2Snapshot().get, 2);
  assert.equal(r2Snapshot().retry, 1);
  assert.equal(r2Snapshot().list, 1);
});

test('单飞：并发读同一个 key 只打一次 R2', async () => {
  const r2 = makeR2({ 'shared/key': '同一个对象' });
  const env = { R2: r2 };
  const [a, b, c] = await Promise.all([
    storeGet(env, 'shared/key'),
    storeGet(env, 'shared/key'),
    storeGet(env, 'shared/key'),
  ]);
  assert.equal(a, '同一个对象');
  assert.equal(b, '同一个对象');
  assert.equal(c, '同一个对象');
  assert.equal(r2.stats.get, 1, '三个并发读合并成一次 R2 GET（实际 ' + r2.stats.get + ' 次）');
});

test('瞬时错误自动重试，不再把「读失败」当成「没有数据」', async () => {
  const r2 = makeR2();
  r2.data.set('flaky/key', '最终读到了');
  let first = true;
  const original = r2.get;
  r2.get = async (key, opts) => {
    if (first) { first = false; throw new Error('network connection lost'); }
    return await original(key, opts);
  };
  r2ResetStats();
  const v = await storeGet({ R2: r2 }, 'flaky/key');
  assert.equal(v, '最终读到了');
  assert.equal(r2Snapshot().retry >= 1, true, '应记录一次重试');
  assert.equal(r2Snapshot().fail, 0, '重试成功后不应计入失败');
});

test('条件写（CAS）：etag 变了就写不进去，绝不覆盖别人刚写入的条目', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  await kbSaveRegistry(env, [{ file: 'a.md', title: '甲' }]);
  const cur = await kbGetRegistryEx(env, { fresh: true });
  assert.ok(cur.etag, '读注册表应带出 etag');

  // 另一个实例抢先写入乙
  await r2.put('kb/docs/registry.json', JSON.stringify([{ file: 'b.md', title: '乙' }]));

  const ok = await kbSaveRegistry(env, [{ file: 'a.md', title: '甲（旧快照）' }], { expectEtag: cur.etag });
  assert.equal(ok, false, '预条件失败必须返回 false，不能静默覆盖');
  const afterConflict = JSON.parse(r2.data.get('kb/docs/registry.json'));
  assert.deepEqual(afterConflict.map(e => e.file), ['b.md'], '别人的条目不能被冲掉');

  // 走 kbMutateRegistry：重读后重算，三方条目都在
  const merged = await kbMutateRegistry(env, (list) => {
    list.push({ file: 'c.md', title: '丙' });
    return list;
  });
  assert.equal(merged.ok, true);
  assert.deepEqual(JSON.parse(r2.data.get('kb/docs/registry.json')).map(e => e.file).sort(), ['b.md', 'c.md']);
});

test('CAS 冲突后 storePutCas 明确返回 conflict', async () => {
  const r2 = makeR2({ 'cas/key': 'v1' });
  const env = { R2: r2 };
  const first = await storePutCas(env, 'cas/key', 'v2', r2.etags.get('cas/key'));
  assert.equal(first.ok, true);
  assert.equal(first.cas, true);
  const stale = await storePutCas(env, 'cas/key', 'v3', 'e999');
  assert.equal(stale.ok, false);
  assert.equal(stale.conflict, true);
  assert.equal(r2.data.get('cas/key'), 'v2', '冲突时不能落盘');
});

test('save_doc 不再 list 目录，操作数收敛到 1 读 + 2 写', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  // 空桶第一次保存：注册表缺失 → 自愈需要 list 一次（这是唯一必须的目录扫描）
  const out = await toolSaveDoc(env, 'perf', { title: '性能文档', content: '正文内容' });
  assert.ok(out.startsWith('已保存为知识库文档'), out);
  assert.equal(r2.stats.list, 1, '注册表缺失时的自愈扫描只该有一次');
  assert.ok(r2.stats.get + r2.stats.put <= 6,
    '一次保存的 R2 操作数应受控（实际 get=' + r2.stats.get + ' put=' + r2.stats.put + '）');

  // 覆盖保存：注册表已在，必须 0 次 list；正文 + 快照并行写
  const before = { get: r2.stats.get, put: r2.stats.put, list: r2.stats.list };
  const out2 = await toolSaveDoc(env, 'perf', { title: '性能文档', content: '第二版正文' });
  assert.ok(out2.includes('已覆盖旧版'), out2);
  assert.equal(r2.stats.list, before.list, '保存路径不应再扫描目录（新增 ' + (r2.stats.list - before.list) + ' 次 list）');
  assert.equal(r2.stats.get - before.get, 1, '只需读一次注册表：旧正文命中正文缓存');
  assert.equal(r2.stats.put - before.put, 3, '正文 + 快照 + 注册表，三次写');
});

test('记忆冷启动后，同一 isolate 的后续读取零 R2 往返', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  const chatId = 'perf-mem-1';
  const first = await memoryLoad(env, chatId, '今天天气');
  assert.equal(first.stats.l1Items, 0);
  const afterFirst = r2.stats.get;
  assert.ok(afterFirst > 0, '首次加载必须回源');

  const second = await memoryLoad(env, chatId, '今天天气');
  assert.equal(second.stats.l2, 0);
  assert.equal(r2.stats.get, afterFirst, '第二次加载应全部命中 isolate 缓存（新增 ' + (r2.stats.get - afterFirst) + ' 次 GET）');
});

test('重复写入相同内容不再产生 PUT', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  const { wmPin } = await import('../src/memory/working.js');
  const chatId = 'perf-wm-1';
  const a = await wmPin(env, chatId, '本会话只用中文回答');
  assert.equal(a.ok, true);
  const puts = r2.stats.put;
  const b = await wmPin(env, chatId, '本会话只用中文回答');
  assert.equal(b.duplicate, true);
  assert.equal(r2.stats.put, puts, '内容没变的重复 pin 不应再写 R2');
});

test('写入失败会重试并如实返回 false', async () => {
  const r2 = makeR2();
  let n = 0;
  const original = r2.put;
  r2.put = async (key, value, opts) => {
    n += 1;
    if (n === 1) throw new Error('503 service unavailable');
    return await original(key, value, opts);
  };
  const ok = await storePutChecked({ R2: r2 }, 'retry/put', 'v');
  assert.equal(ok, true, '一次瞬时失败后应重试成功');
  assert.equal(r2.data.get('retry/put'), 'v');
});

test('Web 只读且未开启工作记忆时跳过记忆 R2 读取（不再空打 1~6 次 GET）', async () => {
  const r2 = makeR2({
    'kb/docs/registry.json': JSON.stringify([{ file: 'a.md', title: 'A', updated_at: 'v1' }]),
    'kb/evolve/proposals.json': JSON.stringify({ v: 1, items: [], audit: [] }),
  });
  const env = {
    R2: r2,
    API_URL_1: 'https://mock.local/v1/chat/completions',
    API_KEY_1: 'k1',
    MODEL_1: 'mock-model:Mock',
  };
  resetChannelConfigCache();
  __resetEvolveConfigCache();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
  try {
    const r = await tgAgentChat(env, async () => ({ ok: true }), 'web_perf_skip_mem', null,
      [{ role: 'user', content: '你好' }], true, null,
      { maxRuntimeMs: 30000, kbReadOnly: true, workingMemory: false, persona: 'auto' });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.text, 'ok');
    assert.equal(r2.stats.getKeys.some(k => k.startsWith('kb/mem3/')), false,
      '不应读取任何记忆键：' + r2.stats.getKeys.join(','));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('prefetchAgentContext 预热第二批缓存，后续加载零新增 R2 GET/LIST', async () => {
  const now = Date.now();
  const chatId = 'pf-warm-1';
  const r2 = makeR2({
    [memKey(chatId)]: JSON.stringify({
      v: 2, chatId,
      work: { updatedAt: now, items: [{ t: '话题', g: '结论', ts: now }], pins: [] },
      long: [{ fact: '用户喜欢喝茶', ts: now, file: 'f.md', kind: 'fact', weight: 3, hits: 0, lastUsed: 0 }],
      archive: { items: [] },
    }),
    'kb/docs/registry.json': JSON.stringify([{ file: 'a.md', title: 'A', updated_at: 'v1' }]),
    'kb/evolve/proposals.json': JSON.stringify({ v: 1, items: [], audit: [] }),
    ['agent_persona_' + chatId]: 'coder',
  });
  const env = { R2: r2 };
  __resetEvolveConfigCache();
  await prefetchAgentContext(env, chatId);
  const snap = { get: r2.stats.get, put: r2.stats.put, list: r2.stats.list };

  const bundle = await memoryLoad(env, chatId, '茶');
  const reg = await kbGetRegistry(env);
  const persona = await agentGetPersona(env, chatId);
  await loadEvolveConfig(env);
  assert.equal(bundle.stats.l2, 1);
  assert.equal(reg.length, 1);
  assert.equal(persona, 'coder');
  assert.equal(r2.stats.get, snap.get, '后续读取应全部命中预热缓存');
  assert.equal(r2.stats.put, snap.put);
  assert.equal(r2.stats.list, snap.list);
});

test('重复设置相同的 Agent 开关/人格不再产生 R2 PUT', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  await agentSetMode(env, 'dup-mode', true);
  const p1 = r2.stats.put;
  await agentSetMode(env, 'dup-mode', true);
  assert.equal(r2.stats.put, p1, '相同开关值不应重复写');

  await agentSetPersona(env, 'dup-persona', 'coder');
  const p2 = r2.stats.put;
  await agentSetPersona(env, 'dup-persona', 'coder');
  assert.equal(r2.stats.put, p2, '相同人格值不应重复写');
});

test('Telegram 去重窗口在 ctx.waitUntil 下不阻塞消息处理，后台仍完成落盘', async () => {
  const r2 = makeR2();
  const gate = Promise.withResolvers();
  const originalPut = r2.put;
  let started = false;
  r2.put = async (key, value, opts) => {
    if (key === 'tg_updates_dedup') { started = true; await gate.promise; }
    return originalPut(key, value, opts);
  };
  const tasks = [];
  const ctx = { waitUntil(p) { tasks.push(p); } };
  const env = { R2: r2 };
  const dup = await markUpdateSeen(env, 987654321, ctx);
  assert.equal(dup, false);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(started, true, '后台写入应已发起');
  assert.equal(r2.data.has('tg_updates_dedup'), false, '消息处理不应等待 PUT 完成');
  gate.resolve();
  await Promise.all(tasks);
  assert.ok(String(r2.data.get('tg_updates_dedup')).includes('987654321'));
  assert.equal(await markUpdateSeen(env, 987654321, ctx), true, '重复 update 应被内存去重命中');
});

test('记忆读取共享只读快照引用但不污染缓存', async () => {
  const now = Date.now();
  const chatId = 'ref-mem-1';
  const r2 = makeR2({
    [memKey(chatId)]: JSON.stringify({
      v: 2, chatId,
      work: { updatedAt: now, items: [{ t: '话题', g: '结论', ts: now }], pins: [] },
      long: [{ fact: '事实一', ts: now, file: 'a.md', kind: 'fact', weight: 3, hits: 0, lastUsed: 0 }],
      archive: { items: [{ type: 'session', text: '归档一', ts: now }] },
    }),
  });
  const env = { R2: r2 };
  const [wm, lt, ar] = await Promise.all([wmGet(env, chatId), ltGet(env, chatId), arGet(env, chatId)]);
  wm.items[0].t = '被改';
  lt[0].fact = '被改';
  ar.items[0].text = '被改';
  const snap = await memSnapshot(env, chatId);
  assert.equal(snap.work.items[0].t, '话题');
  assert.equal(snap.long[0].fact, '事实一');
  assert.equal(snap.archive.items[0].text, '归档一');
});

test('三层记忆合并单对象：稳态冷读 1 GET，每轮写入 1 PUT 原子带沉淀', async () => {
  const { memKey, WM_MAX_ITEMS } = await import('../src/memory/layers.js');
  const { wmRecordTurn } = await import('../src/memory/working.js');
  const now = Date.now();
  const work = {
    updatedAt: now,
    items: Array.from({ length: WM_MAX_ITEMS }, (_, i) => ({ t: '历史话题' + i, g: '结论' + i, ts: now - (WM_MAX_ITEMS - i) * 60000 })),
    pins: []
  };
  const r2 = makeR2({ [memKey('perf-uni')]: JSON.stringify({ v: 2, chatId: 'perf-uni', work, long: [], archive: { items: [] } }) });
  const env = { R2: r2 };

  const bundle = await memoryLoad(env, 'perf-uni', '历史话题');
  assert.equal(bundle.stats.l1Items, WM_MAX_ITEMS);
  assert.equal(r2.stats.get, 1, '三层冷读合并为 1 次 GET（旧版 3 次）');

  const puts = r2.stats.put;
  const r = await wmRecordTurn(env, 'perf-uni', '一个全新的话题：R2 性能优化', '单对象加条件写。');
  assert.equal(r.spilled, 1);
  assert.equal(r2.stats.put - puts, 1, '要点 + 溢出沉淀在同一次 PUT（旧版要点与归档各一次）');
  assert.equal(r2.stats.get, 1, '写路径复用缓存快照，不额外回源');
});

test('storeListAll 自动翻页合并全部对象，失败 / 游标不前进 / 超页数上限都整体失败', async () => {
  const r2 = makeR2({ 'p/a': '1', 'p/b': '2', 'p/c': '3', 'p/d': '4', 'p/e': '5', 'other/x': '0' });
  const all = await storeListAll({ R2: r2 }, { prefix: 'p/', limit: 2 });
  assert.equal(all.failed, false);
  assert.deepEqual(all.objects.map(o => o.key), ['p/a', 'p/b', 'p/c', 'p/d', 'p/e']);
  assert.equal(r2.stats.list, 3, '5 个对象按每页 2 个应翻 3 页');

  // 第二页失败：整体 failed，不把半截目录当完整快照返回
  const r2b = makeR2({ 'p/a': '1', 'p/b': '2', 'p/c': '3' });
  let calls = 0;
  const origList = r2b.list;
  r2b.list = async (opts) => {
    calls += 1;
    if (calls === 2) throw new Error('permission denied');
    return origList(opts);
  };
  const half = await storeListAll({ R2: r2b }, { prefix: 'p/', limit: 2 });
  assert.equal(half.failed, true);
  assert.equal(half.objects.length, 0, '失败时不能把半截目录返回');

  // 游标不前进：防止死循环
  const stuck = makeR2({ 'p/a': '1' });
  stuck.list = async () => ({ objects: [{ key: 'p/a', size: 1 }], truncated: true, cursor: 'same' });
  const stuckRes = await storeListAll({ R2: stuck }, { prefix: 'p/', limit: 1 });
  assert.equal(stuckRes.failed, true);

  // 达到页数上限仍未列完：整体失败并标明 truncated
  const many = makeR2({ 'p/a': '1', 'p/b': '2', 'p/c': '3' });
  const capped = await storeListAll({ R2: many }, { prefix: 'p/', limit: 1, maxPages: 2 });
  assert.equal(capped.failed, true);
  assert.equal(capped.truncated, true);
});

test('并发读取同一字节范围共享一次 GET', async () => {
  const r2 = makeR2({ 'doc.md': 'x'.repeat(5000) });
  const env = { R2: r2 };
  const [a, b] = await Promise.all([
    storeGetRange(env, 'doc.md', 0, 4096),
    storeGetRange(env, 'doc.md', 0, 4096),
  ]);
  assert.equal(a, b);
  assert.equal(r2.stats.get, 1, '相同范围并发读应合并成一次 GET');
});

test('历史保存失败不记「已落盘」，下次相同内容仍会真正重试写入', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  let fail = true;
  const original = r2.put;
  r2.put = async (key, value, opts) => {
    if (fail) throw new Error('permission denied');
    return original(key, value, opts);
  };
  const h = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好呀' }];
  const first = await tgSaveHistory(env, 'hist-fail', h);
  assert.equal(first, false, '写入失败应如实返回 false');
  assert.equal(r2.data.has('tg_hist_hist-fail'), false);
  fail = false;
  const second = await tgSaveHistory(env, 'hist-fail', h);
  assert.equal(second, true, '同一内容再次保存应真正重试写入');
  assert.ok(r2.data.has('tg_hist_hist-fail'));
  const puts = r2.stats.put;
  const third = await tgSaveHistory(env, 'hist-fail', h);
  assert.equal(third, true);
  assert.equal(r2.stats.put, puts, '成功后相同内容不再重复 PUT');
});

test('断点存档损坏 / 首条不是 system / 含非法角色时清掉并按无断点处理', async () => {
  const store = new Map();
  const env = { R2: {
    async put(key, value) { store.set(key, String(value)); },
    async get(key) { return store.has(key) ? { text: async () => store.get(key) } : null; },
    async delete(key) { store.delete(key); },
  } };
  const key = tgAgentResumeKey('r1');
  await agentSaveResumeState(env, 'r1', { savedAt: Date.now(), messages: [{ role: 'user', content: '你好' }] });
  assert.equal(await agentLoadResumeState(env, 'r1'), null, '首条不是 system 的存档应被拒绝');
  assert.equal(store.has(key), false, '坏档应被清理');

  await agentSaveResumeState(env, 'r1', { savedAt: Date.now(), messages: [{ role: 'system', content: 's' }, { role: 'hacker', content: 'x' }] });
  assert.equal(await agentLoadResumeState(env, 'r1'), null, '含非法 role 的存档应被拒绝');
  assert.equal(store.has(key), false);

  store.set(key, '{not json');
  assert.equal(await agentLoadResumeState(env, 'r1'), null, '损坏 JSON 应被拒绝');
  assert.equal(store.has(key), false);

  const okState = { savedAt: Date.now(), messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'q' }] };
  await agentSaveResumeState(env, 'r1', okState);
  const loaded = await agentLoadResumeState(env, 'r1');
  assert.ok(loaded && loaded.messages.length === 2, '合法存档应正常返回');
});

test('开关 / 人格写入失败不更新缓存，返回 false 且下次会真正重试落盘', async () => {
  const r2 = makeR2();
  const env = { R2: r2 };
  let fail = true;
  const original = r2.put;
  r2.put = async (key, value, opts) => {
    if (fail) throw new Error('permission denied');
    return original(key, value, opts);
  };
  const ok1 = await agentSetMode(env, 'mode-fail', false);
  assert.equal(ok1, false, '写入失败应如实返回 false');
  assert.equal(await agentGetMode(env, 'mode-fail'), true, '未落盘的值不能当成生效缓存');
  fail = false;
  const ok2 = await agentSetMode(env, 'mode-fail', false);
  assert.equal(ok2, true, '恢复后再次设置应真正写入');
  assert.equal(await agentGetMode(env, 'mode-fail'), false);

  let fail2 = true;
  r2.put = async (key, value, opts) => {
    if (fail2) throw new Error('permission denied');
    return original(key, value, opts);
  };
  const p1 = await agentSetPersona(env, 'persona-fail', 'coder');
  assert.equal(p1, false);
  assert.equal(await agentGetPersona(env, 'persona-fail'), 'auto');
  fail2 = false;
  const p2 = await agentSetPersona(env, 'persona-fail', 'coder');
  assert.equal(p2, true);
  assert.equal(await agentGetPersona(env, 'persona-fail'), 'coder');
});
