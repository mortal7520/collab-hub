import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeGitRef, assertSafeId, makeError, resolveRuntimeConfig } from '../core/config.mjs';
import { recordAudit } from '../core/db.mjs';
import { requireApproval } from '../core/gates.mjs';
import { getToolPath } from '../core/tools.mjs';

// Scoped code-only extensions so weave NEVER touches binary files (P1-3)
const WEAVE_CODE_EXTS = ['*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.jsx', '*.py', '*.rs', '*.go', '*.java', '*.c', '*.cpp', '*.h', '*.json', '*.yaml', '*.yml', '*.toml'];
const WEAVE_MARKER_BEGIN = '# BEGIN collab-hub-weave-transient';
const WEAVE_MARKER_END = '# END collab-hub-weave-transient';

function git(repoDir, args, { env = process.env, allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (!r.error && r.status === 0) {
    return { ok: true, code: 0, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
  }
  const msg = String(r.stderr || r.error?.message || r.stdout || `exit ${r.status}`).trim();
  if (allowFail) {
    return { ok: false, code: r.status ?? 1, stdout: String(r.stdout || ''), stderr: msg };
  }
  throw makeError('GIT_FAILED', `git ${args.join(' ')} failed: ${msg.slice(0, 240)}`);
}

function getHeadSha(repoDir, ref = 'HEAD') {
  assertSafeGitRef(ref);
  return git(repoDir, ['rev-parse', ref]).stdout.trim();
}

// Fail-closed: if git status fails, treat worktree as dirty so we never silently force-delete
function isWorktreeDirty(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return false;
  const r = git(worktreePath, ['status', '--porcelain'], { allowFail: true });
  return !r.ok || r.stdout.trim().length > 0;
}

function getInfoAttributesPath(repoDir) {
  const gitCommonDir = git(repoDir, ['rev-parse', '--git-common-dir']).stdout.trim();
  const absGitDir = path.isAbsolute(gitCommonDir) ? gitCommonDir : path.resolve(repoDir, gitCommonDir);
  const infoDir = path.join(absGitDir, 'info');
  fs.mkdirSync(infoDir, { recursive: true });
  return path.join(infoDir, 'attributes');
}

function stripWeaveTransientBlock(text) {
  const re = new RegExp(`\\r?\\n?${WEAVE_MARKER_BEGIN}[\\s\\S]*?${WEAVE_MARKER_END}\\r?\\n?`, 'g');
  return text.replace(re, '\n').replace(/^\n+/, '');
}

/**
 * P1-1 & P1-3: Transiently apply weave driver ONLY during mergeWorktree and strictly for code extensions.
 * Always restored in finally{} — zero permanent repo pollution, and genuine fallback to git 3-way ort merge!
 */
function withTransientWeave(repoDir, driverBin, fn) {
  const attrsPath = getInfoAttributesPath(repoDir);
  const hadAttrs = fs.existsSync(attrsPath);
  const origAttrs = hadAttrs ? fs.readFileSync(attrsPath, 'utf8') : '';
  const escaped = driverBin.replaceAll('\\', '/');
  const driverCmd = `"${escaped}" %O %A %B %L %P`;
  const block = [WEAVE_MARKER_BEGIN, ...WEAVE_CODE_EXTS.map((ext) => `${ext} merge=weave`), WEAVE_MARKER_END].join('\n');

  const removeTransient = () => {
    if (hadAttrs) fs.writeFileSync(attrsPath, origAttrs, 'utf8');
    else try { fs.unlinkSync(attrsPath); } catch { /* ignore */ }
  };

  try {
    const cleaned = stripWeaveTransientBlock(origAttrs).trimEnd();
    fs.writeFileSync(attrsPath, `${cleaned}${cleaned ? '\n' : ''}${block}\n`, 'utf8');
    return fn({ driverCmd, removeTransient });
  } finally {
    removeTransient();
  }
}

export function createWorktree(repoDir, { taskId, member = 'worker', baseRef = 'HEAD', cfg = resolveRuntimeConfig() } = {}) {
  assertSafeId(taskId, 'task_id');
  assertSafeId(member, 'member');
  assertSafeGitRef(baseRef);
  const branchName = `collab/${member}/${taskId}`;
  assertSafeGitRef(branchName);
  const wtRoot = path.join(cfg.worktreeDir, path.basename(path.resolve(repoDir)));
  fs.mkdirSync(wtRoot, { recursive: true });
  const worktreePath = path.join(wtRoot, taskId);
  const baseSha = getHeadSha(repoDir, baseRef);
  git(repoDir, ['worktree', 'add', '-b', branchName, worktreePath, baseSha]);
  return {
    worktree_path: worktreePath, branch_name: branchName, base_ref: baseRef, base_sha: baseSha,
    weave_available: Boolean(getToolPath('weave-driver', cfg)),
  };
}

/**
 * Tier-2 GATED merge into baseRef (P1-1, P1-2, P1-3, P1-12):
 * - Checks main repo is clean before checkout
 * - Merges exact approved `headSha` (zero branch-move TOCTOU!)
 * - Uses transient code-scoped weave-driver with REAL standard Git 3-way fallback on driver error
 * - Records merge outcome into hash-chained audit ledger
 */
export function mergeWorktree(db, {
  repoDir, branchName, baseRef = 'main', approvalId = null, actor = 'system', surface = 'cli',
  useWeave = true, weaveDriverOverride = null, cfg = resolveRuntimeConfig(),
} = {}) {
  assertSafeGitRef(branchName);
  assertSafeGitRef(baseRef);
  if (isWorktreeDirty(repoDir)) {
    throw makeError('MAIN_WORKTREE_DIRTY', `Refusing merge: target repository "${repoDir}" has uncommitted changes`, { status_code: 409 });
  }

  const headSha = getHeadSha(repoDir, branchName);
  // Validate baseRef is a real local branch (refs/heads/<baseRef>) BEFORE consuming approval (prevents detached HEAD merge!)
  const refCheck = git(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${baseRef}`], { allowFail: true });
  if (!refCheck.ok) {
    throw makeError('INVALID_BASE_BRANCH', `Target baseRef "${baseRef}" is not a local branch (refs/heads/${baseRef} missing)`, { status_code: 400 });
  }
  const origBranch = git(repoDir, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true }).stdout.trim();

  const gate = requireApproval(db, 'merge_worktree', {
    targetId: branchName,
    summary: `Merge ${branchName} (${headSha.slice(0, 8)}) into ${baseRef}`,
    payload: { repo_dir: path.resolve(repoDir), branch_name: branchName, base_ref: baseRef, head_sha: headSha },
    approvalId, actor, surface,
  });

  const driverBin = useWeave ? (weaveDriverOverride || getToolPath('weave-driver', cfg)) : null;
  let result;
  try {
    const co = git(repoDir, ['checkout', baseRef], { allowFail: true });
    if (!co.ok) {
      result = { ok: false, error: `checkout ${baseRef} failed: ${(co.stderr || co.stdout).slice(0, 200)}` };
    } else if (driverBin) {
      result = withTransientWeave(repoDir, driverBin, ({ driverCmd, removeTransient }) => {
        const mergeEnv = { ...process.env, WEAVE_EVENT: '1' };
        const res = git(repoDir, [
          '-c', 'merge.weave.name=Weave semantic merge',
          '-c', `merge.weave.driver=${driverCmd}`,
          'merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)}) via CollabHub v10`,
        ], { env: mergeEnv, allowFail: true });

        if (res.ok) {
          const weaveEvents = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).filter((l) => l.includes('weave-event:'));
          return { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'weave', weave_events: weaveEvents, fallback_used: false };
        }

        // Genuine fallback (P1-1): remove transient merge=weave attributes FIRST, abort, then run standard git 3-way merge!
        git(repoDir, ['merge', '--abort'], { allowFail: true });
        removeTransient();
        const fb = git(repoDir, ['merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)}) (git 3-way fallback)`], { allowFail: true });
        if (fb.ok) {
          return { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'git-ort-fallback', weave_events: [], fallback_used: true };
        }
        git(repoDir, ['merge', '--abort'], { allowFail: true });
        return { ok: false, error: (fb.stderr || fb.stdout || res.stderr || res.stdout).slice(0, 240) };
      });
    } else {
      const res = git(repoDir, ['merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)})`], { allowFail: true });
      if (res.ok) result = { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'git-ort', weave_events: [], fallback_used: false };
      else { git(repoDir, ['merge', '--abort'], { allowFail: true }); result = { ok: false, error: (res.stderr || res.stdout).slice(0, 240) }; }
    }
  } catch (err) {
    result = { ok: false, error: String(err.message || err).slice(0, 240) };
  } finally {
    if (origBranch && origBranch !== baseRef && !isWorktreeDirty(repoDir)) {
      git(repoDir, ['checkout', origBranch], { allowFail: true });
    }
  }

  recordAudit(db, {
    action: result.ok ? 'merge.succeeded' : 'merge.failed',
    tier: 2, actor, targetId: branchName, approvalId: gate.approval?.id || null,
    detail: { base_ref: baseRef, approved_head_sha: headSha, ...(result.ok ? { merged_sha: result.merged_sha, driver: result.driver, fallback_used: result.fallback_used } : { error: result.error }) },
  });

  if (!result.ok) throw makeError('MERGE_CONFLICT', `Merge conflict merging ${branchName} (${headSha.slice(0, 8)}) into ${baseRef}: ${result.error}`);
  return { ...result, branch_name: branchName, approved_head_sha: headSha, base_ref: baseRef, approval_id: gate.approval?.id || null };
}

