// 前端基础：HTML 转义、Markdown 渲染与安全清洗（_worker.js 原第 3483-3547 行，内嵌页面分片；只允许字符串导出）
export default `<script>
  let isCurrentlyStreaming = false;
  let currentAbortController = null; 

  const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const ESCAPE_REG = /[&<>"']/g;
  const escapeHtml = str => String(str == null ? '' : str).replace(ESCAPE_REG, m => ESCAPE_MAP[m]);

  // v7.53.0：多模态消息读取。content 可能是字符串，也可能是
  // [{type:'text', text}, {type:'image_url', image_url:{url}}] 数组（OpenAI 兼容格式）。
  function messageTextOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      var out = [];
      for (var i = 0; i < content.length; i++) {
        var p = content[i];
        if (p && p.type === 'text' && typeof p.text === 'string' && p.text) out.push(p.text);
      }
      return out.join('\\n');
    }
    return String(content == null ? '' : content);
  }
  function messageImagesOf(content) {
    if (!Array.isArray(content)) return [];
    var out = [];
    for (var i = 0; i < content.length; i++) {
      var p = content[i];
      if (!p || p.type !== 'image_url' || !p.image_url) continue;
      var u = typeof p.image_url === 'string' ? p.image_url : p.image_url.url;
      if (typeof u === 'string' && u) out.push(u);
    }
    return out;
  }
  function formatBytes(n) {
    var v = Number(n) || 0;
    if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
    if (v >= 1024) return Math.round(v / 1024) + ' KB';
    return v + ' B';
  }

  // 图片灯箱：点击用户消息里的图片 / 生成结果里的图片时放大查看
  function openImageLightbox(src) {
    var box = document.getElementById('imageLightbox');
    var img = document.getElementById('imageLightboxImg');
    if (!box || !img || !src) return;
    img.src = src;
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeImageLightbox() {
    var box = document.getElementById('imageLightbox');
    var img = document.getElementById('imageLightboxImg');
    if (!box) return;
    box.classList.remove('show');
    box.hidden = true;
    if (img) img.removeAttribute('src');
  }
  (function () {
    var box = document.getElementById('imageLightbox');
    if (!box) return;
    box.addEventListener('click', closeImageLightbox);
    var closeBtn = document.getElementById('imageLightboxClose');
    if (closeBtn) closeBtn.addEventListener('click', function (e) { e.stopPropagation(); closeImageLightbox(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !box.hidden) closeImageLightbox();
    });
  })();

  // AI 输出统一走 safeHtml：先 Markdown 渲染，再做 XSS 清洗。
  // DOMPurify 经 CDN 加载；若加载失败则降级为"解析后取纯文本"，保证永远安全。
  // 注意：本段在外层模板字符串内，不写反斜杠、反引号，避免两层转义破坏代码
  //（split 的分隔符写作双反斜杠加 n，经模板层转义后即为页面脚本里的换行符转义）。
  // v6.8.9：marked 也是 CDN 依赖 —— marked 缺失时按纯文本渲染（转义 + 换行转 <br>）。
  function safeHtml(mdText) {
    var raw = '';
    if (window.marked && window.marked.parse) {
      try { raw = marked.parse(mdText || ''); } catch (e) { raw = ''; }
    } else {
      return escapeHtml(mdText || '').split('\\n').join('<br>');
    }
    try {
      if (window.DOMPurify && window.DOMPurify.sanitize) return window.DOMPurify.sanitize(raw);
    } catch (e) {}
    var tmp = document.createElement('div');
    tmp.innerHTML = raw;
    return tmp.textContent || '';
  }

  if (window.marked && window.marked.Renderer) {
    const renderer = new marked.Renderer();
    renderer.code = function(code, language) {
      const rawLang = String(language || '').trim();
      const displayLang = escapeHtml(rawLang || 'text');
      // 语言名来自模型输出的代码围栏信息串，进入 class 属性前先过滤成安全字符，
      // 避免畸形围栏把 HTML 结构撑坏（即使后面还有 DOMPurify 兜底）
      const safeLang = rawLang.replace(/[^a-zA-Z0-9_+#.-]/g, '');
      const escapedCode = escapeHtml(code);

      let highlightedCode = escapedCode;
      // hljs 同为 CDN 依赖，缺失时直接展示转义后的纯文本代码
      if (window.hljs && !isCurrentlyStreaming && safeLang && hljs.getLanguage(safeLang)) {
        try {
          highlightedCode = hljs.highlight(code, { language: safeLang }).value;
        } catch (e) {}
      } else if (window.hljs && !isCurrentlyStreaming) {
        try {
          highlightedCode = hljs.highlightAuto(code).value;
        } catch (e) {}
      }

      // 使用纯字符串拼接，消灭反引号
      return '<div class="code-wrapper">' +
               '<div class="code-header">' +
                 '<span>' + displayLang + '</span>' +
                 '<button class="copy-btn" data-code="' + encodeURIComponent(code) + '">' +
                   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>' +
                   '<span>复制代码</span>' +
                 '</button>' +
               '</div>' +
               '<pre><code class="hljs ' + safeLang + '">' + highlightedCode + '</code></pre>' +
             '</div>';
    };

    marked.setOptions({ breaks: true, renderer: renderer });
  }

  // 外部链接一律新标签页打开：点回答里的链接不会把当前对话页面整页跳走。
  // 放在 DOMPurify 钩子里做，链接 URL 仍由 marked 转义 + DOMPurify 协议校验。
  if (window.DOMPurify && window.DOMPurify.addHook) {
    try {
      window.DOMPurify.addHook('afterSanitizeAttributes', function(node) {
        if (node && node.tagName === 'A' && node.getAttribute('href')) {
          const href = String(node.getAttribute('href') || '');
          if (/^https?:/i.test(href) || /^mailto:/i.test(href)) {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener noreferrer');
          }
        }
        if (node && node.tagName === 'IMG') {
          node.setAttribute('loading', 'lazy');
          node.setAttribute('referrerpolicy', 'no-referrer');
        }
      });
    } catch (e) {}
  }

  // v6.9.5：复用 copyText，兼容非安全上下文并提供异常保护
  document.addEventListener('click', function(e) {
    const copyBtn = e.target.closest('.copy-btn');
    if (!copyBtn) return;
    const code = decodeURIComponent(copyBtn.getAttribute('data-code') || '');
    copyText(code).then((ok) => {
      if (!ok) return;
      const span = copyBtn.querySelector('span');
      if (!span) return;
      const originalText = span.innerText;
      span.innerText = '已复制';
      setTimeout(() => { span.innerText = originalText; }, 2000);
    });
  });

`;
