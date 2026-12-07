import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertSafeId, boundedJson, makeError, nowIso, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { kvGet, kvSet, runInTx } from './db.mjs';
import { runEngineTurn, selectEngine, steerEngine } from '../drivers/index.mjs';
import { getActiveChild, getSelfIdentityAsync, isProcessIdentityAliveAsync, killProcessTree, killProcessTreeAsync } from './proc.mjs';

export const MAX_CI_ROUNDS = 2;
export const SERVER_BOOT_ID = `boot_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const BREAKER_WINDOW_MS = 5 * 60 * 1000;
const BREAKER_MAX_RESTARTS = 3;
const TERMINAL_STATES = new Set(['completed', 'cancelled']);
const PAUSE_ERROR_CODES = new Set(['REMOTE_WAIT_TIMEOUT', 'REMOTE_NEEDS_HUMAN', 'APPROVAL_REQUIRED', 'RATE_LIMITED', 'ENGINE_UNAVAILABLE', 'NO_AVAILABLE_ENGINE', 'CLIENT_UNSUPPORTED']);

function normPathKey(p) {
  return String(p || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

function areFileSetsDisjoint(fileSets = []) {
  if (!Array.isArray(fileSets) || fileSets.length < 2) return false;
  const seen = new Set();
  for (const set of fileSets) {
    if (!Array.isArray(set) || set.length === 0) return false;
    for (const raw of set) {
      const norm = normPathKey(raw);
      if (!norm) return false;
      for (const prev of seen) {
        if (prev === norm || prev.startsWith(`${norm}/`) || norm.startsWith(`${prev}/`)) return false;
      }
    }
    for (const raw of set) seen.add(normPathKey(raw));
  }
  return true;
}

export function planExecution(db, {
  prompt = '', member = 'auto', role = 'implementer', intent = 'implement',
  fileSets = [], requiredCapabilities = [], leasesAvailable = true,
} = {}) {
  const disjoint = areFileSetsDisjoint(fileSets);
  if (!disjoint || !leasesAvailable) {
    const chosen = selectEngine(db, { member, role, intent, requiredCapabilities, prompt });
    return {
      mode: 'single_agent',
      reason: !Array.isArray(fileSets) || fileSets.length < 2
        ? 'default_single_agent'
        : (!disjoint ? 'overlapping_file_sets_collapsed_to_single_agent' : 'mail_leases_unavailable'),
      domain: chosen.domain || null,
      required_capabilities: requiredCapabilities,
      workers: [{ index: 0, member: chosen.agent.id, family: chosen.agent.family, files: fileSets.flat().filter(Boolean) }],
      prompt_preview: String(prompt || '').slice(0, 120),
    };
  }

  const workers = [];
  const used = [];
  for (let i = 0; i < Math.min(fileSets.length, 4); i += 1) {
    let pick;
    try { pick = selectEngine(db, { member: 'auto', role, intent, exclude: used, requiredCapabilities, prompt }); }
    catch { pick = selectEngine(db, { member: 'auto', role, intent, requiredCapabilities, prompt }); }
    used.push(pick.agent.id);
    workers.push({ index: i, member: pick.agent.id, family: pick.agent.family, files: fileSets[i] });
  }
  return { mode: 'parallel_disjoint', reason: 'disjoint_file_sets_with_leases', required_capabilities: requiredCapabilities, workers };
}

function checkRestartCircuitBreaker(db, scopeKey, { maxRestarts = BREAKER_MAX_RESTARTS, windowMs = BREAKER_WINDOW_MS } = {}) {
  return runInTx(db, () => {
    const key = `breaker:${scopeKey}`;
    const cutoff = Date.now() - windowMs;
    const stamps = (kvGet(db, key, []) || []).filter((t) => Number(t) > cutoff);
    if (stamps.length >= maxRestarts) return { tripped: true, count: stamps.length, max: maxRestarts, window_ms: windowMs };
    stamps.push(Date.now());
    kvSet(db, key, stamps);
    return { tripped: false, count: stamps.length, max: maxRestarts };
  });
}

export function createTask(db, {
  id = null, title = '', prompt = '', member = 'auto', role = 'implementer', intent = 'implement',
  projectDir = process.cwd(), fileSets = [], requiredCapabilities = [], worktreePath = null,
  branchName = null, baseRef = null, batchId = null, parentId = null, maxCiRounds = MAX_CI_ROUNDS,
  pinned = null, verifyCmd = null, sandboxProfile = null, wantWorktree = false,
} = {}) {
  const taskId = id ? assertSafeId(id, 'task_id') : `t_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const isPinned = pinned !== null ? Boolean(pinned) : Boolean(member && member !== 'auto');
  const chosen = selectEngine(db, { member, role, intent, requiredCapabilities, prompt });
  const now = nowIso();
  const cappedCi = Math.max(1, Math.min(MAX_CI_ROUNDS, Number(maxCiRounds) || MAX_CI_ROUNDS));

  db.prepare(`INSERT INTO tasks
    (id, title, prompt, member, role, project_dir, status, parent_id, batch_id, worktree_path, branch_name, base_ref, file_set_json, boot_id, owner_pid, ci_round, max_ci_rounds, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    .run(taskId, String(title || prompt.slice(0, 80)), String(prompt || ''), chosen.agent.id, role, path.resolve(projectDir), parentId, batchId, worktreePath, branchName, baseRef, boundedJson(fileSets, 8192), SERVER_BOOT_ID, process.pid, cappedCi, now, now);

  kvSet(db, `constraints:${taskId}`, {
    intent, role, required_capabilities: requiredCapabilities,
    original_member: chosen.agent.id, pinned: isPinned,
    ...(wantWorktree ? { want_worktree: true } : {}),
    ...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
    ...(sandboxProfile ? { sandbox_profile: sandboxProfile } : {}),
  });
  return getTask(db, taskId);
}

export function attachTaskWorktree(db, taskId, { worktreePath, branchName, baseRef }) {
  db.prepare('UPDATE tasks SET worktree_path = ?, branch_name = ?, base_ref = ?, updated_at = ? WHERE id = ?')
    .run(worktreePath || null, branchName || null, baseRef || null, nowIso(), taskId);
  return getTask(db, taskId);
}

export function getTask(db, taskId) {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!row) return null;
  const steps = db.prepare('SELECT * FROM steps WHERE task_id = ? ORDER BY rowid ASC').all(taskId)
    .map((s) => ({ ...s, output: safeJsonParse(s.output_json, {}) }));
  return { ...row, file_set: safeJsonParse(row.file_set_json, []), constraints: kvGet(db, `constraints:${taskId}`, {}), steps };
}

export function listTasks(db, { status = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = status
    ? db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, cap)
    : db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(cap);
  return rows.map((r) => ({ ...r, file_set: safeJsonParse(r.file_set_json, []) }));
}

export async function runDurableStep(db, taskId, stepKey, kind, inputObj, fn) {
  const inputHash = sha256Hex(boundedJson(inputObj || {}, 16384));
  const existing = db.prepare('SELECT * FROM steps WHERE task_id = ? AND step_key = ?').get(taskId, stepKey);
  if (existing && existing.status === 'completed' && existing.input_hash === inputHash) {
    return { replayed: true, output: safeJsonParse(existing.output_json, {}) };
  }

  const owner = await getSelfIdentityAsync();
  const stepId = existing?.id || `stp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const now = nowIso();
  if (existing) {
    db.prepare("UPDATE steps SET status = 'running', input_hash = ?, owner_pid = ?, owner_pid_start_time = ?, attempts = attempts + 1, started_at = ?, finished_at = NULL WHERE id = ?")
      .run(inputHash, owner.pid, owner.start_time, now, stepId);
  } else {
    db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, owner_pid, owner_pid_start_time, attempts, started_at) VALUES (?, ?, ?, ?, 'running', ?, '{}', ?, ?, 1, ?)")
      .run(stepId, taskId, stepKey, kind, inputHash, owner.pid, owner.start_time, now);
  }

  try {
    const out = await fn({
      setPid: (pid, pidStartTime) => {
        db.prepare("UPDATE steps SET pid = ?, pid_start_time = ?, owner_pid = ?, owner_pid_start_time = ? WHERE id = ? AND status = 'running'")
          .run(pid, pidStartTime, owner.pid, owner.start_time, stepId);
        db.prepare("UPDATE tasks SET pid = ?, pid_start_time = ?, boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, updated_at = ? WHERE id = ? AND status = 'running'")
          .run(pid, pidStartTime, SERVER_BOOT_ID, owner.pid, owner.start_time, nowIso(), taskId);
      },
      setExternalRef: ({ external_id = null, session_id = null } = {}) => {
        db.prepare("UPDATE tasks SET external_id = COALESCE(?, external_id), session_id = COALESCE(?, session_id), updated_at = ? WHERE id = ? AND status = 'running'")
          .run(external_id, session_id, nowIso(), taskId);
      },
    });
    const doneAt = nowIso();
    const nextStepStatus = out?.pending_remote ? 'dispatched' : 'completed';
    db.prepare("UPDATE steps SET status = ?, output_json = ?, pid = NULL, pid_start_time = NULL, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running'")
      .run(nextStepStatus, boundedJson(out, 32768), nextStepStatus, doneAt, stepId);
    return { replayed: false, output: out };
  } catch (err) {
    db.prepare("UPDATE steps SET status = 'failed', output_json = ?, pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running'")
      .run(boundedJson({ error_code: err.code || 'STEP_FAILED', error_message: err.message }, 4096), nowIso(), stepId);
    throw err;
  }
}

