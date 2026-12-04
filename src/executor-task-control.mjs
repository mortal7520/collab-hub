import { readExecutorTask } from './executor-task-store.mjs';
import { reclaimTurnDirectories } from './turn-directory.mjs';
import { randomUUID } from 'node:crypto';
import { NATIVE_MEMBERS, VALID_ROLES, assertValidAgentId, assertValidTaskId, resolveProjectDir } from './config.mjs';
import { getBusStreamKey, isProcessAlive, logEvent } from './db.mjs';
import { callBatonTool } from './executor-drivers.mjs';
import { getAgent } from './registry.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { ACTIVE_DISPATCHES, ACTIVE_RUNS, activeRunKey } from './executor-live-state.mjs';
import { updateTaskCas, TERMINAL_STATES, updateTask } from './executor-task-store.mjs';
import { appendTaskLog } from './executor-task-log.mjs';
import { releaseTaskRoomClaims } from './executor-room-leases.mjs';
import { reconcilePreSendDispatchRollbacks } from './executor-lease-recovery.mjs';


/**
 * Bounded shutdown drain: waits up to `timeoutMs` for in-flight background dispatches/runs,
 * and marks any still-active local runs as `uncertain` (`HUB_SHUTDOWN`) so no task is silently abandoned.
 */
export async function awaitActiveRuns(db = null, { timeoutMs = 3000 } = {}) {
  const pending = [...ACTIVE_DISPATCHES];
  if (pending.length > 0) {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((r) => setTimeout(r, Math.max(200, Number(timeoutMs) || 3000))),
    ]);
  }
  if (db && ACTIVE_RUNS.size > 0) {
    const targetStream = getBusStreamKey(db);
    for (const [key, handle] of ACTIVE_RUNS.entries()) {
      if (handle?.streamKey && targetStream && handle.streamKey !== targetStream) continue;
      const tid = handle?.taskId || key;
      try {
        updateTaskCas(db, tid, {
          state: 'uncertain',
          error_code: 'HUB_SHUTDOWN',
          error_message: 'Hub process exited while local run was still active; inspect before retrying.',
        });
      } catch {}
    }
  }
  return { remaining_dispatches: ACTIVE_DISPATCHES.size, remaining_runs: ACTIVE_RUNS.size };
}

/**
 * Cancel an active background task with cross-process signal coordination and strict stop confirmation:
 * 1) Local owner (`ACTIVE_RUNS`): kills process group / aborts HTTP and awaits process exit.
 * 2) Cross-process live owner (`owner_pid` alive): writes SQLite `cancel_requested_at` and waits up to 3.5s
 *    for the owning process watcher to stop the child and confirm terminal `cancelled`.
 * 3) Dead owner (`owner_pid` dead): confirms runner crashed (`orphan_confirmed: true`) and marks cancelled.
 * 4) DSH upstream: calls `dsh_cancel(run_id)` and refuses to mark cancelled when `still_busy: true` unless `force: true`.
 */
