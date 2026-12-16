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

const actions = new Map([
  ['external_send', ['允许将内容发到外部？', '内容会离开本机，需要你本人同意。', '发出后可能无法撤回。请核对接收方和完整内容。', '允许外发']],
  ['modify_production', ['允许更改正在运行的服务？', '这会影响本机的正式服务，需要你本人同意。', '请核对下方原始申请和恢复方法，服务可能暂时中断。', '允许更改服务']],
  ['merge_worktree', ['合并本机的修改？', '这会改动目标分支，需要你本人同意。', '需要撤销时，须另做一次回退。本次不授权推送。', '允许合并']],
  ['delete_branch', ['删除本地分支？', '这会移除分支名称，需要你本人同意。', '独有的提交可能难以找回。请先确认已有备份。', '允许删除分支']],
  ['delete_dirty_worktree', ['删除带有未提交修改的工作区？', '这会删除本地文件，需要你本人同意。', '未提交的内容可能永久丢失。请先确认已有备份。', '允许删除工作区']],
]);
const decisions = new Map([
  ['approved', '已同意，等待使用'], ['rejected', '已拒绝，本次不放行'],
  ['expired', '已过期，不能再使用'], ['consumed', '授权已使用，执行结果以实际回执为准'],
]);
// An explicit fragment is a view, never a decision or a fallback to the first item.
const address = () => window.location?.hash || '';
const addressedId = hash => /^#(?:approval=)?(apr_[0-9a-f]{12})$/.exec(hash)?.[1] || '';
let activeAddress = address();
let selected = addressedId(activeAddress);
let snapshot = '';
let busy = false;
let online = false;
let sequence = 0;
const uncertain = new Set();
const confirmed = new Set();
let resultSince = 0;
const expires = a => Date.parse(a.expires_at);
const statusOf = a => ['pending', 'approved'].includes(a.status) && expires(a) <= Date.now() ? 'expired' : a.status;
const short = s => String(s || '').slice(0, 9);
const keys = obj => Object.keys(obj).sort().join(',');
const hex = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s);

function sourceMatches(t, count) {
  const common = 'from,mode,permission,ref,repo,source,to,tree,url';
  if (keys(t) === common) return t.source === 'D:/workspace/' + t.repo;
  if (count !== 1 || t.repo !== 'collab-hub' || typeof t.source !== 'string'
      || keys(t) !== 'from,localRef,mode,permission,ref,repo,source,to,tree,url') return false;
  const parts = t.source.split('/');
  const [drive, users, profile, home, trees, name, repo] = parts;
  return parts.length === 7 && drive === 'C:' && users === 'Users' && /^[A-Za-z0-9_-]+$/.test(profile)
    && home === '.codex' && trees === 'worktrees' && /^[a-z0-9][a-z0-9-]*$/.test(name)
    && repo === t.repo && t.localRef === 'refs/heads/codex/' + name;
}

// Describe only the known fast-forward manifest. Other sends show their original scope.
const manifestOwners = new WeakMap();

async function identifyManifest(a) {
  const p = a.payload;
  if (a.action !== 'external_send' || typeof a.target_id !== 'string' || !/^github:[A-Za-z0-9-]+\/main:[a-f0-9]{64}$/.test(a.target_id)
    || !p || keys(p) !== 'adapter,installed,targets' || !Array.isArray(p.targets) || !p.targets.length
    || typeof p.adapter !== 'string' || !/^[a-f0-9]{64}$/.test(p.adapter)
    || typeof p.installed !== 'string' || !/^v\d+(?:[.-]\d+)+(?:-[a-z][a-z0-9]*)*-[a-f0-9]{7,40}$/.test(p.installed)
    || !window.crypto?.subtle) return;
  const owner = a.target_id.split(':')[1].split('/')[0];
  const matches = p.targets.every(t => t && sourceMatches(t, p.targets.length)
    && typeof t.repo === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(t.repo)
    && t.url === `https://github.com/${owner}/${t.repo}.git`
    && t.ref === 'refs/heads/main' && t.mode === 'fast-forward only' && t.permission === 'push'
    && hex(t.from) && hex(t.to) && hex(t.tree) && t.from !== t.to);
  if (!matches || new Set(p.targets.map(t => t.repo.toLowerCase())).size !== p.targets.length) return;
  const changes = p.targets.map(t => `${t.repo} ${short(t.from)} -> ${short(t.to)}`).join(', ');
  if (a.summary !== `GitHub ${owner} main only. Fast-forward once. ${changes}`) return;
  // Check internal consistency only. Neither digest authenticates the requester
  // or the software installed on the host. The native gate remains authoritative.
  const digest = async obj => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    const buffer = await window.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buffer), x => x.toString(16).padStart(2, '0')).join('');
  };
  const sorted = obj => Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  const bound = { action:a.action, target_id:a.target_id,
    payload:sorted({ ...p, targets:p.targets.map(sorted) }) };
  if (a.target_id === `github:${owner}/main:${await digest(p)}` && a.payload_sha256 === await digest(bound)) {
    manifestOwners.set(a, owner);
  }
}

