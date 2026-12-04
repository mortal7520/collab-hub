import { sendJsonResult, sendJsonResultAsync } from './http-json-result.mjs';
import { releaseMailPaths } from './mail-sync.mjs';
import { dispatchWorktreeRework } from './merge-queue.mjs';
import { mergeQueueOps, worktreeCommentOps } from './worktree-ops.mjs';
import { approvalRequiredBody } from './http-json-result.mjs';
import { cleanupWorktree, mergeWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardWorktreesRoutes(db, { sendJson, dispatchDeps }) {
  return {
    "GET /api/worktrees/comments": function getWorktreesComments(req, res, url) {
      sendJsonResult(res, sendJson, () => worktreeCommentOps.list(db, url.searchParams.get('task_id')));
    },

    "POST /api/worktrees/comments/add": async function postWorktreesCommentsAdd(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => worktreeCommentOps.add(db, parsed));
    },

    "POST /api/worktrees/comments/resolve": async function postWorktreesCommentsResolve(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => worktreeCommentOps.resolve(db, parsed));
    },

    "POST /api/worktrees/rework": async function postWorktreesRework(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const result = await dispatchWorktreeRework(db, {
          taskId: parsed.task_id,
          member: parsed.member || null,
          extraNote: parsed.extra_note || '',
          asyncRun: parsed.async !== false,
        }, dispatchDeps);
        sendJson(res, 202, result);
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "GET /api/merge-queue": function getMergeQueue(req, res) {
      sendJson(res, 200, mergeQueueOps.list(db));
    },

    "POST /api/merge-queue/enqueue": async function postMergeQueueEnqueue(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => mergeQueueOps.enqueue(db, parsed));
    },

    "POST /api/merge-queue/remove": async function postMergeQueueRemove(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => mergeQueueOps.remove(db, parsed));
    },

    "POST /api/merge-queue/validate": async function postMergeQueueValidate(req, res) {
      await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => mergeQueueOps.validate(db));
    },

    "POST /api/merge-queue/process": async function postMergeQueueProcess(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => mergeQueueOps.process(db, parsed));
    },

    "POST /api/worktrees/review": async function postWorktreesReview(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => reviewWorktree(db, { taskId: parsed.task_id, maxDiffChars: 16000 }));
    },

    "POST /api/worktrees/verify": async function postWorktreesVerify(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => verifyWorktree(db, { taskId: parsed.task_id, preset: parsed.preset || 'auto', timeoutSec: parsed.timeout_sec || 90 }));
    },

    "POST /api/worktrees/merge": async function postWorktreesMerge(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(parsed.task_id);
        const merged = mergeWorktree(db, {
          taskId: parsed.task_id,
          confirmed: parsed.confirmed === true,
          cleanup: parsed.cleanup !== false,
          requireVerified: Boolean(parsed.require_verified),
          approvalId: parsed.approval_id || null,
        });
        if (wtBefore) await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }).catch(() => {});
        sendJson(res, 200, merged);
      } catch (err) {
        if (err?.code === 'APPROVAL_REQUIRED') {
          sendJson(res, 202, approvalRequiredBody(err));
        } else {
          sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
        }
      }
    },

    "POST /api/worktrees/cleanup": async function postWorktreesCleanup(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(parsed.task_id);
        const cleaned = cleanupWorktree(db, { taskId: parsed.task_id, force: Boolean(parsed.force), deleteBranch: Boolean(parsed.delete_branch) });
        if (wtBefore) await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }).catch(() => {});
        sendJson(res, 200, cleaned);
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },
  };
}
