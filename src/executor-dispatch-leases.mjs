import { randomUUID } from 'node:crypto';
import { isProcessAlive, onDbTransactionSettled } from './db.mjs';
import { findMailReservationsByToken, releaseMailPaths } from './mail-sync.mjs';
import { releaseRoomClaim } from './workspace-room.mjs';
import {
  expectedRoomClaimNote,
  classifyMailLeaseOutcome,
  MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS,
  parsePositiveIntId,
  IN_FLIGHT_MAIL_CLEANUPS,
  PENDING_MAIL_CLEANUP_FNS,
  PENDING_MAIL_FIND_FNS,
} from './executor-lease-identity.mjs';
import { hasActiveOverlappingMailLease } from './executor-lease-store.mjs';
import { consumeCommittedTaskCleanups } from './executor-lease-recovery.mjs';
import { trackBackgroundPromise } from './executor-live-state.mjs';

export function createDispatchLeases(db, plan, deps) {
  const { reservePaths, member, safeTaskId, resolvedDir, dispatchToken } = plan;
  const state = { mailReserveAttemptedInCall: false, leaseInfo: null, mailReservationIds: [], acquiredRoomClaims: [] };
  const expClaimNote = expectedRoomClaimNote(safeTaskId, dispatchToken);
  const releasePreSendLeases = async () => {
    let pendingMailLease = null;
    const leaseClass = (Array.isArray(reservePaths) && reservePaths.length > 0)
      ? classifyMailLeaseOutcome(state.leaseInfo, { reserveAttempted: state.mailReserveAttemptedInCall })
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
    state.leaseInfo = null;
    const unreleasedRoomClaims = [];
    for (const prev of state.acquiredRoomClaims) {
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
    state.acquiredRoomClaims = [];
    return { unreleasedRoomClaims, pendingMailLease };
  };
  const terminalLeaseContext = () => ({
    projectDir: resolvedDir.windows,
    reservePaths,
    mailLeaseInfo: state.leaseInfo,
    mailReserveAttempted: state.mailReserveAttemptedInCall,
    roomClaims: state.acquiredRoomClaims,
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
    state.leaseInfo = null;
    state.acquiredRoomClaims = [];
  };

  return { state, expClaimNote, releasePreSendLeases, terminalLeaseContext, releaseAndPersistTerminalLeases };
}
