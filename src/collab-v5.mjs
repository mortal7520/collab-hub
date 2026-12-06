/**
 * CollabHub v5 — Unified Spatial Topology & Workbench Projection (`src/collab-v5.mjs`)
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildReviewInbox, canonicalDir, detectWorktreeCollisions, listHandoffContracts, matchesProjectScope } from './collab-v4.mjs';
import { WORKTREE_DIR, assertValidAgentId, assertValidGitRef, assertValidTaskId } from './config.mjs';
import { getMemberStatuses, isRegisteredAgent, logEvent, parseTaskRow } from './db.mjs';
import { clampInt, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { speculativeMergeTree } from './merge-queue.mjs';
import { getTaskStepStats } from './step-parser.mjs';
import { createWorktree, listWorktrees } from './worktree.mjs';

const ACTIVE_TASK_STATES = new Set(['running', 'dispatching', 'dispatched', 'created', 'needs_input', 'stalled', 'uncertain']);
const SCOPE_RE = /^[a-zA-Z0-9._:/-]{1,96}$/;
const MAX_LAYOUT_BYTES = 64 * 1024;
const mKey = (s) => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_');
const httpErr = (msg, statusCode, extra = {}) => Object.assign(new Error(msg), { statusCode, ...extra });

export function buildV5Topology(db, { projectDir = null, batchId = null } = {}) {
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;
  const projectBase = projectDir ? path.basename(String(projectDir)).toLowerCase() : null;
  const members = getMemberStatuses(db);
  const memberSet = new Set(members.map((m) => m.member));
  const inbox = buildReviewInbox(db, { projectDir });
  const collisionInfo = detectWorktreeCollisions(db, { projectDir });
  const handoffs = listHandoffContracts(db, { batchId, limit: 40 });
  const activeWorktrees = listWorktrees(db, { state: 'active' }).filter((w) => matchesProjectScope(w.repo_dir, scopeNorm));

  const countMap = (sql) => {
    const m = new Map();
    try { for (const r of db.prepare(sql).all()) m.set(r.task_id, Number(r.cnt || 0)); } catch { /* ignore */ }
    return m;
  };
  const logCounts = countMap('SELECT task_id, COUNT(*) AS cnt FROM task_logs GROUP BY task_id');
  const pendingSteers = countMap("SELECT task_id, COUNT(*) AS cnt FROM task_steering WHERE status = 'pending' GROUP BY task_id");

  let taskRows = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 60').all().map(parseTaskRow).filter((t) => matchesProjectScope(t.project_dir, scopeNorm));
  if (batchId) taskRows = taskRows.filter((t) => t.batch_id === batchId);
  const visibleTasks = [...taskRows.filter((t) => ACTIVE_TASK_STATES.has(t.state)), ...taskRows.filter((t) => !ACTIVE_TASK_STATES.has(t.state)).slice(0, 8)].slice(0, 24);
  const visibleTaskIds = new Set(visibleTasks.map((t) => t.task_id));

  let cursor = 'e0-l0';
  try {
    const ev = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
    const lg = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
    cursor = `e${ev}-l${lg}`;
  } catch { /* ignore */ }

  const stepStatsMap = getTaskStepStats(db, [...visibleTaskIds]);
  const nodes = [], edges = [];

  for (const m of members) {
    const act = visibleTasks.filter((t) => t.member === m.member && ACTIVE_TASK_STATES.has(t.state));
    nodes.push({ id: `agent:${m.member}`, kind: 'agent', label: m.name || m.member, status: m.state || 'idle', meta: { member: m.member, channel: m.channel, active_tasks: act.length, primary_task_id: act[0]?.task_id || null, cooldown_until: m.cooldown_until || null, detail: m.detail || '' } });
  }
  for (const t of visibleTasks) {
    const wt = activeWorktrees.find((w) => w.task_id === t.task_id), st = stepStatsMap.get(t.task_id);
    nodes.push({
      id: `task:${t.task_id}`, kind: 'task', label: t.title || t.task_id, status: t.state,
      meta: { task_id: t.task_id, member: t.member, batch_id: t.batch_id || null, branch_name: wt?.branch_name || t.branch_name || null, log_count: logCounts.get(t.task_id) || 0, steps_total: st?.total || 0, steps_done: st?.done || 0, steps_errors: st?.errors || 0, latest_step_kind: st?.latest_kind || null, latest_step_summary: st?.latest_summary || null, pending_steers: pendingSteers.get(t.task_id) || 0, updated_at: t.updated_at || t.created_at },
    });
    if (memberSet.has(t.member)) edges.push({ id: `assigned:${mKey(t.member)}:${t.task_id}`, kind: 'assigned_to', source: `agent:${t.member}`, target: `task:${t.task_id}`, animated: ACTIVE_TASK_STATES.has(t.state) });
    for (const depId of Array.isArray(t.depends_on) ? t.depends_on : []) {
      if (visibleTaskIds.has(depId)) edges.push({ id: `dep:${depId}:${t.task_id}`, kind: 'depends_on', source: `task:${depId}`, target: `task:${t.task_id}`, animated: false });
    }
  }
  for (const h of handoffs) {
    if (h.from_task_id && h.to_task_id && visibleTaskIds.has(h.from_task_id) && visibleTaskIds.has(h.to_task_id)) {
      edges.push({ id: `handoff:${h.contract_id}`, kind: 'handoff', source: `task:${h.from_task_id}`, target: `task:${h.to_task_id}`, label: h.validation_status, animated: h.validation_status === 'valid' });
    }
  }
  for (const w of activeWorktrees) {
    nodes.push({ id: `worktree:${w.task_id}`, kind: 'worktree', label: w.branch_name, status: w.verify_status || 'pending', meta: { task_id: w.task_id, member: w.member, branch_name: w.branch_name, base_ref: w.base_ref, reviewed_head_sha: w.reviewed_head_sha || null, verify_status: w.verify_status || 'pending', isolated_port: w.isolated_port ?? null } });
    if (visibleTaskIds.has(w.task_id)) edges.push({ id: `wt:${w.task_id}`, kind: 'edits_worktree', source: `task:${w.task_id}`, target: `worktree:${w.task_id}`, animated: false });
  }
  for (const col of collisionInfo.collisions || []) {
    edges.push({ id: `collision:${col.worktree_a.task_id}:${col.worktree_b.task_id}`, kind: 'semantic_collision', source: `worktree:${col.worktree_a.task_id}`, target: `worktree:${col.worktree_b.task_id}`, label: col.kind, animated: true });
  }
  for (const g of inbox.p0 || []) {
    nodes.push({ id: `gate:${g.kind}:${g.id}`, kind: 'gate', label: g.one_liner, status: g.kind, meta: { gate_id: g.id, gate_kind: g.kind, task_id: g.task_id || null, agent: g.agent, risk: g.risk || 'high', wait_ms: g.wait_ms || 0 } });
    if (g.task_id && visibleTaskIds.has(g.task_id)) edges.push({ id: `gate-link:${g.id}`, kind: 'blocked_by_gate', source: `task:${g.task_id}`, target: `gate:${g.kind}:${g.id}`, animated: true });
  }
  try {
    for (const c of db.prepare("SELECT * FROM room_claims WHERE status = 'active' ORDER BY updated_at DESC LIMIT 16").all()) {
      nodes.push({ id: `lock:${c.claim_id}`, kind: 'room_lock', label: c.path_glob, status: 'locked', meta: { claim_id: c.claim_id, room_id: c.room_id, owner_agent: c.owner_agent, task_scope: c.task_scope, lease_expires_at: c.lease_expires_at } });
      if (memberSet.has(c.owner_agent)) edges.push({ id: `lock-edge:${c.claim_id}`, kind: 'locks_path', source: `agent:${c.owner_agent}`, target: `lock:${c.claim_id}`, animated: false });
    }
  } catch { /* ignore */ }
  try {
    const assetsRaw = projectBase
      ? db.prepare('SELECT asset_id, project, kind, name, ref_path, meta_json FROM asset_nodes WHERE LOWER(project) = ? LIMIT 120').all(projectBase)
      : db.prepare('SELECT asset_id, project, kind, name, ref_path, meta_json FROM asset_nodes LIMIT 120').all();
    for (const a of assetsRaw.map((x) => ({ ...x, pagerank: Number(safeJsonParse(x.meta_json, {})?.pagerank || 0) })).sort((x, y) => y.pagerank - x.pagerank).slice(0, 8)) {
      nodes.push({ id: `module:${a.asset_id}`, kind: 'hot_module', label: a.name, status: 'indexed', meta: { asset_id: a.asset_id, ref_path: a.ref_path || a.name, pagerank: a.pagerank, project: a.project } });
    }
  } catch { /* ignore */ }

  return {
    cursor, generated_at: nowIso(), project_dir: projectDir || null, batch_id: batchId || null,
    summary: { nodes_count: nodes.length, edges_count: edges.length, agents_total: members.length, agents_ready: members.filter((m) => m.state !== 'offline').length, blocking_gates: (inbox.p0 || []).length, active_worktrees: activeWorktrees.length, collisions_count: collisionInfo.collision_count || 0 },
    nodes, edges,
  };
}