function recordTaskFailure(db, taskId, err, { canFailover = true, agentId = null } = {}) {
  const nextSt = (err.is429 || PAUSE_ERROR_CODES.has(err.code)) ? 'needs_human' : 'failed';
  const msg = err.is429 && !canFailover
    ? `Pinned engine "${agentId || 'unknown'}" rate-limited (cooldown until ${err.cooldown?.until_at || 'n/a'}; pass allow_failover=true or member="auto" to switch): ${String(err.message || '').slice(0, 320)}`
    : String(err.message || '').slice(0, 500);
  db.prepare("UPDATE tasks SET status = ?, pid = NULL, pid_start_time = NULL, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running'")
    .run(nextSt, err.is429 ? 'RATE_LIMITED' : (err.code || 'EXEC_FAILED'), msg, nowIso(), nextSt, nowIso(), taskId);
  return getTask(db, taskId);
}

export function assertTaskResumable(task) {
  if (TERMINAL_STATES.has(task.status)) {
    throw makeError('TASK_ALREADY_TERMINAL', `Task "${task.id}" is already ${task.status} and cannot be re-executed`, { status_code: 409 });
  }
  const canReattachRemote = task.status === 'running' && task.boot_id && task.boot_id !== SERVER_BOOT_ID && Boolean(task.external_id);
  if (task.status === 'running' && !canReattachRemote) {
    throw makeError('TASK_ALREADY_RUNNING', `Task "${task.id}" is already running`, { status_code: 409 });
  }
  return { canReattachRemote };
}

