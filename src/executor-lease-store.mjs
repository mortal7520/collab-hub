import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { releaseClaimedApprovalTx } from './approval-gates.mjs';
import { getBusStreamKey, isProcessAlive, onDbTransactionSettled, parseTaskRow } from './db.mjs';
import { resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { makeError, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { claimRoomPath, findRoomForProjectDir, releaseRoomClaim } from './workspace-room.mjs';

export const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);
export const MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS = 3600 * 1000;
export const ACTIVE_DISPATCHES = new Set();
export const ACTIVE_SEND_TOKENS = new Set();
export const ACTIVE_PRE_SEND_TOKENS = new Set();
export const ACTIVE_RUNS = new Map();
export const PENDING_PRE_SEND_ROLLBACKS = new WeakMap();
export const PENDING_MAIL_CLEANUP_FNS = new Map();
export const PENDING_MAIL_FIND_FNS = new Map();
export const IN_FLIGHT_MAIL_CLEANUPS = new Map();

let cancelWatcherTimer = null;
let cancelWatcherDb = null;

export const tryGet = (db, sql, ...args) => { try { return db.prepare(sql).get(...args); } catch { return null; } };
export const tryAll = (db, sql, ...args) => { try { return db.prepare(sql).all(...args); } catch { return []; } };
const tryRun = (db, sql, ...args) => { try { return db.prepare(sql).run(...args); } catch { return null; } };
export const activeRunKey = (db, taskId) => `${(db && getBusStreamKey(db)) || ''}\0${taskId}`;
export const parseMetaJsonSafe = (raw) => { const p = safeJsonParse(raw, null); return p && typeof p === 'object' ? p : {}; };
export const expectedRoomClaimNote = (taskId, tok) => `Task ${taskId} #${tok}`.slice(0, 200);
export const legacyRoomClaimNote = (taskId) => `Task ${taskId}`.slice(0, 200);
export const roomCleanupId = (taskId, tok, claimId) => (tok ? `room:${tok}:${claimId}` : `room:legacy:${taskId}:${claimId}`);
export const allowedRoomClaimNotes = (taskId, tok = null, { includeLegacy = false } = {}) => [...new Set([...(taskId && tok ? [expectedRoomClaimNote(taskId, tok)] : []), ...(includeLegacy && taskId ? [legacyRoomClaimNote(taskId)] : [])])];

export function trackBackgroundPromise(promise) {
  ACTIVE_DISPATCHES.add(promise);
  promise.finally(() => { ACTIVE_DISPATCHES.delete(promise); }).catch(() => { /* settled */ });
  return promise;
}

export function ensureCancelWatcher(db) {
  if (!db) return;
  cancelWatcherDb = db;
  if (cancelWatcherTimer) return;
  cancelWatcherTimer = setInterval(() => {
    if (ACTIVE_RUNS.size === 0) { clearInterval(cancelWatcherTimer); cancelWatcherTimer = null; return; }
    try {
      for (const [key, h] of ACTIVE_RUNS.entries()) {
        const tdb = h?.db || cancelWatcherDb;
        if (!tdb || tdb.isOpen === false || tdb.isTransaction) continue;
        const row = tdb.prepare('SELECT cancel_requested_at, cancel_reason, state FROM tasks WHERE task_id = ?').get(h?.taskId || key);
        if (row && (row.cancel_requested_at || row.state === 'cancelled')) Promise.resolve(h.cancel(row.cancel_reason || 'Cancelled via cross-process signal')).catch(() => { /* ignore */ });
      }
    } catch { /* best-effort */ }
  }, 250);
  cancelWatcherTimer.unref();
}

export function getPendingPreSendMap(db) {
  let m = PENDING_PRE_SEND_ROLLBACKS.get(db);
  if (!m) PENDING_PRE_SEND_ROLLBACKS.set(db, m = new Map());
  return m;
}

export function normProjectKey(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return '';
  let resolved = raw;
  if (/^\/mnt\/[a-z]\//i.test(raw)) resolved = raw.replace(/^\/mnt\/([a-z])\/(.*)$/i, (_, d, rest) => `${d}:/${rest}`);
  else { try { resolved = path.resolve(raw); } catch { /* keep raw */ } }
  const s = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

const normLeasePath = (p) => String(p || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
export function pathsOverlap(pathsA, pathsB) {
  const a = new Set((Array.isArray(pathsA) ? pathsA : []).map(normLeasePath).filter(Boolean));
  const b = new Set((Array.isArray(pathsB) ? pathsB : []).map(normLeasePath).filter(Boolean));
  return a.size === 0 || b.size === 0 || a.has('*') || b.has('*') || [...a].some((p) => b.has(p));
}

export function matchesTaskRoomClaimOwnership(row, { expectedClaimId = null, ownerAgent = null, hasTaskScope = false, taskScope = '', allowedNotes = [] } = {}) {
  if (!row || row.status !== 'active') return false;
  if (expectedClaimId && String(row.claim_id) !== String(expectedClaimId)) return false;
  if (ownerAgent && String(row.owner_agent || '') !== String(ownerAgent)) return false;
  if (hasTaskScope && String(row.task_scope ?? '').trim() !== String(taskScope ?? '').trim()) return false;
  return !(Array.isArray(allowedNotes) && allowedNotes.length > 0 && !allowedNotes.includes(String(row.notes || '')));
}

export function parsePositiveIntId(val) {
  const n = typeof val === 'number' ? val : (typeof val === 'string' && /^\d+$/.test(val.trim()) ? Number(val.trim()) : NaN);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
const parseIdList = (arr) => (Array.isArray(arr) ? arr.map(parsePositiveIntId).filter((n) => n !== null) : []);
export const extractReservationIds = (info) => (Array.isArray(info?.granted) ? info.granted.map((g) => parsePositiveIntId(g?.id ?? g?.file_reservation_id)).filter((n) => n !== null) : []);

export function classifyMailLeaseOutcome(leaseInfo, { reserveAttempted = false } = {}) {
  if (!leaseInfo?.synced) {
    const uncertainAck = leaseInfo?.attempted === true || (reserveAttempted && !leaseInfo);
    return { kind: uncertainAck ? 'unknown_require_verify' : 'not_synced', resIds: [], uncertainAck };
  }
  const resIds = extractReservationIds(leaseInfo);
  if (Array.isArray(leaseInfo.granted)) {
    if (leaseInfo.granted.length === 0) return { kind: leaseInfo.granted_known === false ? 'unknown_require_verify' : 'confirmed_zero', resIds: [], uncertainAck: false };
    return { kind: resIds.length === leaseInfo.granted.length ? 'known_ids' : 'unknown_require_verify', resIds, uncertainAck: false };
  }
  return { kind: leaseInfo.has_conflicts === true || leaseInfo.granted_known === false ? 'unknown_require_verify' : 'legacy_path_only', resIds: [], uncertainAck: false };
}

export function buildMailLeaseDescriptor(leaseInfo, { reserveAttempted = false, projectDir = '', member = '', paths = [], releaseFn = null, findFn = null } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return null;
  const lc = classifyMailLeaseOutcome(leaseInfo, { reserveAttempted });
  if (lc.kind === 'not_synced' || lc.kind === 'confirmed_zero') return null;
  return {
    projectDir, member, paths: [...paths], reservationIds: lc.resIds, requireTokenVerify: lc.kind === 'unknown_require_verify',
    verifyUntil: lc.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null,
    ...(typeof releaseFn === 'function' ? { releaseFn } : {}), ...(typeof findFn === 'function' ? { findFn } : {}),
  };
}

export function stripMetaKeys(metaObj, keys, extraPatch = null) {
  const next = { ...(metaObj && typeof metaObj === 'object' ? metaObj : {}), ...(extraPatch || {}) };
  for (const k of keys) delete next[k];
  return next;
}
export const buildMetaWithoutSendInFlight = (metaObj, extraPatch = null) => {
  const next = stripMetaKeys(metaObj, ['send_in_flight', 'send_owner_pid', 'send_started_at'], extraPatch);
  return Object.keys(next).length ? JSON.stringify(next) : null;
};

const rememberMailFns = (cid, releaseFn, findFn) => { if (!cid) return; if (typeof releaseFn === 'function') PENDING_MAIL_CLEANUP_FNS.set(cid, releaseFn); if (typeof findFn === 'function') PENDING_MAIL_FIND_FNS.set(cid, findFn); };
const forgetMailFns = (cid) => { PENDING_MAIL_CLEANUP_FNS.delete(cid); PENDING_MAIL_FIND_FNS.delete(cid); };
const deleteCleanupRow = (db, cid) => cid && tryRun(db, 'DELETE FROM pre_send_lease_cleanups WHERE clean_id = ?', cid);
const clearInFlightRow = (db, cid, tok, exact = true) => tryRun(db, `UPDATE pre_send_lease_cleanups SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL WHERE clean_id = ? AND ${exact ? 'in_flight_token = ?' : 'in_flight_token IS ?'}`, cid, tok ?? null);
const releaseLocalInFlight = (cid, tok) => { if (IN_FLIGHT_MAIL_CLEANUPS.get(cid)?.token === tok) IN_FLIGHT_MAIL_CLEANUPS.delete(cid); };
const isPidHeld = (cid, pid) => (pid === process.pid ? IN_FLIGHT_MAIL_CLEANUPS.has(cid) : (pid > 0 && isProcessAlive(pid)));

function afterTxSettled(db, fn) {
  let handled = false;
  const unsub = onDbTransactionSettled(db, () => { if (!handled) { handled = true; unsub(); if (db.isOpen !== false && !db.isTransaction) fn(); } });
}

function releaseSingleRoomClaim(db, { claimId, ownerAgent = null, hasScope = false, taskScope = null, allowedNotes = [], cleanId = null, expectedNotesArg = null }) {
  let cur;
  try { cur = claimId ? db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(claimId) : null; } catch { return { status: 'pending', failed: true }; }
  const expectedOwner = ownerAgent || cur?.owner_agent || null;
  const check = { expectedClaimId: claimId, ownerAgent: expectedOwner, hasTaskScope: hasScope, taskScope, allowedNotes };
  if (!matchesTaskRoomClaimOwnership(cur, check)) { deleteCleanupRow(db, cleanId); return { status: 'skipped_or_suppressed', failed: false }; }
  let failed = false;
  try { releaseRoomClaim(db, { claimId, ownerAgent: expectedOwner, taskScope: hasScope ? taskScope : (cur.task_scope ?? null), ...(expectedNotesArg !== null ? { expectedNotes: expectedNotesArg } : (allowedNotes.length > 0 ? { expectedNotes: allowedNotes } : {})) }); } catch { failed = true; }
  let after;
  try { after = db.prepare('SELECT claim_id, status, owner_agent, task_scope, notes FROM room_claims WHERE claim_id = ?').get(claimId); } catch { return { status: 'pending', failed }; }
  if (!after || after.status !== 'active') { deleteCleanupRow(db, cleanId); return { status: 'released', claimId, failed }; }
  if (!matchesTaskRoomClaimOwnership(after, check)) { deleteCleanupRow(db, cleanId); return { status: 'suppressed', failed }; }
  return { status: 'pending', failed };
}

export function releaseRoomCleanupRow(db, cRow) {
  if (!cRow?.clean_id) return { status: 'skipped_or_suppressed' };
  if (db.isTransaction) return { status: 'deferred_tx' };
  const allowedNotes = cRow.expected_notes != null && String(cRow.expected_notes).length > 0 ? [String(cRow.expected_notes)]
    : (String(cRow.clean_id).startsWith('room:legacy:') || !cRow.dispatch_token ? [legacyRoomClaimNote(cRow.task_id)] : allowedRoomClaimNotes(cRow.task_id, cRow.dispatch_token, { includeLegacy: true }));
  const res = releaseSingleRoomClaim(db, { claimId: cRow.claim_id, ownerAgent: cRow.member || null, hasScope: cRow.task_scope != null, taskScope: cRow.task_scope, allowedNotes, cleanId: cRow.clean_id, expectedNotesArg: allowedNotes });
  return res.status === 'released' ? { status: 'released', claimId: cRow.claim_id } : { status: res.status };
}

export function releaseTaskRoomClaims(db, taskRow) {
  const claims = taskRow?.meta?.room_claims;
  if (!Array.isArray(claims) || !claims.length) return;
  const tok = taskRow?.dispatch_token ? String(taskRow.dispatch_token) : '';
  const releaseNow = () => {
    const allowedNotes = allowedRoomClaimNotes(taskRow?.task_id, tok || null, { includeLegacy: true });
    for (const prev of claims) {
      if (prev?.claim_id) releaseSingleRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent || taskRow?.member || null, hasScope: prev.task_scope != null, taskScope: prev.task_scope, allowedNotes, cleanId: taskRow?.task_id ? roomCleanupId(taskRow.task_id, tok, prev.claim_id) : null });
    }
  };
  if (db.isTransaction) {
    afterTxSettled(db, () => {
      const fresh = taskRow?.task_id ? parseTaskRow(tryGet(db, 'SELECT state FROM tasks WHERE task_id = ?', taskRow.task_id)) : null;
      if (fresh && TERMINAL_STATES.has(fresh.state)) releaseNow();
    });
    return;
  }
  releaseNow();
}

export function insertPreSendLeaseCleanupsTx(db, { taskId, dispatchToken = '', roomClaims = [], mailLease = null }) {
  if (!taskId) return;
  const tok = dispatchToken ? String(dispatchToken) : '';
  const now = nowIso();
  const stmt = db.prepare(`INSERT OR IGNORE INTO pre_send_lease_cleanups
    (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, expected_notes, require_token_verify, verify_until, created_at)
    VALUES (?, ?, ?, 'room_claim', '', ?, '[]', '[]', ?, ?, ?, 0, NULL, ?)`);
  for (const c of (Array.isArray(roomClaims) ? roomClaims : [])) {
    if (!c?.claim_id) continue;
    const rawNote = c.expected_notes ?? c.notes ?? (tok ? expectedRoomClaimNote(taskId, tok) : legacyRoomClaimNote(taskId));
    stmt.run(roomCleanupId(taskId, tok, c.claim_id), taskId, tok, String(c.owner_agent || ''), String(c.claim_id), c.task_scope != null ? String(c.task_scope) : '', String(rawNote).slice(0, 200), now);
  }
  if (tok && mailLease?.paths?.length > 0) {
    const cid = `mail:${tok}`;
    const upg = "pre_send_lease_cleanups.require_token_verify = 1 AND excluded.require_token_verify = 0 AND excluded.reservation_ids_json != '[]'";
    db.prepare(`INSERT INTO pre_send_lease_cleanups
      (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, require_token_verify, verify_until, created_at)
      VALUES (?, ?, ?, 'mail_lease', ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
      ON CONFLICT(clean_id) DO UPDATE SET
        reservation_ids_json = CASE WHEN ${upg} THEN excluded.reservation_ids_json WHEN pre_send_lease_cleanups.reservation_ids_json = '[]' AND excluded.reservation_ids_json != '[]' THEN excluded.reservation_ids_json ELSE pre_send_lease_cleanups.reservation_ids_json END,
        require_token_verify = CASE WHEN ${upg} THEN 0 ELSE pre_send_lease_cleanups.require_token_verify END,
        verify_until = CASE WHEN ${upg} THEN NULL WHEN pre_send_lease_cleanups.require_token_verify = 0 THEN pre_send_lease_cleanups.verify_until ELSE COALESCE(pre_send_lease_cleanups.verify_until, excluded.verify_until) END`)
      .run(cid, taskId, tok, String(mailLease.projectDir || ''), String(mailLease.member || ''), JSON.stringify(mailLease.paths), JSON.stringify(parseIdList(mailLease.reservationIds)), mailLease.requireTokenVerify ? 1 : 0, mailLease.verifyUntil || null, now);
    rememberMailFns(cid, mailLease.releaseFn, mailLease.findFn);
  }
}

export function hasActiveOverlappingMailLease(db, { dispatchToken, projectDir, member, paths = [] }) {
  let rows;
  try { rows = db.prepare("SELECT project_dir, meta_json FROM tasks WHERE state NOT IN ('completed', 'failed', 'rerouted', 'cancelled') AND member = ? AND (dispatch_token IS NULL OR dispatch_token != ?)").all(String(member || ''), String(dispatchToken || '')); } catch { return true; }
  const targetProj = normProjectKey(projectDir);
  return rows.some((r) => {
    if (normProjectKey(r.project_dir) !== targetProj) return false;
    const meta = parseMetaJsonSafe(r.meta_json);
    const active = Array.isArray(meta.reserve_paths) ? meta.reserve_paths : null;
    return active?.length > 0 ? pathsOverlap(paths, active) : meta.mail_lease?.synced === true;
  });
}

export function findLiveInFlightPathOnlyMailCleanupTx(db, { projectDir, member, paths = [] }) {
  const targetProj = normProjectKey(projectDir);
  for (const row of tryAll(db, "SELECT clean_id, project_dir, member, paths_json, reservation_ids_json, in_flight_pid, in_flight_token, require_token_verify FROM pre_send_lease_cleanups WHERE kind = 'mail_lease' AND in_flight_pid IS NOT NULL AND member = ?", String(member || ''))) {
    if (Number(row.require_token_verify || 0) === 1 || parseIdList(safeJsonParse(row.reservation_ids_json, [])).length > 0) continue;
    const rowPaths = safeJsonParse(row.paths_json, []);
    if (normProjectKey(row.project_dir) !== targetProj || !pathsOverlap(Array.isArray(rowPaths) ? rowPaths : [], paths)) continue;
    if (isPidHeld(row.clean_id, Number(row.in_flight_pid || 0))) return row;
    clearInFlightRow(db, row.clean_id, row.in_flight_token, false);
  }
  return null;
}

export async function waitInProcessOverlappingMailCleanups(projectDir, member, paths = []) {
  const targetProj = normProjectKey(projectDir);
  const ops = [...IN_FLIGHT_MAIL_CLEANUPS.values()].filter((op) => !op.requireTokenVerify && !(op.reservationIds?.length > 0) && op.member === member && normProjectKey(op.projectDir) === targetProj && pathsOverlap(op.paths, paths)).map((op) => op.promise);
  if (ops.length > 0) await Promise.allSettled(ops);
}

export function compensatePreSendTaskTx(db, { taskId, dispatchToken, approvalId = null, roomClaims = [], mailLease = null, assumePotentialMailLease = false }) {
  const expNote = dispatchToken ? expectedRoomClaimNote(taskId, dispatchToken) : null;
  let taskDeleted = false;
  let approvalReleased = false;
  let mailLeasePersisted = false;
  const claimsToRelease = [];
  runInTx(db, () => {
    const row = db.prepare('SELECT state, dispatch_token, external_id, project_dir, member, meta_json, mail_reserve_attempted FROM tasks WHERE task_id = ?').get(taskId);
    const sameGen = Boolean(row && dispatchToken && row.dispatch_token === dispatchToken);
    const meta = sameGen ? parseMetaJsonSafe(row?.meta_json) : {};
    const matchesPending = Boolean(sameGen && meta.pre_send_pending === true);
    const seen = new Set();
    for (const prev of [
      ...(Array.isArray(roomClaims) ? roomClaims : []),
      ...(expNote ? db.prepare("SELECT claim_id, owner_agent, task_scope FROM room_claims WHERE status = 'active' AND notes = ?").all(expNote) : []),
      ...(sameGen && Array.isArray(meta.room_claims) ? meta.room_claims : []),
    ]) if (prev?.claim_id && !seen.has(prev.claim_id)) { seen.add(prev.claim_id); claimsToRelease.push(prev); }

    let effectiveMailLease = mailLease;
    if (!effectiveMailLease && assumePotentialMailLease && matchesPending && !row.external_id && Number(row.mail_reserve_attempted || 0) === 1) {
      effectiveMailLease = buildMailLeaseDescriptor(meta.mail_lease, { reserveAttempted: true, projectDir: row.project_dir, member: row.member, paths: meta.reserve_paths });
    }
    const targetApprovalId = approvalId || (sameGen ? meta.claimed_approval_id : null) || null;
    if (matchesPending && (row.state === 'dispatching' || (row.state === 'uncertain' && !row.external_id))) {
      taskDeleted = Number(db.prepare('DELETE FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = ? AND external_id IS NULL').run(taskId, dispatchToken, row.state).changes || 0) === 1;
      if (taskDeleted && targetApprovalId) approvalReleased = releaseClaimedApprovalTx(db, { approvalId: targetApprovalId }).released;
    } else if (matchesPending && row.state === 'cancelled') {
      db.prepare("UPDATE tasks SET meta_json = ?, updated_at = ? WHERE task_id = ? AND dispatch_token = ? AND state = 'cancelled'").run(JSON.stringify(stripMetaKeys(meta, ['pre_send_pending', 'pre_send_pid', 'claimed_approval_id'])), nowIso(), taskId, dispatchToken);
      if (targetApprovalId) approvalReleased = releaseClaimedApprovalTx(db, { approvalId: targetApprovalId }).released;
    }
    if (dispatchToken && (claimsToRelease.length > 0 || effectiveMailLease)) {
      insertPreSendLeaseCleanupsTx(db, { taskId, dispatchToken, roomClaims: claimsToRelease, mailLease: effectiveMailLease });
      if (effectiveMailLease?.paths?.length > 0) mailLeasePersisted = true;
    }
  });
  let releasedRoomCount = 0;
  const remainingRoomClaims = [];
  for (const prev of claimsToRelease) {
    const res = releaseSingleRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent || null, hasScope: false, taskScope: prev.task_scope, allowedNotes: expNote ? [expNote] : [], cleanId: dispatchToken ? `room:${dispatchToken}:${prev.claim_id}` : null, expectedNotesArg: expNote });
    if (res.status === 'pending') remainingRoomClaims.push(prev);
    else if (res.status === 'released' && !res.failed) releasedRoomCount += 1;
  }
  return { compensated: taskDeleted || approvalReleased || releasedRoomCount > 0 || mailLeasePersisted, task_deleted: taskDeleted, approval_released: approvalReleased, mail_lease_persisted: mailLeasePersisted, remaining_room_claims: remainingRoomClaims };
}

function finishInFlightMailRow(db, cleanId, attemptToken, confirmed, forgetOnDelete, settleOp) {
  if (db.isOpen !== false) {
    if (confirmed) {
      const del = tryRun(db, 'DELETE FROM pre_send_lease_cleanups WHERE clean_id = ? AND in_flight_token = ?', cleanId, attemptToken);
      if (forgetOnDelete && Number(del?.changes || 0) === 1) forgetMailFns(cleanId);
    } else clearInFlightRow(db, cleanId, attemptToken, true);
  }
  releaseLocalInFlight(cleanId, attemptToken);
  settleOp(confirmed);
}

function runInFlightMailClaim(db, cleanId, { upsert = null, skipMailScope = null, customRelease = null, customFind = null, forgetOnDelete = true } = {}) {
  if (!cleanId) return { claimed: false, missing: true };
  if (db.isTransaction) return { claimed: false, deferred_tx: true };
  if (!upsert && IN_FLIGHT_MAIL_CLEANUPS.has(cleanId)) return { claimed: false, already_in_flight: true, promise: IN_FLIGHT_MAIL_CLEANUPS.get(cleanId).promise };

  const attemptToken = randomUUID();
  const { promise: opPromise, resolve: settleOp } = Promise.withResolvers();
  let claimed = null;
  let outcome = { claimed: false };
  try {
    runInTx(db, () => {
      const cur = db.prepare('SELECT * FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId);
      if (!upsert && (!cur || cur.kind !== 'mail_lease')) { outcome = { claimed: false, missing: true }; return; }
      const projectDir = upsert ? upsert.projectDir : cur.project_dir;
      const member = upsert ? upsert.member : cur.member;
      const dispatchToken = upsert ? upsert.dispatchToken : cur.dispatch_token;
      const rawPaths = upsert ? upsert.paths : safeJsonParse(cur.paths_json, []);
      const paths = Array.isArray(rawPaths) ? [...rawPaths] : [];
      const resIds = upsert ? [] : parseIdList(safeJsonParse(cur.reservation_ids_json, []));
      const reqVerify = upsert ? false : Number(cur.require_token_verify || 0) === 1;
      const curPid = Number(cur?.in_flight_pid || 0);
      const skipScope = !reqVerify && resIds.length === 0 && Boolean(skipMailScope && normProjectKey(skipMailScope.projectDir) === normProjectKey(projectDir) && (!skipMailScope.member || skipMailScope.member === member) && pathsOverlap(paths, skipMailScope.paths));
      if (curPid === process.pid && IN_FLIGHT_MAIL_CLEANUPS.has(cleanId)) outcome = { claimed: false, already_in_flight: true, promise: IN_FLIGHT_MAIL_CLEANUPS.get(cleanId)?.promise };
      else if (curPid > 0 && curPid !== process.pid && isProcessAlive(curPid)) outcome = { claimed: false, held_remotely: true };
      else if (skipScope || (!reqVerify && resIds.length === 0 && hasActiveOverlappingMailLease(db, { dispatchToken, projectDir, member, paths }))) outcome = { claimed: false, deferred_overlap: true };
      else {
        const now = nowIso();
        const ok = upsert
          ? (db.prepare(`INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, claim_id, task_scope, in_flight_pid, in_flight_at, in_flight_token, created_at)
              VALUES (?, ?, ?, 'mail_lease', ?, ?, ?, '[]', NULL, NULL, ?, ?, ?, ?) ON CONFLICT(clean_id) DO UPDATE SET in_flight_pid = excluded.in_flight_pid, in_flight_at = excluded.in_flight_at, in_flight_token = excluded.in_flight_token`)
            .run(cleanId, upsert.taskId, dispatchToken, String(projectDir || ''), String(member || ''), JSON.stringify(paths), process.pid, now, attemptToken, now), true)
          : Number(db.prepare('UPDATE pre_send_lease_cleanups SET in_flight_pid = ?, in_flight_at = ?, in_flight_token = ? WHERE clean_id = ? AND in_flight_token IS ?').run(process.pid, now, attemptToken, cleanId, cur.in_flight_token ?? null)?.changes || 0) === 1;
        if (ok) {
          claimed = { projectDir, member, dispatchToken, paths, resIds, reqVerify, verifyUntil: cur?.verify_until || null };
          IN_FLIGHT_MAIL_CLEANUPS.set(cleanId, { token: attemptToken, promise: opPromise, projectDir, member, paths, reservationIds: resIds, requireTokenVerify: reqVerify });
        }
      }
    });
  } catch { releaseLocalInFlight(cleanId, attemptToken); claimed = null; }
  if (!claimed) { releaseLocalInFlight(cleanId, attemptToken); settleOp(false); return outcome; }

  const releaseFn = customRelease || PENDING_MAIL_CLEANUP_FNS.get(cleanId) || releaseMailPaths;
  const findFn = customFind || PENDING_MAIL_FIND_FNS.get(cleanId) || findMailReservationsByToken;
  const { projectDir, member, dispatchToken, paths, resIds, reqVerify, verifyUntil } = claimed;
  Promise.resolve().then(async () => {
    if (reqVerify) {
      const found = await findFn({ projectDir, member, dispatchToken, paths });
      if (!found || found.verified !== true) return { synced: false, reason: found?.reason || 'mail_token_verify_failed' };
      const allIds = [...new Set([...resIds, ...parseIdList(found.reservation_ids)])];
      if (allIds.length === 0) {
        const until = verifyUntil ? Date.parse(verifyUntil) : 0;
        return Number.isFinite(until) && until > Date.now() ? { synced: false, reason: 'mail_ack_uncertain_recheck_window' } : { synced: true, verified_none: true };
      }
      if (db.isOpen !== false) tryRun(db, 'UPDATE pre_send_lease_cleanups SET reservation_ids_json = ?, require_token_verify = 0, verify_until = NULL WHERE clean_id = ? AND in_flight_token = ?', JSON.stringify(allIds), cleanId, attemptToken);
      return releaseFn({ projectDir, member, paths, reservationIds: allIds, requireReservationIds: true });
    }
    return releaseFn({ projectDir, member, paths, reservationIds: resIds, ...(resIds.length > 0 ? { requireReservationIds: true } : {}) });
  }).then(
    (res) => finishInFlightMailRow(db, cleanId, attemptToken, !res || res.synced !== false, forgetOnDelete, settleOp),
    () => finishInFlightMailRow(db, cleanId, attemptToken, false, forgetOnDelete, settleOp),
  );
  return { claimed: true, promise: opPromise };
}

export async function consumeCommittedTaskCleanups(db, { taskId, dispatchToken = '', releaseFn = null, findFn = null } = {}) {
  if (!db || db.isOpen === false || !taskId) return { deferred_tx: false };
  if (db.isTransaction) return { deferred_tx: true };
  const tok = dispatchToken ? String(dispatchToken) : '';
  const mailCid = tok ? `mail:${tok}` : null;
  rememberMailFns(mailCid, releaseFn, findFn);
  const mailPromises = [];
  for (const cRow of tryAll(db, 'SELECT * FROM pre_send_lease_cleanups WHERE task_id = ? AND dispatch_token = ? ORDER BY created_at ASC', taskId, tok)) {
    if (cRow.kind === 'room_claim') releaseRoomCleanupRow(db, cRow);
    else if (cRow.kind === 'mail_lease') {
      const claimRes = runInFlightMailClaim(db, cRow.clean_id, { customRelease: releaseFn, customFind: findFn });
      if ((claimRes.claimed || claimRes.already_in_flight) && claimRes.promise) mailPromises.push(claimRes.promise);
    }
  }
  if (mailPromises.length > 0) await Promise.allSettled(mailPromises);
  if (mailCid && db.isOpen !== false && !tryGet(db, 'SELECT 1 FROM pre_send_lease_cleanups WHERE clean_id = ?', mailCid)) forgetMailFns(mailCid);
  return { deferred_tx: false };
}

export function reconcilePreSendDispatchRollbacks(db, { skipMailScope = null, releaseMailPaths: customRelease = null, findMailReservationsByToken: customFind = null } = {}) {
  const compensated = [];
  const pending = [];
  const pendingSet = new Set();
  const markPending = (id) => { if (!pendingSet.has(id)) { pendingSet.add(id); pending.push(id); } };
  const runComp = (entry, onDone) => {
    try {
      const res = compensatePreSendTaskTx(db, entry);
      if (res.compensated) compensated.push({ task_id: entry.taskId, ...res });
      onDone(res);
    } catch { markPending(entry.taskId); }
  };

  const pendingMap = PENDING_PRE_SEND_ROLLBACKS.get(db);
  if (pendingMap?.size > 0) {
    for (const [key, entry] of [...pendingMap.entries()]) {
      if (!ACTIVE_PRE_SEND_TOKENS.has(entry.dispatchToken)) {
        runComp(entry, (res) => { entry.approvalId = null; entry.roomClaims = res.remaining_room_claims; pendingMap.delete(key); if (res.remaining_room_claims.length > 0 || entry.mailLease) markPending(entry.taskId); });
      }
    }
  }
  for (const row of tryAll(db, "SELECT task_id, dispatch_token, meta_json FROM tasks WHERE state IN ('dispatching', 'cancelled', 'uncertain') AND external_id IS NULL AND meta_json LIKE '%pre_send_pending%'")) {
    if (!row?.dispatch_token || ACTIVE_PRE_SEND_TOKENS.has(row.dispatch_token)) continue;
    const meta = parseMetaJsonSafe(row.meta_json);
    if (meta.pre_send_pending !== true || (meta.pre_send_pid && Number(meta.pre_send_pid) !== process.pid && isProcessAlive(Number(meta.pre_send_pid)))) continue;
    runComp({ taskId: row.task_id, dispatchToken: row.dispatch_token, approvalId: meta.claimed_approval_id || null, roomClaims: Array.isArray(meta.room_claims) ? meta.room_claims : [], assumePotentialMailLease: true }, (res) => {
      if (res.remaining_room_claims.length > 0 || res.mail_lease_persisted) markPending(row.task_id);
    });
  }
  for (const cRow of tryAll(db, 'SELECT * FROM pre_send_lease_cleanups ORDER BY created_at ASC')) {
    if (cRow.dispatch_token && ACTIVE_PRE_SEND_TOKENS.has(cRow.dispatch_token)) continue;
    if (cRow.kind === 'room_claim') {
      const rRes = releaseRoomCleanupRow(db, cRow);
      if (rRes.status === 'released') compensated.push({ task_id: cRow.task_id, compensated: true, task_deleted: false, approval_released: false, remaining_room_claims: [], room_claim_released: rRes.claimId });
      else if (rRes.status === 'pending' || rRes.status === 'deferred_tx') markPending(cRow.task_id);
    } else if (cRow.kind === 'mail_lease') {
      markPending(cRow.task_id);
      runInFlightMailClaim(db, cRow.clean_id, { customRelease, customFind, skipMailScope });
    }
  }
  return { compensated, pending };
}

export function createDispatchLeases(db, plan, deps) {
  const { reservePaths, member, safeTaskId, resolvedDir, dispatchToken } = plan;
  const state = { mailReserveAttemptedInCall: false, leaseInfo: null, mailReservationIds: [], acquiredRoomClaims: [] };
  const expClaimNote = expectedRoomClaimNote(safeTaskId, dispatchToken);
  const getReleaseFn = () => deps.releaseMailPaths || releaseMailPaths;
  const getFindFn = () => deps.findMailReservationsByToken || findMailReservationsByToken;
  const tryReleaseIds = async (releaseFn, reservationIds) => {
    try { const res = await releaseFn({ projectDir: resolvedDir.windows, member, paths: reservePaths, reservationIds, requireReservationIds: true }); return !res || res.synced !== false; } catch { return false; }
  };
  const pendingMail = (releaseFn, reservationIds, extra = {}) => ({ projectDir: resolvedDir.windows, member, paths: [...reservePaths], reservationIds, requireTokenVerify: false, releaseFn, ...extra, inFlight: false });

  const releasePreSendLeases = async () => {
    let pendingMailLease = null;
    const lc = reservePaths?.length > 0 ? classifyMailLeaseOutcome(state.leaseInfo, { reserveAttempted: state.mailReserveAttemptedInCall }) : { kind: 'not_synced', resIds: [] };
    const releaseFn = getReleaseFn();
    if (lc.kind === 'known_ids') {
      if (!(await tryReleaseIds(releaseFn, lc.resIds))) pendingMailLease = pendingMail(releaseFn, lc.resIds);
    } else if (lc.kind === 'unknown_require_verify') {
      const verifyUntil = lc.uncertainAck ? new Date(Date.now() + MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS).toISOString() : null;
      let found = null;
      try { found = await getFindFn()({ projectDir: resolvedDir.windows, member, dispatchToken, paths: reservePaths }); } catch { found = null; }
      if (found?.verified === true) {
        const allIds = [...new Set([...lc.resIds, ...parseIdList(found.reservation_ids)])];
        if (allIds.length === 0) { if (lc.uncertainAck) pendingMailLease = pendingMail(releaseFn, [], { requireTokenVerify: true, verifyUntil }); }
        else if (!(await tryReleaseIds(releaseFn, allIds))) pendingMailLease = pendingMail(releaseFn, allIds);
      } else pendingMailLease = pendingMail(releaseFn, lc.resIds, { requireTokenVerify: true, verifyUntil });
    } else if (lc.kind === 'legacy_path_only') {
      const claimRes = runInFlightMailClaim(db, `mail:${dispatchToken}`, { upsert: { taskId: safeTaskId, dispatchToken, projectDir: resolvedDir.windows, member, paths: reservePaths }, customRelease: releaseFn, forgetOnDelete: false });
      if (!(claimRes.claimed ? await claimRes.promise : false)) pendingMailLease = pendingMail(releaseFn, [], { findFn: getFindFn() });
    }
    state.leaseInfo = null;
    const unreleasedRoomClaims = state.acquiredRoomClaims.filter((prev) => releaseSingleRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent || null, hasScope: false, taskScope: prev.task_scope, allowedNotes: [expClaimNote], cleanId: null, expectedNotesArg: expClaimNote }).status === 'pending');
    state.acquiredRoomClaims = [];
    return { unreleasedRoomClaims, pendingMailLease };
  };

  const terminalLeaseContext = () => ({ projectDir: resolvedDir.windows, reservePaths, mailLeaseInfo: state.leaseInfo, mailReserveAttempted: state.mailReserveAttemptedInCall, roomClaims: state.acquiredRoomClaims, releaseFn: getReleaseFn(), findFn: getFindFn() });
  const releaseAndPersistTerminalLeases = async () => {
    const [releaseFn, findFn] = [getReleaseFn(), getFindFn()];
    rememberMailFns(dispatchToken ? `mail:${dispatchToken}` : null, releaseFn, findFn);
    if (db.isTransaction) {
      afterTxSettled(db, () => trackBackgroundPromise(consumeCommittedTaskCleanups(db, { taskId: safeTaskId, dispatchToken, releaseFn, findFn }).catch(() => { /* ignore */ })));
      return;
    }
    await consumeCommittedTaskCleanups(db, { taskId: safeTaskId, dispatchToken, releaseFn, findFn });
    state.leaseInfo = null; state.acquiredRoomClaims = [];
  };
  return { state, expClaimNote, releasePreSendLeases, terminalLeaseContext, releaseAndPersistTerminalLeases };
}

