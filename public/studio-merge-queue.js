export function createMergeQueueStudio({ $, esc, t, state, apiGet, apiPost, toast, loadOverview }, sState) {

  async function loadMergeQueue({ quiet = false } = {}) {
    try {
      if (!state.demo) {
        const res = await apiGet('/api/merge-queue');
        sState.mergeQueue = res.queue || [];
      }
      renderMergeQueue();
    } catch (err) {
      if (!quiet) toast(String(err.message || err), 'error');
    }
  }

  function renderMergeQueue() {
    const box = $('#mqList');
    if (!box) return;
    const queue = sState.mergeQueue || [];
    if (!queue.length) {
      box.innerHTML = `<div class="mini-empty">${esc(t('mq.empty'))}</div>`;
      return;
    }
    box.innerHTML = queue.map((q, idx) => {
      const cls = q.status === 'ready' || q.status === 'merged' ? 'ok' : (q.status === 'conflict' || q.status === 'failed' ? 'off' : 'warn');
      const conflicts = (q.conflict_files || []).map((f) => `<code class="conflict-chip">${esc(f)}</code>`).join(' ');
      return `<article class="mq-item ${esc(q.status)}">
        <div class="mq-rank">#${idx + 1}</div>
        <div class="mq-body">
          <div class="mq-top">
            <strong class="mono">${esc(q.branch_name)}</strong>
            <span class="pill ${cls}">${esc(q.status)}</span>
            <span class="pill subtle">prio ${q.priority}</span>
            <span class="pill subtle">${esc(q.member || 'agent')} → ${esc(q.base_ref || 'main')}</span>
          </div>
          <div class="meta">${esc(q.check_summary || `HEAD ${String(q.head_sha || '').slice(0, 10)}`)}</div>
          ${conflicts ? `<div class="mq-conflicts">⚠ Conflicts: ${conflicts}</div>` : ''}
        </div>
        <div class="mq-actions">
          <button type="button" class="btn ghost sm" data-wt-review="${esc(q.task_id)}">Diff</button>
          ${!state.demo ? `<button type="button" class="btn danger sm" data-mq-remove="${esc(q.task_id)}">${esc(t('mq.remove'))}</button>` : ''}
        </div>
      </article>`;
    }).join('');
  }

  function bindEvents() {
    $('#btnMqValidate')?.addEventListener('click', async () => {
      if (state.demo) { toast('Demo preview: speculative git merge-tree verified 1 ready, 1 collision on src/router.mjs.', 'info'); return; }
      try {
        const res = await apiPost('/api/merge-queue/validate', {});
        sState.mergeQueue = res.queue || [];
        renderMergeQueue();
        toast(`Speculative check complete (${(res.results || []).length} branch(es) evaluated).`, 'success');
      } catch (err) { toast(String(err.message || err), 'error'); }
    });
    $('#btnMqProcess')?.addEventListener('click', async () => {
      if (state.demo) { toast('Demo mode is read-only: serialized merge disabled.', 'warn'); return; }
      try {
        const res = await apiPost('/api/merge-queue/process', { confirmed: true, cleanup: true });
        sState.mergeQueue = res.queue || [];
        renderMergeQueue();
        toast(`Merged ${(res.merged || []).length} worktree(s); ${(res.failed || []).length} failed.`, (res.failed || []).length ? 'warn' : 'success');
        await loadOverview({ quiet: true });
      } catch (err) { toast(String(err.message || err), 'error'); }
    });
  }

  function handleClick(el) {
    const mqEnq = el.closest('[data-mq-enqueue]');
    if (mqEnq) {
      return (async () => {
        const taskId = mqEnq.getAttribute('data-mq-enqueue');
        if (state.demo) { toast(`Demo preview: ${taskId} is already in Merge Queue.`, 'info'); return; }
        try {
          await apiPost('/api/merge-queue/enqueue', { task_id: taskId });
          toast(`Enqueued ${taskId} into Merge Queue.`, 'success');
          await loadMergeQueue({ quiet: true });
        } catch (err) { toast(String(err.message || err), 'error'); }
        return;
      })();
    }

    const mqRem = el.closest('[data-mq-remove]');
    if (mqRem) {
      return (async () => {
        try {
          await apiPost('/api/merge-queue/remove', { task_id: mqRem.getAttribute('data-mq-remove') });
          toast('Removed item from Merge Queue.', 'success');
          await loadMergeQueue({ quiet: true });
        } catch (err) { toast(String(err.message || err), 'error'); }
        return;
      })();
    }

    return null;
  }

  return { loadMergeQueue, renderMergeQueue, bindEvents, handleClick };
}
