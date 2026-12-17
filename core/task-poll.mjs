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

function planningView(db, project, ref, handoff) {
  const plan = planningProgress(db, project, ref.plan_id ?? ref.team?.request_id);
  const waiting = plan.active > 0;
  const view = { status: ref.phase, usable: 0, stop: ref.error_code || ref.team?.stop, ...plan };
  if (handoff) view.handoff = { work: waiting ? 'running' : 'incomplete', artifact: null,
    next: waiting ? 'wait' : 'inspect_original', delivery: 'no_receipt' };
  return view;
}

function matchesPlan(team, tasks) {
  if (!team?.request_id || !Array.isArray(team.turns)) return false;
  const serialized = JSON.stringify(team);
  return tasks.every(t => t && !t.parent_id && t.base_ref === team.base_sha &&
    JSON.stringify(t.delegation?.team) === serialized);
}

function boundTeam(ref, tasks) {
  const team = ref.team ?? tasks[0]?.delegation?.team;
  if (!team && !ref.phase) return null;
  if ((!ref.phase && tasks[0]?.batch_id) || !matchesPlan(team, tasks)) {
    throw makeError('REQUEST_RECEIPT_INVALID', 'Inconsistent planning and implementation records.');
  }
  return team;
}

function describeVersion(item, task, current, review) {
  if (!item.snapshot) item.task_id = current.id ?? current.task_id;
  if (task.remote_active || review?.pending_remote) item.remote = true;
  if (review?.error_code) item.review_error = review.error_code;
}

function branchView(t, item) {
  const r = t.delegation;
  const current = r.revision ?? t;
  const review = r.revision ? current.review : r;
  if (item) describeVersion(item, t, current, review);
  return { task_id: t.id, member: t.member, status: current.status,
    revision: r.revision?.task_id, error: r.revision_error || (r.revision ? current.error : t.error_code),
    check_round: current.ci_round, review: review?.review_status,
    verdict: review?.recommendation, candidate: r.reviewed_candidate };
}

function progressStatus(integration, live, usable, total) {
  if (integration?.cleanup_error) return 'cleanup_failed';
  if (integration?.status === 'failed') return 'integration_failed';
  if (live) return 'working';
  if (usable === total) return 'reviewed';
  return usable ? 'partial' : 'incomplete';
}

function planningEvidence(db, project, team, steps) {
  const plan = readTeamVersion(db, project, team.request_id, true)?.task.handoff;
  if (plan?.work !== 'complete' || !Array.isArray(plan.evidence) ||
      JSON.stringify(plan.evidence) !== JSON.stringify(team.graph?.artifacts)) return null;
  const source = plan.evidence.map(a => ({ task_id: a.id, stage: a.stage }));
  return JSON.stringify(steps) === JSON.stringify(source) ? plan.evidence : null;
}

function nextAction(work, evidence, artifact, result) {
  if (!evidence || work === 'uncertain') return 'inspect_original';
  if (work === 'running') return 'wait';
  if (work === 'complete') return 'inspect_version';
  if (artifact.status === 'checked' && !result.integration &&
      !result.branches.some(b => b.verdict === 'BLOCK')) return 'resolve_review';
  return 'inspect_original';
}

function versionHandoff(result, live, versions, evidence) {
  const reviewed = result.status === 'reviewed';
  const work = versions.some(v => v.remote) ? 'uncertain' :
    live ? 'running' : reviewed ? 'complete' : 'incomplete';
  const status = reviewed ? 'reviewed' : versions.every(v => v.snapshot) ? 'checked' : 'incomplete';
  const artifact = { status, versions };
  return { work, evidence, artifact, next: nextAction(work, evidence, artifact, result), delivery: 'no_receipt' };
}

function implementationView(db, project, ref, handoff) {
  const ids = ref.task_ids ?? [ref.task_id];
  const versions = handoff ? ids.map(() => ({})) : [];
  const tasks = ids.map((key,i) => readTask(db, key, versions[i]));
  const team = boundTeam(ref, tasks);
  if (!team) return null;
  const branches = tasks.map((t,i) => branchView(t, versions[i]));
  const usable = branches.filter(b => b.candidate).length;
  const active = branches.filter(b => ['running','finalizing','dispatched'].includes(b.status) || b.review === 'in_progress').length;
  const integration = compositionReport(db,tasks,branches);
  const live = active || integration?.status === 'checking';
  const status = progressStatus(integration, live, usable, branches.length);
  const result = { status, active, usable, ...(integration && {integration}), plan_id: team.request_id,
    steps: team.turns.map(s => ({ task_id: s.task_id, stage: s.stage })), branches };
  if (handoff) result.handoff = versionHandoff(result, live, versions, planningEvidence(db, project, team, result.steps));
  return result;
}

// Never dispatch, expose prompts or turn a worker verdict into release authority.
function workProgress(db, project, id, handoff) {
  const ref = inspectRequest(db, project, id);
  if (!ref) return null;
  const view = ref.phase && ref.phase !== 'assigned'
    ? planningView(db, project, ref, handoff) : implementationView(db, project, ref, handoff);
  return view && { id: 'goal:' + id, accepted: false, merge_ready: false, ...view };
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

function validateWait(wait_ms, since) {
  if (wait_ms !== undefined && (!Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > 25000)) {
    throw makeError('INVALID_WAIT_MS', 'wait_ms must be an integer from 0 to 25000');
  }
  if (since !== undefined && (typeof since !== 'string' || !/^[a-f0-9]{64}$/i.test(since))) {
    throw makeError('INVALID_SINCE', 'since must be a 64-digit hexadecimal SHA-256 revision');
  }
}

function pendingWork(view) {
  const task = view.task;
  if (task.continuation?.status === 'blocked') {
    if (task.handoff?.next === 'wait') task.handoff.next = 'inspect_original';
    return false;
  }
  if (task.continuation && !view.receipt && !view.pending) {
    if (task.handoff) task.handoff.next = 'wait';
    return true;
  }
  return task.active > 0;
}

function decisionReader(db, id, project, handoff, cfg) {
  const team = typeof id === 'string' && id.startsWith('goal:');
  if (typeof handoff !== 'boolean' || (handoff && !team)) {
    throw makeError('INVALID_GOAL', 'Handoff requires goal:<request_id>.');
  }
  if (!team) return () => {
    const task = readTask(db, id);
    return { task, pending: task && canWaitForDecision(task) };
  };
  return () => {
    const view = readProgress(db, project, id.slice(5), handoff);
    if (view.receipt) inspectLocal(cfg ?? resolveRuntimeConfig(), view);
    return { task: view.task, pending: view.task && pendingWork(view) };
  };
}

export async function pollTask(db, taskId, { wait_ms, since, project_dir, handoff = false } = {}, cfg) {
  const read = decisionReader(db, taskId, project_dir, handoff, cfg);
  validateWait(wait_ms, since);
  const deadline = performance.now() + (wait_ms ?? 0);
  const previous = since?.toLowerCase();
  if (wait_ms === undefined && since === undefined) return { task: read().task };
  for (;;) {
    const { task, pending } = read();
    if (!task) return { task };

    // A revision watches every field, even after completion. Initial waits only watch decisions.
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