/**
 * CAS-protected execution (Critical #5 fixed: selectEngine & ciRunner throws NEVER strand tasks in `running`).
 */
export async function executeTask(db, taskId, {
  intent = null, approvalId = null, dryRun = false, ciRunner = null, testExecutor = null,
  cfg = resolveRuntimeConfig(), allowFailover = null, sandboxProfile = null,
} = {}) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  const { canReattachRemote } = assertTaskResumable(task);

  const isRemoteReattach = (task.status === 'dispatched' || canReattachRemote) && Boolean(task.external_id);
  if (!isRemoteReattach) {
    const breaker = checkRestartCircuitBreaker(db, `task:${taskId}`);
    if (breaker.tripped) {
      db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'RESTART_BREAKER_TRIPPED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
        .run(`Circuit breaker tripped (${breaker.count}/${breaker.max} restarts)`, nowIso(), taskId);
      return getTask(db, taskId);
    }
  }

  const owner = await getSelfIdentityAsync();
  const claim = canReattachRemote
    ? db.prepare("UPDATE tasks SET boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, updated_at = ? WHERE id = ? AND status = 'running' AND boot_id = ?").run(SERVER_BOOT_ID, owner.pid, owner.start_time, nowIso(), taskId, task.boot_id)
    : db.prepare("UPDATE tasks SET status = 'running', boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, error_code = NULL, error_message = NULL, finished_at = NULL, updated_at = ? WHERE id = ? AND status IN ('created', 'orphaned', 'ci_failed', 'needs_human', 'dispatched', 'failed')").run(SERVER_BOOT_ID, owner.pid, owner.start_time, nowIso(), taskId);
  if (claim.changes !== 1) throw makeError('TASK_STATE_CONFLICT', `Task "${taskId}" state changed concurrently`, { status_code: 409 });

  const frozen = task.constraints || {};
  const effIntent = intent || frozen.intent || 'implement';
  const effSandbox = sandboxProfile || frozen.sandbox_profile || null;
  const reqCaps = Array.isArray(frozen.required_capabilities) ? frozen.required_capabilities : [];
  const canFailover = allowFailover !== null ? Boolean(allowFailover) : !Boolean(frozen.pinned);
  const maxAttempts = canFailover ? 3 : 1;
  const tried = [];
  let turnResult = null;
  let activeMember = task.member;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let agent = null;
    try {
      agent = attempt === 0
        ? selectEngine(db, { member: activeMember, role: task.role, intent: effIntent, requiredCapabilities: reqCaps, prompt: task.prompt }).agent
        : selectEngine(db, { member: 'auto', role: task.role, intent: effIntent, exclude: tried, requiredCapabilities: reqCaps, prompt: task.prompt }).agent;
      activeMember = agent.id;
      tried.push(agent.id);
      if (agent.id !== task.member) {
        db.prepare("UPDATE tasks SET member = ?, updated_at = ? WHERE id = ? AND status = 'running'").run(agent.id, nowIso(), taskId);
      }
      const step = await runDurableStep(db, taskId, `exec:${effIntent}:r${task.ci_round}`, 'engine_turn', { prompt: task.prompt, intent: effIntent, round: task.ci_round }, async ({ setPid, setExternalRef }) => (
        runEngineTurn(db, agent, {
          cwd: task.worktree_path || task.project_dir, prompt: task.prompt, role: task.role, intent: effIntent,
          sessionId: task.session_id, externalId: task.external_id || null, trackKey: taskId,
          approvalId, dryRun, sandboxProfile: effSandbox, cfg, testExecutor,
          onSpawn: ({ pid, pid_start_time }) => setPid(pid, pid_start_time),
          onExternalRef: setExternalRef,
        })
      ));
      turnResult = step.output;
      break;
    } catch (err) {
      if ((err.is429 || err.code === 'CLIENT_UNSUPPORTED') && canFailover && attempt + 1 < maxAttempts) continue;
      return recordTaskFailure(db, taskId, err, { canFailover, agentId: agent?.id || activeMember });
    }
  }

  if (!turnResult) {
    db.prepare("UPDATE tasks SET status = 'needs_human', pid = NULL, pid_start_time = NULL, error_code = 'ALL_ENGINES_RATE_LIMITED', error_message = 'All candidate engines rate-limited', updated_at = ? WHERE id = ? AND status = 'running'")
      .run(nowIso(), taskId);
    return getTask(db, taskId);
  }

  const stillRunning = db.prepare("UPDATE tasks SET session_id = COALESCE(?, session_id), external_id = COALESCE(?, external_id), result_text = ?, pid = NULL, pid_start_time = NULL, updated_at = ? WHERE id = ? AND status = 'running'")
    .run(turnResult.session_id || null, turnResult.external_id || null, String(turnResult.text || '').slice(0, 32000), nowIso(), taskId);
  if (stillRunning.changes !== 1) return getTask(db, taskId);

  if (turnResult.pending_remote) {
    db.prepare("UPDATE tasks SET status = 'dispatched', updated_at = ? WHERE id = ? AND status = 'running'").run(nowIso(), taskId);
    return getTask(db, taskId);
  }

  if (typeof ciRunner === 'function') {
    try {
      const ci = await advanceCiRound(db, taskId, ciRunner);
      return ci.task;
    } catch (err) {
      return recordTaskFailure(db, taskId, err, { canFailover: false, agentId: activeMember });
    }
  }

  db.prepare("UPDATE tasks SET status = 'completed', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .run(nowIso(), nowIso(), taskId);
  return getTask(db, taskId);
}

