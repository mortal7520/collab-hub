import { canonicalGoJson, sha256Hex } from './executor-drivers.mjs';

export function computeWorkflowPlanDigest(projectDir, steps) {
  return sha256Hex(canonicalGoJson({ project_dir: projectDir, steps }));
}

export function buildWorkflowDispatch(step, attempt) {
  return {
    member: step.member,
    role: step.role,
    title: step.title,
    prompt: step.prompt,
    reservePaths: step.reservePaths,
    worktreePath: step.worktreePath,
    branchName: step.branchName,
    injectGuardrails: step.injectGuardrails,
    ...attempt,
    autoInjectContext: Boolean(step.autoInjectContext) && attempt.dependsOn.length > 0,
    waitSec: 0,
  };
}
