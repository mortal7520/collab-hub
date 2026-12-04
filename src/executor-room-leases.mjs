import { onDbTransactionSettled, parseTaskRow } from './db.mjs';
import { releaseRoomClaim } from './workspace-room.mjs';
import {
  legacyRoomClaimNote,
  allowedRoomClaimNotes,
  matchesTaskRoomClaimOwnership,
  roomCleanupId,
} from './executor-lease-identity.mjs';
import { TERMINAL_STATES } from './executor-task-store.mjs';

export function releaseRoomCleanupRow(db, cRow) {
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

export function releaseTaskRoomClaims(db, taskRow) {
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
