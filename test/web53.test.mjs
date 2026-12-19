// v7.53.0 Web 端完善回归测试：
//   1) 网页端断点续做：resume:true / 手动「继续」从 R2 存档续跑，结束后清理断点；
//   2) 暂停事件 agent_paused 与前端「继续执行」按钮接线；
//   3) 多模态输入（图片 / 文本文件附件）：DOM、粘贴 / 拖拽、API 消息转换、导入导出、存储降级；
//   4) 语音输入按钮接线；
//   5) 会话列表消息数/时间、多标签页同步、知识库预览复制正文。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { handleWebAgent } from '../src/web-agent.js';
import { resetChannelConfigCache } from '../src/channel.js';
import { sanitizeHistory } from '../src/agent/history.js';
import { HTML_CONTENT } from '../src/ui/index.js';

const ENV_AI = {
  API_URL_1: 'https://mock.local/v1/chat/completions',
  API_KEY_1: 'k1',
  MODEL_1: 'mock-model:Mock',
  AGENT_MAX_STEPS: '3',
  AGENT_TIMEOUT_MS: '30000',
};

function makeR2(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    async get(key) {
      if (!data.has(key)) return null;
      const text = String(data.get(key));
      return { key, size: text.length, etag: 'e1', text: async () => text };
    },
    async put(key, value) {
      data.set(key, String(value));
      return { key, etag: 'e' + (data.size + 1) };
    },
    async delete(key) {
      if (Array.isArray(key)) key.forEach(k => data.delete(k));
      else data.delete(key);
    },
    async list() { return { objects: [], truncated: false }; },
  };
}

function sseResp(text) {
  const body = 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\ndata: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('网页端断点续做：resume:true 从存档继续，完成后清理断点', async () => {
  resetChannelConfigCache();
  const chatId = 'web_resume1';
  const savedState = {
    v: 2, savedAt: Date.now(), chatId, targetModelId: 'mock-model',
    allowTools: true, kbReadOnly: true, hasKbDocs: false,
    personaId: 'general', chainIds: null,
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '原问题：查一下资料' },
      { role: 'assistant', content: '已查到的部分' },
      { role: 'user', content: '继续' },
    ],
    loopStartIdx: 2,
    origUserText: '原问题：查一下资料',
  };
  const R2 = makeR2({ ['tg_agent_' + chatId]: JSON.stringify(savedState) });
  const env = { ...ENV_AI, R2 };
  const captured = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    captured.push(JSON.parse(String(init.body)));
    return sseResp('续做完成的结果。');
  };
  try {
    const res = await handleWebAgent(env, {
      session_id: 'resume1',
      messages: [{ role: 'user', content: '继续' }],
      resume: true,
    });
    const sse = await res.text();
    assert.ok(sse.includes('续做完成的结果'), '续做结果应通过 SSE 返回：' + sse.slice(0, 200));
    assert.equal(sse.split('续做完成的结果').length - 1, 1, '流式已下发的内容不应在收尾时重复发送');
    assert.equal(captured.length, 1);
    const sentMsgs = captured[0].messages;
    assert.ok(sentMsgs.some(m => typeof m.content === 'string' && m.content.includes('原问题：查一下资料')),
      '续做请求应带上断点存档里的上下文');
    assert.equal(R2.data.has('tg_agent_' + chatId), false, '完成后应清理断点存档');
  } finally {
    globalThis.fetch = originalFetch;
    resetChannelConfigCache();
  }
});

test('网页端 resume:true 但断点不存在时给出明确提示', async () => {
  resetChannelConfigCache();
  const env = { ...ENV_AI, R2: makeR2() };
  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = async () => { fetched = true; return sseResp('不应走到上游'); };
  try {
    const res = await handleWebAgent(env, {
      session_id: 'resume_missing',
      messages: [{ role: 'user', content: '继续' }],
      resume: true,
    });
    const sse = await res.text();
    assert.ok(sse.includes('没有可继续的任务'), '缺少断点应返回可读错误：' + sse.slice(0, 200));
    assert.equal(fetched, false, '没有断点时不应请求上游');
  } finally {
    globalThis.fetch = originalFetch;
    resetChannelConfigCache();
  }
});

