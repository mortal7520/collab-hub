import { randomUUID } from 'node:crypto';
import { NATIVE_MEMBERS, VALID_ROLES, assertValidAgentId, assertValidTaskId, resolveProjectDir } from './config.mjs';
import { getBusStreamKey, isProcessAlive, logEvent } from './db.mjs';
import { callBatonTool } from './executor-drivers.mjs';
import { ACTIVE_DISPATCHES, ACTIVE_RUNS, TERMINAL_STATES, activeRunKey, reconcilePreSendDispatchRollbacks, releaseTaskRoomClaims } from './executor-lease-store.mjs';
import { appendTaskLog, readExecutorTask, updateTask, updateTaskCas } from './executor-task-store.mjs';
import { makeError, nowIso } from './kernel/util.mjs';
import { getAgent } from './registry.mjs';
import { reclaimTurnDirectories } from './turn-directory.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';

const RECONCILE_STATES = new Set(['running', 'stalled', 'uncertain', 'failed', 'rerouted', 'completed']);
const NATIVE_STATES = new Set(['created', 'dispatched', 'running', 'needs_input', 'uncertain', 'completed', 'failed', 'rerouted']);

export async function awaitActiveRuns(db = null, { timeoutMs = 3000 } = {}) {
  const pending = [...ACTIVE_DISPATCHES];
  if (pending.length > 0) await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, Math.max(200, Number(timeoutMs) || 3000)))]);
  if (db && ACTIVE_RUNS.size > 0) {
    const targetStream = getBusStreamKey(db);
    for (const [key, handle] of ACTIVE_RUNS.entries()) {
      if (handle?.streamKey && targetStream && handle.streamKey !== targetStream) continue;
      try { updateTaskCas(db, handle?.taskId || key, { state: 'uncertain', error_code: 'HUB_SHUTDOWN', error_message: 'Hub process exited while local run was still active; inspect before retrying.' }); } catch { /* ignore */ }
    }
  }
  return { remaining_dispatches: ACTIVE_DISPATCHES.size, remaining_runs: ACTIVE_RUNS.size };
}

