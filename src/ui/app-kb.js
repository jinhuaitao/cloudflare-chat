// 网页端「📚 知识库」只读面板
//
// 为什么需要它：知识库文档全部落在 R2 的 kb/docs/ 下，写入入口只有 Telegram 与微信 ClawBot。
// 网页端此前既不能写、也没有任何查看入口，用户只能靠 Agent 在对话里"说"库里有几篇 ——
// 一旦模型答错（或压根没存进去），用户无从核对，于是就有了"提示已保存、知识库里却没有"。
// 这里给一个只读清单：标题 / 大小 / 时间 / 标签，数据来自 GET /api/kb/list，
// 服务端会顺带核对索引与实际文件，所以它显示的就是 R2 里真实存在的文档。
// v7.48.0：支持按标题/标签筛选，点击任意文档通过 GET /api/kb/doc 只读预览正文（Markdown 渲染）。
export default `  // ===== 知识库只读面板（📚） =====
  const kbModal = document.getElementById('kbModal');
  const kbModalToggle = document.getElementById('kbModalToggle');
  const kbCloseBtn = document.getElementById('kbCloseBtn');
  const kbRefreshBtn = document.getElementById('kbRefreshBtn');
  const kbListBox = document.getElementById('kbListBox');
  const kbListView = document.getElementById('kbListView');
  const kbPreviewView = document.getElementById('kbPreviewView');
  const kbPreviewBack = document.getElementById('kbPreviewBack');
  const kbPreviewMeta = document.getElementById('kbPreviewMeta');
  const kbPreviewBody = document.getElementById('kbPreviewBody');
  const kbSearchInput = document.getElementById('kbSearchInput');

  let kbDocs = [];
  let kbTotalCount = 0;
  let kbRepaired = 0;
  let kbQuery = '';
  let kbPreviewOpen = false;
  let kbPreviewSeq = 0;
  let kbPreviewTitle = '';

  function kbFmtBytes(b) {
    const n = Number(b) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function kbFmtDay(s) {
    if (!s) return '';
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + mm + '-' + dd;
  }

  function kbRenderNote(msg, color) {
    const box = document.createElement('div');
    box.style.cssText = 'margin-top:8px;font-size:11.5px;line-height:1.6;color:' + (color || 'var(--muted)') + ';';
    box.textContent = msg;
    kbListBox.appendChild(box);
  }

  function kbRenderMsg(msg) {
    kbListBox.innerHTML = '';
    const p = document.createElement('div');
    p.style.cssText = 'color:var(--text-2);';
    p.textContent = msg;
    kbListBox.appendChild(p);
  }

  function kbRenderRow(doc, idx) {
    const row = document.createElement('div');
    row.className = 'kb-doc clickable';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.title = '点击预览《' + doc.title + '》';

    const title = document.createElement('div');
    title.className = 'kb-doc-title';
    title.textContent = (idx + 1) + '. ' + doc.title;
    row.appendChild(title);

    const bits = [kbFmtBytes(doc.size)];
    const day = kbFmtDay(doc.updated_at);
    if (day) bits.push(day);
    if (doc.chars) bits.push(doc.chars + ' 字符');
    const meta = document.createElement('div');
    meta.className = 'kb-doc-meta';
    meta.textContent = bits.join(' · ');
    row.appendChild(meta);

    if (doc.tags && doc.tags.length) {
      const tag = document.createElement('div');
      tag.className = 'kb-doc-tags';
      tag.textContent = '🏷 ' + doc.tags.join('、');
      row.appendChild(tag);
    }
    row.addEventListener('click', function () { kbOpenPreview(doc); });
    row.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        kbOpenPreview(doc);
      }
    });
    return row;
  }

  function kbRenderDocs() {
    if (!kbListBox) return;
    kbListBox.innerHTML = '';
    const q = kbQuery.trim().toLowerCase();
    let docs = kbDocs;
    if (q) {
      docs = kbDocs.filter(function (d) {
        if (String(d.title || '').toLowerCase().indexOf(q) !== -1) return true;
        if (String(d.file || '').toLowerCase().indexOf(q) !== -1) return true;
        if (Array.isArray(d.tags)) {
          for (let i = 0; i < d.tags.length; i++) {
            if (String(d.tags[i]).toLowerCase().indexOf(q) !== -1) return true;
          }
        }
        return false;
      });
    }
    if (!docs.length) {
      kbRenderMsg(q
        ? '没有匹配「' + kbQuery.trim() + '」的文档，换个更短的关键词试试。'
        : '知识库当前为空。在 Telegram 或微信 ClawBot 里上传文件（附言「存进知识库」）或发送 /savekb 即可入库，存完点「刷新」即可在这里看到。');
      return;
    }
    const head = document.createElement('div');
    head.className = 'kb-list-heading';
    head.textContent = q
      ? '匹配 ' + docs.length + ' / ' + kbDocs.length + ' 篇'
      : ('共 ' + kbTotalCount + ' 篇' + (kbDocs.length < kbTotalCount ? '（按更新时间显示最近 ' + kbDocs.length + ' 篇）' : ''));
    kbListBox.appendChild(head);
    docs.forEach(function (d, i) { kbListBox.appendChild(kbRenderRow(d, i)); });
    if (kbRepaired > 0) {
      kbRenderNote('🔧 索引与实际文件不一致，已按文件自动修复，补回 ' + kbRepaired + ' 篇此前未列出的文档。', '#b45309');
    }
    kbRenderNote('💡 网页端只读。点击任意文档可预览正文；需要让 AI 精读或检索时，直接在对话里问「读一下《标题》」。');
  }

  async function kbLoadList() {
    if (!kbListBox) return;
    kbRenderMsg('正在读取知识库…');
    const headers = {};
    if (accessToken) headers['X-Access-Token'] = accessToken;
    try {
      const res = await fetch('/api/kb/list', { headers: headers, cache: 'no-store' });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data || data.ok !== true) {
        kbRenderMsg('⚠️ 读取知识库失败：' + ((data && data.error) || ('HTTP ' + res.status)));
        return;
      }
      if (data.r2Bound === false) {
        kbRenderMsg('⚠️ 服务端未绑定 R2 存储桶，知识库无法持久化。请在 Cloudflare 控制台绑定 R2 后重新部署。');
        return;
      }
      kbDocs = Array.isArray(data.docs) ? data.docs : [];
      kbTotalCount = Number(data.count) || kbDocs.length;
      kbRepaired = Number(data.repaired) || 0;
      kbRenderDocs();
    } catch (e) {
      kbRenderMsg('⚠️ 读取知识库失败：' + (e && e.message ? e.message : String(e)));
    }
  }

  // ===== 只读预览正文：点击列表里的文档 → GET /api/kb/doc → Markdown 渲染 =====
  function kbClosePreview() {
    kbPreviewSeq += 1;
    kbPreviewOpen = false;
    kbPreviewTitle = '';
    if (kbPreviewView) kbPreviewView.style.display = 'none';
    if (kbListView) kbListView.style.display = 'flex';
    if (kbPreviewBody) kbPreviewBody.innerHTML = '';
    if (kbPreviewMeta) kbPreviewMeta.textContent = '';
  }

  async function kbOpenPreview(doc) {
    if (!kbPreviewView || !kbListView) return;
    // v7.53.0：每次打开递增序号，快速切换文档 / 返回列表时旧请求的结果直接丢弃，避免串内容
    const seq = ++kbPreviewSeq;
    kbPreviewOpen = true;
    kbPreviewTitle = String(doc.title || '');
    kbListView.style.display = 'none';
    kbPreviewView.style.display = 'flex';
    if (kbPreviewMeta) kbPreviewMeta.textContent = '正在读取《' + doc.title + '》…';
    if (kbPreviewBody) kbPreviewBody.innerHTML = '<p style="color:var(--muted);font-size:13px;">正在加载文档正文…</p>';
    const headers = {};
    if (accessToken) headers['X-Access-Token'] = accessToken;
    try {
      const res = await fetch('/api/kb/doc?title=' + encodeURIComponent(doc.title), { headers: headers, cache: 'no-store' });
      const data = await res.json().catch(function () { return {}; });
      if (!kbPreviewOpen || seq !== kbPreviewSeq) return;
      if (!res.ok || !data || data.ok !== true) {
        if (kbPreviewMeta) kbPreviewMeta.textContent = doc.title;
        if (kbPreviewBody) kbPreviewBody.textContent = '⚠️ 读取正文失败：' + ((data && data.error) || ('HTTP ' + res.status));
        return;
      }
      if (kbPreviewMeta) {
        const bits = [data.title || doc.title];
        if (data.chars) bits.push(data.chars + ' 字符');
        const day = kbFmtDay(data.updated_at);
        if (day) bits.push(day);
        if (data.tags && data.tags.length) bits.push('🏷 ' + data.tags.join('、'));
        kbPreviewMeta.textContent = bits.join(' · ');
      }
      if (kbPreviewBody) {
        kbPreviewBody.innerHTML = safeHtml(data.content || '（文档正文为空）');
        if (data.truncated) {
          const note = document.createElement('div');
          note.className = 'kb-preview-truncated';
          note.textContent = '⚠️ 文档较长，以上仅展示前 ' + String(data.content || '').length + ' 字符（全文 ' + data.chars + ' 字符）。完整内容可在对话里让 Agent 读取。';
          kbPreviewBody.appendChild(note);
        }
        kbPreviewBody.scrollTop = 0;
      }
    } catch (e) {
      if (!kbPreviewOpen || seq !== kbPreviewSeq) return;
      if (kbPreviewMeta) kbPreviewMeta.textContent = doc.title;
      if (kbPreviewBody) kbPreviewBody.textContent = '⚠️ 读取正文失败：' + (e && e.message ? e.message : String(e));
    }
  }

  function kbOpenModal() {
    if (!kbModal) return;
    kbModal.style.display = 'flex';
    manageModalFocus(kbModal, kbCloseModal);
    kbClosePreview();
    kbQuery = '';
    if (kbSearchInput) kbSearchInput.value = '';
    kbLoadList();
  }

  function kbCloseModal() {
    if (!kbModal) return;
    kbClosePreview();
    kbModal.classList.remove('active');
    manageModalFocus(kbModal);
    setTimeout(function () { if (!kbModal.classList.contains('active')) kbModal.style.display = 'none'; }, 300);
  }

  if (kbModalToggle) kbModalToggle.addEventListener('click', kbOpenModal);
  if (kbCloseBtn) kbCloseBtn.addEventListener('click', kbCloseModal);
  // v7.53.0：预览时可直接把「精读这篇文档」的提问填进输入框（不自动发送，留给用户补充要求）
  const kbAskBtn = document.getElementById('kbAskBtn');
  if (kbAskBtn) {
    kbAskBtn.addEventListener('click', function () {
      const title = kbPreviewTitle;
      if (!title) return;
      kbCloseModal();
      userInput.value = '请读取知识库文档《' + title + '》并帮我梳理核心要点';
      userInput.dispatchEvent(new Event('input'));
      userInput.focus();
      try { userInput.setSelectionRange(userInput.value.length, userInput.value.length); } catch (e) {}
      showToast('已填入提问，可直接发送或修改');
    });
  }
  if (kbRefreshBtn) kbRefreshBtn.addEventListener('click', function () {
    if (kbPreviewOpen) kbClosePreview();
    kbLoadList();
  });
  if (kbPreviewBack) kbPreviewBack.addEventListener('click', kbClosePreview);
  if (kbSearchInput) {
    kbSearchInput.addEventListener('input', function () {
      kbQuery = this.value || '';
      if (kbPreviewOpen) kbClosePreview();
      kbRenderDocs();
    });
  }
  if (kbModal) {
    kbModal.addEventListener('click', function (e) { if (e.target === kbModal) kbCloseModal(); });
  }

`;
