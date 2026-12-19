#!/usr/bin/env node
// 每轮 CPU 热路径基准（v7.52.0）：把「一轮 Agent 对话里反复发生的纯 CPU 开销」打出来，
// 和 scripts/bench-r2.mjs（R2 往返）互补。
//
// 用法：
//   node scripts/bench-cpu.mjs           # 打印表格
//   node scripts/bench-cpu.mjs --json    # 输出 JSON，便于对比两次改动
//
// 说明：用内存桶 + 合成数据（240 条 L2 / 400 条 L3 / 60 篇 KB 文档）测的是**调用本身的 CPU**，
// 不代表线上绝对耗时；同一台机器上改前 / 改后对比才有意义。

import { performance } from 'node:perf_hooks';

import { memoryLoad, memoryPromptBlock, memoryRecordTurn } from '../src/memory/index.js';
import { buildAgentSystemPrompt } from '../src/agent/prompt.js';
import { resolvePersona } from '../src/agent/personas.js';
import { trimAgentMessages } from '../src/agent/stability.js';
import { buildAIRequest, probeChannel, resetChannelConfigCache } from '../src/channel.js';
import { recordEvolveEvent, createEvolveBuffer } from '../src/evolve/metrics.js';
import { htmlToStructuredText } from '../src/agent/tools-web.js';
import { rankArchive } from '../src/memory/archive.js';
import { renderIndexHtml, __resetIndexPageCache } from '../src/ui/index.js';

const AS_JSON = process.argv.includes('--json');
const results = [];

function record(name, ms, note) {
  results.push({ name, ms: Number(ms.toFixed(4)), note: note || '' });
}

function bench(name, fn, iters = 200, note) {
  for (let i = 0; i < Math.min(20, iters); i++) fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn(i);
  const ms = (performance.now() - t0) / iters;
  record(name, ms, note);
}

async function benchAsync(name, fn, iters = 100, note) {
  for (let i = 0; i < Math.min(10, iters); i++) await fn(i);
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) await fn(i);
  const ms = (performance.now() - t0) / iters;
  record(name, ms, note);
}

// 无延迟内存桶（带 etag / onlyIf 语义）
function makeBucket() {
  const data = new Map();
  const etags = new Map();
  let seq = 0;
  return {
    data,
    async get(key, opts) {
      if (!data.has(key)) return null;
      const full = String(data.get(key));
      let text = full;
      if (opts && opts.range) {
        const off = Math.max(0, opts.range.offset || 0);
        const len = opts.range.length == null ? full.length - off : opts.range.length;
        text = full.slice(off, off + len);
      }
      return { key, size: full.length, etag: etags.get(key) || 'e0', text: async () => text };
    },
    async put(key, value, opts) {
      if (opts && opts.onlyIf && opts.onlyIf.etagMatches && etags.get(key) !== opts.onlyIf.etagMatches) return null;
      data.set(key, String(value));
      seq += 1;
      etags.set(key, 'e' + seq);
      return { key, etag: etags.get(key) };
    },
    async delete(key) { data.delete(key); etags.delete(key); },
    async list() { return { objects: [], truncated: false }; },
  };
}

