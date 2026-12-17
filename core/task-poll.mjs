import { inspectRequest } from './run-request.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { makeError, sha256Hex } from './config.mjs';
import { kvGet } from './db.mjs';
import { teamProgress } from './goal.mjs';
import { assertCrossFamily } from '../adapters/review.mjs';
import { getTask } from './runtime.mjs';

function canWaitForDecision(task) {
  if (task.error_code || task.error_message || task.finished_at ||
      task.file_set_corrupt || task.constraints_corrupt || task.ci_round >= task.max_ci_rounds) return false;
  if (task.status === 'dispatched') return Boolean(task.remote_active && task.external_id);
  return !task.remote_active && (task.status === 'running' || task.status === 'created');
}

// A historical pointer to the reviewed object. No branch lookup or merge authority.
function snapshotMatches(task, r) {
  const full = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!full.test(task.base_ref) || !full.test(r.head_sha) || task.base_ref === r.head_sha) return false;
  if (task.steps.some(s => s.status === 'running' || s.status === 'dispatched')) return false;
  const output = key => task.steps.find(s =>
    s.step_key === key + ':r' + task.ci_round && s.status === 'completed')?.output;
  const snap = output('snapshot');
  return output('ci')?.ok === true && snap?.ok === true &&
    snap.sha === r.head_sha && snap.branch === task.branch_name;
}

function matchesTask(t, r) {
  return t?.status === 'completed' && !t.error_code && !t.error_message && !t.remote_active &&
    !t.file_set_corrupt && !t.constraints_corrupt && t.ci_round > 0 && t.branch_name &&
    r?.task_id === t.id && !r.revision_error && r.base_sha === t.base_ref &&
    (r.team === undefined || r.team?.base_sha === t.base_ref) && snapshotMatches(t, r);
}

function independent(db, task, r) {
  if (r.author_source !== 'task_db' || r.author !== task.member || typeof r.reviewer !== 'string') return false;
  const family = id => db.prepare('SELECT family FROM agents WHERE id=?').get(id)?.family;
  if (family(r.author) !== r.author_family || family(r.reviewer) !== r.reviewer_family) return false;
  try { return assertCrossFamily(r.author_family, r.reviewer_family); } catch { return false; }
}

function candidate(db, task, r) {
  if (!matchesTask(task, r) || Object.hasOwn(r, 'revision_task_id') || r.error_code || r.error ||
      r.pending_remote || r.review_status !== 'executed' || r.executed !== true ||
      r.recommendation !== 'PASS' || r.verified_commit_author !== true ||
      r.diff_truncated !== false || r.contains_author_transcript !== false || !independent(db, task, r)) return null;
  return { task_id: task.id, base_sha: task.base_ref, head_sha: r.head_sha };
}

function revisedCandidate(db, parent, original, child, r) {
  if (!matchesTask(parent, original) || parent.parent_id || original.previous !== undefined ||
      original.revision_task_id !== child.id || child.parent_id !== parent.id ||
      parent.project_dir !== child.project_dir || parent.member !== child.member ||
      parent.base_ref !== child.base_ref || parent.file_set_json !== child.file_set_json ||
      r?.previous?.task_id !== parent.id || r.previous.branch_name !== parent.branch_name ||
      r.previous.base_sha !== parent.base_ref || r.previous.head_sha !== original.head_sha ||
      r.head_sha === original.head_sha) return null;
  return candidate(db, child, r);
}

function delegationReport(db, task) {
  const report = kvGet(db, 'delegate:' + task.id);
  if (!report || typeof report !== 'object') return report;
  const view = { ...report, reviewed_candidate: null };
  if (task.parent_id) {
    const parent = getTask(db, task.parent_id);
    const original = kvGet(db, 'delegate:' + task.parent_id);
    view.reviewed_candidate = revisedCandidate(db, parent, original, task, report);
  } else if (!Object.hasOwn(report, 'revision_task_id')) {
    if (report.previous === undefined) view.reviewed_candidate = candidate(db, task, report);
  } else {
    const child = typeof report.revision_task_id === 'string' && getTask(db, report.revision_task_id);
    const r = child && kvGet(db, 'delegate:' + child.id);
    if (child?.parent_id !== task.id || r?.previous?.task_id !== task.id || r.previous.head_sha !== report.head_sha) {
      return { ...view, revision_error: 'REVISION_UNBOUND' };
    }
    view.revision = { task_id: child.id, status: child.status, ci_round: child.ci_round, error: child.error_code, review: r };
    view.reviewed_candidate = revisedCandidate(db, task, report, child, r);
  }
  return view;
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
    return { ...base, status: ref.phase, active: 0, usable: 0, stop: ref.error_code || ref.team?.stop };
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
  const status = active ? 'working' : usable === branches.length ? 'reviewed' : usable ? 'partial' : 'incomplete';
  return { ...base, status, active, usable, plan_id: team.request_id,
    steps: team.turns.map(s => ({ task_id: s.task_id, stage: s.stage })), branches };
}

async function progress(db, project, id) {
  const goal = await teamProgress(db, project, id);
  // One short read snapshot. Never hold it over an async wait.
  const outer = db.isTransaction;
  if (!outer) db.exec('BEGIN');
  try {
    const work = workProgress(db, project, id);
    if (goal && work) throw makeError('REQUEST_ID_CONFLICT', 'Separate goals and implementations share this ID.');
    return goal ?? work;
  } finally {
    if (!outer) db.exec('ROLLBACK');
  }
}

export async function pollTask(db, taskId, { wait_ms, since, project_dir } = {}) {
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
    const task = team ? await progress(db, project_dir, taskId.slice(5)) : readTask(db, taskId);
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
