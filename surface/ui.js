const $ = (id) => document.getElementById(id);
let state = { agents: [], local_surfaces: {}, approvals: [], tasks: [], cooldowns: [], audit_chain: { ok: true, count: 0 } };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.style.borderColor = isErr ? '#f87171' : '#52a8ff';
  el.style.display = 'block';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.style.display = 'none'; }, 3600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setView(view) {
  $('viewNeeds').style.display = view === 'needs' ? '' : 'none';
  $('viewRuns').style.display = view === 'runs' ? '' : 'none';
  $('tabNeeds').classList.toggle('active', view === 'needs');
  $('tabRuns').classList.toggle('active', view === 'runs');
}

function renderEngines() {
  const enginePills = (state.agents || []).map((a) => {
    const cls = a.status === 'online' ? 'ok' : (['degraded', 'needs_auth'].includes(a.status) ? 'warn' : 'err');
    return `<span class="badge ${cls}" title="${esc(a.last_error || a.driver)}">${esc(a.id)}: ${esc(a.status)}</span>`;
  });
  const surf = state.local_surfaces || {};
  const surfPills = Object.entries(surf).map(([k, v]) => {
    if (Array.isArray(v)) return `<span class="badge ${v.length > 0 ? 'ok' : ''}">${esc(`${k}:${v.length}`)}</span>`;
    if (v && typeof v === 'object') {
      const vals = Object.values(v);
      const ready = vals.filter((s) => s === 'ready').length;
      return `<span class="badge ${ready > 0 ? 'ok' : ''}" title="${esc(JSON.stringify(v))}">${esc(`${k}:${ready}/${vals.length}`)}</span>`;
    }
    return `<span class="badge ${v === 'ready' ? 'ok' : ''}">${esc(`${k}:${v}`)}</span>`;
  });
  const extraPills = [];
  if (state.sandbox?.preferred_backend) {
    const cls = state.sandbox.mode === 'os_enforced' ? 'ok' : 'warn';
    extraPills.push(`<span class="badge ${cls}" title="${esc(JSON.stringify(state.sandbox))}">sandbox: ${esc(state.sandbox.preferred_backend)}</span>`);
  }
  if (state.ultra_burn?.available) {
    const cls = state.ultra_burn.status === 'pass' ? 'ok' : 'warn';
    extraPills.push(`<span class="badge ${cls}" title="${esc(state.ultra_burn.detail || '')}">ultra-burn: ${esc(state.ultra_burn.status)}</span>`);
  }
  $('engineBar').innerHTML = [...enginePills, ...extraPills, ...surfPills].join('');
}

function renderNeeds() {
  const pending = (state.approvals || []).filter((a) => a.status === 'pending');
  const blocked = (state.tasks || []).filter((t) => ['needs_human', 'orphaned', 'ci_failed', 'imported_legacy'].includes(t.status));
  const cds = state.cooldowns || [];

  $('pendingAprCount').textContent = String(pending.length);
  $('blockedCount').textContent = String(blocked.length);
  $('needsCount').textContent = String(pending.length + blocked.length);

  $('approvalsList').innerHTML = pending.length ? pending.map((a) => `
    <div class="row" style="flex-direction:column;align-items:stretch">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:center">
        <div>
          <div><strong>${esc(a.action)}</strong> -> <code>${esc(a.target_id)}</code></div>
          <div class="meta">${esc(a.summary)} | id=${esc(a.id)} | sha=${esc(String(a.payload_sha256 || '').slice(0, 12))}</div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="primary" data-decide="approve" data-id="${esc(a.id)}">Approve</button>
          <button class="danger" data-decide="reject" data-id="${esc(a.id)}">Reject</button>
        </div>
      </div>
      <details style="margin-top:6px"><summary class="meta" style="cursor:pointer">Inspect Tier-2 payload</summary><pre>${esc(JSON.stringify(a.payload || {}, null, 2))}</pre></details>
    </div>`).join('') : '<div class="empty">No pending Tier-2 approvals.</div>';

  $('blockedList').innerHTML = blocked.length ? blocked.map((t) => `
    <div class="row">
      <div>
        <div><strong>${esc(t.title || t.id)}</strong> <span class="badge warn">${esc(t.status)}</span></div>
        <div class="meta">${esc(t.member)} | ci=${t.ci_round}/${t.max_ci_rounds} | ${esc(t.error_message || t.error_code || '')}</div>
      </div>
      <div style="display:flex;gap:6px">
        ${['orphaned', 'ci_failed', 'needs_human'].includes(t.status) ? `<button class="primary" data-resume="${esc(t.id)}">Resume</button>` : ''}
        <button class="danger" data-cancel="${esc(t.id)}">Cancel</button>
      </div>
    </div>`).join('') : '<div class="empty">No blocked or orphaned tasks.</div>';

  $('cooldownsList').innerHTML = cds.length ? cds.map((c) => `
    <div class="row">
      <div><strong>${esc(c.member)}</strong> (${esc(c.channel)})</div>
      <div class="meta">until ${esc(c.until_at)} | ${esc(c.reason)}</div>
    </div>`).join('') : '<div class="empty">No active cooldowns.</div>';
}

