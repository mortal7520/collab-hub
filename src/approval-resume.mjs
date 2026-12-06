/**
 * CollabHub v3.2.0 — Runtime Resume Coordinator (`src/approval-resume.mjs`)
 *
 * Bridges `approval_requests.resume_payload_json` with the real runtime execution handlers
 * (`dispatchBackgroundTask`, `mergeWorktree`, `promoteInboxFile`, `dispatchUpgradeTask`)
 * without introducing circular ESM dependencies inside `src/approval-gates.mjs`.
 */
import { approveAndResume } from './approval-gates.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { dispatchUpgradeTask } from './evolution-api.mjs';
import { promoteInboxFile } from './workspace-room.mjs';
import { mergeWorktree } from './worktree.mjs';
import { runCliSession } from './cli-sessions.mjs';

export async function approveAndResumeWithRuntime(db, {
  approvalId,
  decidedBy = 'operator',
  note = '',
  allowAlreadyApproved = false,
  trustedPolicyToken,
} = {}, deps = {}) {
  return approveAndResume(db, {
    approvalId,
    decidedBy,
    note,
    allowAlreadyApproved,
    trustedPolicyToken,
  }, {
    task_dispatch: (payload, { approvalId: aid }) => payload.cliSession
      ? runCliSession(db, { ...payload.cliSession, approval_id: aid }, deps.cliSessions)
      : dispatchBackgroundTask(db, {
      ...payload,
      approvalId: aid,
    }, deps),
    worktree_merge: (payload, { approvalId: aid }) => mergeWorktree(db, {
      ...payload,
      confirmed: true,
      approvalId: aid,
    }),
    inbox_promote: (payload, { approvalId: aid }) => promoteInboxFile(db, {
      ...payload,
      confirmed: true,
      approvalId: aid,
    }),
    upgrade_dispatch: (payload, { approvalId: aid }) => dispatchUpgradeTask(db, {
      ...payload,
      approvalId: aid,
    }, deps),
  });
}
