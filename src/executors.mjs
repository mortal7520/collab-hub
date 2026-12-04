import { reclaimTurnDirectories } from './turn-directory.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateBudget, evaluateBatchBudget } from './budget.mjs';
import {
  claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates,
  finalizeApprovalExecutionTx, releaseClaimedApprovalTx,
} from './approval-gates.mjs';
import {
  MAX_PROMPT_BYTES, NATIVE_MEMBERS, PAYLOAD_DIR,
  VALID_ROLES, WORKTREE_DIR, assertValidAgentId, assertValidTaskId, loadPolicy, normalizeRole, resolveProjectDir,
} from './config.mjs';
import { getBusStreamKey, getCommittedMemorySnapshot, isProcessAlive, logEvent, onDbTransactionSettled, openCommittedReadDb, parseTaskRow, queueCommittedTaskLog, recordChannelProjectAuthDenied, setMemberCooldown } from './db.mjs';
import { distillGraphContext, recordEvidenceReceipt } from './dual-graph.mjs';
import { hubBus } from './event-bus.mjs';
import {
  callBatonTool, callClaudeWorkerClient, canonicalGoJson, classifyDshWait,
  detectClaude429, extractDshText, isAckOnlyText,
  runGenericCliDriver, runMuseOperator, runOpenAiHttpDriver, sha256Hex, uuidv5Url,
} from './executor-drivers.mjs';
import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { planDispatch } from './prober.mjs';
import { getAgent } from './registry.mjs';
import { callCapabilitySync, resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { classifyLogLineToStep, recordTaskStep } from './step-parser.mjs';
import { findRoomForProjectDir, claimRoomPath, releaseRoomClaim, tryLogProjectRoom } from './workspace-room.mjs';

export { callBatonTool, canonicalGoJson, sha256Hex, uuidv5Url };
const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);
const ALLOWED_TASK_COLUMNS = new Set([
  'state', 'external_id', 'session_id', 'reply_generation', 'payload_sha256',
  'worktree_path', 'branch_name', 'result_text', 'evidence_json', 'error_code',
  'error_message', 'meta_json', 'mail_message_id', 'completed_at', 'attempted_at',
  'owner_pid', 'owner_token', 'cancel_requested_at', 'cancel_reason',
]);

const MAX_LOG_TASKS = 100;
const MAX_LOG_ENTRIES_PER_TASK = 200;
const MAX_LOG_BYTES_PER_TASK = 64 * 1024;
const MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS = 3600 * 1000;
const ACTIVE_DISPATCHES = new Set();
const ACTIVE_SEND_TOKENS = new Set();
const ACTIVE_PRE_SEND_TOKENS = new Set();
const PENDING_PRE_SEND_ROLLBACKS = new WeakMap();
const PENDING_MAIL_CLEANUP_FNS = new Map();
const PENDING_MAIL_FIND_FNS = new Map();
const IN_FLIGHT_MAIL_CLEANUPS = new Map();
const ACTIVE_RUNS = new Map();
const TASK_LOGS = new Map();
const TASK_LOGS_BY_STREAM = new Map();

function activeRunKey(db, taskId) {
  const sk = db ? getBusStreamKey(db) : null;
  return sk ? `${sk}\0${taskId}` : `\0${taskId}`;
}

function hasAnyActiveRunForTask(taskId) {
  const suffix = `\0${taskId}`;
  for (const k of ACTIVE_RUNS.keys()) {
    if (k.endsWith(suffix) || k === taskId) return true;
  }
  return false;
}

