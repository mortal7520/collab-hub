import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { makeError, sha256Hex } from './config.mjs';
import { kvGet, kvSetLossless, runInTx } from './db.mjs';
import { getTask, MAX_CI_ROUNDS } from './runtime.mjs';
import { assertCrossFamily } from '../adapters/review.mjs';
import { composeSnapshots, delegationRange } from '../adapters/vcs.mjs';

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

function candidate(db, task, r, evidence) {
  if (!matchesTask(task, r) || Object.hasOwn(r, 'revision_task_id')) return null;
  const version = { task_id: task.id, base_sha: task.base_ref, head_sha: r.head_sha };
  // Preserve an intact CI snapshot on a failed or missing review, without
  // adding it to reviewed candidates or composition inputs.
  if (evidence) evidence.snapshot = version;
  return reviewPassed(r) && independent(db, task, r) ? version : null;
}

function reviewPassed(r) {
  return !r.error_code && !r.error && !r.pending_remote &&
    r.review_status === 'executed' && r.executed === true && r.recommendation === 'PASS' &&
    r.verified_commit_author === true && r.diff_truncated === false && r.contains_author_transcript === false;
}

function revisedCandidate(db, parent, original, child, r, evidence) {
  if (!matchesTask(parent, original) || parent.parent_id || original.previous !== undefined ||
      original.revision_task_id !== child.id || child.parent_id !== parent.id ||
      parent.project_dir !== child.project_dir || parent.member !== child.member ||
      parent.base_ref !== child.base_ref || parent.file_set_json !== child.file_set_json ||
      r?.previous?.task_id !== parent.id || r.previous.branch_name !== parent.branch_name ||
      r.previous.base_sha !== parent.base_ref || r.previous.head_sha !== original.head_sha ||
      r.head_sha === original.head_sha) return null;
  return candidate(db, child, r, evidence);
}

export function delegationReport(db, task, evidence) {
  const report = kvGet(db, 'delegate:' + task.id);
  if (!report || typeof report !== 'object') return report;
  const view = { ...report, reviewed_candidate: null };
  if (task.parent_id) {
    const parent = getTask(db, task.parent_id);
    const original = kvGet(db, 'delegate:' + task.parent_id);
    view.reviewed_candidate = revisedCandidate(db, parent, original, task, report);
  } else if (!Object.hasOwn(report, 'revision_task_id')) {
    if (report.previous === undefined) view.reviewed_candidate = candidate(db, task, report, evidence);
  } else {
    const child = typeof report.revision_task_id === 'string' && getTask(db, report.revision_task_id);
    const r = child && kvGet(db, 'delegate:' + child.id);
    if (child?.parent_id !== task.id || r?.previous?.task_id !== task.id || r.previous.head_sha !== report.head_sha) {
      return { ...view, revision_error: 'REVISION_UNBOUND' };
    }
    view.revision = { task_id: child.id, status: child.status, ci_round: child.ci_round, error: child.error_code, review: r };
    if (evidence && child.remote_active) evidence.remote = true;
    view.reviewed_candidate = revisedCandidate(db, task, report, child, r, evidence);
  }
  return view;
}

// A repair uses one round in the parent and one in its child (maxCiRounds: 1).
// Count actual executions across that lineage, never infer a round from a new ID.
function checkBudget(task, chosen) {
  const originalRounds = task.ci_round;
  const revisionRounds = chosen.parent_id ? chosen.ci_round : 0;
  // Only the selected version would run again. Its local ceiling and the
  // total path ceiling must both have room for exactly one more execution.
  return originalRounds + revisionRounds + 1 <= MAX_CI_ROUNDS &&
    originalRounds <= task.max_ci_rounds && chosen.ci_round + 1 <= chosen.max_ci_rounds;
}

