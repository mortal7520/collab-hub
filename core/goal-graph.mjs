import { sha256Hex } from './config.mjs';

// Reconstruct from receipts. References never copy drafts into a second store.
// Challenge is blind to production. Only synthesis consumes both branches.
function dependencies(stage, artifacts) {
  if (stage.startsWith('plan-')) return artifacts.filter(a => a.stage.startsWith('answer-') && !a.optional);
  if (stage.startsWith('answer-')) return [artifacts.findLast(a => a.stage.startsWith('plan-'))];
  if (stage === 'synthesize') return ['produce', 'challenge'].map(name => artifacts.find(a => a.stage === name));
  if (stage === 'repair') return [artifacts.at(-1)];
  return [];
}

function checkedDigest(step, inputs, prior) {
  if (!step.output) return null; // Preserve the original task or seal failure.
  if (inputs.some(a => !a?.valid) || (step.stage === 'repair' && prior?.check?.status !== 'revise')) {
    step.error_code = 'GOAL_INPUT_CHANGED';
    return null;
  }
  const digest = sha256Hex(step.output);
  const { check } = step;
  if (check && check.status !== 'unavailable' && check.sha256 !== digest) {
    step.error_code = 'CHECK_OUTPUT_CHANGED';
    return null;
  }
  return digest;
}

function recordIssue(issues, step, artifact, prior) {
  const { check } = step;
  if (!step.output) {
    issues.push({ artifact, reason: step.error_code || step.status || 'missing' });
    return;
  }
  if (!check) return;
  if (check.status === 'revise') {
    issues.push({ artifact, reason: 'revise', rules: check.failed });
  } else if (check.status !== 'passed') {
    issues.push({ artifact, reason: 'check_unavailable' });
  } else if (step.stage === 'repair') {
    const issue = issues.find(i => i.artifact === prior.id);
    if (issue) issue.resolved_by = artifact;
  }
}

export function contributionGraph(goal, steps, omitted) {
  const graph = { source: goal.fingerprint, artifacts: [], branches: [], issues: [] };
  for (const [index, step] of steps.entries()) {
    const { stage } = step;
    const id = step.task_id ?? 'supplied';
    const inputs = dependencies(stage, graph.artifacts);
    const sha256 = checkedDigest(step, inputs, steps[index - 1]);
    if (!sha256) step.output = null;
    const artifact = { id, stage, sha256, valid: Boolean(sha256),
      inputs: inputs.length ? inputs.map(a => a?.id ?? null) : ['goal'] };
    if (sha256 && stage === 'synthesize') {
      artifact.same_as = inputs.filter(a => a.sha256 === sha256).map(a => a.id);
    }
    graph.artifacts.push(artifact);
    recordIssue(graph.issues, step, id, inputs[0]);
    if (id === omitted && !sha256 && stage.startsWith('answer-')) {
      artifact.optional = true;
      graph.issues.at(-1).optional = true;
    }
    if (!goal.check && sha256 && (stage.startsWith('answer-') || ['produce','challenge'].includes(stage))) graph.branches.push(id);
  }
  return graph;
}

// Only the owner calls this rule. A client reading a goal cannot start any work.
export function nextContribution(graph, steps, checked) {
  if (graph.artifacts.some(a => !a.valid)) return null;
  const last = steps.at(-1);
  if (!last) return 'produce';
  if (checked) {
    if (last.check === undefined) return 'check';
    if (last.stage === 'repair') return null;
    return graph.issues.at(-1)?.reason === 'revise' ? 'repair' : null;
  }
  if (graph.branches.length === 1 && last.stage === 'produce') return 'challenge';
  if (graph.branches.length === 2 && last.stage === 'challenge') return 'synthesize';
  return null;
}
