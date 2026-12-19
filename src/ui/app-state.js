// 会话本地存储、DOM 引用、主题、模型与 Agent 开关（_worker.js 原第 3800-3962 行，内嵌页面分片；只允许字符串导出）
export default `  // 会话本地存储：v6.1 起改用 cfchat_sessions；旧 key（nvidia_ai_sessions）的数据自动迁移
  const STORAGE_KEY = 'cfchat_sessions';
  const LEGACY_STORAGE_KEY = 'nvidia_ai_sessions';
  const MAX_SEND_MSGS = 60;   // 每次请求最多带最近 60 条消息，避免超长会话撑爆请求体
  const MAX_STORE_MSGS = 200; // 每个会话本地最多保留 200 条，超限从最旧开始丢弃
  const MAX_SESSIONS = 50;    // v6.8.9：会话数上限，超出裁掉最旧的，防止 localStorage 被塞爆
  // >>> session-normalize（v7.53.0）
  // 本地会话数据归一化：旧数据 / 被外部改坏的数据不让渲染直接崩掉（缺 messages 会抛 TypeError）。
  // 纯函数，不依赖 DOM / localStorage，可单测。
  function normalizeSessionList(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = {};
    for (let i = 0; i < raw.length && out.length < 50; i++) {
      const s = raw[i];
      if (!s || typeof s !== 'object') continue;
      let id = typeof s.id === 'string' ? s.id : '';
      if (!id || seen[id]) {
        id = 'session_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      }
      seen[id] = true;
      const msgs = [];
      const rawMsgs = Array.isArray(s.messages) ? s.messages : [];
      for (let j = 0; j < rawMsgs.length && msgs.length < 200; j++) {
        const m = rawMsgs[j];
        if (!m || typeof m !== 'object') continue;
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        const content = typeof m.content === 'string' ? m.content : '';
        if (!content) continue;
        const item = { role: m.role, content: content };
        if (typeof m.t === 'number' && isFinite(m.t)) item.t = m.t;
        if (m.role === 'assistant' && typeof m.personaTrace === 'string' && m.personaTrace) item.personaTrace = m.personaTrace;
        if (m.role === 'assistant' && m.personaDetail && typeof m.personaDetail === 'object') item.personaDetail = m.personaDetail;
        msgs.push(item);
      }
      const title = (typeof s.title === 'string' && s.title.trim() ? s.title.trim() : '新对话').slice(0, 60);
      const session = { id: id, title: title, messages: msgs };
      if (typeof s.model === 'string' && s.model) session.model = s.model;
      out.push(session);
    }
    return out;
  }
  // <<< session-normalize

  function loadSessions() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
      if (raw) return normalizeSessionList(JSON.parse(raw));
    } catch (e) {}
    return [];
  }
  let sessions = loadSessions();
  try {
    if (!localStorage.getItem(STORAGE_KEY) && localStorage.getItem(LEGACY_STORAGE_KEY)) {
      localStorage.setItem(STORAGE_KEY, localStorage.getItem(LEGACY_STORAGE_KEY));
    }
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch (e) {}
  let currentSessionId = null;
  // 侧栏会话搜索关键词（按标题与消息正文过滤，纯本地过滤不请求服务端）
  let sessionQuery = '';

  // 发送方式：enter = Enter 发送 / Shift+Enter 换行；ctrl = Ctrl(⌘)+Enter 发送 / Enter 换行
  const SEND_KEY_KEY = 'cfchat_send_key';
  let sendKeyMode = localStorage.getItem(SEND_KEY_KEY) === 'ctrl' ? 'ctrl' : 'enter';

  // v6.9.5：切换 / 新建 / 删除当前会话前若正在流式输出，先主动中止旧流，防止跨会话串写。
  // v7.53.0：立即释放全局流式标志，新会话可以马上发送；旧流的收尾会通过 currentAbortController
  // 比对识别自己已过期，不再重置新会话的状态点与发送按钮。
  function abortActiveStream() {
    if (isCurrentlyStreaming && currentAbortController) {
      isCurrentlyStreaming = false;
      try { currentAbortController.abort(); } catch (e) {}
    }
  }

  // /api/chat 访问口令：存在本机浏览器，随请求以 X-Access-Token 头发出
  const ACCESS_TOKEN_KEY = 'access_token';
  let accessToken = localStorage.getItem(ACCESS_TOKEN_KEY) || '';

  const messagesDiv = document.getElementById('messages');
  const emptyState = document.getElementById('emptyState');
  const scrollArea = document.getElementById('scrollArea');
  const scrollBottomBtn = document.getElementById('scrollBottomBtn');
  const userInput = document.getElementById('userInput');
  const sendBtn = document.getElementById('sendBtn');
  const sessionListDiv = document.getElementById('sessionList');
  const modelSelect = document.getElementById('modelSelect');
  const headerTitle = document.getElementById('headerTitle');
  const modelDisplayText = document.getElementById('modelDisplayText');
  const statusDot = document.getElementById('statusDot');
  
  const sidebar = document.getElementById('sidebar');
  const menuToggle = document.getElementById('menuToggle');
  const sidebarOverlay = document.getElementById('sidebarOverlay');
  
  const themeToggle = document.getElementById('themeToggle');
  const themeIcon = document.getElementById('themeIcon');
  // 主题三态：auto（跟随系统）/ light / dark。旧版本只存 light|dark，读取时原样兼容。
  const THEME_KEY = 'theme';
  const THEME_ORDER = ['auto', 'light', 'dark'];
  const THEME_ICONS = {
    light: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>',
    dark: '<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>',
    auto: '<rect x="2" y="3" width="20" height="14" rx="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line>'
  };
  const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
  function normalizeThemeMode(v) {
    return (v === 'light' || v === 'dark' || v === 'auto') ? v : 'auto';
  }
  function resolveThemeMode(mode) {
    return mode === 'auto' ? (themeMedia.matches ? 'dark' : 'light') : mode;
  }
  function themeModeLabel(mode) {
    return mode === 'auto' ? '跟随系统' : (mode === 'dark' ? '深色' : '浅色');
  }
  let currentTheme = normalizeThemeMode(localStorage.getItem(THEME_KEY));
  applyTheme(currentTheme);

  themeToggle.addEventListener('click', () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length];
    setThemeMode(next);
  });

  function setThemeMode(mode) {
    currentTheme = normalizeThemeMode(mode);
    try { localStorage.setItem(THEME_KEY, currentTheme); } catch (e) {}
    applyTheme(currentTheme);
  }

  function applyTheme(mode) {
    // v6.9.0：切换主题时短暂开启全局色彩过渡，深浅色切换更顺滑
    const resolved = resolveThemeMode(mode);
    document.body.classList.add('theme-anim');
    if (resolved === 'dark') {
      document.body.setAttribute('data-theme', 'dark');
    } else {
      document.body.removeAttribute('data-theme');
    }
    if (themeIcon) themeIcon.innerHTML = THEME_ICONS[mode] || THEME_ICONS.auto;
    const label = themeModeLabel(mode);
    if (themeToggle) {
      themeToggle.title = '主题：' + label + '（点击切换）';
      themeToggle.setAttribute('aria-label', '主题：' + label + '，点击切换');
    }
    const themeSettingEl = document.getElementById('themeSetting');
    if (themeSettingEl && themeSettingEl.value !== mode) themeSettingEl.value = mode;
    setTimeout(function () { document.body.classList.remove('theme-anim'); }, 400);
  }

  // 跟随系统时，系统深浅色变化立即生效（不需要刷新页面）
  if (themeMedia && themeMedia.addEventListener) {
    themeMedia.addEventListener('change', function () {
      if (currentTheme === 'auto') applyTheme('auto');
    });
  }

  function updateSendButton() {
    const canSend = userInput.value.trim().length > 0;
    sendBtn.classList.toggle('active', canSend && !isCurrentlyStreaming);
    sendBtn.setAttribute('aria-disabled', String(!canSend && !isCurrentlyStreaming));
    const label = isCurrentlyStreaming ? '停止生成' : '发送消息';
    sendBtn.setAttribute('aria-label', label);
    sendBtn.title = label;
  }

  userInput.addEventListener('input', function() {
    this.style.height = 'auto';
    this.style.height = Math.min(this.scrollHeight, 190) + 'px';
    updateSendButton();
  });

  // 移动端判定：窄屏或触屏主指针（手机、平板）都算移动端。
  // 仅用于决定回复结束后「聚焦输入框继续打字」还是「收起软键盘先看回答」。
  function isMobileViewport() {
    try {
      if (window.innerWidth <= 768) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (e) {}
    return false;
  }

  // 收起移动端软键盘：只在输入框本身仍持有焦点时才 blur，
  // 不抢设置弹窗等其它输入控件的焦点；桌面端不做任何事。
  function collapseMobileKeyboard() {
    if (!isMobileViewport()) return false;
    try {
      if (document.activeElement === userInput) userInput.blur();
    } catch (e) {}
    return true;
  }

  // 移动端键盘适配：iOS Safari 弹出软键盘时只缩小 visualViewport，100dvh 不变，
  // 输入框会被键盘遮住。把真实可视高度写进 --app-height，布局随键盘实时伸缩。
  function syncAppHeight() {
    try {
      const vv = window.visualViewport;
      const h = (vv && vv.height) || window.innerHeight;
      if (h > 0) document.documentElement.style.setProperty('--app-height', Math.round(h) + 'px');
    } catch (e) {}
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncAppHeight);
  }
  window.addEventListener('resize', syncAppHeight);
  window.addEventListener('orientationchange', syncAppHeight);
  syncAppHeight();

  function init() {
    updateHeaderDisplay();
    if (sessions.length === 0) createNewSession();
    else switchSession(sessions[0].id);
    renderSessionList();
  }

  let storageWarned = false;
  function saveSessions() {
    for (var i = 0; i < sessions.length; i++) {
      var msgs = sessions[i].messages;
      if (msgs && msgs.length > MAX_STORE_MSGS) {
        sessions[i].messages = msgs.slice(msgs.length - MAX_STORE_MSGS);
      }
    }
    // v7.53.0：localStorage 配额不足时旧版静默失败（用户以为存上了，刷新全没）。
    // 现在先丢最旧的会话（尽量不丢当前会话），只剩一个会话时裁掉它最早的消息再重试；
    // 仍失败才提示用户导出备份后清理。
    for (var attempt = 0; attempt < 8; attempt++) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(sessions));
        return true;
      } catch (e) {
        if (sessions.length > 1) {
          var dropIdx = sessions.length - 1;
          if (sessions[dropIdx] && sessions[dropIdx].id === currentSessionId) dropIdx -= 1;
          if (dropIdx >= 0) sessions.splice(dropIdx, 1);
          try { renderSessionList(); } catch (err) {}
        } else if (sessions.length === 1 && sessions[0].messages && sessions[0].messages.length > 20) {
          sessions[0].messages = sessions[0].messages.slice(-20);
        } else {
          break;
        }
      }
    }
    if (!storageWarned) {
      storageWarned = true;
      try { showToast('本地存储空间不足，部分历史对话未能保存，请导出备份后清理', { danger: true, duration: 4200 }); } catch (e) {}
    }
    return false;
  }

  // v7.53.0：多标签页同步。另一个标签页写入会话后，本页在非流式状态下重新载入并重绘，
  // 避免两个标签页各存一份旧列表、后保存的把先保存的覆盖掉。
  window.addEventListener('storage', function (ev) {
    if (ev.key !== STORAGE_KEY && ev.key !== LEGACY_STORAGE_KEY) return;
    if (isCurrentlyStreaming) return;
    var next = loadSessions();
    if (!next.length) {
      sessions = [];
      createNewSession();
      return;
    }
    sessions = next;
    if (!sessions.some(function (s) { return s.id === currentSessionId; })) {
      currentSessionId = sessions[0].id;
    }
    renderSessionList();
    switchSession(currentSessionId);
  });

  function setSidebarOpen(open) {
    sidebar.classList.toggle('open', open);
    sidebarOverlay.classList.toggle('active', open);
    menuToggle.setAttribute('aria-expanded', String(open));
    menuToggle.setAttribute('aria-label', open ? '收起历史对话' : '打开历史对话');
  }
  menuToggle.addEventListener('click', () => setSidebarOpen(!sidebar.classList.contains('open')));
  sidebarOverlay.addEventListener('click', () => setSidebarOpen(false));
  const headerNewChatBtn = document.getElementById('headerNewChatBtn');
  if (headerNewChatBtn) headerNewChatBtn.addEventListener('click', () => createNewSession());
  window.matchMedia('(max-width: 768px)').addEventListener('change', () => setSidebarOpen(false));
  document.addEventListener('keydown', (e) => {
    const modalOpen = !!document.querySelector('.settings-modal-overlay.active, .modal-mask');
    if (e.key === 'Escape') {
      if (!modalOpen && sidebar.classList.contains('open')) {
        setSidebarOpen(false);
        menuToggle.focus();
        return;
      }
      // 生成中且没有弹窗时，Esc 直接中止本轮生成（与点击停止按钮等价）
      if (!modalOpen && isCurrentlyStreaming && currentAbortController) {
        try { currentAbortController.abort(); } catch (err) {}
      }
    }
    // Ctrl / ⌘ + K：聚焦侧栏搜索框（移动端先展开侧栏）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K') && !modalOpen) {
      e.preventDefault();
      if (window.innerWidth <= 768) setSidebarOpen(true);
      if (sessionSearchInput) {
        sessionSearchInput.focus();
        try { sessionSearchInput.select(); } catch (err) {}
      }
    }
    // 「/」快速聚焦输入框（不在输入控件内、无修饰键、无弹窗时生效）
    if (e.key === '/' && !modalOpen && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const ae = document.activeElement;
      const tag = ae && ae.tagName ? ae.tagName.toLowerCase() : '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !(ae && ae.isContentEditable)) {
        e.preventDefault();
        userInput.focus();
      }
    }
  });

  // ===== 侧栏会话搜索：按标题与消息内容实时过滤 =====
  const sessionSearchInput = document.getElementById('sessionSearch');
  const sessionSearchClear = document.getElementById('sessionSearchClear');
  function setSessionQuery(q) {
    sessionQuery = String(q || '');
    if (sessionSearchInput && sessionSearchInput.value !== sessionQuery) sessionSearchInput.value = sessionQuery;
    if (sessionSearchClear) sessionSearchClear.hidden = !sessionQuery;
    renderSessionList();
  }
  if (sessionSearchInput) {
    sessionSearchInput.addEventListener('input', function () {
      sessionQuery = this.value || '';
      if (sessionSearchClear) sessionSearchClear.hidden = !sessionQuery;
      renderSessionList();
    });
    sessionSearchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && sessionQuery) {
        e.preventDefault();
        e.stopPropagation();
        setSessionQuery('');
      }
    });
  }
  if (sessionSearchClear) {
    sessionSearchClear.addEventListener('click', function () {
      setSessionQuery('');
      if (sessionSearchInput) sessionSearchInput.focus();
    });
  }

  // ===== v6.9.0 交互增强 =====
  // 智能滚动：记录用户是否停在底部附近。向上翻历史时流式输出不再拽走滚动位置，
  // 同时浮现「回到底部」按钮；发送 / 切换会话时复位为贴底。
  let isNearBottom = true;
  function updateScrollState() {
    const d = scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight;
    const near = d < 120;
    if (near !== isNearBottom) {
      isNearBottom = near;
      if (scrollBottomBtn) scrollBottomBtn.classList.toggle('show', !near);
    }
  }
  scrollArea.addEventListener('scroll', updateScrollState, { passive: true });
  if (scrollBottomBtn) {
    scrollBottomBtn.addEventListener('click', () => {
      scrollArea.scrollTop = scrollArea.scrollHeight;
    });
  }

  // 空状态示例卡片：点击把提示语填进输入框（不直接发送，留出修改余地）
  document.querySelectorAll('.suggestion-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      userInput.value = chip.dataset.prompt || '';
      userInput.dispatchEvent(new Event('input'));
      userInput.focus();
    });
  });

  function updateHeaderDisplay() {
    if (modelSelect) {
      const selectedText = modelSelect.options[modelSelect.selectedIndex]?.text || 'AI 核心处理中枢';
      headerTitle.innerText = selectedText;
      if (modelDisplayText) modelDisplayText.innerText = selectedText;
    }
  }

  function createNewSession() {
    abortActiveStream();
    // 新建对话时清空搜索过滤，避免新会话被当前关键词藏起来
    if (sessionQuery) {
      sessionQuery = '';
      if (sessionSearchInput) sessionSearchInput.value = '';
      if (sessionSearchClear) sessionSearchClear.hidden = true;
    }
    // v6.8.9：加随机后缀保证会话 id 不可预测（历史遗留：曾用纯时间戳 id）
    const newId = 'session_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    const savedDefaultModel = localStorage.getItem('default_model');
    const fallbackModel = modelSelect.options.length > 0 ? modelSelect.options[0].value : "";
    const targetModel = savedDefaultModel || fallbackModel;

    sessions.unshift({ id: newId, title: '新对话', messages: [], model: targetModel });
    if (sessions.length > MAX_SESSIONS) sessions.length = MAX_SESSIONS;
    saveSessions();
    switchSession(newId);
    renderSessionList();
    if(window.innerWidth <= 768) setSidebarOpen(false);
  }

  function switchSession(id) {
    if (currentSessionId && currentSessionId !== id) {
      abortActiveStream();
    }
    stopSpeaking();
    currentSessionId = id;
    // 切换会话默认落在最新消息处，并收起「回到底部」按钮
    isNearBottom = true;
    if (scrollBottomBtn) scrollBottomBtn.classList.remove('show');
    const currentSession = sessions.find(s => s.id === id);
    if (currentSession && currentSession.model) {
      const opts = Array.from(modelSelect.options);
      let match = opts.find(opt => opt.value === currentSession.model);
      if (!match) {
        // 兼容旧版会话里存的裸模型名：同一模型被多个通道复用时，
        // 选择键会变成 "id:name" 或 "id:name#2"，这里按 id 再匹配一次，避免静默切回第一个模型
        const bare = String(currentSession.model).split('#')[0].split(':')[0];
        match = opts.find(opt => opt.value.split('#')[0].split(':')[0] === bare);
      }
      if (match) {
        modelSelect.value = match.value;
        if (currentSession.model !== match.value) {
          currentSession.model = match.value;
          saveSessions();
        }
      } else {
        modelSelect.selectedIndex = 0;
        currentSession.model = modelSelect.value;
        saveSessions();
      }
    } else if (modelSelect.options.length > 0) {
      modelSelect.selectedIndex = 0;
    }
    updateHeaderDisplay();
    renderMessages();
    renderSessionList();
    if(window.innerWidth <= 768) { setSidebarOpen(false); userInput.blur(); }
  }

  function onModelChange() {
    const currentSession = sessions.find(s => s.id === currentSessionId);
    if(currentSession) {
      currentSession.model = modelSelect.value;
      saveSessions();
    }
    updateHeaderDisplay();
  }
  modelSelect.addEventListener('change', onModelChange);
  modelSelect.addEventListener('input', onModelChange);

  // v6.6.0: Web 端 Agent 模式开关（默认开启，优先检索知识库文档）
  const agentToggle = document.getElementById('agentToggle');
  let agentMode = localStorage.getItem('cfchat_agent_mode') !== '0';
  function renderAgentToggle() {
    if (!agentToggle) return;
    agentToggle.classList.toggle('active', agentMode);
    agentToggle.textContent = agentMode ? 'Agent 开启' : 'Agent 关闭';
    agentToggle.setAttribute('aria-pressed', String(agentMode));
    agentToggle.title = agentMode
      ? 'Agent 模式已开启：自主规划并调用工具（🔍 搜索 / 📄 网页 / 🧮 计算 / 🌤 天气 / 🕐 时间），回答优先查知识库文档；知识库在本端只读，保存文档/记住信息请通过 Telegram 机器人。点击关闭。'
      : 'Agent 模式已关闭：普通对话，不调用工具。点击开启。';
  }
  if (agentToggle) {
    agentToggle.addEventListener('click', () => {
      agentMode = !agentMode;
      try { localStorage.setItem('cfchat_agent_mode', agentMode ? '1' : '0'); } catch (e) {}
      renderAgentToggle();
    });
    renderAgentToggle();
  }

`;