export async function cancelTask(db, taskId, { reason = 'Cancelled by operator', force = false } = {}, deps = {}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  const existing = readExecutorTask(db, safeTaskId);
  if (!existing) throw new Error(`Task not found: ${safeTaskId}`);
  if (existing.channel?.startsWith('cli-session/')) throw makeError('CLI_SESSION_RECOVERY_REQUIRED', 'Inspect the original request with session get. Use session reconcile after confirming the provider has stopped.');
  if (TERMINAL_STATES.has(existing.state)) throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; cannot cancel.`);

  let abortedLiveProcess = false;
  let crossProcess = false;
  let orphanConfirmed = false;
  let upstreamCancel = null;
  let stopConfirmed = false;
  const runKey = activeRunKey(db, safeTaskId);
  const active = ACTIVE_RUNS.get(runKey);
  const markUncertain = (cancelReason, code, errMsg, extra) => {
    const { task } = updateTaskCas(db, safeTaskId, { state: 'uncertain', cancel_requested_at: nowIso(), cancel_reason: String(cancelReason).slice(0, 500), error_code: code, error_message: errMsg });
    return { task, cancelled: false, uncertain: true, ...extra };
  };

  if (active && typeof active.cancel === 'function') {
    abortedLiveProcess = true;
    try { stopConfirmed = (await active.cancel(reason)) === true; } catch { stopConfirmed = false; }
    if (stopConfirmed) ACTIVE_RUNS.delete(runKey);
    else if (!force) {
      return markUncertain(reason || 'Cancel signal unconfirmed', 'CANCEL_UNCONFIRMED', 'Termination signal sent, but runner/process exit was not confirmed within timeout; inspect before retrying.',
        { cancel_requested: true, aborted_live_process: true, message: 'Termination signal sent, but process exit was not confirmed; task marked uncertain to block blind retry.' });
    }
  } else if (existing.owner_pid && existing.owner_pid !== process.pid && ['generic-cli', 'openai-http'].includes(existing.channel)) {
    if (!isProcessAlive(existing.owner_pid)) {
      orphanConfirmed = true;
      if (!force) {
        return markUncertain(reason || 'Owner process dead', 'OWNER_PROCESS_DEAD', `Owning process pid=${existing.owner_pid} exited unexpectedly; marked uncertain to prevent blind retry without inspection.`,
          { orphan_confirmed: true, message: `Owner pid=${existing.owner_pid} is dead; marked uncertain (inspect or pass force=true to mark cancelled).` });
      }
      stopConfirmed = true;
    } else {
      crossProcess = true;
      updateTaskCas(db, safeTaskId, { cancel_requested_at: nowIso(), cancel_reason: String(reason || 'Cancelled via cross-process signal').slice(0, 500) });
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        const cur = readExecutorTask(db, safeTaskId);
        if (cur?.state === 'cancelled') return { task: cur, cancelled: true, cross_process: true, aborted_live_process: true, forced: false };
        if (cur && TERMINAL_STATES.has(cur.state)) return { task: cur, cancelled: false, already_terminal: true, cross_process: true };
      }
      if (!force) return { task: readExecutorTask(db, safeTaskId), cancelled: false, cancel_requested: true, cross_process: true, aborted_live_process: false, message: `Cross-process cancel signal recorded for owner pid=${existing.owner_pid}; waiting for runner confirmation.` };
    }
  } else if (existing.member === 'dsh' && existing.external_id) {
    try {
      upstreamCancel = await (deps.callBaton || callBatonTool)('dsh_cancel', { run_id: existing.external_id }, { timeoutMs: 10000 });
      stopConfirmed = Boolean(upstreamCancel && upstreamCancel.ok !== false && !upstreamCancel.error && upstreamCancel.still_busy !== true);
      if (upstreamCancel?.still_busy === true || upstreamCancel?.ok === false) updateTaskCas(db, safeTaskId, { cancel_requested_at: nowIso(), cancel_reason: String(reason || 'DSH cancel requested').slice(0, 500) });
    } catch (e) { upstreamCancel = { error: String(e?.message || e) }; }
  }

  if (!stopConfirmed && !force) {
    const why = upstreamCancel?.still_busy === true ? 'DSH session reported still_busy=true (cancel_requested recorded; poll until stopped)'
      : upstreamCancel?.ok === false ? `DSH cancel returned ok=false (${upstreamCancel.reason || upstreamCancel.message || 'unconfirmed'})`
      : upstreamCancel?.error ? `upstream cancel failed (${upstreamCancel.error})` : `no live abort handle in this process for channel=${existing.channel}`;
    throw new Error(`Cannot confirm cancellation of ${safeTaskId}: ${why}. Cancel from the owning process or pass force=true after verifying the run stopped.`);
  }

  const { task: updated, changed } = updateTaskCas(db, safeTaskId, { state: 'cancelled', error_code: 'TASK_CANCELLED', error_message: String(reason || 'Cancelled by operator').slice(0, 500), completed_at: nowIso() });
  if (!changed && updated?.state !== 'cancelled') return { task: updated, cancelled: false, already_terminal: true, aborted_live_process: abortedLiveProcess, upstream_cancel: upstreamCancel };
  const forced = Boolean(force && !stopConfirmed);
  if (changed) {
    appendTaskLog(safeTaskId, 'system', `[cancelled] ${reason}`, db);
    releaseTaskRoomClaims(db, existing);
    tryLogProjectRoom(db, existing.project_dir, { actor: 'coordinator', kind: 'cancelled', message: `Cancelled \`${safeTaskId}\`` });
    logEvent(db, { taskId: safeTaskId, eventType: 'task.cancelled', actor: 'coordinator', payload: { member: existing.member, reason, aborted_live_process: abortedLiveProcess, orphan_confirmed: orphanConfirmed, forced } });
  }
  return { task: updated, cancelled: true, aborted_live_process: abortedLiveProcess, orphan_confirmed: orphanConfirmed, cross_process: crossProcess, forced, upstream_cancel: upstreamCancel };
}

export function sweepOrphanTasks(db) {
  reclaimTurnDirectories();
  const preSendRecovery = reconcilePreSendDispatchRollbacks(db);
  const candidates = db.prepare("SELECT task_id, member, channel, owner_pid FROM tasks WHERE state IN ('dispatching', 'running') AND owner_pid IS NOT NULL AND channel IN ('generic-cli', 'openai-http')").all();
  const recovered = [];
  for (const row of candidates) {
    if ((row.owner_pid === process.pid && ACTIVE_RUNS.has(activeRunKey(db, row.task_id))) || isProcessAlive(row.owner_pid)) continue;
    const { task, changed } = updateTaskCas(db, row.task_id, { state: 'uncertain', error_code: 'OWNER_PROCESS_DEAD', error_message: `Owning runner process (pid=${row.owner_pid}) exited unexpectedly; marked uncertain so workflow resume will not blindly resend.` });
    if (changed && task) {
      appendTaskLog(row.task_id, 'system', `[orphan-recovery] owner pid=${row.owner_pid} is dead; marked uncertain (inspect before retry)`, db);
      logEvent(db, { taskId: row.task_id, eventType: 'task.orphan_recovered', actor: row.member, payload: { owner_pid: row.owner_pid, state: 'uncertain' } });
      recovered.push(row.task_id);
    }
  }
  return { checked: candidates.length, recovered, pre_send_rolled_back: preSendRecovery.compensated };
}