function pushEntryToLogMap(map, key, entry) {
  let bucket = map.get(key);
  if (!bucket) {
    if (map.size >= MAX_LOG_TASKS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
    bucket = { bytes: 0, entries: [] };
    map.set(key, bucket);
  }
  bucket.entries.push(entry);
  bucket.bytes += Buffer.byteLength(entry.text, 'utf8');
  while (bucket.entries.length > MAX_LOG_ENTRIES_PER_TASK || bucket.bytes > MAX_LOG_BYTES_PER_TASK) {
    const dropped = bucket.entries.shift();
    if (!dropped) break;
    bucket.bytes -= Buffer.byteLength(dropped.text, 'utf8');
  }
}
let updateTaskCasSavepointSeq = 0;
let cancelWatcherTimer = null;
let cancelWatcherDb = null;

function getPendingPreSendMap(db) {
  let m = PENDING_PRE_SEND_ROLLBACKS.get(db);
  if (!m) {
    m = new Map();
    PENDING_PRE_SEND_ROLLBACKS.set(db, m);
  }
  return m;
}

function parseMetaJsonSafe(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normProjectKey(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return '';
  let resolved = raw;
  if (!/^\/mnt\/[a-z]\//i.test(raw)) {
    try { resolved = path.resolve(raw); } catch {}
  } else {
    resolved = raw.replace(/^\/mnt\/([a-z])\/(.*)$/i, (_, d, rest) => `${d}:/${rest}`);
  }
  const s = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function normLeasePath(p) {
  return String(p || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function pathsOverlap(pathsA, pathsB) {
  const a = new Set((Array.isArray(pathsA) ? pathsA : []).map(normLeasePath).filter(Boolean));
  const b = new Set((Array.isArray(pathsB) ? pathsB : []).map(normLeasePath).filter(Boolean));
  if (a.size === 0 || b.size === 0 || a.has('*') || b.has('*')) return true;
  for (const p of a) {
    if (b.has(p)) return true;
  }
  return false;
}

function expectedRoomClaimNote(taskId, dispatchToken) {
  return `Task ${taskId} #${dispatchToken}`.slice(0, 200);
}

function legacyRoomClaimNote(taskId) {
  return `Task ${taskId}`.slice(0, 200);
}

function allowedRoomClaimNotes(taskId, dispatchToken = null, { includeLegacy = false } = {}) {
  const notes = [];
  if (taskId && dispatchToken) notes.push(expectedRoomClaimNote(taskId, dispatchToken));
  if (includeLegacy && taskId) notes.push(legacyRoomClaimNote(taskId));
  return [...new Set(notes)];
}

function normalizeScopeForCompare(scope) {
  return scope === null || scope === undefined ? '' : String(scope).trim();
}

function matchesTaskRoomClaimOwnership(claimRow, {
  expectedClaimId = null,
  ownerAgent = null,
  hasTaskScope = false,
  taskScope = '',
  allowedNotes = [],
} = {}) {
  if (!claimRow || claimRow.status !== 'active') return false;
  if (expectedClaimId && String(claimRow.claim_id) !== String(expectedClaimId)) return false;
  if (ownerAgent && String(claimRow.owner_agent || '') !== String(ownerAgent)) return false;
  if (hasTaskScope && normalizeScopeForCompare(claimRow.task_scope) !== normalizeScopeForCompare(taskScope)) return false;
  if (Array.isArray(allowedNotes) && allowedNotes.length > 0) {
    if (!allowedNotes.includes(String(claimRow.notes || ''))) return false;
  }
  return true;
}

function roomCleanupId(taskId, dispatchToken, claimId) {
  return dispatchToken ? `room:${dispatchToken}:${claimId}` : `room:legacy:${taskId}:${claimId}`;
}

function parsePositiveIntId(val) {
  if (typeof val === 'number') return Number.isSafeInteger(val) && val > 0 ? val : null;
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function extractReservationIds(leaseInfo) {
  if (!Array.isArray(leaseInfo?.granted)) return [];
  return leaseInfo.granted
    .map((g) => parsePositiveIntId(g?.id ?? g?.file_reservation_id))
    .filter((n) => n !== null);
}

function classifyMailLeaseOutcome(leaseInfo, { reserveAttempted = false } = {}) {
  if (!leaseInfo?.synced) {
    if (leaseInfo?.attempted === true || (reserveAttempted && !leaseInfo)) {
      return { kind: 'unknown_require_verify', resIds: [], uncertainAck: true };
    }
    return { kind: 'not_synced', resIds: [], uncertainAck: false };
  }
  const resIds = extractReservationIds(leaseInfo);
  if (Array.isArray(leaseInfo.granted)) {
    if (leaseInfo.granted.length === 0) {
      return leaseInfo.granted_known === false
        ? { kind: 'unknown_require_verify', resIds: [], uncertainAck: false }
        : { kind: 'confirmed_zero', resIds: [], uncertainAck: false };
    }
    if (resIds.length === leaseInfo.granted.length) {
      return { kind: 'known_ids', resIds, uncertainAck: false };
    }
    return { kind: 'unknown_require_verify', resIds, uncertainAck: false };
  }
  if (leaseInfo.has_conflicts === true || leaseInfo.granted_known === false) {
    return { kind: 'unknown_require_verify', resIds: [], uncertainAck: false };
  }
  return { kind: 'legacy_path_only', resIds: [], uncertainAck: false };
}

function buildMetaWithoutSendInFlight(metaObj, extraPatch = null) {
  const next = { ...(metaObj && typeof metaObj === 'object' ? metaObj : {}), ...(extraPatch || {}) };
  delete next.send_in_flight;
  delete next.send_owner_pid;
  delete next.send_started_at;
  return Object.keys(next).length ? JSON.stringify(next) : null;
}

function insertPreSendLeaseCleanupsTx(db, { taskId, dispatchToken = '', roomClaims = [], mailLease = null }) {
  if (!taskId) return;
  const tok = dispatchToken ? String(dispatchToken) : '';
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO pre_send_lease_cleanups (
      clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, expected_notes, require_token_verify, verify_until, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of (Array.isArray(roomClaims) ? roomClaims : [])) {
    if (!c?.claim_id) continue;
    const cid = roomCleanupId(taskId, tok, c.claim_id);
    const expNotes = (c.expected_notes !== null && c.expected_notes !== undefined)
      ? String(c.expected_notes).slice(0, 200)
      : (c.notes !== null && c.notes !== undefined
        ? String(c.notes).slice(0, 200)
        : (tok ? expectedRoomClaimNote(taskId, tok) : legacyRoomClaimNote(taskId)));
    stmt.run(
      cid,
      taskId,
      tok,
      'room_claim',
      '',
      String(c.owner_agent || ''),
      '[]',
      '[]',
      String(c.claim_id),
      c.task_scope != null ? String(c.task_scope) : '',
      expNotes,
      0,
      null,
      now,
    );
  }
  if (tok && mailLease && Array.isArray(mailLease.paths) && mailLease.paths.length > 0) {
    const cid = `mail:${tok}`;
    const resIds = Array.isArray(mailLease.reservationIds)
      ? mailLease.reservationIds.map((id) => parsePositiveIntId(id)).filter((n) => n !== null)
      : [];
    db.prepare(`
      INSERT INTO pre_send_lease_cleanups (
        clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, require_token_verify, verify_until, created_at
      ) VALUES (?, ?, ?, 'mail_lease', ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
      ON CONFLICT(clean_id) DO UPDATE SET
        reservation_ids_json = CASE
          WHEN pre_send_lease_cleanups.require_token_verify = 1 AND excluded.require_token_verify = 0 AND excluded.reservation_ids_json != '[]'
            THEN excluded.reservation_ids_json
          WHEN pre_send_lease_cleanups.reservation_ids_json = '[]' AND excluded.reservation_ids_json != '[]'
            THEN excluded.reservation_ids_json
          ELSE pre_send_lease_cleanups.reservation_ids_json
        END,
        require_token_verify = CASE
          WHEN pre_send_lease_cleanups.require_token_verify = 1 AND excluded.require_token_verify = 0 AND excluded.reservation_ids_json != '[]'
            THEN 0
          ELSE pre_send_lease_cleanups.require_token_verify
        END,
        verify_until = CASE
          WHEN pre_send_lease_cleanups.require_token_verify = 1 AND excluded.require_token_verify = 0 AND excluded.reservation_ids_json != '[]'
            THEN NULL
          WHEN pre_send_lease_cleanups.require_token_verify = 0
            THEN pre_send_lease_cleanups.verify_until
          ELSE COALESCE(pre_send_lease_cleanups.verify_until, excluded.verify_until)
        END
    `).run(
      cid,
      taskId,
      tok,
      String(mailLease.projectDir || ''),
      String(mailLease.member || ''),
      JSON.stringify(mailLease.paths),
      JSON.stringify(resIds),
      mailLease.requireTokenVerify ? 1 : 0,
      mailLease.verifyUntil || null,
      now,
    );
    if (typeof mailLease.releaseFn === 'function') {
      PENDING_MAIL_CLEANUP_FNS.set(cid, mailLease.releaseFn);
    }
    if (typeof mailLease.findFn === 'function') {
      PENDING_MAIL_FIND_FNS.set(cid, mailLease.findFn);
    }
  }
}

function persistPreSendLeaseCleanups(db, payload) {
  try {
    insertPreSendLeaseCleanupsTx(db, payload);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  }
}

function hasActiveOverlappingMailLease(db, { dispatchToken, projectDir, member, paths = [] }) {
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT task_id, dispatch_token, project_dir, meta_json
      FROM tasks
      WHERE state NOT IN ('completed', 'failed', 'rerouted', 'cancelled')
        AND member = ?
        AND (dispatch_token IS NULL OR dispatch_token != ?)
    `).all(String(member || ''), String(dispatchToken || ''));
  } catch {
    return true;
  }
  const targetProj = normProjectKey(projectDir);
  for (const r of rows) {
    if (normProjectKey(r.project_dir) !== targetProj) continue;
    const meta = parseMetaJsonSafe(r.meta_json);
    const activePathsRaw = Array.isArray(meta.reserve_paths) ? meta.reserve_paths : null;
    if (activePathsRaw && activePathsRaw.length > 0) {
      if (pathsOverlap(paths, activePathsRaw)) return true;
    } else if (meta.mail_lease?.synced === true) {
      return true;
    }
  }
  return false;
}

function findLiveInFlightPathOnlyMailCleanupTx(db, { projectDir, member, paths = [] }) {
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT clean_id, project_dir, member, paths_json, reservation_ids_json, in_flight_pid, in_flight_token, require_token_verify
      FROM pre_send_lease_cleanups
      WHERE kind = 'mail_lease'
        AND in_flight_pid IS NOT NULL
        AND member = ?
    `).all(String(member || ''));
  } catch {
    return null;
  }
  const targetProj = normProjectKey(projectDir);
  for (const row of rows) {
    if (Number(row.require_token_verify || 0) === 1) continue;
    let reservationIds = [];
    let rowPaths = [];
    try {
      const parsedIds = JSON.parse(row.reservation_ids_json || '[]');
      if (Array.isArray(parsedIds)) reservationIds = parsedIds.map((id) => parsePositiveIntId(id)).filter((n) => n !== null);
    } catch { reservationIds = []; }
    if (reservationIds.length > 0) continue;
    try {
      const parsedPaths = JSON.parse(row.paths_json || '[]');
      if (Array.isArray(parsedPaths)) rowPaths = parsedPaths;
    } catch { rowPaths = []; }
    if (normProjectKey(row.project_dir) !== targetProj || !pathsOverlap(rowPaths, paths)) continue;

    const pid = Number(row.in_flight_pid || 0);
    if (pid === process.pid) {
      if (IN_FLIGHT_MAIL_CLEANUPS.has(row.clean_id)) return row;
    } else if (pid > 0 && isProcessAlive(pid)) {
      return row;
    }
    try {
      db.prepare(`
        UPDATE pre_send_lease_cleanups
        SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL
        WHERE clean_id = ? AND in_flight_token IS ?
      `).run(row.clean_id, row.in_flight_token ?? null);
    } catch {}
  }
  return null;
}

async function waitInProcessOverlappingMailCleanups(projectDir, member, paths = []) {
  const overlapping = [];
  const targetProjNorm = normProjectKey(projectDir);
  for (const op of IN_FLIGHT_MAIL_CLEANUPS.values()) {
    if (op.requireTokenVerify) continue;
    if (op.reservationIds && op.reservationIds.length > 0) continue;
    if (op.member === member && normProjectKey(op.projectDir) === targetProjNorm && pathsOverlap(op.paths, paths)) {
      overlapping.push(op.promise);
    }
  }
  if (overlapping.length > 0) {
    await Promise.allSettled(overlapping);
  }
}

function compensatePreSendTaskTx(db, {
  taskId,
  dispatchToken,
  approvalId = null,
  roomClaims = [],
  mailLease = null,
  assumePotentialMailLease = false,
}) {
  let txStarted = false;
  let taskDeleted = false;
  let approvalReleased = false;
  let mailLeasePersisted = false;
  const expNote = dispatchToken ? expectedRoomClaimNote(taskId, dispatchToken) : null;
  let claimsToRelease = [];
  db.exec('BEGIN IMMEDIATE;');
  txStarted = true;
  try {
    const row = db.prepare('SELECT state, dispatch_token, external_id, project_dir, member, meta_json, mail_reserve_attempted FROM tasks WHERE task_id = ?').get(taskId);
    const sameGeneration = Boolean(row && dispatchToken && row.dispatch_token === dispatchToken);
    const meta = sameGeneration ? parseMetaJsonSafe(row?.meta_json) : {};
    const matchesPending = Boolean(sameGeneration && meta.pre_send_pending === true);
    const discoveredClaims = [];
    if (expNote) {
      const activeByNote = db.prepare("SELECT claim_id, owner_agent, task_scope FROM room_claims WHERE status = 'active' AND notes = ?")
        .all(expNote);
      for (const c of activeByNote) discoveredClaims.push(c);
    }
    if (sameGeneration && Array.isArray(meta.room_claims)) {
      for (const c of meta.room_claims) discoveredClaims.push(c);
    }

    const seenClaimIds = new Set();
    for (const prev of [...(Array.isArray(roomClaims) ? roomClaims : []), ...discoveredClaims]) {
      if (!prev?.claim_id || seenClaimIds.has(prev.claim_id)) continue;
      seenClaimIds.add(prev.claim_id);
      claimsToRelease.push(prev);
    }

    let effectiveMailLease = mailLease;
    if (
      !effectiveMailLease
      && assumePotentialMailLease
      && matchesPending
      && !row.external_id
      && Number(row.mail_reserve_attempted || 0) === 1
      && Array.isArray(meta.reserve_paths)
      && meta.reserve_paths.length > 0
    ) {
      const leaseClass = classifyMailLeaseOutcome(meta.mail_lease, { reserveAttempted: true });
      if (leaseClass.kind !== 'not_synced' && leaseClass.kind !== 'confirmed_zero') {
        effectiveMailLease = {
          projectDir: row.project_dir,
          member: row.member,
          paths: [...meta.reserve_paths],
          reservationIds: leaseClass.resIds,
          requireTokenVerify: leaseClass.kind === 'unknown_require_verify',
          verifyUntil: leaseClass.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null,
        };
      }
    }

    const targetApprovalId = approvalId || (sameGeneration ? meta.claimed_approval_id : null) || null;
    if (matchesPending && (row.state === 'dispatching' || (row.state === 'uncertain' && !row.external_id))) {
      const delRes = db.prepare('DELETE FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = ? AND external_id IS NULL')
        .run(taskId, dispatchToken, row.state);
      taskDeleted = Number(delRes.changes || 0) === 1;
      if (taskDeleted && targetApprovalId) {
        approvalReleased = releaseClaimedApprovalTx(db, { approvalId: targetApprovalId }).released;
      }
    } else if (matchesPending && row.state === 'cancelled') {
      delete meta.pre_send_pending;
      delete meta.pre_send_pid;
      delete meta.claimed_approval_id;
      db.prepare("UPDATE tasks SET meta_json = ?, updated_at = ? WHERE task_id = ? AND dispatch_token = ? AND state = 'cancelled'")
        .run(JSON.stringify(meta), new Date().toISOString(), taskId, dispatchToken);
      if (targetApprovalId) {
        approvalReleased = releaseClaimedApprovalTx(db, { approvalId: targetApprovalId }).released;
      }
    }

    // Persist any unreleased lease cleanups INSIDE the same TX as task deletion so external lock contention
    // right after COMMIT never drops orphaned room claims or unconfirmed mail releases.
    if (dispatchToken && (claimsToRelease.length > 0 || effectiveMailLease)) {
      insertPreSendLeaseCleanupsTx(db, {
        taskId,
        dispatchToken,
        roomClaims: claimsToRelease,
        mailLease: effectiveMailLease,
      });
      if (effectiveMailLease && Array.isArray(effectiveMailLease.paths) && effectiveMailLease.paths.length > 0) {
        mailLeasePersisted = true;
      }
    }
    db.exec('COMMIT;');
    txStarted = false;
  } catch (err) {
    if (txStarted) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    throw err;
  }

  let releasedRoomCount = 0;
  const remainingRoomClaims = [];
  for (const prev of claimsToRelease) {
    let curBefore = null;
    try {
      curBefore = db.prepare('SELECT status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
    } catch {
      remainingRoomClaims.push(prev);
      continue;
    }
    if (!curBefore || curBefore.status !== 'active' || (expNote && String(curBefore.notes || '') !== expNote)) {
      if (dispatchToken) {
        try { db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(`room:${dispatchToken}:${prev.claim_id}`); } catch {}
      }
      continue;
    }
    let failed = false;
    try {
      releaseRoomClaim(db, {
        claimId: prev.claim_id,
        ownerAgent: prev.owner_agent || curBefore.owner_agent,
        taskScope: prev.task_scope ?? curBefore.task_scope ?? null,
        expectedNotes: expNote,
      });
    } catch {
      failed = true;
    }
    try {
      const curAfter = db.prepare('SELECT status, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
      if (curAfter && curAfter.status === 'active' && (!expNote || String(curAfter.notes || '') === expNote)) {
        remainingRoomClaims.push(prev);
      } else {
        if (dispatchToken) {
          try { db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(`room:${dispatchToken}:${prev.claim_id}`); } catch {}
        }
        if (!failed && (!curAfter || curAfter.status !== 'active')) {
          releasedRoomCount += 1;
        }
      }
    } catch {
      if (failed) remainingRoomClaims.push(prev);
    }
  }
  return {
    compensated: taskDeleted || approvalReleased || releasedRoomCount > 0 || mailLeasePersisted,
    task_deleted: taskDeleted,
    approval_released: approvalReleased,
    mail_lease_persisted: mailLeasePersisted,
    remaining_room_claims: remainingRoomClaims,
  };
}

function releaseRoomCleanupRow(db, cRow) {
  if (!cRow?.clean_id) return { status: 'skipped_or_suppressed' };
  if (db.isTransaction) return { status: 'deferred_tx' };
  const claimId = cRow.claim_id;
  const hasExpectedNotesCol = cRow.expected_notes !== null && cRow.expected_notes !== undefined && String(cRow.expected_notes).length > 0;
  let allowedNotes = [];
  if (hasExpectedNotesCol) {
    allowedNotes = [String(cRow.expected_notes)];
  } else if (String(cRow.clean_id).startsWith('room:legacy:') || !cRow.dispatch_token) {
    allowedNotes = [legacyRoomClaimNote(cRow.task_id)];
  } else {
    allowedNotes = allowedRoomClaimNotes(cRow.task_id, cRow.dispatch_token, { includeLegacy: true });
  }
  const hasScope = cRow.task_scope !== null && cRow.task_scope !== undefined;
  let cur = null;
  try {
    cur = claimId ? db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(claimId) : null;
  } catch {
    return { status: 'pending' };
  }
  const expectedOwner = cRow.member || cur?.owner_agent || null;
  if (!matchesTaskRoomClaimOwnership(cur, {
    expectedClaimId: claimId,
    ownerAgent: expectedOwner,
    hasTaskScope: hasScope,
    taskScope: cRow.task_scope,
    allowedNotes,
  })) {
    try { db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(cRow.clean_id); } catch {}
    return { status: 'skipped_or_suppressed' };
  }
  try {
    releaseRoomClaim(db, {
      claimId,
      ownerAgent: expectedOwner,
      taskScope: hasScope ? cRow.task_scope : (cur.task_scope ?? null),
      expectedNotes: allowedNotes,
    });
  } catch { /* trigger or lock */ }
  let after = null;
  try {
    after = db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(claimId);
  } catch {
    return { status: 'pending' };
  }
  if (!after || after.status !== 'active') {
    try { db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(cRow.clean_id); } catch {}
    return { status: 'released', claimId };
  }
  if (!matchesTaskRoomClaimOwnership(after, {
    expectedClaimId: claimId,
    ownerAgent: expectedOwner,
    hasTaskScope: hasScope,
    taskScope: cRow.task_scope,
    allowedNotes,
  })) {
    try { db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(cRow.clean_id); } catch {}
    return { status: 'suppressed' };
  }
  return { status: 'pending' };
}

function claimAndReleaseMailCleanupRow(db, cleanId, {
  customReleaseMailPaths = null,
  customFindMailByToken = null,
  skipMailScope = null,
} = {}) {
  if (!cleanId) return { claimed: false, missing: true };
  if (db.isTransaction) return { claimed: false, deferred_tx: true };
  const existingLocal = IN_FLIGHT_MAIL_CLEANUPS.get(cleanId);
  if (existingLocal) {
    return { claimed: false, already_in_flight: true, promise: existingLocal.promise };
  }

  let claimedForAsync = false;
  let claimedOutcome = { claimed: false };
  let claimedCur = null;
  let claimedPaths = [];
  let claimedRequireTokenVerify = false;
  let claimedVerifyUntil = null;
  let claimedReservationIds = [];
  const attemptToken = randomUUID();
  let settleOp = null;
  const opPromise = new Promise((resolve) => { settleOp = resolve; });
  let registeredLocalPlaceholder = false;
  let txActive = false;
  try {
    db.exec('BEGIN IMMEDIATE;');
    txActive = true;
    const cur = db.prepare('SELECT * FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId);
    if (!cur || cur.kind !== 'mail_lease') {
      claimedOutcome = { claimed: false, missing: true };
    } else {
      let curPaths = [];
      let curResIds = [];
      try {
        const parsedPaths = JSON.parse(cur.paths_json || '[]');
        if (Array.isArray(parsedPaths)) curPaths = parsedPaths;
      } catch { curPaths = []; }
      try {
        const parsedCurIds = JSON.parse(cur.reservation_ids_json || '[]');
        if (Array.isArray(parsedCurIds)) curResIds = parsedCurIds.map((id) => parsePositiveIntId(id)).filter((n) => n !== null);
      } catch { curResIds = []; }
      const curPid = Number(cur.in_flight_pid || 0);
      const curRequireVerify = Number(cur.require_token_verify || 0) === 1;
      const skipForScope = !curRequireVerify
        && curResIds.length === 0
        && Boolean(
          skipMailScope
          && normProjectKey(skipMailScope.projectDir) === normProjectKey(cur.project_dir)
          && (!skipMailScope.member || skipMailScope.member === cur.member)
          && pathsOverlap(curPaths, skipMailScope.paths),
        );
      const heldLocally = curPid === process.pid && IN_FLIGHT_MAIL_CLEANUPS.has(cleanId);
      const heldRemotely = curPid > 0 && curPid !== process.pid && isProcessAlive(curPid);
      const overlappingActive = !curRequireVerify && curResIds.length === 0 && hasActiveOverlappingMailLease(db, {
        dispatchToken: cur.dispatch_token,
        projectDir: cur.project_dir,
        member: cur.member,
        paths: curPaths,
      });
      if (heldLocally) {
        claimedOutcome = { claimed: false, already_in_flight: true, promise: IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.promise };
      } else if (heldRemotely) {
        claimedOutcome = { claimed: false, held_remotely: true };
      } else if (skipForScope || overlappingActive) {
        claimedOutcome = { claimed: false, deferred_overlap: true };
      } else {
        const upd = db.prepare(`
          UPDATE pre_send_lease_cleanups
          SET in_flight_pid = ?, in_flight_at = ?, in_flight_token = ?
          WHERE clean_id = ? AND in_flight_token IS ?
        `).run(process.pid, new Date().toISOString(), attemptToken, cleanId, cur.in_flight_token ?? null);
        if (Number(upd?.changes || 0) === 1) {
          claimedForAsync = true;
          claimedCur = cur;
          claimedPaths = curPaths;
          claimedRequireTokenVerify = curRequireVerify;
          claimedVerifyUntil = cur.verify_until || null;
          claimedReservationIds = curResIds;
          // Register local placeholder + shared promise BEFORE COMMIT so synchronous onDbTransactionSettled listeners cannot re-enter & double-release.
          IN_FLIGHT_MAIL_CLEANUPS.set(cleanId, {
            token: attemptToken,
            promise: opPromise,
            projectDir: cur.project_dir,
            member: cur.member,
            paths: curPaths,
            reservationIds: curResIds,
            requireTokenVerify: curRequireVerify,
          });
          registeredLocalPlaceholder = true;
        }
      }
    }
    db.exec('COMMIT;');
    txActive = false;
  } catch {
    if (registeredLocalPlaceholder) {
      if (IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.token === attemptToken) {
        IN_FLIGHT_MAIL_CLEANUPS.delete(cleanId);
      }
      registeredLocalPlaceholder = false;
    }
    if (txActive) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
    claimedForAsync = false;
  }

  if (!claimedForAsync || !claimedCur) {
    if (registeredLocalPlaceholder && IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.token === attemptToken) {
      IN_FLIGHT_MAIL_CLEANUPS.delete(cleanId);
    }
    settleOp();
    return claimedOutcome;
  }

  const releaseFn = customReleaseMailPaths || PENDING_MAIL_CLEANUP_FNS.get(cleanId) || releaseMailPaths;
  const findFn = customFindMailByToken || PENDING_MAIL_FIND_FNS.get(cleanId) || findMailReservationsByToken;
  Promise.resolve()
    .then(async () => {
      if (claimedRequireTokenVerify) {
        const found = await findFn({
          projectDir: claimedCur.project_dir,
          member: claimedCur.member,
          dispatchToken: claimedCur.dispatch_token,
          paths: claimedPaths,
        });
        if (!found || found.verified !== true) {
          return { synced: false, reason: found?.reason || 'mail_token_verify_failed' };
        }
        const verifiedIds = Array.isArray(found.reservation_ids)
          ? found.reservation_ids.map((id) => parsePositiveIntId(id)).filter((n) => n !== null)
          : [];
        const allIds = [...new Set([...claimedReservationIds, ...verifiedIds])];
        if (allIds.length === 0) {
          const verifyUntilMs = claimedVerifyUntil ? Date.parse(claimedVerifyUntil) : 0;
          if (Number.isFinite(verifyUntilMs) && verifyUntilMs > Date.now()) {
            return { synced: false, reason: 'mail_ack_uncertain_recheck_window' };
          }
          return { synced: true, verified_none: true };
        }
        try {
          if (db.isOpen !== false) {
            db.prepare(`
              UPDATE pre_send_lease_cleanups
              SET reservation_ids_json = ?, require_token_verify = 0, verify_until = NULL
              WHERE clean_id = ? AND in_flight_token = ?
            `).run(JSON.stringify(allIds), cleanId, attemptToken);
          }
        } catch {}
        return releaseFn({
          projectDir: claimedCur.project_dir,
          member: claimedCur.member,
          paths: claimedPaths,
          reservationIds: allIds,
          requireReservationIds: true,
        });
      }
      return releaseFn({
        projectDir: claimedCur.project_dir,
        member: claimedCur.member,
        paths: claimedPaths,
        reservationIds: claimedReservationIds,
        ...(claimedReservationIds.length > 0 ? { requireReservationIds: true } : {}),
      });
    })
    .then(
      (mailRes) => {
        try {
          if (db.isOpen !== false) {
            if (!mailRes || mailRes.synced !== false) {
              const del = db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ? AND in_flight_token = ?')
                .run(cleanId, attemptToken);
              if (Number(del?.changes || 0) === 1) {
                PENDING_MAIL_CLEANUP_FNS.delete(cleanId);
                PENDING_MAIL_FIND_FNS.delete(cleanId);
              }
            } else {
              db.prepare(`
                UPDATE pre_send_lease_cleanups
                SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL
                WHERE clean_id = ? AND in_flight_token = ?
              `).run(cleanId, attemptToken);
            }
          }
        } catch {}
        if (IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.token === attemptToken) {
          IN_FLIGHT_MAIL_CLEANUPS.delete(cleanId);
        }
        settleOp();
      },
      () => {
        try {
          if (db.isOpen !== false) {
            db.prepare(`
              UPDATE pre_send_lease_cleanups
              SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL
              WHERE clean_id = ? AND in_flight_token = ?
            `).run(cleanId, attemptToken);
          }
        } catch {}
        if (IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.token === attemptToken) {
          IN_FLIGHT_MAIL_CLEANUPS.delete(cleanId);
        }
        settleOp();
      },
    );

  return { claimed: true, promise: opPromise };
}

async function consumeCommittedTaskCleanups(db, {
  taskId,
  dispatchToken = '',
  releaseFn = null,
  findFn = null,
} = {}) {
  if (!db || db.isOpen === false || !taskId) return { deferred_tx: false };
  if (db.isTransaction) return { deferred_tx: true };
  const tok = dispatchToken ? String(dispatchToken) : '';
  const mailCid = tok ? `mail:${tok}` : null;
  if (mailCid) {
    if (typeof releaseFn === 'function') PENDING_MAIL_CLEANUP_FNS.set(mailCid, releaseFn);
    if (typeof findFn === 'function') PENDING_MAIL_FIND_FNS.set(mailCid, findFn);
  }
  let rows = [];
  try {
    rows = db.prepare('SELECT * FROM pre_send_lease_cleanups WHERE task_id = ? AND dispatch_token = ? ORDER BY created_at ASC')
      .all(taskId, tok);
  } catch {
    rows = [];
  }
  const mailPromises = [];
  for (const cRow of rows) {
    if (cRow.kind === 'room_claim') {
      releaseRoomCleanupRow(db, cRow);
    } else if (cRow.kind === 'mail_lease') {
      const claimRes = claimAndReleaseMailCleanupRow(db, cRow.clean_id, {
        customReleaseMailPaths: releaseFn,
        customFindMailByToken: findFn,
      });
      if ((claimRes.claimed || claimRes.already_in_flight) && claimRes.promise) {
        mailPromises.push(claimRes.promise);
      }
    }
  }
  if (mailPromises.length > 0) {
    await Promise.allSettled(mailPromises);
  }
  if (mailCid && db.isOpen !== false) {
    try {
      const stillPresent = db.prepare('SELECT 1 FROM pre_send_lease_cleanups WHERE clean_id = ?').get(mailCid);
      if (!stillPresent) {
        PENDING_MAIL_CLEANUP_FNS.delete(mailCid);
        PENDING_MAIL_FIND_FNS.delete(mailCid);
      }
    } catch {}
  }
  return { deferred_tx: false };
}

/**
 * Retry/recover any pre-send task claims (`dispatching` / `cancelled` / `uncertain` without `external_id`, `pre_send_pending`)
 * or unreleased pre-send mail/room leases whose cleanup deferred on lock, crash, or transient failure.
 */
export function reconcilePreSendDispatchRollbacks(db, { skipMailScope = null, releaseMailPaths: customReleaseMailPaths = null, findMailReservationsByToken: customFindMailByToken = null } = {}) {
  const compensated = [];
  const pending = [];
  const pendingSet = new Set();
  const markPending = (id) => {
    if (!pendingSet.has(id)) {
      pendingSet.add(id);
      pending.push(id);
    }
  };

  // 1. Retry in-process TX rollbacks that previously deferred on SQLite lock contention
  const pendingMap = PENDING_PRE_SEND_ROLLBACKS.get(db);
  if (pendingMap && pendingMap.size > 0) {
    for (const [entryKey, entry] of [...pendingMap.entries()]) {
      if (ACTIVE_PRE_SEND_TOKENS.has(entry.dispatchToken)) continue;
      let txOk = false;
      let remainingClaims = entry.roomClaims || [];
      try {
        const res = compensatePreSendTaskTx(db, entry);
        txOk = true;
        entry.approvalId = null;
        entry.roomClaims = res.remaining_room_claims;
        remainingClaims = res.remaining_room_claims;
        if (res.compensated) compensated.push({ task_id: entry.taskId, ...res });
      } catch {
        markPending(entry.taskId);
        continue;
      }
      if (txOk) {
        pendingMap.delete(entryKey);
        if (remainingClaims.length > 0 || entry.mailLease) markPending(entry.taskId);
      }
    }
  }

  // 2. Recover dead-process pre_send_pending tasks first so their durable mail/room cleanups enter the ledger before dispatch
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT task_id, dispatch_token, meta_json
      FROM tasks
      WHERE state IN ('dispatching', 'cancelled', 'uncertain')
        AND external_id IS NULL
        AND meta_json LIKE '%pre_send_pending%'
    `).all();
  } catch {
    rows = [];
  }

  for (const row of rows) {
    if (!row?.dispatch_token || ACTIVE_PRE_SEND_TOKENS.has(row.dispatch_token)) continue;
    const meta = parseMetaJsonSafe(row.meta_json);
    if (meta.pre_send_pending !== true) continue;
    if (meta.pre_send_pid && Number(meta.pre_send_pid) !== process.pid && isProcessAlive(Number(meta.pre_send_pid))) {
      continue;
    }
    try {
      const res = compensatePreSendTaskTx(db, {
        taskId: row.task_id,
        dispatchToken: row.dispatch_token,
        approvalId: meta.claimed_approval_id || null,
        roomClaims: Array.isArray(meta.room_claims) ? meta.room_claims : [],
        assumePotentialMailLease: true,
      });
      if (res.compensated) compensated.push({ task_id: row.task_id, ...res });
      if (res.remaining_room_claims.length > 0 || res.mail_lease_persisted) markPending(row.task_id);
    } catch {
      markPending(row.task_id);
    }
  }

  // 3. Process durable pre_send_lease_cleanups (room claims & mail leases)
  let cleanupRows = [];
  try {
    cleanupRows = db.prepare('SELECT * FROM pre_send_lease_cleanups ORDER BY created_at ASC').all();
  } catch {
    cleanupRows = [];
  }
  for (const cRow of cleanupRows) {
    if (cRow.dispatch_token && ACTIVE_PRE_SEND_TOKENS.has(cRow.dispatch_token)) continue;
    if (cRow.kind === 'room_claim') {
      const rRes = releaseRoomCleanupRow(db, cRow);
      if (rRes.status === 'released') {
        compensated.push({
          task_id: cRow.task_id,
          compensated: true,
          task_deleted: false,
          approval_released: false,
          remaining_room_claims: [],
          room_claim_released: rRes.claimId,
        });
      } else if (rRes.status === 'pending' || rRes.status === 'deferred_tx') {
        markPending(cRow.task_id);
      }
      continue;
    }

    if (cRow.kind === 'mail_lease') {
      markPending(cRow.task_id);
      claimAndReleaseMailCleanupRow(db, cRow.clean_id, {
        customReleaseMailPaths,
        customFindMailByToken,
        skipMailScope,
      });
    }
  }

  return { compensated, pending };
}

function releaseTaskRoomClaims(db, taskRow) {
  const claims = taskRow?.meta?.room_claims;
  if (!Array.isArray(claims) || !claims.length) return;
  const tok = taskRow?.dispatch_token ? String(taskRow.dispatch_token) : '';
  const releaseNow = () => {
    const allowedNotes = allowedRoomClaimNotes(taskRow?.task_id, tok || null, { includeLegacy: true });
    for (const prev of claims) {
      if (!prev?.claim_id) continue;
      let cur = null;
      try {
        cur = db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
      } catch {
        continue;
      }
      const hasScope = prev.task_scope !== null && prev.task_scope !== undefined;
      const expectedOwner = prev.owner_agent || taskRow?.member || cur?.owner_agent || null;
      if (!matchesTaskRoomClaimOwnership(cur, {
        expectedClaimId: prev.claim_id,
        ownerAgent: expectedOwner,
        hasTaskScope: hasScope,
        taskScope: prev.task_scope,
        allowedNotes,
      })) {
        if (taskRow?.task_id) {
          try {
            db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(roomCleanupId(taskRow.task_id, tok, prev.claim_id));
          } catch {}
        }
        continue;
      }
      let failed = false;
      try {
        releaseRoomClaim(db, {
          claimId: prev.claim_id,
          ownerAgent: expectedOwner,
          taskScope: hasScope ? prev.task_scope : (cur.task_scope ?? null),
          ...(allowedNotes.length > 0 ? { expectedNotes: allowedNotes } : {}),
        });
      } catch {
        failed = true;
      }
      if (!failed && taskRow?.task_id) {
        try {
          const after = db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
          if (!matchesTaskRoomClaimOwnership(after, {
            expectedClaimId: prev.claim_id,
            ownerAgent: expectedOwner,
            hasTaskScope: hasScope,
            taskScope: prev.task_scope,
            allowedNotes,
          })) {
            db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?').run(roomCleanupId(taskRow.task_id, tok, prev.claim_id));
          }
        } catch {}
      }
    }
  };

  if (db.isTransaction) {
    let handled = false;
    const unsub = onDbTransactionSettled(db, () => {
      if (handled) return;
      handled = true;
      unsub();
      if (db.isOpen === false || db.isTransaction) return;
      try {
        const fresh = taskRow?.task_id ? parseTaskRow(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(taskRow.task_id)) : null;
        if (fresh && TERMINAL_STATES.has(fresh.state)) releaseNow();
      } catch {}
    });
    return;
  }
  releaseNow();
}

function trackBackgroundPromise(promise) {
  ACTIVE_DISPATCHES.add(promise);
  promise.finally(() => { ACTIVE_DISPATCHES.delete(promise); }).catch(() => {});
  return promise;
}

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

function ensureCancelWatcher(db) {
  if (!db) return;
  cancelWatcherDb = db;
  if (cancelWatcherTimer) return;
  cancelWatcherTimer = setInterval(() => {
    if (ACTIVE_RUNS.size === 0) {
      clearInterval(cancelWatcherTimer);
      cancelWatcherTimer = null;
      return;
    }
    try {
      for (const [key, handle] of ACTIVE_RUNS.entries()) {
        const targetDb = handle?.db || cancelWatcherDb;
        const tid = handle?.taskId || key;
        if (!targetDb || targetDb.isOpen === false || targetDb.isTransaction) continue;
        const row = targetDb.prepare('SELECT cancel_requested_at, cancel_reason, state FROM tasks WHERE task_id = ?').get(tid);
        if (row && (row.cancel_requested_at || row.state === 'cancelled')) {
          Promise.resolve(handle.cancel(row.cancel_reason || 'Cancelled via cross-process signal')).catch(() => {});
        }
      }
    } catch { /* best-effort */ }
  }, 250);
  cancelWatcherTimer.unref();
}

export function appendTaskLog(taskId, stream, text, db = null) {
  if (!taskId || !text) return;
  const chunk = String(text).slice(0, 4096);
  if (!chunk) return;
  const now = new Date().toISOString();
  const entry = { ts: now, stream: stream || 'stdout', text: chunk };
  const streamKey = db ? getBusStreamKey(db) : null;
  const pushRamEntry = () => {
    pushEntryToLogMap(TASK_LOGS, taskId, entry);
    if (streamKey) {
      pushEntryToLogMap(TASK_LOGS_BY_STREAM, `${streamKey}\0${taskId}`, entry);
    }
  };
  if (!db) {
    pushRamEntry();
    hubBus.publish('task.log', { log_id: 0, task_id: taskId, stream: entry.stream, text: entry.text, source_pid: process.pid });
    return;
  }
  let logId = 0;
  try {
    const res = db.prepare(`
      INSERT INTO task_logs (task_id, stream, text, created_at)
      VALUES (?, ?, ?, ?)
    `).run(taskId, entry.stream, entry.text, now);
    if (Number(res?.changes || 0) !== 1) return;
    logId = Number(res.lastInsertRowid || 0);
    try {
      recordTaskStep(db, classifyLogLineToStep({ taskId, logId, stream: entry.stream, text: entry.text, createdAt: now }));
    } catch {
      /* best-effort structured step classification */
    }
  } catch {
    return;
  }
  if (logId <= 0) return;
  queueCommittedTaskLog(db, {
    logId,
    taskId,
    stream: entry.stream,
    text: entry.text,
    createdAt: now,
    onCommitted: pushRamEntry,
  });
}

export function getTaskLogs(taskId, db = null) {
  const safeId = assertValidTaskId(taskId, 'task_id');
  let logs = [];
  let ownerPid = null;
  let ownerAlive = false;
  let localActive = false;
  let cancelRequested = false;

  if (db) {
    const streamKey = getBusStreamKey(db);
    let sqlAuthoritative = false;
    let taskRow = null;
    try {
      const handle = openCommittedReadDb(db);
      if (handle) {
        try {
          const prep = handle.reader === db
            ? (db.__origPrepare || db.prepare.bind(db))
            : handle.reader.prepare.bind(handle.reader);
          const rows = prep(`
            SELECT id, stream, text, created_at
            FROM task_logs
            WHERE task_id = ?
            ORDER BY id DESC
            LIMIT ?
          `).all(safeId, MAX_LOG_ENTRIES_PER_TASK).reverse();
          logs = rows.map((r) => ({ id: r.id, ts: r.created_at, stream: r.stream, text: r.text }));
          taskRow = prep('SELECT state, owner_pid, cancel_requested_at FROM tasks WHERE task_id = ?').get(safeId) || null;
          sqlAuthoritative = true;
        } finally {
          handle.close();
        }
      } else {
        const memSnap = getCommittedMemorySnapshot(db);
        if (memSnap) {
          const matching = memSnap.getTaskLogs(safeId, MAX_LOG_ENTRIES_PER_TASK);
          logs = matching.map((r) => ({
            id: r.id, ts: r.created_at, stream: r.stream, text: r.text,
          }));
          taskRow = memSnap.getTask(safeId);
          sqlAuthoritative = true;
        }
      }
    } catch { /* fallback only to stream-scoped RAM below */ }

    if (sqlAuthoritative) {
      if (taskRow) {
        localActive = ACTIVE_RUNS.has(activeRunKey(db, safeId));
        ownerPid = taskRow.owner_pid ?? (localActive ? process.pid : null);
        ownerAlive = localActive || Boolean(taskRow.owner_pid && !TERMINAL_STATES.has(taskRow.state) && isProcessAlive(taskRow.owner_pid));
        cancelRequested = Boolean(taskRow.cancel_requested_at);
      }
    } else if (streamKey) {
      const streamBucket = TASK_LOGS_BY_STREAM.get(`${streamKey}\0${safeId}`);
      logs = streamBucket ? streamBucket.entries.slice() : [];
    }
  } else {
    localActive = hasAnyActiveRunForTask(safeId);
    ownerPid = localActive ? process.pid : null;
    ownerAlive = localActive;
    const bucket = TASK_LOGS.get(safeId);
    logs = bucket ? bucket.entries.slice() : [];
  }
  return {
    task_id: safeId,
    active: localActive || ownerAlive,
    owner_pid: ownerPid,
    owner_alive: ownerAlive,
    cancel_requested: cancelRequested,
    logs,
  };
}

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
function updateTaskCas(db, taskId, fields, { allowTerminalOverwrite = false, leaseCleanupContext = null } = {}) {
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
    task = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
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

function updateTask(db, taskId, fields, opts = {}) {
  return updateTaskCas(db, taskId, fields, opts).task;
}

/**
 * Dispatch a new bounded background task to dsh, muse, or claude (CLI).
 * Strictly validates task_id, enforces policy roots (including WORKTREE_DIR), persists dispatching intent first,
 * and never resends an existing task.
 */
export function assertFleetNotPaused(db) {
  let pauseRow = null;
  try {
    pauseRow = db.prepare("SELECT value_json FROM v6_governance_state WHERE key = 'global_pause'").get();
  } catch (err) {
    if (/no such table:\s*v6_governance_state/i.test(String(err?.message || ''))) return;
    throw Object.assign(
      new Error(`FLEET_PAUSE_STATE_UNREADABLE: ${err.message}`),
      { code: 'FLEET_PAUSE_STATE_UNREADABLE' },
    );
  }
  if (!pauseRow) return;
  let parsedPause;
  try {
    parsedPause = JSON.parse(String(pauseRow.value_json ?? ''));
  } catch (parseErr) {
    throw Object.assign(
      new Error(`FLEET_PAUSE_STATE_CORRUPT: Invalid JSON in v6_governance_state.global_pause (${parseErr.message})`),
      { code: 'FLEET_PAUSE_STATE_CORRUPT' },
    );
  }
  if (!parsedPause || typeof parsedPause !== 'object' || Array.isArray(parsedPause) || typeof parsedPause.paused !== 'boolean') {
    throw Object.assign(
      new Error('FLEET_PAUSE_STATE_CORRUPT: global_pause must decode to an object with a boolean paused field'),
      { code: 'FLEET_PAUSE_STATE_CORRUPT' },
    );
  }
  if (parsedPause.paused === true) {
    throw Object.assign(
      new Error(`FLEET_PAUSED: ${parsedPause.reason || 'Global Fleet Pause is active'}`),
      { code: 'FLEET_PAUSED' },
    );
  }
}

export async function dispatchBackgroundTask(db, {
  taskId = null,
  batchId = null,
  parentTaskId = null,
  dependsOn = [],
  autoInjectContext = false,
  autoFallback = false,
  asyncRun = false,
  injectGuardrails = true,
  injectGraphContext = false,
  approvalId = null,
  intentId = null,
  missionId = null,
  upgradeItemId = null,
  upgradeWorktreeId = null,
  reservePaths = [],
  allowLeaseConflict = false,
  member,
  role = 'researcher',
  projectDir,
  title,
  prompt,
  worktreePath = null,
  branchName = null,
  mailMessageId = null,
  waitSec = 0,
}, deps = {}) {
  role = normalizeRole(role);
  if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');

  assertFleetNotPaused(db);

  // Reconcile any prior never-sent pre-send rows/approvals whose rollback deferred on SQLite lock
  const preSkipScope = (Array.isArray(reservePaths) && reservePaths.length > 0 && (worktreePath || projectDir))
    ? { projectDir: worktreePath || projectDir, member: member === 'auto' ? null : member, paths: reservePaths }
    : null;
  reconcilePreSendDispatchRollbacks(db, { skipMailScope: preSkipScope });

  // Pre-dispatch smart routing: supports member="auto" or autoFallback=true when target is offline/in-cooldown
  // Strictly pre-send only — never retries or resends an already-sent task!
  let routedFrom = null;
  if (member === 'auto') {
    const plan = planDispatch(db, { role, prompt, title, requireBackgroundAuto: true });
    if (!plan.recommended) {
      throw new Error(`Auto-routing found no online background agent for role="${role}" (skipped: ${plan.skipped.map((s) => `${s.member}:${s.reason}`).join(', ')})`);
    }
    routedFrom = 'auto';
    member = plan.recommended.member;
  } else {
    assertValidAgentId(member);
    if (autoFallback) {
      const candidate = getAgent(db, member);
      const stRow = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
      const ch = candidate?.driver === 'claude-dual' ? 'claude-cli' : candidate?.driver;
      const cdActive = stRow?.cooldown_until && Date.parse(stRow.cooldown_until) > Date.now()
        && (!stRow.cooldown_channel || stRow.cooldown_channel === ch);
      const unavailable = !candidate || !candidate.enabled || cdActive || ['offline', 'dormant'].includes(stRow?.state);
      if (unavailable) {
        const plan = planDispatch(db, { role, prompt, title, exclude: [member], requireBackgroundAuto: true });
        if (plan.recommended) {
          routedFrom = `${member}(${cdActive ? 'cooldown' : (stRow?.state || 'unavailable')})`;
          member = plan.recommended.member;
        }
      }
    }
  }

  assertValidAgentId(member);
  const agent = getAgent(db, member);
  if (!agent || !agent.enabled) {
    throw new Error(`Agent "${member}" is not registered or is disabled. Register it via collab_agent_register first.`);
  }
  const bgDrivers = new Set(['dsh-baton', 'muse-tailnet', 'claude-dual', 'generic-cli', 'openai-http']);
  if (!bgDrivers.has(agent.driver)) {
    throw new Error(`Agent "${member}" uses driver "${agent.driver}". Send via native desktop bridge and call collab_record_handoff.`);
  }

  const safeTaskId = taskId
    ? assertValidTaskId(taskId, 'task_id')
    : `ch_${member}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (batchId) assertValidTaskId(batchId, 'batch_id');
  if (parentTaskId) assertValidTaskId(parentTaskId, 'parent_task_id');

  // DAG dependency gate: verify all dependsOn tasks exist and are completed!
  const depList = Array.isArray(dependsOn) ? dependsOn.map((d) => assertValidTaskId(d, 'depends_on')) : [];
  let upstreamBlock = '';
  if (depList.length > 0) {
    const depRows = depList.map((id) => ({ id, row: parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id)) }));
    const blockers = depRows.filter((d) => !d.row || d.row.state !== 'completed');
    if (blockers.length > 0) {
      const desc = blockers.map((b) => `${b.id}(${b.row ? b.row.state : 'missing'})`).join(', ');
      throw new Error(`Dependency gate blocked dispatch for ${safeTaskId}: incomplete upstream tasks: ${desc}`);
    }
    if (autoInjectContext) {
      let injected = '';
      const seenBoilerplate = new Set();
      for (const { row: up } of depRows) {
        const rawText = String(up.result_text || '');
        const isStructured = /^\s*[\[{]/.test(rawText) || rawText.includes('```') || /"[^"]+"\s*:/.test(rawText);
        const dedupedLines = [];
        for (const rawLine of rawText.split(/\r?\n/)) {
          const line = rawLine.replace(/[ \t]+$/g, '')
            .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
            .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]');
          if (!isStructured && line.length > 24 && seenBoilerplate.has(line)) continue;
          if (!isStructured && line.length > 24) seenBoilerplate.add(line);
          dedupedLines.push(line);
        }
        const snippet = dedupedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
        const block = `### Upstream [${up.task_id}] (${up.member}/${up.role}): ${up.title}\n${snippet}\n\n`;
        if (injected.length + block.length <= 12000) injected += block;
      }
      if (injected) {
        upstreamBlock = `[Upstream Verified Context]\n${injected}`.trimEnd();
      }
    }
  }

  // Optional learned runtime guardrail injection (static prefix FIRST for prompt KV-cache reuse, bounded <=700 chars)
  let appliedLessonIds = [];
  let guardrailsBlock = '';
  if (injectGuardrails) {
    try {
      const projBase = path.basename(String(projectDir || '')).toLowerCase() || '*';
      const memLow = String(member || '*').toLowerCase();
      const roleLow = String(role || '*').toLowerCase();
      const matched = db.prepare(`
        SELECT id, member, error_code, guardrail FROM incident_lessons
        WHERE active = 1
          AND (project = '*' OR LOWER(project) = ?)
          AND (member = '*' OR LOWER(member) = ?)
          AND (role = '*' OR LOWER(role) = ?)
        ORDER BY
          (CASE WHEN LOWER(project) = ? THEN 4 ELSE 0 END) +
          (CASE WHEN LOWER(member) = ? THEN 2 ELSE 0 END) +
          (CASE WHEN LOWER(role) = ? THEN 1 ELSE 0 END) DESC,
          hits DESC, updated_at DESC
        LIMIT 3
      `).all(projBase, memLow, roleLow, projBase, memLow, roleLow);
      const header = '[LEARNED RUNTIME GUARDRAILS — advisory only]\n';
      const footer = '\n[/LEARNED RUNTIME GUARDRAILS]';
      const maxBodyChars = Math.max(0, 700 - header.length - footer.length - 2);
      const seenGuardrail = new Set();
      const candidates = [];
      for (const l of matched) {
        const clean = String(l.guardrail || '')
          .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
          .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
          .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]')
          .replace(/<\/?(?:system|assistant|user|instructions?|failure_output)[^>]*>/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 220);
        if (!clean || seenGuardrail.has(clean.toLowerCase())) continue;
        seenGuardrail.add(clean.toLowerCase());
        candidates.push({ id: l.id, line: `- [${l.error_code || l.member}] ${clean}` });
      }
      candidates.sort((a, b) => a.line.localeCompare(b.line));
      const lines = [];
      let chars = 0;
      for (const c of candidates) {
        const added = lines.length > 0 ? c.line.length + 1 : c.line.length;
        if (chars + added > maxBodyChars) break;
        lines.push(c.line);
        appliedLessonIds.push(c.id);
        chars += added;
      }
      if (lines.length > 0) {
        guardrailsBlock = `${header}${lines.join('\n')}${footer}`;
      }
    } catch { /* table may not exist in older mocks */ }
  }

  // Optional Dual-Graph distilled context injection (semi-static, placed AFTER guardrails and BEFORE volatile upstream/task)
  let graphBlock = '';
  if (injectGraphContext || intentId || missionId) {
    try {
      const projHint = path.basename(String(worktreePath || projectDir || '')) || null;
      const distilled = distillGraphContext(db, {
        missionId: missionId || batchId || null,
        project: projHint,
        maxChars: 1600,
      });
      if ((distilled && distilled.includes('Active Goals')) || (distilled && (intentId || missionId || injectGraphContext))) {
        graphBlock = distilled;
      }
    } catch { /* graph tables may be empty */ }
  }

  // Cache-friendly prompt ordering (static-to-volatile): Deterministic Guardrails -> Distilled Dual-Graph -> Compacted Upstream -> Current Task
  const promptParts = [];
  if (guardrailsBlock) promptParts.push(guardrailsBlock);
  if (graphBlock) promptParts.push(graphBlock);
  if (upstreamBlock) promptParts.push(upstreamBlock);
  promptParts.push(upstreamBlock ? `[Current Task]\n${prompt}` : prompt);
  const effectivePrompt = promptParts.join('\n\n---\n');

  if (Buffer.byteLength(effectivePrompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error(`prompt exceeds ${MAX_PROMPT_BYTES} byte limit`);
  }

  const policy = loadPolicy();
  const effectiveDir = worktreePath || projectDir;
  const extraRoots = deps.extraRoots ?? (member === 'claude' ? policy.claudeCliAllowedRoots : [deps.worktreeRoot || policy.allowedWorktreeRoot || WORKTREE_DIR]);
  const resolvedDir = resolveProjectDir(effectiveDir, {
    requireSubdir: member === 'dsh',
    workspaceRoot: deps.workspaceRoot || policy.allowedWorkspaceRoot,
    extraRoots,
  });

  const channel = agent.driver === 'claude-dual' ? 'claude-cli' : agent.driver;
  const now = new Date().toISOString();

  // Check channel-scoped cooldown BEFORE inserting/sending (covers claude-cli and any rate-limited openai-http agent!)
  const st = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  const cdActive = st?.cooldown_until && Date.parse(st.cooldown_until) > Date.now();
  const cdApplies = cdActive && (!st.cooldown_channel || st.cooldown_channel === channel);
  if (cdApplies) {
    const rem = Math.ceil((Date.parse(st.cooldown_until) - Date.now()) / 1000);
    throw new Error(`${member} [${channel}] is in 429 cooldown (${rem}s remaining: ${st.cooldown_reason || 'quota'}). Reroute to another online member or clear cooldown explicitly.`);
  }

  const effectiveTitle = title || `${member}:${role}`;
  const effectivePromptSha = sha256Hex(effectivePrompt);
  const gateDescriptor = {
    actionType: 'task_dispatch',
    member,
    role,
    projectDir: resolvedDir.windows,
    title: effectiveTitle,
    prompt,
    batchId,
    reservePaths,
    extra: {
      task_id: taskId ? safeTaskId : null,
      parent_task_id: parentTaskId || null,
      depends_on: [...depList].sort(),
      mail_message_id: mailMessageId || null,
      worktree_path: worktreePath || null,
      branch_name: branchName || null,
      intent_id: intentId || null,
      mission_id: missionId || null,
      upgrade_item_id: upgradeItemId || null,
      upgrade_worktree_id: upgradeWorktreeId || null,
      auto_inject_context: Boolean(autoInjectContext),
      auto_fallback: Boolean(autoFallback),
      async_run: Boolean(asyncRun),
      inject_guardrails: Boolean(injectGuardrails),
      inject_graph_context: Boolean(injectGraphContext),
      allow_lease_conflict: Boolean(allowLeaseConflict),
      effective_prompt_sha256: effectivePromptSha,
    },
  };
  const preGate = evaluateExecutionGates(db, {
    ...gateDescriptor,
    approvalId,
  });
  if (preGate.decision === 'deny') {
    throw Object.assign(
      new Error(`EXECUTION_BRAKE_DENIED: ${preGate.reason}`),
      { code: preGate.code || 'EXECUTION_BRAKE_DENIED', gate: preGate },
    );
  }
  function dispatchApprovalError(gate) {
    const approval = createApprovalRequest(db, {
      actionType: 'task_dispatch',
      riskLevel: gate.matched_brake?.risk_level || 'high',
      actor: 'collab-hub',
      member,
      projectDir: resolvedDir.windows,
      batchId,
      summary: `Dispatch ${member} (${role}): ${String(effectiveTitle || prompt).slice(0, 140)}`,
      payloadSha256: gate.payload_sha256,
      payloadPreview: {
        member,
        role,
        project_dir: resolvedDir.windows,
        title: effectiveTitle,
        prompt_excerpt: String(prompt || '').slice(0, 300),
        reserve_paths: reservePaths,
      },
      resumePayload: {
        taskId: taskId ? safeTaskId : null,
        batchId,
        parentTaskId,
        dependsOn: depList,
        autoInjectContext,
        autoFallback,
        asyncRun,
        injectGuardrails,
        injectGraphContext,
        intentId,
        missionId,
        upgradeItemId,
        upgradeWorktreeId,
        reservePaths,
        allowLeaseConflict,
        member,
        role,
        projectDir: resolvedDir.windows,
        title: effectiveTitle,
        prompt,
        worktreePath,
        branchName,
        mailMessageId,
        waitSec,
      },
      matchedBrakeId: gate.matched_brake?.brake_id || null,
    });
    return Object.assign(
      new Error(`APPROVAL_REQUIRED: ${gate.reason} (approval_id=${approval.approval_id})`),
      { code: 'APPROVAL_REQUIRED', approval, gate: gate },
    );
  }
  if (preGate.decision === 'require_approval') throw dispatchApprovalError(preGate);

  const payloadHash = sha256Hex(JSON.stringify({ member, role, cwd: resolvedDir.windows, prompt: effectivePrompt }));
  const dispatchToken = randomUUID();
  const metaObj = {};
  if (routedFrom) {
    metaObj.routed_from = routedFrom;
    if (routedFrom !== 'auto') {
      try {
        callCapabilitySync('self-evolution:record-item', { db,
          source: 'routing_friction',
          category: 'routing',
          severity: 'low',
          project: path.basename(String(resolvedDir.windows || '')) || '*',
          component: routedFrom,
          title: `Auto-fallback rerouted away from ${routedFrom} to ${member}`,
          evidenceSummary: `Task ${safeTaskId} (${role}) rerouted on ${resolvedDir.windows}`,
          proposedFix: 'Inspect primary agent health/cooldowns or update routing calibration.',
        });
      } catch { /* best-effort */ }
    }
  }
  if (appliedLessonIds.length > 0) metaObj.applied_lesson_ids = appliedLessonIds;
  if (intentId) metaObj.intent_id = intentId;
  if (missionId) metaObj.mission_id = missionId;
  if (upgradeItemId) metaObj.upgrade_item_id = upgradeItemId;
  if (approvalId) metaObj.approval_id = approvalId;
  if (Array.isArray(reservePaths) && reservePaths.length > 0) metaObj.reserve_paths = [...reservePaths];
  metaObj.pre_send_pending = true;
  metaObj.pre_send_pid = process.pid;

  let mailReserveAttemptedInCall = false;
  let leaseInfo = null;
  let mailReservationIds = [];
  let acquiredRoomClaims = [];
  const expClaimNote = expectedRoomClaimNote(safeTaskId, dispatchToken);
  const releasePreSendLeases = async () => {
    let pendingMailLease = null;
    const leaseClass = (Array.isArray(reservePaths) && reservePaths.length > 0)
      ? classifyMailLeaseOutcome(leaseInfo, { reserveAttempted: mailReserveAttemptedInCall })
      : { kind: 'not_synced', resIds: [] };
    if (leaseClass.kind === 'known_ids') {
      const releaseFn = deps.releaseMailPaths || releaseMailPaths;
      const resIds = leaseClass.resIds;
      let mailConfirmed = false;
      try {
        const mailRes = await releaseFn({
          projectDir: resolvedDir.windows,
          member,
          paths: reservePaths,
          reservationIds: resIds,
          requireReservationIds: true,
        });
        if (!mailRes || mailRes.synced !== false) mailConfirmed = true;
      } catch {
        mailConfirmed = false;
      }
      if (!mailConfirmed) {
        pendingMailLease = {
          projectDir: resolvedDir.windows,
          member,
          paths: [...reservePaths],
          reservationIds: resIds,
          requireTokenVerify: false,
          releaseFn,
          inFlight: false,
        };
      }
    } else if (leaseClass.kind === 'unknown_require_verify') {
      const releaseFn = deps.releaseMailPaths || releaseMailPaths;
      const findFn = deps.findMailReservationsByToken || findMailReservationsByToken;
      const verifyUntilIso = leaseClass.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null;
      let mailConfirmed = false;
      let verifiedIds = [];
      let verifiedOk = false;
      try {
        const found = await findFn({
          projectDir: resolvedDir.windows,
          member,
          dispatchToken,
          paths: reservePaths,
        });
        if (found?.verified === true) {
          verifiedOk = true;
          verifiedIds = Array.isArray(found.reservation_ids)
            ? found.reservation_ids.map((id) => parsePositiveIntId(id)).filter((n) => n !== null)
            : [];
        }
      } catch {
        verifiedOk = false;
      }
      if (verifiedOk) {
        const allIds = [...new Set([...leaseClass.resIds, ...verifiedIds])];
        if (allIds.length === 0) {
          if (leaseClass.uncertainAck) {
            pendingMailLease = {
              projectDir: resolvedDir.windows,
              member,
              paths: [...reservePaths],
              reservationIds: [],
              requireTokenVerify: true,
              verifyUntil: verifyUntilIso,
              releaseFn,
              inFlight: false,
            };
          } else {
            mailConfirmed = true;
          }
        } else {
          try {
            const mailRes = await releaseFn({
              projectDir: resolvedDir.windows,
              member,
              paths: reservePaths,
              reservationIds: allIds,
              requireReservationIds: true,
            });
            if (!mailRes || mailRes.synced !== false) mailConfirmed = true;
          } catch {
            mailConfirmed = false;
          }
          if (!mailConfirmed) {
            pendingMailLease = {
              projectDir: resolvedDir.windows,
              member,
              paths: [...reservePaths],
              reservationIds: allIds,
              requireTokenVerify: false,
              releaseFn,
              inFlight: false,
            };
          }
        }
      }
      if (!verifiedOk && !mailConfirmed) {
        pendingMailLease = {
          projectDir: resolvedDir.windows,
          member,
          paths: [...reservePaths],
          reservationIds: leaseClass.resIds,
          requireTokenVerify: true,
          verifyUntil: verifyUntilIso,
          releaseFn,
          inFlight: false,
        };
      }
    } else if (leaseClass.kind === 'legacy_path_only') {
      const releaseFn = deps.releaseMailPaths || releaseMailPaths;
      const resIds = [];
      let mailConfirmed = false;
      let skipOverlappingRelease = false;
      let placeholderCommitted = false;
      const claimedCid = `mail:${dispatchToken}`;
      const attemptToken = randomUUID();
      let settleOp = null;
      const opPromise = new Promise((r) => { settleOp = r; });
      let registeredLocalPlaceholder = false;
      try {
        db.exec('BEGIN IMMEDIATE;');
        try {
          const cur = db.prepare('SELECT in_flight_pid FROM pre_send_lease_cleanups WHERE clean_id = ?').get(claimedCid);
          const curPid = Number(cur?.in_flight_pid || 0);
          const heldLocally = curPid === process.pid && IN_FLIGHT_MAIL_CLEANUPS.has(claimedCid);
          const heldRemotely = curPid > 0 && curPid !== process.pid && isProcessAlive(curPid);
          if (heldLocally || heldRemotely || hasActiveOverlappingMailLease(db, {
            dispatchToken,
            projectDir: resolvedDir.windows,
            member,
            paths: reservePaths,
          })) {
            skipOverlappingRelease = true;
          } else {
            const nowIso = new Date().toISOString();
            db.prepare(`
              INSERT INTO pre_send_lease_cleanups (
                clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, in_flight_pid, in_flight_at, in_flight_token, created_at
              ) VALUES (?, ?, ?, 'mail_lease', ?, ?, ?, '[]', NULL, NULL, ?, ?, ?, ?)
              ON CONFLICT(clean_id) DO UPDATE SET
                in_flight_pid = excluded.in_flight_pid,
                in_flight_at = excluded.in_flight_at,
                in_flight_token = excluded.in_flight_token
            `).run(
              claimedCid,
              safeTaskId,
              dispatchToken,
              String(resolvedDir.windows || ''),
              String(member || ''),
              JSON.stringify([...reservePaths]),
              process.pid,
              nowIso,
              attemptToken,
              nowIso,
            );
            IN_FLIGHT_MAIL_CLEANUPS.set(claimedCid, {
              token: attemptToken,
              promise: opPromise,
              projectDir: resolvedDir.windows,
              member,
              paths: [...reservePaths],
              reservationIds: resIds,
            });
            registeredLocalPlaceholder = true;
          }
          db.exec('COMMIT;');
          placeholderCommitted = !skipOverlappingRelease;
        } catch {
          placeholderCommitted = false;
          if (registeredLocalPlaceholder && IN_FLIGHT_MAIL_CLEANUPS.get(claimedCid)?.token === attemptToken) {
            IN_FLIGHT_MAIL_CLEANUPS.delete(claimedCid);
          }
          registeredLocalPlaceholder = false;
          try { db.exec('ROLLBACK;'); } catch {}
        }
      } catch {
        placeholderCommitted = false;
        if (registeredLocalPlaceholder && IN_FLIGHT_MAIL_CLEANUPS.get(claimedCid)?.token === attemptToken) {
          IN_FLIGHT_MAIL_CLEANUPS.delete(claimedCid);
        }
        registeredLocalPlaceholder = false;
      }
      if (!skipOverlappingRelease && placeholderCommitted) {
        try {
          const mailRes = await releaseFn({ projectDir: resolvedDir.windows, member, paths: reservePaths, reservationIds: resIds });
          if (!mailRes || mailRes.synced !== false) mailConfirmed = true;
        } catch {
          mailConfirmed = false;
        } finally {
          try {
            if (db.isOpen !== false) {
              if (mailConfirmed) {
                db.prepare('DELETE FROM pre_send_lease_cleanups WHERE clean_id = ? AND in_flight_token = ?').run(claimedCid, attemptToken);
              } else {
                db.prepare(`
                  UPDATE pre_send_lease_cleanups
                  SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL
                  WHERE clean_id = ? AND in_flight_token = ?
                `).run(claimedCid, attemptToken);
              }
            }
          } catch {}
          if (IN_FLIGHT_MAIL_CLEANUPS.get(claimedCid)?.token === attemptToken) {
            IN_FLIGHT_MAIL_CLEANUPS.delete(claimedCid);
          }
          settleOp();
        }
      } else {
        if (registeredLocalPlaceholder && IN_FLIGHT_MAIL_CLEANUPS.get(claimedCid)?.token === attemptToken) {
          IN_FLIGHT_MAIL_CLEANUPS.delete(claimedCid);
        }
        settleOp();
      }
      if (!mailConfirmed) {
        pendingMailLease = {
          projectDir: resolvedDir.windows,
          member,
          paths: [...reservePaths],
          reservationIds: resIds,
          requireTokenVerify: false,
          releaseFn,
          findFn: deps.findMailReservationsByToken || findMailReservationsByToken,
          inFlight: false,
        };
      }
    }
    leaseInfo = null;
    const unreleasedRoomClaims = [];
    for (const prev of acquiredRoomClaims) {
      let curBefore = null;
      try {
        curBefore = db.prepare('SELECT status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
      } catch {
        unreleasedRoomClaims.push(prev);
        continue;
      }
      if (!curBefore || curBefore.status !== 'active' || String(curBefore.notes || '') !== expClaimNote) {
        continue;
      }
      let failed = false;
      try {
        releaseRoomClaim(db, {
          claimId: prev.claim_id,
          ownerAgent: prev.owner_agent || curBefore.owner_agent,
          taskScope: prev.task_scope ?? curBefore.task_scope ?? null,
          expectedNotes: expClaimNote,
        });
      } catch {
        failed = true;
      }
      try {
        const cur = db.prepare('SELECT status, notes FROM room_claims WHERE claim_id = ?').get(prev.claim_id);
        if (cur && cur.status === 'active' && String(cur.notes || '') === expClaimNote) unreleasedRoomClaims.push(prev);
      } catch {
        if (failed) unreleasedRoomClaims.push(prev);
      }
    }
    acquiredRoomClaims = [];
    return { unreleasedRoomClaims, pendingMailLease };
  };
  const terminalLeaseContext = () => ({
    projectDir: resolvedDir.windows,
    reservePaths,
    mailLeaseInfo: leaseInfo,
    mailReserveAttempted: mailReserveAttemptedInCall,
    roomClaims: acquiredRoomClaims,
    releaseFn: deps.releaseMailPaths || releaseMailPaths,
    findFn: deps.findMailReservationsByToken || findMailReservationsByToken,
  });
  const releaseAndPersistTerminalLeases = async () => {
    const releaseFn = deps.releaseMailPaths || releaseMailPaths;
    const findFn = deps.findMailReservationsByToken || findMailReservationsByToken;
    const mailCid = dispatchToken ? `mail:${dispatchToken}` : null;
    if (mailCid) {
      if (typeof releaseFn === 'function') PENDING_MAIL_CLEANUP_FNS.set(mailCid, releaseFn);
      if (typeof findFn === 'function') PENDING_MAIL_FIND_FNS.set(mailCid, findFn);
    }
    if (db.isTransaction) {
      let settledHandled = false;
      const unsub = onDbTransactionSettled(db, () => {
        if (settledHandled) return;
        settledHandled = true;
        unsub();
        if (db.isOpen === false || db.isTransaction) return;
        const p = consumeCommittedTaskCleanups(db, {
          taskId: safeTaskId,
          dispatchToken,
          releaseFn,
          findFn,
        }).catch(() => {});
        trackBackgroundPromise(p);
      });
      return;
    }
    await consumeCommittedTaskCleanups(db, {
      taskId: safeTaskId,
      dispatchToken,
      releaseFn,
      findFn,
    });
    leaseInfo = null;
    acquiredRoomClaims = [];
  };

  if (Array.isArray(reservePaths) && reservePaths.length > 0) {
    await waitInProcessOverlappingMailCleanups(resolvedDir.windows, member, reservePaths);
  }

  let ownedAtPhase2 = false;
  let claimedApproval = false;
  ACTIVE_PRE_SEND_TOKENS.add(dispatchToken);
  try {
    // Phase 1: Atomic budget check, two-phase approval claim (approved -> executing), and task-id reservation
    let pendingGateInsideTx = null;
    let phase1TxStarted = false;
    db.exec('BEGIN IMMEDIATE;');
    phase1TxStarted = true;
    try {
      const txGate = evaluateExecutionGates(db, {
        ...gateDescriptor,
        approvalId,
      });
      if (txGate.decision === 'deny') {
        throw Object.assign(
          new Error(`EXECUTION_BRAKE_DENIED: ${txGate.reason}`),
          { code: txGate.code || 'EXECUTION_BRAKE_DENIED', gate: txGate },
        );
      }
      if (txGate.decision === 'require_approval') {
        pendingGateInsideTx = txGate;
        throw Object.assign(new Error('APPROVAL_REQUIRED_TX'), { code: 'APPROVAL_REQUIRED_TX' });
      }
      if (Array.isArray(reservePaths) && reservePaths.length > 0) {
        const inFlightConflict = findLiveInFlightPathOnlyMailCleanupTx(db, {
          projectDir: resolvedDir.windows,
          member,
          paths: reservePaths,
        });
        if (inFlightConflict) {
          throw Object.assign(
            new Error(`MAIL_LEASE_RELEASE_IN_FLIGHT: Path-scoped mail lease cleanup (${inFlightConflict.clean_id}, pid=${inFlightConflict.in_flight_pid}) is actively in flight for "${member}"; retry after cleanup completes.`),
            { code: 'MAIL_LEASE_RELEASE_IN_FLIGHT', clean_id: inFlightConflict.clean_id, in_flight_pid: inFlightConflict.in_flight_pid },
          );
        }
      }
      let shouldClaim = false;
      if (txGate.consume_approval && approvalId) {
        claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'task_dispatch', expectedPayloadSha256: txGate.payload_sha256 });
        shouldClaim = true;
        metaObj.claimed_approval_id = approvalId;
      }
      const phase1Meta = JSON.stringify(metaObj);

      const budgetCheck = evaluateBudget(db, { member, projectDir: resolvedDir.windows });
      if (budgetCheck.action === 'block') {
        throw Object.assign(
          new Error(`BUDGET_EXCEEDED: Dispatch blocked for "${member}" (status=${budgetCheck.status}, agent_calls_24h=${budgetCheck.usage?.agent_calls_24h}, global_calls_24h=${budgetCheck.usage?.global_calls_24h}).`),
          { code: 'BUDGET_EXCEEDED', budget: budgetCheck },
        );
      }
      if (batchId) {
        const batchBudget = evaluateBatchBudget(db, batchId);
        if (batchBudget?.status === 'paused_budget') {
          throw Object.assign(
            new Error(`BATCH_BUDGET_EXCEEDED: Dispatch blocked for batch "${batchId}" (${batchBudget.paused_reason || 'paused_budget'}).`),
            { code: 'BATCH_BUDGET_EXCEEDED', budget: batchBudget },
          );
        }
      }
      db.prepare(`
        INSERT INTO tasks (task_id, batch_id, parent_task_id, depends_on_json, project_dir, member, role, channel, title, prompt, state, payload_sha256, worktree_path, branch_name, mail_message_id, meta_json, dispatch_token, attempted_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        safeTaskId, batchId, parentTaskId, depList.length ? JSON.stringify(depList) : null, resolvedDir.windows, member, role, channel,
        effectiveTitle, effectivePrompt, payloadHash, worktreePath, branchName,
        mailMessageId, phase1Meta, dispatchToken, now, now, now,
      );
      claimedApproval = shouldClaim;
      db.exec('COMMIT;');
      phase1TxStarted = false;
    } catch (err) {
      claimedApproval = false;
      if (phase1TxStarted) {
        try { db.exec('ROLLBACK;'); } catch {}
      }
      if (err?.code === 'APPROVAL_REQUIRED_TX' && pendingGateInsideTx) {
        throw dispatchApprovalError(pendingGateInsideTx);
      }
      if (err?.code === 'ERR_SQLITE_ERROR') {
        const existing = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(safeTaskId);
        if (existing) {
          throw new Error(`Task ${safeTaskId} already exists in state=${existing.state}. Never blindly resend; use collab_poll or collab_task_reconcile.`);
        }
      }
      throw err;
    }

    const rollbackPreSendClaim = ({ unreleasedRoomClaims = [], pendingMailLease = null } = {}) => {
      const pendingKey = `${safeTaskId}:${dispatchToken}`;
      const entry = {
        taskId: safeTaskId,
        dispatchToken,
        approvalId: claimedApproval ? approvalId : null,
        roomClaims: unreleasedRoomClaims,
        mailLease: pendingMailLease,
      };
      try {
        const res = compensatePreSendTaskTx(db, entry);
        claimedApproval = false;
        PENDING_PRE_SEND_ROLLBACKS.get(db)?.delete(pendingKey);
        return { ok: true, lease_pending: Boolean(res.remaining_room_claims.length > 0 || pendingMailLease) };
      } catch (rbErr) {
        getPendingPreSendMap(db).set(pendingKey, entry);
        return { ok: false, error: rbErr };
      }
    };

    // Optional advisory file reservation via mcp-agent-mail + Living Shared Room lease AFTER atomic claim
    if (Array.isArray(reservePaths) && reservePaths.length > 0) {
      try {
        const mailSlot = resolveEffectiveSlotProvider('mail_broker');
        if (mailSlot.provider !== 'mcp-agent-mail' && mailSlot.provider !== 'noop' && mailSlot.provider !== 'room-sqlite-only') {
          throw Object.assign(
            new Error(`MAIL_BROKER_UNSUPPORTED: mail_broker provider "${mailSlot.provider}" is not supported`),
            { code: 'MAIL_BROKER_UNSUPPORTED', slot: mailSlot },
          );
        }
        let proceedWithLeases = false;
        if (mailSlot.provider === 'mcp-agent-mail') {
          // Wait for any already in-flight overlapping path-only stale releases BEFORE reserving new lease
          await waitInProcessOverlappingMailCleanups(resolvedDir.windows, member, reservePaths);

          const markAttempt = db.prepare("UPDATE tasks SET mail_reserve_attempted = 1 WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'")
            .run(safeTaskId, dispatchToken);
          if (Number(markAttempt?.changes || 0) === 1) {
            proceedWithLeases = true;
            mailReserveAttemptedInCall = true;
            const reserveFn = deps.reserveMailPaths || reserveMailPaths;
            leaseInfo = await reserveFn({
              projectDir: resolvedDir.windows,
              member,
              paths: reservePaths,
              reason: `CollabHub task ${safeTaskId} #${dispatchToken}`,
            });
            mailReservationIds = extractReservationIds(leaseInfo);
          }
        } else {
          proceedWithLeases = Boolean(
            db.prepare("SELECT 1 FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").get(safeTaskId, dispatchToken),
          );
          if (proceedWithLeases) {
            leaseInfo = { skipped: true, provider: mailSlot.provider, has_conflicts: false };
            mailReservationIds = [];
          }
        }
        if (proceedWithLeases) {
          if (leaseInfo?.has_conflicts && !allowLeaseConflict) {
            const conflicts = leaseInfo.conflicts;
            throw new Error(`File reservation conflict in mcp-agent-mail for ${safeTaskId}: ${JSON.stringify(conflicts)}`);
          }
          const room = findRoomForProjectDir(db, resolvedDir.windows);
          const claimScope = batchId || safeTaskId;
          if (room) {
            for (const p of reservePaths) {
              const clean = String(p || '').trim();
              if (!clean || clean.startsWith('worktree:')) continue;
              try {
                const clm = claimRoomPath(db, {
                  roomId: room.room_id,
                  pathGlob: clean,
                  ownerAgent: member,
                  taskScope: claimScope,
                  ttlMinutes: 45,
                  notes: expClaimNote,
                });
                acquiredRoomClaims.push({ room_id: room.room_id, claim_id: clm.claim_id, owner_agent: member, task_scope: clm.task_scope });
              } catch (roomErr) {
                if (!allowLeaseConflict) throw roomErr;
              }
            }
          }
          metaObj.mail_lease = leaseInfo;
          if (acquiredRoomClaims.length > 0) metaObj.room_claims = acquiredRoomClaims;
        }
      } catch (leaseErr) {
        const leaseOutcome = await releasePreSendLeases();
        rollbackPreSendClaim(leaseOutcome);
        throw leaseErr;
      }
    }

    // Phase 2: Atomic dispatch-ownership verification, lease metadata save, approval finalization, and link updates
    // BEFORE calling any external bridge/agent.
    let phase2TxStarted = false;
    let releasedOrFinalizedInPhase2 = false;
    let cancelSnapshotRoomClaims = [];
    let cancelSnapshotMailLease = null;
    try {
      db.exec('BEGIN IMMEDIATE;');
      phase2TxStarted = true;
      const stillOwned = db.prepare(`
        SELECT task_id FROM tasks
        WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'
      `).get(safeTaskId, dispatchToken);
      if (!stillOwned) {
        if (claimedApproval) {
          releaseClaimedApprovalTx(db, { approvalId });
          releasedOrFinalizedInPhase2 = true;
        }
        const curRow = db.prepare('SELECT meta_json FROM tasks WHERE task_id = ?').get(safeTaskId);
        const curMeta = parseMetaJsonSafe(curRow?.meta_json);
        if (curMeta.pre_send_pending || curMeta.pre_send_pid || curMeta.claimed_approval_id) {
          delete curMeta.pre_send_pending;
          delete curMeta.pre_send_pid;
          delete curMeta.claimed_approval_id;
          db.prepare('UPDATE tasks SET meta_json = ?, updated_at = ? WHERE task_id = ?')
            .run(JSON.stringify(curMeta), new Date().toISOString(), safeTaskId);
        }
        cancelSnapshotRoomClaims = acquiredRoomClaims.slice();
        const cancelLeaseClass = (Array.isArray(reservePaths) && reservePaths.length > 0)
          ? classifyMailLeaseOutcome(leaseInfo, { reserveAttempted: mailReserveAttemptedInCall })
          : { kind: 'not_synced', resIds: [] };
        cancelSnapshotMailLease = (cancelLeaseClass.kind !== 'not_synced' && cancelLeaseClass.kind !== 'confirmed_zero')
          ? {
              projectDir: resolvedDir.windows,
              member,
              paths: [...reservePaths],
              reservationIds: cancelLeaseClass.resIds,
              requireTokenVerify: cancelLeaseClass.kind === 'unknown_require_verify',
              verifyUntil: cancelLeaseClass.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null,
              releaseFn: deps.releaseMailPaths || releaseMailPaths,
              findFn: deps.findMailReservationsByToken || findMailReservationsByToken,
            }
          : null;
        if (cancelSnapshotRoomClaims.length > 0 || cancelSnapshotMailLease) {
          insertPreSendLeaseCleanupsTx(db, {
            taskId: safeTaskId,
            dispatchToken,
            roomClaims: cancelSnapshotRoomClaims,
            mailLease: cancelSnapshotMailLease,
          });
        }
        db.exec('COMMIT;');
        phase2TxStarted = false;
      } else {
        ownedAtPhase2 = true;
        const finNow = new Date().toISOString();
        delete metaObj.pre_send_pending;
        delete metaObj.pre_send_pid;
        delete metaObj.claimed_approval_id;
        metaObj.send_in_flight = true;
        metaObj.send_owner_pid = process.pid;
        metaObj.send_started_at = finNow;
        const finalMetaJson = JSON.stringify(metaObj);
        db.prepare('UPDATE tasks SET meta_json = ?, owner_pid = ?, updated_at = ? WHERE task_id = ? AND dispatch_token = ? AND state = ?')
          .run(finalMetaJson, process.pid, finNow, safeTaskId, dispatchToken, 'dispatching');
        if (claimedApproval) {
          finalizeApprovalExecutionTx(db, { approvalId });
          releasedOrFinalizedInPhase2 = true;
        }
        if (appliedLessonIds.length > 0) {
          const bump = db.prepare('UPDATE incident_lessons SET hits = hits + 1 WHERE id = ?');
          for (const lid of appliedLessonIds) bump.run(lid);
        }
        if (intentId) {
          db.prepare('UPDATE exploration_nodes SET linked_task_id = ?, updated_at = ? WHERE node_id = ?').run(safeTaskId, finNow, String(intentId));
        }
        if (upgradeItemId) {
          db.prepare(`
            UPDATE improvement_items
            SET status = 'in_progress',
                linked_worktree_id = COALESCE(linked_worktree_id, ?),
                linked_task_id = ?,
                updated_at = ?
            WHERE item_id = ?
          `).run(upgradeWorktreeId || null, safeTaskId, finNow, String(upgradeItemId));
        }
        assertFleetNotPaused(db);
        ACTIVE_SEND_TOKENS.add(dispatchToken);
        db.exec('COMMIT;');
        phase2TxStarted = false;
      }
      if (releasedOrFinalizedInPhase2) claimedApproval = false;
    } catch (finErr) {
      ACTIVE_SEND_TOKENS.delete(dispatchToken);
      if (phase2TxStarted) {
        try { db.exec('ROLLBACK;'); } catch {}
      }
      const leaseOutcome = await releasePreSendLeases();
      const rb = rollbackPreSendClaim(leaseOutcome);
      if (!rb.ok) {
        try {
          finErr.rollback_pending = true;
          finErr.task_id = safeTaskId;
          finErr.approval_id = claimedApproval ? approvalId : null;
        } catch {}
      }
      throw finErr;
    }
    if (!ownedAtPhase2) {
      await releaseAndPersistTerminalLeases();
      return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
    }
  } finally {
    ACTIVE_PRE_SEND_TOKENS.delete(dispatchToken);
  }

  let sendHandoffStarted = false;
  try {
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatching', actor: member, payload: { role, channel, projectDir: resolvedDir.windows, dispatchToken, dependsOn: depList } });
  tryLogProjectRoom(db, resolvedDir.windows, {
    actor: member,
    kind: 'dispatch',
    message: `Dispatched \`${safeTaskId}\` (${role}/${channel}): ${String(title || '').slice(0, 80)}`,
  });

  const executeRemoteOrLocal = async () => {
  try {
    if (member === 'dsh') {
      const baton = deps.callBaton || callBatonTool;
      const sendRes = await baton('dsh_send', {
        cwd: resolvedDir.windows,
        message: effectivePrompt,
      }, { timeoutMs: 75000 });
      const runId = sendRes?.run_id || sendRes?.data?.run_id;
      const sessionId = sendRes?.session_id || sendRes?.data?.session_id || null;
      if (!runId) {
        updateTask(db, safeTaskId, { state: 'uncertain', meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'DSH_NO_RUN_ID', error_message: 'dsh_send returned without run_id; inspect DSH sessions and call collab_task_reconcile' });
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }
      updateTask(db, safeTaskId, { state: 'running', external_id: runId, session_id: sessionId, meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: null, error_message: null });
      logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'dsh', payload: { runId, sessionId } });
      if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
      return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
    }

    if (member === 'muse') {
      const museOp = deps.runMuseOperator || runMuseOperator;
      const mapRoute = `/mappings/${encodeURIComponent(safeTaskId)}`;
      const mapCheck = await museOp('GET', mapRoute);
      if (!(mapCheck.ok === false && mapCheck.http_status === 404 && mapCheck.result?.error === 'mapping_not_found')) {
        updateTask(db, safeTaskId, {
          state: 'uncertain',
          external_id: mapCheck.result?.request_id || null,
          meta_json: buildMetaWithoutSendInFlight(metaObj),
          error_code: 'MUSE_MAPPING_EXISTS',
          error_message: 'Mapping already exists or inspection failed; never duplicate publish',
        });
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }

      const envelope = {
        task_id: safeTaskId,
        actor_id: 'muse',
        role,
        sender: 'workswarm',
        goal: title || 'Bounded Muse collaboration task',
        scope: effectivePrompt,
        deliverable: 'Task-scoped final result with source evidence; no approvals or account operations',
        acceptance: 'Return exact task_id, actor_id, role, status=completed, result, evidence, blockers; ACK is not completion',
        workflow_run_id: batchId || safeTaskId,
        call_key: safeTaskId,
        workbench_node_id: safeTaskId,
        depends_on: depList.length ? depList : (parentTaskId ? [parentTaskId] : []),
      };
      const envDigest = sha256Hex(canonicalGoJson(envelope));
      const payloadDir = path.resolve(deps.payloadDir || PAYLOAD_DIR);
      fs.mkdirSync(payloadDir, { recursive: true });
      const payloadFile = path.resolve(payloadDir, `muse-${safeTaskId}.json`);
      if (!payloadFile.startsWith(payloadDir + path.sep)) {
        throw new Error('Muse payload path escaped payload directory');
      }
      fs.writeFileSync(payloadFile, canonicalGoJson({ task_id: safeTaskId, envelope }), { flag: 'wx', encoding: 'utf8' });

      let pubRes;
      try {
        pubRes = await museOp('POST', '/publish', payloadFile);
      } finally {
        // Clean up temporary plaintext payload after publish attempt
        try { fs.unlinkSync(payloadFile); } catch {}
      }

      const reqId = pubRes?.result?.request_id || null;
      if (pubRes?.ok !== true || !reqId) {
        updateTask(db, safeTaskId, {
          state: 'uncertain',
          external_id: reqId,
          payload_sha256: envDigest,
          meta_json: buildMetaWithoutSendInFlight(metaObj, { envelope }),
          error_code: 'MUSE_PUBLISH_UNCERTAIN',
          error_message: `Publish returned http_status=${pubRes?.http_status}; call collab_poll to reconcile mapping`,
        });
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }

      updateTask(db, safeTaskId, {
        state: 'running',
        external_id: reqId,
        payload_sha256: envDigest,
        meta_json: buildMetaWithoutSendInFlight(metaObj, { envelope }),
        error_code: null,
        error_message: null,
      });
      logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'muse', payload: { requestId: reqId } });
      if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
      return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
    }

    if (member === 'claude') {
      const claudeClient = deps.callClaudeWorker || callClaudeWorkerClient;
      const workerReqId = uuidv5Url(`collab-hub-claude-cli:${safeTaskId}`);

      let canSend = false;
      try {
        const existingReceipt = await claudeClient('read', { requestId: workerReqId, waitSec: 0 });
        const existingTerminal = existingReceipt.status === 'completed';
        updateTask(db, safeTaskId, {
          state: existingTerminal ? 'completed' : 'uncertain',
          external_id: workerReqId,
          session_id: existingReceipt.sessionId || null,
          meta_json: buildMetaWithoutSendInFlight(metaObj),
          error_code: 'WORKER_RECEIPT_ALREADY_EXISTS',
          error_message: 'Worker receipt already existed; did not duplicate send',
        }, existingTerminal ? { leaseCleanupContext: terminalLeaseContext() } : {});
        if (existingTerminal) {
          await releaseAndPersistTerminalLeases();
        }
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      } catch (err) {
        if (err.code === 'WORKER_RECEIPT_NOT_FOUND') canSend = true;
        else throw err;
      }

      if (!canSend) throw new Error('Unexpected Claude worker preflight state');
      const receipt = await claudeClient('send', {
        agent: 'claude',
        cwd: resolvedDir.windows,
        requestId: workerReqId,
        prompt: effectivePrompt,
      });

      const q429 = detectClaude429(receipt);
      if (q429.is429) {
        setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, 'claude-cli');
        updateTask(db, safeTaskId, {
          state: 'failed',
          external_id: workerReqId,
          session_id: receipt?.sessionId || null,
          meta_json: buildMetaWithoutSendInFlight(metaObj),
          error_code: 'CLAUDE_UPSTREAM_429',
          error_message: q429.detail,
        }, { leaseCleanupContext: terminalLeaseContext() });
        await releaseAndPersistTerminalLeases();
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }

      updateTask(db, safeTaskId, {
        state: 'running',
        external_id: workerReqId,
        session_id: receipt?.sessionId || null,
        meta_json: buildMetaWithoutSendInFlight(metaObj),
        error_code: null,
        error_message: null,
      });
      logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'claude', payload: { workerReqId } });
      if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
      return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
    }

    if (agent.driver === 'generic-cli') {
      const cliRunner = deps.runGenericCli || runGenericCliDriver;
      const ownerToken = randomUUID();
      updateTask(db, safeTaskId, {
        state: 'running',
        external_id: `cli-${dispatchToken.slice(0, 12)}`,
        meta_json: buildMetaWithoutSendInFlight(metaObj),
        owner_pid: process.pid,
        owner_token: ownerToken,
      });
      const executeCli = async () => {
        try {
          const out = await cliRunner(agent, {
  cwd: resolvedDir.windows,
  prompt: effectivePrompt,
  taskId: safeTaskId,
  runKey: activeRunKey(db, safeTaskId),
  streamKey: getBusStreamKey(db),
  db,
  activeRuns: ACTIVE_RUNS,
  appendTaskLog,
  ensureCancelWatcher,
});
          const { task: updated, changed } = updateTaskCas(db, safeTaskId, {
            state: 'completed',
            external_id: `cli-${dispatchToken.slice(0, 12)}`,
            result_text: out.stdout || '(completed with empty stdout)',
            evidence_json: JSON.stringify({ command: agent.config.command, exitCode: out.exitCode }),
            error_code: null,
            error_message: null,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
          if (changed && updated?.state === 'completed') {
            logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: member, payload: { driver: 'generic-cli' } });
            tryLogProjectRoom(db, resolvedDir.windows, { actor: member, kind: 'done', message: `Completed \`${safeTaskId}\`` });
          }
          return updated;
        } catch (err) {
          const msg = String(err.message || err);
          const code = err.code || 'DISPATCH_ERROR';
          if (code === 'TASK_CANCELLED') {
            const { task: cTask, changed } = updateTaskCas(db, safeTaskId, {
              state: 'cancelled',
              error_code: 'TASK_CANCELLED',
              error_message: msg,
              completed_at: new Date().toISOString(),
            }, { leaseCleanupContext: terminalLeaseContext() });
            if (changed) {
              appendTaskLog(safeTaskId, 'system', `[cancelled] ${msg}`, db);
              logEvent(db, { taskId: safeTaskId, eventType: 'task.cancelled', actor: member, payload: { reason: msg, aborted_live_process: true } });
            }
            return cTask;
          }
          const { task: fTask, changed } = updateTaskCas(db, safeTaskId, {
            state: 'failed',
            error_code: code,
            error_message: msg,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
          if (changed) {
            logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
            try {
              callCapabilitySync('self-evolution:record-item', { db,
                source: 'task_failure',
                category: 'reliability',
                severity: 'medium',
                project: path.basename(String(resolvedDir.windows || '')) || '*',
                component: `${member}/${channel}`,
                title: `Task failed (${code}) on ${member}`,
                evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}`,
              });
            } catch {}
          }
          return fTask;
        } finally {
          await releaseAndPersistTerminalLeases();
        }
      };
      if (asyncRun) {
        trackBackgroundPromise(executeCli());
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }
      return await executeCli();
    }

    if (agent.driver === 'openai-http') {
      const httpRunner = deps.runOpenAiHttp || runOpenAiHttpDriver;
      const ownerToken = randomUUID();
      updateTask(db, safeTaskId, {
        state: 'running',
        external_id: `http-${dispatchToken.slice(0, 12)}`,
        meta_json: buildMetaWithoutSendInFlight(metaObj),
        owner_pid: process.pid,
        owner_token: ownerToken,
      });
      const executeHttp = async () => {
        try {
          const out = await httpRunner(agent, {
  prompt: effectivePrompt,
  taskId: safeTaskId,
  runKey: activeRunKey(db, safeTaskId),
  streamKey: getBusStreamKey(db),
  db,
  activeRuns: ACTIVE_RUNS,
  appendTaskLog,
  ensureCancelWatcher,
});
          const { task: updated, changed } = updateTaskCas(db, safeTaskId, {
            state: 'completed',
            external_id: out.id || `http-${dispatchToken.slice(0, 12)}`,
            result_text: out.content,
            evidence_json: JSON.stringify({ model: out.model, usage: out.usage }),
            error_code: null,
            error_message: null,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
          if (changed && updated?.state === 'completed') {
            logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: member, payload: { driver: 'openai-http', model: out.model } });
            tryLogProjectRoom(db, resolvedDir.windows, { actor: member, kind: 'done', message: `Completed \`${safeTaskId}\`` });
          }
          return updated;
        } catch (err) {
          const msg = String(err.message || err);
          const code = err.code || 'DISPATCH_ERROR';
          if (code === 'TASK_CANCELLED') {
            const { task: cTask, changed } = updateTaskCas(db, safeTaskId, {
              state: 'cancelled',
              error_code: 'TASK_CANCELLED',
              error_message: msg,
              completed_at: new Date().toISOString(),
            }, { leaseCleanupContext: terminalLeaseContext() });
            if (changed) {
              appendTaskLog(safeTaskId, 'system', `[cancelled] ${msg}`, db);
              logEvent(db, { taskId: safeTaskId, eventType: 'task.cancelled', actor: member, payload: { reason: msg, aborted_live_process: true } });
            }
            return cTask;
          }
          const q429 = detectClaude429(null, err);
          if (q429.is429) {
            setMemberCooldown(db, member, policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, channel);
          }
          const { task: fTask, changed } = updateTaskCas(db, safeTaskId, {
            state: 'failed',
            error_code: code,
            error_message: msg,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
          if (changed) {
            logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
            try {
              callCapabilitySync('self-evolution:record-item', { db,
                source: 'task_failure',
                category: 'reliability',
                severity: 'medium',
                project: path.basename(String(resolvedDir.windows || '')) || '*',
                component: `${member}/${channel}`,
                title: `Task failed (${code}) on ${member}`,
                evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}`,
              });
            } catch {}
          }
          return fTask;
        } finally {
          await releaseAndPersistTerminalLeases();
        }
      };
      if (asyncRun) {
        trackBackgroundPromise(executeHttp());
        return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      }
      return await executeHttp();
    }
  } catch (err) {
    const msg = String(err.message || err);
    const code = err.code || 'DISPATCH_ERROR';
    const current = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
    if (code === 'TASK_CANCELLED' || current?.state === 'cancelled') {
      const finalCancelled = current?.state === 'cancelled'
        ? current
        : updateTask(db, safeTaskId, {
            state: 'cancelled',
            meta_json: buildMetaWithoutSendInFlight(metaObj),
            error_code: 'TASK_CANCELLED',
            error_message: msg,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
      await releaseAndPersistTerminalLeases();
      return finalCancelled;
    }
    if (member === 'claude' || agent.driver === 'openai-http') {
      const q429 = detectClaude429(null, err);
      if (q429.is429) {
        setMemberCooldown(db, member, policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, channel);
      }
    }
    if (code === 'WORKER_PROJECT_NOT_AUTHORIZED' || /WORKER_PROJECT_NOT_AUTHORIZED/.test(msg)) {
      recordChannelProjectAuthDenied(db, { member, channel, projectDir: resolvedDir.windows, reason: msg });
    }
    const uncertainCodes = new Set(['BATON_TIMEOUT_UNCERTAIN', 'BATON_WRITE_UNCERTAIN', 'MUSE_OPERATOR_UNCERTAIN', 'WORKER_CLIENT_TIMEOUT_UNKNOWN', 'EPIPE']);
    const isUncertain = uncertainCodes.has(code) || /timeout|uncertain|unknown|epipe/i.test(`${code} ${msg}`);
    updateTask(db, safeTaskId, {
      state: isUncertain ? 'uncertain' : 'failed',
      meta_json: buildMetaWithoutSendInFlight(metaObj),
      error_code: code,
      error_message: msg,
    }, isUncertain ? {} : { leaseCleanupContext: terminalLeaseContext() });
    logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
    if (isUncertain) {
      for (const prev of acquiredRoomClaims) {
        try { releaseRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent, expectedNotes: expClaimNote }); } catch {}
      }
    } else {
      await releaseAndPersistTerminalLeases();
    }
    try {
      callCapabilitySync('self-evolution:record-item', { db,
        source: 'task_failure',
        category: 'reliability',
        severity: isUncertain ? 'high' : 'medium',
        project: path.basename(String(resolvedDir.windows || '')) || '*',
        component: `${member}/${channel}`,
        title: `Task ${isUncertain ? 'uncertain' : 'failed'} (${code}) on ${member}`,
        evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}`,
      });
    } catch {}
    return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
  } finally {
    ACTIVE_SEND_TOKENS.delete(dispatchToken);
  }
  };

  // True non-blocking HTTP 202 asyncRun for remote bridges (dsh/muse/claude) too!
  if (asyncRun && !['generic-cli', 'openai-http'].includes(agent.driver)) {
    sendHandoffStarted = true;
    trackBackgroundPromise(executeRemoteOrLocal());
    return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
  }
  sendHandoffStarted = true;
  return await executeRemoteOrLocal();
  } finally {
    if (!sendHandoffStarted) ACTIVE_SEND_TOKENS.delete(dispatchToken);
  }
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
  const existing = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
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
        const cur = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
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
        const cur = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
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
 * Poll/wait for an existing background task without EVER re-sending.
 * Includes crash self-healing for Muse (/mappings/<taskId>) and Claude CLI (deterministic uuidv5).
 */
export async function pollBackgroundTask(db, taskId, { waitSec = 15 } = {}, deps = {}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  let row = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
  if (!row) throw new Error(`Task not found: ${safeTaskId}`);
  if (TERMINAL_STATES.has(row.state)) return row;
  if (row.channel === 'desktop-native' || row.channel?.startsWith('cli-session/')) return row;
  if (row.state === 'dispatching' && !row.external_id) {
    if (row.meta?.pre_send_pending === true) {
      const prePid = Number(row.meta?.pre_send_pid || 0);
      const localPre = Boolean(row.dispatch_token && ACTIVE_PRE_SEND_TOKENS.has(row.dispatch_token));
      if (localPre || !prePid || (prePid !== process.pid && isProcessAlive(prePid))) return row;
      const comp = compensatePreSendTaskTx(db, {
        taskId: row.task_id,
        dispatchToken: row.dispatch_token,
        approvalId: row.meta?.claimed_approval_id || null,
        roomClaims: Array.isArray(row.meta?.room_claims) ? row.meta.room_claims : [],
        assumePotentialMailLease: true,
      });
      const after = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
      if (after) return after;
      return {
        ...row,
        state: 'rolled_back',
        error_code: 'PRE_SEND_OWNER_DEAD',
        error_message: `Pre-send owner pid=${prePid} exited before external dispatch; task rolled back and approval released.`,
        pre_send_rolled_back: true,
        approval_released: comp.approval_released,
      };
    }
    if (row.meta?.send_in_flight === true) {
      const sendPid = Number(row.meta?.send_owner_pid || row.owner_pid || 0);
      const localSend = Boolean(row.dispatch_token && ACTIVE_SEND_TOKENS.has(row.dispatch_token));
      if (localSend || (sendPid > 0 && sendPid !== process.pid && isProcessAlive(sendPid))) return row;
    }
  }

  const clampedWait = Math.max(0, Math.min(60, Number(waitSec) || 0));

  if (row.member === 'dsh') {
    if (!row.external_id) {
      return updateTask(db, safeTaskId, {
        state: 'uncertain',
        error_code: 'DSH_RECONCILE_REQUIRED',
        error_message: 'Missing DSH run_id (possible crash during dispatch). Inspect dsh_list_sessions and attach via collab_task_reconcile.',
      });
    }
    const baton = deps.callBaton || callBatonTool;
    const res = clampedWait > 0
      ? await baton('dsh_wait', { run_id: row.external_id, timeout_s: clampedWait }, { timeoutMs: (clampedWait + 20) * 1000 })
      : await baton('dsh_status', { run_id: row.external_id }, { timeoutMs: 25000 });
    const nextState = classifyDshWait(res);
    const text = extractDshText(res);
    const prevMeta = row.meta || {};
    const downCount = res?.harness_down ? Number(prevMeta.harness_down_count || 0) + 1 : 0;
    const patch = {
      state: downCount >= 3 ? 'stalled' : nextState,
      session_id: res?.session_id || row.session_id,
      meta_json: JSON.stringify({ ...prevMeta, harness_down_count: downCount }),
    };
    if (downCount >= 3) {
      patch.error_code = 'DSH_HARNESS_DOWN';
      patch.error_message = `DSH harness reported down ${downCount} consecutive times; inspect dsh-web.service before retrying`;
    } else if (nextState === 'completed') {
      patch.result_text = text || JSON.stringify(res);
      patch.completed_at = new Date().toISOString();
      patch.error_code = null;
      patch.error_message = null;
      patch.evidence_json = JSON.stringify({ run_id: row.external_id, session_id: patch.session_id, state: res?.state });
    } else if (nextState === 'failed') {
      patch.error_code = 'DSH_RUN_FAILED';
      patch.error_message = res?.error || res?.summary || 'DSH run failed';
    } else if (nextState === 'needs_input') {
      patch.error_code = 'DSH_NEEDS_INPUT';
      patch.error_message = res?.needs_input_reason || res?.summary || 'DSH requires input';
    }
    const { task: updated, changed } = updateTaskCas(db, safeTaskId, patch);
    if (changed && updated.state !== row.state) {
      logEvent(db, { taskId: safeTaskId, eventType: `task.${updated.state}`, actor: 'dsh', payload: { runId: row.external_id } });
      if (TERMINAL_STATES.has(updated.state)) {
        releaseTaskRoomClaims(db, row);
        tryLogProjectRoom(db, row.project_dir, { actor: 'dsh', kind: updated.state, message: `Task \`${safeTaskId}\` ${updated.state}` });
      }
    }
    return updated;
  }

  if (row.member === 'muse') {
    const museOp = deps.runMuseOperator || runMuseOperator;

    // Self-healing crash recovery: if external_id wasn't saved before crash, inspect /mappings/<taskId>
    if (!row.external_id) {
      const mapRes = await museOp('GET', `/mappings/${encodeURIComponent(safeTaskId)}`);
      if (mapRes?.ok === true && mapRes.result?.request_id) {
        row = updateTask(db, safeTaskId, { state: 'running', external_id: mapRes.result.request_id, error_code: null, error_message: null });
      } else {
        return updateTask(db, safeTaskId, {
          state: 'uncertain',
          error_code: 'MUSE_MAPPING_UNRECOVERED',
          error_message: 'No mapped request_id found yet; inspect publisher mapping before retrying',
        });
      }
    }

    const deadline = Date.now() + clampedWait * 1000;
    while (true) {
      const resp = await museOp('GET', `/tasks/${encodeURIComponent(safeTaskId)}`);
      if (resp?.ok === true && resp.http_status === 200) {
        const data = resp.result || {};
        const upstream = data.upstream || {};
        const reqObj = upstream.request || {};

        // Strict outer request/task identity binding
        const expectedReqId = row.external_id;
        if (data.task_id !== safeTaskId || data.request_id !== expectedReqId
            || (reqObj.id && reqObj.id !== expectedReqId)
            || (reqObj.from && reqObj.from !== 'workswarm')
            || (reqObj.to && reqObj.to !== 'muse')) {
          return updateTask(db, safeTaskId, {
            state: 'uncertain',
            error_code: 'MUSE_IDENTITY_MISMATCH',
            error_message: `Muse upstream task/request identity mismatch (expected ${safeTaskId}/${expectedReqId})`,
          });
        }

        const status = upstream.status || data.state || 'running';
        if (status === 'answered' && upstream.reply) {
          const reply = upstream.reply;
          const gen = Number(reply.generation || 0);
          const prevGen = Number(row.reply_generation || 0);
          if (reply.request_id !== expectedReqId || reply.from !== 'muse') {
            return updateTask(db, safeTaskId, {
              state: 'uncertain',
              error_code: 'MUSE_REPLY_IDENTITY_MISMATCH',
              error_message: 'Muse reply from/request_id did not match original request',
            });
          }
          if (gen > prevGen && reply.status === 'answered' && !reply.kept_open) {
            let inner = null;
            try { inner = JSON.parse(reply.body || ''); } catch { inner = null; }
            if (!inner || typeof inner !== 'object') {
              return updateTask(db, safeTaskId, {
                state: 'uncertain',
                reply_generation: gen,
                error_code: 'MUSE_REPLY_NON_JSON',
                error_message: 'Muse answered reply body was not valid JSON',
              });
            }
            if (inner.task_id !== safeTaskId || inner.actor_id !== 'muse' || (inner.role && inner.role !== row.role)) {
              return updateTask(db, safeTaskId, {
                state: 'uncertain',
                reply_generation: gen,
                error_code: 'MUSE_INNER_IDENTITY_MISMATCH',
                error_message: 'Muse inner task_id/actor_id/role mismatch',
              });
            }
            const blockers = Array.isArray(inner.blockers) ? inner.blockers : [];
            const pendingCount = Number(inner.pending_request_count || 0);
            if (blockers.length > 0 || pendingCount > 0 || inner.status === 'needs_input') {
              return updateTask(db, safeTaskId, {
                state: 'needs_input',
                reply_generation: gen,
                error_code: 'MUSE_NEEDS_INPUT',
                error_message: blockers.join('; ') || `Muse pending_request_count=${pendingCount}`,
              });
            }
            if (inner.status === 'failed') {
              return updateTask(db, safeTaskId, {
                state: 'failed',
                reply_generation: gen,
                error_code: 'MUSE_INNER_FAILED',
                error_message: String(inner.result || 'Muse reported failed'),
              });
            }
            if (inner.status === 'completed' && typeof inner.result === 'string' && !isAckOnlyText(inner.result)) {
              const updated = updateTask(db, safeTaskId, {
                state: 'completed',
                reply_generation: gen,
                result_text: inner.result.trim(),
                evidence_json: JSON.stringify(Array.isArray(inner.evidence) ? inner.evidence : []),
                error_code: null,
                error_message: null,
                completed_at: new Date().toISOString(),
              });
              logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: 'muse', payload: { requestId: expectedReqId, generation: gen } });
              releaseTaskRoomClaims(db, row);
              tryLogProjectRoom(db, row.project_dir, { actor: 'muse', kind: 'completed', message: `Task \`${safeTaskId}\` completed (gen ${gen})` });
              return updated;
            }
          }
        } else if (status === 'needs_input') {
          return updateTask(db, safeTaskId, {
            state: 'needs_input',
            error_code: 'MUSE_NEEDS_INPUT',
            error_message: 'Muse task is awaiting bounded input (use muse-tools review flow)',
          });
        } else if (['failed', 'declined', 'cancelled', 'expired'].includes(status)) {
          return updateTask(db, safeTaskId, {
            state: 'failed',
            error_code: `MUSE_${status.toUpperCase()}`,
            error_message: `Muse task ended with status=${status}`,
          });
        } else if (upstream.relay_note && typeof upstream.relay_note.note === 'string' && upstream.relay_note.note.trim()) {
          // Surface claim-lease expiry / requeue stall explicitly instead of silently reporting 'running' forever!
          const prevMeta = row.meta || {};
          const updated = updateTask(db, safeTaskId, {
            state: 'stalled',
            error_code: 'MUSE_LEASE_EXPIRED_REQUEUED',
            error_message: upstream.relay_note.note.trim(),
            meta_json: JSON.stringify({ ...prevMeta, relay_note: upstream.relay_note }),
          });
          if (row.state !== 'stalled') {
            logEvent(db, { taskId: safeTaskId, eventType: 'task.stalled', actor: 'muse', payload: upstream.relay_note });
          }
          return updated;
        }
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
  }

  if (row.member === 'claude') {
    const claudeClient = deps.callClaudeWorker || callClaudeWorkerClient;
    // Crash self-healing: deterministic UUIDv5 allows receipt lookup even if external_id wasn't persisted yet!
    const workerReqId = row.external_id || uuidv5Url(`collab-hub-claude-cli:${safeTaskId}`);
    if (!row.external_id) {
      row = updateTask(db, safeTaskId, { external_id: workerReqId });
    }

    try {
      const receipt = await claudeClient('read', { requestId: workerReqId, waitSec: clampedWait });
      if (receipt?.requestId && receipt.requestId !== workerReqId) {
        return updateTask(db, safeTaskId, {
          state: 'uncertain',
          error_code: 'WORKER_RECEIPT_IDENTITY_MISMATCH',
          error_message: `Expected worker requestId ${workerReqId}, got ${receipt.requestId}`,
        });
      }
      if ((receipt?.agent && receipt.agent !== 'claude') || (receipt?.surface && receipt.surface !== 'background-cli')) {
        return updateTask(db, safeTaskId, {
          state: 'uncertain',
          error_code: 'WORKER_RECEIPT_SURFACE_MISMATCH',
          error_message: 'Claude worker receipt agent/surface mismatch',
        });
      }

      const status = receipt?.status || 'running';
      const q429 = detectClaude429(receipt);
      if (status === 'failed' || q429.is429) {
        if (q429.is429) {
          const policy = loadPolicy();
          setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, 'claude-cli');
        }
        return updateTask(db, safeTaskId, {
          state: 'failed',
          session_id: receipt?.sessionId || row.session_id,
          error_code: q429.is429 ? 'CLAUDE_UPSTREAM_429' : (receipt?.diagnostic?.code || receipt?.error?.code || 'CLAUDE_WORKER_FAILED'),
          error_message: q429.detail || 'Claude background worker failed',
        });
      }
      if (status === 'completed') {
        if (receipt.deliveryState !== 'sent' || !receipt.sessionId || !String(receipt.output || '').trim() || receipt.outputTruncated !== false) {
          return updateTask(db, safeTaskId, {
            state: 'uncertain',
            session_id: receipt?.sessionId || row.session_id,
            error_code: 'WORKER_COMPLETION_UNPROVED',
            error_message: 'Completed status lacked verified non-empty non-truncated output',
          });
        }
        const updated = updateTask(db, safeTaskId, {
          state: 'completed',
          session_id: receipt.sessionId,
          result_text: receipt.output.trim(),
          evidence_json: JSON.stringify({ workerId: receipt.workerId, sessionId: receipt.sessionId, surface: receipt.surface }),
          error_code: null,
          error_message: null,
          completed_at: new Date().toISOString(),
        });
        logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: 'claude', payload: { sessionId: receipt.sessionId } });
        return updated;
      }
      return updateTask(db, safeTaskId, { state: 'running', session_id: receipt?.sessionId || row.session_id });
    } catch (err) {
      const q429 = detectClaude429(null, err);
      if (q429.is429) {
        const policy = loadPolicy();
        setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Claude 429 during poll of ${safeTaskId}: ${q429.detail}`, 'claude-cli');
      }
      throw err;
    }
  }
  return row;
}

/**
 * Poll all active background tasks in a batch concurrently and return a unified synthesis snapshot.
 */
export async function pollBatchTasks(db, { batchId, waitSec = 15 }, deps = {}) {
  const safeBatch = assertValidTaskId(batchId, 'batch_id');
  const rows = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC').all(safeBatch).map(parseTaskRow);
  const activeBg = rows.filter((r) => !TERMINAL_STATES.has(r.state) && r.channel !== 'desktop-native');

  await Promise.all(activeBg.map((t) => pollBackgroundTask(db, t.task_id, { waitSec }, deps).catch(() => null)));

  const fresh = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC').all(safeBatch).map(parseTaskRow);
  const counts = {};
  for (const t of fresh) counts[t.state] = (counts[t.state] || 0) + 1;
  return {
    batch_id: safeBatch,
    total: fresh.length,
    all_terminal: fresh.length > 0 && fresh.every((t) => TERMINAL_STATES.has(t.state)),
    all_succeeded: fresh.length > 0 && fresh.every((t) => t.state === 'completed'),
    has_failures: fresh.some((t) => ['failed', 'uncertain', 'needs_input', 'stalled'].includes(t.state)),
    counts,
    tasks: fresh,
  };
}

/**
 * Safe operator/coordinator reconciliation for stuck tasks (e.g. crash during dispatch or closing needs_input/uncertain).
 * Never allows overwriting an already-completed task.
 */
export function reconcileTask(db, {
  taskId, externalId = null, sessionId = null, state = null, resultText = null, note = null,
}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  const existing = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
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

  return parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(safeTaskId));
}