export function getUiLayout(db, scope) {
  const cleanScope = String(scope || '').trim();
  if (!SCOPE_RE.test(cleanScope)) throw httpErr('Invalid ui-layout scope identifier', 400);
  const row = db.prepare('SELECT scope, layout_json, updated_at FROM ui_layouts WHERE scope = ?').get(cleanScope);
  return row ? { scope: row.scope, layout: safeJsonParse(row.layout_json, null), updated_at: row.updated_at } : { scope: cleanScope, layout: null, updated_at: null };
}

export function saveUiLayout(db, { scope, layout }) {
  const cleanScope = String(scope || '').trim();
  if (!SCOPE_RE.test(cleanScope)) throw httpErr('Invalid ui-layout scope identifier', 400);
  if (!layout || typeof layout !== 'object') throw httpErr('layout object is required', 400);
  const serialized = JSON.stringify(layout);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_LAYOUT_BYTES) throw httpErr('ui-layout payload exceeds 64 KB limit', 413);
  const now = nowIso();
  db.prepare('INSERT INTO ui_layouts (scope, layout_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET layout_json=excluded.layout_json, updated_at=excluded.updated_at').run(cleanScope, serialized, now);
  return { scope: cleanScope, layout, updated_at: now };
}

export function updateTaskDependencies(db, { taskId, dependsOn = [] }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  if (!db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(safeTask)) throw httpErr(`Task not found: ${safeTask}`, 404);
  if (!Array.isArray(dependsOn)) throw httpErr('depends_on must be an array of task_id strings', 400);
  const cleanDeps = [], seen = new Set();
  for (const depRaw of dependsOn) {
    const depId = assertValidTaskId(depRaw, 'depends_on');
    if (depId === safeTask) throw httpErr(`Task ${safeTask} cannot depend on itself`, 400);
    if (seen.has(depId)) continue;
    if (!db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(depId)) throw httpErr(`Upstream dependency task not found: ${depId}`, 404);
    seen.add(depId); cleanDeps.push(depId);
  }
  const upstreamOf = new Map(db.prepare('SELECT task_id, depends_on_json FROM tasks').all().map((r) => [r.task_id, Array.isArray(safeJsonParse(r.depends_on_json, [])) ? safeJsonParse(r.depends_on_json, []) : []]));
  upstreamOf.set(safeTask, cleanDeps);
  const visited = new Set(), stack = cleanDeps.map((d) => ({ id: d, path: [safeTask, d] }));
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur.id === safeTask) throw httpErr(`Cycle detected in task dependencies: ${cur.path.join(' -> ')}`, 409, { code: 'DAG_CYCLE', cycle: cur.path });
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    for (const prev of upstreamOf.get(cur.id) || []) stack.push({ id: prev, path: [...cur.path, prev] });
  }
  const now = nowIso();
  runInTx(db, () => {
    db.prepare('UPDATE tasks SET depends_on_json = ?, updated_at = ? WHERE task_id = ?').run(JSON.stringify(cleanDeps), now, safeTask);
    logEvent(db, { eventType: 'task.dependencies_updated', actor: 'operator', taskId: safeTask, payload: { task_id: safeTask, depends_on: cleanDeps } });
  });
  return { task_id: safeTask, depends_on: cleanDeps, updated_at: now };
}

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...opts });
}