export function reconcileTask(db, { taskId, externalId = null, sessionId = null, state = null, resultText = null, note = null }) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  const existing = readExecutorTask(db, safeTaskId);
  if (!existing) throw new Error(`Task not found: ${safeTaskId}`);
  if (existing.channel?.startsWith('cli-session/')) throw makeError('CLI_SESSION_RECOVERY_REQUIRED', 'Use the local session reconcile command with the original request ID.');
  if (TERMINAL_STATES.has(existing.state)) throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; refusing to overwrite.`);
  if (state && !RECONCILE_STATES.has(state)) throw new Error(`Invalid reconcile target state: ${state}`);
  if (state === 'completed' && (!resultText || !String(resultText).trim())) throw new Error('Reconciling a task to completed requires verified non-empty resultText.');
  const patch = {
    ...(externalId ? { external_id: externalId } : {}), ...(sessionId ? { session_id: sessionId } : {}),
    ...(state ? { state } : {}), ...(resultText ? { result_text: resultText } : {}),
    ...(state === 'completed' ? { completed_at: nowIso(), error_code: null, error_message: null } : (note ? { error_message: note } : {})),
  };
  if (Object.keys(patch).length === 0) return existing;
  const updated = updateTask(db, safeTaskId, patch);
  logEvent(db, { taskId: safeTaskId, eventType: 'task.reconciled', actor: 'coordinator', payload: { patch, note } });
  return updated;
}

export function recordNativeHandoff(db, {
  taskId = null, batchId = null, parentTaskId = null, member, role = 'implementer', projectDir,
  title = null, prompt = '', requestId = null, sessionId = null, mailMessageId = null,
  state = 'dispatched', worktreePath = null, branchName = null, resultText = null,
  evidence = null, errorCode = null, errorMessage = null,
}, deps = {}) {
  assertValidAgentId(member);
  const agent = getAgent(db, member);
  if (!NATIVE_MEMBERS.has(member) && !(agent?.enabled && agent.driver === 'desktop-native')) throw new Error(`Invalid member "${member}" for desktop-native handoff. Only desktop-native agents are permitted.`);
  if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
  if (!NATIVE_STATES.has(state)) throw new Error(`Invalid state: ${state}`);
  if (state === 'completed' && (!resultText || !String(resultText).trim())) throw new Error('Completing a native handoff requires non-empty verified resultText (delivery receipt alone is not completion).');
  const safeTaskId = taskId ? assertValidTaskId(taskId, 'task_id') : `ch_${member}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (batchId) assertValidTaskId(batchId, 'batch_id');
  if (parentTaskId) assertValidTaskId(parentTaskId, 'parent_task_id');

  const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId);
  const now = nowIso();
  let logDir;
  let logMsg;
  if (!existing) {
    if (!projectDir) throw new Error('projectDir is required when creating a new native handoff record');
    const resolved = resolveProjectDir(projectDir, { requireSubdir: false, workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots });
    db.prepare(`INSERT INTO tasks (task_id, batch_id, parent_task_id, project_dir, member, role, channel, title, prompt, state, external_id, session_id, worktree_path, branch_name, mail_message_id, result_text, evidence_json, error_code, error_message, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, 'desktop-native', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      safeTaskId, batchId, parentTaskId, resolved.windows, member, role, title || `${member}:${role}`, prompt || '(native desktop handoff)',
      state, requestId, sessionId, worktreePath, branchName, mailMessageId, resultText, evidence ? JSON.stringify(evidence) : null, errorCode, errorMessage, now, now, state === 'completed' ? now : null,
    );
    logDir = resolved.windows;
    logMsg = `Native handoff \`${safeTaskId}\` (${state}): ${String(title || '').slice(0, 80)}`;
  } else {
    if (existing.channel !== 'desktop-native' || existing.member !== member) throw new Error(`Refusing cross-member/cross-channel handoff update on ${safeTaskId} (owned by ${existing.member}/${existing.channel})`);
    if (TERMINAL_STATES.has(existing.state)) throw new Error(`Task ${safeTaskId} is already in terminal state=${existing.state}; refusing regression to ${state}.`);
    updateTask(db, safeTaskId, {
      state, ...(requestId ? { external_id: requestId } : {}), ...(sessionId ? { session_id: sessionId } : {}), ...(mailMessageId ? { mail_message_id: mailMessageId } : {}),
      ...(resultText !== null ? { result_text: resultText } : {}), ...(evidence !== null ? { evidence_json: JSON.stringify(evidence) } : {}),
      ...(state === 'completed' ? { completed_at: now, error_code: null, error_message: null } : { ...(errorCode !== null ? { error_code: errorCode } : {}), ...(errorMessage !== null ? { error_message: errorMessage } : {}) }),
    });
    logDir = existing.project_dir;
    logMsg = `Native handoff \`${safeTaskId}\` updated to ${state}`;
  }
  logEvent(db, { taskId: safeTaskId, eventType: `native.${state}`, actor: member, payload: existing ? { requestId: requestId || existing.external_id } : { requestId, sessionId } });
  tryLogProjectRoom(db, logDir, { actor: member, kind: `native.${state}`, message: logMsg });
  return readExecutorTask(db, safeTaskId);
}
