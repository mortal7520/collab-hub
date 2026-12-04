import { releaseClaimedApprovalTx } from './approval-gates.mjs';
import { isProcessAlive } from './db.mjs';
import { releaseRoomClaim } from './workspace-room.mjs';
import {
  roomCleanupId,
  expectedRoomClaimNote,
  legacyRoomClaimNote,
  parsePositiveIntId,
  PENDING_MAIL_CLEANUP_FNS,
  PENDING_MAIL_FIND_FNS,
  normProjectKey,
  parseMetaJsonSafe,
  pathsOverlap,
  IN_FLIGHT_MAIL_CLEANUPS,
  classifyMailLeaseOutcome,
  MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS,
} from './executor-lease-identity.mjs';

export function insertPreSendLeaseCleanupsTx(db, { taskId, dispatchToken = '', roomClaims = [], mailLease = null }) {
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

export function hasActiveOverlappingMailLease(db, { dispatchToken, projectDir, member, paths = [] }) {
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

export function findLiveInFlightPathOnlyMailCleanupTx(db, { projectDir, member, paths = [] }) {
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

export async function waitInProcessOverlappingMailCleanups(projectDir, member, paths = []) {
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

export function compensatePreSendTaskTx(db, {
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
