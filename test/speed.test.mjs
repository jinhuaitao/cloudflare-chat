// v7.52.0 全链路提速回归测试：
//   1) probeChannel 轻量探测（不构建 payload、不消耗多 Key 轮询位）与 buildAIRequest 同源；
//   2) 首页 HTML 渲染缓存 + ETag/304；
//   3) 流式 Markdown 增量渲染切分点（代码围栏内不切、普通空行切）；
//   4) 生图异步任务早期快节奏轮询（nextPollDelay）；
//   5) web_search 预读等待上限：慢页面不拖住搜索结果，后台继续预热缓存；
//   6) rankArchive 小写缓存不改变排序结果；
//   7) 通道路径：Telegram 占位删除不阻塞回复、状态类命令并行读取。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { probeChannel, buildAIRequest, resetChannelConfigCache } from '../src/channel.js';
import { renderIndexHtml, __resetIndexPageCache, HTML_CONTENT } from '../src/ui/index.js';
import { nextPollDelay } from '../src/image-task.js';
import { toolWebSearch } from '../src/agent/tools-web.js';
import { rankArchive } from '../src/memory/archive.js';
import worker from '../_worker.js';

const ENV_AI = {
  API_URL_1: 'https://mock.local/v1/chat/completions',
  API_KEY_1: 'k1,k2',
  MODEL_1: 'mock-model:Mock',
};

// ==================== 1) probeChannel ====================

test('probeChannel 与 buildAIRequest 的错误文案与生图判定一致', () => {
  resetChannelConfigCache();
  const noModel = probeChannel({}, 'x');
  const noModelCfg = buildAIRequest({}, 'x', [{ role: 'user', content: 'hi' }], false);
  assert.equal(noModel.error, noModelCfg.error, '无模型时错误文案必须同源');

  resetChannelConfigCache();
  const textProbe = probeChannel(ENV_AI, 'mock-model');
  assert.equal(textProbe.error, undefined);
  assert.equal(textProbe.isImageAPI, false);
  assert.equal(textProbe.apiUrl, ENV_AI.API_URL_1);

  resetChannelConfigCache();
  const imgEnv = {
    API_URL_1: 'https://api-inference.modelscope.cn/v1/images/generations',
    API_KEY_1: 'k1',
    MODEL_1: 'image-model:Image',
  };
  const imgProbe = probeChannel(imgEnv, 'image-model');
  assert.equal(imgProbe.isImageAPI, true);
  assert.equal(imgProbe.isModelScope, true);
  resetChannelConfigCache();
});

