import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { makeError, resolveRuntimeConfig } from './config.mjs';
import { runProcess } from './proc.mjs';
import { attachTaskWorktree, createTask, executeTask, planExecution } from './runtime.mjs';
import { unwrapWinNpmShim } from '../drivers/cli.mjs';
import { acquireMailFileLease, checkMailHubAvailable, releaseMailFileLease } from '../adapters/mail.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { createWorktree, isGitRepo, previewMergeWithWeave, removeWorktree } from '../adapters/vcs.mjs';

const UNSAFE_SHELL_META_RE = /[|&;<>`$\r\n]/;

function parseSafeVerifyCmd(verifyCmd) {
  if (!verifyCmd) return null;
  if (Array.isArray(verifyCmd)) {
    const parts = verifyCmd.map((s) => String(s || '').trim()).filter(Boolean);
    if (!parts.length) return null;
    return { exe: parts[0], args: parts.slice(1) };
  }
  const raw = String(verifyCmd).trim();
  if (!raw) return null;
  if (UNSAFE_SHELL_META_RE.test(raw)) {
    throw makeError('UNSAFE_VERIFY_CMD', 'verify_cmd must be a simple shell-free command without pipes, redirects, or command chaining');
  }
  const tokens = raw.match(/(?:"[^"]*"|'[^']*'|\S+)/g)?.map((t) => t.replace(/^["']|["']$/g, '')) || [];
  if (!tokens.length) return null;
  return { exe: tokens[0], args: tokens.slice(1) };
}

function buildVerifyCiRunner(verifyCmd) {
  const parsed = parseSafeVerifyCmd(verifyCmd);
  if (!parsed) return null;
  return async (task, round) => {
    const cwd = task.worktree_path || task.project_dir;
    const w = unwrapWinNpmShim(parsed.exe, parsed.args);
    const res = await runProcess(w.exe, w.args, { cwd, stepMs: 120000, totalMs: 150000, heartbeatMs: 60000 });
    const summary = String(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(-320);
    return { ok: res.code === 0, round, code: res.code, summary };
  };
}

/**
 * P0-3 REAL production orchestration:
 * - Actually creates git worktrees for `implement` tasks & disjoint parallel workers
 * - Actually acquires and releases `mcp-agent-mail` file leases in `try/finally`
 * - Actually spawns & tracks all disjoint parallel workers under a shared `batch_id`
 * - Actually runs `verify_cmd` CI rounds (capped at MAX_CI_ROUNDS = 2)
 */
export async function runOrchestratedTask(db, {
  prompt = '', title = '', member = 'auto', role = 'implementer', intent = 'implement',
  projectDir = null, fileSets = [], requiredCapabilities = [], maxCiRounds = 2,
  execute = false, useWorktree = null, verifyCmd = null, approvalId = null,
  dryRun = false, allowFailover = null, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(projectDir || cfg.workspaceRoot);
  const mail = Array.isArray(fileSets) && fileSets.length >= 2 ? await checkMailHubAvailable(cfg) : { ok: true };
  const plan = planExecution(db, { prompt, member, role, intent, fileSets, requiredCapabilities, leasesAvailable: mail.ok });
  const ciRunner = buildVerifyCiRunner(verifyCmd);
  const wantWorktree = useWorktree !== null ? Boolean(useWorktree) : (intent === 'implement' && isGitRepo(dir));
  const isPinned = Boolean(member && member !== 'auto');

  if (plan.mode === 'parallel_disjoint') {
    const batchId = `b_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const created = plan.workers.map((w) => createTask(db, {
      title: title ? `${title} [${w.index + 1}/${plan.workers.length}]` : '',
      prompt, member: w.member, role, intent, projectDir: dir,
      fileSets: [w.files], requiredCapabilities, batchId, maxCiRounds, pinned: false,
    }));
    if (!execute) return { plan, batch_id: batchId, tasks: created, task: created[0] };

    const settled = await Promise.all(created.map(async (t, idx) => {
      const workerFiles = plan.workers[idx].files || [];
      let lease = { ok: false, skipped: true };
      if (wantWorktree && isGitRepo(dir)) {
        const wt = createWorktree(dir, { taskId: t.id, member: t.member, cfg });
        attachTaskWorktree(db, t.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
      }
      try {
        if (workerFiles.length) lease = await acquireMailFileLease(cfg, { projectDir: dir, paths: workerFiles, agentName: `CollabHub-${t.id}` });
        const done = await executeTask(db, t.id, { intent, approvalId, dryRun, ciRunner, testExecutor, cfg, allowFailover: allowFailover ?? true });
        return { ...done, lease_acquired: Boolean(lease.ok) };
      } finally {
        if (lease.ok) await releaseMailFileLease(cfg, { projectDir: dir, paths: workerFiles, agentName: `CollabHub-${t.id}` }).catch(() => {});
      }
    }));
    return { plan, batch_id: batchId, tasks: settled, task: settled[0] };
  }

  const flatFiles = fileSets.flat().filter(Boolean);
  const task = createTask(db, {
    title, prompt, member: isPinned ? member : plan.workers[0].member, role, intent,
    projectDir: dir, fileSets, requiredCapabilities, maxCiRounds, pinned: isPinned,
  });
  if (!execute) return { plan, task };

  if (wantWorktree && isGitRepo(dir)) {
    const wt = createWorktree(dir, { taskId: task.id, member: task.member, cfg });
    attachTaskWorktree(db, task.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
  }
  let lease = { ok: false, skipped: true };
  try {
    if (flatFiles.length) lease = await acquireMailFileLease(cfg, { projectDir: dir, paths: flatFiles, agentName: `CollabHub-${task.id}` });
    const done = await executeTask(db, task.id, { intent, approvalId, dryRun, ciRunner, testExecutor, cfg, allowFailover });
    return { plan, task: done, lease_acquired: Boolean(lease.ok) };
  } finally {
    if (lease.ok) await releaseMailFileLease(cfg, { projectDir: dir, paths: flatFiles, agentName: `CollabHub-${task.id}` }).catch(() => {});
  }
}

/**
 * Route-A daily one-shot pipeline:
 * isolated worktree + lease -> execute -> <=2 CI rounds -> bound cross-family blind review -> weave preview.
 */
export async function runDelegatePipeline(db, {
  repoDir, prompt, member = 'auto', fileSets = [], verifyCmd = null, spec = '',
  reviewerMember = 'auto', executeReview = false, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `delegate requires a git repository: "${dir}"`);
  const run = await runOrchestratedTask(db, {
    prompt, member, role: 'implementer', intent: 'implement', projectDir: dir,
    fileSets, verifyCmd, execute: true, useWorktree: true, cfg, testExecutor,
  });
  const task = run.task;
  let review = null;
  let preview = null;
  if (task.status === 'completed' && task.branch_name) {
    try {
      review = await runBlindReview(db, {
        repoDir: dir, baseRef: task.base_ref || 'HEAD', headRef: task.branch_name,
        taskId: task.id, spec: spec || prompt, reviewerMember, execute: executeReview, testExecutor, cfg,
      });
    } catch (err) {
      review = { ok: false, error_code: err.code || 'REVIEW_ERROR', error: err.message };
    }
    preview = previewMergeWithWeave(dir, task.branch_name, cfg);
  }
  return { ok: task.status === 'completed', task, review, weave_preview: preview };
}

/**
 * Best-of-N isolated worktree race scored by objective `verify_cmd`.
 * Cleanly removes clean loser worktrees; dirty loser worktrees stay untouched under Tier-2 rules.
 */
export async function runEngineRace(db, {
  repoDir, prompt, members = ['codex', 'claude'], verifyCmd = null,
  cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `race requires a git repository: "${dir}"`);
  const racers = [...new Set((members || []).filter(Boolean))].slice(0, 3);
  if (racers.length < 2) throw makeError('RACE_MIN_TWO', 'race requires at least 2 distinct engines');

  const ciRunner = buildVerifyCiRunner(verifyCmd);
  const batchId = `race_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const results = await Promise.all(racers.map(async (m) => {
    const t = createTask(db, { prompt, member: m, role: 'implementer', intent: 'implement', projectDir: dir, batchId, pinned: true });
    const wt = createWorktree(dir, { taskId: t.id, member: m, cfg });
    attachTaskWorktree(db, t.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
    const t0 = Date.now();
    const done = await executeTask(db, t.id, { intent: 'implement', ciRunner, testExecutor, cfg, allowFailover: false });
    return { member: m, task: done, duration_ms: Date.now() - t0, passed: done.status === 'completed' };
  }));

  const ranked = [...results].sort((a, b) => (Number(b.passed) - Number(a.passed)) || (a.duration_ms - b.duration_ms));
  const winner = ranked[0]?.passed ? ranked[0] : null;
  const cleanedLosers = [];
  for (const r of ranked) {
    if (winner && r.task.id === winner.task.id) continue;
    try {
      removeWorktree(db, { repoDir: dir, worktreePath: r.task.worktree_path, deleteBranch: false });
      cleanedLosers.push(r.task.id);
    } catch { /* preserve dirty loser worktree under Tier-2 safety */ }
  }
  return { ok: Boolean(winner), batch_id: batchId, winner, candidates: ranked, cleaned_loser_worktrees: cleanedLosers };
}