function batchRows(targets) {
  return targets.map(t => `<div class="row repo">
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round">
      <path d="M4 18V5a2 2 0 012-2h13v14H6a2 2 0 000 4h13v-4M8 3v7l2-1 2 1V3"/>
    </svg>
    <div><strong>${esc(t.repo)}</strong><small>main</small></div>
    <div class="versions"><span title="${t.from}">${short(t.from)}</span>→<b title="${t.to}">${short(t.to)}</b></div>
  </div>`).join('');
}

function dashboardSwitch(a, p) {
  const name = s => typeof s === 'string' && /^v\d+-\d+-[a-z0-9-]+-[0-9a-f]{9}$/.test(s);
  return a.action === 'modify_production'
    && a.target_id === 'D:\\Apps\\CollabHub\\local\\dashboard-release.txt'
    && keys(p) === 'commit,dashboard_before,from,from_sha256,scope,selector_before,to,to_sha256'
    && name(p.from) && name(p.to) && p.to !== p.from && hex(p.commit) && p.to.endsWith(p.commit.slice(0, 9))
    && [p.from_sha256, p.to_sha256, p.dashboard_before, p.selector_before]
      .every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))
    && p.from_sha256 !== p.to_sha256
    && p.scope === 'Only switch selector and idle loopback dashboard 5290. Restore on failure. No other services.'
    && a.summary === `Only switch idle CollabHub 5290, ${p.from} -> ${p.to} commit ${p.commit}`;
}

function singleSource(t) {
  return `<div class="row"><span class="meta">来源目录</span><code>${esc(t.source)}</code></div>
    <div class="row"><span class="meta">本机分支</span><strong>${esc(t.localRef.slice(11))}</strong></div>
    <div class="row"><span class="meta">目标分支</span><strong>${esc(t.url.slice(8, -4))} / main</strong></div>
    <div class="row"><span class="meta">版本变化</span><div class="versions"><span title="${t.from}">${short(t.from)}</span>→<b title="${t.to}">${short(t.to)}</b></div></div>`;
}

