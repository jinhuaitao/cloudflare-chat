// UI 代码：页面内容按段落拆分在 src/ui/ 下，这里按原始顺序拼回同一个字符串
// 彻底清除了前端代码中所有可能被转义破坏的反引号，确保100%部署通过

import HEAD_HTML from './head.js';
import STYLES_HTML from './styles.js';
import BODY_HTML from './body.js';
import APP_CORE_HTML from './app-core.js';
import APP_TTS_HTML from './app-tts.js';
import APP_MESSAGE_ACTIONS_HTML from './app-message-actions.js';
import APP_STATE_HTML from './app-state.js';
import APP_DIALOGS_HTML from './app-dialogs.js';
import APP_RENDER_HTML from './app-render.js';
import APP_SEND_HTML from './app-send.js';
import APP_SETTINGS_HTML from './app-settings.js';
import APP_KB_HTML from './app-kb.js';
import APP_PWA_HTML from './app-pwa.js';
import { APP_VERSION } from '../constants.js';

export const HTML_CONTENT =
  HEAD_HTML
  + STYLES_HTML
  + BODY_HTML
  + APP_CORE_HTML
  + APP_TTS_HTML
  + APP_MESSAGE_ACTIONS_HTML
  + APP_STATE_HTML
  + APP_DIALOGS_HTML
  + APP_RENDER_HTML
  + APP_SEND_HTML
  + APP_SETTINGS_HTML
  + APP_KB_HTML
  + APP_PWA_HTML;

// v7.52.0：首页 HTML 渲染缓存 + ETag。
// 旧版每次 GET / 都对 19 万字符的整页模板做两次 replaceAll，且响应不带 ETag/Cache-Control，
// 浏览器每次打开页面都要重新下载整页。现在：
//   1) 模型下拉串（optionsHtml）没变时直接复用上次拼好的整页字符串（0 次 19 万字符拷贝）；
//   2) 同时算出一个基于整页内容的 ETag，路由层据此返回 304（重复访问只回几百字节头）；
//   3) Cache-Control: no-cache 让浏览器每次校验但可复用缓存，模型/版本一变 ETag 立刻变化。
function djb2Hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

let cachedIndexPage = { key: '', html: '', etag: '' };

function renderIndexHtml(optionsHtml) {
  const key = APP_VERSION + '\u0000' + String(optionsHtml || '');
  if (cachedIndexPage.key === key) return cachedIndexPage;
  const html = HTML_CONTENT
    .replaceAll('{{MODEL_OPTIONS}}', String(optionsHtml || ''))
    .replaceAll('{{APP_VERSION}}', APP_VERSION);
  // ETag 只需由「版本号 + 模型下拉串」派生：整页 HTML 是这两者的确定性函数，
  // 对 19 万字符整页做哈希反而会让首次渲染多花 ~1.5ms。
  const etag = '"' + APP_VERSION + '-' + djb2Hash(key) + '"';
  cachedIndexPage = { key, html, etag };
  return cachedIndexPage;
}

// 仅单测使用：清掉渲染缓存，避免用例之间串味
function __resetIndexPageCache() {
  cachedIndexPage = { key: '', html: '', etag: '' };
}

export { renderIndexHtml, __resetIndexPageCache };
