import { setTimeout as delay } from 'node:timers/promises';
import { makeError, sha256Hex } from './config.mjs';
import { kvGet } from './db.mjs';
import { getTask } from './runtime.mjs';

function canWaitForDecision(task) {
  if (task.error_code || task.error_message || task.finished_at ||
      task.file_set_corrupt || task.constraints_corrupt || task.ci_round >= task.max_ci_rounds) return false;
  if (task.status === 'dispatched') return Boolean(task.remote_active && task.external_id);
  return !task.remote_active && (task.status === 'running' || task.status === 'created');
}

function delegationReport(db, id) {
  const report = kvGet(db, 'delegate:' + id);
  if (!report?.revision_task_id) return report;
  const child = getTask(db, report.revision_task_id);
  const revision = child && kvGet(db, 'delegate:' + child.id);
  if (child?.parent_id !== id || revision?.previous?.task_id !== id ||
      revision.previous.head_sha !== report.head_sha) {
    return { ...report, revision_error: 'REVISION_UNBOUND' };
  }
  return { ...report, revision: {
    task_id: child.id, status: child.status, ci_round: child.ci_round, error: child.error_code, review: revision,
  } };
}

function readTask(db, taskId) {
  const task = getTask(db, taskId);
  if (!task) return null;
  const report = delegationReport(db, taskId);
  if (report) task.delegation = report;
  return task;
}

export async function pollTask(db, taskId, { wait_ms, since } = {}) {
  if (wait_ms !== undefined && (!Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
    throw makeError('INVALID_WAIT_MS', 'wait_ms must be an integer from 0 to 25000');
  }
  if (since !== undefined && (typeof since !== 'string' || !/^[a-f0-9]{64}$/i.test(since))) {
    throw makeError('INVALID_SINCE', 'since must be a 64-digit hexadecimal SHA-256 revision');
  }
  const deadline = performance.now() + (wait_ms ?? 0);
  const previous = since?.toLowerCase();
  for (;;) {
    const task = readTask(db, taskId);
    if (!task || (wait_ms === undefined && since === undefined)) return { task };

    // A revision watches every field, even after completion. Initial waits only watch decisions.
    if (previous || performance.now() >= deadline || !canWaitForDecision(task)) {
      const revision = sha256Hex(JSON.stringify(task));
      if (revision !== previous) return { task, revision };
      if (performance.now() >= deadline) {
        return { unchanged: true, task_id: taskId, status: task.status, revision };
      }
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(250, Math.ceil(remaining)));
  }
}
