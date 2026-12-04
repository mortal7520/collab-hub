import path from 'node:path';
import { parseTaskRow } from './db.mjs';
import { recordEvidenceReceipt } from './dual-graph.mjs';
import {
  allowedRoomClaimNotes,
  expectedRoomClaimNote,
  legacyRoomClaimNote,
  matchesTaskRoomClaimOwnership,
  classifyMailLeaseOutcome,
  MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS,
} from './executor-lease-identity.mjs';
import { insertPreSendLeaseCleanupsTx } from './executor-lease-store.mjs';

export function readExecutorTask(db, taskId) {
  return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
}

export const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);
const ALLOWED_TASK_COLUMNS = new Set([
  'state', 'external_id', 'session_id', 'reply_generation', 'payload_sha256',
  'worktree_path', 'branch_name', 'result_text', 'evidence_json', 'error_code',
  'error_message', 'meta_json', 'mail_message_id', 'completed_at', 'attempted_at',
  'owner_pid', 'owner_token', 'cancel_requested_at', 'cancel_reason',
]);

let updateTaskCasSavepointSeq = 0;

function buildTerminalLeaseCleanupPayloadTx(db, task, leaseCleanupContext = null) {
  if (!task?.task_id) return null;
  if (task.meta?.pre_send_pending === true) return null;

  const tok = task.dispatch_token ? String(task.dispatch_token) : '';
  const allowedNotes = allowedRoomClaimNotes(task.task_id, tok || null, { includeLegacy: true });
  const seenClaimIds = new Set();
  const roomClaims = [];

  const activeByNote = [];
  if (tok) {
    try {
      const curNote = expectedRoomClaimNote(task.task_id, tok);
      for (const r of db.prepare("SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE status = 'active' AND notes = ?").all(curNote)) {
        activeByNote.push(r);
      }
    } catch {}
  }
  try {
    const legNote = legacyRoomClaimNote(task.task_id);
    for (const r of db.prepare("SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE status = 'active' AND notes = ?").all(legNote)) {
      if (!task.member || String(r.owner_agent || '') === String(task.member)) {
        activeByNote.push(r);
      }
    }
  } catch {}

  for (const r of activeByNote) {
    if (!r?.claim_id || seenClaimIds.has(r.claim_id)) continue;
    seenClaimIds.add(r.claim_id);
    roomClaims.push({
      claim_id: r.claim_id,
      owner_agent: r.owner_agent,
      task_scope: r.task_scope,
      expected_notes: r.notes,
    });
  }

  for (const prev of [
    ...(Array.isArray(leaseCleanupContext?.roomClaims) ? leaseCleanupContext.roomClaims : []),
    ...(Array.isArray(task.meta?.room_claims) ? task.meta.room_claims : []),
  ]) {
    if (!prev?.claim_id || seenClaimIds.has(prev.claim_id)) continue;
    let dbClaim = null;
    try {
      dbClaim = db.prepare('SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
    } catch {
      dbClaim = null;
    }
    const hasScope = prev.task_scope !== undefined && prev.task_scope !== null;
    if (!matchesTaskRoomClaimOwnership(dbClaim, {
      expectedClaimId: prev.claim_id,
      ownerAgent: prev.owner_agent || task.member,
      hasTaskScope: hasScope,
      taskScope: prev.task_scope,
      allowedNotes,
    })) {
      continue;
    }
    seenClaimIds.add(dbClaim.claim_id);
    roomClaims.push({
      claim_id: dbClaim.claim_id,
      owner_agent: dbClaim.owner_agent,
      task_scope: dbClaim.task_scope,
      expected_notes: dbClaim.notes,
    });
  }

  let mailLease = null;
  const reservePaths = Array.isArray(leaseCleanupContext?.reservePaths) && leaseCleanupContext.reservePaths.length > 0
    ? leaseCleanupContext.reservePaths
    : (Array.isArray(task.meta?.reserve_paths) ? task.meta.reserve_paths : []);
  if (tok && reservePaths.length > 0) {
    const hasCtxMail = Boolean(leaseCleanupContext && Object.prototype.hasOwnProperty.call(leaseCleanupContext, 'mailLeaseInfo'));
    const effectiveLeaseInfo = hasCtxMail ? leaseCleanupContext.mailLeaseInfo : (task.meta?.mail_lease ?? null);
    const reserveAttempted = Boolean(leaseCleanupContext?.mailReserveAttempted || Number(task.mail_reserve_attempted || 0) === 1);
    const leaseClass = classifyMailLeaseOutcome(effectiveLeaseInfo, { reserveAttempted });
    if (leaseClass.kind !== 'not_synced' && leaseClass.kind !== 'confirmed_zero') {
      mailLease = {
        projectDir: leaseCleanupContext?.projectDir || task.project_dir || '',
        member: task.member || '',
        paths: [...reservePaths],
        reservationIds: leaseClass.resIds,
        requireTokenVerify: leaseClass.kind === 'unknown_require_verify',
        verifyUntil: leaseClass.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null,
        releaseFn: typeof leaseCleanupContext?.releaseFn === 'function' ? leaseCleanupContext.releaseFn : null,
        findFn: typeof leaseCleanupContext?.findFn === 'function' ? leaseCleanupContext.findFn : null,
      };
    }
  }

  if (roomClaims.length === 0 && !mailLease) return null;
  return {
    taskId: task.task_id,
    dispatchToken: tok,
    roomClaims,
    mailLease,
  };
}

/**
 * Column-whitelisted, terminal-guarded CAS task update.
 * Returns `{ task, changed }` so callers never emit bogus audit events when a concurrent
 * terminal transition already won the race.
 */
export function updateTaskCas(db, taskId, fields, { allowTerminalOverwrite = false, leaseCleanupContext = null } = {}) {
  const keys = Object.keys(fields);
  for (const k of keys) {
    if (!ALLOWED_TASK_COLUMNS.has(k)) throw new Error(`Disallowed task column update: ${k}`);
  }
  const isTerminalTarget = Boolean(fields.state && TERMINAL_STATES.has(fields.state));
  const useLocalTx = isTerminalTarget && !db.isTransaction;
  const useSavepoint = isTerminalTarget && db.isTransaction;
  const spName = useSavepoint ? `ch_cas_${++updateTaskCasSavepointSeq}` : null;
  const now = new Date().toISOString();
  const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
  const vals = [...keys.map((k) => fields[k]), now, taskId];
  const guard = allowTerminalOverwrite ? '' : ` AND state NOT IN ('completed', 'failed', 'rerouted', 'cancelled')`;
  let changed = false;
  let task = null;
  if (useLocalTx) db.exec('BEGIN IMMEDIATE;');
  else if (useSavepoint) db.exec(`SAVEPOINT ${spName};`);
  try {
    const res = db.prepare(`UPDATE tasks SET ${sets} WHERE task_id = ?${guard}`).run(...vals);
    changed = (res.changes || 0) > 0;
    task = readExecutorTask(db, taskId);
    if (changed && isTerminalTarget && task) {
      const cleanupPayload = buildTerminalLeaseCleanupPayloadTx(db, task, leaseCleanupContext);
      if (cleanupPayload) {
        insertPreSendLeaseCleanupsTx(db, cleanupPayload);
      }
    }
    if (useLocalTx) db.exec('COMMIT;');
    else if (useSavepoint) db.exec(`RELEASE SAVEPOINT ${spName};`);
  } catch (err) {
    if (useLocalTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    } else if (useSavepoint) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${spName};`); } catch {}
      try { db.exec(`RELEASE SAVEPOINT ${spName};`); } catch {}
    }
    throw err;
  }
  if (changed && fields.state === 'completed' && task?.meta?.intent_id) {
    try {
      const hasReceipt = db.prepare('SELECT 1 FROM evidence_receipts WHERE task_id = ? LIMIT 1').get(task.task_id);
      if (!hasReceipt) {
        recordEvidenceReceipt(db, {
          missionId: task.meta.mission_id || task.batch_id || null,
          project: path.basename(String(task.project_dir || '')) || '*',
          taskId: task.task_id,
          nodeId: task.meta.intent_id,
          kind: 'command_output',
          actor: task.member || 'collab-hub',
          summary: `Task ${task.task_id} completed: ${String(task.title || '').slice(0, 120)}`,
          commandOrRef: `${task.member}/${task.role}`,
          exitCode: 0,
          payloadText: String(task.result_text || '').slice(0, 16000),
        });
      }
    } catch { /* best-effort */ }
  }
  return {
    changed,
    task,
  };
}

export function updateTask(db, taskId, fields, opts = {}) {
  return updateTaskCas(db, taskId, fields, opts).task;
}

/**
 * Dispatch a new bounded background task to dsh, muse, or claude (CLI).
 * Strictly validates task_id, enforces policy roots (including WORKTREE_DIR), persists dispatching intent first,
 * and never resends an existing task.
 */
