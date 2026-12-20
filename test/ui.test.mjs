// 前端分片与演示页回归测试。
//
// 前端是「零构建」的：src/ui/*.js 每个文件导出一个模板字符串分片，index.js 按顺序拼成整页。
// 这个方案很轻，但有两个静默失效点，出错时不会报错、只会让页面白屏或行为跑偏：
//   1) 分片内的反斜杠会被模板字符串吃掉一层 —— 写一个 `\n` 就变成真换行，写 `\s` 就丢了；
//   2) 分片里的反引号会提前闭合模板字符串，整个模块直接语法错误。
// 所以这里把两条约束钉成断言：反斜杠必须成对出现、每个分片恰好两个反引号（定界符）。
//
// 另外两个断言针对本次修复的具体缺陷：
//   - tts-demo.html 必须与 src/ui/speech.js 的当前源码一致（否则演示页与线上行为分叉）；
//   - 组装后的页面必须真的含有 app-kb.js 需要的 DOM 节点（否则又是"孤儿文件"）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HTML_CONTENT } from '../src/ui/index.js';
import { cleanForSpeech, containsCJK } from '../src/ui/speech.js';
import { renderTtsDemo, TEMPLATE_PATH, OUTPUT_PATH } from '../scripts/build-tts-demo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'src', 'ui');
// 分片文件：index.js 是拼接器、speech.js 是普通模块，都不参与模板字符串约束
const FRAGMENTS = fs.readdirSync(UI_DIR)
  .filter(f => f.endsWith('.js') && f !== 'index.js' && f !== 'speech.js')
  .sort();

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

// ==================== 朗读文本清洗（行为契约） ====================

test('cleanForSpeech 摘掉标题 / 加粗 / 行内代码标记', () => {
  assert.equal(cleanForSpeech('## 标题'), '标题');
  assert.equal(cleanForSpeech('**粗** __粗2__ `code`'), '粗 粗2 code');
  assert.equal(cleanForSpeech('### 三级\n#### 四级'), '三级\n四级');
});

test('cleanForSpeech 代码块整段省略，图片只留提示，链接只念标题', () => {
  assert.equal(cleanForSpeech('```js\nconst a=1;\n```'), '（代码块已省略）');
  assert.equal(cleanForSpeech('![图](https://a/b.png)'), '（图片）');
  assert.equal(cleanForSpeech('[链接](https://a/b)'), '链接');
  // 代码块内的 ** 与 ` 不能被二次处理
  assert.equal(cleanForSpeech('```\n**not bold** `x`\n```'), '（代码块已省略）');
});

test('cleanForSpeech 去掉列表 / 引用 / 分隔线 / 表格符号', () => {
  assert.equal(cleanForSpeech('- 一\n- 二'), '一\n二');
  assert.equal(cleanForSpeech('1. 一\n2. 二'), '一\n二');
  assert.equal(cleanForSpeech('> 引用'), '引用');
  assert.equal(cleanForSpeech('---'), '');
  assert.equal(cleanForSpeech('a|b'), 'a b');
});

test('cleanForSpeech 压缩空行与首尾空白', () => {
  assert.equal(cleanForSpeech('段落一\n\n\n\n段落二'), '段落一\n\n段落二');
  assert.equal(cleanForSpeech('  前后空白  '), '前后空白');
  assert.equal(cleanForSpeech(''), '');
  assert.equal(cleanForSpeech(null), '');
  assert.equal(cleanForSpeech(undefined), '');
});

test('containsCJK 判定朗读语言', () => {
  assert.equal(containsCJK('中文'), true);
  assert.equal(containsCJK('中文 mixed English'), true);
  assert.equal(containsCJK('english only'), false);
  assert.equal(containsCJK(''), false);
  assert.equal(containsCJK(null), false);
});

// ==================== 演示页与单一来源 ====================

test('tts-demo.html 与 src/ui/speech.js 当前源码一致（防止两份实现分叉）', () => {
  const template = read(TEMPLATE_PATH);
  const expected = renderTtsDemo(template);
  const actual = read(OUTPUT_PATH);
  assert.equal(actual, expected,
    'tts-demo.html 已过期：执行 npm run build:tts-demo 重新生成');
});