/**
 * P1-13: Separate worktreeApprovalId vs branchApprovalId so dirty-worktree + delete-branch works cleanly.
 */
export function removeWorktree(db, {
  repoDir, worktreePath, branchName = null, deleteBranch = false,
  approvalId = null, branchApprovalId = null, actor = 'system', surface = 'cli',
} = {}) {
  const dirty = isWorktreeDirty(worktreePath);
  if (dirty) {
    requireApproval(db, 'delete_dirty_worktree', {
      targetId: worktreePath,
      summary: `Force-remove dirty worktree ${path.basename(worktreePath)}`,
      payload: { repo_dir: path.resolve(repoDir), worktree_path: path.resolve(worktreePath) },
      approvalId, actor, surface,
    });
  }
  if (deleteBranch && branchName) {
    assertSafeGitRef(branchName);
    requireApproval(db, 'delete_branch', {
      targetId: branchName,
      summary: `Delete git branch ${branchName}`,
      payload: { repo_dir: path.resolve(repoDir), branch_name: branchName },
      approvalId: dirty ? branchApprovalId : (branchApprovalId || approvalId), actor, surface,
    });
  }
  if (worktreePath && fs.existsSync(worktreePath)) {
    git(repoDir, ['worktree', 'remove', ...(dirty ? ['--force'] : []), worktreePath]);
  }
  if (deleteBranch && branchName) {
    git(repoDir, ['branch', '-D', branchName]);
  }
  return { ok: true, removed_worktree: worktreePath, deleted_branch: Boolean(deleteBranch && branchName), was_dirty: dirty };
}