function requestSheet(a) {
  const p = a.payload || {};
  const owner = manifestOwners.get(a);
  const single = owner && p.targets.length === 1 ? p.targets[0] : null;
  const singleName = single?.repo === 'collab-hub' ? 'CollabHub' : single?.repo;
  const release = dashboardSwitch(a, p);
  const action = actions.get(a.action);
  const [title, why, warning, allow] = owner ? [
    single ? `将 ${esc(singleName)} 同步到 GitHub？` : `将 ${p.targets.length} 个仓库同步到 GitHub？`,
    single?.localRef ? '申请从独立工作区更新远端主分支。代码将离开本机，需要你本人同意。' : `代码将发到 github.com/${owner}，需要你本人同意。`,
    single ? '申请保留原有提交。同步后，他人可能已下载代码，无法保证收回。' : '按申请保留已有提交。中途停止时，已同步的内容不会自动撤回。', '允许同步',
  ] : release ? [
    '切换本机 CollabHub 版本？', '申请仅在空闲时重启本机工作台（5290）。这会短暂中断页面，需要你本人同意。',
    '申请约定失败时恢复原版。请等重启回执，确认实际启用的版本。', '允许切换版本',
  ] : action || ['核对未知操作', '无法识别此申请。', '请先向申请方核实操作范围。', '同意'];
  const local = a.action !== 'external_send' && action;
  const scope = single?.localRef ? singleSource(single) : owner ? batchRows(p.targets) : release ? `
    <div class="row"><span class="meta">当前版本</span><code>${esc(p.from)}</code></div>
    <div class="row"><span class="meta">申请切换到</span><strong>${esc(p.to)}</strong></div>` : `
    <div class="row"><span class="meta">申请目标</span><code>${esc(a.target_id)}</code></div>
    ${local && p.repo_dir ? `<div class="row"><span class="meta">本机仓库</span><bdi>${esc(p.repo_dir)}</bdi></div>` : ''}
    ${a.action === 'merge_worktree' ? `<div class="row"><span class="meta">合入分支</span><bdi>${esc(p.base_ref)}　来自 ${esc(short(p.head_sha))}</bdi></div>` : ''}
    <div class="row"><span class="meta">申请说明</span><bdi>${esc(a.summary)}</bdi></div>`;
  const status = statusOf(a);
  const pending = status === 'pending';
  const until = Number.isFinite(expires(a)) ? new Date(expires(a)).toLocaleString('zh-CN', {
    month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false,
  }) : '';
  const unrecognized = a.action === 'external_send' && !owner
    && (String(a.target_id).startsWith('github:') || 'targets' in Object(p));
  const incomplete = !action || !a.payload_sha256 || !a.target_id || p._truncated || p._unserializable;
  const raw = esc(JSON.stringify(p, null, 2));
  const show = pending && ((!local && !owner && !(keys(p) === 'target' && p.target === a.target_id))
    || (a.action === 'modify_production' && !release));
  const caution = unrecognized ? '无法核对同步清单。请先检查原始申请，确认接收方、版本和范围。' : warning;
  return `<div class="title"><span class="reference">申请 <bdi>${esc(a.id)}</bdi></span>
      <small id="deadline">${pending && until ? '有效至 ' + until + '（本机时间）' : ''}</small></div>
    <h1>${pending ? title : esc(decisions.get(status) || status)}</h1>
    <p class="lead">${pending ? why : esc(title.replace('？', '')) + (owner ? ' ／ github.com/' + owner : '')}</p>
    ${status === 'expired' ? '<p class="risk">这张申请已失效。如仍需操作，请联系发起人核对后重新申请。</p>' : ''}
    <div class="scope">${scope}</div>
    ${pending ? `<p class="risk">${incomplete ? '申请信息不完整，无法核对。请联系申请方。' : caution}</p>` : ''}
    <details id="evidence"${show ? ' open' : ''}>
      <summary>查看完整申请与校验信息</summary>
      <p class="meta">申请编号　${esc(a.id)}<br>操作　${esc(a.action)}<br>SHA-256　${esc(a.payload_sha256)}</p>
      ${owner || release ? `<p class="meta">目标　<code>${esc(a.target_id)}</code><br>申请说明　${esc(a.summary)}</p>` : ''}
      <pre tabindex="0">${raw}</pre>
    </details>
    ${pending && state.paired ? `<div class="approval-actions">
      <small>仅限本次。按 Windows Hello 提示验证身份。</small>
      <button class="${String(a.action).startsWith('delete_') ? 'destructive' : 'primary'}" data-decide="approve"
        data-id="${esc(a.id)}" ${incomplete ? 'data-incomplete disabled' : ''}>${allow}</button>
      <button data-decide="reject" data-id="${esc(a.id)}">拒绝本次</button>
    </div>` : ''}`;
}

function lockControls() {
  const locked = busy || !online;
  $('choose').disabled = locked;
  $('btnAll').disabled = busy;
  $('btnPairHello').disabled = $('btnPairCode').disabled = $('pairCodeInput').disabled = locked;
  for (const b of $('approvalsList').querySelectorAll?.('[data-decide]') || []) {
    b.disabled = locked || uncertain.has(b.dataset.id) || b.hasAttribute('data-incomplete');
  }
}

function note(message, error = false) {
  $('notice').className = error ? 'err' : '';
  $('notice').textContent = message;
}

function showDeadline(a) {
  const line = $('deadline');
  const seconds = Math.ceil((expires(a) - Date.now()) / 1000);
  if (!line || !Number.isFinite(seconds) || seconds > 300) return;
  line.className = 'urgent';
  line.textContent = seconds > 0 ? `还有 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒到期` : '已到期';
}

