import { nowIso, resolveRuntimeConfig } from './config.mjs';
import { clearExpiredCooldowns, listAgents } from './db.mjs';
import { probeEngines, runEngineTurn } from '../drivers/index.mjs';
import { expireStaleApprovals } from './gates.mjs';
import { isProcessIdentityAliveAsync, killProcessTreeAsync } from './proc.mjs';
import { SERVER_BOOT_ID } from './runtime.mjs';

const REMOTE_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'magpie-api', 'codex-cloud', 'jules-cli', 'dots-github', 'codync-acp']);

async function isSiblingOwnerAlive(row, currentBootId, isAlive) {
  if (!row.owner_pid) return false;
  if (row.owner_pid === process.pid) return Boolean(row.boot_id === currentBootId);
  return Boolean(await isAlive(row.owner_pid, row.owner_pid_start_time));
}

/**
 * Safe owner_pid-verified K8s reconciler (fixes P0-1 multi-process friendly-fire assassination!):
 * - NEVER kills or orphans a task owned by another LIVE sibling process (MCP stdio, CLI `run`, HTTP daemon)
 * - CAS updates DB state BEFORE killing a dead owner's surviving worker tree (eliminates race condition)
 * - Preserves remote async tasks across restarts and optionally polls `dispatched` tasks read-only
 */
export async function reconcileOnce(db, {
  isAlive = isProcessIdentityAliveAsync, currentBootId = SERVER_BOOT_ID,
  pollRemote = false, cfg = resolveRuntimeConfig(),
} = {}) {
  const now = nowIso();
  const orphanedTasks = [];
  const killedSurvivors = [];
  const preservedRemoteTasks = [];
  const preservedSiblingTasks = [];
  const polledRemoteTasks = [];
  const orphanedSteps = [];
  const agents = listAgents(db);
  const agentById = new Map(agents.map((a) => [a.id, a]));

  const runningTasks = db.prepare("SELECT id, member, pid, pid_start_time, boot_id, owner_pid, owner_pid_start_time, external_id, session_id, project_dir, worktree_path, status, updated_at FROM tasks WHERE status IN ('running', 'dispatched')").all();
  for (const t of runningTasks) {
    const agent = agentById.get(t.member);
    const isRemote = REMOTE_DRIVERS.has(agent?.driver || '') || Boolean(t.external_id);
    const staleBoot = Boolean(t.boot_id && currentBootId && t.boot_id !== currentBootId);

    if (isRemote) {
      if (staleBoot) preservedRemoteTasks.push({ task_id: t.id, member: t.member, external_id: t.external_id || null });
      if (pollRemote && t.status === 'dispatched' && t.external_id && agent) {
        await pollOneDispatchedTask(db, agent, t, cfg, polledRemoteTasks);
      }
      continue;
    }

    // P0-1: If a DIFFERENT live process (e.g. MCP stdio or CLI run) owns this task, HANDS OFF!
    if (t.owner_pid && t.owner_pid !== process.pid && await isSiblingOwnerAlive(t, currentBootId, isAlive)) {
      preservedSiblingTasks.push({ task_id: t.id, owner_pid: t.owner_pid, worker_pid: t.pid || null });
      continue;
    }

    const ownerDead = Boolean(t.owner_pid && t.owner_pid !== process.pid);
    const alive = t.pid ? await isAlive(t.pid, t.pid_start_time) : false;
    const ageMs = Date.now() - Date.parse(t.updated_at || now);

    if ((ownerDead || staleBoot) && t.pid && alive) {
      // CAS DB BEFORE killing child so exit handler can never mislabel an orphan kill as CLI_EXIT_FAILED!
      const msg = ownerDead
        ? `Owner PID=${t.owner_pid} died; terminated surviving worker PID=${t.pid}`
        : `Terminated surviving child PID=${t.pid} from previous hub boot`;
      db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PRIOR_BOOT_KILLED', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched')")
        .run(msg, now, t.id);
      await killProcessTreeAsync(t.pid);
      killedSurvivors.push({ task_id: t.id, pid: t.pid });
      orphanedTasks.push(t.id);
      continue;
    }

    const shouldOrphan = (t.pid && !alive) || ownerDead || (staleBoot && !t.pid) || (!t.pid && ageMs > 300_000);
    if (shouldOrphan) {
      db.prepare("UPDATE tasks SET status = 'orphaned', pid = NULL, pid_start_time = NULL, error_code = 'ORPHAN_PROCESS_DEAD', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('running', 'dispatched')")
        .run(t.pid ? `Process PID=${t.pid} exited or crashed before completion` : 'Worker disappeared without live PID', now, t.id);
      orphanedTasks.push(t.id);
    }
  }

  const runningSteps = db.prepare("SELECT s.id, s.task_id, s.pid, s.pid_start_time, s.owner_pid, s.owner_pid_start_time, s.started_at, t.boot_id, t.member, t.external_id FROM steps s LEFT JOIN tasks t ON t.id = s.task_id WHERE s.status = 'running'").all();
  for (const s of runningSteps) {
    const isRemote = REMOTE_DRIVERS.has(agentById.get(s.member)?.driver || '') || Boolean(s.external_id);
    if (isRemote) continue;
    if (s.owner_pid && s.owner_pid !== process.pid && await isSiblingOwnerAlive(s, currentBootId, isAlive)) continue;
    const ownerDead = Boolean(s.owner_pid && s.owner_pid !== process.pid);
    const staleBoot = Boolean(s.boot_id && currentBootId && s.boot_id !== currentBootId);
    const alive = s.pid ? await isAlive(s.pid, s.pid_start_time) : false;
    const ageMs = Date.now() - Date.parse(s.started_at || now);
    if ((s.pid && !alive) || ownerDead || staleBoot || (!s.pid && ageMs > 300_000)) {
      db.prepare("UPDATE steps SET status = 'orphaned', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running'")
        .run(now, s.id);
      orphanedSteps.push(s.id);
    }
  }

  return {
    reconciled_at: now,
    boot_id: currentBootId,
    orphaned_tasks: orphanedTasks,
    killed_survivors: killedSurvivors,
    preserved_remote_tasks: preservedRemoteTasks,
    preserved_sibling_tasks: preservedSiblingTasks,
    polled_remote_tasks: polledRemoteTasks,
    orphaned_steps: orphanedSteps,
    expired_approvals: expireStaleApprovals(db, now),
    cleared_cooldowns: clearExpiredCooldowns(db, now),
  };
}