export function previewMergeWithWeave(repoDir, branchName, cfg = resolveRuntimeConfig()) {
  assertSafeGitRef(branchName);
  const weaveBin = getToolPath('weave', cfg);
  if (!weaveBin) return { ok: false, skipped: true, reason: 'weave binary unavailable' };
  const r = spawnSync(weaveBin, ['preview', branchName], {
    cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: !r.error && r.status === 0,
    code: r.status ?? 1,
    tool: 'weave:preview',
    branch_name: branchName,
    output: String(r.stdout || r.stderr || '').trim().slice(0, 8000),
  };
}

async function mailRpc(cfg, method, params, sessionId = null) {
  const res = await fetch(`${cfg.mailUrl}/mcp/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: `ch_${Date.now()}`, method, params }),
    signal: AbortSignal.timeout(2500),
  });
  const nextSid = res.headers.get('mcp-session-id') || sessionId;
  const text = await res.text();
  const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data:'))?.slice(5).trim() || text.trim();
  let parsed = null;
  try { parsed = JSON.parse(dataLine); } catch { /* non-json */ }
  return { ok: res.ok && !parsed?.error, status: res.status, sessionId: nextSid, result: parsed?.result || null, error: parsed?.error || null };
}

export async function checkMailHubAvailable(cfg = resolveRuntimeConfig()) {
  try {
    const r = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v10', version: '10.0.0' } });
    return { ok: r.ok, url: cfg.mailUrl, status: r.status };
  } catch (err) {
    return { ok: false, url: cfg.mailUrl, error: err.message };
  }
}

/**
 * Real advisory file leases via live mcp-agent-mail :5291 (ensure_project + file_reservation_paths).
 */
export async function acquireMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub', ttlSeconds = 1800 } = {}) {
  if (!paths.length) return { ok: true, skipped: true, reason: 'no_paths' };
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v10', version: '10.0.0' } });
    if (!init.ok) return { ok: false, skipped: true, reason: `mail_unavailable:${init.status}` };
    const humanKey = path.resolve(projectDir);
    await mailRpc(cfg, 'tools/call', { name: 'ensure_project', arguments: { human_key: humanKey } }, init.sessionId);
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'file_reservation_paths',
      arguments: { project_key: humanKey, agent_name: agentName, paths, ttl_seconds: ttlSeconds, exclusive: true, reason: 'collab-hub-v10 disjoint worktree' },
    }, init.sessionId);
    return { ok: res.ok && !res.result?.isError, tool: 'mcp-agent-mail:file_reservation_paths', session_id: init.sessionId, result: res.result };
  } catch (err) {
    return { ok: false, skipped: true, reason: err.message };
  }
}

export async function releaseMailFileLease(cfg = resolveRuntimeConfig(), { projectDir, paths = [], agentName = 'CollabHub' } = {}) {
  try {
    const init = await mailRpc(cfg, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'collab-hub-v10', version: '10.0.0' } });
    if (!init.ok) return { ok: false, skipped: true };
    const res = await mailRpc(cfg, 'tools/call', {
      name: 'release_file_reservations',
      arguments: { project_key: path.resolve(projectDir), agent_name: agentName, ...(paths.length ? { paths } : {}) },
    }, init.sessionId);
    return { ok: res.ok, tool: 'mcp-agent-mail:release_file_reservations', result: res.result };
  } catch (err) {
    return { ok: false, skipped: true, reason: err.message };
  }
}
