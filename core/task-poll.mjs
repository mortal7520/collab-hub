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
    const task = getTask(db, taskId);
    if (!task) return { task };
    const report = kvGet(db, 'delegate:' + taskId);
    if (report) task.delegation = report;
    if (wait_ms === undefined && since === undefined) return { task };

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
