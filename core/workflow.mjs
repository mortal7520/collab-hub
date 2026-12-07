import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findOnPath, makeError, nowIso, resolveRuntimeConfig } from './config.mjs';
import { listAgents } from './db.mjs';
import { runProcess } from './proc.mjs';
import { assertTaskResumable, attachTaskWorktree, createTask, executeTask, getTask, planExecution } from './runtime.mjs';
import { applyOsSandboxWrapper, buildIsolatedEnv, canWindowsSrtAccessPath, validateSandboxPath } from './sandbox.mjs';
import { unwrapWinNpmShim } from '../drivers/cli.mjs';
import { selectEngine } from '../drivers/index.mjs';
import { acquireMailFileLease, checkMailHubAvailable, releaseMailFileLease } from '../adapters/mail.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { commitWorktreeChanges, createWorktree, isGitRepo, previewMergeWithWeave, removeWorktree } from '../adapters/vcs.mjs';

const UNSAFE_SHELL_META_RE = /[|&;<>`$\r\n]/;

function parseSafeVerifyCmd(verifyCmd) {
  if (!verifyCmd) return null;
  if (Array.isArray(verifyCmd)) {
    const parts = verifyCmd.map((s) => String(s || '').trim()).filter(Boolean);
    return parts.length ? { exe: parts[0], args: parts.slice(1) } : null;
  }
  const raw = String(verifyCmd).trim();
  if (!raw) return null;
  if (UNSAFE_SHELL_META_RE.test(raw)) {
    throw makeError('UNSAFE_VERIFY_CMD', 'verify_cmd must be a simple shell-free command without pipes, redirects, or command chaining');
  }
  const tokens = raw.match(/(?:"[^"]*"|'[^']*'|\S+)/g)?.map((t) => t.replace(/^["']|["']$/g, '')) || [];
  return tokens.length ? { exe: tokens[0], args: tokens.slice(1) } : null;
}

function snapshotWorktreeIfNeeded(task, intent) {
  if (!task || task.status !== 'completed' || intent !== 'implement' || !task.worktree_path) return null;
  const snap = commitWorktreeChanges(task.worktree_path, { taskId: task.id, member: task.member, summary: task.title });
  return snap?.committed ? snap : null;
}

export async function runSandboxedCommand({
  cwd = process.cwd(), commandArgs = [], sandboxProfile = 'strict',
  cfg = resolveRuntimeConfig(), stepMs = 120000, totalMs = 150000,
} = {}) {
  const parts = Array.isArray(commandArgs) ? commandArgs.map(String).filter(Boolean) : [];
  if (!parts.length) throw makeError('MISSING_COMMAND', 'Provide command arguments to execute in sandbox');
  const absCwd = path.resolve(cwd);
  const preferBase = (cfg.appRoot && canWindowsSrtAccessPath(cfg.appRoot))
    ? path.join(cfg.appRoot, 'data', 'turn-tmp')
    : (canWindowsSrtAccessPath(absCwd) ? path.join(path.dirname(absCwd), '.collab-sbx-tmp') : path.join(os.tmpdir(), 'collab-sbx-tmp'));
  fs.mkdirSync(preferBase, { recursive: true });
  const scratchDir = path.join(preferBase, `sbx-${randomUUID().slice(0, 10)}`);
  fs.mkdirSync(scratchDir, { recursive: true });
  let wrapped = null;
  try {
    const resolvedBin = path.isAbsolute(parts[0]) ? parts[0] : (findOnPath([parts[0]]) || parts[0]);
    const w = unwrapWinNpmShim(resolvedBin, parts.slice(1));
    // Strip all API keys and host tokens via buildIsolatedEnv (zero secret leakage into untrusted commands)
    const env = buildIsolatedEnv('sandbox', scratchDir);
    wrapped = applyOsSandboxWrapper(w.exe, w.args, { sandboxProfile, cwd: absCwd, scratchDir, env, cfg, isCloudCli: false, sourcePaths: [resolvedBin] });
    const res = await runProcess(wrapped.exe, wrapped.args, { cwd: absCwd, env, stepMs, totalMs, heartbeatMs: Math.min(stepMs, 60000) });
    return {
      ok: res.code === 0,
      code: res.code,
      enforcement: wrapped.enforcement || 'none',
      stdout: String(res.stdout || '').slice(-8000),
      stderr: String(res.stderr || '').slice(-4000),
    };
  } finally {
    wrapped?.cleanup?.();
    try { fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 1 }); } catch { /* ignore */ }
  }
}

function buildVerifyCiRunner(verifyCmd, { sandboxProfile = null, cfg = resolveRuntimeConfig() } = {}) {
  const parsed = parseSafeVerifyCmd(verifyCmd);
  if (!parsed) return null;
  return async (task, round) => {
    const cwd = task.worktree_path || task.project_dir;
    const effSandbox = sandboxProfile || task.constraints?.sandbox_profile || null;
    if (effSandbox) {
      try {
        const sbx = await runSandboxedCommand({ cwd, commandArgs: [parsed.exe, ...parsed.args], sandboxProfile: effSandbox, cfg });
        const summary = String(sbx.stderr || sbx.stdout || `exit ${sbx.code}`).trim().slice(-320);
        return { ok: sbx.ok, round, code: sbx.code, enforcement: sbx.enforcement, summary };
      } catch (err) {
        return { ok: false, round, code: err.code || 'VERIFY_SANDBOX_ERROR', summary: String(err.message || err).slice(0, 320) };
      }
    }
    const w = unwrapWinNpmShim(parsed.exe, parsed.args);
    try {
      const res = await runProcess(w.exe, w.args, { cwd, stepMs: 120000, totalMs: 150000, heartbeatMs: 60000 });
      const summary = String(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(-320);
      return { ok: res.code === 0, round, code: res.code, enforcement: 'host', summary };
    } catch (err) {
      return { ok: false, round, code: err.code || 'VERIFY_SPAWN_ERROR', summary: String(err.message || err).slice(0, 320) };
    }
  };
}

function validateDeclaredFileSets(fileSets, projectDir, intent) {
  const mode = intent === 'implement' ? 'write' : 'read';
  for (const group of (fileSets || [])) {
    for (const f of (Array.isArray(group) ? group : [])) {
      if (String(f || '').trim()) validateSandboxPath(f, projectDir, { mode });
    }
  }
}

/**
 * Step 1 of unified orchestration (shared by MCP, HTTP POST /api/runs, and CLI):
 * plans single vs parallel disjoint workers, validates fileSets against sandbox policy, and persists tasks.
 */
export async function createOrchestratedRun(db, {
  prompt = '', title = '', member = 'auto', role = 'implementer', intent = 'implement',
  projectDir = null, fileSets = [], requiredCapabilities = [], maxCiRounds = 2,
  useWorktree = null, verifyCmd = null, sandboxProfile = null, cfg = resolveRuntimeConfig(),
} = {}) {
  const dir = path.resolve(projectDir || cfg.workspaceRoot);
  if (Array.isArray(fileSets) && fileSets.length) validateDeclaredFileSets(fileSets, dir, intent);
  parseSafeVerifyCmd(verifyCmd);
  const mail = Array.isArray(fileSets) && fileSets.length >= 2 ? await checkMailHubAvailable(cfg) : { ok: true };
  const plan = planExecution(db, { prompt, member, role, intent, fileSets, requiredCapabilities, leasesAvailable: mail.ok });
  const wantWorktree = useWorktree !== null ? Boolean(useWorktree) : (intent === 'implement' && isGitRepo(dir));
  const isPinned = Boolean(member && member !== 'auto');

  if (plan.mode === 'parallel_disjoint') {
    const batchId = `b_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const tasks = plan.workers.map((w) => createTask(db, {
      title: title ? `${title} [${w.index + 1}/${plan.workers.length}]` : '',
      prompt, member: w.member, role, intent, projectDir: dir,
      fileSets: [w.files], requiredCapabilities, batchId, maxCiRounds, pinned: false, verifyCmd, sandboxProfile, wantWorktree,
    }));
    return { plan, batch_id: batchId, tasks, task: tasks[0], _meta: { dir, wantWorktree, verifyCmd, sandboxProfile, intent } };
  }

  const task = createTask(db, {
    title, prompt, member: isPinned ? member : plan.workers[0].member, role, intent,
    projectDir: dir, fileSets, requiredCapabilities, maxCiRounds, pinned: isPinned, verifyCmd, sandboxProfile, wantWorktree,
  });
  return { plan, task, _meta: { dir, wantWorktree, verifyCmd, sandboxProfile, intent, flatFiles: fileSets.flat().filter(Boolean) } };
}

