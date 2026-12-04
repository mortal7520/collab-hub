import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { findRoomForProjectDir, claimRoomPath } from './workspace-room.mjs';
import { waitInProcessOverlappingMailCleanups } from './executor-lease-store.mjs';
import { extractReservationIds, classifyMailLeaseOutcome, MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS } from './executor-lease-identity.mjs';

export async function acquireDispatchResources(db, plan, deps, { state, expClaimNote }) {
  const { reservePaths, safeTaskId, dispatchToken, resolvedDir, member } = plan;
  const { allowLeaseConflict, batchId, metaObj } = plan;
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
      state.mailReserveAttemptedInCall = true;
      const reserveFn = deps.reserveMailPaths || reserveMailPaths;
      state.leaseInfo = await reserveFn({
        projectDir: resolvedDir.windows,
        member,
        paths: reservePaths,
        reason: `CollabHub task ${safeTaskId} #${dispatchToken}`,
      });
      state.mailReservationIds = extractReservationIds(state.leaseInfo);
    }
  } else {
    proceedWithLeases = Boolean(
      db.prepare("SELECT 1 FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").get(safeTaskId, dispatchToken),
    );
    if (proceedWithLeases) {
      state.leaseInfo = { skipped: true, provider: mailSlot.provider, has_conflicts: false };
      state.mailReservationIds = [];
    }
  }
  if (proceedWithLeases) {
    if (state.leaseInfo?.has_conflicts && !allowLeaseConflict) {
      const conflicts = state.leaseInfo.conflicts;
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
          state.acquiredRoomClaims.push({ room_id: room.room_id, claim_id: clm.claim_id, owner_agent: member, task_scope: clm.task_scope });
        } catch (roomErr) {
          if (!allowLeaseConflict) throw roomErr;
        }
      }
    }
    metaObj.mail_lease = state.leaseInfo;
    if (state.acquiredRoomClaims.length > 0) metaObj.room_claims = state.acquiredRoomClaims;
  }
}

export function describeCancelledMailLease(plan, deps, state) {
  const { reservePaths, resolvedDir, member } = plan;
  const cancelLeaseClass = (Array.isArray(reservePaths) && reservePaths.length > 0)
    ? classifyMailLeaseOutcome(state.leaseInfo, { reserveAttempted: state.mailReserveAttemptedInCall })
    : { kind: 'not_synced', resIds: [] };
  return (cancelLeaseClass.kind !== 'not_synced' && cancelLeaseClass.kind !== 'confirmed_zero')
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
}