export async function cancelTask(db, taskId, { reason = 'Cancelled by operator', force = false } = {}, deps = {}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  const existing = readExecutorTask(db, safeTaskId);
  if (!existing) throw new Error(`Task not found: ${safeTaskId}`);
  if (existing.channel?.startsWith('cli-session/')) throw Object.assign(new Error('Inspect the original request with session get. Use session reconcile after confirming the provider has stopped.'), { code: 'CLI_SESSION_RECOVERY_REQUIRED' });
  if (TERMINAL_STATES.has(existing.state)) {
    throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; cannot cancel.`);
  }

  let abortedLiveProcess = false;
  let crossProcess = false;
  let orphanConfirmed = false;
  let upstreamCancel = null;
  let stopConfirmed = false;

  const runKey = activeRunKey(db, safeTaskId);
  const active = ACTIVE_RUNS.get(runKey);
  if (active && typeof active.cancel === 'function') {
    abortedLiveProcess = true;
    try {
      const stopped = await active.cancel(reason);
      stopConfirmed = stopped === true;
    } catch {
      stopConfirmed = false;
    }
    if (stopConfirmed) {
      ACTIVE_RUNS.delete(runKey);
    } else if (!force) {
      const { task: uncTask } = updateTaskCas(db, safeTaskId, {
        state: 'uncertain',
        cancel_requested_at: new Date().toISOString(),
        cancel_reason: String(reason || 'Cancel signal unconfirmed').slice(0, 500),
        error_code: 'CANCEL_UNCONFIRMED',
        error_message: 'Termination signal sent, but runner/process exit was not confirmed within timeout; inspect before retrying.',
      });
      return {
        task: uncTask,
        cancelled: false,
        cancel_requested: true,
        uncertain: true,
        aborted_live_process: true,
        message: 'Termination signal sent, but process exit was not confirmed; task marked uncertain to block blind retry.',
      };
    }
  } else if (existing.owner_pid && existing.owner_pid !== process.pid && ['generic-cli', 'openai-http'].includes(existing.channel)) {
    if (!isProcessAlive(existing.owner_pid)) {
      orphanConfirmed = true;
      if (!force) {
        const { task: uncTask } = updateTaskCas(db, safeTaskId, {
          state: 'uncertain',
          cancel_requested_at: new Date().toISOString(),
          cancel_reason: String(reason || 'Owner process dead').slice(0, 500),
          error_code: 'OWNER_PROCESS_DEAD',
          error_message: `Owning process pid=${existing.owner_pid} exited unexpectedly; marked uncertain to prevent blind retry without inspection.`,
        });
        return {
          task: uncTask,
          cancelled: false,
          uncertain: true,
          orphan_confirmed: true,
          message: `Owner pid=${existing.owner_pid} is dead; marked uncertain (inspect or pass force=true to mark cancelled).`,
        };
      }
      stopConfirmed = true;
    } else {
      crossProcess = true;
      updateTaskCas(db, safeTaskId, {
        cancel_requested_at: new Date().toISOString(),
        cancel_reason: String(reason || 'Cancelled via cross-process signal').slice(0, 500),
      });
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        const cur = readExecutorTask(db, safeTaskId);
        if (cur?.state === 'cancelled') {
          return {
            task: cur,
            cancelled: true,
            cross_process: true,
            aborted_live_process: true,
            forced: false,
          };
        }
        if (cur && TERMINAL_STATES.has(cur.state)) {
          return { task: cur, cancelled: false, already_terminal: true, cross_process: true };
        }
      }
      if (!force) {
        const cur = readExecutorTask(db, safeTaskId);
        return {
          task: cur,
          cancelled: false,
          cancel_requested: true,
          cross_process: true,
          aborted_live_process: false,
          message: `Cross-process cancel signal recorded for owner pid=${existing.owner_pid}; waiting for runner confirmation.`,
        };
      }
    }
  } else if (existing.member === 'dsh' && existing.external_id) {
    const baton = deps.callBaton || callBatonTool;
    try {
      upstreamCancel = await baton('dsh_cancel', { run_id: existing.external_id }, { timeoutMs: 10000 });
      stopConfirmed = Boolean(upstreamCancel && upstreamCancel.ok !== false && !upstreamCancel.error && upstreamCancel.still_busy !== true);
      if (upstreamCancel?.still_busy === true || upstreamCancel?.ok === false) {
        updateTaskCas(db, safeTaskId, {
          cancel_requested_at: new Date().toISOString(),
          cancel_reason: String(reason || 'DSH cancel requested').slice(0, 500),
        });
      }
    } catch (e) {
      upstreamCancel = { error: String(e?.message || e) };
      stopConfirmed = false;
    }
  }

  if (!stopConfirmed && !force) {
    const why = upstreamCancel?.still_busy === true
      ? 'DSH session reported still_busy=true (cancel_requested recorded; poll until stopped)'
      : (upstreamCancel?.ok === false
        ? `DSH cancel returned ok=false (${upstreamCancel.reason || upstreamCancel.message || 'unconfirmed'})`
        : (upstreamCancel?.error
          ? `upstream cancel failed (${upstreamCancel.error})`
          : `no live abort handle in this process for channel=${existing.channel}`));
    throw new Error(`Cannot confirm cancellation of ${safeTaskId}: ${why}. Cancel from the owning process or pass force=true after verifying the run stopped.`);
  }

  const { task: updated, changed } = updateTaskCas(db, safeTaskId, {
    state: 'cancelled',
    error_code: 'TASK_CANCELLED',
    error_message: String(reason || 'Cancelled by operator').slice(0, 500),
    completed_at: new Date().toISOString(),
  });
  if (!changed && updated?.state !== 'cancelled') {
    return {
      task: updated,
      cancelled: false,
      already_terminal: true,
      aborted_live_process: abortedLiveProcess,
      upstream_cancel: upstreamCancel,
    };
  }

  if (changed) {
    appendTaskLog(safeTaskId, 'system', `[cancelled] ${reason}`, db);
    releaseTaskRoomClaims(db, existing);
    tryLogProjectRoom(db, existing.project_dir, { actor: 'coordinator', kind: 'cancelled', message: `Cancelled \`${safeTaskId}\`` });
    logEvent(db, {
      taskId: safeTaskId,
      eventType: 'task.cancelled',
      actor: 'coordinator',
      payload: {
        member: existing.member,
        reason,
        aborted_live_process: abortedLiveProcess,
        orphan_confirmed: orphanConfirmed,
        forced: Boolean(force && !stopConfirmed),
      },
    });
  }
  return {
    task: updated,
    cancelled: true,
    aborted_live_process: abortedLiveProcess,
    orphan_confirmed: orphanConfirmed,
    cross_process: crossProcess,
    forced: Boolean(force && !stopConfirmed),
    upstream_cancel: upstreamCancel,
  };
}