test('tts-demo.html 只注入一份实现，且脚本可解析', () => {
  const html = read(OUTPUT_PATH);
  assert.equal((html.match(/function cleanForSpeech/g) || []).length, 1);
  assert.equal((html.match(/function containsCJK/g) || []).length, 1);
  assert.equal((html.match(/<script>/g) || []).length, 1);
  const inline = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(inline), '演示页脚本存在语法错误');
});

// ==================== 分片约束（模板字符串两层转义） ====================

test('每个 UI 分片恰好两个反引号（只作模板字符串定界符）', () => {
  for (const f of FRAGMENTS) {
    const src = read(path.join(UI_DIR, f));
    const ticks = (src.match(/`/g) || []).length;
    assert.equal(ticks, 2, f + ' 的反引号数量为 ' + ticks + '，会提前闭合模板字符串');
  }
});

test('每个 UI 分片里的反斜杠必须成对出现', () => {
  for (const f of FRAGMENTS) {
    const src = read(path.join(UI_DIR, f));
    const runs = src.match(/\\+/g) || [];
    const odd = runs.filter(r => r.length % 2 === 1);
    assert.equal(odd.length, 0,
      f + ' 存在奇数长度的反斜杠串（会被模板字符串吃掉一层）：' + odd.join(' '));
  }
});

// ==================== 组装产物 ====================

test('组装后的页面保留两个模板占位符', () => {
  assert.ok(HTML_CONTENT.includes('{{MODEL_OPTIONS}}'), '缺少模型下拉占位符');
  assert.ok(HTML_CONTENT.includes('{{APP_VERSION}}'), '缺少版本号占位符');
});

test('组装后的页面只有一个内联脚本块且可解析', () => {
  const inlineBlocks = HTML_CONTENT.match(/<script>/g) || [];
  assert.equal(inlineBlocks.length, 1);
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(inline), '页面内联脚本存在语法错误');
});

test('脚本里 getElementById 的每个 id 都能在 HTML 里找到', () => {
  // 这是「孤儿文件」类缺陷的通用拦截器：app-kb.js 曾经找 #kbModal/#kbListBox，
  // 而 body.js 里根本没有这些节点 —— 脚本不报错、功能静默失效，只有人工点开才会发现。
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  const ids = new Set();
  const re = /getElementById\(\s*'([^']+)'\s*\)/g;
  let m;
  while ((m = re.exec(inline)) !== null) ids.add(m[1]);
  assert.ok(ids.size > 10, '应当解析出多个 id，实际 ' + ids.size);

  const missing = [...ids].filter(id => !HTML_CONTENT.includes('id="' + id + '"'));
  assert.deepEqual(missing, [], '这些 id 在 HTML 里不存在：' + missing.join(', '));
});

test('Agent 专家徽标在样式、事件解析与历史重绘三处都已接线', () => {
  // 三处少任何一处，功能都会静默失效：没样式 → 裸文字挤在气泡里；
  // 没解析 → 服务端发了也不显示；没重绘 → 切会话回来徽标消失。
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(HTML_CONTENT.includes('.agent-persona {'), '缺少 .agent-persona 样式');
  assert.ok(inline.includes('agent_persona'), '未解析服务端下发的 agent_persona 事件');
  assert.ok(inline.includes('personaTrace'), '历史消息重绘未还原 personaTrace');
});

test('专家徽标可折叠详情在样式、构建、事件与持久化四处都已接线', () => {
  // 少任何一环都会「点得开但没内容」或「切会话回来点开是空的」：
  // 没样式 → 详情撑破气泡；没解析 detail → 只有一行摘要；没落库 → 重绘后明细丢失。
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(HTML_CONTENT.includes('.agent-persona-body'), '缺少详情面板样式');
  assert.ok(HTML_CONTENT.includes('.ap-rank-row'), '缺少打分行样式');
  assert.ok(inline.includes('function createPersonaCard'), '缺少统一的徽标构建函数');
  assert.ok(inline.includes('aria-expanded'), '折叠按钮缺少 aria-expanded');
  assert.ok(inline.includes('setAttribute(\'aria-expanded\''), '点击时应切换 aria-expanded');
  assert.ok(inline.includes('body.hidden'), '详情默认应收起');
  // 明细字段都要用到：结论、命中词、阶段、打分表、承接来源、固定提示
  for (const field of ['reasonText', 'matched', 'stages', 'ranked', 'continuedFrom', 'source === \'manual\'']) {
    assert.ok(inline.includes(field), '详情面板未消费字段：' + field);
  }
  // 流式路径与历史重绘必须共用同一构建函数，否则两处形态会分叉
  assert.ok(inline.includes('adata.agent_persona.trace, adata.agent_persona && adata.agent_persona.detail'),
    '流式接收未把 detail 传给徽标');
  assert.ok(inline.includes('msg.personaTrace, msg.personaDetail'), '历史重绘未传 personaDetail');
  // 明细要落库，否则切会话/刷新后胶囊还在、点开为空
  assert.ok(inline.includes('personaDetail: agentPersonaDetail'), '明细未写入消息对象');
  assert.ok(inline.includes('agentPersonaDetail = null'), '重置时未清理明细状态');
});

test('思考过程默认折叠、不与正文占位重复，且进度条贴在正文上方', () => {
  // 这张截图暴露的三个具体缺陷：
  //   1) 思维链被铺成 160px 常驻滚动框，思考长的模型会把正文挤到看不见；
  //   2) 正文区同时渲染一句「正在深度思考... ▍」，与思考框内容重复，且落在工具轨迹下方；
  //   3) 进度条 appendChild 到气泡末尾，实际位置在正文之后，像是答完了还在等。
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(HTML_CONTENT.includes('.reasoning {'), '缺少思考胶囊样式');
  assert.ok(HTML_CONTENT.includes('.reasoning-summary'), '缺少折叠摘要行样式');
  assert.ok(inline.includes('<details class="reasoning" hidden>'), '思考过程应是默认收起的 details');
  assert.ok(inline.includes('function updateReasoningHead'), '缺少「正在深度思考/深度思考 N 秒」状态机');
  assert.ok(inline.includes('noteReasoningStart'), '流式增量未驱动思考胶囊');
  assert.ok(inline.includes('finishReasoning'), '收尾未定格思考计时');
  assert.equal(inline.includes('正在深度思考... ▍'), false, '正文区不应再渲染重复的思考占位');
  assert.ok(inline.includes('bubble.insertBefore(agentProgressEl, tBox)'), '进度条应插在正文之前');
  assert.ok(inline.includes('if (!reasoningContent && rWrap'), '没思考时应整块移除胶囊');
});

test('app-kb.js 需要的 DOM 节点与接口都已接线', () => {
  // 这些节点曾经在 body.js 里全都不存在，导致 app-kb.js 变成死代码
  for (const id of ['kbListView', 'kbRefreshBtn', 'kbListBox', 'settingsPaneKb']) {
    assert.ok(HTML_CONTENT.includes('id="' + id + '"'), '缺少 DOM 节点 #' + id);
  }
  // 知识库已并入设置弹窗的「知识库」分类，不再保留独立弹窗与侧栏按钮
  assert.equal(HTML_CONTENT.includes('id="kbModal"'), false, '知识库不应再是独立弹窗');
  assert.equal(HTML_CONTENT.includes('id="kbModalToggle"'), false, '侧栏不应再保留独立知识库按钮');
  // 且面板脚本必须真的被拼进页面
  assert.ok(HTML_CONTENT.includes('/api/kb/list'), '知识库面板脚本未被拼入页面');
  assert.ok(HTML_CONTENT.includes('kbLoadList'), '知识库面板脚本未被拼入页面');
});

test('v7.48.0：会话搜索 / 重命名 / 导出 / 清空接线完整', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  for (const id of ['sessionSearch', 'sessionSearchClear', 'sessionEmpty', 'exportCurrentBtn', 'exportAllBtn', 'clearAllSessionsBtn', 'themeSetting', 'sendKeySetting']) {
    assert.ok(HTML_CONTENT.includes('id="' + id + '"'), '缺少 DOM 节点 #' + id);
  }
  assert.ok(inline.includes('function sessionMatchesQuery'), '缺少会话搜索过滤函数');
  assert.ok(inline.includes('function startRenameSession'), '缺少会话重命名逻辑');
  assert.ok(inline.includes('function buildSessionMarkdown'), '缺少 Markdown 导出构建');
  assert.ok(inline.includes('function downloadTextFile'), '缺少文件下载封装');
  assert.ok(inline.includes('cloudflare-chat-sessions-'), '缺少全部会话 JSON 导出');
  assert.ok(inline.includes('localStorage.removeItem(STORAGE_KEY)'), '清空本地对话未清理存储');
  assert.ok(HTML_CONTENT.includes('.session-search {'), '缺少会话搜索样式');
  assert.ok(HTML_CONTENT.includes('.session-rename-input'), '缺少重命名输入框样式');
});

test('v7.48.0：消息编辑重发、发送方式、主题三态与 Esc 中止已接线', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(inline.includes('function editUserMessage'), '缺少编辑并重发函数');
  assert.ok(inline.includes('bubble.__msgIndex'), '消息气泡未记录下标');
  assert.ok(inline.includes('userBubble.__msgIndex'), '新发送的用户消息未记录下标');
  assert.ok(inline.includes('edit-msg'), '缺少编辑按钮');
  assert.ok(inline.includes('EDIT_ICON'), '缺少编辑图标');
  assert.ok(inline.includes("sendKeyMode === 'ctrl'"), '缺少发送方式分支');
  assert.ok(inline.includes('THEME_ORDER'), '缺少主题三态循环');
  assert.ok(inline.includes('resolveThemeMode'), '缺少跟随系统解析');
  assert.ok(inline.includes("currentAbortController.abort()"), '缺少 Esc 中止生成');
  assert.ok(inline.includes("e.key === 'k' || e.key === 'K'"), '缺少 Ctrl/Cmd+K 搜索快捷键');
});

test('v7.48.0：知识库筛选与正文预览、Markdown 链接安全已接线', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  for (const id of ['kbSearchInput', 'kbListView', 'kbPreviewView', 'kbPreviewBack', 'kbPreviewMeta', 'kbPreviewBody']) {
    assert.ok(HTML_CONTENT.includes('id="' + id + '"'), '缺少 DOM 节点 #' + id);
  }
  assert.ok(inline.includes('/api/kb/doc?title='), '知识库预览未调用正文接口');
  assert.ok(inline.includes('function kbOpenPreview'), '缺少正文预览逻辑');
  assert.ok(inline.includes('safeHtml(data.content'), '预览正文未走 Markdown 安全渲染');
  assert.ok(inline.includes('data.truncated'), '未处理长文档截断提示');
  assert.ok(inline.includes('afterSanitizeAttributes'), '缺少 DOMPurify 链接安全钩子');
  assert.ok(inline.includes("node.setAttribute('target', '_blank')"), '外部链接未新标签打开');
  assert.ok(inline.includes('noopener noreferrer'), '外部链接缺少 rel 保护');
  assert.ok(inline.includes("rawLang.replace("), '代码块语言名未做安全过滤');
  assert.ok(HTML_CONTENT.includes('.kb-preview-body'), '缺少正文预览样式');
  assert.ok(HTML_CONTENT.includes('.kb-preview-truncated'), '缺少截断提示样式');
});

test('v7.50.0：设置弹窗改为左侧分类导航，微信 ClawBot 与知识库并入设置', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  // 左侧分类导航与六个分类面板一一对应
  for (const tab of ['general', 'appearance', 'data', 'kb', 'access', 'wechat']) {
    assert.ok(HTML_CONTENT.includes('data-settings-tab="' + tab + '"'), '缺少设置分类导航项：' + tab);
    assert.ok(HTML_CONTENT.includes('data-settings-pane="' + tab + '"'), '缺少设置分类面板：' + tab);
  }
  assert.ok(HTML_CONTENT.includes('role="tablist"'), '左侧分类导航缺少 tablist 语义');
  assert.ok(HTML_CONTENT.includes('role="tabpanel"'), '设置面板缺少 tabpanel 语义');
  assert.ok(inline.includes('function switchSettingsTab'), '缺少设置分类切换逻辑');
  assert.ok(inline.includes('function openWxTab'), '缺少切到微信分类时的门禁逻辑');
  assert.ok(inline.includes("tab === 'wechat'"), '切换分类时未联动微信通道');
  assert.ok(inline.includes("tab === 'kb'"), '切换分类时未联动知识库面板');
  assert.ok(inline.includes('function kbOnTabOpen'), '缺少知识库分类打开逻辑');
  assert.ok(HTML_CONTENT.includes('id="settingsTabKb"'), '缺少知识库分类导航项');
  assert.ok(inline.includes("openSettings('general')"), '设置入口未默认打开通用分类');
  // 微信通道不再是独立弹窗或侧栏按钮，而是设置弹窗内的一个面板
  assert.equal(HTML_CONTENT.includes('id="wxModal"'), false, '微信通道不应再是独立弹窗');
  assert.equal(HTML_CONTENT.includes('id="wxModalToggle"'), false, '侧栏不应再保留独立微信弹窗按钮');
  assert.ok(HTML_CONTENT.includes('id="settingsPaneWechat"'), '缺少微信通道设置面板');
  const paneStart = HTML_CONTENT.indexOf('id="settingsPaneWechat"');
  const paneEnd = HTML_CONTENT.indexOf('id="closeSettingsBtn"');
  const pane = HTML_CONTENT.slice(paneStart, paneEnd);
  for (const id of ['wxAuthStep', 'wxMainStep', 'wxAdminTokenInput', 'wxStatusBox', 'wxGetQrBtn', 'wxLivePollToggle', 'wxDiagBox']) {
    assert.ok(pane.includes('id="' + id + '"'), '微信通道面板内缺少 #' + id);
  }
  // 在线角标保留在分类导航项与侧栏设置按钮上
  assert.ok(HTML_CONTENT.includes('id="wxOnlineBadge"'), '缺少微信在线角标');
  assert.ok(HTML_CONTENT.includes('id="settingsOnlineBadge"'), '缺少侧栏设置按钮在线角标');
  assert.ok(inline.includes('function setWxOnlineIndicator'), '缺少在线角标同步函数');
  // 样式接线
  assert.ok(HTML_CONTENT.includes('.settings-nav {'), '缺少左侧分类导航样式');
  assert.ok(HTML_CONTENT.includes('.settings-pane.active'), '缺少设置面板切换样式');
});

test('移动端回复完成后自动收起软键盘，桌面端保持聚焦输入框', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  // 判定与收起函数已定义，且触屏设备（横屏平板等窄屏之外的情形）也被覆盖
  assert.ok(inline.includes('function isMobileViewport'), '缺少移动端判定函数');
  assert.ok(inline.includes('function collapseMobileKeyboard'), '缺少收起软键盘函数');
  assert.ok(inline.includes("matchMedia('(pointer: coarse)')"), '移动端判定未覆盖触屏设备');
  assert.ok(inline.includes('window.innerWidth <= 768'), '移动端判定缺少窄屏兜底');
  // 只在输入框自身仍持有焦点时 blur，避免抢走设置弹窗等其它输入控件的焦点
  assert.ok(inline.includes('document.activeElement === userInput'), '收起键盘前未判断焦点归属');
  // 收尾逻辑必须落在发送流程的 finally 中：正常完成 / 手动中止 / 出错三条路径都要收起键盘
  const finallyIdx = inline.indexOf('} finally {\n      isCurrentlyStreaming = false;');
  assert.ok(finallyIdx > 0, '未找到发送流程的 finally 收尾块');
  const tail = inline.slice(finallyIdx, finallyIdx + 2500);
  assert.ok(tail.includes('isMobileViewport()'), 'finally 收尾未区分移动端');
  assert.ok(tail.includes('collapseMobileKeyboard()'), 'finally 收尾未在移动端收起键盘');
  assert.ok(tail.includes('userInput.focus();'), '桌面端收尾应保留聚焦输入框');
  // 旧版无条件聚焦会让手机端刚看完回复又弹出键盘，这里钉死不再回退
  assert.equal(inline.includes('if (isCurrentActiveSession()) userInput.focus();'), false,
    '回复收尾不应无条件聚焦输入框（移动端会顶起软键盘）');
});

test('对话导入与轻量 Toast 通知已接线，前端不再调用原生 alert', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  // 导入入口：按钮 + 隐藏文件选择器 + 事件接线
  assert.ok(HTML_CONTENT.includes('id="importSessionsBtn"'), '缺少导入对话按钮');
  assert.ok(HTML_CONTENT.includes('id="importSessionsInput"'), '缺少导入文件选择器');
  assert.ok(HTML_CONTENT.includes('accept=".json,application/json"'), '文件选择器未限制 JSON');
  assert.ok(inline.includes('function importSessionsFromFile'), '缺少导入解析逻辑');
  assert.ok(inline.includes('function normalizeImportedSession'), '缺少导入会话字段校验');
  assert.ok(inline.includes('Array.isArray(parsed.sessions)'), '未兼容导出格式 { sessions: [...] }');
  assert.ok(inline.includes('IMPORT_MAX_BYTES'), '缺少导入文件大小上限');
  assert.ok(inline.includes('imported.concat(sessions).slice(0, MAX_SESSIONS)'), '导入未合并进现有会话或未受上限约束');
  // 轻量 Toast：导出 / 导入 / 清空 / 重命名等成功反馈
  assert.ok(inline.includes('function showToast'), '缺少 Toast 通知函数');
  assert.ok(HTML_CONTENT.includes('.toast-stack'), '缺少 Toast 容器样式');
  assert.ok(HTML_CONTENT.includes('.toast.show'), '缺少 Toast 显示态样式');
  assert.ok(inline.includes("showToast('已导出全部对话 (.json)')"), '导出成功缺少反馈');
  assert.ok(inline.includes("showToast('已重命名对话')"), '重命名成功缺少反馈');
  // 原生 alert 已全部替换为应用内弹窗（注释里的「alert()」说明不算调用）
  assert.equal(/(^|[^A-Za-z_])alert\(['"(]/.test(inline), false, '前端仍存在原生 alert() 调用');
});

test('失败消息提供内联重试按钮（Agent 报错 / 断线 / 部分内容三条路径）', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(inline.includes('function offerRetry'), '缺少失败重试逻辑');
  assert.ok(HTML_CONTENT.includes('.retry-inline {'), '缺少内联重试按钮样式');
  assert.ok(inline.includes("btn.innerHTML = REGEN_ICON + '<span>重试</span>'"), '重试按钮未复用重新生成图标');
  // 三条失败路径都要挂重试：有未消费提问走 regenerate，提问已回滚则用原文重发
  assert.ok(inline.includes('offerRetry(bubble, { regen: true })'), 'Agent 报错 / 部分内容中断未提供重试');
  assert.ok(inline.includes('offerRetry(bubble, { text: text })'), '连接中断且无内容时未提供重试');
  assert.ok(inline.includes('regenerate()'), '重试未复用重新生成流程');
  assert.ok(inline.includes('userInput.dispatchEvent(new Event(\'input\'));'), '重试未把原文填回输入框');
});

test('移动端视口适配、头部新对话按钮与「/」聚焦快捷键已接线', () => {
  const inline = HTML_CONTENT.match(/<script>([\s\S]*)<\/script>/)[1];
  // visualViewport 同步真实可视高度，修复 iOS 键盘弹出遮挡输入框
  assert.ok(inline.includes('function syncAppHeight'), '缺少可视高度同步函数');
  assert.ok(inline.includes('window.visualViewport'), '未监听 visualViewport');
  assert.ok(inline.includes('--app-height'), '未写入 --app-height 变量');
  assert.ok(HTML_CONTENT.includes('height: var(--app-height, 100dvh)'), '布局未使用 --app-height');
  // 移动端头部快捷新对话
  assert.ok(HTML_CONTENT.includes('id="headerNewChatBtn"'), '缺少头部新对话按钮');
  assert.ok(HTML_CONTENT.includes('.header-new-chat'), '缺少头部新对话按钮样式');
  assert.ok(inline.includes("headerNewChatBtn.addEventListener('click', () => createNewSession())"), '头部新对话按钮未接线');
  // 「/」聚焦输入框（非输入态时生效）
  assert.ok(inline.includes("e.key === '/'"), '缺少「/」聚焦输入框快捷键');
  assert.ok(inline.includes("tag !== 'textarea'"), '快捷键未排除输入控件');
});
