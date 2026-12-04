export function createWorktreeCommentsStudio({ $, esc, t, state, apiGet, apiPost, toast, loadOverview }, sState) {
  /**
   * Enhance the Worktree Review Drawer with interactive line-clickable Diff Comments + Rework Dispatch!
   */
  async function enhanceWorktreeDiffDrawer(taskId, diffText) {
    sState.activeDiffTaskId = taskId;
    sState.activeDiffPin = null;
    const diffEl = $('#wtDiff');
    if (!diffEl) return;

    // Load comments for this worktree
    let comments = [];
    if (state.demo) {
      comments = sState.demoComments.filter((c) => c.task_id === taskId);
    } else {
      try {
        const res = await apiGet(`/api/worktrees/comments?task_id=${encodeURIComponent(taskId)}`);
        comments = res.comments || [];
      } catch { comments = []; }
    }
    sState.commentsByTask.set(taskId, comments);

    // Inject Comments & Rework section right above the Diff
    let host = $('#wtCommentsSection');
    if (!host) {
      host = document.createElement('div');
      host.id = 'wtCommentsSection';
      host.className = 'drawer-section wt-comments-section';
      diffEl.parentElement?.before(host);
    }
    renderCommentsPanel(taskId, host);

    // Upgrade diff rows into clickable line-numbered rows!
    diffEl.textContent = '';
    const lines = String(diffText || '').split('\n');
    let curFile = 'worktree';
    let newLine = 0;
    let oldLine = 0;
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (line.startsWith('+++ b/')) curFile = line.slice(6).trim();
      else if (line.startsWith('@@')) {
        const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (m) { oldLine = Number(m[1]); newLine = Number(m[2]); }
      }
      const isCode = !line.startsWith('diff ') && !line.startsWith('index ') && !line.startsWith('---') && !line.startsWith('+++') && !line.startsWith('@@');
      let side = 'new';
      let lineNo = null;
      if (isCode) {
        if (line.startsWith('+')) { side = 'new'; lineNo = newLine; newLine += 1; }
        else if (line.startsWith('-')) { side = 'old'; lineNo = oldLine; oldLine += 1; }
        else { side = 'new'; lineNo = newLine; newLine += 1; oldLine += 1; }
      }
      const cls = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') ? 'diff-file'
        : (line.startsWith('@@') ? 'diff-hunk' : (line.startsWith('+') ? 'diff-add' : (line.startsWith('-') ? 'diff-del' : 'diff-ctx')));

      const row = document.createElement('div');
      row.className = `diff-line ${cls}${isCode ? ' diff-clickable' : ''}`;
      if (isCode && lineNo) {
        row.dataset.diffFile = curFile;
        row.dataset.diffLine = String(lineNo);
        row.dataset.diffSide = side;
        row.title = `Click to comment on ${curFile}:${lineNo}`;
        const gutter = document.createElement('span');
        gutter.className = 'diff-gutter';
        gutter.textContent = `${lineNo}`;
        const plus = document.createElement('span');
        plus.className = 'diff-pin-ico';
        plus.textContent = '+';
        const code = document.createElement('span');
        code.className = 'diff-code';
        code.textContent = line || ' ';
        row.append(gutter, plus, code);
      } else {
        row.textContent = line || ' ';
      }
      frag.append(row);
    }
    diffEl.append(frag);
  }

  function renderCommentsPanel(taskId, host = $('#wtCommentsSection')) {
    if (!host) return;
    const comments = sState.commentsByTask.get(taskId) || [];
    const openCnt = comments.filter((c) => c.status === 'open').length;
    const pin = sState.activeDiffPin;

    const composer = pin ? `
      <div class="cmt-composer">
        <div class="cmt-composer-head">
          <strong>${esc(t('cmt.addTitle', { file: pin.file, line: pin.line }))}</strong>
          <button type="button" class="btn ghost sm" data-cmt-cancel-pin="1">×</button>
        </div>
        <textarea id="cmtBodyInput" rows="2" placeholder="${esc(t('cmt.placeholder'))}"></textarea>
        <div class="form-actions">
          <button type="button" class="btn primary sm" id="btnSubmitCmt">${esc(t('cmt.submit'))}</button>
        </div>
      </div>` : '';

    const listHtml = comments.length ? comments.map((c) => `
      <div class="cmt-item ${esc(c.status)}">
        <div class="cmt-item-top">
          <code>${esc(c.file_path)}${c.line_no ? `:${c.line_no}` : ''}</code>
          <span class="pill ${c.status === 'open' ? 'warn' : (c.status === 'sent' ? 'demo' : 'ok')}">${esc(c.status)}</span>
          ${c.rework_task_id ? `<span class="meta">→ ${esc(c.rework_task_id)}</span>` : ''}
          <button type="button" class="btn ghost sm cmt-toggle-btn" data-cmt-toggle="${c.id}::${c.status === 'resolved' ? 'open' : 'resolved'}">${esc(c.status === 'resolved' ? t('cmt.reopen') : t('cmt.resolve'))}</button>
        </div>
        <div class="cmt-body">${esc(c.body)}</div>
      </div>`).join('') : `<div class="meta">${esc(t('cmt.empty'))}</div>`;

    host.innerHTML = `
      <div class="panel-head cmt-head">
        <div>
          <h3>${esc(t('cmt.title', { n: openCnt }))}</h3>
          <p class="meta">${esc(t('cmt.hint'))}</p>
        </div>
        ${openCnt > 0 ? `<button type="button" class="btn primary sm" data-wt-rework="${esc(taskId)}">${esc(t('cmt.sendRework', { n: openCnt }))}</button>` : ''}
      </div>
      ${composer}
      <div class="cmt-list">${listHtml}</div>`;
  }

  function handleClick(el) {
    const diffLine = el.closest('.diff-clickable');
    if (diffLine && sState.activeDiffTaskId) {
      return (async () => {
        sState.activeDiffPin = {
          file: diffLine.dataset.diffFile,
          line: Number(diffLine.dataset.diffLine),
          side: diffLine.dataset.diffSide || 'new',
        };
        renderCommentsPanel(sState.activeDiffTaskId);
        $('#cmtBodyInput')?.focus();
        return;
      })();
    }

    if (el.closest('[data-cmt-cancel-pin]') && sState.activeDiffTaskId) {
      return (async () => {
        sState.activeDiffPin = null;
        renderCommentsPanel(sState.activeDiffTaskId);
        return;
      })();
    }

    if (el.closest('#btnSubmitCmt') && sState.activeDiffTaskId && sState.activeDiffPin) {
      return (async () => {
        const body = ($('#cmtBodyInput')?.value || '').trim();
        if (!body) { toast('Write a comment first.', 'warn'); return; }
        const taskId = sState.activeDiffTaskId;
        const pin = sState.activeDiffPin;
        if (state.demo) {
          const next = { id: Date.now(), task_id: taskId, file_path: pin.file, line_no: pin.line, side: pin.side, author: 'reviewer', body, status: 'open', rework_task_id: null };
          sState.demoComments.push(next);
          sState.commentsByTask.set(taskId, sState.demoComments.filter((c) => c.task_id === taskId));
          sState.activeDiffPin = null;
          renderCommentsPanel(taskId);
          toast('Comment pinned in demo preview.', 'success');
          return;
        }
        try {
          const res = await apiPost('/api/worktrees/comments/add', { task_id: taskId, file_path: pin.file, line_no: pin.line, side: pin.side, body });
          const cur = sState.commentsByTask.get(taskId) || [];
          cur.push(res.comment);
          sState.commentsByTask.set(taskId, cur);
          sState.activeDiffPin = null;
          renderCommentsPanel(taskId);
          toast('Inline diff comment pinned.', 'success');
        } catch (err) { toast(String(err.message || err), 'error'); }
        return;
      })();
    }

    const toggleBtn = el.closest('[data-cmt-toggle]');
    if (toggleBtn && sState.activeDiffTaskId) {
      return (async () => {
        const [cidStr, nextStatus] = toggleBtn.getAttribute('data-cmt-toggle').split('::');
        const cid = Number(cidStr);
        const taskId = sState.activeDiffTaskId;
        if (state.demo) {
          const found = sState.demoComments.find((c) => c.id === cid);
          if (found) found.status = nextStatus;
          sState.commentsByTask.set(taskId, sState.demoComments.filter((c) => c.task_id === taskId));
          renderCommentsPanel(taskId);
          return;
        }
        try {
          const res = await apiPost('/api/worktrees/comments/resolve', { comment_id: cid, status: nextStatus });
          const list = (sState.commentsByTask.get(taskId) || []).map((c) => (c.id === cid ? res.comment : c));
          sState.commentsByTask.set(taskId, list);
          renderCommentsPanel(taskId);
        } catch (err) { toast(String(err.message || err), 'error'); }
        return;
      })();
    }

    const reworkBtn = el.closest('[data-wt-rework]');
    if (reworkBtn) {
      return (async () => {
        const taskId = reworkBtn.getAttribute('data-wt-rework');
        if (state.demo) {
          toast('Demo preview: would dispatch open comments as a targeted rework task in this worktree.', 'info');
          return;
        }
        reworkBtn.disabled = true;
        try {
          const res = await apiPost('/api/worktrees/rework', { task_id: taskId });
          toast(`Dispatched rework task ${res.rework_task?.task_id || ''} (${res.comments_sent} comment(s))`, 'success');
          const refreshed = await apiGet(`/api/worktrees/comments?task_id=${encodeURIComponent(taskId)}`);
          sState.commentsByTask.set(taskId, refreshed.comments || []);
          renderCommentsPanel(taskId);
          await loadOverview({ quiet: true });
        } catch (err) { toast(String(err.message || err), 'error'); }
        finally { reworkBtn.disabled = false; }
      })();
    }

    return null;
  }

  return { enhanceWorktreeDiffDrawer, renderCommentsPanel, handleClick };
}