export function forkFromTraceCheckpoint(db, { sourceTaskId, fromStep = null, overrideMember = null, overridePrompt = null, injectSteering = null, reuseWorktreeBase = true, workspaceRoot, worktreeRoot = WORKTREE_DIR } = {}) {
  const cleanSourceId = assertValidTaskId(sourceTaskId, 'source_task_id');
  const rawSource = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cleanSourceId);
  if (!rawSource) throw httpErr(`Source task not found: ${cleanSourceId}`, 404);
  const source = parseTaskRow(rawSource);
  const targetMember = assertValidAgentId(overrideMember || source.member);
  if (!isRegisteredAgent(db, targetMember)) throw httpErr(`Unknown or disabled target agent: ${targetMember}`, 400);
  const promptText = String(overridePrompt || source.prompt || '').trim();
  if (!promptText) throw httpErr('Forked task prompt cannot be empty', 400);

  const newTaskId = `fork_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const cleanStep = fromStep != null && String(fromStep).trim() ? String(fromStep).trim().slice(0, 80) : null;
  const cleanSteering = injectSteering && String(injectSteering).trim() ? String(injectSteering).trim().slice(0, 2000) : null;
  const sourceWt = db.prepare('SELECT * FROM worktrees WHERE task_id = ? AND state = ?').get(cleanSourceId, 'active');
  let forkedWt = null, checkpointRef = null, checkpointSha = null, createdRef = false;

  try {
    if (reuseWorktreeBase !== false && sourceWt && fs.existsSync(sourceWt.worktree_path)) {
      const rawSha = runGit(sourceWt.worktree_path, ['rev-parse', 'HEAD']).trim();
      if (!/^[0-9a-f]{7,64}$/i.test(rawSha)) throw new Error(`Invalid checkpoint HEAD SHA on source worktree: ${rawSha}`);
      checkpointSha = rawSha; checkpointRef = `refs/collabhub/checkpoints/${newTaskId}`;
      runGit(sourceWt.repo_dir, ['update-ref', checkpointRef, checkpointSha]);
      createdRef = true;
      forkedWt = createWorktree(db, { taskId: newTaskId, repoDir: sourceWt.repo_dir, member: targetMember, baseRef: sourceWt.base_ref, workspaceRoot, worktreeRoot });
      runGit(forkedWt.worktree_path, ['reset', '--hard', checkpointSha]);
    }
    const now = nowIso(), title = (cleanStep ? `[Fork @ ${cleanStep}] ${source.title || cleanSourceId}` : `[Fork] ${source.title || cleanSourceId}`).slice(0, 200);
    const evidenceObj = { forked_from_task_id: cleanSourceId, forked_from_step: cleanStep, checkpoint_ref: checkpointRef, checkpoint_sha: checkpointSha };
    let steeringNote = null;
    runInTx(db, () => {
      const ch = db.prepare('SELECT channel FROM member_status WHERE member = ?').get(targetMember)?.channel || source.channel || 'manual';
      db.prepare(`INSERT INTO tasks (task_id, batch_id, parent_task_id, depends_on_json, project_dir, member, role, channel, title, prompt, state, branch_name, worktree_path, evidence_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?)`)
        .run(newTaskId, source.batch_id || null, cleanSourceId, JSON.stringify(Array.isArray(source.depends_on) ? source.depends_on : []), source.project_dir, targetMember, source.role || 'implementer', ch, title, promptText, forkedWt?.branch_name || null, forkedWt?.worktree_path || null, JSON.stringify(evidenceObj), now, now);
      if (cleanSteering) {
        const sid = `str_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        db.prepare("INSERT INTO task_steering (steering_id, task_id, actor, priority, instruction, status, created_at) VALUES (?, ?, 'operator', 'high', ?, 'pending', ?)").run(sid, newTaskId, cleanSteering, now);
        steeringNote = db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(sid);
      }
      logEvent(db, { eventType: 'task.forked', actor: 'operator', taskId: newTaskId, payload: { task_id: newTaskId, source_task_id: cleanSourceId, from_step: cleanStep, member: targetMember, branch_name: forkedWt?.branch_name || null, checkpoint_ref: checkpointRef, checkpoint_sha: checkpointSha } });
    });
    return { task: parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(newTaskId)), worktree: forkedWt, checkpoint_ref: checkpointRef, checkpoint_sha: checkpointSha, steering_note: steeringNote };
  } catch (err) {
    if (forkedWt) {
      try { runGit(forkedWt.repo_dir, ['worktree', 'remove', '--force', forkedWt.worktree_path], { stdio: 'ignore' }); } catch { /* best-effort */ }
      if (forkedWt.branch_name) try { runGit(forkedWt.repo_dir, ['branch', '-D', forkedWt.branch_name], { stdio: 'ignore' }); } catch { /* best-effort */ }
      try { db.prepare('DELETE FROM worktrees WHERE task_id = ?').run(newTaskId); } catch { /* ignore */ }
    }
    if (createdRef && checkpointRef && sourceWt?.repo_dir) try { runGit(sourceWt.repo_dir, ['update-ref', '-d', checkpointRef], { stdio: 'ignore' }); } catch { /* best-effort */ }
    throw err;
  }
}

