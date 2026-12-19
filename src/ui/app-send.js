// 发送与流式接收：Agent 进度与可折叠工具轨迹胶囊、重试、中断处理（内嵌页面分片；只允许字符串导出）
export default `  // >>> streaming-markdown-cut（v7.52.0）
  // 流式 Markdown 增量渲染的切分点：返回最后一个「代码围栏之外的空行」之后的字符位置。
  // 该位置之前的内容在 append-only 的流式输出里不会再变，可以只渲染一次并缓存 HTML；
  // 每次刷新只重新解析最后一个未完成块 —— 长回答的整段重解析从 O(n²) 降到 O(n)。
  function findStreamingMarkdownCut(md) {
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
  }
  // <<< streaming-markdown-cut

  // ===== v7.53.0：输入增强 —— 图片 / 文本文件附件 + 语音输入 =====
  const ATTACH_MAX_IMAGES = 4;
  const ATTACH_MAX_FILES = 2;
  const ATTACH_FILE_MAX_CHARS = 8000;
  const ATTACH_IMAGE_MAX_SIDE = 1280;
  const ATTACH_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
  const ATTACH_TEXT_EXT_RE = /\\.(txt|md|markdown|csv|tsv|json|log|ya?ml|xml|js|mjs|cjs|ts|tsx|jsx|py|java|go|rs|c|cpp|h|hpp|cs|php|rb|sh|bash|zsh|sql|html|htm|css|scss|vue|svelte|toml|ini|conf)$/i;

  const attachBar = document.getElementById('attachBar');
  const attachBtn = document.getElementById('attachBtn');
  const attachInput = document.getElementById('attachInput');
  const voiceBtn = document.getElementById('voiceBtn');
  const inputBox = document.getElementById('inputBox');

  function attachContinueButton(bubble) {
    if (!bubble || bubble.querySelector('.continue-btn')) return;
    const cont = document.createElement('button');
    cont.type = 'button';
    cont.className = 'continue-btn';
    cont.title = '从上次暂停的位置继续执行';
    cont.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg><span>继续执行</span>';
    cont.addEventListener('click', function () { continuePausedTask(); });
    bubble.appendChild(cont);
  }

  function readFileAsDataURL(file) {
    return new Promise(function (resolve, reject) {
      const fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(new Error('读取文件失败')); };
      fr.readAsDataURL(file);
    });
  }
  function loadImageElement(src) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('图片解析失败')); };
      img.src = src;
    });
  }
  // 图片压缩：最长边 1280px、JPEG 0.85（透明底铺白）；小图/短 GIF 原样保留。
  // 既降低请求体积与多模态 token，也避免 localStorage 被大图撑爆。
  async function compressImageFile(file) {
    if (file.size > ATTACH_IMAGE_MAX_BYTES) throw new Error('图片过大（超过 12 MB）');
    const dataUrl = await readFileAsDataURL(file);
    if (/^image\\/gif$/i.test(file.type || '') && dataUrl.length < 1200000) return dataUrl;
    const img = await loadImageElement(dataUrl);
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (!w || !h) return dataUrl;
    if (w > ATTACH_IMAGE_MAX_SIDE || h > ATTACH_IMAGE_MAX_SIDE) {
      const scale = ATTACH_IMAGE_MAX_SIDE / Math.max(w, h);
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    let out = canvas.toDataURL('image/jpeg', 0.85);
    if (out.length > 1600000) out = canvas.toDataURL('image/jpeg', 0.68);
    if (out.length > dataUrl.length && dataUrl.length < 900000) return dataUrl;
    return out;
  }

  async function addAttachmentFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    let imgCount = pendingAttachments.filter(function (a) { return a.kind === 'image'; }).length;
    let fileCount = pendingAttachments.filter(function (a) { return a.kind === 'file'; }).length;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f) continue;
      const isImage = /^image\\//i.test(f.type || '') || /\\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || '');
      if (isImage) {
        if (/svg/i.test(f.type || '') || /\\.svg$/i.test(f.name || '')) {
          showToast('暂不支持 SVG 图片，请换成 PNG / JPG', { danger: true });
          continue;
        }
        if (imgCount >= ATTACH_MAX_IMAGES) {
          showToast('最多添加 ' + ATTACH_MAX_IMAGES + ' 张图片', { danger: true });
          break;
        }
        try {
          const dataUrl = await compressImageFile(f);
          pendingAttachments.push({
            id: 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            kind: 'image', name: f.name || '图片', dataUrl: dataUrl,
            size: Math.round(dataUrl.length * 0.75)
          });
          imgCount += 1;
        } catch (e) {
          showToast((e && e.message) || '图片读取失败', { danger: true });
        }
        continue;
      }
      if (ATTACH_TEXT_EXT_RE.test(f.name || '')) {
        if (fileCount >= ATTACH_MAX_FILES) {
          showToast('最多添加 ' + ATTACH_MAX_FILES + ' 个文本文件', { danger: true });
          break;
        }
        if (f.size > 300 * 1024) {
          showToast('文件「' + f.name + '」过大（超过 300 KB），请精简后再试', { danger: true });
          continue;
        }
        try {
          let text = await f.text();
          let truncated = false;
          if (text.length > ATTACH_FILE_MAX_CHARS) {
            text = text.slice(0, ATTACH_FILE_MAX_CHARS);
            truncated = true;
          }
          pendingAttachments.push({
            id: 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            kind: 'file', name: f.name || '附件.txt', text: text,
            size: f.size || text.length, truncated: truncated
          });
          fileCount += 1;
        } catch (e) {
          showToast('读取文件失败：' + (e && e.message ? e.message : String(e)), { danger: true });
        }
        continue;
      }
      showToast('不支持的文件类型：' + (f.name || '未知') + '（支持图片与 .txt/.md/.csv/.json/代码等文本文件）', { danger: true });
    }
    renderAttachBar();
    updateSendButton();
  }

  function removePendingAttachment(id) {
    pendingAttachments = pendingAttachments.filter(function (a) { return a.id !== id; });
    renderAttachBar();
    updateSendButton();
  }

  function renderAttachBar() {
    if (!attachBar) return;
    attachBar.innerHTML = '';
    if (!pendingAttachments.length) { attachBar.hidden = true; return; }
    attachBar.hidden = false;
    pendingAttachments.forEach(function (a) {
      const chip = document.createElement('div');
      chip.className = 'attach-chip ' + a.kind;
      if (a.kind === 'image') {
        const im = document.createElement('img');
        im.src = a.dataUrl;
        im.alt = a.name || '图片';
        chip.appendChild(im);
        const nm = document.createElement('span');
        nm.className = 'attach-name';
        nm.textContent = formatBytes(a.size || 0);
        chip.appendChild(nm);
      } else {
        const nm = document.createElement('span');
        nm.className = 'attach-name';
        nm.textContent = '📄 ' + (a.name || '附件') + (a.truncated ? '（已截断）' : '');
        chip.appendChild(nm);
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove';
      rm.title = '移除附件';
      rm.setAttribute('aria-label', '移除附件');
      rm.textContent = '×';
      rm.addEventListener('click', function (e) { e.stopPropagation(); removePendingAttachment(a.id); });
      chip.appendChild(rm);
      attachBar.appendChild(chip);
    });
  }

  function takePendingAttachments() {
    const images = [];
    const files = [];
    pendingAttachments.forEach(function (a) {
      if (a.kind === 'image') images.push(a.dataUrl);
      else if (a.kind === 'file') files.push({ name: a.name, text: a.text, size: a.size });
    });
    pendingAttachments = [];
    renderAttachBar();
    return { images: images, files: files };
  }

  function restoreAttachmentsFromMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const imgs = Array.isArray(msg.images) ? msg.images : messageImagesOf(msg.content);
    const files = Array.isArray(msg.files) ? msg.files : [];
    pendingAttachments = [];
    imgs.forEach(function (u) {
      pendingAttachments.push({
        id: 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        kind: 'image', name: '图片', dataUrl: u, size: Math.round(String(u).length * 0.75)
      });
    });
    files.forEach(function (f) {
      pendingAttachments.push({
        id: 'a_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        kind: 'file', name: f.name || '附件', text: String(f.text || ''),
        size: f.size || String(f.text || '').length
      });
    });
    renderAttachBar();
    updateSendButton();
  }

  // 把会话消息转成发给 /api/chat 的 OpenAI 兼容消息：用户消息里的文件附件合并进正文，
  // 图片按多模态 content 数组下发（服务端 sanitizeHistory 与 buildAIRequest 都支持）。
  function toApiMessage(m) {
    if (!m || typeof m !== 'object') return m;
    if (m.role !== 'user') return { role: m.role, content: m.content };
    let text = messageTextOf(m.content);
    const files = Array.isArray(m.files) ? m.files : [];
    if (files.length) {
      const fence = String.fromCharCode(96).repeat(3);
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        text += '\\n\\n【附件：' + (f.name || '文件') + '】\\n' + fence + '\\n' + String(f.text || '') + '\\n' + fence;
      }
    }
    const imgs = Array.isArray(m.images) ? m.images : messageImagesOf(m.content);
    if (imgs.length) {
      const parts = [{ type: 'text', text: text || '请查看图片' }];
      imgs.forEach(function (u) { parts.push({ type: 'image_url', image_url: { url: u } }); });
      return { role: 'user', content: parts };
    }
    return { role: 'user', content: text };
  }

  // 暂停任务：点击「继续执行」等价于发送「继续」并带 resume:true（服务端从断点存档续做）
  async function continuePausedTask() {
    if (isCurrentlyStreaming) return;
    userInput.value = '继续';
    userInput.dispatchEvent(new Event('input'));
    await sendMessage({ resume: true });
  }

  // ===== 语音输入（Web Speech API；浏览器不支持时隐藏麦克风按钮） =====
  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  let voiceRecognition = null;
  let voiceListening = false;
  function setVoiceButtonState(on) {
    voiceListening = !!on;
    if (!voiceBtn) return;
    voiceBtn.classList.toggle('recording', !!on);
    voiceBtn.title = on ? '正在听…点击停止' : '语音输入';
    voiceBtn.setAttribute('aria-label', on ? '停止语音输入' : '语音输入');
    voiceBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function stopVoiceInput() {
    if (voiceRecognition) {
      try { voiceRecognition.stop(); } catch (e) {}
    }
    setVoiceButtonState(false);
  }
  function startVoiceInput() {
    if (!SpeechRecognitionCtor) return;
    if (voiceListening) { stopVoiceInput(); return; }
    try {
      const rec = new SpeechRecognitionCtor();
      rec.lang = 'zh-CN';
      rec.interimResults = false;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      rec.onresult = function (ev) {
        let text = '';
        const start = ev.resultIndex || 0;
        for (let i = start; i < ev.results.length; i++) {
          const r = ev.results[i];
          if (r && r[0] && r[0].transcript) text += r[0].transcript;
        }
        text = String(text || '').trim();
        if (!text) return;
        const cur = userInput.value;
        userInput.value = cur ? (cur + (cur.slice(-1) === ' ' ? '' : ' ') + text) : text;
        userInput.dispatchEvent(new Event('input'));
        userInput.focus();
      };
      rec.onerror = function (ev) {
        const code = ev && ev.error ? String(ev.error) : '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          showToast('麦克风权限被拒绝，请在浏览器设置里允许后重试', { danger: true });
        } else if (code === 'no-speech') {
          showToast('没有听到声音，请再试一次');
        } else if (code !== 'aborted') {
          showToast('语音识别失败：' + (code || '未知错误'), { danger: true });
        }
        setVoiceButtonState(false);
      };
      rec.onend = function () { setVoiceButtonState(false); };
      voiceRecognition = rec;
      rec.start();
      setVoiceButtonState(true);
    } catch (e) {
      setVoiceButtonState(false);
      showToast('无法启动语音输入：' + (e && e.message ? e.message : String(e)), { danger: true });
    }
  }
  if (voiceBtn && SpeechRecognitionCtor) {
    voiceBtn.hidden = false;
    voiceBtn.addEventListener('click', startVoiceInput);
  }
  if (attachBtn && attachInput) {
    attachBtn.addEventListener('click', function () { attachInput.value = ''; attachInput.click(); });
    attachInput.addEventListener('change', function () {
      const fs = attachInput.files;
      attachInput.value = '';
      if (fs && fs.length) addAttachmentFiles(fs);
    });
  }
  if (inputBox) {
    inputBox.addEventListener('dragover', function (e) {
      if (!e.dataTransfer || !e.dataTransfer.types || e.dataTransfer.types.indexOf('Files') === -1) return;
      e.preventDefault();
      inputBox.classList.add('dragover');
    });
    inputBox.addEventListener('dragleave', function (e) {
      if (e.target === inputBox) inputBox.classList.remove('dragover');
    });
    inputBox.addEventListener('drop', function (e) {
      inputBox.classList.remove('dragover');
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault();
      addAttachmentFiles(e.dataTransfer.files);
    });
  }
  userInput.addEventListener('paste', function (e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [];
    if (cd.items) {
      for (let i = 0; i < cd.items.length; i++) {
        const it = cd.items[i];
        if (it && it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (!files.length && cd.files && cd.files.length) {
      for (let i = 0; i < cd.files.length; i++) files.push(cd.files[i]);
    }
    if (files.length) {
      e.preventDefault();
      addAttachmentFiles(files);
    }
  });

  async function sendMessage(sendOpts = {}) {
    const sendOptions = sendOpts || {};
    const text = userInput.value.trim(); 
    const hasPending = pendingAttachments.length > 0;
    if (!text && !hasPending && !isCurrentlyStreaming) return;
    
    const reqSession = sessions.find(s => s.id === currentSessionId);
    if (!reqSession) return;
    const reqSessionId = reqSession.id;
    const isCurrentActiveSession = () => currentSessionId === reqSessionId && sessions.indexOf(reqSession) !== -1;

    // 新的发送会让旧的暂停任务不再可续做：移除历史气泡上的「继续执行」按钮，
    // 并清掉旧消息上的 paused 标记（重绘后不再出现失效的继续按钮）
    const oldContinueBtns = messagesDiv.querySelectorAll('.continue-btn');
    for (let ci = 0; ci < oldContinueBtns.length; ci++) oldContinueBtns[ci].remove();
    for (let pi = 0; pi < reqSession.messages.length; pi++) {
      if (reqSession.messages[pi] && reqSession.messages[pi].paused) delete reqSession.messages[pi].paused;
    }

    if (reqSession.messages.length === 0) {
      const titleSource = text || (hasPending ? '图片与文件对话' : '新对话');
      reqSession.title = titleSource.length > 14 ? titleSource.substring(0, 14) + '...' : titleSource;
      renderSessionList();
    }
    
    stopSpeaking();
    emptyState.style.display = 'none';
    // v7.53.0：先取出待发送附件，再清空输入框与附件栏
    const attached = takePendingAttachments();
    const displayText = text || (attached.images.length ? '请查看图片' : (attached.files.length ? '请查看附件' : ''));
    userInput.value = '';
    userInput.style.height = 'auto';
    statusDot.classList.add('generating');
    // 发送新消息永远从底部开始看，并收起「回到底部」按钮
    isNearBottom = true;
    if (scrollBottomBtn) scrollBottomBtn.classList.remove('show');

    const userT = Date.now();
    const userBubble = appendMessageDOM('user', displayText, null, false, userT, '', null, null, {
      images: attached.images,
      files: attached.files,
    });
    const userMsg = { role: 'user', content: displayText, t: userT };
    if (attached.images.length) userMsg.images = attached.images;
    if (attached.files.length) userMsg.files = attached.files;
    reqSession.messages.push(userMsg);
    // 发送失败且提问被回滚时，把图片 / 文件附件放回输入区，用户不用重新选一遍
    const restoreSentAttachments = () => {
      if (!attached.images.length && !attached.files.length) return;
      if (pendingAttachments.length) return;
      restoreAttachmentsFromMessage({ images: attached.images, files: attached.files });
    };
    if (userBubble) userBubble.__msgIndex = reqSession.messages.length - 1;
    saveSessions();
    syncRegenButtons();   // 上一轮的 AI 回复不再是最后一条，收起它的「重新生成」

    const aiMsgId = 'ai_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    // 字符串拼接替换模板字符串
    // 思维链与工具轨迹一样收进折叠胶囊：默认只有一行状态，点开才展开原文。
    // 旧版把 reasoning 直接铺成一个 160px 滚动框，思考长的模型（DeepSeek 等）会让
    // 气泡里先出现一大段"自言自语"，正文反而被挤到下面看不见。
    appendMessageDOM('ai', 
      '<details class="reasoning" hidden>' +
        '<summary class="reasoning-summary"><span class="reasoning-title">💭 正在深度思考…</span></summary>' +
        '<div class="reasoning-box"></div>' +
      '</details>' +
      '<div class="message-text markdown-body">' +
        '<div class="typing-indicator"><div class="typing-dot"></div><div class="typing-dot"></div><div class="typing-dot"></div></div>' +
      '</div>', aiMsgId);
    
    const bubble = document.getElementById(aiMsgId);
    isCurrentlyStreaming = true;
    syncRegenButtons();   // 进入生成态：收起上一轮的「重新生成」
    
    const localAbortController = new AbortController();
    currentAbortController = localAbortController;
    sendBtn.classList.remove('active');
    sendBtn.classList.add('stop-mode');
    updateSendButton();
    sendBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" rx="2" ry="2"></rect></svg>';

    let aiContent = '';
    let reasoningContent = '';
    // v7.52.0：流式渲染缓存（已闭合稳定块的 HTML 只渲染一次；重置流时清空）
    let streamRender = { cut: 0, prefix: '', html: '' };
    const rWrap = bubble.querySelector('.reasoning');

    try {
      const reqHeaders = { 'Content-Type': 'application/json' };
      if (accessToken) reqHeaders['X-Access-Token'] = accessToken;

      let gotDone = false; // 是否收到 SSE 正常结束标记 data: [DONE]
      let sawAgentPaused = false; // 服务端告知本轮已暂停并保存断点（可「继续执行」）
      const AGENT_IDLE_TIMEOUT_MS = 90000;
      let idleTimedOut = false; // 区分"用户手动中止"与"看门狗中止"

      const rBox = bubble.querySelector('.reasoning-box');
      const rTitle = bubble.querySelector('.reasoning-title');
      const tBox = bubble.querySelector('.message-text');

      // 思考胶囊的状态机：流式期间显示"正在深度思考…（Ns）"，收尾后定格为"深度思考 Ns"。
      // 计时只用于这行标题，不参与任何持久化 —— 与工具轨迹胶囊一致，刷新后不留中间态。
      let reasonT0 = 0;
      let reasonT1 = 0;
      let reasonTimer = null;
      function updateReasoningHead() {
        if (!rTitle) return;
        const end = reasonT1 || Date.now();
        const sec = reasonT0 ? Math.max(0, Math.round((end - reasonT0) / 1000)) : 0;
        if (!reasonT1 && isCurrentlyStreaming) {
          rTitle.textContent = '💭 正在深度思考…' + (sec >= 3 ? '（' + sec + ' 秒）' : '');
          if (rWrap) rWrap.classList.add('live');
        } else {
          rTitle.textContent = sec >= 1 ? '💭 深度思考 ' + sec + ' 秒' : '💭 已深度思考';
          if (rWrap) rWrap.classList.remove('live');
        }
      }
      function noteReasoningStart() {
        if (!reasonT0) {
          reasonT0 = Date.now();
          if (!reasonTimer) reasonTimer = setInterval(updateReasoningHead, 1000);
        }
        if (rWrap) rWrap.hidden = false;
      }
      function finishReasoning() {
        if (reasonTimer) { clearInterval(reasonTimer); reasonTimer = null; }
        if (reasonT0 && !reasonT1) reasonT1 = Date.now();
        updateReasoningHead();
      }
      function resetReasoning() {
        if (reasonTimer) { clearInterval(reasonTimer); reasonTimer = null; }
        reasonT0 = 0;
        reasonT1 = 0;
        if (rBox) rBox.textContent = '';
        if (rWrap) { rWrap.hidden = true; rWrap.open = false; rWrap.classList.remove('live'); }
        if (rTitle) rTitle.textContent = '💭 正在深度思考…';
      }

      let isRenderPending = false;
      let lastRenderTime = 0;
      const cursorHtml = '<span style="display:inline-block; width:6px; height:18px; background:var(--brand-color); animation:typing 1s infinite; vertical-align:middle; margin-left:4px; border-radius:2px;"></span>';
      const typingHtml = '<div class="typing-indicator"><div class="typing-dot"></div><div class="typing-dot"></div><div class="typing-dot"></div></div>';

      // v7.52.0：流式 Markdown 增量渲染。稳定前缀（已闭合的空行分块）只解析并清洗一次，
      // 后续刷新只重解析最后一个未完成块；收尾时仍用整段 safeHtml 做最终渲染，
      // 因此最终结果与静态渲染逐字节一致（流式期间个别松散列表的间距可能在收尾时归位）。
      function renderStreamingMarkdown(md) {
        const cut = findStreamingMarkdownCut(md);
        if (cut <= 0) return safeHtml(md);
        if (cut < streamRender.cut || !md.startsWith(streamRender.prefix)) {
          streamRender = { cut: 0, prefix: '', html: '' };
        }
        if (cut > streamRender.cut) {
          streamRender.html += safeHtml(md.slice(streamRender.cut, cut));
          streamRender.cut = cut;
          streamRender.prefix = md.slice(0, cut);
        }
        return streamRender.html + safeHtml(md.slice(streamRender.cut));
      }

      function scheduleUpdateUI(force = false) {
        const now = Date.now();
        // v7.49.0：流式正文越长，整段 Markdown 重新解析 + XSS 清洗越贵（O(n²) 总开销）。
        // 短文本保持 60ms 的顺滑节奏，超过 2K / 6K 字符后分别放宽到 90ms / 150ms，
        // 手机端不再每帧重排整篇长回答；收尾时 force=true 仍会立即渲染最终结果。
        // v7.52.0：配合增量渲染后，单次刷新成本只与「最后一个未完成块」有关，
        // 长回答即使高频刷新也不会整段重解析。
        const len = aiContent.length;
        const minInterval = len > 6000 ? 150 : (len > 2000 ? 90 : 60);
        if (!force && now - lastRenderTime < minInterval) return;
        if (isRenderPending) return;
        isRenderPending = true;

        requestAnimationFrame(() => {
          isRenderPending = false;
          lastRenderTime = Date.now();

          if ((!isCurrentlyStreaming && !force) || !isCurrentActiveSession()) return;

          if (reasoningContent && rBox) {
            if (rWrap) rWrap.hidden = false;
            rBox.textContent = reasoningContent;
            rBox.scrollTop = rBox.scrollHeight;
            updateReasoningHead();
          }

          // 正文只在真有内容时写；否则保持打字点。
          // 旧版在这里塞了一句蓝色「深度思考中」占位，与新思考胶囊的标题重复，且位置落在
          // 工具轨迹下方，读起来像回答结束又冒出一句状态。
          if (aiContent) {
            tBox.innerHTML = renderStreamingMarkdown(aiContent) + (isCurrentlyStreaming ? cursorHtml : '');
          } else if (isCurrentlyStreaming && !tBox.querySelector('.typing-indicator')) {
            tBox.innerHTML = typingHtml;
          }

          const distanceToBottom = scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight;
          if (distanceToBottom < 120) {
            scrollArea.scrollTop = scrollArea.scrollHeight;
          }
        });
      }

      // v6.6.0 / v7.0.0 Agent 实时进度条 + 可折叠「工具调用轨迹胶囊」
      let agentProgressEl = null;
      let agentProgressBase = '';
      let agentProgressT0 = 0;
      let agentProgressTimer = null;
      const agentToolSteps = [];
      let agentTraceEl = null;
      let agentPersonaEl = null;
      let agentPersonaTrace = '';
      let agentPersonaDetail = null;

      function recordAgentToolSteps(progressText) {
        const lines = String(progressText || '').split('\\n').map(s => s.trim()).filter(Boolean);
        // 首行是 "🤖 Agent 思考中（第 N 步）…"，后续行是具体调用的工具描述
        for (let i = 1; i < lines.length; i++) {
          const cleanStep = lines[i].replace(/正在/g, '');
          if (cleanStep && agentToolSteps.indexOf(cleanStep) === -1) {
            agentToolSteps.push(cleanStep);
          }
        }
      }

      function renderAgentTraceCapsule() {
        if (!agentToolSteps.length) return;
        const elapsedSec = agentProgressT0 > 0 ? Math.max(1, Math.round((Date.now() - agentProgressT0) / 1000)) : 0;
        if (!agentTraceEl) {
          agentTraceEl = document.createElement('details');
          agentTraceEl.className = 'agent-trace';
          bubble.insertBefore(agentTraceEl, tBox);
        }
        agentTraceEl.replaceChildren();
        const sum = document.createElement('summary');
        sum.className = 'agent-trace-summary';
        sum.textContent = '🛠️ 已调用 ' + agentToolSteps.length + ' 项工具' + (elapsedSec > 0 ? '（耗时 ' + elapsedSec + 's）' : '');
        const list = document.createElement('div');
        list.className = 'agent-trace-list';
        agentToolSteps.forEach((st, idx) => {
          const item = document.createElement('div');
          item.className = 'agent-trace-item';
          item.textContent = (idx + 1) + '. ' + st;
          list.appendChild(item);
        });
        agentTraceEl.appendChild(sum);
        agentTraceEl.appendChild(list);
      }

      // 本轮由哪位专家处理：插在气泡最上方，正文流式推完后进度条会收起，这条留着可回看。
      // 摘要文案与打分明细都由服务端给（personas.formatPersonaTrace / personaRouteDetail），
      // 前端只负责折叠交互，不重复实现路由判定。
      function showAgentPersona(trace, detail) {
        const text = String(trace || '').trim();
        if (!text) return;
        agentPersonaTrace = text;
        agentPersonaDetail = (detail && typeof detail === 'object') ? detail : null;
        // 明细可能晚于摘要到达（或缺失），统一重建而不是原地改文本
        if (agentPersonaEl && agentPersonaEl.parentNode) agentPersonaEl.parentNode.removeChild(agentPersonaEl);
        agentPersonaEl = createPersonaCard(text, agentPersonaDetail);
        if (agentPersonaEl) bubble.insertBefore(agentPersonaEl, bubble.firstChild);
      }

      function renderAgentProgress() {
        if (!agentProgressEl) return;
        const s = Math.round((Date.now() - agentProgressT0) / 1000);
        agentProgressEl.textContent = agentProgressBase + (s >= 3 ? '\\n（已等待 ' + s + ' 秒）' : '');
      }
      function showAgentProgress(text) {
        if (!agentProgressEl) {
          agentProgressEl = document.createElement('div');
          agentProgressEl.className = 'agent-progress';
          // 进度条要贴在正文上方：旧版 appendChild 会插到 .message-text 后面，
          // 于是「已等待 N 秒」跑到回答文字下面，看起来像答完了还在等。
          if (tBox && tBox.parentNode === bubble) bubble.insertBefore(agentProgressEl, tBox);
          else bubble.appendChild(agentProgressEl);
          if (!agentProgressT0) agentProgressT0 = Date.now();
          agentProgressTimer = setInterval(renderAgentProgress, 1000);
        }
        recordAgentToolSteps(text);
        agentProgressEl.style.display = '';
        agentProgressBase = text;
        renderAgentProgress();
        if (isCurrentActiveSession()) {
          const distanceToBottom = scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight;
          if (distanceToBottom < 120) {
            scrollArea.scrollTop = scrollArea.scrollHeight;
          }
        }
      }
      // 正文开始流式输出后收起实时进度条，并将已执行的工具步骤转为顶部可折叠轨迹胶囊
      function hideAgentProgress() {
        if (agentProgressEl) agentProgressEl.style.display = 'none';
        renderAgentTraceCapsule();
      }
      function clearAgentProgress() {
        if (agentProgressTimer) { clearInterval(agentProgressTimer); agentProgressTimer = null; }
        if (agentProgressEl && agentProgressEl.parentNode) agentProgressEl.parentNode.removeChild(agentProgressEl);
        agentProgressEl = null;
        agentProgressBase = '';
        renderAgentTraceCapsule();
      }
      function resetStreamedText() {
        aiContent = '';
        reasoningContent = '';
        streamRender = { cut: 0, prefix: '', html: '' };
        resetReasoning();
        tBox.innerHTML = typingHtml;
        if (agentProgressEl) showAgentProgress(agentProgressBase || '🤖 Agent 正在继续…');
      }

      // 自动重试提示条（只在断流重试时短暂出现）
      let retryNoticeEl = null;
      function setRetryNotice(text) {
        if (!text) {
          if (retryNoticeEl && retryNoticeEl.parentNode) retryNoticeEl.parentNode.removeChild(retryNoticeEl);
          retryNoticeEl = null;
          return;
        }
        if (!retryNoticeEl) {
          retryNoticeEl = document.createElement('div');
          retryNoticeEl.className = 'retry-notice';
          bubble.appendChild(retryNoticeEl);
        }
        retryNoticeEl.textContent = text;
      }

      function resetStreamUI() {
        aiContent = '';
        reasoningContent = '';
        streamRender = { cut: 0, prefix: '', html: '' };
        gotDone = false;
        sawAgentPaused = false;
        agentToolSteps.length = 0;
        if (agentTraceEl && agentTraceEl.parentNode) agentTraceEl.parentNode.removeChild(agentTraceEl);
        agentTraceEl = null;
        if (agentPersonaEl && agentPersonaEl.parentNode) agentPersonaEl.parentNode.removeChild(agentPersonaEl);
        agentPersonaEl = null;
        agentPersonaTrace = '';
        agentPersonaDetail = null;
        clearAgentProgress();
        resetReasoning();
        tBox.innerHTML = typingHtml;
      }

      // 单次流式请求。收到 [DONE] 返回 true；网络/鉴权等错误直接 throw。
      async function runOnce() {
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({
            messages: reqSession.messages.slice(-MAX_SEND_MSGS).map(toApiMessage),
            model: modelSelect.value,
            agent: agentMode,
            session_id: reqSessionId,
            ...(sendOptions.resume ? { resume: true } : {}),
          }),
          signal: localAbortController.signal
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({ error: '网络或服务接口错误' }));
          if (response.status === 401) {
            openSettings();
            const authErr = new Error('访问口令错误或未填写');
            authErr.name = 'AuthError';
            throw authErr;
          }
          throw new Error(errorData.error || '请求失败');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        idleTimedOut = false;
        let idleTimer = null;
        function bumpIdle() {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(function () {
            idleTimedOut = true;
            try { localAbortController.abort(); } catch (e) {}
          }, AGENT_IDLE_TIMEOUT_MS);
        }
        bumpIdle();

        try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bumpIdle();

          buffer += decoder.decode(value, { stream: true });
          let lines = buffer.split('\\n');
          buffer = lines.pop();

          for (let line of lines) {
            line = line.trim();
            if (!line.startsWith('data:')) continue;
            if (line.slice(5).trim() === '[DONE]') { gotDone = true; continue; }
            if (line.indexOf('"agent_progress"') > 0 || line.indexOf('"agent_error"') > 0 || line.indexOf('"agent_reset"') > 0 || line.indexOf('"agent_persona"') > 0 || line.indexOf('"agent_paused"') > 0) {
              let handledAsAgentEvent = false;
              try {
                const adata = JSON.parse(line.slice(5).trim());
                if (adata && adata.agent_progress !== undefined) {
                  showAgentProgress(adata.agent_progress);
                  handledAsAgentEvent = true;
                } else if (adata && adata.agent_persona !== undefined) {
                  showAgentPersona(adata.agent_persona && adata.agent_persona.trace, adata.agent_persona && adata.agent_persona.detail);
                  handledAsAgentEvent = true;
                } else if (adata && adata.agent_paused !== undefined) {
                  sawAgentPaused = true;
                  handledAsAgentEvent = true;
                } else if (adata && adata.agent_reset !== undefined) {
                  resetStreamedText();
                  handledAsAgentEvent = true;
                } else if (adata && adata.agent_error !== undefined) {
                  const ae = new Error(adata.agent_error);
                  ae.name = 'AgentError';
                  throw ae;
                }
              } catch (e) {
                if (e && e.name === 'AgentError') throw e;
              }
              if (handledAsAgentEvent) continue;
            }
            let sseData = null;
            try { sseData = JSON.parse(line.slice(5).trim()); } catch (e) { sseData = null; }
            if (!sseData) continue;
            if (sseData.error) {
              const de = new Error(sseData.error.message || JSON.stringify(sseData.error));
              de.name = 'ServerError';
              throw de;
            }
            if (sseData.choices && sseData.choices[0] && sseData.choices[0].delta) {
              const delta = sseData.choices[0].delta;
              if (delta.reasoning_content) { noteReasoningStart(); reasoningContent += delta.reasoning_content; }
              if (delta.content !== undefined && delta.content !== null && delta.content !== '') {
                aiContent += delta.content;
                hideAgentProgress();
              }
              scheduleUpdateUI();
            }
          }
        }
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }

        if (!gotDone && buffer.trim() && buffer.trim().startsWith('data:') && !buffer.includes('[DONE]')) {
          try {
            const data = JSON.parse(buffer.slice(5).trim());
            if (data.choices && data.choices[0].delta) {
              const delta = data.choices[0].delta;
              if (delta.reasoning_content) { noteReasoningStart(); reasoningContent += delta.reasoning_content; }
              if (delta.content) aiContent += delta.content;
            }
          } catch(e) {}
        }
      }

      const MAX_AUTO_RETRY = 3;
      let attempt = 0;
      let streamError = null;
      while (true) {
        attempt++;
        streamError = null;
        try {
          await runOnce();
        } catch (e) {
          const en = (e && e.name) || '';
          if (en === 'AuthError' || en === 'ServerError' || en === 'IdleTimeout') {
            setRetryNotice(null);
            throw e;
          }
          if (en === 'AbortError') {
            setRetryNotice(null);
            if (idleTimedOut) {
              const ie = new Error('超过 ' + Math.round(AGENT_IDLE_TIMEOUT_MS / 1000) + ' 秒没有收到服务端任何数据，连接可能已中断，请重试');
              ie.name = 'IdleTimeout';
              throw ie;
            }
            throw e;
          }
          streamError = e;
        }
        if (gotDone) break;
        if (!streamError) streamError = new Error('连接意外中断（未收到结束标记）');
        if (agentMode) break;
        if (attempt > MAX_AUTO_RETRY) break;
        resetStreamUI();
        setRetryNotice('连接意外中断，正在自动重试（第 ' + attempt + ' 次）…');
        await new Promise(function (resolve) { setTimeout(resolve, 1200 * attempt); });
      }
      setRetryNotice(null);
      if (!gotDone) throw streamError;

      isCurrentlyStreaming = false;
      finishReasoning();
      // 没产生思考就整块移除，别留一个空的可展开胶囊占位
      if (!reasoningContent && rWrap && rWrap.parentNode) rWrap.parentNode.removeChild(rWrap);
      clearAgentProgress();

      if (aiContent) {
        tBox.innerHTML = safeHtml(aiContent);
      } else {
        // 只有思考、没有正文：给一句明确交代，避免 finally 把打字点误判成「连接中断」
        tBox.innerHTML = '<span style="color: var(--muted); font-size: 13px;">（本轮模型只输出了思考过程，没有给出答复，可以补充信息后重问）</span>';
      }
      bubble.__rawText = aiContent;   // 供「复制」取原始 Markdown
      if (isCurrentActiveSession() && isNearBottom) scrollArea.scrollTop = scrollArea.scrollHeight;

      // 自动朗读（若已在左下角开启且仍在当前会话）
      if (isCurrentActiveSession() && autoSpeak && aiContent && aiContent.trim()) {
        const sb = bubble.querySelector('.speak-btn');
        if (sb) toggleSpeak(sb, bubble);
      }
      
      if (sessions.indexOf(reqSession) !== -1) {
        const aiT = Date.now();
        reqSession.messages.push({
          role: 'assistant', content: aiContent, t: aiT,
          // 存进消息而不是只留在 DOM：切会话时 renderMessages 会整片重建，
          // 不落库的话徽标一刷新就没了。没有走专家路由时不写这个字段，保持旧数据形状。
          ...(agentPersonaTrace ? { personaTrace: agentPersonaTrace } : {}),
          // 明细一并落库，否则重绘/切会话后胶囊还在、点开却是空的
          ...(agentPersonaDetail ? { personaDetail: agentPersonaDetail } : {}),
          // v7.53.0：暂停的消息带 paused 标记，重绘后仍能显示「继续执行」按钮
          ...(sawAgentPaused ? { paused: true } : {}),
        });
        bubble.__time = aiT;
        ensureMessageActions(bubble);
        if (sawAgentPaused) attachContinueButton(bubble);
        saveSessions();
      }
      
    } catch (error) {
      if (!error) error = new Error('连接意外中断（未收到结束标记）');
      isCurrentlyStreaming = false;
      finishReasoning();
      clearAgentProgress();
      const tBox = bubble.querySelector('.message-text');

      if (error.name === 'AgentError') {
        tBox.innerHTML = '<span style="color: #ef4444; font-size: 14px; font-weight: 600;">' + escapeHtml(error.message) + '</span>';
        if (bubble.parentElement) bubble.parentElement.classList.add('error-msg');
        offerRetry(bubble, { regen: true });
      } else if (error.name === 'AbortError') {
        const interruptNote = '<br><br><span style="color: var(--text-secondary); font-size: 13px; font-weight: 500;">(🛑 生成已手动中止)</span>';
        tBox.innerHTML = safeHtml(aiContent || '已中止') + interruptNote;
        if (aiContent && sessions.indexOf(reqSession) !== -1) {
          const abortT = Date.now();
          reqSession.messages.push({ role: 'assistant', content: aiContent, t: abortT });
          bubble.__rawText = aiContent;
          bubble.__time = abortT;
          ensureMessageActions(bubble);
        }
      } else if (error.name === 'AuthError') {
        tBox.innerHTML = '<span style="color: var(--brand-color); font-size: 15px; font-weight: 600;">需要访问口令</span>' +
          '<div style="color: var(--text-secondary); font-size: 13px; margin-top: 8px; line-height: 1.6;">请在左下角「设置」中填写与服务端 ACCESS_PASSWORD 一致的口令，保存后重新发送。</div>';
        if (bubble.parentElement) bubble.parentElement.classList.add('error-msg');
        if (sessions.indexOf(reqSession) !== -1) reqSession.messages.pop();
        restoreSentAttachments();
        if (isCurrentActiveSession()) {
          userInput.value = text;
          userInput.dispatchEvent(new Event('input'));
        }
      } else {
        if (typeof checkHealth === 'function') checkHealth();
        if (aiContent || reasoningContent) {
          tBox.innerHTML = safeHtml(aiContent) + '<br><br><span style="color: #ef4444; font-size: 13px; font-weight: 500;">(⚠️ 网络连接中断，已保留当前生成的内容。错误: ' + escapeHtml(error.message) + ')</span>';
          if (sessions.indexOf(reqSession) !== -1) {
            const partT = Date.now();
            reqSession.messages.push({ role: 'assistant', content: aiContent, t: partT });
            bubble.__rawText = aiContent;
            bubble.__time = partT;
            ensureMessageActions(bubble);
          }
          if (rWrap && reasoningContent && rWrap.parentNode) rWrap.parentNode.removeChild(rWrap);
          offerRetry(bubble, { regen: true });
        } else {
          tBox.innerText = '通信断开: ' + error.message; 
          if (bubble.parentElement) bubble.parentElement.classList.add('error-msg');
          if (sessions.indexOf(reqSession) !== -1) reqSession.messages.pop(); 
          restoreSentAttachments();
          offerRetry(bubble, { text: text });
        }
      }
      saveSessions();
    } finally {
      isCurrentlyStreaming = false;
      try {
        clearAgentProgress();
        const tb = bubble.querySelector('.message-text');
        if (tb && tb.querySelector('.typing-indicator')) {
          tb.innerHTML = '<span style="color:#ef4444;font-size:14px;font-weight:600;">连接中断，未收到回复，请重试</span>';
          if (bubble.parentElement) bubble.parentElement.classList.add('error-msg');
          restoreSentAttachments();
          offerRetry(bubble, { text: text });
        }
      } catch (e) {}
      if (currentAbortController === localAbortController) {
        currentAbortController = null;
      }
      statusDot.classList.remove('generating'); 
      syncRegenButtons();
      
      sendBtn.classList.remove('stop-mode');
      sendBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-6 6 6-6 6 6"></path></svg>';
      
      updateSendButton();
      // 回复结束（正常完成 / 手动中止 / 出错都走这里）：
      // 桌面端仍聚焦输入框，方便连续追问；移动端主动收起软键盘并把视图贴回底部，
      // 否则刚生成的回答会被弹起的键盘遮住半屏。
      if (isCurrentActiveSession()) {
        if (isMobileViewport()) {
          collapseMobileKeyboard();
          if (isNearBottom) {
            setTimeout(function () {
              if (isCurrentActiveSession() && isNearBottom) scrollArea.scrollTop = scrollArea.scrollHeight;
            }, 320);
          }
        } else {
          userInput.focus();
        }
      }
    }
  }

  // 给失败的回复气泡挂一个「重试」按钮：
  //   { regen: true } —— 用户提问还在会话里（Agent 报错 / 已生成部分内容），走「重新生成」；
  //   { text: '...' } —— 用户提问已被回滚（连接中断且无内容），把原文填回输入框重新发送。
  // 点击后先移除旧错误气泡，避免界面上留下一条重复的失败记录。
  function offerRetry(bubble, opts) {
    if (!bubble || !bubble.parentNode) return;
    const row = bubble.parentElement;
    const old = bubble.querySelector('.retry-inline');
    if (old) old.remove();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'retry-inline';
    btn.innerHTML = REGEN_ICON + '<span>重试</span>';
    btn.addEventListener('click', function () {
      if (isCurrentlyStreaming || !isCurrentActiveSession()) return;
      if (row && row.parentNode) row.parentNode.removeChild(row);
      if (opts && opts.regen) {
        regenerate();
      } else if (opts && opts.text) {
        userInput.value = opts.text;
        userInput.dispatchEvent(new Event('input'));
        sendMessage();
      } else {
        regenerate();
      }
    });
    bubble.appendChild(btn);
  }

  sendBtn.addEventListener('click', () => {
    if (isCurrentlyStreaming && currentAbortController) {
      currentAbortController.abort(); 
    } else {
      sendMessage();
    }
  });

  userInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key !== 'Enter') return;
    // 发送方式可配置：默认 Enter 发送 / Shift+Enter 换行（与旧版一致，带 Ctrl/⌘ 也发送）；
    // 切到 ctrl 模式后只有 Ctrl(⌘)+Enter 发送，Enter 换行
    const wantSend = sendKeyMode === 'ctrl'
      ? (e.ctrlKey || e.metaKey)
      : !e.shiftKey;
    if (!wantSend) return;
    e.preventDefault();
    if (!isCurrentlyStreaming) sendMessage();
  });
  
`;