async function main() {
  const R2 = makeBucket();
  const ENV = { R2 };
  const chatId = 'bench';
  const long = [];
  for (let i = 0; i < 240; i++) {
    long.push({
      fact: `用户长期记忆第${i}条：他喜欢用 Python 写后端服务，常用框架 Django 与 FastAPI，部署在 Kubernetes 集群上，关注性能优化与监控告警。`,
      ts: Date.now() - i * 3600_000,
      file: 'f' + i + '.md',
      kind: ['fact', 'pref', 'id', 'task'][i % 4],
      weight: (i % 5) + 1,
      hits: i % 7,
      lastUsed: Date.now() - i * 1000,
    });
  }
  const archive = { items: [] };
  for (let i = 0; i < 400; i++) {
    archive.items.push({
      type: i % 2 ? 'memory' : 'session',
      text: `归档记录${i}：关于 Kubernetes 部署、Docker 容器、Nginx 反向代理与 TLS 证书配置的讨论要点。`,
      ts: Date.now() - i * 7200_000,
    });
  }
  const work = {
    updatedAt: Date.now(),
    items: Array.from({ length: 12 }, (_, i) => ({
      t: `会话要点${i}：帮我看看服务 502 的问题`,
      g: '已定位到上游超时，建议检查 keepalive 与 worker 连接数。',
      ts: Date.now() - i * 60000,
    })),
    pins: [{ text: '本次都用中文回答', ts: Date.now() }],
  };
  // 先写一次（同时登记 etag，否则首次 CAS 写会被判成冲突并重试 3 轮）
  await R2.put('kb/mem3/bench.json', JSON.stringify({ v: 2, chatId, work, long, archive }));

  const query = '帮我看看 Kubernetes 部署的 Python 服务为什么总是 502，需要排查 nginx 配置';
  const kbDocs = Array.from({ length: 60 }, (_, i) => ({
    file: `doc${i}.md`,
    title: `知识库文档标题${i}：Kubernetes 运维笔记`,
    source: 'https://example.com/a/very/long/source/url/' + i,
    updated_at: '2026-01-01T00:00:00Z',
  }));
  const envAI = {
    API_URL_1: 'https://mock.local/v1/chat/completions',
    API_KEY_1: 'k1',
    MODEL_1: 'mock-model:Mock',
    AGENT_MAX_STEPS: '6',
  };
  resetChannelConfigCache();

  const bundle = await memoryLoad(ENV, chatId, query);
  const persona = resolvePersona('auto', query, [{ role: 'user', content: query }]);

  // ---- 每轮固定开销 ----
  await benchAsync('memoryLoad（240 L2 + 400 L3，缓存命中）', () => memoryLoad(ENV, chatId, query), 100);
  bench('memoryPromptBlock', () => memoryPromptBlock(bundle, query), 300);
  bench('buildAgentSystemPrompt（60 篇 KB 列表）', () => buildAgentSystemPrompt(bundle.longterm, query, kbDocs, false, bundle, persona, null), 200);
  bench('rankArchive（400 条归档）', () => rankArchive(archive.items, query, 3), 300);
  bench('resolvePersona（自动路由）', () => resolvePersona('auto', query, [{ role: 'user', content: query }]), 500);

  // ---- 每步固定开销 ----
  const sys = { role: 'system', content: '你是 Cloudflare-Chat 智能助手：' + 'x'.repeat(3000) };
  const msgs = [sys];
  for (let i = 0; i < 8; i++) {
    msgs.push({ role: 'user', content: '历史问题 ' + i + ' ' + 'y'.repeat(400) });
    msgs.push({ role: 'assistant', content: '历史回答 ' + i + ' ' + 'z'.repeat(800) });
  }
  const loopStart = msgs.length;
  msgs.push({ role: 'user', content: query });
  for (let s = 0; s < 5; s++) {
    msgs.push({ role: 'assistant', content: '正在调用工具 ' + s, tool_calls: [{ id: 'c' + s, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'k8s 502' }) } }] });
    msgs.push({ role: 'tool', tool_call_id: 'c' + s, name: 'web_search', content: '搜索结果'.repeat(400) });
  }
  bench('trimAgentMessages（预算内）', () => trimAgentMessages(msgs, loopStart, 32000), 500);
  bench('trimAgentMessages（紧预算 8000）', () => trimAgentMessages(msgs, loopStart, 8000), 300);
  const payloadMsgs = msgs.map(m => ({ role: m.role, content: m.content }));
  bench('buildAIRequest + JSON.stringify（payload）', () => {
    const cfg = buildAIRequest(envAI, 'mock-model', payloadMsgs, true, undefined);
    JSON.stringify(cfg.payload);
  }, 300);
  const hist40 = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '问'.repeat(1000) }));
  bench('buildAIRequest（40 条历史 × 1000 字）', () => buildAIRequest(envAI, 'mock-model', hist40, false), 300);
  bench('probeChannel（同请求，仅探测）', () => probeChannel(envAI, 'mock-model'), 300);

  // ---- 收尾写入 ----
  await benchAsync('memoryRecordTurn（全量快照 CAS 写）', () => memoryRecordTurn(ENV, chatId, '帮我写一个排序算法', '好的，下面是快速排序的实现思路与完整代码示例。'), 50);

  // ---- 自我进化 ----
  const buf = createEvolveBuffer();
  const ev = {
    date: '2026-12-19', channel: 'tg', group: 'evolve', proposalRollout: { in: [], out: [] },
    personaId: 'ops', routeSource: 'auto', routeReason: 'matched', outcome: 'ok',
    steps: 3, tools: 4, fails: 0, ms: 4200, truncated: false,
    toolCalls: [{ name: 'web_search', calls: 1, fails: 0, ms: 900, timeouts: 0, samples: [900] }],
    kbMissTopics: [], query, nearMissPersonaId: '', nearMissTokens: ['kubernetes', '502'],
    correction: false, repeat: false, continue: false,
  };
  bench('recordEvolveEvent', () => recordEvolveEvent(buf, ev), 1000);

  // ---- 工具 / 页面 ----
  const htmlBig = '<html><head><title>Test</title><style>' + 'a{color:red}'.repeat(2000) + '</style></head><body>'
    + Array.from({ length: 800 }, (_, i) => `<div class="x"><h2>标题 ${i}</h2><p>这是一段中文正文内容，用于模拟网页抓取后的正文提取性能测试 ${i}。</p><a href="https://example.com/${i}">链接 ${i}</a></div>`).join('')
    + '</body></html>';
  bench('htmlToStructuredText（约 12 万字符 HTML）', () => htmlToStructuredText(htmlBig), 30);

  const opts = '<option value="mock-model" selected>Mock</option>';
  __resetIndexPageCache();
  bench('GET / 首次渲染（缓存未命中）', () => { __resetIndexPageCache(); return renderIndexHtml(opts); }, 30);
  renderIndexHtml(opts);
  bench('GET / 缓存命中', () => renderIndexHtml(opts), 5000);

  // 流式渲染：100 字符一帧，统计送入 Markdown 解析的字符量（增量 vs 朴素整段）
  const parts = [];
  for (let i = 0; i < 50; i++) parts.push(`第 ${i} 段正文内容，包含 **加粗** 与 \`inline\` 文本，模拟模型流式输出。`.repeat(3));
  const full = parts.join('\n\n');
  const findCut = (md) => {
    const s = String(md || '');
    const fenceMark = String.fromCharCode(96).repeat(3);
    let fence = false;
    let cut = 0;
    let lineStart = 0;
    const n = s.length;
    for (let i = 0; i <= n; i++) {
      if (i !== n && s.charCodeAt(i) !== 10) continue;
      const line = s.slice(lineStart, i).trim();
      if (line.indexOf(fenceMark) === 0 || line.indexOf('~~~') === 0) fence = !fence;
      else if (!fence && line === '' && i < n - 1) cut = i + 1;
      lineStart = i + 1;
    }
    return cut;
  };
  let naiveChars = 0;
  let incChars = 0;
  let state = { cut: 0, prefix: '' };
  for (let len = 100; len <= full.length; len += 100) {
    const md = full.slice(0, len);
    naiveChars += md.length;
    const cut = findCut(md);
    if (cut <= 0) { incChars += md.length; continue; }
    if (cut < state.cut || !md.startsWith(state.prefix)) state = { cut: 0, prefix: '' };
    if (cut > state.cut) {
      incChars += cut - state.cut;
      state.cut = cut;
      state.prefix = md.slice(0, cut);
    }
    incChars += md.length - state.cut;
  }
  record('流式渲染：送入 Markdown 解析的字符量', incChars / Math.max(1, naiveChars), '比值（朴素整段 = 1.0，越低越好）');

  if (AS_JSON) {
    console.log(JSON.stringify({ results }, null, 2));
    return;
  }
  console.log('');
  console.log('每轮 CPU 热路径基准（v7.52.0，内存桶 + 合成数据）');
  console.log('─'.repeat(78));
  for (const r of results) {
    const val = r.note.startsWith('比值') ? (r.ms * 100).toFixed(1) + '%' : r.ms.toFixed(4) + ' ms';
    console.log(String(r.name).padEnd(50) + String(val).padStart(12) + (r.note && !r.note.startsWith('比值') ? '  ' + r.note : ''));
  }
  console.log('─'.repeat(78));
  console.log('同一台机器上改前 / 改后对比才有意义；绝对数值不代表线上耗时。');
  console.log('');
}

main().catch((e) => { console.error(e); process.exit(1); });