test('probeChannel 轻量探测，不消耗多 Key 轮询位', () => {
  resetChannelConfigCache();
  for (let i = 0; i < 5; i++) {
    const p = probeChannel(ENV_AI, 'mock-model');
    assert.equal(p.isImageAPI, false);
    assert.equal(p.apiUrl, ENV_AI.API_URL_1);
  }
  // 连续探测 5 次后，真实请求仍从第一把 Key 开始轮询（旧版 imageProbe 也传 advanceKey:false，行为一致）
  const cfg = buildAIRequest(ENV_AI, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(cfg.currentApiKey, 'k1', '探测不应消耗轮询位');
  const next = buildAIRequest(ENV_AI, 'mock-model', [{ role: 'user', content: 'hi' }], true);
  assert.equal(next.currentApiKey, 'k2', '真实请求应正常轮换');
  resetChannelConfigCache();
});

// ==================== 2) 首页 HTML 缓存与 ETag/304 ====================

test('renderIndexHtml 按模型串缓存整页字符串并产出稳定 ETag', () => {
  __resetIndexPageCache();
  const a1 = renderIndexHtml('<option value="m1">Mock</option>');
  const a2 = renderIndexHtml('<option value="m1">Mock</option>');
  assert.equal(a1, a2, '模型串不变时应复用同一份渲染缓存对象');
  assert.equal(a1.html, a2.html);
  assert.ok(a1.html.includes('<option value="m1">Mock</option>'));
  assert.ok(!a1.html.includes('{{MODEL_OPTIONS}}'));
  assert.ok(!a1.html.includes('{{APP_VERSION}}'));
  assert.match(a1.etag, /^"[^"]+"$/);

  const b = renderIndexHtml('<option value="m2">Other</option>');
  assert.notEqual(b.html, a1.html);
  assert.notEqual(b.etag, a1.etag, '模型变化后 ETag 必须变化');
  __resetIndexPageCache();
});

test('GET / 首次 200 带 ETag，带 If-None-Match 再请求返回 304', async () => {
  resetChannelConfigCache();
  __resetIndexPageCache();
  const env = { ...ENV_AI };
  const first = await worker.fetch(new Request('https://chat.test/'), env, {});
  assert.equal(first.status, 200);
  const etag = first.headers.get('ETag');
  assert.ok(etag, '首页响应必须带 ETag');
  assert.equal(first.headers.get('Cache-Control'), 'no-cache');
  const html = await first.text();
  assert.ok(html.includes('Mock'));

  const second = await worker.fetch(new Request('https://chat.test/', {
    headers: { 'If-None-Match': etag },
  }), env, {});
  assert.equal(second.status, 304, 'ETag 命中应返回 304');
  assert.equal(await second.text(), '', '304 不应带响应体');

  const weak = await worker.fetch(new Request('https://chat.test/', {
    headers: { 'If-None-Match': 'W/' + etag },
  }), env, {});
  assert.equal(weak.status, 304, '弱 ETag 形式同样命中');

  const other = await worker.fetch(new Request('https://chat.test/', {
    headers: { 'If-None-Match': '"stale"' },
  }), env, {});
  assert.equal(other.status, 200);
  __resetIndexPageCache();
  resetChannelConfigCache();
});

// ==================== 3) 流式 Markdown 增量切分 ====================

function extractStreamingCut() {
  const m = /\/\/ >>> streaming-markdown-cut[\s\S]*?function findStreamingMarkdownCut[\s\S]*?\n  \}\n/.exec(HTML_CONTENT);
  assert.ok(m, '页面里找不到 findStreamingMarkdownCut');
  return new Function(m[0] + '\nreturn findStreamingMarkdownCut;')();
}

test('findStreamingMarkdownCut：只在代码围栏之外的空行切分', () => {
  const cut = extractStreamingCut();
  assert.equal(cut('还没有空行的一段'), 0);
  assert.equal(cut('第一段\n\n第二段'), 5, '应在第一段后的空行之后切分');

  const withFence = '说明：\n\n```js\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾';
  const c = cut(withFence);
  assert.equal(withFence.slice(c), '结尾', '围栏内部空行不能切分，闭合围栏后的空行才是切分点');
  assert.ok(withFence.slice(0, c).endsWith('```\n\n'));

  // 未闭合的围栏（流式输出到一半）：内部空行同样不能切
  const openFence = '前言\n\n```python\ndef f():\n\n    return 1';
  assert.equal(openFence.slice(0, cut(openFence)), '前言\n\n');

  // 围栏闭合后恢复切分
  const closed = 'a\n\n```\ncode\n```\n\nb\n\nc';
  const cc = cut(closed);
  assert.ok(closed.slice(0, cc).endsWith('b\n\n'), '闭合围栏之后应能继续切分：' + JSON.stringify(closed.slice(0, cc)));
});

test('页面流式刷新走增量渲染，收尾仍用整段 safeHtml', () => {
  assert.ok(HTML_CONTENT.includes('renderStreamingMarkdown(aiContent)'), '流式刷新应调用增量渲染');
  assert.ok(HTML_CONTENT.includes('streamRender = { cut: 0, prefix: \'\', html: \'\' }'), '重置流时应清空增量缓存');
  // 收尾（非流式）必须是整段渲染，保证最终结果与静态渲染一致
  assert.ok(HTML_CONTENT.includes('tBox.innerHTML = safeHtml(aiContent);'), '收尾渲染必须仍是整段 safeHtml');
});