function markLeaseBlocked(db, taskId, lease) {
  const detail = lease.conflicts?.length
    ? `Mail file lease conflict on ${JSON.stringify(lease.conflicts).slice(0, 260)}`
    : `Mail file lease unavailable (${lease.reason || 'unknown'})`;
  db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'MAIL_LEASE_CONFLICT', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled', 'running')")
    .run(detail, nowIso(), taskId);
  return { ...getTask(db, taskId), lease_acquired: false, lease_conflicts: lease.conflicts || [] };
}

/**
 * Step 2 of unified orchestration: allocates worktrees, enforces exclusive mail leases in try/finally,
 * wires verify_cmd CI rounds, and runs single or parallel disjoint workers cleanly.
 */
export async function executeOrchestratedRun(db, created, {
  approvalId = null, dryRun = false, allowFailover = null, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const { plan, _meta } = created;
  const { dir, wantWorktree, verifyCmd, sandboxProfile, intent } = _meta;
  const ciRunner = buildVerifyCiRunner(verifyCmd, { sandboxProfile, cfg });

  if (plan.mode === 'parallel_disjoint') {
    const settled = await Promise.all(created.tasks.map(async (t, idx) => {
      const workerFiles = plan.workers[idx].files || [];
      let lease = { ok: false, skipped: true };
      try {
        if (workerFiles.length) {
          lease = await acquireMailFileLease(cfg, { projectDir: dir, paths: workerFiles, agentName: `CollabHub-${t.id}` });
          if (!lease.ok) return markLeaseBlocked(db, t.id, lease);
        }
        if (wantWorktree && isGitRepo(dir)) {
          const wt = createWorktree(dir, { taskId: t.id, member: t.member, cfg });
          attachTaskWorktree(db, t.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
        }
        const done = await executeTask(db, t.id, {
          intent, approvalId: null, dryRun, ciRunner, testExecutor, cfg,
          allowFailover: allowFailover ?? true, sandboxProfile,
        });
        const snap = snapshotWorktreeIfNeeded(done, intent);
        return { ...done, lease_acquired: Boolean(lease.ok), ...(snap ? { worktree_commit: snap } : {}) };
      } finally {
        if (lease.ok || lease.granted?.length || lease.uncertain_timeout) {
          await releaseMailFileLease(cfg, { projectDir: dir, paths: workerFiles, agentName: `CollabHub-${t.id}` }).catch(() => {});
        }
      }
    }));
    return { plan, batch_id: created.batch_id, tasks: settled, task: settled[0] };
  }

  const task = created.task;
  const flatFiles = _meta.flatFiles || [];
  let lease = { ok: false, skipped: true };
  try {
    if (flatFiles.length) {
      lease = await acquireMailFileLease(cfg, { projectDir: dir, paths: flatFiles, agentName: `CollabHub-${task.id}` });
      if (!lease.ok && lease.conflicts?.length) return { plan, task: markLeaseBlocked(db, task.id, lease), lease_acquired: false };
    }
    if (wantWorktree && isGitRepo(dir)) {
      const wt = createWorktree(dir, { taskId: task.id, member: task.member, cfg });
      attachTaskWorktree(db, task.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
    }
    const done = await executeTask(db, task.id, { intent, approvalId, dryRun, ciRunner, testExecutor, cfg, allowFailover, sandboxProfile });
    const snap = snapshotWorktreeIfNeeded(done, intent);
    return { plan, task: done, lease_acquired: Boolean(lease.ok), ...(snap ? { worktree_commit: snap } : {}) };
  } finally {
    if (lease.ok || lease.granted?.length || lease.uncertain_timeout) {
      await releaseMailFileLease(cfg, { projectDir: dir, paths: flatFiles, agentName: `CollabHub-${task.id}` }).catch(() => {});
    }
  }
}

export async function runOrchestratedTask(db, opts = {}) {
  const created = await createOrchestratedRun(db, opts);
  if (!opts.execute) {
    const { _meta, ...pub } = created;
    return pub;
  }
  return executeOrchestratedRun(db, created, opts);
}

/**
 * Unified resume helper: restores persisted `verify_cmd`, `sandbox_profile`, Law #2 mail leases,
 * and missing git worktree (e.g. after `MAIL_LEASE_CONFLICT`) across MCP, HTTP, and CLI.
 */
export async function resumeOrchestratedTask(db, taskId, {
  intent = null, approvalId = null, dryRun = false, allowFailover = null,
  verifyCmd = null, sandboxProfile = null, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  assertTaskResumable(task);
  const effVerify = verifyCmd || task.constraints?.verify_cmd || null;
  const effSandbox = sandboxProfile || task.constraints?.sandbox_profile || null;
  const ciRunner = buildVerifyCiRunner(effVerify, { sandboxProfile: effSandbox, cfg });
  const flatFiles = (Array.isArray(task.file_set) ? task.file_set : []).flat().filter(Boolean);
  const strictLease = Boolean(task.batch_id || task.error_code === 'MAIL_LEASE_CONFLICT');
  let lease = { ok: false, skipped: true };
  let skipLeaseRelease = false;

  try {
    if (flatFiles.length) {
      lease = await acquireMailFileLease(cfg, { projectDir: task.project_dir, paths: flatFiles, agentName: `CollabHub-${task.id}` });
      if (!lease.ok && (strictLease || lease.conflicts?.length)) return markLeaseBlocked(db, task.id, lease);
    }
    if (!task.worktree_path && task.constraints?.want_worktree && isGitRepo(task.project_dir)) {
      const wt = createWorktree(task.project_dir, { taskId: task.id, member: task.member, cfg });
      attachTaskWorktree(db, task.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
    }
    const done = await executeTask(db, taskId, {
      intent, approvalId, dryRun, ciRunner, testExecutor, cfg, allowFailover,
      sandboxProfile: effSandbox,
    });
    const effIntent = intent || task.constraints?.intent || 'implement';
    const snap = snapshotWorktreeIfNeeded(done, effIntent);
    const escalation = (done.status === 'needs_human' && done.ci_round >= 2) ? recommendCrossFamilyEscalation(db, done) : null;
    return { ...done, ...(snap ? { worktree_commit: snap } : {}), ...(escalation ? { escalation } : {}) };
  } catch (err) {
    if (err?.code === 'TASK_ALREADY_RUNNING' || err?.code === 'TASK_STATE_CONFLICT') skipLeaseRelease = true;
    throw err;
  } finally {
    if (!skipLeaseRelease && (lease.ok || lease.granted?.length || lease.uncertain_timeout)) {
      await releaseMailFileLease(cfg, { projectDir: task.project_dir, paths: flatFiles, agentName: `CollabHub-${task.id}` }).catch(() => {});
    }
  }
}

function recommendCrossFamilyEscalation(db, failedTask) {
  const agents = listAgents(db, { onlyEnabled: true });
  const failedAgent = agents.find((a) => a.id === failedTask.member);
  const exclude = agents.filter((a) => a.id === failedTask.member || (failedAgent && a.family === failedAgent.family)).map((a) => a.id);
  try {
    const alt = selectEngine(db, { member: 'auto', role: 'implementer', intent: 'implement', exclude });
    return { recommended: true, target_member: alt.agent.id, target_family: alt.agent.family, reason: `2-round CI breaker reached on ${failedTask.member}; escalate to alternate family ${alt.agent.id}` };
  } catch {
    return { recommended: false, target_member: null, reason: 'No alternate-family implementer currently online' };
  }
}

export async function runDelegatePipeline(db, {
  repoDir, prompt, member = 'auto', fileSets = [], verifyCmd = null, spec = '',
  reviewerMember = 'auto', sandboxProfile = null, executeReview = false, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `delegate requires a git repository: "${dir}"`);
  const run = await runOrchestratedTask(db, {
    prompt, member, role: 'implementer', intent: 'implement', projectDir: dir,
    fileSets, verifyCmd, sandboxProfile, execute: true, useWorktree: true, cfg, testExecutor,
  });
  const task = run.task;
  let review = null;
  let preview = null;
  let escalation = null;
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
  } else if (task.status === 'needs_human' && task.ci_round >= 2) {
    escalation = recommendCrossFamilyEscalation(db, task);
  }
  return {
    ok: task.status === 'completed', task,
    ...(run.worktree_commit ? { worktree_commit: run.worktree_commit } : {}),
    review, weave_preview: preview,
    ...(escalation ? { escalation } : {}),
  };
}

/**
 * Best-of-N isolated worktree race (Important #12 fixed: Promise.allSettled + guaranteed loser cleanup).
 */
export async function runEngineRace(db, {
  repoDir, prompt, members = ['codex', 'claude'], verifyCmd = null, sandboxProfile = null,
  cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `race requires a git repository: "${dir}"`);
  const racers = [...new Set((members || []).filter(Boolean))].slice(0, 3);
  if (racers.length < 2) throw makeError('RACE_MIN_TWO', 'race requires at least 2 distinct engines');

  const ciRunner = buildVerifyCiRunner(verifyCmd, { sandboxProfile, cfg });
  const batchId = `race_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const createdWorktrees = [];

  const settled = await Promise.allSettled(racers.map(async (m) => {
    const t = createTask(db, { prompt, member: m, role: 'implementer', intent: 'implement', projectDir: dir, batchId, pinned: true, verifyCmd, sandboxProfile });
    const wt = createWorktree(dir, { taskId: t.id, member: m, cfg });
    createdWorktrees.push({ taskId: t.id, worktreePath: wt.worktree_path });
    attachTaskWorktree(db, t.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
    const t0 = Date.now();
    const done = await executeTask(db, t.id, { intent: 'implement', ciRunner, testExecutor, cfg, allowFailover: false, sandboxProfile });
    return { member: m, task: done, duration_ms: Date.now() - t0, passed: done.status === 'completed' };
  }));

  const results = settled.map((s, idx) => (s.status === 'fulfilled'
    ? s.value
    : { member: racers[idx], task: null, duration_ms: 0, passed: false, error: s.reason?.message || String(s.reason) }));
  const ranked = [...results].sort((a, b) => (Number(b.passed) - Number(a.passed)) || (a.duration_ms - b.duration_ms));
  const winner = ranked[0]?.passed ? ranked[0] : null;
  if (winner?.task) {
    const snap = snapshotWorktreeIfNeeded(winner.task, 'implement');
    if (snap) winner.worktree_commit = snap;
  }
  const cleanedLosers = [];
  for (const wt of createdWorktrees) {
    if (winner && wt.taskId === winner.task?.id) continue;
    try {
      removeWorktree(db, { repoDir: dir, worktreePath: wt.worktreePath, deleteBranch: false });
      cleanedLosers.push(wt.taskId);
    } catch { /* preserve dirty loser worktree under Tier-2 safety */ }
  }
  return { ok: Boolean(winner), batch_id: batchId, winner, candidates: ranked, cleaned_loser_worktrees: cleanedLosers };
}