/**
 * Self-healing orphan sweeper: detects local CLI/HTTP tasks stuck in `dispatching`/`running`
 * whose recorded `owner_pid` is dead and transitions them cleanly to `failed` (`OWNER_PROCESS_DEAD`).
 */
export function sweepOrphanTasks(db) {
  reclaimTurnDirectories();
  const preSendRecovery = reconcilePreSendDispatchRollbacks(db);
  const candidates = db.prepare(`
    SELECT task_id, member, channel, owner_pid
    FROM tasks
    WHERE state IN ('dispatching', 'running')
      AND owner_pid IS NOT NULL
      AND channel IN ('generic-cli', 'openai-http')
  `).all();
  const recovered = [];
  for (const row of candidates) {
    if (row.owner_pid === process.pid && ACTIVE_RUNS.has(activeRunKey(db, row.task_id))) continue;
    if (isProcessAlive(row.owner_pid)) continue;
    const { task, changed } = updateTaskCas(db, row.task_id, {
      state: 'uncertain',
      error_code: 'OWNER_PROCESS_DEAD',
      error_message: `Owning runner process (pid=${row.owner_pid}) exited unexpectedly; marked uncertain so workflow resume will not blindly resend.`,
    });
    if (changed && task) {
      appendTaskLog(row.task_id, 'system', `[orphan-recovery] owner pid=${row.owner_pid} is dead; marked uncertain (inspect before retry)`, db);
      logEvent(db, { taskId: row.task_id, eventType: 'task.orphan_recovered', actor: row.member, payload: { owner_pid: row.owner_pid, state: 'uncertain' } });
      recovered.push(row.task_id);
    }
  }
  return { checked: candidates.length, recovered, pre_send_rolled_back: preSendRecovery.compensated };
}

/**
 * Safe operator/coordinator reconciliation for stuck tasks (e.g. crash during dispatch or closing needs_input/uncertain).
 * Never allows overwriting an already-completed task.
 */