export async function acquireDispatchResources(db, plan, deps, { state, expClaimNote }) {
  const { reservePaths, safeTaskId, dispatchToken, resolvedDir, member, allowLeaseConflict, batchId, metaObj } = plan;
  const mailSlot = resolveEffectiveSlotProvider('mail_broker');
  if (!['mcp-agent-mail', 'noop', 'room-sqlite-only'].includes(mailSlot.provider)) throw makeError('MAIL_BROKER_UNSUPPORTED', `MAIL_BROKER_UNSUPPORTED: mail_broker provider "${mailSlot.provider}" is not supported`, { slot: mailSlot });
  let proceed = false;
  if (mailSlot.provider === 'mcp-agent-mail') {
    await waitInProcessOverlappingMailCleanups(resolvedDir.windows, member, reservePaths);
    if (Number(db.prepare("UPDATE tasks SET mail_reserve_attempted = 1 WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").run(safeTaskId, dispatchToken)?.changes || 0) === 1) {
      proceed = true; state.mailReserveAttemptedInCall = true;
      state.leaseInfo = await (deps.reserveMailPaths || reserveMailPaths)({ projectDir: resolvedDir.windows, member, paths: reservePaths, reason: `CollabHub task ${safeTaskId} #${dispatchToken}` });
      state.mailReservationIds = extractReservationIds(state.leaseInfo);
    }
  } else if (db.prepare("SELECT 1 FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").get(safeTaskId, dispatchToken)) {
    proceed = true; state.leaseInfo = { skipped: true, provider: mailSlot.provider, has_conflicts: false }; state.mailReservationIds = [];
  }
  if (!proceed) return;
  if (state.leaseInfo?.has_conflicts && !allowLeaseConflict) throw new Error(`File reservation conflict in mcp-agent-mail for ${safeTaskId}: ${JSON.stringify(state.leaseInfo.conflicts)}`);
  const room = findRoomForProjectDir(db, resolvedDir.windows);
  if (room) {
    for (const p of reservePaths) {
      const clean = String(p || '').trim();
      if (!clean || clean.startsWith('worktree:')) continue;
      try {
        const clm = claimRoomPath(db, { roomId: room.room_id, pathGlob: clean, ownerAgent: member, taskScope: batchId || safeTaskId, ttlMinutes: 45, notes: expClaimNote });
        state.acquiredRoomClaims.push({ room_id: room.room_id, claim_id: clm.claim_id, owner_agent: member, task_scope: clm.task_scope });
      } catch (err) { if (!allowLeaseConflict) throw err; }
    }
  }
  metaObj.mail_lease = state.leaseInfo;
  if (state.acquiredRoomClaims.length > 0) metaObj.room_claims = state.acquiredRoomClaims;
}

export const describeCancelledMailLease = (plan, deps, state) => buildMailLeaseDescriptor(state.leaseInfo, {
  reserveAttempted: state.mailReserveAttemptedInCall, projectDir: plan.resolvedDir.windows, member: plan.member,
  paths: plan.reservePaths, releaseFn: deps.releaseMailPaths || releaseMailPaths, findFn: deps.findMailReservationsByToken || findMailReservationsByToken,
});
