// 会话列表与消息渲染（_worker.js 原第 4055-4139 行，内嵌页面分片；只允许字符串导出）
export default `  function sessionMatchesQuery(session, q) {
    const needle = q.toLowerCase();
    if (String(session.title || '').toLowerCase().indexOf(needle) !== -1) return true;
    const msgs = session.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      const c = messageTextOf(m.content);
      if (c && c.toLowerCase().indexOf(needle) !== -1) return true;
      if (Array.isArray(m.files)) {
        for (let j = 0; j < m.files.length; j++) {
          const f = m.files[j];
          if (f && String(f.name || '').toLowerCase().indexOf(needle) !== -1) return true;
        }
      }
    }
    return false;
  }

  // 会话重命名：把标题按钮原地换成输入框，Enter/失焦保存，Esc 取消
  let sessionRenaming = false;
  function startRenameSession(id, item, titleBtn) {
    if (sessionRenaming) return;
    const session = sessions.find(s => s.id === id);
    if (!session) return;
    sessionRenaming = true;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'session-rename-input';
    input.value = session.title || '';
    input.maxLength = 60;
    input.setAttribute('aria-label', '重命名对话');
    let done = false;
    function finish(commit) {
      if (done) return;
      done = true;
      sessionRenaming = false;
      if (commit) {
        const next = input.value.trim().slice(0, 60);
        if (next && next !== session.title) {
          session.title = next;
          saveSessions();
          showToast('已重命名对话');
        }
      }
      renderSessionList();
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
    titleBtn.parentNode.replaceChild(input, titleBtn);
    input.focus();
    input.select();
  }

  function renderSessionList() {
    sessionListDiv.replaceChildren();
    const q = String(sessionQuery || '').trim();
    const list = q ? sessions.filter(s => sessionMatchesQuery(s, q)) : sessions;
    const emptyEl = document.getElementById('sessionEmpty');
    if (emptyEl) emptyEl.hidden = !(q && list.length === 0);
    const fragment = document.createDocumentFragment();

    list.forEach(session => {
      const item = document.createElement('div');
      item.className = 'session-item ' + (session.id === currentSessionId ? 'active' : '');
      const titleSpan = document.createElement('button');
      titleSpan.type = 'button';
      titleSpan.className = 'session-title';
      titleSpan.innerText = session.title;
      titleSpan.title = session.title;
      if (session.id === currentSessionId) titleSpan.setAttribute('aria-current', 'true');
      titleSpan.onclick = () => switchSession(session.id);

      // v7.53.0：标题下方补一行「消息数 · 最近时间」，扫一眼就能区分同名/久远会话
      const msgs = Array.isArray(session.messages) ? session.messages : [];
      let lastT = 0;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i] && msgs[i].t) { lastT = msgs[i].t; break; }
      }
      const meta = document.createElement('div');
      meta.className = 'session-meta';
      let metaText = msgs.length ? msgs.length + ' 条消息' : '空对话';
      if (lastT) {
        const d = new Date(lastT);
        const now = new Date();
        const p2 = (n) => String(n).padStart(2, '0');
        const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
        metaText += ' · ' + (sameDay ? (p2(d.getHours()) + ':' + p2(d.getMinutes())) : ((d.getMonth() + 1) + '/' + d.getDate()));
      }
      meta.textContent = metaText;
      const info = document.createElement('div');
      info.className = 'session-info';
      info.appendChild(titleSpan);
      info.appendChild(meta);

      const renameBtn = document.createElement('button');
      renameBtn.className = 'rename-btn';
      renameBtn.type = 'button';
      renameBtn.title = '重命名对话：' + session.title;
      renameBtn.setAttribute('aria-label', renameBtn.title);
      renameBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';
      renameBtn.onclick = (e) => { e.stopPropagation(); startRenameSession(session.id, item, titleSpan); };

      const delBtn = document.createElement('button'); 
      delBtn.className = 'delete-btn';
      delBtn.type = 'button';
      delBtn.title = '删除对话：' + session.title;
      delBtn.setAttribute('aria-label', delBtn.title);
      delBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4h4v2"></path></svg>';
      delBtn.onclick = (e) => deleteSession(e, session.id);
      
      item.appendChild(info); 
      item.appendChild(renameBtn);
      item.appendChild(delBtn); 
      fragment.appendChild(item);
    });

    sessionListDiv.appendChild(fragment);
  }

  function renderMessages() {
    messagesDiv.replaceChildren();
    const currentSession = sessions.find(s => s.id === currentSessionId);
    if (!currentSession) return;
    
    if (currentSession.messages.length === 0) {
      emptyState.style.display = 'flex';
    } else { 
      emptyState.style.display = 'none'; 
      currentSession.messages.forEach((msg, idx) => {
        const uiRole = msg.role === 'assistant' ? 'ai' : msg.role;
        appendMessageDOM(uiRole, msg.content, null, false, msg.t, msg.personaTrace, msg.personaDetail, idx, {
          images: msg.images,
          files: msg.files,
          paused: msg.paused,
        });
      }); 
      syncRegenButtons();
    }
  }

  // 「谁答的」胶囊：一行摘要 + 可展开详情（等价于网页版 /agent why）。
  // 明细由服务端算好（与 /agent why 同一份确定性打分），前端只排版、不重复判定。
  function personaNode(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fillPersonaDetail(box, d) {
    const reason = d.reasonText || d.reason || '';
    const thr = d.minScore ? '（阈值 ' + d.minScore + ' 分' + (d.score ? '，本轮 ' + d.score + ' 分' : '') + '）' : '';
    // 手动固定时「阈值/得分」与实际执行无关，只在下面留一条恢复提示，避免同一句话出现两次
    if (d.source !== 'manual') {
      box.appendChild(personaNode('div', 'ap-reason', '结论：' + reason + thr));
    }

    if (d.stages && d.stages.length) {
      const list = personaNode('ol', 'ap-stages');
      d.stages.forEach(st => {
        const li = personaNode('li', 'ap-stage');
        li.appendChild(personaNode('span', 'ap-seg', '「' + st.segment + '」'));
        li.appendChild(personaNode('span', 'ap-arrow', '→'));
        li.appendChild(personaNode('span', 'ap-who', st.emoji + ' ' + st.name));
        li.appendChild(personaNode('span', 'ap-score', st.score + ' 分'));
        if (st.matched && st.matched.length) {
          li.appendChild(personaNode('span', 'ap-words', '命中 ' + st.matched.join('、')));
        }
        list.appendChild(li);
      });
      box.appendChild(list);
    } else if (d.matched && d.matched.length) {
      const chips = personaNode('div', 'ap-chips');
      chips.appendChild(personaNode('span', 'ap-chips-label', '命中'));
      d.matched.forEach(w => chips.appendChild(personaNode('span', 'ap-chip', w)));
      box.appendChild(chips);
    }

    if (d.ranked && d.ranked.length) {
      const max = d.ranked.reduce((a, r) => Math.max(a, r.score || 0), 1);
      // 上面已用 chip 列出首位角色的命中词时，打分表首行不再重复
      const chipsShown = !(d.stages && d.stages.length) && !!(d.matched && d.matched.length);
      const rank = personaNode('div', 'ap-rank');
      d.ranked.forEach(r => {
        const row = personaNode('div', 'ap-rank-row');
        // 名字与命中词放同一格上下排：这样每行是一个整体，跨行的列仍能对齐
        const cell = personaNode('span', 'ap-cell');
        cell.appendChild(personaNode('span', 'ap-who', r.emoji + ' ' + r.name));
        // 首位角色的命中词上面已经用 chip 列过了，不再重复一行
        const dup = chipsShown && r.id === d.persona.id;
        if (r.matched && r.matched.length && !dup) {
          cell.appendChild(personaNode('span', 'ap-words', r.matched.join('、')));
        }
        row.appendChild(cell);
        const bar = personaNode('span', 'ap-bar');
        const fill = personaNode('i', 'ap-bar-fill');
        fill.style.width = Math.max(6, Math.round(((r.score || 0) / max) * 100)) + '%';
        bar.appendChild(fill);
        row.appendChild(bar);
        row.appendChild(personaNode('span', 'ap-score', (r.score || 0) + ' 分'));
        rank.appendChild(row);
      });
      box.appendChild(rank);
    }

    if (d.continuedFrom) {
      box.appendChild(personaNode('div', 'ap-note', '承接上一轮：' + d.continuedFrom.emoji + ' ' + d.continuedFrom.name));
    }
    if (d.source === 'manual') {
      box.appendChild(personaNode('div', 'ap-note', '已手动固定，未走自动路由。发 /agent auto 可恢复自动匹配。'));
    }
    if (!box.childNodes.length) {
      box.appendChild(personaNode('div', 'ap-note', '本轮按通用助手处理。'));
    }
  }

  let personaCardSeq = 0;

  function createPersonaCard(trace, detail) {
    const text = String(trace || '').trim();
    if (!text) return null;
    const wrap = personaNode('div', 'agent-persona');
    // 没有明细就保持旧形态：一行静态胶囊，点开也没东西可看
    if (!detail || typeof detail !== 'object') {
      wrap.className = 'agent-persona static';
      wrap.textContent = text;
      return wrap;
    }
    const body = personaNode('div', 'agent-persona-body');
    body.hidden = true;
    personaCardSeq += 1;
    body.id = 'ap-body-' + personaCardSeq;
    fillPersonaDetail(body, detail);
    const head = personaNode('button', 'agent-persona-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', 'false');
    head.setAttribute('aria-controls', body.id);
    // 窄屏上胶囊会截断，hover 时给出完整摘要
    head.title = text;
    head.appendChild(personaNode('span', 'agent-persona-text', text));
    head.appendChild(personaNode('span', 'agent-persona-chev', '▾'));
    head.addEventListener('click', () => {
      const open = head.getAttribute('aria-expanded') === 'true';
      head.setAttribute('aria-expanded', open ? 'false' : 'true');
      body.hidden = open;
      wrap.classList.toggle('open', !open);
    });
    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }

  function appendMessageDOM(role, content, msgId = null, isError = false, time = null, personaTrace = '', personaDetail = null, msgIndex = null, extra = null) {
    let row = msgId ? document.getElementById('row_' + msgId) : null;
    let bubble = msgId ? document.getElementById(msgId) : null;

    if (!row) {
      row = document.createElement('div');
      row.className = 'message-row ' + role;
      if (msgId) row.id = 'row_' + msgId;
      if (isError) row.classList.add('error-msg');

      bubble = document.createElement('div');
      bubble.className = 'message-bubble';
      if (msgId) bubble.id = msgId;

      row.appendChild(bubble);
      messagesDiv.appendChild(row);
    }

    // v6.9.0：时间戳（旧会话数据没有 t 字段则为 null，不显示）
    bubble.__time = time || null;
    // 记录该气泡在会话消息数组中的下标，供「编辑并重发」精确定位
    if (typeof msgIndex === 'number') bubble.__msgIndex = msgIndex;

    if (role === 'ai') {
      if (msgId) {
        bubble.innerHTML = content;
      } else {
        // v6.9.5：isCurrentlyStreaming 为 false 时，safeHtml 内部的 marked renderer 已完成代码高亮，无需二次调用 hljs.highlightElement
        isCurrentlyStreaming = false;
        bubble.innerHTML = '<div class="message-text markdown-body">' + safeHtml(content) + '</div>';
        // 复制按钮要的是原始 Markdown，不是渲染后的 HTML
        bubble.__rawText = content;
        // v7.53.0：回复里的图片（生成结果等）点击可放大查看
        const mdImgs = bubble.querySelectorAll('.message-text img');
        for (let ii = 0; ii < mdImgs.length; ii++) {
          mdImgs[ii].style.cursor = 'zoom-in';
          mdImgs[ii].addEventListener('click', function () { openImageLightbox(this.src); });
        }
      }
    } else {
      const imgs = (extra && Array.isArray(extra.images)) ? extra.images : messageImagesOf(content);
      const files = (extra && Array.isArray(extra.files)) ? extra.files : [];
      const plain = messageTextOf(content);
      if (imgs.length || files.length) {
        // v7.53.0：多模态用户消息 —— 文字 + 图片缩略图（点击放大）+ 文件附件标签
        bubble.innerHTML = '';
        if (plain) {
          const textEl = document.createElement('div');
          textEl.className = 'user-text';
          textEl.textContent = plain;
          bubble.appendChild(textEl);
        }
        if (imgs.length) {
          const grid = document.createElement('div');
          grid.className = 'user-images';
          imgs.forEach(function (u) {
            const im = document.createElement('img');
            im.src = u;
            im.alt = '用户上传的图片';
            im.loading = 'lazy';
            im.title = '点击放大查看';
            im.addEventListener('click', function () { openImageLightbox(u); });
            grid.appendChild(im);
          });
          bubble.appendChild(grid);
        }
        if (files.length) {
          const wrap = document.createElement('div');
          wrap.className = 'user-files';
          files.forEach(function (f) {
            const chip = document.createElement('span');
            chip.className = 'user-file-chip';
            chip.textContent = '📄 ' + (f.name || '附件') + '（' + formatBytes(f.size || String(f.text || '').length) + '）';
            wrap.appendChild(chip);
          });
          bubble.appendChild(wrap);
        }
      } else {
        bubble.innerText = plain;
      }
      bubble.__rawText = plain;
    }

    // 历史消息重绘时把「谁答的」一起还原：徽标只存在消息对象里，DOM 重建后要重新插入
    if (role === 'ai' && personaTrace) {
      const personaEl = createPersonaCard(personaTrace, personaDetail);
      if (personaEl) bubble.insertBefore(personaEl, bubble.firstChild);
    }
    ensureMessageActions(bubble);

    // v7.53.0：暂停的任务在气泡底部显示「继续执行」按钮（点击带 resume:true 续做）
    if (role === 'ai' && extra && extra.paused) {
      const cont = document.createElement('button');
      cont.type = 'button';
      cont.className = 'continue-btn';
      cont.title = '从上次暂停的位置继续执行';
      cont.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg><span>继续执行</span>';
      cont.addEventListener('click', function () { continuePausedTask(); });
      bubble.appendChild(cont);
    }

    // v6.9.0：智能滚动 —— 用户自己的消息永远贴底；AI 消息只在用户
    // 停在底部附近时跟随（向上翻历史时不被流式输出拽走）
    if (role === 'user' || isNearBottom) {
      isNearBottom = true;
      scrollArea.scrollTop = scrollArea.scrollHeight;
    }

    const rBox = bubble.querySelector('.reasoning-box');
    if (rBox) { rBox.scrollTop = rBox.scrollHeight; }

    return bubble;
  }

`;