async function pollOneDispatchedTask(db, agent, t, cfg, polledList) {
  try {
    const res = await runEngineTurn(db, agent, {
      cwd: t.worktree_path || t.project_dir, prompt: '', externalId: t.external_id,
      sessionId: t.session_id, pollOnly: true, cfg, stepMs: 15000, totalMs: 20000,
    });
    if (res && !res.pending_remote) {
      db.prepare("UPDATE tasks SET status = 'completed', result_text = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(String(res.text || '').slice(0, 32000), nowIso(), nowIso(), t.id);
      polledList.push({ task_id: t.id, status: 'completed' });
    } else {
      polledList.push({ task_id: t.id, status: 'dispatched' });
    }
  } catch (err) {
    if (err?.code === 'REMOTE_NEEDS_HUMAN') {
      db.prepare("UPDATE tasks SET status = 'needs_human', error_code = ?, error_message = ?, updated_at = ? WHERE id = ? AND status = 'dispatched'")
        .run(err.code, String(err.message || '').slice(0, 400), nowIso(), t.id);
      polledList.push({ task_id: t.id, status: 'needs_human' });
    }
  }
}

export function startReconciler(db, cfg = resolveRuntimeConfig(), { intervalMs = 15000, probeEveryTicks = 4 } = {}) {
  let tickCount = 0;
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      tickCount += 1;
      const shouldProbe = tickCount === 1 || tickCount % probeEveryTicks === 0;
      await reconcileOnce(db, { pollRemote: shouldProbe && tickCount > 1, cfg });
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
