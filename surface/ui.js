const $ = (id) => document.getElementById(id);
let state = { agents: [], local_surfaces: {}, tasks: [], cooldowns: [], audit_chain: { ok: true, count: 0 } };
let runBusy = false;
let savedPlan = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function taskStatus(t) {
  return t.status === 'needs_human' ? '已暂停' : esc(t.status);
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
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { code:data?.code });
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

let sequence = 0;

function renderNeeds() {
  const blocked = (state.tasks || []).filter((t) => ['needs_human', 'orphaned', 'ci_failed', 'imported_legacy'].includes(t.status));
  const cds = state.cooldowns || [];

  $('needsCount').textContent = blocked.length || '';
  $('blockedList').innerHTML = blocked.length ? blocked.map((t) => `
    <div class="row">
      <div>
        <div><strong>${esc(t.title || t.id)}</strong> <span class="badge warn">${taskStatus(t)}</span></div>
        <div class="meta">${esc(t.member)} | ci=${esc(t.ci_round ?? 0)}/${esc(t.max_ci_rounds ?? '—')} | ${esc(t.error_message || t.error_code || '')}</div>
      </div>
      <div class="actions">
        ${['orphaned', 'ci_failed', 'needs_human'].includes(t.status) ? `<button class="primary" data-resume="${esc(t.id)}">恢复</button>` : ''}
        <button class="danger" data-cancel="${esc(t.id)}">取消</button>
      </div>
    </div>`).join('') : '<div class="empty">暂无异常记录。</div>';

  $('cooldownsList').innerHTML = cds.length ? cds.map((c) => `
    <div class="row">
      <div><strong>${esc(c.member)}</strong> (${esc(c.channel)})</div>
      <div class="meta">等待至 ${esc(c.until_at)} | ${esc(c.reason)}</div>
    </div>`).join('') : '<div class="empty">目前没有成员在等待。</div>';
}

function renderRuns() {
  const tasks = state.tasks || [];
  $('runsCount').textContent = tasks.length || '';
  $('runsList').innerHTML = tasks.length ? tasks.map((t) => {
    const cls = t.status === 'completed' ? 'ok' : (['failed', 'orphaned'].includes(t.status) ? 'err' : 'warn');
    return `
      <div class="row" style="flex-direction:column;align-items:stretch">
        <div class="headline">
          <div>
            <strong>${esc(t.title || t.id)}</strong>
            <span class="badge ${cls}">${taskStatus(t)}</span>
            <span class="meta">${esc(t.id)} | ${esc(t.member)} | ci ${esc(t.ci_round ?? 0)}/${esc(t.max_ci_rounds ?? '—')}${t.branch_name ? ` | ${esc(t.branch_name)}` : ''}</span>
          </div>
          <div class="actions">
            ${['orphaned', 'ci_failed', 'needs_human'].includes(t.status) ? `<button class="primary" data-resume="${esc(t.id)}">恢复</button>` : ''}
            <button data-steer="${esc(t.id)}">补充指令</button>
            ${['running', 'dispatched', 'created', 'needs_human', 'orphaned'].includes(t.status) ? `<button class="danger" data-cancel="${esc(t.id)}">取消</button>` : ''}
          </div>
        </div>
        ${t.result_text ? `<pre>${esc(t.result_text.slice(0, 800))}</pre>` : ''}
        ${t.error_message ? `<div class="meta" style="color:var(--err)">${esc(t.error_code || '')}: ${esc(t.error_message)}</div>` : ''}
      </div>`;
  }).join('') : '<div class="empty">暂无运行记录。</div>';
}

async function refresh() {
  const ticket = ++sequence;
  try {
    const data = await api('/api/status', window.AbortSignal?.timeout ? { signal: window.AbortSignal.timeout(15000) } : {});
    if (ticket !== sequence) return;
    if (data.ok === false || !Array.isArray(data.tasks)) throw Error();
    state = data;
    if (savedPlan?.lookup) {
      const task = data.tasks.find(t => t.id === savedPlan.lookup);
      if (task) observeStart(savedPlan,task);
    }
    $('connection').textContent = '';
    $('healthBadge').textContent = '';
    $('version').textContent = `v${state.version}`;
    $('healthBadge').className = 'badge';
    const ac = state.audit_chain || { ok: false, count: 0 };
    $('auditBadge').textContent = `审计记录${ac.ok ? '连续' : '异常'}（${ac.count}）`;
    $('auditBadge').className = `badge ${ac.ok ? 'ok' : 'err'}`;
    if (!ac.ok) $('connection').textContent = '审计记录异常，请到系统页核对。';
    renderEngines();
    renderNeeds();
    renderRuns();
  } catch (err) {
    if (ticket !== sequence) return;
    $('connection').textContent = '无法更新本机状态。请检查服务后刷新。';
    $('healthBadge').textContent = '连接失败';
    $('healthBadge').className = 'badge err';
  }
}

