import { randomUUID } from 'node:crypto';
import { isProcessAlive } from './db.mjs';
import { findMailReservationsByToken, releaseMailPaths } from './mail-sync.mjs';
import {
  IN_FLIGHT_MAIL_CLEANUPS,
  parsePositiveIntId,
  normProjectKey,
  pathsOverlap,
  PENDING_MAIL_CLEANUP_FNS,
  PENDING_MAIL_FIND_FNS,
  PENDING_PRE_SEND_ROLLBACKS,
  parseMetaJsonSafe,
} from './executor-lease-identity.mjs';
import { hasActiveOverlappingMailLease, compensatePreSendTaskTx } from './executor-lease-store.mjs';
import { releaseRoomCleanupRow } from './executor-room-leases.mjs';
import { ACTIVE_PRE_SEND_TOKENS } from './executor-live-state.mjs';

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

export async function consumeCommittedTaskCleanups(db, {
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