function listDirtyPorcelainFiles(worktreePath) {
  try {
    const out = [];
    for (const line of String(runGit(worktreePath, ['status', '--porcelain', '-uall']) || '').split(/\r?\n/)) {
      if (line.length < 4) continue;
      let fp = line.slice(3).trim();
      if (fp.includes(' -> ')) fp = fp.split(' -> ').pop().trim();
      fp = fp.replace(/^"|"$/g, '').replaceAll('\\', '/');
      if (fp) out.push(fp);
    }
    return [...new Set(out)];
  } catch { return []; }
}

export function computeWorktreePreflightConflicts(db, { projectDir = null, maxWorktrees = 10, maxPairs = 15 } = {}) {
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;
  const allActive = listWorktrees(db, { state: 'active' }).filter((w) => matchesProjectScope(w.repo_dir, scopeNorm)).slice(0, clampInt(maxWorktrees, 1, 20, 10));
  const limitPairs = clampInt(maxPairs, 1, 30, 15);
  const inspected = [], baseConflicts = [], pairConflicts = [];
  for (const wt of allActive) {
    if (!wt?.worktree_path || !fs.existsSync(wt.worktree_path) || !wt?.repo_dir || !fs.existsSync(wt.repo_dir)) continue;
    let headSha, baseSha = null;
    try { headSha = runGit(wt.worktree_path, ['rev-parse', 'HEAD']).trim(); } catch { continue; }
    try { baseSha = runGit(wt.repo_dir, ['rev-parse', `${assertValidGitRef(wt.base_ref || 'HEAD')}^{commit}`]).trim(); } catch { baseSha = null; }
    const entry = { task_id: wt.task_id, branch_name: wt.branch_name, member: wt.member, repo_dir: wt.repo_dir, repo_key: canonicalDir(wt.repo_dir), base_ref: wt.base_ref || 'main', head_sha: headSha, base_sha: baseSha, dirty_files: listDirtyPorcelainFiles(wt.worktree_path) };
    inspected.push(entry);
    if (baseSha && headSha && headSha !== baseSha) {
      const check = speculativeMergeTree(wt.repo_dir, baseSha, headSha);
      if (!check.clean) baseConflicts.push({ task_id: wt.task_id, branch_name: wt.branch_name, member: wt.member, base_ref: entry.base_ref, conflict_files: check.conflict_files || [], error: check.error || null });
    }
  }
  let pairsChecked = 0;
  for (let i = 0; i < inspected.length && pairsChecked < limitPairs; i += 1) {
    for (let j = i + 1; j < inspected.length && pairsChecked < limitPairs; j += 1) {
      const a = inspected[i], b = inspected[j];
      if (a.repo_key !== b.repo_key || a.base_ref !== b.base_ref) continue;
      pairsChecked += 1;
      const check = speculativeMergeTree(a.repo_dir, a.head_sha, b.head_sha), bSet = new Set(b.dirty_files);
      const overlap = a.dirty_files.filter((f) => bSet.has(f));
      if (!check.clean || overlap.length > 0) {
        pairConflicts.push({
          worktree_a: { task_id: a.task_id, branch_name: a.branch_name, member: a.member }, worktree_b: { task_id: b.task_id, branch_name: b.branch_name, member: b.member },
          kind: !check.clean ? 'merge_tree_conflict' : 'uncommitted_overlap', conflict_files: [...new Set([...(check.conflict_files || []), ...overlap])].slice(0, 20), error: check.error || null,
        });
      }
    }
  }
  const totalConflicts = baseConflicts.length + pairConflicts.length;
  return { checked_at: nowIso(), worktrees_checked: inspected.length, pairs_checked: pairsChecked, base_conflicts: baseConflicts, pair_conflicts: pairConflicts, total_conflicts: totalConflicts, status: totalConflicts > 0 ? 'conflict' : 'clean' };
}