test('服务端历史清洗接受 Web 多模态消息（文本 + image_url）', () => {
  const history = [
    { role: 'user', content: [{ type: 'text', text: '这张图里是什么？' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] },
    { role: 'assistant', content: '是一只猫。' },
  ];
  const out = sanitizeHistory(history);
  assert.equal(out.length, 2);
  assert.ok(Array.isArray(out[0].content));
  assert.equal(out[0].content[0].text, '这张图里是什么？');
  assert.equal(out[0].content[1].type, 'image_url');
});

test('网页端手动输入「继续」同样按断点续做处理', async () => {
  resetChannelConfigCache();
  const chatId = 'web_resume2';
  const savedState = {
    v: 2, savedAt: Date.now(), chatId, targetModelId: 'mock-model',
    allowTools: true, kbReadOnly: true, hasKbDocs: false,
    personaId: 'general', chainIds: null,
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '手动继续的任务' },
      { role: 'assistant', content: '中间结果' },
      { role: 'user', content: '继续' },
    ],
    loopStartIdx: 2,
    origUserText: '手动继续的任务',
  };
  const R2 = makeR2({ ['tg_agent_' + chatId]: JSON.stringify(savedState) });
  const env = { ...ENV_AI, R2 };
  const originalFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(String(init.body));
    return sseResp('手动继续完成。');
  };
  try {
    const res = await handleWebAgent(env, {
      session_id: 'resume2',
      messages: [{ role: 'user', content: '继续' }],
    });
    const sse = await res.text();
    assert.ok(sse.includes('手动继续完成'), sse.slice(0, 200));
    assert.ok(capturedBody && capturedBody.messages.some(m => String(m.content).includes('手动继续的任务')));
  } finally {
    globalThis.fetch = originalFetch;
    resetChannelConfigCache();
  }
});

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '页面里找不到函数 ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('函数未闭合：' + name);
}

test('前端多模态工具函数：文本/图片提取与 API 消息转换', () => {
  const src = ['messageTextOf', 'messageImagesOf', 'toApiMessage']
    .map(name => extractFn(HTML_CONTENT, name)).join('\n');
  const api = new Function(src + '\nreturn { messageTextOf, messageImagesOf, toApiMessage };')();
  const { messageTextOf, messageImagesOf, toApiMessage } = api;

  assert.equal(messageTextOf('纯文本'), '纯文本');
  assert.equal(messageTextOf([{ type: 'text', text: '第一段' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }, { type: 'text', text: '第二段' }]), '第一段\n第二段');
  assert.deepEqual(messageImagesOf([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }, { type: 'text', text: 'x' }]), ['data:image/png;base64,AAA']);

  // 纯文本用户消息保持字符串 content
  assert.deepEqual(toApiMessage({ role: 'user', content: '你好' }), { role: 'user', content: '你好' });
  // 助手消息只保留 role/content（不把 t / personaTrace 等本地字段发给服务端）
  assert.deepEqual(toApiMessage({ role: 'assistant', content: '回复', t: 123, personaTrace: 'x' }), { role: 'assistant', content: '回复' });

  // 图片 + 文本文件 → 多模态 content 数组，文件内容并入文本部分
  const msg = toApiMessage({
    role: 'user', content: '看看这个',
    images: ['data:image/jpeg;base64,AAAA'],
    files: [{ name: 'note.txt', text: '文件内容' }],
  });
  assert.ok(Array.isArray(msg.content));
  assert.equal(msg.content[0].type, 'text');
  assert.ok(msg.content[0].text.includes('看看这个'));
  assert.ok(msg.content[0].text.includes('【附件：note.txt】'));
  assert.ok(msg.content[0].text.includes('文件内容'));
  assert.equal(msg.content[1].type, 'image_url');
  assert.equal(msg.content[1].image_url.url, 'data:image/jpeg;base64,AAAA');

  // 只有文件附件（无图片）→ 字符串 content，不触发多模态
  const fileOnly = toApiMessage({ role: 'user', content: '总结附件', files: [{ name: 'a.md', text: '# 标题' }] });
  assert.equal(typeof fileOnly.content, 'string');
  assert.ok(fileOnly.content.includes('# 标题'));

  // 空文字 + 图片 → 默认提示语，避免发送空文本
  const imgOnly = toApiMessage({ role: 'user', content: '', images: ['data:image/png;base64,BBBB'] });
  assert.ok(Array.isArray(imgOnly.content));
  assert.equal(imgOnly.content[0].text, '请查看图片');
});

