import { readExecutorTask } from './executor-task-store.mjs';
import { evaluateBudget, evaluateBatchBudget } from './budget.mjs';
import {
  claimApprovalForExecutionTx,
  evaluateExecutionGates,
  finalizeApprovalExecutionTx,
  releaseClaimedApprovalTx,
} from './approval-gates.mjs';
import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { findRoomForProjectDir, claimRoomPath } from './workspace-room.mjs';
import { createDispatchLeases } from './executor-dispatch-leases.mjs';
import {
  waitInProcessOverlappingMailCleanups,
  findLiveInFlightPathOnlyMailCleanupTx,
  compensatePreSendTaskTx,
  insertPreSendLeaseCleanupsTx,
} from './executor-lease-store.mjs';
import { ACTIVE_PRE_SEND_TOKENS, ACTIVE_SEND_TOKENS } from './executor-live-state.mjs';
import {
  PENDING_PRE_SEND_ROLLBACKS,
  getPendingPreSendMap,
  extractReservationIds,
  parseMetaJsonSafe,
  classifyMailLeaseOutcome,
  MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS,
} from './executor-lease-identity.mjs';
import { assertFleetNotPaused } from './executor-fleet-state.mjs';
import { deliverDispatch } from './executor-dispatch-delivery.mjs';

export async function reserveAndDispatch(db, plan, deps) {
  const {
    batchId, parentTaskId, approvalId, intentId, upgradeItemId, upgradeWorktreeId,
    reservePaths, allowLeaseConflict, member, role, worktreePath, branchName,
    mailMessageId, safeTaskId, depList, appliedLessonIds, effectivePrompt, resolvedDir,
    channel, now, effectiveTitle, gateDescriptor, dispatchApprovalError, payloadHash,
    dispatchToken, metaObj,
  } = plan;
  const leases = createDispatchLeases(db, plan, deps);
  const { state, expClaimNote, releasePreSendLeases, releaseAndPersistTerminalLeases } = leases;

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
        cancelSnapshotRoomClaims = state.acquiredRoomClaims.slice();
        const cancelLeaseClass = (Array.isArray(reservePaths) && reservePaths.length > 0)
          ? classifyMailLeaseOutcome(state.leaseInfo, { reserveAttempted: state.mailReserveAttemptedInCall })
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
      return readExecutorTask(db, safeTaskId);
    }
  } finally {
    ACTIVE_PRE_SEND_TOKENS.delete(dispatchToken);
  }

  return deliverDispatch(db, plan, leases, deps);
}