const RUN_MODES = {
  true: {
    extra: { execute: true },
    err: '尚未收到任务回执，不会重复提交。',
    label: '已启动',
    guard: (onlyForm) => ({ onlyForm, block: '尚未收到任务回执，已暂停重复提交。' }),
  },
  false: {
    extra: { execute: false, issue_plan_handle: true },
    err: '计划不完整，请重新生成后再运行。',
    label: '计划已生成',
    guard: () => ({ block: '未收到可用的计划，请重新生成。' }),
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

function observeStart(pending, task) {
  if (!task?.id || savedPlan !== pending || (pending.lookup && task.id !== pending.lookup)) return;
  pending.lookup = task.id;
  if (!task.status || task.status === 'created') return;
  savedPlan = { onlyForm: pending.originalForm ?? pending.onlyForm, block: `已有任务 ${task.id}，未重复提交。` };
  toast(`已找回任务 ${task.id}，状态为 ${taskStatus(task)}。`);
}

// Lost POST responses are reconciled by exact identity, never by resending.
async function inspectStart(pending) {
  const url = pending.lookup ? '/api/runs/' + encodeURIComponent(pending.lookup)
    : pending.request ? '/api/status?request_id=' + encodeURIComponent(pending.request) : null;
  if (url) {
    try {
      const res = await api(url, window.AbortSignal?.timeout ? {signal:window.AbortSignal.timeout(5000)} : {}, 200);
      observeStart(pending,res.task);
    } catch { /* keep the original guarded request */ }
  }
  if (savedPlan === pending) toast(pending.block, true);
  refresh();
}

async function runSavedPlan(form, formJson) {
  if (savedPlan.block) return inspectStart(savedPlan);
  if (formJson !== savedPlan.formJson) return toast('任务要求已更改，请重新生成计划。', true);
  const { taskId, handle } = savedPlan;
  const pending = savedPlan = { originalForm: formJson, lookup: taskId, block: `尚未收到 ${taskId} 的启动回执，未重复提交。` };
  try {
    const res = await api(`/api/runs/${encodeURIComponent(taskId)}/start`, {
      method: 'POST', body: JSON.stringify({ plan_handle: handle, form }),
    }, 202);
    if (res.accepted !== true || res.task_id !== taskId) return inspectStart(pending);
  } catch (err) {
    if (!err?.code) return inspectStart(pending);
    savedPlan = { onlyForm: formJson, block: err.message };
    throw err;
  }
  refresh();
  savedPlan = { onlyForm: formJson, block: `计划 ${taskId} 已启动，未重复提交。` };
  toast(`已受理 ${taskId}`);
}

function directRequestId(execute, form) {
  if (!execute || form.file_sets.length > 1 || !window.crypto?.randomUUID) return undefined;
  return 'ui-' + window.crypto.randomUUID();
}

async function postNewRun(execute, form, formJson) {
  const mode = RUN_MODES[execute];
  setPlanPreview(null);
  savedPlan = mode.guard(formJson);
  const request = directRequestId(execute,form);
  if (request) savedPlan.request = request;
  let parsed;
  try {
    const res = await api('/api/runs', { method: 'POST', body: JSON.stringify({ ...form, ...mode.extra, request_id: request }) }, 201);
    parsed = parseRunReply(res, execute);
  } catch (err) {
    if (request && !err.code) return inspectStart(savedPlan);
    throw err;
  }
  if (!parsed) return request ? inspectStart(savedPlan) : toast(mode.err, true);
  savedPlan = execute ? null : { taskId: parsed.taskId, handle: parsed.handle, formJson };
  setPlanPreview(parsed.plan);
  toast(`${mode.label} ${parsed.taskId} (${parsed.plan.mode})`);
  refresh();
}

async function submitRun(execute) {
  if (runBusy) return;
  const form = readRunForm();
  if (!form.prompt) return toast('请先填写任务要求。', true);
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
  if (btn.id === 'btnReconcile') {
    try {
      const r = await api('/api/reconcile', { method: 'POST', body: '{}' });
      toast(`已核对，失联任务 ${r.orphaned_tasks.length} 项。`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.resume) {
    try {
      await api(`/api/runs/${encodeURIComponent(btn.dataset.resume)}/resume`, { method: 'POST', body: '{}' });
      toast(`正在从上次进度恢复 ${btn.dataset.resume}`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.cancel) {
    try {
      await api(`/api/runs/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST', body: '{}' });
      toast(`已取消 ${btn.dataset.cancel}`);
      refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (btn.dataset.steer) {
    const msg = window.prompt(`为 ${btn.dataset.steer} 补充指令`);
    if (!msg) return;
    try {
      const r = await api(`/api/runs/${encodeURIComponent(btn.dataset.steer)}/steer`, { method: 'POST', body: JSON.stringify({ message: msg }) });
      toast(`已通过 ${r.transport} 发送指令`);
      refresh();
    } catch (err) { toast(err.message, true); }
  }
});

// Local tools can write requests without emitting an HTTP event.
window.setInterval?.(() => {
  if (!document.hidden) refresh();
}, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
const sse = new EventSource('/api/events');
for (const ev of ['task', 'reconcile']) sse.addEventListener(ev, () => refresh());
refresh();
