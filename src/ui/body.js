// 页面骨架 HTML：侧栏、消息区、输入区、弹窗（_worker.js 原第 3373-3482 行，内嵌页面分片）
// 导出仍然是「一个模板字符串」；顶部 import 只用来取注册表里的数量，
// 不引入任何运行期逻辑，分片的定界符与转义约束（见 test/ui.test.mjs）保持不变。
// 能力数量从注册表派生：专家人格数与工具数都写在这儿，加角色/加工具时前端文案自动跟上，
// 不会再出现「后端 12 位、页面还写着 7 位」这种对不上的情况。
import { PERSONA_COUNT, personaCatalogText } from '../agent/personas.js';
import { AGENT_TOOL_COUNT } from '../agent/tools.js';

export default `</head>
<body>

<div class="offline-banner" id="offlineBanner" role="status" aria-live="polite">
  <svg class="spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>
  <span id="offlineText">网络已断开，正在尝试重连…</span>
</div>

<div class="sidebar-overlay" id="sidebarOverlay"></div>

<div class="settings-modal-overlay" id="settingsModal">
  <div class="settings-box" role="dialog" aria-modal="true" aria-labelledby="settingsTitle" tabindex="-1">
    <div class="settings-shell">
      <aside class="settings-nav" role="tablist" aria-label="设置分类" aria-orientation="vertical">
        <div class="settings-nav-title" id="settingsTitle">设置</div>
        <button type="button" class="settings-nav-item active" id="settingsTabGeneral" role="tab" data-settings-tab="general" aria-controls="settingsPaneGeneral" aria-selected="true">
          <span class="settings-nav-icon" aria-hidden="true">⚙️</span><span>通用</span>
        </button>
        <button type="button" class="settings-nav-item" id="settingsTabAppearance" role="tab" data-settings-tab="appearance" aria-controls="settingsPaneAppearance" aria-selected="false" tabindex="-1">
          <span class="settings-nav-icon" aria-hidden="true">🎨</span><span>外观</span>
        </button>
        <button type="button" class="settings-nav-item" id="settingsTabData" role="tab" data-settings-tab="data" aria-controls="settingsPaneData" aria-selected="false" tabindex="-1">
          <span class="settings-nav-icon" aria-hidden="true">💾</span><span>对话数据</span>
        </button>
        <button type="button" class="settings-nav-item" id="settingsTabAccess" role="tab" data-settings-tab="access" aria-controls="settingsPaneAccess" aria-selected="false" tabindex="-1">
          <span class="settings-nav-icon" aria-hidden="true">🔐</span><span>访问口令</span>
        </button>
        <button type="button" class="settings-nav-item" id="settingsTabWechat" role="tab" data-settings-tab="wechat" aria-controls="settingsPaneWechat" aria-selected="false" tabindex="-1">
          <span class="settings-nav-icon" aria-hidden="true">🟢</span><span>微信 ClawBot</span>
          <span id="wxOnlineBadge" class="settings-nav-badge" title="微信通道在线" style="display:none;"></span>
        </button>
      </aside>
      <div class="settings-content">
        <div class="settings-pane active" id="settingsPaneGeneral" role="tabpanel" aria-labelledby="settingsTabGeneral" data-settings-pane="general">
          <div class="settings-pane-head">
            <div class="settings-pane-title">通用</div>
            <div class="settings-pane-desc">新对话的默认模型与输入发送方式</div>
          </div>
          <div class="settings-field">
            <label class="settings-label" for="defaultModelSetting">新对话默认模型</label>
            <select id="defaultModelSetting" class="settings-select">
              {{MODEL_OPTIONS}}
            </select>
          </div>
          <div class="settings-field">
            <label class="settings-label" for="sendKeySetting">发送方式</label>
            <select id="sendKeySetting" class="settings-select">
              <option value="enter">Enter 发送，Shift + Enter 换行</option>
              <option value="ctrl">Ctrl / ⌘ + Enter 发送，Enter 换行</option>
            </select>
          </div>
        </div>
        <div class="settings-pane" id="settingsPaneAppearance" role="tabpanel" aria-labelledby="settingsTabAppearance" data-settings-pane="appearance">
          <div class="settings-pane-head">
            <div class="settings-pane-title">外观</div>
            <div class="settings-pane-desc">主题跟随系统或手动切换，立即生效</div>
          </div>
          <div class="settings-field">
            <label class="settings-label" for="themeSetting">外观主题</label>
            <select id="themeSetting" class="settings-select">
              <option value="auto">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </div>
        </div>
        <div class="settings-pane" id="settingsPaneData" role="tabpanel" aria-labelledby="settingsTabData" data-settings-pane="data">
          <div class="settings-pane-head">
            <div class="settings-pane-title">对话数据</div>
            <div class="settings-pane-desc">对话记录只保存在本机浏览器，不会上传；更换设备前可先导出备份</div>
          </div>
          <div class="settings-field">
            <div class="settings-label">导出 / 导入与清理</div>
            <div class="settings-btn-row">
              <button type="button" id="exportCurrentBtn" class="btn">导出当前对话 (.md)</button>
              <button type="button" id="exportAllBtn" class="btn">导出全部 (.json)</button>
              <button type="button" id="importSessionsBtn" class="btn">导入对话 (.json)</button>
              <input type="file" id="importSessionsInput" accept=".json,application/json" hidden>
              <button type="button" id="clearAllSessionsBtn" class="btn danger">清空本地对话</button>
            </div>
            <div class="settings-hint">「导出全部」生成的文件可用于备份或迁移到其它设备，「导入对话」会把它合并进本机会话列表（不会覆盖现有对话）；「清空本地对话」会删除本机保存的全部会话，建议先导出备份。</div>
          </div>
        </div>
        <div class="settings-pane" id="settingsPaneAccess" role="tabpanel" aria-labelledby="settingsTabAccess" data-settings-pane="access">
          <div class="settings-pane-head">
            <div class="settings-pane-title">访问口令</div>
            <div class="settings-pane-desc">仅在服务端配置了 ACCESS_PASSWORD 时需要填写</div>
          </div>
          <div class="settings-field">
            <label class="settings-label" for="accessTokenSetting">访问口令</label>
            <input type="password" id="accessTokenSetting" class="settings-input" placeholder="留空则不发送校验头" autocomplete="off">
            <div class="settings-hint">需与服务端 ACCESS_PASSWORD 一致。口令只保存在本机浏览器，不会上传。</div>
          </div>
        </div>
        <div class="settings-pane" id="settingsPaneWechat" role="tabpanel" aria-labelledby="settingsTabWechat" data-settings-pane="wechat">
          <div class="settings-pane-head">
            <div class="settings-pane-title">🟢 微信 ClawBot 通道</div>
            <div class="settings-pane-desc">扫码绑定、连接状态、消息同步与诊断（需先验证管理员密码）</div>
          </div>

          <!-- 第一步：密码验证门禁页（未通过密码验证前仅显示此页，不显示微信绑定页面） -->
          <div id="wxAuthStep">
            <div style="text-align:center;padding:6px 6px 12px;">
              <div style="font-size:32px;line-height:1;margin-bottom:8px;">🔒</div>
              <div style="font-size:14px;font-weight:600;margin-bottom:6px;">请先验证管理员密码</div>
              <div style="font-size:12px;color:var(--text-sub);line-height:1.6;">
                为防止公开网址被他人恶意扫码盗绑，必须先通过管理员密码（WX_ADMIN_SECRET 或 ACCESS_PASSWORD）验证后，才能进入微信绑定与管理页面。
              </div>
            </div>
            <div class="settings-field">
              <label class="settings-label" for="wxAdminTokenInput">🔑 管理员密码 (WX_ADMIN_SECRET 或 ACCESS_PASSWORD)</label>
              <input type="password" id="wxAdminTokenInput" class="settings-input" placeholder="请输入管理员密码（按回车或点击下方按钮验证）" autocomplete="off">
              <div id="wxAuthErrorBox" style="display:none;margin-top:8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:rgba(239,68,68,0.1);color:#ef4444;border:1px solid rgba(239,68,68,0.25);"></div>
            </div>
            <div class="settings-actions" style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;">
              <button type="button" id="wxVerifyAdminBtn" class="settings-btn" style="width:auto;padding:10px 20px;">🔓 验证并进入绑定页面</button>
            </div>
          </div>

          <!-- 第二步：密码验证通过后才出现的微信绑定与控制页面 -->
          <div id="wxMainStep" style="display:none;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;padding:6px 10px;border-radius:8px;background:var(--bg-soft);border:1px solid var(--border);font-size:12px;">
              <span style="color:#10b981;font-weight:600;">🔓 密码验证已通过</span>
              <button type="button" id="wxLockBtn" class="btn" style="padding:3px 8px;font-size:11px;">🔒 退出并重新锁定</button>
            </div>
            <div class="settings-field">
              <div id="wxStatusBox" style="font-size:13px;line-height:1.65;padding:10px 12px;border-radius:10px;background:var(--bg-soft);border:1px solid var(--border);">
                正在读取微信 ClawBot 通道绑定状态…
              </div>
            </div>
            <div class="settings-field" id="wxQrArea" style="display:none;text-align:center;">
              <div style="margin:6px 0 8px;font-size:13px;font-weight:600;" id="wxQrStatusText">请使用手机微信扫描下方二维码确认连接</div>
              <div id="wxQrLinkWrap" style="margin:8px auto;padding:12px;background:#fff;border-radius:12px;display:inline-block;border:1px solid var(--border);">
                <img id="wxQrImg" alt="微信 ClawBot 扫码绑定" style="width:190px;height:190px;display:block;" />
              </div>
              <div id="wxVerifyCodeArea" style="display:none;margin:8px auto;max-width:260px;">
                <div style="font-size:12px;margin-bottom:4px;color:var(--brand-color);">📱 手机微信要求输入数字配对码：</div>
                <div style="display:flex;gap:6px;">
                  <input type="text" id="wxVerifyCodeInput" class="settings-input" placeholder="输入手机上的配对码" style="flex:1;text-align:center;">
                  <button type="button" id="wxVerifyCodeBtn" class="btn">提交</button>
                </div>
              </div>
              <div style="margin-top:6px;font-size:12px;">
                <a id="wxQrDirectLink" href="#" target="_blank" rel="noopener noreferrer" style="color:var(--brand-color);text-decoration:underline;">或点击此处在新标签页打开官方扫码页</a>
              </div>
            </div>
            <div class="settings-field">
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" id="wxGetQrBtn" class="btn" style="flex:1;">📱 扫码绑定微信</button>
                <button type="button" id="wxPollNowBtn" class="btn" title="立即向微信 iLink 强制同步最新消息">🔄 立即同步</button>
                <button type="button" id="wxSyncChatBtn" class="btn" title="把手机微信里的对话同步到当前网页左侧会话列表">💬 同步对话到网页</button>
                <button type="button" id="wxLogoutBtn" class="btn danger" style="display:none;">解绑</button>
              </div>
            </div>
            <div class="settings-field" id="wxTestSendArea" style="display:none;margin-top:8px;">
              <label class="settings-label" for="wxTestMsgInput">📨 从网页主动发消息到手机微信（测试连通性）</label>
              <div style="display:flex;gap:8px;">
                <input type="text" id="wxTestMsgInput" class="settings-input" style="flex:1;" value="🎉 微信 ClawBot 通道连通成功！直接发「菜单」查看快捷口令，或发「画 一只太空猫」试试生图吧～">
                <button type="button" id="wxTestSendBtn" class="btn">发送测试</button>
              </div>
              <div class="settings-hint">注：首次扫码绑定后，请先在手机微信（我 → 设置 → 插件 → ClawBot）里给机器人发任意一句话（如「你好」）以激活对话令牌。</div>
            </div>
            <div class="settings-field" style="margin-top:10px;padding:10px 12px;border-radius:10px;background:var(--bg-soft);border:1px solid var(--border);font-size:12px;line-height:1.6;">
              <div style="font-weight:600;color:#10b981;">⚡ 全自动后台收发（像 Telegram 一样免配置外部监控）</div>
              <div style="color:var(--text-sub);margin-top:2px;">扫码绑定成功后，服务端会自动启动「自接力常驻长轮询引擎」；即使直接关掉当前网页，机器人也会在云端自动接力收发微信消息，无需手动添加任何外部监控。</div>
            </div>
            <div class="settings-field" id="wxKeepaliveBox" style="display:none;margin-top:10px;">
              <label class="settings-label" for="wxKeepaliveUrlInput">🔗 免开网页保活地址（可选）</label>
              <div style="display:flex;gap:8px;">
                <input type="text" id="wxKeepaliveUrlInput" class="settings-input" style="flex:1;font-size:11.5px;" readonly>
                <button type="button" id="wxCopyKeepaliveBtn" class="btn">复制</button>
              </div>
              <div class="settings-hint">把这个地址加到任意在线定时任务（如 cron-job.org）里每 10 分钟请求一次，即使没人打开网页，云端也会持续接力收发微信消息。</div>
            </div>
            <div class="settings-field" style="margin-top:10px;display:flex;align-items:flex-start;gap:8px;font-size:12.5px;line-height:1.5;">
              <input type="checkbox" id="wxLivePollToggle" style="width:15px;height:15px;margin-top:2px;flex:none;">
              <label for="wxLivePollToggle" style="cursor:pointer;">网页打开时保持实时轮询（关掉可省流量；后台仍由 Cron 定时接管）</label>
            </div>
            <div class="settings-field" id="wxDiagSection" style="display:none;margin-top:10px;">
              <label class="settings-label">📋 实时收发与诊断日志</label>
              <div id="wxDiagBox" style="font-size:12px;line-height:1.55;max-height:130px;overflow-y:auto;padding:8px 10px;border-radius:8px;background:var(--bg-soft);border:1px solid var(--border);font-family:monospace;white-space:pre-wrap;">暂无收发记录</div>
            </div>
          </div>
        </div>
        <div class="settings-actions settings-footer">
          <button id="closeSettingsBtn" class="settings-btn">保存并关闭</button>
        </div>
      </div>
    </div>
  </div>
</div>

<div class="settings-modal-overlay" id="kbModal">
  <div class="settings-box" role="dialog" aria-modal="true" aria-labelledby="kbTitle" tabindex="-1" style="max-width:600px;display:flex;flex-direction:column;">
    <h3 id="kbTitle">知识库 <span style="font-size:12px;font-weight:400;color:var(--muted);">只读</span></h3>
    <div id="kbListView" style="display:flex;flex-direction:column;min-height:0;flex:1;">
      <div class="kb-search-wrap">
        <input type="search" id="kbSearchInput" class="settings-input kb-search-input" placeholder="按标题或标签筛选文档…" aria-label="筛选知识库文档" autocomplete="off" spellcheck="false">
      </div>
      <div id="kbListBox" style="flex:1;overflow-y:auto;font-size:13px;line-height:1.6;min-height:110px;padding-right:4px;">正在读取知识库…</div>
    </div>
    <div id="kbPreviewView" style="display:none;flex-direction:column;min-height:0;flex:1;">
      <div class="kb-preview-head">
        <button type="button" id="kbPreviewBack" class="btn">← 返回列表</button>
        <div class="kb-preview-meta" id="kbPreviewMeta"></div>
        <button type="button" id="kbCopyBtn" class="btn" title="复制当前预览正文（Markdown）">复制正文</button>
      </div>
      <div id="kbPreviewBody" class="markdown-body kb-preview-body"></div>
    </div>
    <div class="settings-actions" style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px;">
      <button type="button" id="kbRefreshBtn" class="btn">🔄 刷新</button>
      <button type="button" id="kbCloseBtn" class="settings-btn" style="width:auto;padding:10px 20px;">关闭</button>
    </div>
  </div>
</div>

<div class="app-container">
  <div class="sidebar" id="sidebar">
    <div class="sidebar-header">
      <div class="brand">
        <span class="brand-dot">AI</span>
        <span class="brand-name">Cloudflare-Chat</span>
      </div>
      <button class="new-chat-btn" id="newChatBtn">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
        发起新对话
      </button>
    </div>
    <div class="session-label">最近对话</div>
    <div class="session-search-wrap">
      <svg class="session-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line></svg>
      <input type="search" id="sessionSearch" class="session-search" placeholder="搜索对话内容…" aria-label="搜索历史对话" autocomplete="off" spellcheck="false">
      <button type="button" id="sessionSearchClear" class="session-search-clear" title="清除搜索" aria-label="清除搜索" hidden>×</button>
    </div>
    <nav class="session-list" id="sessionList" aria-label="历史对话"></nav>
    <div class="session-empty" id="sessionEmpty" hidden>没有匹配的对话</div>
    <div class="sidebar-footer">
      <div class="side-tools">
        <button class="theme-toggle" id="settingsToggle" title="系统设置" style="position:relative;">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
          <span id="settingsOnlineBadge" style="display:none;position:absolute;top:4px;right:4px;width:8px;height:8px;border-radius:50%;background:#10b981;box-shadow:0 0 0 2px var(--bg-main);"></span>
        </button>
        <button class="theme-toggle" id="kbModalToggle" title="知识库文档（只读清单）">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
        </button>
        <button class="theme-toggle" id="ttsToggle" title="自动朗读回复">
          <svg id="ttsIcon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path></svg>
        </button>
        <button class="theme-toggle" id="installBtn" title="安装到桌面 / 主屏幕" hidden>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
        </button>
        <button class="theme-toggle" id="themeToggle" title="切换主题">
          <svg id="themeIcon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>
        </button>
      </div>
      <span class="side-version">v{{APP_VERSION}}</span>
    </div>
  </div>

  <div class="chat-area">
    <div class="header">
      <div class="header-inner">
        <button class="menu-toggle" id="menuToggle" aria-label="打开历史对话" aria-controls="sidebar" aria-expanded="false">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>
        </button>
        <div class="header-title">
          <div class="status-dot" id="statusDot"></div>
          <span id="headerTitle">AI 核心处理中枢</span>
        </div>
        <button class="header-new-chat" id="headerNewChatBtn" type="button" aria-label="发起新对话" title="发起新对话">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
        </button>
      </div>
    </div>

    <div class="messages-container" id="scrollArea">
      <div class="messages" id="messages"></div>
      <div class="empty-state" id="emptyState">
        <div class="welcome-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3 2.8 6.2L21 12l-6.2 2.8L12 21l-2.8-6.2L3 12l6.2-2.8Z"></path><path d="m20 2 .6 1.4L22 4l-1.4.6L20 6l-.6-1.4L18 4l1.4-.6Z"></path></svg>
        </div>
        <h2>今天，有什么新想法？</h2>
        <p>把问题交给我，把灵感变成可能。</p>
        <div class="suggestion-grid" id="suggestionGrid">
          <button class="suggestion-chip" type="button" data-prompt="帮我写一封得体的商务邮件">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path><polyline points="22,6 12,13 2,6"></polyline></svg>
            <span class="suggestion-copy"><strong>写作与表达</strong><small>写一封得体的商务邮件</small></span>
          </button>
          <button class="suggestion-chip" type="button" data-prompt="用通俗的语言给我解释一个技术概念">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"></path><path d="M10 22h4"></path><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.4 1 2.3h6c0-.9.4-1.8 1-2.3A7 7 0 0 0 12 2z"></path></svg>
            <span class="suggestion-copy"><strong>学习与理解</strong><small>用简单的语言解释技术</small></span>
          </button>
          <button class="suggestion-chip" type="button" data-prompt="搜索并总结最近的科技新闻">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
            <span class="suggestion-copy"><strong>搜索与发现</strong><small>了解最近的科技新闻</small></span>
          </button>
          <button class="suggestion-chip" type="button" data-prompt="帮我规划一个周末出行方案">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
            <span class="suggestion-copy"><strong>规划与生活</strong><small>安排一个轻松的周末</small></span>
          </button>
        </div>
        <p class="welcome-capabilities">${AGENT_TOOL_COUNT} 项工具 · ${PERSONA_COUNT} 位专家人格 · 知识库 · Telegram / 微信</p>
      </div>
      <button class="scroll-bottom-btn" id="scrollBottomBtn" title="回到底部" aria-label="回到底部">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
      </button>
    </div>

    <div class="input-wrapper">
      <div class="input-box" id="inputBox">
        <div class="attach-bar" id="attachBar" hidden></div>
        <div class="input-top">
          <textarea id="userInput" placeholder="发送消息，开始探索…（可粘贴图片或拖入文件）" aria-label="消息内容" rows="1"></textarea>
          <button class="send-btn" id="sendBtn" aria-label="发送消息" title="发送消息" aria-disabled="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m-6 6 6-6 6 6"></path></svg>
          </button>
        </div>

        <div class="input-bottom">
          <div class="input-left-tools">
            <button type="button" class="input-icon-btn" id="attachBtn" title="添加图片或文本文件（也支持粘贴图片 / 拖入文件）" aria-label="添加图片或文本文件">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l8.57-8.57a4 4 0 0 1 5.66 5.66l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"></path></svg>
            </button>
            <button type="button" class="input-icon-btn" id="voiceBtn" title="语音输入" aria-label="语音输入" hidden>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"></rect><path d="M5 10a7 7 0 0 0 14 0"></path><line x1="12" y1="19" x2="12" y2="22"></line><line x1="8" y1="22" x2="16" y2="22"></line></svg>
            </button>
            <div class="model-selector-container">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--brand-color)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none;"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>
              <span class="model-display-text" id="modelDisplayText">加载中...</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity:0.6; pointer-events:none;"><polyline points="6 9 12 15 18 9"></polyline></svg>
              <select class="model-select" id="modelSelect" aria-label="对话模型">
                {{MODEL_OPTIONS}}
              </select>
            </div>
          </div>
          <button class="agent-toggle" id="agentToggle" title="Agent 模式：自主规划并调用 ${AGENT_TOOL_COUNT} 项工具（🔍 搜索 / 📄 网页 / 🌐 维基 / 🐙 GitHub / 🎓 论文 / 🔥 热榜 / 💱 汇率 / 🧮 计算 / 📏 换算 / 🔤 编码 / 🖧 网络 / 🌤 天气 / 🕐 时间），内置 ${PERSONA_COUNT} 位专家（${personaCatalogText('/')}）按提问自动匹配；回答优先查知识库文档；知识库在本端只读，保存文档/记住信息请通过 Telegram 或微信 ClawBot 机器人">🤖 Agent</button>
        </div>
      </div>
      <input type="file" id="attachInput" multiple accept="image/png,image/jpeg,image/webp,image/gif,image/bmp,.txt,.md,.markdown,.csv,.tsv,.json,.log,.yml,.yaml,.xml,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.java,.go,.rs,.c,.cpp,.h,.hpp,.cs,.php,.rb,.sh,.bash,.zsh,.sql,.html,.htm,.css,.scss,.vue,.svelte,.toml,.ini,.conf" hidden>
      <div class="disclaimer">AI 生成的内容可能不准确，请核实重要信息。</div>
    </div>
  </div>
</div>

<div class="image-lightbox" id="imageLightbox" hidden role="dialog" aria-modal="true" aria-label="图片预览">
  <img id="imageLightboxImg" alt="图片预览">
  <button type="button" class="image-lightbox-close" id="imageLightboxClose" aria-label="关闭图片预览">×</button>
</div>

`;