test('增量渲染把流式期间送入 Markdown 解析的字符量从 O(n²) 降到接近 O(n)', () => {
  const cutFn = extractStreamingCut();
  // 与页面 renderStreamingMarkdown 同一套缓存逻辑，用计数桩代替 marked + DOMPurify
  let parsedChars = 0;
  const fakeSafeHtml = (s) => { parsedChars += String(s || '').length; return s; };
  let state = { cut: 0, prefix: '', html: '' };
  const render = (md) => {
    const cut = cutFn(md);
    if (cut <= 0) return fakeSafeHtml(md);
    if (cut < state.cut || !md.startsWith(state.prefix)) state = { cut: 0, prefix: '', html: '' };
    if (cut > state.cut) {
      state.html += fakeSafeHtml(md.slice(state.cut, cut));
      state.cut = cut;
      state.prefix = md.slice(0, cut);
    }
    return state.html + fakeSafeHtml(md.slice(state.cut));
  };

  const paras = [];
  for (let i = 0; i < 50; i++) paras.push(`第 ${i} 段正文内容，包含 **加粗** 与 \`inline\` 文本，模拟模型流式输出。`.repeat(3));
  const full = paras.join('\n\n');
  let naiveChars = 0;
  for (let len = 100; len <= full.length; len += 100) {
    const md = full.slice(0, len);
    naiveChars += md.length;
    render(md);
  }
  assert.ok(full.length > 6000);
  assert.ok(parsedChars < naiveChars * 0.1,
    '增量渲染应只重解析尾部：实际 ' + parsedChars + ' / 朴素 ' + naiveChars);
});

// ==================== 4) 生图轮询早期快节奏 ====================

test('nextPollDelay：首个周期拆成四段快查，之后与旧版固定网格重合', () => {
  // 默认 8 秒周期 → 1.5 + 2.5 + 2 + 2 = 8 秒，四段之和恰好等于一个完整周期
  const early = [0, 1, 2, 3].map(i => nextPollDelay(i, 8000));
  assert.deepEqual(early, [1500, 2500, 2000, 2000]);
  assert.equal(early.reduce((a, b) => a + b, 0), 8000, '快查四段之和应等于一个完整周期');
  assert.equal(nextPollDelay(4, 8000), 8000, '之后回到配置间隔');
  // 配置了更小间隔时沿用配置值（不改变旧行为）
  assert.deepEqual([0, 1, 2].map(i => nextPollDelay(i, 500)), [500, 500, 500]);
  // 5 分钟窗口内总轮询次数仍在免费版 50 次子请求上限内
  let elapsed = 0;
  let polls = 0;
  while (elapsed < 300000) {
    elapsed += nextPollDelay(polls, 8000);
    polls += 1;
  }
  assert.ok(polls + 1 <= 50, '轮询次数 + 1 次提交不能超过免费版 50 次上限：' + (polls + 1));
  // 轮询点永远不会比旧版固定 8 秒网格更晚
  let tNew = 0;
  let i = 0;
  for (let k = 0; k < 8; k++) {
    const grid = k * 8000;
    while (tNew < grid && i < 100) { tNew += nextPollDelay(i, 8000); i += 1; }
    assert.ok(tNew <= grid, '第 ' + k + ' 个旧网格点前新方案应已轮询：' + tNew + ' > ' + grid);
  }
});

// ==================== 5) 搜索预读等待上限 ====================

const DDG_OK = '<div class="result"><a class="result__a" href="https://example.com/page">Page Title</a>'
  + '<a class="result__snippet">Snippet text</a></div>';