export function reconcileTask(db, {
  taskId, externalId = null, sessionId = null, state = null, resultText = null, note = null,
}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  const existing = readExecutorTask(db, safeTaskId);
  if (!existing) throw new Error(`Task not found: ${safeTaskId}`);
  if (existing.channel?.startsWith('cli-session/')) throw Object.assign(new Error('Use the local session reconcile command with the original request ID.'), { code: 'CLI_SESSION_RECOVERY_REQUIRED' });
  if (TERMINAL_STATES.has(existing.state)) {
    throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; refusing to overwrite.`);
  }
  const allowedReconcileStates = new Set(['running', 'stalled', 'uncertain', 'failed', 'rerouted', 'completed']);
  if (state && !allowedReconcileStates.has(state)) {
    throw new Error(`Invalid reconcile target state: ${state}`);
  }
  if (state === 'completed' && (!resultText || !String(resultText).trim())) {
    throw new Error('Reconciling a task to completed requires verified non-empty resultText.');
  }

  const patch = {};
  if (externalId) patch.external_id = externalId;
  if (sessionId) patch.session_id = sessionId;
  if (state) patch.state = state;
  if (resultText) patch.result_text = resultText;
  if (state === 'completed') {
    patch.completed_at = new Date().toISOString();
    patch.error_code = null;
    patch.error_message = null;
  } else if (note) {
    patch.error_message = note;
  }
  if (Object.keys(patch).length === 0) return existing;

  const updated = updateTask(db, safeTaskId, patch);
  logEvent(db, { taskId: safeTaskId, eventType: 'task.reconciled', actor: 'coordinator', payload: { patch, note } });
  return updated;
}

/**
 * Single-call ledger recording strictly for genuine native Desktop bridge handoffs (codex | agy | claude).
 * Enforces member/channel immutability and monotonic terminal state protection.
 */
export function recordNativeHandoff(db, {
  taskId = null,
  batchId = null,
  parentTaskId = null,
  member,
  role = 'implementer',
  projectDir,
  title = null,
  prompt = '',
  requestId = null,
  sessionId = null,
  mailMessageId = null,
  state = 'dispatched',
  worktreePath = null,
  branchName = null,
  resultText = null,
  evidence = null,
  errorCode = null,
  errorMessage = null,
}, deps = {}) {
  assertValidAgentId(member);
  const agent = getAgent(db, member);
  const allowedNative = NATIVE_MEMBERS.has(member) || (agent && agent.enabled && agent.driver === 'desktop-native');
  if (!allowedNative) {
    throw new Error(`Invalid member "${member}" for desktop-native handoff. Only desktop-native agents are permitted.`);
  }
  if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
  const allowedStates = new Set(['created', 'dispatched', 'running', 'needs_input', 'uncertain', 'completed', 'failed', 'rerouted']);
  if (!allowedStates.has(state)) throw new Error(`Invalid state: ${state}`);
  if (state === 'completed' && (!resultText || !String(resultText).trim())) {
    throw new Error('Completing a native handoff requires non-empty verified resultText (delivery receipt alone is not completion).');
  }

  const safeTaskId = taskId
    ? assertValidTaskId(taskId, 'task_id')
    : `ch_${member}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (batchId) assertValidTaskId(batchId, 'batch_id');
  if (parentTaskId) assertValidTaskId(parentTaskId, 'parent_task_id');

  const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId);
  const now = new Date().toISOString();

  if (!existing) {
    if (!projectDir) throw new Error('projectDir is required when creating a new native handoff record');
    const resolved = resolveProjectDir(projectDir, { requireSubdir: false, workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots });
    db.prepare(`
      INSERT INTO tasks (task_id, batch_id, parent_task_id, project_dir, member, role, channel, title, prompt, state, external_id, session_id, worktree_path, branch_name, mail_message_id, result_text, evidence_json, error_code, error_message, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, 'desktop-native', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      safeTaskId, batchId, parentTaskId, resolved.windows, member, role,
      title || `${member}:${role}`, prompt || '(native desktop handoff)',
      state, requestId, sessionId, worktreePath, branchName, mailMessageId,
      resultText, evidence ? JSON.stringify(evidence) : null,
      errorCode, errorMessage, now, now, state === 'completed' ? now : null,
    );
    logEvent(db, { taskId: safeTaskId, eventType: `native.${state}`, actor: member, payload: { requestId, sessionId } });
    tryLogProjectRoom(db, resolved.windows, { actor: member, kind: `native.${state}`, message: `Native handoff \`${safeTaskId}\` (${state}): ${String(title || '').slice(0, 80)}` });
  } else {
    // Prevent hijacking background tasks (dsh/muse/claude-cli) or cross-member mutation
    if (existing.channel !== 'desktop-native' || existing.member !== member) {
      throw new Error(`Refusing cross-member/cross-channel handoff update on ${safeTaskId} (owned by ${existing.member}/${existing.channel})`);
    }
    if (TERMINAL_STATES.has(existing.state)) {
      throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; refusing regression to ${state}.`);
    }
    const patch = { state };
    if (requestId) patch.external_id = requestId;
    if (sessionId) patch.session_id = sessionId;
    if (mailMessageId) patch.mail_message_id = mailMessageId;
    if (resultText !== null) patch.result_text = resultText;
    if (evidence !== null) patch.evidence_json = JSON.stringify(evidence);
    if (state === 'completed') {
      patch.completed_at = now;
      patch.error_code = null;
      patch.error_message = null;
    } else {
      if (errorCode !== null) patch.error_code = errorCode;
      if (errorMessage !== null) patch.error_message = errorMessage;
    }
    updateTask(db, safeTaskId, patch);
    logEvent(db, { taskId: safeTaskId, eventType: `native.${state}`, actor: member, payload: { requestId: requestId || existing.external_id } });
    tryLogProjectRoom(db, existing.project_dir, { actor: member, kind: `native.${state}`, message: `Native handoff \`${safeTaskId}\` updated to ${state}` });
  }

  return readExecutorTask(db, safeTaskId);
}
