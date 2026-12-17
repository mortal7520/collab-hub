import { sha256Hex } from './config.mjs';

// Reconstruct from receipts. References never copy drafts into a second store.
// Challenge is blind to production. Only synthesis consumes both branches.
function parents(stage, prior) {
  if (stage === 'synthesize') return ['produce', 'challenge'];
  if (stage === 'repair') return [prior?.stage];
  return [];
}

export function contributionGraph(goal, steps) {
  const artifacts = [];
  const issues = [];
  const branches = [];
  for (const step of steps) {
    const { stage, task_id: task, check } = step;
    const prior = steps[artifacts.length - 1];
    const inputs = parents(stage, prior).map(name => artifacts.find(a => a.stage === name));
    const id = task ?? 'supplied';
    const failedInput = inputs.some(a => !a?.valid) ||
      (stage === 'repair' && prior?.check?.status !== 'revise');
    const sha256 = step.output ? sha256Hex(step.output) : null;
    const staleCheck = step.output && check && check.status !== 'unavailable' && check.sha256 !== sha256;
    if (failedInput || staleCheck) {
      step.output = null;
      step.error_code = failedInput ? 'GOAL_INPUT_CHANGED' : 'CHECK_OUTPUT_CHANGED';
    }
    const valid = Boolean(step.output);
    const artifact = { id, stage, sha256: valid ? sha256 : null, valid,
      inputs: inputs.length ? inputs.map(a => a?.id ?? null) : ['goal'] };
    if (valid && stage === 'synthesize') {
      artifact.same_as = inputs.filter(a => a.sha256 === sha256).map(a => a.id);
    }
    artifacts.push(artifact);
    if (!valid) {
      issues.push({ artifact:id, reason:step.error_code || step.status || 'missing' });
    } else if (check?.status === 'revise') {
      issues.push({ artifact:id, reason:'revise', rules:check.failed });
    } else if (check && check.status !== 'passed') {
      issues.push({ artifact:id, reason:'check_unavailable' });
    } else if (stage === 'produce' || stage === 'challenge') {
      branches.push(id);
    }
  }
  const last = steps.at(-1);
  if (last?.stage === 'repair' && last.output && last.check?.status === 'passed') {
    const prior = issues.find(i => i.reason === 'revise');
    if (prior) prior.resolved_by = last.task_id;
  }
  return { source:goal.fingerprint, artifacts, branches, issues };
}

// Only the owner calls this rule. A client reading a goal cannot start any work.
export function nextContribution(graph, steps, checked) {
  if (graph.artifacts.some(a => !a.valid)) return null;
  const last = steps.at(-1);
  if (!last) return 'produce';
  if (checked) {
    if (last.check === undefined) return 'check';
    if (last.stage === 'repair') return null;
    return graph.issues.some(i => i.reason === 'revise' && !i.resolved_by) ? 'repair' : null;
  }
  if (graph.branches.length === 1 && last.stage === 'produce') return 'challenge';
  if (graph.branches.length === 2 && last.stage === 'challenge') return 'synthesize';
  return null;
}