function renderRuns() {
  const tasks = state.tasks || [];
  $('runsCount').textContent = String(tasks.length);
  $('runsList').innerHTML = tasks.length ? tasks.map((t) => {
    const cls = t.status === 'completed' ? 'ok' : (['failed', 'orphaned'].includes(t.status) ? 'err' : 'warn');
    return `
      <div class="row" style="flex-direction:column;align-items:stretch">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
          <div>
            <strong>${esc(t.title || t.id)}</strong>
            <span class="badge ${cls}">${esc(t.status)}</span>
            <span class="meta">${esc(t.id)} | ${esc(t.member)} | ci ${t.ci_round}/${t.max_ci_rounds}${t.branch_name ? ` | ${esc(t.branch_name)}` : ''}</span>
          </div>
          <div style="display:flex;gap:6px">
            ${['orphaned', 'ci_failed', 'needs_human'].includes(t.status) ? `<button class="primary" data-resume="${esc(t.id)}">Resume</button>` : ''}
            <button data-steer="${esc(t.id)}">Steer</button>
            ${['running', 'dispatched', 'created', 'needs_human', 'orphaned'].includes(t.status) ? `<button class="danger" data-cancel="${esc(t.id)}">Cancel</button>` : ''}
          </div>
        </div>
        ${t.result_text ? `<pre>${esc(t.result_text.slice(0, 800))}</pre>` : ''}
        ${t.error_message ? `<div class="meta" style="color:#f87171">${esc(t.error_code || '')}: ${esc(t.error_message)}</div>` : ''}
      </div>`;
  }).join('') : '<div class="empty">No runs recorded yet.</div>';
}

async function refresh() {
  try {
    state = await api('/api/status');
    $('healthBadge').textContent = `v${state.version} ok`;
    $('healthBadge').className = 'badge ok';
    const ac = state.audit_chain || { ok: false, count: 0 };
    $('auditBadge').textContent = `audit ${ac.ok ? 'ok' : 'BROKEN'} (${ac.count})`;
    $('auditBadge').className = `badge ${ac.ok ? 'ok' : 'err'}`;
    $('pairBadge').textContent = state.paired ? 'paired' : 'locked';
    $('pairBadge').className = `badge ${state.paired ? 'ok' : 'warn'}`;
    $('pairBar').style.display = state.paired ? 'none' : 'flex';
    renderEngines();
    renderNeeds();
    renderRuns();
  } catch (err) {
    $('healthBadge').textContent = 'offline';
    $('healthBadge').className = 'badge err';
    toast(err.message, true);
  }
}

function parseFileSets(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw !== 'string') return raw;
  return raw.split(';').map((g) => g.split(','));
}

async function submitRun(execute) {
  const prompt = $('runPrompt').value.trim();
  if (!prompt) return toast('Enter a task prompt first.', true);
  try {
    const res = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({
        prompt, member: $('runMember').value, intent: $('runIntent').value,
        file_sets: parseFileSets($('runFiles').value),
        verify_cmd: $('runVerify')?.value.trim() || null,
        sandbox_profile: $('runSandbox')?.value || null,
        execute,
      }),
    });
    $('planPreview').style.display = 'block';
    $('planPreview').textContent = JSON.stringify(res.plan, null, 2);
    toast(`${execute ? 'Started' : 'Planned'} ${res.task.id} (${res.plan.mode})`);
    refresh();
  } catch (err) {
    toast(err.message, true);
  }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.view) return setView(btn.dataset.view);
  if (btn.id === 'btnRefresh') return refresh();
  if (btn.id === 'btnPlan') return submitRun(false);
  if (btn.id === 'btnExec') return submitRun(true);
  if (btn.id === 'btnPairHello') {
    try {
      await api('/api/pair', { method: 'POST', body: JSON.stringify({ mode: 'winhello' }) });
      toast('Browser paired via Windows Hello');
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.id === 'btnPairCode') {
    const code = $('pairCodeInput').value.trim();
    if (!code) return toast('Enter the one-time pairing code from console.', true);
    try {
      await api('/api/pair', { method: 'POST', body: JSON.stringify({ code }) });
      $('pairCodeInput').value = '';
      toast('Browser session paired');
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.id === 'btnReconcile') {
    try {
      const r = await api('/api/reconcile', { method: 'POST', body: '{}' });
      toast(`Reconciled: orphans=${r.orphaned_tasks.length}, expired=${r.expired_approvals}`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.decide) {
    try {
      await api('/api/approvals', { method: 'POST', body: JSON.stringify({ approval_id: btn.dataset.id, decision: btn.dataset.decide }) });
      toast(`Approval ${btn.dataset.id}: ${btn.dataset.decide}`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.resume) {
    try {
      await api(`/api/runs/${encodeURIComponent(btn.dataset.resume)}/resume`, { method: 'POST', body: '{}' });
      toast(`Resuming ${btn.dataset.resume} from durable checkpoint`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.cancel) {
    try {
      await api(`/api/runs/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST', body: '{}' });
      toast(`Cancelled ${btn.dataset.cancel}`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.steer) {
    const msg = window.prompt(`Steering note for ${btn.dataset.steer}:`);
    if (!msg) return;
    try {
      const r = await api(`/api/runs/${encodeURIComponent(btn.dataset.steer)}/steer`, { method: 'POST', body: JSON.stringify({ message: msg }) });
      toast(`Steered via ${r.transport}`);
      refresh();
    } catch (err) { toast(err.message, true); }
  }
});

const sse = new EventSource('/api/events');
for (const ev of ['task', 'approval', 'reconcile']) sse.addEventListener(ev, () => refresh());
refresh();
