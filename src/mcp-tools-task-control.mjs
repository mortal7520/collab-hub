import { normalizeRole } from './config.mjs';
import { parseTaskRow } from './db.mjs';
import { dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks, reconcileTask, recordNativeHandoff } from './executors.mjs';
import { listWorktrees } from './worktree.mjs';

export const taskControlTools = {
  async collab_dispatch(db, args) {
    if (args.turn_context !== undefined && !['create','resume'].includes(args.session_action)) {
      throw Object.assign(new Error('Turn context requires session_action create or resume'),{code:'INVALID_TURN_CONTEXT'});
    }
    if (args.session_action !== undefined) {
      const { runSessionClient } = await import('./session-client.mjs');
      return runSessionClient(db, { action: args.session_action, provider: args.member, project_dir: args.project_dir,
        session_id: args.session_id, prompt: args.prompt, turn_context: args.turn_context, review_packet: args.review_packet, runtime: args.runtime, surface: args.surface,
        request_id: args.request_id, approval_id: args.approval_id, intent: args.intent || 'review' }, 'dispatch');
    }
    return dispatchBackgroundTask(db, {
      taskId: args.task_id,
      batchId: args.batch_id,
      parentTaskId: args.parent_task_id,
      dependsOn: args.depends_on || [],
      autoInjectContext: Boolean(args.auto_inject_context),
      autoFallback: Boolean(args.auto_fallback),
      injectGuardrails: args.inject_guardrails !== false,
      injectGraphContext: Boolean(args.inject_graph_context),
      approvalId: args.approval_id || null,
      intentId: args.intent_id || null,
      missionId: args.mission_id || null,
      reservePaths: args.reserve_paths || [],
      allowLeaseConflict: Boolean(args.allow_lease_conflict),
      member: args.member,
      role: normalizeRole(args.role || 'researcher'),
      projectDir: args.project_dir,
      title: args.title,
      prompt: args.prompt,
      worktreePath: args.worktree_path,
      branchName: args.branch_name,
      mailMessageId: args.mail_message_id || null,
      waitSec: args.wait_sec || 0,
    });
  },
  collab_poll(db, args) {
    return pollBackgroundTask(db, args.task_id, { waitSec: args.wait_sec ?? 15 });
  },
  collab_poll_batch(db, args) {
    return pollBatchTasks(db, { batchId: args.batch_id, waitSec: args.wait_sec ?? 15 });
  },
  collab_task_reconcile(db, args) {
    return reconcileTask(db, {
      taskId: args.task_id,
      externalId: args.external_id || null,
      sessionId: args.session_id || null,
      state: args.state || null,
      resultText: args.result_text || null,
      note: args.note || null,
    });
  },
  collab_record_handoff(db, args) {
    return recordNativeHandoff(db, {
      taskId: args.task_id,
      batchId: args.batch_id,
      parentTaskId: args.parent_task_id,
      member: args.member,
      role: normalizeRole(args.role || 'implementer'),
      projectDir: args.project_dir,
      title: args.title,
      prompt: args.prompt || '',
      requestId: args.request_id,
      sessionId: args.session_id,
      mailMessageId: args.mail_message_id || null,
      state: args.state,
      worktreePath: args.worktree_path,
      branchName: args.branch_name,
      resultText: args.result_text ?? null,
      evidence: args.evidence ?? null,
      errorCode: args.error_code ?? null,
      errorMessage: args.error_message ?? null,
    });
  },
  collab_tasks(db, args) {
    if (args.task_id) {
      const row = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(args.task_id));
      const events = row ? db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 30').all(args.task_id) : [];
      return { task: row, events, live_logs: row ? getTaskLogs(args.task_id, db) : null };
    }
    const clauses = [];
    const params = [];
    if (args.batch_id) { clauses.push('batch_id = ?'); params.push(args.batch_id); }
    if (args.member) { clauses.push('member = ?'); params.push(args.member); }
    if (args.state) { clauses.push('state = ?'); params.push(args.state); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const lim = Math.max(1, Math.min(100, Number(args.limit) || 30));
    const rows = db.prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, lim).map(parseTaskRow);
    return { count: rows.length, tasks: rows, worktrees: listWorktrees(db, { state: 'active' }) };
  },
};
