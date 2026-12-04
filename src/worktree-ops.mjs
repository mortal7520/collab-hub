import {
  addWorktreeComment, enqueueMergeQueue, listMergeQueue, listWorktreeComments,
  processMergeQueue, removeMergeQueueItem, resolveWorktreeComment, validateMergeQueue,
} from './merge-queue.mjs';
import { assertStrictBoolean } from './room-ops.mjs';

export const worktreeCommentOps = {
  list: (db, taskId) => ({ comments: listWorktreeComments(db, taskId || null) }),
  add: (db, args, { author = args.author || 'reviewer' } = {}) => ({ comment: addWorktreeComment(db, {
    taskId: args.task_id, filePath: args.file_path, lineNo: args.line_no ?? null,
    side: args.side || 'new', author, body: args.body,
  }) }),
  resolve: (db, args) => ({ comment: resolveWorktreeComment(db, { commentId: args.comment_id, status: args.status || 'resolved' }) }),
};

export const mergeQueueOps = {
  list: (db) => ({ queue: listMergeQueue(db) }),
  enqueue: (db, args) => ({ item: enqueueMergeQueue(db, {
    taskId: args.task_id, priority: args.priority ?? 100, verifyPreset: args.verify_preset || 'auto',
  }) }),
  remove: (db, args) => removeMergeQueueItem(db, { taskId: args.task_id }),
  validate: (db) => validateMergeQueue(db),
  process(db, args) {
    assertStrictBoolean(args.confirmed);
    return processMergeQueue(db, {
      confirmed: args.confirmed === true, requireVerified: Boolean(args.require_verified),
      cleanup: args.cleanup !== false, stopOnFailure: args.stop_on_failure !== false, approvalIds: args.approval_ids || null,
    });
  },
};
