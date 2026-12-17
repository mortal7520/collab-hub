import { advanceBackground } from './wake.mjs';
import { nowIso, resolveRuntimeConfig } from './config.mjs';
import { clearExpiredCooldowns, kvGet, listAgents, runInTx } from './db.mjs';
import { probeEngines, runEngineTurn } from '../drivers/index.mjs';
import { expireStaleApprovals } from './gates.mjs';
import { isProcessIdentityAliveAsync, killProcessTreeAsync } from './proc.mjs';
import { hasActiveRemoteExecution, SERVER_BOOT_ID } from './runtime.mjs';
import {
  dispatchQueuedBatchTasks, finalizeDispatchedRemoteTask, isTaskRemoteLeaseActive,
  releaseOrphanMailLeaseKey, releasePersistedTaskMailLease, renewPersistedTaskMailLease, selectUniqueDispatchedStep,
} from './workflow.mjs';

const TERMINAL_REMOTE_ERROR_CODES = new Set(['MUSE_TASK_FAILED', 'DSH_RUN_FAILED', 'CODEX_CLOUD_FAILED', 'JULES_FAILED']);

async function isSiblingOwnerAlive(row, currentBootId, isAlive) {
  if (!row.owner_pid) return false;
  if (row.owner_pid === process.pid) return Boolean(row.boot_id === currentBootId);
  return Boolean(await isAlive(row.owner_pid, row.owner_pid_start_time, { failSafeOnProbeError: true }));
}

function tryOrphanTaskAtomically(db, t, agentById, { now, errorCode, errorMessage }) {
  return runInTx(db, () => {
    const fresh = db.prepare('SELECT id, member, status, exec_gen, external_id, remote_active, pid, pid_start_time, owner_pid, owner_pid_start_time, boot_id FROM tasks WHERE id = ?').get(t.id);
    if (!fresh) return false;
    const sameIdentity = fresh.status === t.status
      && fresh.member === t.member
      && Number(fresh.exec_gen || 0) === Number(t.exec_gen || 0)
      && (fresh.external_id ?? null) === (t.external_id ?? null)
      && Number(fresh.remote_active || 0) === Number(t.remote_active || 0)
      && (fresh.pid ?? null) === (t.pid ?? null)
      && (fresh.pid_start_time ?? null) === (t.pid_start_time ?? null)
      && (fresh.owner_pid ?? null) === (t.owner_pid ?? null)
      && (fresh.owner_pid_start_time ?? null) === (t.owner_pid_start_time ?? null)
      && (fresh.boot_id ?? null) === (t.boot_id ?? null);
    if (!sameIdentity) return false;
    const freshDriver = agentById.get(fresh.member)?.driver || null;
    if (hasActiveRemoteExecution(db, fresh, freshDriver)) return false;
    const upd = db.prepare("UPDATE tasks SET status = 'orphaned', remote_active = 0, pid = NULL, pid_start_time = NULL, error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND member = ? AND status = ? AND exec_gen = ? AND external_id IS ? AND remote_active = ? AND pid IS ? AND pid_start_time IS ? AND owner_pid IS ? AND owner_pid_start_time IS ? AND boot_id IS ?")
      .run(errorCode, errorMessage, now, t.id, t.member, t.status, Number(t.exec_gen || 0), t.external_id ?? null, Number(t.remote_active || 0), t.pid ?? null, t.pid_start_time ?? null, t.owner_pid ?? null, t.owner_pid_start_time ?? null, t.boot_id ?? null);
    return upd.changes === 1;
  });
}

/**
 * Owner-PID-safe K8s reconciler (P0-1 + Critical #2 + Important #9):
 * - NEVER kills or orphans a task owned by a live sibling process (fail-safe on transient Windows probe errors)
 * - Strict CAS `WHERE id = ? AND status IN (...) AND pid IS ? AND owner_pid IS ? AND boot_id IS ?`
 *   checked BEFORE killing `t.pid` (never kills on lost race or self PID)
 * - Preserves async remote tasks ONLY when `external_id` exists; updates both `tasks` & `steps` on poll completion/failure
 */
