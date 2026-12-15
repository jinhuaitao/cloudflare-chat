// 热点路径微基准（Node 本地，非 Cloudflare 真机）：用确定性输入量化「每轮对话都会发生」
// 的纯 CPU 开销，便于改动前后对比。运行：node scripts/bench-hotpath.mjs
// 注意：绝对毫秒数只用于同机对比；线上主要成本仍是 R2 往返与上游模型延迟。
import { performance } from 'node:perf_hooks';
import { HTML_CONTENT } from '../src/ui/index.js';
import { buildAgentSystemPrompt } from '../src/agent/prompt.js';
import { memoryLoad } from '../src/memory/index.js';
import { rankLongterm } from '../src/memory/longterm.js';
import { memTokens } from '../src/memory/layers.js';
import { trimAgentMessages } from '../src/agent/stability.js';
import { buildAIRequest, resetChannelConfigCache } from '../src/channel.js';
import { kbSearchDocBodyEx, docSearchTokens } from '../src/kb/doc-tools.js';

function bench(name, fn, n = 100) {
  fn();
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn();
  const dt = (performance.now() - t0) / n;
  console.log(name.padEnd(52), dt.toFixed(3) + ' ms/op');
  return dt;
}

// 1) 首页 HTML：旧版每次请求两次全串 replaceAll；现在命中缓存只返回已有字符串
bench('首页 HTML：每次 replaceAll 152KB（旧版路径）', () => {
  return HTML_CONTENT.replaceAll('{{MODEL_OPTIONS}}', '<option value="a" selected>A</option>')
    .replaceAll('{{APP_VERSION}}', '7.45.0');
}, 100);
bench('首页 HTML：缓存命中直接返回（现在）', () => HTML_CONTENT, 1000000);

// 2) L2 240 条长期记忆的提示词排序
const facts = Array.from({ length: 240 }, (_, i) => ({
  fact: `用户的第${i}条长期记忆：喜欢在周末研究 Cloudflare Workers 与 R2 存储性能优化方案${i}`,
  ts: Date.now() - i * 3600e3, weight: 3, hits: i % 5, kind: 'fact',
}));
const query = 'Cloudflare R2 存储桶怎么配';
bench('rankLongterm 240 条：每次新建 240 个 Set（旧版）', () => {
  for (const m of facts) new Set(memTokens(m.fact));
  return rankLongterm(facts, query, 240, { includeAll: true });
}, 100);
bench('rankLongterm 240 条：分词集合有界缓存（现在）', () => rankLongterm(facts, query, 240, { includeAll: true }), 100);

// 3) 一轮的 memoryLoad + 提示词渲染（240 条 L2 + 200 条 L3，内存桶零 RTT）
const snap = {
  v: 2, chatId: 'bench',
  work: { updatedAt: Date.now(), items: [{ t: '如何配置 Cloudflare R2 存储桶', g: '先建桶再绑定', ts: Date.now() }], pins: [] },
  long: facts,
  archive: { items: Array.from({ length: 200 }, (_, i) => ({ type: 'memory', text: '[事实] 归档内容 ' + i + ' Cloudflare Workers', ts: 1 })) },
};
const r2 = {
  async get(key) {
    const text = key === 'kb/mem3/bench.json' ? JSON.stringify(snap) : null;
    if (!text) return null;
    return { key, size: text.length, etag: 'e1', text: async () => text };
  },
  async put() { return { etag: 'e2' }; },
  async delete() {},
  async list() { return { objects: [], truncated: false }; },
};
const env = { R2: r2 };
const bundle = await memoryLoad(env, 'bench', query);
bench('memoryLoad + 三层渲染（240 L2 + 200 L3，命中缓存）', () => {
  const b = {
    working: bundle.working, longterm: bundle.longterm, archive: bundle.archive,
    budgets: bundle.budgets, query, l2Picked: bundle.l2Picked, l2Query: query,
  };
  return buildAgentSystemPrompt([], query, [{ title: 'A', source: 'https://x' }, { title: 'B' }], false, b);
}, 200);

// 4) 41 条消息、约 6 万字符的上下文裁剪与请求构建（每步都会发生）
const msgs = [{ role: 'system', content: 'x'.repeat(3000) }];
for (let i = 0; i < 20; i++) {
  msgs.push({ role: 'user', content: '问题'.repeat(200) });
  msgs.push({ role: 'assistant', content: '回答'.repeat(500) });
}
bench('trimAgentMessages：41 条 / 60k 字符', () => trimAgentMessages(msgs, msgs.length, 24000), 200);