export async function advanceCiRound(db, taskId, ciRunner) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  const maxRounds = Math.min(MAX_CI_ROUNDS, Number(task.max_ci_rounds) || MAX_CI_ROUNDS);
  const nextRound = (Number(task.ci_round) || 0) + 1;

  if (nextRound > maxRounds) {
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'MAX_CI_ROUNDS_EXCEEDED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
      .run(`Stopped before CI round ${nextRound}: hard cap is ${maxRounds} rounds`, nowIso(), taskId);
    return { passed: false, stopped: true, task: getTask(db, taskId) };
  }

  const step = await runDurableStep(db, taskId, `ci:r${nextRound}`, 'ci_check', { round: nextRound, branch: task.branch_name }, () => ciRunner(task, nextRound));
  const passed = Boolean(step.output?.ok);
  const nextStatus = passed ? 'completed' : (nextRound >= maxRounds ? 'needs_human' : 'ci_failed');
  db.prepare("UPDATE tasks SET ci_round = ?, status = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status NOT IN ('cancelled', 'orphaned')")
    .run(nextRound, nextStatus, passed ? null : 'CI_FAILED', passed ? null : String(step.output?.summary || `CI failed at round ${nextRound}`).slice(0, 400), nowIso(), nextStatus, nowIso(), taskId);
  return { passed, stopped: nextStatus === 'needs_human', round: nextRound, task: getTask(db, taskId) };
}

