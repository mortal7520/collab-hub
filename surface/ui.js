const $ = (id) => document.getElementById(id);
let state = { agents: [], local_surfaces: {}, approvals: [], tasks: [], cooldowns: [], audit_chain: { ok: true, count: 0 } };
let runBusy = false;
let savedPlan = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = isErr ? 'toast err' : 'toast';
  el.style.display = 'block';
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.style.display = 'none'; }, 3600);
}

function assertApiStatus(res, data, expectedStatus) {
  if (expectedStatus == null) return;
  if (res.status === expectedStatus && data?.ok === true) return;
  throw new Error(data?.error || `Unexpected HTTP ${res.status}`);
}

async function api(url, opts = {}, expectedStatus = null) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...opts,
    headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  assertApiStatus(res, data, expectedStatus);
  return data;
}

function setView(view) {
  for (const key of ['Needs', 'Runs', 'System']) {
    const current = view === key.toLowerCase();
    $('view' + key).style.display = current ? '' : 'none';
    const tab = $('tab' + key);
    tab.classList.toggle('active', current);
    tab.setAttribute('aria-current', current ? 'page' : 'false');
  }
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
  $('needsCount').textContent = String(pending.length);

  $('approvalsList').innerHTML = pending.length ? pending.map((a) => `
    <div class="row" style="flex-direction:column;align-items:stretch">
      <div class="approval-header">
        <div class="approval-summary">
          <div><strong>${esc(a.action)}</strong> -> <code>${esc(a.target_id)}</code></div>
          <div class="meta">${esc(a.summary)} | id=${esc(a.id)} | sha=${esc(String(a.payload_sha256 || '').slice(0, 12))}</div>
        </div>
        <div class="approval-actions">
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
    $('healthBadge').textContent = '已连接';
    $('version').textContent = `v${state.version}`;
    $('healthBadge').className = 'badge';
    const ac = state.audit_chain || { ok: false, count: 0 };
    $('auditBadge').textContent = `审计记录${ac.ok ? '连续' : '异常'}（${ac.count}）`;
    $('auditBadge').className = `badge ${ac.ok ? 'ok' : 'err'}`;
    $('pairBadge').textContent = state.paired ? '已配对' : '未配对';
    $('pairBadge').className = `badge ${state.paired ? '' : 'warn'}`;
    $('pairBar').style.display = state.paired ? 'none' : 'flex';
    renderEngines();
    renderNeeds();
    renderRuns();
  } catch (err) {
    $('healthBadge').textContent = '连接失败';
    $('healthBadge').className = 'badge err';
    toast(err.message, true);
  }
}

const RUN_MODES = {
  true: {
    extra: { execute: true },
    err: 'Run delivery uncertain — check Runs.',
    label: 'Started',
    guard: (onlyForm) => ({ onlyForm, block: 'Last direct Run delivery uncertain — check Runs, edit form, or click Plan.' }),
  },
  false: {
    extra: { execute: false, issue_plan_handle: true },
    err: 'Plan response incomplete — click Plan again before running.',
    label: 'Planned',
    guard: () => ({ block: 'Last Plan failed or was lost — click Plan again before running.' }),
  },
};

function parseFileSets(raw) {
  return raw ? raw.split(';').map((g) => g.split(',')) : [];
}

function setPlanPreview(plan) {
  const el = $('planPreview');
  el.style.display = plan ? 'block' : 'none';
  el.textContent = plan ? JSON.stringify(plan, null, 2) : '';
}

function readRunForm() {
  const form = {
    prompt: $('runPrompt').value.trim(),
    member: $('runMember').value,
    intent: $('runIntent').value,
    file_sets: parseFileSets($('runFiles').value),
  };
  const verify = $('runVerify')?.value.trim();
  const sandbox = $('runSandbox')?.value;
  if (verify) form.verify_cmd = verify;
  if (sandbox) form.sandbox_profile = sandbox;
  return form;
}

function useSavedPlan(execute, formJson) {
  if (!execute || !savedPlan) return false;
  if (savedPlan.onlyForm && formJson !== savedPlan.onlyForm) {
    savedPlan = null;
    return false;
  }
  return true;
}

const PLAN_MODES = new Set(['single_agent', 'parallel_disjoint']);
const nonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isPlanObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v) && PLAN_MODES.has(v.mode));

function parseRunReply(res, execute) {
  const taskId = res.task?.id;
  if (!nonEmptyStr(taskId) || !isPlanObj(res.plan)) return null;
  if (!execute && !nonEmptyStr(res.plan_handle)) return null;
  return { taskId, plan: res.plan, handle: res.plan_handle };
}

async function runSavedPlan(form, formJson) {
  if (savedPlan.block) return toast(savedPlan.block, true);
  if (formJson !== savedPlan.formJson) return toast('Form changed after Plan — click Plan again before running.', true);
  const { taskId, handle } = savedPlan;
  savedPlan = { block: `Start for ${taskId} uncertain or already attempted — check Runs or click Plan again.` };
  const res = await api(`/api/runs/${encodeURIComponent(taskId)}/start`, {
    method: 'POST',
    body: JSON.stringify({ plan_handle: handle, form }),
  }, 202);
  refresh();
  if (res.accepted !== true || res.task_id !== taskId) {
    return toast(`Start status uncertain for ${taskId} — check Runs.`, true);
  }
  savedPlan = { onlyForm: formJson, block: `Plan ${taskId} already started — edit form or click Plan again.` };
  toast(`Accepted ${taskId}`);
}

async function postNewRun(execute, form, formJson) {
  const mode = RUN_MODES[execute];
  setPlanPreview(null);
  savedPlan = mode.guard(formJson);
  const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ ...form, ...mode.extra }) }, 201);
  const parsed = parseRunReply(res, execute);
  if (!parsed) return toast(mode.err, true);
  savedPlan = execute ? null : { taskId: parsed.taskId, handle: parsed.handle, formJson };
  setPlanPreview(parsed.plan);
  toast(`${mode.label} ${parsed.taskId} (${parsed.plan.mode})`);
  refresh();
}

async function submitRun(execute) {
  if (runBusy) return;
  const form = readRunForm();
  if (!form.prompt) return toast('Enter a task prompt first.', true);
  const formJson = JSON.stringify(form);
  runBusy = true;
  try {
    if (useSavedPlan(execute, formJson)) await runSavedPlan(form, formJson);
    else await postNewRun(execute, form, formJson);
  } catch (err) {
    toast(err.message, true);
  } finally {
    runBusy = false;
  }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.view) return setView(btn.dataset.view);
  if (btn.id === 'btnRefresh') return refresh();
  if (btn.id === 'btnPlan' || btn.id === 'btnExec') {
    if (e.detail > 1) return;
    return submitRun(btn.id === 'btnExec');
  }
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