function renderDesk(rows, pending) {
  const currentPending = pending.some(r => r.id === selected);
  if (currentPending || !selected) resultSince = 0;
  else resultSince ||= Date.now();
  // Never swap the target of a live decision. Leave a just-finished receipt
  // readable before showing the next request, and preserve open evidence.
  if (!activeAddress && (!selected || (pending.length && resultSince && Date.now() - resultSince >= 10000
      && !$('evidence')?.open && !uncertain.has(selected)))) {
    selected = pending[0]?.id || '';
    resultSince = 0;
    if (selected && !uncertain.has(selected)) note('');
  }
  const a = selected && rows.find(row => row.id === selected);
  const choices = [a, ...pending.filter(r => r.id !== selected)].filter(Boolean);
  const choose = $('choose');
  $('btnAll').hidden = !activeAddress;
  choose.hidden = !!activeAddress || choices.length < 2 && (!selected || !!a || !choices.length);
  $('queue').hidden = choose.hidden;
  choose.innerHTML = (a ? '' : '<option value="">选择其他申请</option>') + choices.map(r => {
    const name = manifestOwners.has(r) ? '同步到 GitHub' : actions.get(r.action)?.[3].slice(2) || '未知操作';
    return `<option value="${esc(r.id)}">${esc(name)} ／ ${esc(r.id)}</option>`;
  }).join('');
  choose.value = selected;
  const stamp = JSON.stringify([activeAddress, selected, state.paired, a, a && statusOf(a), manifestOwners.has(a)]);
  if (stamp !== snapshot) {
    snapshot = stamp;
    const missing = selected || activeAddress;
    $('approvalsList').innerHTML = a ? requestSheet(a) : `<div class="empty">
      <h1>${missing ? (selected ? '最近记录中找不到这张申请' : '申请链接的编号无效') : '暂无待确认申请'}</h1>
      <p>${missing ? esc(selected) + ' 请核对原始链接，或请发起人确认申请状态。' : '有新的申请时，会自动显示在这里。'}</p></div>`;
  }
  $('pairBar').style.display = state.paired || (activeAddress && !a) ? 'none' : 'flex';
  if (state.paired) $('pairCodeInput').value = '';
  if (a && statusOf(a) === 'pending') showDeadline(a);
  const history = rows.filter(r => statusOf(r) !== 'pending');
  $('recent').hidden = !history.length;
  $('history').innerHTML = history.map(r => `<div class="row"><strong>${esc(decisions.get(statusOf(r)) || r.status)}</strong>
    <span class="meta">${esc(r.id)}</span><div>${esc(r.target_id)}</div></div>`).join('') || '暂无记录';
  if (a && uncertain.has(a.id) && statusOf(a) !== 'pending') {
    uncertain.delete(a.id);
    note('已从最近记录核对结果。');
  }
  if (uncertain.has(selected)) note('未收到有效回执。请核对原申请，切勿重复提交。', true);
  lockControls();
}

function renderNeeds() {
  const pending = (state.approvals || []).filter((a) => statusOf(a) === 'pending');
  const blocked = (state.tasks || []).filter((t) => ['needs_human', 'orphaned', 'ci_failed', 'imported_legacy'].includes(t.status));
  const cds = state.cooldowns || [];

  $('pendingAprCount').textContent = String(pending.length);
  $('blockedCount').textContent = String(blocked.length);
  $('needsCount').textContent = pending.length || '';

  renderDesk(state.approvals, pending);

  $('blockedList').innerHTML = blocked.length ? blocked.map((t) => `
    <div class="row">
      <div>
        <div><strong>${esc(t.title || t.id)}</strong> <span class="badge warn">${esc(t.status)}</span></div>
        <div class="meta">${esc(t.member)} | ci=${esc(t.ci_round ?? 0)}/${esc(t.max_ci_rounds ?? '—')} | ${esc(t.error_message || t.error_code || '')}</div>
      </div>
      <div class="actions">
        ${['orphaned', 'ci_failed', 'needs_human'].includes(t.status) ? `<button class="primary" data-resume="${esc(t.id)}">恢复</button>` : ''}
        <button class="danger" data-cancel="${esc(t.id)}">取消</button>
      </div>
    </div>`).join('') : '<div class="empty">暂无需要处理的任务。</div>';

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
            <span class="badge ${cls}">${esc(t.status)}</span>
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
  if (busy) return;
  const ticket = ++sequence;
  try {
    const data = await api('/api/status', window.AbortSignal?.timeout ? { signal: window.AbortSignal.timeout(15000) } : {});
    if (ticket !== sequence) return;
    if (data.ok === false || !Array.isArray(data.approvals) || typeof data.paired !== 'boolean') throw Error();
    if (data.approvals.some(a => a.status === 'pending' && confirmed.has(a.id))) throw Error();
    if (new Set(data.approvals.map(a => a.id)).size !== data.approvals.length) throw Error();
    await Promise.all(data.approvals.map(identifyManifest));
    if (ticket !== sequence) return;
    state = data;
    online = true;
    $('connection').textContent = '';
    $('healthBadge').textContent = '';
    $('version').textContent = `v${state.version}`;
    $('healthBadge').className = 'badge';
    const ac = state.audit_chain || { ok: false, count: 0 };
    $('auditBadge').textContent = `审计记录${ac.ok ? '连续' : '异常'}（${ac.count}）`;
    $('auditBadge').className = `badge ${ac.ok ? 'ok' : 'err'}`;
    if (!ac.ok) $('connection').textContent = '审计记录异常，请到系统页核对。';
    $('pairBadge').textContent = state.paired ? '已配对' : '未配对';
    $('pairBadge').className = `badge ${state.paired ? '' : 'warn'}`;

    renderEngines();
    renderNeeds();
    renderRuns();
  } catch (err) {
    if (ticket !== sequence) return;
    online = false;
    lockControls();
    $('connection').textContent = '无法更新本机状态，已暂停审批。请检查服务后刷新。';
    $('pairBadge').textContent = '';
    $('healthBadge').textContent = '连接失败';
    $('healthBadge').className = 'badge err';
  }
}