function loadInputs(db, tasks, dir) {
  const exhausted = [];
  const base = tasks[0].base_ref;
  const check = tasks[0].constraints.verify_cmd;
  const sandbox = tasks[0].constraints.sandbox_profile;
  const heads = tasks.map(original => {
    const task = getTask(db, original.id);
    const ref = delegationReport(db, task)?.reviewed_candidate;
    const chosen = ref && getTask(db, ref.task_id);
    if (!chosen || task.batch_id !== tasks[0].batch_id || chosen.base_ref !== base ||
        chosen.project_dir !== dir || chosen.constraints.verify_cmd !== check ||
        chosen.constraints.sandbox_profile !== sandbox || !check) {
      throw makeError('COMPOSITION_DRIFT','Candidate or check no longer matches.');
    }
    if (!checkBudget(task,chosen)) exhausted.push(chosen.id);
    delegationRange(dir, chosen, {sha:ref.head_sha}, chosen.file_set.flat(),
      kvGet(db,'delegate:' + chosen.id)?.previous);
    return ref;
  });
  return { inputs:{heads,check,sandbox}, exhausted };
}

function signature(inputs) {
  return sha256Hex(JSON.stringify(inputs));
}

export async function checkComposition(db, tasks, dir, runner) {
  const key = 'combined:' + tasks[0].batch_id;
  const heads = tasks.map(t => delegationReport(db,getTask(db,t.id))?.reviewed_candidate);
  const {verify_cmd:check,sandbox_profile:sandbox} = tasks[0].constraints;
  const binding = signature({heads,check,sandbox});
  const start = {binding, status:'checking'};
  const existing = runInTx(db, () => {
    const row = kvGet(db,key);
    if (row) return row;
    kvSetLossless(db,key,start);
  });
  // Unknown execution is inspection-only, including after an interrupted process.
  if (existing) return readComposition(existing,binding);
  let root, result;
  try {
    const {inputs,exhausted} = loadInputs(db,tasks,dir);
    if (binding !== signature(inputs)) throw makeError('COMPOSITION_DRIFT','Inputs changed.');
    root = fs.mkdtempSync(path.join(os.tmpdir(),'ch-compose-'));
    const {tree,verify,dir:cwd} = composeSnapshots(dir, inputs.heads, root);
    // The same verification may run at most twice along any path.
    if (exhausted.length) {
      result = {tree,status:'assembled',code:'MAX_CI_ROUNDS_EXCEEDED',exhausted};
    } else {
      const check = await runner(inputs.check, inputs.sandbox, cwd);
      verify();
      result = {tree,status:check.ok ? 'passed' : 'failed',code:check.code};
    }
    if (binding !== signature(loadInputs(db,tasks,dir).inputs)) throw makeError('COMPOSITION_DRIFT','Inputs changed.');
  } catch (err) {
    result = {status:'failed',code:err.code || 'COMPOSITION_FAILED'};
  } finally {
    try { if (root) fs.rmSync(root,{recursive:true,force:true,maxRetries:3}); }
    catch { result.cleanup_error = 'COMPOSITION_CLEANUP_FAILED'; }
  }
  runInTx(db, () => {
    const row = kvGet(db,key);
    if (row?.binding !== binding || row.status !== 'checking') throw makeError('COMPOSITION_DRIFT','Record changed.');
    kvSetLossless(db,key,{binding,...result,checksum:signature([binding,result])});
  });
  return result;
}

export function compositionReport(db, tasks, branches) {
  if (tasks.length < 2) return;
  const row = kvGet(db,'combined:' + tasks[0].batch_id);
  if (!row) return;
  const {verify_cmd:check,sandbox_profile:sandbox} = tasks[0].constraints;
  const heads = branches.map(b => b.candidate);
  if (tasks.some(t => t.constraints.verify_cmd !== check || t.constraints.sandbox_profile !== sandbox)) {
    return {status:'failed',code:'COMPOSITION_DRIFT'};
  }
  return readComposition(row,signature({heads,check,sandbox}));
}

function readComposition(row,expected) {
  const {binding,checksum,...result} = row;
  if (binding !== expected ||
      (result.status !== 'checking' && checksum !== signature([binding,result]))) {
    return {status:'failed',code:'COMPOSITION_DRIFT'};
  }
  return result;
}