resetChannelConfigCache();
const chatEnv = { API_URL_1: 'https://mock.local/v1/chat/completions', API_KEY_1: 'k', MODEL_1: 'm:M' };
bench('buildAIRequest + JSON.stringify：41 条消息', () => {
  const cfg = buildAIRequest(chatEnv, 'm', msgs, true, []);
  return JSON.stringify(cfg.payload);
}, 200);

// 5) 知识库全文检索（正文已命中 L1 缓存，纯 CPU）：当前全链路 vs 旧版窗口打分参考值
const kbData = new Map();
const kbEntries = [];
for (let i = 0; i < 20; i++) {
  const body = '---\ntitle: "文档' + i + '"\n---\n\n' + '普通内容 '.repeat(2500) + (i === 19 ? ' 星轨引擎 独有锚点' : '');
  kbData.set('kb/docs/doc' + i + '.md', body);
  kbEntries.push({ file: 'doc' + i + '.md', title: '文档' + i, updated_at: 'v1' });
}
const kbEnv = {
  R2: {
    async get(key) {
      if (!kbData.has(key)) return null;
      const text = String(kbData.get(key));
      return { key, size: text.length, etag: 'e', text: async () => text };
    },
    async put() { return { etag: 'e' }; },
    async list() { return { objects: [], truncated: false }; },
  },
};
// 旧算法窗口打分副本（仅打分本身，不含包装开销）：对每个 800 字步长窗口都切 1200 字子串再逐词 indexOf
function oldWindowScan(lower, query, titleLower) {
  const tokens = docSearchTokens(query);
  const WIN = 1200, STEP = 800;
  let titleBonus = 0;
  for (const tk of tokens) if (tk.length >= 2 && titleLower.indexOf(tk) !== -1) titleBonus += tk.length * 4;
  let bestScore = 0, bestPos = -1;
  for (let pos = 0; pos < lower.length; pos += STEP) {
    const winText = lower.slice(pos, pos + WIN);
    let score = titleBonus, matchedLongTokens = 0;
    for (const tk of tokens) {
      const idx = winText.indexOf(tk);
      if (idx !== -1) {
        let occ = 1, nextFrom = idx + tk.length;
        while (occ < 4) { const nxt = winText.indexOf(tk, nextFrom); if (nxt === -1) break; occ++; nextFrom = nxt + tk.length; }
        const tfWeight = 1 + (occ - 1) * 0.3;
        if (tk.length >= 2) { score += tk.length * 3 * tfWeight; matchedLongTokens++; } else score += 1;
      }
    }
    if (matchedLongTokens === 0) continue;
    if (score > bestScore) { bestScore = score; bestPos = pos; }
  }
  return { bestScore, bestPos };
}
const bigDoc = '---\ntitle: "大文档"\n---\n' + '普通内容 '.repeat(40000) + ' 星轨引擎';
const bigEnv = { R2: { ...kbEnv.R2, async get(key) { const text = bigDoc; return { key, size: text.length, etag: 'e', text: async () => text }; } } };
const bigEntries = [{ file: 'big.md', title: '大文档', updated_at: 'v1' }];
const bigLower = bigDoc.toLowerCase();
async function benchKb(label, fn, n = 20) {
  await fn(0);
  const t0 = performance.now();
  for (let i = 1; i <= n; i++) await fn(i);
  console.log(label.padEnd(52), ((performance.now() - t0) / n).toFixed(3) + ' ms/op');
}
await benchKb('KB 检索 20 篇×20k 稀有词（全链路，现在）', async (i) => kbSearchDocBodyEx(kbEnv, kbEntries, '星轨引擎' + i));
await benchKb('KB 检索 20 篇×20k 高频词（全链路，现在）', async (i) => kbSearchDocBodyEx(kbEnv, kbEntries, '普通内容' + i));
await benchKb('KB 检索 1 篇×200k 稀有词（全链路，现在）', async (i) => kbSearchDocBodyEx(bigEnv, bigEntries, '星轨引擎' + i));
await benchKb('参考：旧窗口打分 1 篇×200k 稀有词（仅打分）', async (i) => oldWindowScan(bigLower, '星轨引擎' + i, '大文档'));
await benchKb('参考：旧窗口打分 1 篇×200k 高频词（仅打分）', async (i) => oldWindowScan(bigLower, '普通内容' + i, '大文档'));