const errors = new Map([
  ['WINHELLO_UNAVAILABLE', '本机暂不能使用 Windows Hello 配对，可改用控制台配对码。'],
  ['HUMAN_PRESENCE_FAILED', '未通过本人验证。本次未生效，请检查 Windows Hello 提示后重试。'],
  ['HUMAN_AUTH_REQUIRED', '配对已失效，请重新配对。'],
  ['INVALID_PAIRING_CODE', '配对码无效或已使用。请核对控制台，或使用 Windows Hello。'],
  ['PAIRING_LOCKED', '配对码已锁定。请改用 Windows Hello。'],
  ['APPROVAL_EXPIRED', '申请已过期，请核对原申请记录。'],
  ['APPROVAL_ALREADY_DECIDED', '此申请已有决定，请核对下方记录。'],
]);

async function respond(btn) {
  if (busy || !online || btn.disabled || activeAddress !== address()) return;
  const { id, decide } = btn.dataset;
  const row = state.approvals.find(r => r.id === selected);
  const pairing = !decide;
  const viaCode = btn.id === 'btnPairCode';
  const code = $('pairCodeInput').value.trim();
  if (pairing) {
    if (state.paired) return;
    if (viaCode && !code) return note('请输入控制台的一次性配对码。', true);
  } else if (!state.paired || !row || row.id !== id || statusOf(row) !== 'pending' || uncertain.has(id)) {
    return refresh();
  }
  busy = true;
  sequence++;
  lockControls();
  const body = pairing ? (viaCode ? { code } : { mode: 'winhello' }) : { approval_id: id, decision: decide };
  const purpose = pairing ? '配对浏览器' : (decide === 'approve' ? '同意本次申请' : '拒绝本次申请');
  note(viaCode ? '正在核对配对码…' : `正在等待 Windows Hello 验证（${purpose}）。请查看系统窗口，无需重复点击。`);
  $('notice').scrollIntoView({ block: 'nearest' });
  let pairedNow = false;
  try {
    const result = await api(pairing ? '/api/pair' : '/api/approvals', {
      method: 'POST', body: JSON.stringify(body), signal: window.AbortSignal?.timeout?.(120000),
    }, 200);
    if (pairing) {
      if (result.paired !== true) throw Error();
      $('pairCodeInput').value = '';
      pairedNow = true;
      note('配对已受理，正在核对浏览器状态…');
    } else {
      const receipt = result.approval;
      if (receipt?.id !== id || receipt.payload_sha256 !== row.payload_sha256
          || receipt.status !== (decide === 'approve' ? 'approved' : 'rejected')) throw Error();
      confirmed.add(id);
      row.status = receipt.status;
      note(decide === 'approve' ? '已记录你的同意。执行结果请看后续回执。' : '已记录你的拒绝。此申请不能再使用。');
      renderNeeds();
    }
  } catch (err) {
    if (errors.has(err.code)) note(errors.get(err.code), true);
    else if (pairing) note('配对结果不明，请刷新核对浏览器状态。', true);
    else {
      uncertain.add(id);
      note('未收到有效回执。请核对原申请，切勿重复提交。', true);
    }
  } finally {
    busy = false;
    if (activeAddress !== address()) await followAddress();
    else {
      online = false;
      lockControls();
      await refresh();
      if (pairedNow && online) {
        const pending = state.approvals.some(r => r.id === selected && statusOf(r) === 'pending');
        if (!state.paired) note('浏览器未保留配对状态。请检查本站 Cookie 设置并刷新。', true);
        else note(pending ? '浏览器已配对。请核对下方申请，再选择同意或拒绝。' : '浏览器已配对。');
      }
      if ($('viewNeeds').style.display !== 'none') $('notice').focus();
    }
  }
}