test('Web 页面包含附件 / 语音 / 灯箱 / 继续执行 / 会话元信息 / 知识库复制等新元素', () => {
  for (const id of ['attachBtn', 'attachInput', 'attachBar', 'voiceBtn', 'imageLightbox', 'imageLightboxImg', 'kbCopyBtn']) {
    assert.ok(HTML_CONTENT.includes('id="' + id + '"'), '缺少 DOM 元素 #' + id);
  }
  assert.ok(HTML_CONTENT.includes('class="input-left-tools"'), '缺少输入区工具组');
  assert.ok(HTML_CONTENT.includes('accept="image/png,image/jpeg'), '文件选择器应接受图片');
});

test('前端接线：多模态消息转换、附件粘贴/拖拽、语音、续做、多标签页同步', () => {
  const send = fs.readFileSync(new URL('../src/ui/app-send.js', import.meta.url), 'utf8');
  assert.ok(send.includes('function toApiMessage'), '缺少 toApiMessage');
  assert.ok(send.includes("type: 'image_url'"), '未把图片转成多模态 content');
  assert.ok(send.includes("addEventListener('paste'"), '缺少粘贴图片处理');
  assert.ok(send.includes("addEventListener('drop'"), '缺少拖拽文件处理');
  assert.ok(send.includes('compressImageFile'), '缺少图片压缩');
  assert.ok(send.includes('SpeechRecognition') && send.includes('startVoiceInput'), '缺少语音输入');
  assert.ok(send.includes('resume: true'), '续做请求未携带 resume 标记');
  assert.ok(send.includes('"agent_paused"'), '未解析服务端 agent_paused 事件');
  assert.ok(send.includes('attachContinueButton') && send.includes('continuePausedTask'), '缺少继续执行按钮逻辑');

  const state = fs.readFileSync(new URL('../src/ui/app-state.js', import.meta.url), 'utf8');
  assert.ok(state.includes("addEventListener('storage'"), '缺少多标签页同步');
  assert.ok(state.includes('stripImagesForStorage'), '缺少 localStorage 图片配额降级');
  assert.ok(state.includes('messageTextOf'), '会话搜索/导出未适配多模态内容');

  const render = fs.readFileSync(new URL('../src/ui/app-render.js', import.meta.url), 'utf8');
  assert.ok(render.includes('user-images') && render.includes('user-files'), '用户气泡未渲染图片/文件');
  assert.ok(render.includes('session-meta'), '会话列表缺少消息数/时间');
  assert.ok(render.includes('openImageLightbox'), '回复图片未接入灯箱');

  const settings = fs.readFileSync(new URL('../src/ui/app-settings.js', import.meta.url), 'utf8');
  assert.ok(settings.includes('messageTextOf(m.content)'), '导出未适配多模态消息');
  assert.ok(settings.includes('item.images = imgs'), '导入未保留图片');
  assert.ok(settings.includes('item.files = files'), '导入未保留附件');

  const webAgent = fs.readFileSync(new URL('../src/web-agent.js', import.meta.url), 'utf8');
  assert.ok(webAgent.includes('tgAgentResume'), 'web-agent 未接入续做');
  assert.ok(webAgent.includes('agent_paused'), 'web-agent 未下发暂停事件');
  assert.ok(webAgent.includes('resumeKey:'), 'web-agent 未开启断点存档');
});