export async function reconcileOnce(db, {
  isAlive = isProcessIdentityAliveAsync, currentBootId = SERVER_BOOT_ID,
  pollRemote = false, dispatchQueued = pollRemote, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const now = nowIso();
  const orphanedTasks = [];
  const killedSurvivors = [];
  const preservedRemoteTasks = [];
  const preservedSiblingTasks = [];
  const polledRemoteTasks = [];
  const orphanedSteps = [];
  const agentById = new Map(listAgents(db).map((a) => [a.id, a]));

  const runningTasks = db.prepare("SELECT id, batch_id, member, pid, pid_start_time, boot_id, owner_pid, owner_pid_start_time, exec_gen, external_id, remote_active, session_id, project_dir, worktree_path, status, updated_at FROM tasks WHERE status IN ('running', 'dispatched', 'finalizing')").all();
  for (const t of runningTasks) {
    const agent = agentById.get(t.member);
    const hasRemoteRef = hasActiveRemoteExecution(db, t, agent?.driver);
    const staleBoot = Boolean(t.boot_id && currentBootId && t.boot_id !== currentBootId);

    if (hasRemoteRef) {
      if (staleBoot) preservedRemoteTasks.push({ task_id: t.id, member: t.member, external_id: t.external_id });
      if (pollRemote && t.status === 'dispatched' && agent) {
        await pollOneDispatchedTask(db, agent, t, cfg, polledRemoteTasks, testExecutor);
      }
      continue;
    }

    if (t.owner_pid && t.owner_pid !== process.pid && await isSiblingOwnerAlive(t, currentBootId, isAlive)) {
      preservedSiblingTasks.push({ task_id: t.id, owner_pid: t.owner_pid, worker_pid: t.pid || null });
      continue;
    }

    const ownerDead = Boolean(t.owner_pid && t.owner_pid !== process.pid);
    if (t.status === 'finalizing') {
      const ageMs = Date.now() - Date.parse(t.updated_at || now);
      if (ownerDead || staleBoot || ageMs > 300_000) {
        const upd = db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'SNAPSHOT_FAILED', error_message = ?, updated_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ? AND owner_pid IS ? AND boot_id IS ?")
          .run('Owner exited during worktree snapshot; resume to retry snapshot without re-running engine', now, t.id, t.exec_gen, t.owner_pid, t.boot_id);
        if (upd.changes === 1) orphanedTasks.push(t.id);
      }
      continue;
    }

    const alive = t.pid ? await isAlive(t.pid, t.pid_start_time, { failSafeOnProbeError: !ownerDead && !staleBoot }) : false;
    const ageMs = Date.now() - Date.parse(t.updated_at || now);

    if ((ownerDead || staleBoot) && t.pid && alive) {
      const msg = ownerDead
        ? `Owner PID=${t.owner_pid} died; terminated surviving worker PID=${t.pid}`
        : `Terminated surviving child PID=${t.pid} from previous hub boot`;
      if (tryOrphanTaskAtomically(db, t, agentById, { now, errorCode: 'ORPHAN_PRIOR_BOOT_KILLED', errorMessage: msg })) {
        if (t.pid !== process.pid) await killProcessTreeAsync(t.pid);
        killedSurvivors.push({ task_id: t.id, pid: t.pid });
        orphanedTasks.push(t.id);
      }
      continue;
    }

    const shouldOrphan = (t.pid && !alive) || ownerDead || (staleBoot && !t.pid) || (!t.pid && ageMs > 300_000);
    if (shouldOrphan) {
      const msg = t.pid ? `Process PID=${t.pid} exited or crashed before completion` : 'Worker disappeared without live PID';
      if (tryOrphanTaskAtomically(db, t, agentById, { now, errorCode: 'ORPHAN_PROCESS_DEAD', errorMessage: msg })) {
        orphanedTasks.push(t.id);
      }
    }
  }

  const runningSteps = db.prepare("SELECT s.id, s.task_id, s.kind, s.exec_gen AS step_exec_gen, s.pid, s.pid_start_time, s.owner_pid, s.owner_pid_start_time, s.attempts, s.started_at, t.boot_id, t.member, t.status AS task_status, t.exec_gen AS task_exec_gen, t.external_id, t.remote_active FROM steps s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.status = 'running'").all();
  for (const s of runningSteps) {
    const stepDriver = agentById.get(s.member)?.driver;
    const sameStepGen = Number(s.step_exec_gen || 0) === Number(s.task_exec_gen || 0);
    const hasRemoteRef = s.kind !== 'ci_check' && sameStepGen && hasActiveRemoteExecution(
      db,
      { id: s.task_id, status: s.task_status, exec_gen: s.task_exec_gen, member: s.member, external_id: s.external_id, remote_active: s.remote_active },
      stepDriver,
    );
    if (hasRemoteRef) continue;
    if (s.owner_pid && s.owner_pid !== process.pid && await isSiblingOwnerAlive(s, currentBootId, isAlive)) continue;
    const ownerDead = Boolean(s.owner_pid && s.owner_pid !== process.pid);
    const staleBoot = Boolean(s.boot_id && currentBootId && s.boot_id !== currentBootId);
    const alive = s.pid ? await isAlive(s.pid, s.pid_start_time, { failSafeOnProbeError: !ownerDead && !staleBoot }) : false;
    const ageMs = Date.now() - Date.parse(s.started_at || now);
    if ((s.pid && !alive) || ownerDead || staleBoot || (!s.pid && ageMs > 300_000)) {
      const orphanedStep = runInTx(db, () => {
        if (s.kind !== 'ci_check') {
          const curT = db.prepare('SELECT id, member, status, exec_gen, external_id, remote_active FROM tasks WHERE id = ?').get(s.task_id);
          const freshDriver = curT ? (agentById.get(curT.member)?.driver || stepDriver) : stepDriver;
          if (curT && Number(s.step_exec_gen || 0) === Number(curT.exec_gen || 0) && hasActiveRemoteExecution(db, curT, freshDriver)) {
            return false;
          }
        }
        const upd = db.prepare("UPDATE steps SET status = 'orphaned', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running' AND pid IS ? AND pid_start_time IS ? AND owner_pid IS ? AND owner_pid_start_time IS ? AND attempts = ?")
          .run(now, s.id, s.pid, s.pid_start_time, s.owner_pid, s.owner_pid_start_time, s.attempts);
        return upd.changes === 1;
      });
      if (orphanedStep) orphanedSteps.push(s.id);
    }
  }

  // Sweep persisted mail leases: retry pending/terminal releases AND renew active remote leases past half TTL
  const persistedLeases = db.prepare("SELECT key FROM kv WHERE key LIKE 'mail_lease:%'").all();
  for (const row of persistedLeases) {
    const tid = row.key.slice('mail_lease:'.length);
    const rec = kvGet(db, row.key, null);
    const tRow = db.prepare('SELECT status, error_code, external_id, remote_active FROM tasks WHERE id = ?').get(tid);
    if (!tRow || rec?.pending_release || ['completed', 'cancelled'].includes(tRow.status)) {
      await releasePersistedTaskMailLease(db, tid, cfg, { expectedLeaseId: rec?.lease_id || null });
    } else if (isTaskRemoteLeaseActive(tRow)) {
      await renewPersistedTaskMailLease(db, tid, cfg).catch(() => {});
    } else if (['failed', 'orphaned', 'ci_failed', 'needs_human', 'created'].includes(tRow.status)) {
      await releasePersistedTaskMailLease(db, tid, cfg, { expectedLeaseId: rec?.lease_id || null });
    }
  }
  // M7-02: Retry any stale-generation orphan pending lease releases without disturbing newer active leases
  const orphanLeases = db.prepare("SELECT key FROM kv WHERE key LIKE 'mail_lease_orphan:%'").all();
  for (const row of orphanLeases) {
    await releaseOrphanMailLeaseKey(db, row.key, cfg).catch(() => {});
  }

  // N-05 + P4-01: Backfill freed concurrency slots ONLY for explicitly activated batches (`execution_enabled === true`)
  if (dispatchQueued) {
    const batches = db.prepare("SELECT key FROM kv WHERE key LIKE 'batch:%'").all();
    for (const row of batches) {
      const batchId = row.key.slice('batch:'.length);
      await dispatchQueuedBatchTasks(db, batchId, { cfg, testExecutor }).catch(() => {});
    }
  }

  return {
    reconciled_at: now, boot_id: currentBootId,
    orphaned_tasks: orphanedTasks, killed_survivors: killedSurvivors,
    preserved_remote_tasks: preservedRemoteTasks, preserved_sibling_tasks: preservedSiblingTasks,
    polled_remote_tasks: polledRemoteTasks, orphaned_steps: orphanedSteps,
    expired_approvals: expireStaleApprovals(db, now), cleared_cooldowns: clearExpiredCooldowns(db, now),
  };
}

function transitionDispatchedFailure(db, taskId, {
  nextStatus, errorCode, errorMessage, ts, finished = false,
  expectedExecGen = null, expectedExternalId = null, expectedStepId = null, expectedStepAttempts = null,
}) {
  return runInTx(db, () => {
    const cur = db.prepare('SELECT status, exec_gen, external_id FROM tasks WHERE id = ?').get(taskId);
    if (!cur || cur.status !== 'dispatched') return false;
    const targetExecGen = expectedExecGen !== null ? Number(expectedExecGen) : Number(cur.exec_gen || 0);
    if (Number(cur.exec_gen || 0) !== targetExecGen) return false;
    if (expectedExternalId !== null && (cur.external_id ?? null) !== (expectedExternalId ?? null)) return false;
    // N-01: Unconditionally re-verify unique active dispatched step for this exec_gen and every supplied expectation
    const activeStep = selectUniqueDispatchedStep(db, taskId, targetExecGen, { expectedStepId, expectedStepAttempts });
    if (!activeStep) return false;
    const stepUpd = db.prepare("UPDATE steps SET status = 'failed', finished_at = ? WHERE id = ? AND task_id = ? AND status = 'dispatched' AND exec_gen = ? AND attempts = ?")
      .run(ts, activeStep.id, taskId, targetExecGen, activeStep.attempts);
    if (stepUpd.changes !== 1) return false;
    const nextExecGen = targetExecGen + 1;
    const sql = finished
      ? "UPDATE tasks SET status = ?, remote_active = 0, exec_gen = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'dispatched' AND exec_gen = ?"
      : "UPDATE tasks SET status = ?, remote_active = CASE WHEN external_id IS NOT NULL THEN 1 ELSE remote_active END, exec_gen = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND status = 'dispatched' AND exec_gen = ?";
    const args = finished
      ? [nextStatus, nextExecGen, errorCode, String(errorMessage || '').slice(0, 400), ts, ts, taskId, targetExecGen]
      : [nextStatus, nextExecGen, errorCode, String(errorMessage || '').slice(0, 400), ts, taskId, targetExecGen];
    const upd = db.prepare(sql).run(...args);
    if (upd.changes !== 1) throw new Error('TASK_FAIL_CAS_ABORT');
    return true;
  });
}

async function pollOneDispatchedTask(db, agent, t, cfg, polledList, testExecutor = null) {
  const ts = nowIso();
  const expectedExecGen = Number(t.exec_gen || 0);
  // N-01: Strictly match active dispatched step for this exact exec_gen (zero cross-gen rowid fallback)
  const matchingSteps = db.prepare("SELECT id, attempts FROM steps WHERE task_id = ? AND status = 'dispatched' AND exec_gen = ?").all(t.id, expectedExecGen);
  if (matchingSteps.length !== 1) return;
  const activeStep = matchingSteps[0];
  const expectedExternalId = t.external_id ?? null;
  const expectedStepId = activeStep.id;
  const expectedStepAttempts = Number(activeStep.attempts);
  const leaseRec = kvGet(db, `mail_lease:${t.id}`, null);
  const expectedLeaseId = leaseRec?.lease_id || null;

  try {
    const res = await runEngineTurn(db, agent, {
      cwd: t.worktree_path || t.project_dir, prompt: '', externalId: t.external_id,
      sessionId: t.session_id, pollOnly: true, cfg, stepMs: 15000, totalMs: 20000, testExecutor,
    });
    if (res && !res.pending_remote) {
      const fin = await finalizeDispatchedRemoteTask(db, t.id, res, {
        cfg, testExecutor, expectedExecGen, expectedExternalId, expectedStepId, expectedStepAttempts, expectedLeaseId,
      });
      if (fin.claimed) {
        polledList.push({ task_id: t.id, status: fin.task.status });
      }
    } else {
      const stillDispatched = db.prepare("SELECT 1 FROM tasks WHERE id = ? AND status = 'dispatched' AND exec_gen = ?").get(t.id, expectedExecGen);
      if (stillDispatched) polledList.push({ task_id: t.id, status: 'dispatched' });
    }
  } catch (err) {
    if (err?.code === 'REMOTE_NEEDS_HUMAN' || TERMINAL_REMOTE_ERROR_CODES.has(err?.code)) {
      const isTerminalFailure = err.code !== 'REMOTE_NEEDS_HUMAN';
      const nextStatus = isTerminalFailure ? 'failed' : 'needs_human';
      const changed = transitionDispatchedFailure(db, t.id, {
        nextStatus, errorCode: err.code, errorMessage: err.message, ts, finished: isTerminalFailure,
        expectedExecGen, expectedExternalId, expectedStepId, expectedStepAttempts,
      });
      if (changed) {
        if (isTerminalFailure) {
          await releasePersistedTaskMailLease(db, t.id, cfg, { expectedLeaseId });
          if (t.batch_id) await dispatchQueuedBatchTasks(db, t.batch_id, { cfg, testExecutor }).catch(() => {});
        }
        polledList.push({ task_id: t.id, status: nextStatus });
      }
    }
  }
}

export function startReconciler(db, cfg = resolveRuntimeConfig(), { intervalMs = 15000, probeEveryTicks = 20, remotePollEveryTicks = 4, testExecutor } = {}) {
  let tickCount = 0;
  let advancing = null;
  let stopped = false;
  let running = false;

  // A slow agent must not stall remote polling or renewal of file leases.
  function wake() {
    if (stopped || advancing) return;
    advancing = advanceBackground(db, cfg, {testExecutor}).catch(() => {}).finally(() => { advancing = null; });
  }

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      tickCount += 1;
      const shouldProbe = tickCount === 1 || tickCount % probeEveryTicks === 0;
      const hasDispatched = tickCount > 1 && tickCount % remotePollEveryTicks === 0
        && Boolean(db.prepare("SELECT 1 FROM tasks WHERE status = 'dispatched' LIMIT 1").get());
      const hasQueuedBatch = tickCount > 1
        && Boolean(db.prepare("SELECT 1 FROM tasks WHERE batch_id IS NOT NULL AND status = 'created' LIMIT 1").get());
      await reconcileOnce(db, { pollRemote: hasDispatched, dispatchQueued: hasDispatched || hasQueuedBatch, cfg });
      if (shouldProbe) await probeEngines(db, cfg).catch(() => {});
      wake();
    } catch {
      /* keep background reconciler alive on transient SQLite busy/IO error */
    } finally {
      running = false;
    }
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop() { stopped = true; clearInterval(timer); }, tickNow: tick };
}