const RUN_MODES = {
  true: {
    extra: { execute: true },
    err: '任务是否送达尚不确定，请先查看近期任务。',
    label: '已启动',
    guard: (onlyForm) => ({ onlyForm, block: '上次运行结果不明，请先核对近期任务，避免重复运行。' }),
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

async function runSavedPlan(form, formJson) {
  if (savedPlan.block) return toast(savedPlan.block, true);
  if (formJson !== savedPlan.formJson) return toast('任务要求已更改，请重新生成计划。', true);
  const { taskId, handle } = savedPlan;
  savedPlan = { block: `已尝试启动 ${taskId}，请先核对近期任务。` };
  const res = await api(`/api/runs/${encodeURIComponent(taskId)}/start`, {
    method: 'POST',
    body: JSON.stringify({ plan_handle: handle, form }),
  }, 202);
  refresh();
  if (res.accepted !== true || res.task_id !== taskId) {
    return toast(`无法确认 ${taskId} 是否已启动，请先核对近期任务。`, true);
  }
  savedPlan = { onlyForm: formJson, block: `计划 ${taskId} 已启动，请核对近期任务。` };
  toast(`已受理 ${taskId}`);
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
  if (btn.id === 'btnAll' && !busy) {
    window.location.hash = '';
    return;
  }
  if (btn.id === 'btnPlan' || btn.id === 'btnExec') {
    if (e.detail > 1) return;
    return submitRun(btn.id === 'btnExec');
  }
  if (btn.id === 'btnPairHello' || btn.id === 'btnPairCode' || btn.dataset.decide) {
    if (e.detail > 1) return;
    return respond(btn);
  }
  if (btn.id === 'btnReconcile') {
    try {
      const r = await api('/api/reconcile', { method: 'POST', body: '{}' });
      toast(`已核对，失联任务 ${r.orphaned_tasks.length} 项，过期申请 ${r.expired_approvals} 项。`);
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

async function followAddress() {
  if (busy || activeAddress === address()) return;
  activeAddress = address();
  selected = addressedId(activeAddress);
  resultSince = 0;
  online = false;
  snapshot = '';
  note('');
  $('approvalsList').textContent = '正在核对申请编号…';
  $('pairBar').style.display = 'none';
  lockControls();
  setView('needs');
  await refresh();
}

window.addEventListener?.('hashchange', followAddress);
$('choose').onchange = () => {
  if (busy || !online) return;
  selected = $('choose').value;
  resultSince = 0;
  note('');
  renderNeeds();
};

// Expiry affects this view only. The server still checks its own clock.
window.setInterval?.(() => {
  if (busy || document.hidden || !online) return;
  const a = state.approvals.find(row => row.id === selected && row.status === 'pending');
  if (!a || !$('deadline') || !$('deadline').textContent) return;
  if (statusOf(a) === 'expired') {
    note('');
    renderNeeds();
  } else showDeadline(a);
}, 1000);
$('pairCodeInput').onkeydown = e => {
  if (e.key === 'Enter' && !e.repeat && !e.isComposing) $('btnPairCode').click();
};

// Local tools can write requests without emitting an HTTP event.
window.setInterval?.(() => {
  if (!document.hidden && !busy) refresh();
}, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
const sse = new EventSource('/api/events');
for (const ev of ['task', 'approval', 'reconcile']) sse.addEventListener(ev, () => refresh());
refresh();
