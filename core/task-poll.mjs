import { inspectRequest } from './run-request.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { makeError, resolveRuntimeConfig, sha256Hex } from './config.mjs';
import { delegationReport, compositionReport } from './candidates.mjs';
import { inspectLocal, receiveLocal } from './delivery.mjs';
import { planningProgress, readTeamVersion } from './goal.mjs';
import { getTask } from './runtime.mjs';

function canWaitForDecision(task) {
  if (task.error_code || task.error_message || task.finished_at ||
      task.file_set_corrupt || task.constraints_corrupt || task.ci_round >= task.max_ci_rounds) return false;
  if (task.status === 'dispatched') return Boolean(task.remote_active && task.external_id);
  return !task.remote_active && (task.status === 'running' || task.status === 'created');
}

function readTask(db, taskId) {
  const task = getTask(db, taskId);
  if (!task) return null;
  const report = delegationReport(db, task);
  if (report) task.delegation = report;
  return task;
}

// Rebuild the work from authoritative receipts, including revisions. Never
// dispatch, expose prompts, or turn a worker verdict into release authority.
function workProgress(db, project, id) {
  const ref = inspectRequest(db, project, id);
  if (!ref) return null;
  const base = { id: 'goal:' + id, accepted: false, merge_ready: false };
  if (ref.phase && ref.phase !== 'assigned') {
    return { ...base, status: ref.phase, usable: 0, stop: ref.error_code || ref.team?.stop,
      ...planningProgress(db, project, ref.plan_id ?? ref.team?.request_id) };
  }
  const ids = ref.task_ids ?? [ref.task_id];
  const tasks = ids.map(key => readTask(db, key));
  const team = ref.team ?? tasks[0]?.delegation?.team;
  if (!team && !ref.phase) return null;
  if (!team?.request_id || !Array.isArray(team.turns) ||
      (!ref.phase && tasks[0]?.batch_id) ||
      tasks.some(t => !t || t.parent_id || t.base_ref !== team.base_sha ||
        JSON.stringify(t.delegation?.team) !== JSON.stringify(team))) {
    throw makeError('REQUEST_RECEIPT_INVALID', 'Inconsistent planning and implementation records.');
  }
  const branches = tasks.map(t => {
    const r = t.delegation;
    const current = r.revision ?? t;
    const review = r.revision ? current.review : r;
    return { task_id: t.id, member: t.member, status: current.status,
      revision: r.revision?.task_id, error: r.revision_error || (r.revision ? current.error : t.error_code),
      check_round: current.ci_round, review: review?.review_status,
      verdict: review?.recommendation, candidate: r.reviewed_candidate };
  });
  const usable = branches.filter(b => b.candidate).length;
  const active = branches.filter(b => ['running','finalizing','dispatched'].includes(b.status) || b.review === 'in_progress').length;
  const integration = compositionReport(db,tasks,branches);
  const status = integration?.cleanup_error ? 'cleanup_failed' : integration?.status === 'failed' ? 'integration_failed' : active || integration?.status === 'checking' ? 'working' : usable === branches.length ? 'reviewed' : usable ? 'partial' : 'incomplete';
  return { ...base, status, active, usable, ...(integration && {integration}), plan_id: team.request_id,
    steps: team.turns.map(s => ({ task_id: s.task_id, stage: s.stage })), branches };
}

function progress(db, project, id, handoff, cfg) {
  // One short read snapshot. Never hold it over an async wait.
  const outer = db.isTransaction;
  if (!outer) db.exec('BEGIN');
  try {
    const goal = readTeamVersion(db, project, id, handoff);
    const work = workProgress(db, project, id);
    if (goal && work) throw makeError('REQUEST_ID_CONFLICT', 'Separate goals and implementations share this ID.');
    if (goal && handoff) inspectLocal(db, cfg ?? resolveRuntimeConfig(), goal);
    return goal ?? { task: work };
  } finally {
    if (!outer) db.exec('ROLLBACK');
  }
}

export function collectGoal(db, taskId, project, check, cfg) {
  if (!taskId?.startsWith('goal:')) throw makeError('INVALID_GOAL', 'Collect one team goal by ID.');
  return receiveLocal(db, cfg, () => progress(db, project, taskId.slice(5), true, cfg), check);
}

export async function pollTask(db, taskId, { wait_ms, since, project_dir, handoff = false } = {}, cfg) {
  if (typeof handoff !== 'boolean' || (handoff && !taskId?.startsWith?.('goal:'))) {
    throw makeError('INVALID_GOAL', 'Handoff requires goal:<request_id>.');
  }
  if (wait_ms !== undefined && (!Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
    throw makeError('INVALID_WAIT_MS', 'wait_ms must be an integer from 0 to 25000');
  }
  if (since !== undefined && (typeof since !== 'string' || !/^[a-f0-9]{64}$/i.test(since))) {
    throw makeError('INVALID_SINCE', 'since must be a 64-digit hexadecimal SHA-256 revision');
  }
  const deadline = performance.now() + (wait_ms ?? 0);
  const previous = since?.toLowerCase();
  const team = typeof taskId === 'string' && taskId.startsWith('goal:');
  for (;;) {
    const task = team ? progress(db, project_dir, taskId.slice(5), handoff, cfg).task : readTask(db, taskId);
    if (!task || (wait_ms === undefined && since === undefined)) return { task };

    // A revision watches every field, even after completion. Initial waits only watch decisions.
    const pending = team ? task.active > 0 : canWaitForDecision(task);
    if (previous || performance.now() >= deadline || !pending) {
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
