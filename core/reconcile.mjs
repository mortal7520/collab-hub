import { nowIso, resolveRuntimeConfig } from './config.mjs';
import { clearExpiredCooldowns, listAgents } from './db.mjs';
import { probeEngines } from './engines.mjs';
import { expireStaleApprovals } from './gates.mjs';
import { isProcessIdentityAliveAsync, killProcessTreeAsync } from './proc.mjs';
import { SERVER_BOOT_ID } from './runtime.mjs';

const REMOTE_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'magpie-api', 'codex-cloud', 'jules-cli', 'dots-github']);

/**
 * Non-blocking K8s level-triggered reconciler:
 * - Kills & marks surviving local children from a previous crashed hub boot (`boot_id !== currentBootId`)
 * - Never falsely orphans remote async drivers (DSH/Muse) across hub restarts — preserves them for re-attach
 * - Uses async PID+start_time check and async taskkill so event loop is never blocked
 */
export async function reconcileOnce(db, { isAlive = isProcessIdentityAliveAsync, currentBootId = SERVER_BOOT_ID } = {}) {
  const now = nowIso();
  const orphanedTasks = [];
  const killedSurvivors = [];
  const preservedRemoteTasks = [];
  const orphanedSteps = [];
  const driverByMember = new Map(listAgents(db).map((a) => [a.id, a.driver]));

  const runningTasks = db.prepare("SELECT id, member, pid, pid_start_time, boot_id, external_id, status, updated_at FROM tasks WHERE status IN ('running', 'dispatched')").all();
  for (const t of runningTasks) {
    const isRemote = REMOTE_DRIVERS.has(driverByMember.get(t.member) || '') || Boolean(t.external_id);
    const staleBoot = Boolean(t.boot_id && currentBootId && t.boot_id !== currentBootId);
    if (isRemote) {
      if (staleBoot) preservedRemoteTasks.push({ task_id: t.id, member: t.member, external_id: t.external_id || null });
      continue;
    }

    const alive = t.pid ? await isAlive(t.pid, t.pid_start_time) : false;
    const ageMs = Date.now() - Date.parse(t.updated_at || now);

    if (staleBoot && t.pid && alive) {
      await killProcessTreeAsync(t.pid);
      killedSurvivors.push({ task_id: t.id, pid: t.pid });
      db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PRIOR_BOOT_KILLED', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched')")
        .run(`Terminated surviving child PID=${t.pid} from previous hub boot`, now, t.id);
      orphanedTasks.push(t.id);
      continue;
    }

    const shouldOrphan = (t.pid && !alive) || (staleBoot && !t.pid) || (!t.pid && ageMs > 300_000);
    if (shouldOrphan) {
      db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PROCESS_DEAD', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched')")
        .run(t.pid ? `Process PID=${t.pid} exited or crashed before completion` : 'Worker disappeared without live PID', now, t.id);
      orphanedTasks.push(t.id);
    }
  }

  const runningSteps = db.prepare("SELECT s.id, s.task_id, s.pid, s.pid_start_time, s.started_at, t.boot_id, t.member, t.external_id FROM steps s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.status = 'running'").all();
  for (const s of runningSteps) {
    const isRemote = REMOTE_DRIVERS.has(driverByMember.get(s.member) || '') || Boolean(s.external_id);
    if (isRemote) continue;
    const staleBoot = Boolean(s.boot_id && currentBootId && s.boot_id !== currentBootId);
    const alive = s.pid ? await isAlive(s.pid, s.pid_start_time) : false;
    const ageMs = Date.now() - Date.parse(s.started_at || now);
    if ((s.pid && !alive) || staleBoot || (!s.pid && ageMs > 300_000)) {
      db.prepare("UPDATE steps SET status = 'orphaned', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running'")
        .run(now, s.id);
      orphanedSteps.push(s.id);
    }
  }

  const expiredApprovals = expireStaleApprovals(db, now);
  const clearedCooldowns = clearExpiredCooldowns(db, now);

  return {
    reconciled_at: now,
    boot_id: currentBootId,
    orphaned_tasks: orphanedTasks,
    killed_survivors: killedSurvivors,
    preserved_remote_tasks: preservedRemoteTasks,
    orphaned_steps: orphanedSteps,
    expired_approvals: expiredApprovals,
    cleared_cooldowns: clearedCooldowns,
  };
}

export function startReconciler(db, cfg = resolveRuntimeConfig(), { intervalMs = 15000, probeEveryTicks = 4 } = {}) {
  let tickCount = 0;
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await reconcileOnce(db);
      tickCount += 1;
      if (tickCount === 1 || tickCount % probeEveryTicks === 0) {
        await probeEngines(db, cfg).catch(() => {});
      }
    } catch {
      /* keep background reconciler alive on transient SQLite busy/IO error */
    } finally {
      running = false;
    }
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    tickNow: tick,
  };
}