test('web_search 慢页面不拖住结果：预读等待有上限，后台继续预热缓存', async () => {
  const realFetch = globalThis.fetch;
  let releasePage;
  const pageGate = new Promise(r => { releasePage = r; });
  let pageFetched = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.indexOf('duckduckgo.com') !== -1) {
      return new Response(DDG_OK, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://example.com/page') {
      pageFetched = true;
      await pageGate;
      return new Response('<html><body><p>' + '正文内容'.repeat(60) + '</p></body></html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      });
    }
    return new Response('', { status: 404 });
  };
  try {
    const t0 = Date.now();
    const res = await toolWebSearch('preview wait cap query', 3, true, { SEARCH_PREVIEW_WAIT_MS: '200' });
    const elapsed = Date.now() - t0;
    assert.ok(res.indexOf('Page Title') !== -1, '搜索结果应正常返回：' + res.slice(0, 120));
    assert.ok(elapsed < 1500, '慢页面不应把搜索拖到 2.5 秒以上，实际 ' + elapsed + 'ms');
    assert.equal(pageFetched, true, '预读请求应已发出');
    assert.ok(res.indexOf('正文速览') === -1, '没赶上的预读不应阻塞结果');
    releasePage();
    // 让后台抓取完成并写入页面缓存
    await new Promise(r => setTimeout(r, 50));
  } finally {
    releasePage();
    globalThis.fetch = realFetch;
  }
});

// ==================== 6) rankArchive 小写缓存 ====================

test('rankArchive 重复调用结果一致，新内容仍可被检索', () => {
  const items = [
    { text: '关于 Kubernetes 部署与 Nginx 反向代理的讨论', ts: 10 },
    { text: '用户喜欢用 Python 写后端服务', ts: 20 },
    { text: '归档记录：Docker 容器与 TLS 证书配置', ts: 30 },
  ];
  const r1 = rankArchive(items, 'kubernetes nginx', 3).map(x => x.text);
  const r2 = rankArchive(items, 'kubernetes nginx', 3).map(x => x.text);
  assert.deepEqual(r2, r1);
  assert.equal(r1[0], items[0].text);
  const r3 = rankArchive([...items, { text: '新增归档：Redis 缓存淘汰策略', ts: 40 }], 'redis 缓存', 3).map(x => x.text);
  assert.equal(r3[0], '新增归档：Redis 缓存淘汰策略');
});

// ==================== 7) 通道路径源码断言 ====================

test('Telegram 占位消息删除不再阻塞回复发送', () => {
  const src = fs.readFileSync(new URL('../src/telegram/handler.js', import.meta.url), 'utf8');
  assert.ok(!/await tgApi\('deleteMessage', \{ chat_id: chatId, message_id: pendingMsgId \}\)/.test(src),
    '占位删除不应再被 await（每条回复少等一个网络往返）');
  assert.ok(/if \(pendingMsgId\) \{\s*tgApi\('deleteMessage'/.test(src));
});

test('微信与 Telegram 的状态类命令并行读取 R2', () => {
  const wx = fs.readFileSync(new URL('../src/wechat/handler.js', import.meta.url), 'utf8');
  assert.ok(/cmd\.cmd === '\/status'[\s\S]{0,400}Promise\.all\(\[/.test(wx), '微信 /status 未并行读取');
  assert.ok(/cmd\.cmd === '\/kb'[\s\S]{0,400}Promise\.all\(\[/.test(wx), '微信 /kb 未并行读取');
  const tg = fs.readFileSync(new URL('../src/telegram/handler.js', import.meta.url), 'utf8');
  assert.ok(/cmd\.cmd === '\/kb'[\s\S]{0,400}Promise\.all\(\[/.test(tg), 'Telegram /kb 未并行读取');
});

test('Web /api/chat 的 Agent 路径先轻量探测再分派，不重复构建整份 payload', () => {
  const src = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  const probeAt = src.indexOf('const probe = probeChannel(env, body.model)');
  const cfgAt = src.indexOf('const aiConfig = buildAIRequest(env, body.model, safeMessages');
  assert.ok(probeAt > 0 && cfgAt > 0);
  assert.ok(probeAt < cfgAt, 'probeChannel 必须先于 buildAIRequest 执行');
  assert.ok(/if \(!probe\.isImageAPI\) return await handleWebAgent/.test(src));
});
