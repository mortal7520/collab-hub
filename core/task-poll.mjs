import { inspectRequest } from './run-request.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { makeError, resolveRuntimeConfig, sha256Hex } from './config.mjs';
import { delegationReport, compositionReport } from './candidates.mjs';
import { inspectLocal } from './delivery.mjs';
import { planningProgress, readTeamVersion } from './goal.mjs';
import { getTask } from './runtime.mjs';

function canWaitForDecision(task) {
  if (task.error_code || task.error_message || task.finished_at ||
      task.file_set_corrupt || task.constraints_corrupt || task.ci_round >= task.max_ci_rounds) return false;
  if (task.status === 'dispatched') return Boolean(task.remote_active && task.external_id);
  return !task.remote_active && (task.status === 'running' || task.status === 'created');
}

function readTask(db, taskId, evidence) {
  const task = getTask(db, taskId);
  if (!task) return null;
  const report = delegationReport(db, task, evidence);
  if (report) task.delegation = report;
  return task;
}

// Rebuild the work from authoritative receipts, including revisions. Never
// dispatch, expose prompts, or turn a worker verdict into release authority.
function workProgress(db, project, id, handoff) {
  const ref = inspectRequest(db, project, id);
  if (!ref) return null;
  const base = { id: 'goal:' + id, accepted: false, merge_ready: false };
  if (ref.phase && ref.phase !== 'assigned') {
    const plan = planningProgress(db, project, ref.plan_id ?? ref.team?.request_id);
    const waiting = plan.active > 0;
    return { ...base, status: ref.phase, usable: 0, stop: ref.error_code || ref.team?.stop, ...plan,
      ...(handoff && { handoff: { work: waiting ? 'running' : 'incomplete', artifact: null,
        next: waiting ? 'wait' : 'inspect_original', delivery: 'no_receipt' } }) };
  }
  const ids = ref.task_ids ?? [ref.task_id];
  const evidence = handoff && ids.map(() => ({}));
  const tasks = ids.map((key,i) => readTask(db, key, evidence?.[i]));
  const team = ref.team ?? tasks[0]?.delegation?.team;
  if (!team && !ref.phase) return null;
  if (!team?.request_id || !Array.isArray(team.turns) ||
      (!ref.phase && tasks[0]?.batch_id) ||
      tasks.some(t => !t || t.parent_id || t.base_ref !== team.base_sha ||
        JSON.stringify(t.delegation?.team) !== JSON.stringify(team))) {
    throw makeError('REQUEST_RECEIPT_INVALID', 'Inconsistent planning and implementation records.');
  }
  const branches = tasks.map((t,i) => {
    const r = t.delegation;
    const current = r.revision ?? t;
    const review = r.revision ? current.review : r;
    if (handoff) {
      const item = evidence[i];
      if (!item.snapshot) item.task_id = current.id ?? current.task_id;
      if (t.remote_active || review?.pending_remote) item.remote = true;
      if (review?.error_code) item.review_error = review.error_code;
    }
    return { task_id: t.id, member: t.member, status: current.status,
      revision: r.revision?.task_id, error: r.revision_error || (r.revision ? current.error : t.error_code),
      check_round: current.ci_round, review: review?.review_status,
      verdict: review?.recommendation, candidate: r.reviewed_candidate };
  });
  const usable = branches.filter(b => b.candidate).length;
  const active = branches.filter(b => ['running','finalizing','dispatched'].includes(b.status) || b.review === 'in_progress').length;
  const integration = compositionReport(db,tasks,branches);
  const status = integration?.cleanup_error ? 'cleanup_failed' : integration?.status === 'failed' ? 'integration_failed' : active || integration?.status === 'checking' ? 'working' : usable === branches.length ? 'reviewed' : usable ? 'partial' : 'incomplete';
  const result = { ...base, status, active, usable, ...(integration && {integration}), plan_id: team.request_id,
    steps: team.turns.map(s => ({ task_id: s.task_id, stage: s.stage })), branches };
  if (handoff) {
    const plan = readTeamVersion(db, project, team.request_id, true)?.task.handoff;
    const linked = plan?.work === 'complete' && Array.isArray(plan.evidence) &&
      JSON.stringify(plan.evidence) === JSON.stringify(team.graph?.artifacts) &&
      JSON.stringify(result.steps) === JSON.stringify(plan.evidence.map(a => ({ task_id:a.id, stage:a.stage })));
    const uncertain = evidence.some(e => e.remote);
    const live = active || integration?.status === 'checking';
    const intact = evidence.every(e => e.snapshot);
    const reviewed = status === 'reviewed';
    result.handoff = {
      work: uncertain ? 'uncertain' : live ? 'running' : reviewed ? 'complete' : 'incomplete',
      evidence: linked ? plan.evidence : null,
      artifact: { status: reviewed ? 'reviewed' : intact ? 'checked' : 'incomplete', versions: evidence },
      next: uncertain || !linked ? 'inspect_original' : live ? 'wait' : reviewed ? 'inspect_version' :
        intact && !integration && !branches.some(b => b.verdict === 'BLOCK') ? 'resolve_review' : 'inspect_original',
      delivery: 'no_receipt',
    };
  }
  return result;
}

export function readProgress(db, project, id, handoff) {
  // One short read snapshot. Never hold it over an async wait.
  const outer = db.isTransaction;
  if (!outer) db.exec('BEGIN');
  try {
    const goal = readTeamVersion(db, project, id, handoff);
    const work = workProgress(db, project, id, handoff);
    if (goal && work) throw makeError('REQUEST_ID_CONFLICT', 'Separate goals and implementations share this ID.');
    if (goal && handoff) {
      goal.receipt = db.prepare('SELECT value_json FROM kv WHERE key=?').get('received:' + goal.key);
    }
    return goal ?? { task: work };
  } finally {
    if (!outer) db.exec('ROLLBACK');
  }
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
    const view = team ? readProgress(db, project_dir, taskId.slice(5), handoff) : null;
    if (view?.receipt) inspectLocal(cfg ?? resolveRuntimeConfig(), view);
    const task = team ? view.task : readTask(db, taskId);
    const blocked = task?.continuation?.status === 'blocked';
    const scheduled = task?.continuation && !blocked && !view?.receipt && !view?.pending;
    if (scheduled && task.handoff) task.handoff.next = 'wait';
    if (blocked && task.handoff?.next === 'wait') task.handoff.next = 'inspect_original';
    if (!task || (wait_ms === undefined && since === undefined)) return { task };

    // A revision watches every field, even after completion. Initial waits only watch decisions.
    const pending = team ? scheduled || (task.active > 0 && !blocked && !view.pending) : canWaitForDecision(task);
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
