import { nowIso, resolveRuntimeConfig } from './config.mjs';
import { clearExpiredCooldowns, listAgents } from './db.mjs';
import { probeEngines, runEngineTurn } from '../drivers/index.mjs';
import { expireStaleApprovals } from './gates.mjs';
import { isProcessIdentityAliveAsync, killProcessTreeAsync } from './proc.mjs';
import { SERVER_BOOT_ID } from './runtime.mjs';

// Only truly async remote-polled drivers belong here (synchronous codync-acp/magpie-api must be reconciled locally)
const ASYNC_REMOTE_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'codex-cloud', 'jules-cli', 'dots-github']);
const TERMINAL_REMOTE_ERROR_CODES = new Set(['MUSE_TASK_FAILED', 'DSH_RUN_FAILED', 'CODEX_CLOUD_FAILED', 'JULES_FAILED']);

async function isSiblingOwnerAlive(row, currentBootId, isAlive) {
  if (!row.owner_pid) return false;
  if (row.owner_pid === process.pid) return Boolean(row.boot_id === currentBootId);
  return Boolean(await isAlive(row.owner_pid, row.owner_pid_start_time, { failSafeOnProbeError: true }));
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
  pollRemote = false, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const now = nowIso();
  const orphanedTasks = [];
  const killedSurvivors = [];
  const preservedRemoteTasks = [];
  const preservedSiblingTasks = [];
  const polledRemoteTasks = [];
  const orphanedSteps = [];
  const agentById = new Map(listAgents(db).map((a) => [a.id, a]));

  const runningTasks = db.prepare("SELECT id, member, pid, pid_start_time, boot_id, owner_pid, owner_pid_start_time, external_id, session_id, project_dir, worktree_path, status, updated_at FROM tasks WHERE status IN ('running', 'dispatched')").all();
  for (const t of runningTasks) {
    const agent = agentById.get(t.member);
    const hasRemoteRef = Boolean(t.external_id) && (ASYNC_REMOTE_DRIVERS.has(agent?.driver || '') || t.status === 'dispatched');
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
    const alive = t.pid ? await isAlive(t.pid, t.pid_start_time, { failSafeOnProbeError: !ownerDead && !staleBoot }) : false;
    const ageMs = Date.now() - Date.parse(t.updated_at || now);

    if ((ownerDead || staleBoot) && t.pid && alive) {
      const msg = ownerDead
        ? `Owner PID=${t.owner_pid} died; terminated surviving worker PID=${t.pid}`
        : `Terminated surviving child PID=${t.pid} from previous hub boot`;
      const upd = db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PRIOR_BOOT_KILLED', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched') AND pid IS ? AND owner_pid IS ? AND boot_id IS ?")
        .run(msg, now, t.id, t.pid, t.owner_pid, t.boot_id);
      if (upd.changes === 1) {
        if (t.pid !== process.pid) await killProcessTreeAsync(t.pid);
        killedSurvivors.push({ task_id: t.id, pid: t.pid });
        orphanedTasks.push(t.id);
      }
      continue;
    }

    const shouldOrphan = (t.pid && !alive) || ownerDead || (staleBoot && !t.pid) || (!t.pid && ageMs > 300_000);
    if (shouldOrphan) {
      const upd = db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PROCESS_DEAD', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched') AND pid IS ? AND owner_pid IS ? AND boot_id IS ?")
        .run(t.pid ? `Process PID=${t.pid} exited or crashed before completion` : 'Worker disappeared without live PID', now, t.id, t.pid, t.owner_pid, t.boot_id);
      if (upd.changes === 1) orphanedTasks.push(t.id);
    }
  }

  const runningSteps = db.prepare("SELECT s.id, s.task_id, s.pid, s.pid_start_time, s.owner_pid, s.owner_pid_start_time, s.started_at, t.boot_id, t.member, t.external_id FROM steps s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.status = 'running'").all();
  for (const s of runningSteps) {
    const hasRemoteRef = Boolean(s.external_id) && ASYNC_REMOTE_DRIVERS.has(agentById.get(s.member)?.driver || '');
    if (hasRemoteRef) continue;
    if (s.owner_pid && s.owner_pid !== process.pid && await isSiblingOwnerAlive(s, currentBootId, isAlive)) continue;
    const ownerDead = Boolean(s.owner_pid && s.owner_pid !== process.pid);
    const staleBoot = Boolean(s.boot_id && currentBootId && s.boot_id !== currentBootId);
    const alive = s.pid ? await isAlive(s.pid, s.pid_start_time, { failSafeOnProbeError: !ownerDead && !staleBoot }) : false;
    const ageMs = Date.now() - Date.parse(s.started_at || now);
    if ((s.pid && !alive) || ownerDead || staleBoot || (!s.pid && ageMs > 300_000)) {
      const upd = db.prepare("UPDATE steps SET status = 'orphaned', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running' AND pid IS ?")
        .run(now, s.id, s.pid);
      if (upd.changes === 1) orphanedSteps.push(s.id);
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

async function pollOneDispatchedTask(db, agent, t, cfg, polledList, testExecutor = null) {
  const ts = nowIso();
  try {
    const res = await runEngineTurn(db, agent, {
      cwd: t.worktree_path || t.project_dir, prompt: '', externalId: t.external_id,
      sessionId: t.session_id, pollOnly: true, cfg, stepMs: 15000, totalMs: 20000, testExecutor,
    });
    if (res && !res.pending_remote) {
      const upd = db.prepare("UPDATE tasks SET status = 'completed', result_text = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(String(res.text || '').slice(0, 32000), ts, ts, t.id);
      if (upd.changes === 1) {
        db.prepare("UPDATE steps SET status = 'completed', finished_at = ? WHERE task_id = ? AND status = 'dispatched'").run(ts, t.id);
      }
      polledList.push({ task_id: t.id, status: 'completed' });
    } else {
      polledList.push({ task_id: t.id, status: 'dispatched' });
    }
  } catch (err) {
    if (err?.code === 'REMOTE_NEEDS_HUMAN') {
      const upd = db.prepare("UPDATE tasks SET status = 'needs_human', error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(err.code, String(err.message || '').slice(0, 400), ts, t.id);
      if (upd.changes === 1) db.prepare("UPDATE steps SET status = 'failed', finished_at = ? WHERE task_id = ? AND status = 'dispatched'").run(ts, t.id);
      polledList.push({ task_id: t.id, status: 'needs_human' });
    } else if (TERMINAL_REMOTE_ERROR_CODES.has(err?.code)) {
      const upd = db.prepare("UPDATE tasks SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(err.code, String(err.message || '').slice(0, 400), ts, ts, t.id);
      if (upd.changes === 1) db.prepare("UPDATE steps SET status = 'failed', finished_at = ? WHERE task_id = ? AND status = 'dispatched'").run(ts, t.id);
      polledList.push({ task_id: t.id, status: 'failed' });
    }
  }
}

export function startReconciler(db, cfg = resolveRuntimeConfig(), { intervalMs = 15000, probeEveryTicks = 20, remotePollEveryTicks = 4 } = {}) {
  let tickCount = 0;
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      tickCount += 1;
      const shouldProbe = tickCount === 1 || tickCount % probeEveryTicks === 0;
      const hasDispatched = tickCount > 1 && tickCount % remotePollEveryTicks === 0
        && Boolean(db.prepare("SELECT 1 FROM tasks WHERE status = 'dispatched' LIMIT 1").get());
      await reconcileOnce(db, { pollRemote: hasDispatched, cfg });
      if (shouldProbe) await probeEngines(db, cfg).catch(() => {});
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
