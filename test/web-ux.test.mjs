// v7.53.0 Web 端完善回归测试：
//   1) 本地会话数据归一化（坏数据不白屏、去重 id、上限约束）；
//   2) 失败路径：HTTP 错误分类、用户消息回滚同步移除 DOM、不再残留重复气泡；
//   3) 流式竞态：切换会话中止旧流后，旧流不重置新会话的发送状态；
//   4) 本地存储配额兜底与多标签页同步；
//   5) 知识库预览「在对话中提问」与请求竞态保护；
//   6) 设置中心「自我进化」只读面板与默认模型即时保存；
//   7) 输入法组字 Enter 保护。

import test from 'node:test';
import assert from 'node:assert/strict';

import { HTML_CONTENT } from '../src/ui/index.js';

function inlineScript() {
  return HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
}

function extractNormalize() {
  const m = /\/\/ >>> session-normalize[\s\S]*?\/\/ <<< session-normalize/.exec(HTML_CONTENT);
  assert.ok(m, '页面里找不到 normalizeSessionList 标记');
  return new Function(m[0] + '\nreturn normalizeSessionList;')();
}

test('normalizeSessionList：坏数据不崩溃，字段与上限归一化', () => {
  const normalize = extractNormalize();
  assert.deepEqual(normalize(null), []);
  assert.deepEqual(normalize('oops'), []);

  const raw = [
    null,
    'bad',
    { id: 's1', title: '  标题  ', messages: [
      { role: 'user', content: '你好', t: 100 },
      { role: 'assistant', content: '回复', personaTrace: '🧭 研究', personaDetail: { reason: 'x' } },
      { role: 'system', content: '忽略' },
      { role: 'user', content: '' },
      { role: 'assistant', content: 123 },
      null,
    ], model: 'm1' },
    { id: 's1', title: '', messages: [{ role: 'user', content: '重复 id' }] },
    { id: 's3', title: '无消息字段' },
  ];
  const out = normalize(raw);
  assert.equal(out.length, 3, '非法条目应被丢弃，重复 id 应换新');
  assert.equal(out[0].title, '标题');
  assert.equal(out[0].model, 'm1');
  assert.equal(out[0].messages.length, 2);
  assert.equal(out[0].messages[0].t, 100);
  assert.equal(out[0].messages[1].personaTrace, '🧭 研究');
  assert.deepEqual(out[0].messages[1].personaDetail, { reason: 'x' });
  assert.notEqual(out[1].id, 's1', '重复 id 应重新生成');
  assert.equal(out[1].title, '新对话');
  assert.deepEqual(out[2].messages, [], '缺少 messages 时补空数组');

  // 会话数与单会话消息数上限
  const many = [];
  for (let i = 0; i < 60; i++) many.push({ id: 'id' + i, title: 't' + i, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(normalize(many).length, 50, '会话数应封顶 50');
  const longMsgs = [];
  for (let i = 0; i < 260; i++) longMsgs.push({ role: 'user', content: 'm' + i });
  assert.equal(normalize([{ id: 'x', messages: longMsgs }])[0].messages.length, 200, '单会话消息应封顶 200');
});

test('失败路径：用户消息回滚同步移除 DOM 气泡，HTTP 错误保留提问可重试', () => {
  const inline = inlineScript();
  assert.ok(inline.includes('function rollbackUserTurn'), '缺少用户提问回滚函数');
  assert.ok(inline.includes('userTurnRolledBack'), '回滚应幂等，避免重复移除');
  assert.ok(inline.includes('removeChild(userBubble.parentElement)'), '回滚时应移除用户消息的 DOM 行');
  assert.equal((inline.match(/reqSession\.messages\.pop\(\)/g) || []).length, 1,
    '只应在 rollbackUserTurn 内统一 pop 并同步清理 DOM');
  // 回滚后的三条使用路径：AuthError / 无内容断线 / finally 兜底
  assert.ok((inline.match(/rollbackUserTurn\(\);/g) || []).length >= 3, '回滚函数应在三条失败路径都被调用');

  // HTTP 错误单独分类：429 给友好前缀，不再显示成「通信断开」
  assert.ok(inline.includes("httpErr.name = 'HttpError'"), 'HTTP 错误应单独分类');
  assert.ok(inline.includes("error.name === 'HttpError'"), 'catch 应处理 HttpError');
  assert.ok(inline.includes("error.status === 429"), '429 应有专门文案');
  assert.ok(inline.includes('请求过于频繁'), '缺少限流友好提示');
  // HTTP 错误保留用户提问（用 regen 重试），仅网络无内容错误用 text 重发
  const httpIdx = inline.indexOf("error.name === 'HttpError'");
  const abortIdx = inline.indexOf("error.name === 'AbortError'", httpIdx);
  const httpBranch = inline.slice(httpIdx, abortIdx);
  assert.ok(httpBranch.includes('offerRetry(bubble, { regen: true })'), 'HTTP 错误应保留提问并走重新生成');
  assert.equal(httpBranch.includes('rollbackUserTurn'), false, 'HTTP 错误不应回滚用户提问');
});

test('流式竞态：切换会话后旧流不重置新会话的发送状态', () => {
  const inline = inlineScript();
  // 中止旧流时立即释放流式标志，新会话可以马上发送
  const abortFn = inline.slice(inline.indexOf('function abortActiveStream'), inline.indexOf('function abortActiveStream') + 500);
  assert.ok(abortFn.includes('isCurrentlyStreaming = false;'), '中止旧流时应立即释放流式标志');
  // catch 与 finally 各自用 controller 比对识别过期旧流
  assert.ok((inline.match(/const isCurrentStream = currentAbortController === localAbortController;/g) || []).length >= 2,
    'catch 与 finally 都应按当前 controller 判断是否当前流');
  assert.ok(inline.includes('if (isCurrentStream) isCurrentlyStreaming = false;'), '过期旧流不应清掉新流的流式标志');
  assert.ok(inline.includes('if (isCurrentStream) {\n        if (currentAbortController === localAbortController)'), '过期旧流不应重置发送按钮/状态点');
  // 防重入：流式期间误触发发送直接忽略
  assert.ok(inline.includes('if (isCurrentlyStreaming) return;\n    const text = userInput.value.trim();'), '发送入口应防重入');
});

test('本地存储：配额兜底裁剪 + 多标签页同步', () => {
  const inline = inlineScript();
  assert.ok(inline.includes('function saveSessions()'), '缺少会话保存函数');
  assert.ok(inline.includes('本地存储空间不足'), '保存失败时应提示用户');
  assert.ok(inline.includes('sessions.splice(dropIdx, 1)'), '配额不足时应丢弃最旧会话重试');
  assert.ok(inline.includes('sessions[0].messages.slice(-20)'), '仅剩一个会话时应裁剪最早消息重试');
  assert.ok(inline.includes("window.addEventListener('storage'"), '缺少跨标签页同步');
  assert.ok(inline.includes('ev.key !== STORAGE_KEY'), '同步只应响应会话存储键');
  assert.ok(inline.includes('normalizeSessionList(JSON.parse(raw))'), '加载会话时应走归一化');
});

test('知识库预览：在对话中提问 + 快速切换文档不串内容', () => {
  assert.ok(HTML_CONTENT.includes('id="kbAskBtn"'), '缺少预览页「在对话中提问」按钮');
  const inline = inlineScript();
  assert.ok(inline.includes('kbPreviewSeq'), '缺少预览请求序号');
  assert.ok(inline.includes('seq !== kbPreviewSeq'), '旧请求返回时应丢弃');
  assert.ok(inline.includes("请读取知识库文档《' + title + '》"), '提问文案未填入输入框');
  assert.ok(inline.includes("showToast('已填入提问，可直接发送或修改')"), '缺少填入反馈');
});

test('设置中心：自我进化只读面板接线，默认模型即时保存', () => {
  for (const id of ['settingsTabEvolve', 'settingsPaneEvolve', 'evolveStatusBox', 'evolveRefreshBtn']) {
    assert.ok(HTML_CONTENT.includes('id="' + id + '"'), '缺少 DOM 节点 #' + id);
  }
  assert.ok(HTML_CONTENT.includes('data-settings-tab="evolve"'), '缺少设置分类导航项 evolve');
  assert.ok(HTML_CONTENT.includes('data-settings-pane="evolve"'), '缺少设置分类面板 evolve');
  assert.ok(HTML_CONTENT.includes('.evolve-status-box'), '缺少自我进化状态样式');
  const inline = inlineScript();
  assert.ok(inline.includes('function loadEvolveStatus'), '缺少状态加载函数');
  assert.ok(inline.includes("fetch('/api/evolve/status'"), '未调用只读状态接口');
  assert.ok(inline.includes('evolveStatusBox.textContent'), '状态应使用 textContent 纯文本渲染');
  assert.ok(inline.includes("if (tab === 'evolve') loadEvolveStatus()"), '切换到进化分类时应加载状态');
  assert.ok(inline.includes("defaultModelSetting.addEventListener('change'"), '默认模型设置应即时保存');
  assert.ok(inline.includes("localStorage.setItem('default_model', defaultModelSetting.value)"), '默认模型未写入本地存储');
});

test('输入法组字 Enter 不误发送，图标按钮补齐无障碍标签', () => {
  const inline = inlineScript();
  assert.ok(inline.includes('e.isComposing || e.keyCode === 229'), '缺少 IME 组字保护');
  for (const id of ['kbModalToggle', 'ttsToggle', 'installBtn']) {
    const tag = HTML_CONTENT.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
    assert.ok(tag && tag[0].includes('aria-label='), '#' + id + ' 缺少 aria-label');
  }
});
