/**
 * CollabHub v5 — Unified Spatial Topology & Workbench Projection (`src/collab-v5.mjs`)
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildReviewInbox,
  canonicalDir,
  detectWorktreeCollisions,
  listHandoffContracts,
  matchesProjectScope,
} from './collab-v4.mjs';
import {
  WORKTREE_DIR,
  assertValidAgentId,
  assertValidGitRef,
  assertValidTaskId,
} from './config.mjs';
import { getMemberStatuses, isRegisteredAgent, logEvent, parseTaskRow } from './db.mjs';
import { speculativeMergeTree } from './merge-queue.mjs';
import { getTaskStepStats } from './step-parser.mjs';
import { createWorktree, listWorktrees } from './worktree.mjs';

const ACTIVE_TASK_STATES = new Set(['running', 'dispatching', 'dispatched', 'created', 'needs_input', 'stalled', 'uncertain']);

export function buildV5Topology(db, { projectDir = null, batchId = null } = {}) {
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;
  const projectBase = projectDir ? path.basename(String(projectDir)).toLowerCase() : null;
  const members = getMemberStatuses(db);
  const inbox = buildReviewInbox(db, { projectDir });
  const collisionInfo = detectWorktreeCollisions(db, { projectDir });
  const handoffs = listHandoffContracts(db, { batchId, limit: 40 });
  const activeWorktrees = listWorktrees(db, { state: 'active' }).filter((w) => matchesProjectScope(w.repo_dir, scopeNorm));

  const logCounts = new Map();
  try {
    for (const r of db.prepare('SELECT task_id, COUNT(*) AS cnt FROM task_logs GROUP BY task_id').all()) {
      logCounts.set(r.task_id, Number(r.cnt || 0));
    }
  } catch { /* ignore */ }

  const pendingSteers = new Map();
  try {
    for (const r of db.prepare("SELECT task_id, COUNT(*) AS cnt FROM steering_notes WHERE status = 'pending' GROUP BY task_id").all()) {
      pendingSteers.set(r.task_id, Number(r.cnt || 0));
    }
  } catch { /* ignore */ }

  let taskRows = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 60').all().map(parseTaskRow);
  taskRows = taskRows.filter((t) => matchesProjectScope(t.project_dir, scopeNorm));
  if (batchId) taskRows = taskRows.filter((t) => t.batch_id === batchId);

  const visibleTasks = [
    ...taskRows.filter((t) => ACTIVE_TASK_STATES.has(t.state)),
    ...taskRows.filter((t) => !ACTIVE_TASK_STATES.has(t.state)).slice(0, 8),
  ].slice(0, 24);
  const visibleTaskIds = new Set(visibleTasks.map((t) => t.task_id));

  let cursor = 'e0-l0';
  try {
    const ev = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
    const lg = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
    cursor = `e${ev}-l${lg}`;
  } catch { /* ignore */ }

  const stepStatsMap = getTaskStepStats(db, [...visibleTaskIds]);

  const nodes = [];
  const edges = [];

  for (const m of members) {
    const activeForMember = visibleTasks.filter((t) => t.member === m.member && ACTIVE_TASK_STATES.has(t.state));
    nodes.push({
      id: `agent:${m.member}`,
      kind: 'agent',
      label: m.name || m.member,
      status: m.state || 'idle',
      meta: {
        member: m.member,
        channel: m.channel,
        active_tasks: activeForMember.length,
        primary_task_id: activeForMember[0]?.task_id || null,
        cooldown_until: m.cooldown_until || null,
        detail: m.detail || '',
      },
    });
  }

  for (const t of visibleTasks) {
    const wt = activeWorktrees.find((w) => w.task_id === t.task_id);
    const stepStats = stepStatsMap.get(t.task_id);
    nodes.push({
      id: `task:${t.task_id}`,
      kind: 'task',
      label: t.title || t.task_id,
      status: t.state,
      meta: {
        task_id: t.task_id,
        member: t.member,
        batch_id: t.batch_id || null,
        branch_name: wt?.branch_name || t.branch_name || null,
        log_count: logCounts.get(t.task_id) || 0,
        steps_total: stepStats?.total || 0,
        steps_done: stepStats?.done || 0,
        steps_errors: stepStats?.errors || 0,
        latest_step_kind: stepStats?.latest_kind || null,
        latest_step_summary: stepStats?.latest_summary || null,
        pending_steers: pendingSteers.get(t.task_id) || 0,
        updated_at: t.updated_at || t.created_at,
      },
    });
    if (members.some((m) => m.member === t.member)) {
      edges.push({
        id: `assigned:${mKey(t.member)}:${t.task_id}`,
        kind: 'assigned_to',
        source: `agent:${t.member}`,
        target: `task:${t.task_id}`,
        animated: ACTIVE_TASK_STATES.has(t.state),
      });
    }
    const deps = Array.isArray(t.depends_on) ? t.depends_on : [];
    for (const depId of deps) {
      if (visibleTaskIds.has(depId)) {
        edges.push({
          id: `dep:${depId}:${t.task_id}`,
          kind: 'depends_on',
          source: `task:${depId}`,
          target: `task:${t.task_id}`,
          animated: false,
        });
      }
    }
  }

  for (const h of handoffs) {
    if (h.from_task_id && h.to_task_id && visibleTaskIds.has(h.from_task_id) && visibleTaskIds.has(h.to_task_id)) {
      edges.push({
        id: `handoff:${h.contract_id}`,
        kind: 'handoff',
        source: `task:${h.from_task_id}`,
        target: `task:${h.to_task_id}`,
        label: h.validation_status,
        animated: h.validation_status === 'valid',
      });
    }
  }

  for (const w of activeWorktrees) {
    nodes.push({
      id: `worktree:${w.task_id}`,
      kind: 'worktree',
      label: w.branch_name,
      status: w.verify_status || 'pending',
      meta: {
        task_id: w.task_id,
        member: w.member,
        branch_name: w.branch_name,
        base_ref: w.base_ref,
        reviewed_head_sha: w.reviewed_head_sha || null,
        verify_status: w.verify_status || 'pending',
        isolated_port: w.isolated_port ?? null,
      },
    });
    if (visibleTaskIds.has(w.task_id)) {
      edges.push({
        id: `wt:${w.task_id}`,
        kind: 'edits_worktree',
        source: `task:${w.task_id}`,
        target: `worktree:${w.task_id}`,
        animated: false,
      });
    }
  }

  for (const col of collisionInfo.collisions || []) {
    edges.push({
      id: `collision:${col.worktree_a.task_id}:${col.worktree_b.task_id}`,
      kind: 'semantic_collision',
      source: `worktree:${col.worktree_a.task_id}`,
      target: `worktree:${col.worktree_b.task_id}`,
      label: col.kind,
      animated: true,
    });
  }

  for (const g of inbox.p0 || []) {
    nodes.push({
      id: `gate:${g.kind}:${g.id}`,
      kind: 'gate',
      label: g.one_liner,
      status: g.kind,
      meta: {
        gate_id: g.id,
        gate_kind: g.kind,
        task_id: g.task_id || null,
        agent: g.agent,
        risk: g.risk || 'high',
        wait_ms: g.wait_ms || 0,
      },
    });
    if (g.task_id && visibleTaskIds.has(g.task_id)) {
      edges.push({
        id: `gate-link:${g.id}`,
        kind: 'blocked_by_gate',
        source: `task:${g.task_id}`,
        target: `gate:${g.kind}:${g.id}`,
        animated: true,
      });
    }
  }

  try {
    const claims = db.prepare("SELECT * FROM room_claims WHERE status = 'active' ORDER BY updated_at DESC LIMIT 16").all();
    for (const c of claims) {
      nodes.push({
        id: `lock:${c.claim_id}`,
        kind: 'room_lock',
        label: c.path_glob,
        status: 'locked',
        meta: {
          claim_id: c.claim_id,
          room_id: c.room_id,
          owner_agent: c.owner_agent,
          task_scope: c.task_scope,
          lease_expires_at: c.lease_expires_at,
        },
      });
      if (members.some((m) => m.member === c.owner_agent)) {
        edges.push({
          id: `lock-edge:${c.claim_id}`,
          kind: 'locks_path',
          source: `agent:${c.owner_agent}`,
          target: `lock:${c.claim_id}`,
          animated: false,
        });
      }
    }
  } catch { /* ignore */ }

  try {
    const assetsRaw = projectBase
      ? db.prepare('SELECT asset_id, project, kind, name, ref_path, meta_json FROM asset_nodes WHERE LOWER(project) = ? LIMIT 120').all(projectBase)
      : db.prepare('SELECT asset_id, project, kind, name, ref_path, meta_json FROM asset_nodes LIMIT 120').all();
    const ranked = assetsRaw.map((a) => {
      let pr = 0;
      try { pr = Number(JSON.parse(a.meta_json || '{}').pagerank || 0); } catch {}
      return { ...a, pagerank: pr };
    }).sort((a, b) => b.pagerank - a.pagerank).slice(0, 8);
    for (const a of ranked) {
      nodes.push({
        id: `module:${a.asset_id}`,
        kind: 'hot_module',
        label: a.name,
        status: 'indexed',
        meta: {
          asset_id: a.asset_id,
          ref_path: a.ref_path || a.name,
          pagerank: a.pagerank,
          project: a.project,
        },
      });
    }
  } catch { /* ignore */ }

  const readyAgents = members.filter((m) => m.state !== 'offline').length;
  return {
    cursor,
    generated_at: new Date().toISOString(),
    project_dir: projectDir || null,
    batch_id: batchId || null,
    summary: {
      nodes_count: nodes.length,
      edges_count: edges.length,
      agents_total: members.length,
      agents_ready: readyAgents,
      blocking_gates: (inbox.p0 || []).length,
      active_worktrees: activeWorktrees.length,
      collisions_count: collisionInfo.collision_count || 0,
    },
    nodes,
    edges,
  };
}