export async function steerTask(db, taskId, message, cfg = resolveRuntimeConfig()) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  if (TERMINAL_STATES.has(task.status)) throw makeError('TASK_ALREADY_TERMINAL', `Cannot steer ${task.status} task`);
  const breaker = checkRestartCircuitBreaker(db, `steer:${taskId}`, { maxRestarts: 6 });
  if (breaker.tripped) throw makeError('STEER_RATE_LIMITED', 'Too many steer attempts in 5m window');

  const stepKey = `steer:${Date.now()}`;
  const res = await runDurableStep(db, taskId, stepKey, 'steer', { message: String(message || '').slice(0, 4000) }, () => steerEngine(db, task, message, cfg));
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(nowIso(), taskId);
  return { task_id: taskId, member: task.member, ...res.output };
}

export function cancelTask(db, taskId, reason = 'cancelled_by_user') {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  const active = getActiveChild(taskId);
  if (active) {
    killProcessTree(active);
  } else if (task.pid && task.pid !== process.pid) {
    // Verify PID + start_time before terminating an external PID (prevents Windows PID-reuse mis-kill)
    isProcessIdentityAliveAsync(task.pid, task.pid_start_time).then((same) => {
      if (same) return killProcessTreeAsync(task.pid);
    }).catch(() => {});
  }
  db.prepare("UPDATE tasks SET status = 'cancelled', pid = NULL, pid_start_time = NULL, error_code = 'CANCELLED', error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status != 'completed'")
    .run(String(reason).slice(0, 240), nowIso(), nowIso(), taskId);
  db.prepare("UPDATE steps SET status = 'cancelled', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE task_id = ? AND status = 'running'")
    .run(nowIso(), taskId);
  return getTask(db, taskId);
}