function mKey(s) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

const SCOPE_RE = /^[a-zA-Z0-9._:/-]{1,96}$/;
const MAX_LAYOUT_BYTES = 64 * 1024;

export function getUiLayout(db, scope) {
  const cleanScope = String(scope || '').trim();
  if (!SCOPE_RE.test(cleanScope)) {
    throw Object.assign(new Error('Invalid ui-layout scope identifier'), { statusCode: 400 });
  }
  const row = db.prepare('SELECT scope, layout_json, updated_at FROM ui_layouts WHERE scope = ?').get(cleanScope);
  if (!row) {
    return { scope: cleanScope, layout: null, updated_at: null };
  }
  let parsed = null;
  try { parsed = JSON.parse(row.layout_json); } catch { parsed = null; }
  return { scope: row.scope, layout: parsed, updated_at: row.updated_at };
}

export function saveUiLayout(db, { scope, layout }) {
  const cleanScope = String(scope || '').trim();
  if (!SCOPE_RE.test(cleanScope)) {
    throw Object.assign(new Error('Invalid ui-layout scope identifier'), { statusCode: 400 });
  }
  if (!layout || typeof layout !== 'object') {
    throw Object.assign(new Error('layout object is required'), { statusCode: 400 });
  }
  const serialized = JSON.stringify(layout);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_LAYOUT_BYTES) {
    throw Object.assign(new Error('ui-layout payload exceeds 64 KB limit'), { statusCode: 413 });
  }
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO ui_layouts (scope, layout_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET
      layout_json = excluded.layout_json,
      updated_at = excluded.updated_at
  `).run(cleanScope, serialized, nowIso);
  return { scope: cleanScope, layout, updated_at: nowIso };
}

/**
 * Persistent task DAG edge editor with iterative cycle detection (`BG-5`).
 */
export function updateTaskDependencies(db, { taskId, dependsOn = [] }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const existing = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(safeTask);
  if (!existing) {
    throw Object.assign(new Error(`Task not found: ${safeTask}`), { statusCode: 404 });
  }
  if (!Array.isArray(dependsOn)) {
    throw Object.assign(new Error('depends_on must be an array of task_id strings'), { statusCode: 400 });
  }
  const cleanDeps = [];
  const seen = new Set();
  for (const depRaw of dependsOn) {
    const depId = assertValidTaskId(depRaw, 'depends_on');
    if (depId === safeTask) {
      throw Object.assign(new Error(`Task ${safeTask} cannot depend on itself`), { statusCode: 400 });
    }
    if (seen.has(depId)) continue;
    const depRow = db.prepare('SELECT task_id FROM tasks WHERE task_id = ?').get(depId);
    if (!depRow) {
      throw Object.assign(new Error(`Upstream dependency task not found: ${depId}`), { statusCode: 404 });
    }
    seen.add(depId);
    cleanDeps.push(depId);
  }

  // Build adjacency map (upstream -> downstream dependents OR task -> upstream deps)
  // Using edge task -> upstream deps: if a walk starting from cleanDeps reaches safeTask, adding (safeTask -> dep) forms a cycle!
  const upstreamOf = new Map();
  for (const row of db.prepare('SELECT task_id, depends_on_json FROM tasks').all()) {
    let arr = [];
    try { arr = row.depends_on_json ? JSON.parse(row.depends_on_json) : []; } catch { arr = []; }
    upstreamOf.set(row.task_id, Array.isArray(arr) ? arr : []);
  }
  upstreamOf.set(safeTask, cleanDeps);

  const visited = new Set();
  const stack = [...cleanDeps.map((d) => ({ id: d, path: [safeTask, d] }))];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur.id === safeTask) {
      throw Object.assign(new Error(`Cycle detected in task dependencies: ${cur.path.join(' -> ')}`), {
        statusCode: 409,
        code: 'DAG_CYCLE',
        cycle: cur.path,
      });
    }
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    for (const prev of upstreamOf.get(cur.id) || []) {
      stack.push({ id: prev, path: [...cur.path, prev] });
    }
  }

  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare('UPDATE tasks SET depends_on_json = ?, updated_at = ? WHERE task_id = ?').run(
      JSON.stringify(cleanDeps),
      nowIso,
      safeTask,
    );
    logEvent(db, {
      eventType: 'task.dependencies_updated',
      actor: 'operator',
      taskId: safeTask,
      payload: { task_id: safeTask, depends_on: cleanDeps },
    });
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  return { task_id: safeTask, depends_on: cleanDeps, updated_at: nowIso };
}

/**
 * Executable Checkpoint Fork & Counterfactual Branching (`BG-4`).
 * Creates a hidden Git ref (`refs/collabhub/checkpoints/<newTaskId>`), checks out a parallel
 * worktree at that exact commit SHA (when available), and atomically writes the forked task,
 * optional mid-flight steering note, and `task.forked` event inside one SQLite WAL transaction.
 */
export function forkFromTraceCheckpoint(db, {
  sourceTaskId,
  fromStep = null,
  overrideMember = null,
  overridePrompt = null,
  injectSteering = null,
  reuseWorktreeBase = true,
  workspaceRoot,
  worktreeRoot = WORKTREE_DIR,
} = {}) {
  const cleanSourceId = assertValidTaskId(sourceTaskId, 'source_task_id');
  const rawSource = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cleanSourceId);
  if (!rawSource) {
    throw Object.assign(new Error(`Source task not found: ${cleanSourceId}`), { statusCode: 404 });
  }
  const source = parseTaskRow(rawSource);
  const targetMember = overrideMember ? assertValidAgentId(overrideMember) : assertValidAgentId(source.member);
  if (!isRegisteredAgent(db, targetMember)) {
    throw Object.assign(new Error(`Unknown or disabled target agent: ${targetMember}`), { statusCode: 400 });
  }

  const newTaskId = `fork_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const promptText = String(overridePrompt || source.prompt || '').trim();
  if (!promptText) {
    throw Object.assign(new Error('Forked task prompt cannot be empty'), { statusCode: 400 });
  }
  const cleanStep = fromStep != null && String(fromStep).trim() ? String(fromStep).trim().slice(0, 80) : null;
  const cleanSteering = injectSteering && String(injectSteering).trim() ? String(injectSteering).trim().slice(0, 2000) : null;

  let forkedWt = null;
  let checkpointRef = null;
  let checkpointSha = null;
  let createdCheckpointRef = false;

  const sourceWt = db.prepare('SELECT * FROM worktrees WHERE task_id = ? AND state = ?').get(cleanSourceId, 'active');

  const cleanupPartialFork = () => {
    if (forkedWt) {
      try {
        execFileSync('git', ['--no-optional-locks', 'worktree', 'remove', '--force', forkedWt.worktree_path], {
          cwd: forkedWt.repo_dir,
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch { /* best-effort worktree cleanup */ }
      if (forkedWt.branch_name) {
        try {
          execFileSync('git', ['--no-optional-locks', 'branch', '-D', forkedWt.branch_name], {
            cwd: forkedWt.repo_dir,
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch { /* best-effort branch cleanup */ }
      }
      try { db.prepare('DELETE FROM worktrees WHERE task_id = ?').run(newTaskId); } catch { /* ignore */ }
    }
    if (createdCheckpointRef && checkpointRef && sourceWt?.repo_dir) {
      try {
        execFileSync('git', ['--no-optional-locks', 'update-ref', '-d', checkpointRef], {
          cwd: sourceWt.repo_dir,
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch { /* best-effort ref cleanup */ }
    }
  };

  try {
    if (reuseWorktreeBase !== false && sourceWt && fs.existsSync(sourceWt.worktree_path)) {
      const rawSha = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
        cwd: sourceWt.worktree_path,
        encoding: 'utf8',
        windowsHide: true,
      }).trim();
      if (!/^[0-9a-f]{7,64}$/i.test(rawSha)) {
        throw new Error(`Invalid checkpoint HEAD SHA on source worktree: ${rawSha}`);
      }
      checkpointSha = rawSha;
      checkpointRef = `refs/collabhub/checkpoints/${newTaskId}`;
      execFileSync('git', ['--no-optional-locks', 'update-ref', checkpointRef, checkpointSha], {
        cwd: sourceWt.repo_dir,
        encoding: 'utf8',
        windowsHide: true,
      });
      createdCheckpointRef = true;
      forkedWt = createWorktree(db, {
        taskId: newTaskId,
        repoDir: sourceWt.repo_dir,
        member: targetMember,
        baseRef: sourceWt.base_ref,
        workspaceRoot,
        worktreeRoot,
      });
      execFileSync('git', ['--no-optional-locks', 'reset', '--hard', checkpointSha], {
        cwd: forkedWt.worktree_path,
        encoding: 'utf8',
        windowsHide: true,
      });
    }

    const nowIso = new Date().toISOString();
    const title = cleanStep
      ? `[Fork @ ${cleanStep}] ${source.title || cleanSourceId}`
      : `[Fork] ${source.title || cleanSourceId}`;
    const evidenceObj = {
      forked_from_task_id: cleanSourceId,
      forked_from_step: cleanStep,
      checkpoint_ref: checkpointRef,
      checkpoint_sha: checkpointSha,
    };
    let steeringNote = null;

    db.exec('BEGIN IMMEDIATE;');
    try {
      const memberChannel = db.prepare('SELECT channel FROM member_status WHERE member = ?').get(targetMember)?.channel || source.channel || 'manual';
      db.prepare(`
        INSERT INTO tasks (
          task_id, batch_id, parent_task_id, depends_on_json, project_dir,
          member, role, channel, title, prompt, state,
          branch_name, worktree_path, evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?)
      `).run(
        newTaskId,
        source.batch_id || null,
        cleanSourceId,
        JSON.stringify(Array.isArray(source.depends_on) ? source.depends_on : []),
        source.project_dir,
        targetMember,
        source.role || 'implementer',
        memberChannel,
        title.slice(0, 200),
        promptText,
        forkedWt?.branch_name || null,
        forkedWt?.worktree_path || null,
        JSON.stringify(evidenceObj),
        nowIso,
        nowIso,
      );

      if (cleanSteering) {
        const steeringId = `str_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        db.prepare(`
          INSERT INTO task_steering (steering_id, task_id, actor, priority, instruction, status, created_at)
          VALUES (?, ?, 'operator', 'high', ?, 'pending', ?)
        `).run(steeringId, newTaskId, cleanSteering, nowIso);
        steeringNote = db.prepare('SELECT * FROM task_steering WHERE steering_id = ?').get(steeringId);
      }

      logEvent(db, {
        eventType: 'task.forked',
        actor: 'operator',
        taskId: newTaskId,
        payload: {
          task_id: newTaskId,
          source_task_id: cleanSourceId,
          from_step: cleanStep,
          member: targetMember,
          branch_name: forkedWt?.branch_name || null,
          checkpoint_ref: checkpointRef,
          checkpoint_sha: checkpointSha,
        },
      });
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw txErr;
    }

    const task = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(newTaskId));
    return {
      task,
      worktree: forkedWt,
      checkpoint_ref: checkpointRef,
      checkpoint_sha: checkpointSha,
      steering_note: steeringNote,
    };
  } catch (err) {
    cleanupPartialFork();
    throw err;
  }
}

function runGitReadOnly(cwd, args) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function listDirtyPorcelainFiles(worktreePath) {
  try {
    const raw = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '-uall'], {
      cwd: worktreePath,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const out = [];
    for (const line of String(raw || '').split(/\r?\n/)) {
      if (line.length < 4) continue;
      let filePart = line.slice(3).trim();
      if (filePart.includes(' -> ')) {
        filePart = filePart.split(' -> ').pop().trim();
      }
      filePart = filePart.replace(/^"|"$/g, '').replaceAll('\\', '/');
      if (filePart) out.push(filePart);
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

/**
 * Live Speculative `git merge-tree` Pre-Flight (`BG-6`).
 * Checks active isolated worktrees against their base branch and pairwise across active
 * worktrees sharing the same repo + base_ref without mutating any refs or working trees.
 */
export function computeWorktreePreflightConflicts(db, {
  projectDir = null,
  maxWorktrees = 10,
  maxPairs = 15,
} = {}) {
  const scopeNorm = projectDir ? canonicalDir(projectDir) : null;
  const limitWt = Math.max(1, Math.min(20, Number(maxWorktrees) || 10));
  const limitPairs = Math.max(1, Math.min(30, Number(maxPairs) || 15));

  const allActive = listWorktrees(db, { state: 'active' })
    .filter((w) => matchesProjectScope(w.repo_dir, scopeNorm))
    .slice(0, limitWt);

  const inspected = [];
  const baseConflicts = [];

  for (const wt of allActive) {
    if (!wt?.worktree_path || !fs.existsSync(wt.worktree_path) || !wt?.repo_dir || !fs.existsSync(wt.repo_dir)) {
      continue;
    }
    let headSha = null;
    let baseSha = null;
    try {
      headSha = runGitReadOnly(wt.worktree_path, ['rev-parse', 'HEAD']);
    } catch {
      continue;
    }
    try {
      const safeBase = assertValidGitRef(wt.base_ref || 'HEAD');
      baseSha = runGitReadOnly(wt.repo_dir, ['rev-parse', `${safeBase}^{commit}`]);
    } catch {
      baseSha = null;
    }

    const dirtyFiles = listDirtyPorcelainFiles(wt.worktree_path);
    const entry = {
      task_id: wt.task_id,
      branch_name: wt.branch_name,
      member: wt.member,
      repo_dir: wt.repo_dir,
      repo_key: canonicalDir(wt.repo_dir),
      base_ref: wt.base_ref || 'main',
      head_sha: headSha,
      base_sha: baseSha,
      dirty_files: dirtyFiles,
    };
    inspected.push(entry);

    if (baseSha && headSha && headSha !== baseSha) {
      const check = speculativeMergeTree(wt.repo_dir, baseSha, headSha);
      if (!check.clean) {
        baseConflicts.push({
          task_id: wt.task_id,
          branch_name: wt.branch_name,
          member: wt.member,
          base_ref: wt.base_ref || 'main',
          conflict_files: check.conflict_files || [],
          error: check.error || null,
        });
      }
    }
  }

  const pairConflicts = [];
  let pairsChecked = 0;

  for (let i = 0; i < inspected.length && pairsChecked < limitPairs; i += 1) {
    for (let j = i + 1; j < inspected.length && pairsChecked < limitPairs; j += 1) {
      const a = inspected[i];
      const b = inspected[j];
      if (a.repo_key !== b.repo_key || a.base_ref !== b.base_ref) continue;
      pairsChecked += 1;

      const check = speculativeMergeTree(a.repo_dir, a.head_sha, b.head_sha);
      const bDirtySet = new Set(b.dirty_files);
      const uncommittedOverlap = a.dirty_files.filter((f) => bDirtySet.has(f));

      if (!check.clean || uncommittedOverlap.length > 0) {
        pairConflicts.push({
          worktree_a: { task_id: a.task_id, branch_name: a.branch_name, member: a.member },
          worktree_b: { task_id: b.task_id, branch_name: b.branch_name, member: b.member },
          kind: !check.clean ? 'merge_tree_conflict' : 'uncommitted_overlap',
          conflict_files: [...new Set([...(check.conflict_files || []), ...uncommittedOverlap])].slice(0, 20),
          error: check.error || null,
        });
      }
    }
  }

  const totalConflicts = baseConflicts.length + pairConflicts.length;
  return {
    checked_at: new Date().toISOString(),
    worktrees_checked: inspected.length,
    pairs_checked: pairsChecked,
    base_conflicts: baseConflicts,
    pair_conflicts: pairConflicts,
    total_conflicts: totalConflicts,
    status: totalConflicts > 0 ? 'conflict' : 'clean',
  };
}
