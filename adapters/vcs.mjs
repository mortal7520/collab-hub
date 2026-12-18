import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeGitRef, assertSafeId, makeError, resolveRuntimeConfig } from '../core/config.mjs';
import { recordAudit } from '../core/db.mjs';
import { deliveryHash, recordDelivery, rejectUnsafeOperation } from '../core/gates.mjs';
import { releaseWindowsSrtWriteRoots, SECRET_FILE_RE } from '../core/sandbox.mjs';
import { getToolPath } from '../core/tools.mjs';

const PROTECTED_WRITE_PREFIXES = ['.claude', '.codex', '.gemini', '.git/hooks'];

const WEAVE_CODE_EXTS = ['*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.jsx', '*.py', '*.rs', '*.go', '*.java', '*.c', '*.cpp', '*.h', '*.json', '*.yaml', '*.yml', '*.toml'];
const WEAVE_MARKER_BEGIN = '# BEGIN collab-hub-weave-transient';
const WEAVE_MARKER_END = '# END collab-hub-weave-transient';
const WEAVE_SETUP_BEGIN = '# BEGIN collab-hub-weave-setup';
const WEAVE_SETUP_END = '# END collab-hub-weave-setup';

function git(repoDir, args, { env = process.env, input = undefined, allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd: repoDir, env, input, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const rawStderr = String(r.stderr || '').trim();
  if (!r.error && r.status === 0) return { ok: true, code: 0, error: null, stdout: String(r.stdout || ''), stderr: String(r.stderr || ''), rawStderr };
  const msg = String(rawStderr || r.error?.message || r.stdout || `exit ${r.status}`).trim();
  if (allowFail) return { ok: false, code: r.status, error: r.error ? String(r.error.code || r.error.message) : null, stdout: String(r.stdout || ''), stderr: msg, rawStderr };
  throw makeError('GIT_FAILED', `git ${args.join(' ')} failed: ${msg.slice(0, 240)}`);
}

export function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return git(dir, ['rev-parse', '--is-inside-work-tree'], { allowFail: true }).ok;
}

function getHeadSha(repoDir, ref = 'HEAD') {
  assertSafeGitRef(ref);
  return git(repoDir, ['rev-parse', ref]).stdout.trim();
}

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

function stripMarkedBlock(text, beginMarker, endMarker) {
  const re = new RegExp(`\\r?\\n?${beginMarker}[\\s\\S]*?${endMarker}\\r?\\n?`, 'g');
  return text.replace(re, '\n').replace(/^\n+/, '');
}

function withTransientWeave(repoDir, driverBin, fn) {
  const attrsPath = getInfoAttributesPath(repoDir);
  const hadAttrs = fs.existsSync(attrsPath);
  const origAttrs = hadAttrs ? fs.readFileSync(attrsPath, 'utf8') : '';
  const driverCmd = `"${driverBin.replaceAll('\\', '/')}" %O %A %B %L %P`;
  const block = [WEAVE_MARKER_BEGIN, ...WEAVE_CODE_EXTS.map((ext) => `${ext} merge=weave`), WEAVE_MARKER_END].join('\n');
  const removeTransient = () => {
    if (hadAttrs) fs.writeFileSync(attrsPath, origAttrs, 'utf8');
    else try { fs.unlinkSync(attrsPath); } catch { /* ignore */ }
  };
  try {
    const cleaned = stripMarkedBlock(origAttrs, WEAVE_MARKER_BEGIN, WEAVE_MARKER_END).trimEnd();
    fs.writeFileSync(attrsPath, `${cleaned}${cleaned ? '\n' : ''}${block}\n`, 'utf8');
    return fn({ driverCmd, removeTransient });
  } finally {
    removeTransient();
  }
}

export function setupGitWeaveRepo(repoDir, { remove = false, cfg = resolveRuntimeConfig() } = {}) {
  if (!isGitRepo(repoDir)) throw makeError('NOT_A_GIT_REPO', `Not a git repository: "${repoDir}"`);
  const attrsPath = getInfoAttributesPath(repoDir);
  const orig = fs.existsSync(attrsPath) ? fs.readFileSync(attrsPath, 'utf8') : '';
  const cleaned = stripMarkedBlock(orig, WEAVE_SETUP_BEGIN, WEAVE_SETUP_END).trimEnd();

  if (remove) {
    git(repoDir, ['config', '--local', '--unset-all', 'merge.weave.name'], { allowFail: true });
    git(repoDir, ['config', '--local', '--unset-all', 'merge.weave.driver'], { allowFail: true });
    if (cleaned) fs.writeFileSync(attrsPath, `${cleaned}\n`, 'utf8');
    else try { fs.unlinkSync(attrsPath); } catch { /* ignore */ }
    return { ok: true, action: 'removed', repo_dir: path.resolve(repoDir), attributes_path: attrsPath };
  }

  const driverBin = getToolPath('weave-driver', cfg);
  if (!driverBin) throw makeError('WEAVE_DRIVER_UNAVAILABLE', 'weave-driver binary not installed');
  const driverCmd = `"${driverBin.replaceAll('\\', '/')}" %O %A %B %L %P`;
  git(repoDir, ['config', '--local', 'merge.weave.name', 'Weave semantic merge']);
  git(repoDir, ['config', '--local', 'merge.weave.driver', driverCmd]);
  const block = [WEAVE_SETUP_BEGIN, ...WEAVE_CODE_EXTS.map((ext) => `${ext} merge=weave`), WEAVE_SETUP_END].join('\n');
  fs.writeFileSync(attrsPath, `${cleaned}${cleaned ? '\n' : ''}${block}\n`, 'utf8');
  return { ok: true, action: 'installed', repo_dir: path.resolve(repoDir), driver: driverBin, attributes_path: attrsPath };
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

function isProtectedWorktreePath(relPath) {
  const segs = String(relPath || '').replaceAll('\\', '/').split('/').filter(Boolean);
  const norm = segs.map((s) => (process.platform === 'win32' ? s.replace(/[. ]+$/, '').toLowerCase() : s)).join('/');
  return PROTECTED_WRITE_PREFIXES.some((p) => {
    const cmp = process.platform === 'win32' ? p.toLowerCase() : p;
    return norm === cmp || norm.startsWith(`${cmp}/`);
  });
}

function parsePorcelainZ(raw) {
  const files = [];
  const parts = String(raw || '').split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const p1 = entry.slice(3);
    if (p1) files.push(p1);
    if ((xy.includes('R') || xy.includes('C')) && i + 1 < parts.length) {
      i += 1;
      if (parts[i]) files.push(parts[i]);
    }
  }
  return [...new Set(files)];
}

/**
 * Snapshots uncommitted edits inside an isolated `collab/*` worktree onto its own branch
 * using NUL-delimited `status --porcelain -z` and `--literal-pathspecs --pathspec-from-file=- --pathspec-file-nul`.
 * Unstages everything before staging safe non-secret/non-protected files (prevents pre-staged secret commits),
 * disables GPG signing (`commit.gpgsign=false`), and catches errors cleanly without corrupting completed tasks.
 */
export function commitWorktreeChanges(worktreePath, { taskId = 'task', member = 'worker', summary = '', gitRunner = null } = {}) {
  const runGit = gitRunner || git;
  try {
    if (!worktreePath || !fs.existsSync(worktreePath)) return { committed: false, ok: false, reason: 'missing_worktree' };
    const branch = runGit(worktreePath, ['symbolic-ref', '--short', 'HEAD'], { allowFail: true }).stdout.trim();
    if (!branch.startsWith('collab/')) return { committed: false, ok: false, reason: 'non_collab_branch', branch };
    const st = runGit(worktreePath, ['status', '--porcelain', '-z', '--untracked-files=all'], { allowFail: true });
    if (!st.ok) return { committed: false, ok: false, reason: 'status_failed', branch, error: String(st.stderr || 'git status failed').trim().slice(0, 240) };
    if (!st.stdout) return { committed: false, ok: true, reason: 'clean', branch };

    const safeFiles = [];
    const skippedSecrets = [];
    const skippedProtected = [];
    for (const file of parsePorcelainZ(st.stdout)) {
      const posix = file.replaceAll('\\', '/');
      if (SECRET_FILE_RE.test(posix)) skippedSecrets.push(file);
      else if (isProtectedWorktreePath(posix)) skippedProtected.push(file);
      else safeFiles.push(file);
    }

    // Explicitly distinguish confirmed normal HEAD vs confirmed unborn HEAD (NEVER run git rm --cached -r on a repo with HEAD or probe errors!)
    const headCheck = runGit(worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFail: true });
    const hasHead = headCheck.ok && /^[0-9a-f]{40,64}$/i.test(headCheck.stdout.trim());
    if (hasHead) {
      const resetRes = runGit(worktreePath, ['reset', '--quiet'], { allowFail: true });
      if (!resetRes.ok) {
        return { committed: false, ok: false, reason: 'reset_failed', branch, error: String(resetRes.stderr || 'git reset failed').trim().slice(0, 240) };
      }
    } else {
      const refCheck = runGit(worktreePath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true });
      const looksUnborn = !headCheck.error && headCheck.code === 1 && !headCheck.rawStderr
        && !refCheck.ok && !refCheck.error && refCheck.code === 1 && !refCheck.rawStderr;
      if (!looksUnborn) {
        return { committed: false, ok: false, reason: 'head_check_failed', branch, error: String(headCheck.stderr || refCheck.stderr || 'git HEAD check failed').trim().slice(0, 240) };
      }
      const rmRes = runGit(worktreePath, ['rm', '--cached', '-r', '--quiet', '--ignore-unmatch', '--', '.'], { allowFail: true });
      if (!rmRes.ok) {
        return { committed: false, ok: false, reason: 'reset_failed', branch, error: String(rmRes.stderr || 'git rm --cached failed').trim().slice(0, 240) };
      }
    }
    if (!safeFiles.length) {
      const reason = skippedSecrets.length ? 'only_secrets' : (skippedProtected.length ? 'only_protected' : 'clean');
      return { committed: false, ok: true, reason, branch, skipped_secrets: skippedSecrets, skipped_protected: skippedProtected };
    }

    const addRes = runGit(worktreePath, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      input: `${safeFiles.join('\0')}\0`, allowFail: true,
    });
    if (!addRes.ok) return { committed: false, ok: false, reason: 'stage_failed', branch, error: String(addRes.stderr || 'git add failed').trim().slice(0, 240) };

    const stagedRes = runGit(worktreePath, ['diff', '--cached', '--no-renames', '--name-only', '-z'], { allowFail: true });
    if (!stagedRes.ok) return { committed: false, ok: false, reason: 'diff_cached_failed', branch, error: String(stagedRes.stderr || 'git diff --cached failed').trim().slice(0, 240) };
    const stagedFiles = stagedRes.stdout.split('\0').filter(Boolean);
    if (!stagedFiles.length) return { committed: false, ok: true, reason: 'nothing_staged', branch, skipped_secrets: skippedSecrets, skipped_protected: skippedProtected };

    const expectedSet = new Set(safeFiles.map((f) => f.replaceAll('\\', '/')));
    const unexpectedStaged = stagedFiles.filter((f) => !expectedSet.has(f.replaceAll('\\', '/')));
    if (unexpectedStaged.length) {
      return {
        committed: false, ok: false, reason: 'unexpected_staged_changes', branch,
        unexpected_files: unexpectedStaged,
        error: `Refusing commit: unexpected staged files outside safe set (${unexpectedStaged.slice(0, 5).join(', ')})`,
      };
    }

    const title = String(summary || `snapshot ${member} worktree changes`).replace(/\s+/g, ' ').trim().slice(0, 72);
    const msg = `chore(collab): ${title}\n\nCollabHub-Task: ${taskId}\nCollabHub-Author: ${member}`;
    const cRes = runGit(worktreePath, [
      '-c', `user.name=CollabHub (${member})`,
      '-c', `user.email=${member}@collab-hub.local`,
      '-c', 'commit.gpgsign=false',
      'commit', '--no-verify', '-m', msg,
    ], { allowFail: true });
    if (!cRes.ok) return { committed: false, ok: false, reason: 'commit_failed', branch, error: String(cRes.stderr || cRes.stdout || 'git commit failed').trim().slice(0, 240) };
    const shaRes = runGit(worktreePath, ['rev-parse', 'HEAD'], { allowFail: false });
    return { committed: true, ok: true, reason: 'committed', branch, sha: shaRes.stdout.trim(), files: safeFiles, skipped_secrets: skippedSecrets, skipped_protected: skippedProtected };
  } catch (err) {
    return { committed: false, ok: false, reason: 'commit_failed', error: String(err.message || err).slice(0, 240) };
  }
}

// Only the immutable fork point and the sealed worktree head form the review range.
export function correctionSite(task) {
  const dir = task.worktree_path;
  const branch = git(dir, ['symbolic-ref', 'HEAD']).stdout.trim();
  if (branch !== 'refs/heads/' + task.branch_name || !branch.startsWith('refs/heads/collab/')) return false;
  const allowed = new Set(task.file_set.flat().map(p => p.replaceAll('\\', '/')));
  const changed = parsePorcelainZ(git(dir, ['status', '--porcelain', '-z', '--untracked-files=all']).stdout);
  return changed.length > 0 && changed.every(p => allowed.has(p));
}

export function delegationRange(repoDir, task, snapshot, files = null, previous = null) {
  const base = task.base_ref;
  const head = snapshot?.sha;
  if (![base, head].every(s => /^[0-9a-f]{40,64}$/.test(s))) {
    throw makeError('REVIEW_REF_MISSING', 'Missing delegate snapshot');
  }
  const read = (...args) => git(repoDir, ['--no-replace-objects', ...args]).stdout.trim();
  if (read('rev-parse', '--verify', 'refs/heads/' + task.branch_name) !== head ||
      read('rev-parse', '--verify', 'HEAD') !== base) {
    throw makeError('REVIEW_REF_CHANGED', 'Base or candidate moved during delegation');
  }
  read('merge-base', '--is-ancestor', base, head);
  if (read('rev-parse', base + '^{tree}') === read('rev-parse', head + '^{tree}')) {
    throw makeError('REVIEW_EMPTY_DIFF', 'No committed change to review');
  }
  if (previous) {
    delegationRange(repoDir, { branch_name: previous.branch_name, base_ref: base }, { sha: previous.head_sha }, files);
    read('merge-base', '--is-ancestor', previous.head_sha, head);
    if (read('rev-parse', previous.head_sha + '^{tree}') === read('rev-parse', head + '^{tree}')) {
      throw makeError('REVISION_UNCHANGED', 'No change since the objection.');
    }
  }
  if (files) {
    const declared = new Set(files.map(f => f.replaceAll('\\', '/')));
    const changed = git(repoDir, ['--no-replace-objects', 'diff', '--name-only', '-z', '--no-renames', base, head, '--']).stdout;
    if (!changed || changed.split('\0').some(f => f && !declared.has(f))) {
      throw makeError('DELEGATE_OUTSIDE_SCOPE', 'Changed paths differ from the delegated file set.');
    }
  }
  return { base, head };
}

export function mergeScope(repoDir, branchName, baseRef = 'main', fastForward = false) {
  assertSafeGitRef(branchName);
  assertSafeGitRef(baseRef);
  const read = (...args) => git(repoDir, ['--no-replace-objects', ...args]).stdout.trim();
  if (isWorktreeDirty(repoDir)) throw makeError('MAIN_WORKTREE_DIRTY', 'Uncommitted changes in merge target', { status_code: 409 });
  if (fs.realpathSync.native(read('rev-parse','--show-toplevel')) !== fs.realpathSync.native(repoDir)) {
    throw makeError('DELIVERY_SCOPE', 'Use the repository root');
  }
  const base = 'refs/heads/' + baseRef;
  if (!git(repoDir, ['show-ref', '--verify', '--quiet', base], { allowFail: true }).ok) {
    throw makeError('INVALID_BASE_BRANCH', 'Target must be a local branch', { status_code: 400 });
  }
  if (fastForward && read('symbolic-ref', 'HEAD') !== base) {
    throw makeError('DELIVERY_DRIFT', 'Check out the target branch before merging');
  }
  const baseSha = read('rev-parse', '--verify', base);
  const headSha = read('rev-parse', '--verify', 'refs/heads/' + branchName);
  if (fastForward) read('merge-base', '--is-ancestor', baseSha, headSha);
  const payload = { repo_dir: fs.realpathSync.native(repoDir), branch_name: branchName, base_ref: baseRef,
    base_sha: baseSha, head_sha: headSha, head_tree: read('rev-parse', headSha + '^{tree}'), fast_forward: fastForward };
  return { targetId: branchName, payload, expectedHash: deliveryHash('merge_worktree', branchName, payload) };
}

export function mergeWorktree(db, {
  repoDir, branchName, baseRef = 'main', approvalId = null, actor = 'system', surface = 'cli',
  useWeave = true, weaveDriverOverride = null, cfg = resolveRuntimeConfig(), expectedHash, fastForward = false,
} = {}) {
  const { targetId, payload } = mergeScope(repoDir, branchName, baseRef, fastForward);
  const headSha = payload.head_sha;
  if (!expectedHash || approvalId) {
    return rejectUnsafeOperation(db, 'merge_worktree', { targetId, payload, approvalId, actor, surface });
  }
  const assertBase = () => {
    if (git(repoDir, ['symbolic-ref', 'HEAD']).stdout.trim() !== 'refs/heads/' + baseRef ||
        mergeScope(repoDir, branchName, baseRef, fastForward).expectedHash !== expectedHash) {
      throw makeError('DELIVERY_DRIFT', 'Checkout, baseline or candidate changed');
    }
  };
  assertBase();
  const delivery = recordDelivery(db, 'merge_worktree', { targetId, payload, expectedHash });

  const driverBin = useWeave ? (weaveDriverOverride || getToolPath('weave-driver', cfg)) : null;
  let result;
  try {
    assertBase();
    if (fastForward) {
      git(repoDir, ['--no-replace-objects', 'merge', '--ff-only', '--no-autostash', headSha]);
      if (getHeadSha(repoDir) !== headSha || isWorktreeDirty(repoDir)) throw Error('Fast forward not confirmed');
      result = { ok: true, merged_sha: headSha, driver: 'git-ff', fallback_used: false };
    } else if (driverBin) result = runWeaveOrFallbackMerge(repoDir, driverBin, branchName, headSha);
    else result = runPlainGitMerge(repoDir, branchName, headSha);
  } catch (err) {
    result = { ok: false, error: String(err.message || err).slice(0, 240) };
  }

  recordAudit(db, {
    action: result.ok ? 'merge.succeeded' : 'merge.failed',
    tier: 2, actor, targetId: branchName, approvalId: delivery.receipt.id,
    detail: { base_ref: baseRef, head_sha: headSha, ...(result.ok ? { merged_sha: result.merged_sha, driver: result.driver, fallback_used: result.fallback_used } : { error: result.error }) },
  });
  if (!result.ok) throw makeError('MERGE_CONFLICT', `Merge conflict merging ${branchName} (${headSha.slice(0, 8)}) into ${baseRef}: ${result.error}`);
  return { ...result, branch_name: branchName, head_sha: headSha, base_ref: baseRef, receipt_id: delivery.receipt.id };
}

function runWeaveOrFallbackMerge(repoDir, driverBin, branchName, headSha) {
  return withTransientWeave(repoDir, driverBin, ({ driverCmd, removeTransient }) => {
    const res = git(repoDir, [
      '--no-replace-objects', '-c', 'merge.weave.name=Weave semantic merge',
      '-c', `merge.weave.driver=${driverCmd}`,
      'merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)}) via CollabHub v11`,
    ], { env: { ...process.env, WEAVE_EVENT: '1' }, allowFail: true });
    if (res.ok) {
      const weaveEvents = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).filter((l) => l.includes('weave-event:'));
      return { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'weave', weave_events: weaveEvents, fallback_used: false };
    }
    git(repoDir, ['merge', '--abort'], { allowFail: true });
    removeTransient();
    const fb = git(repoDir, ['--no-replace-objects', 'merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)}) (git 3-way fallback)`], { allowFail: true });
    if (fb.ok) return { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'git-ort-fallback', weave_events: [], fallback_used: true };
    git(repoDir, ['merge', '--abort'], { allowFail: true });
    return { ok: false, error: (fb.stderr || fb.stdout || res.stderr || res.stdout).slice(0, 240) };
  });
}

function runPlainGitMerge(repoDir, branchName, headSha) {
  const res = git(repoDir, ['--no-replace-objects', 'merge', '--no-ff', headSha, '-m', `Merge ${branchName} (${headSha.slice(0, 8)})`], { allowFail: true });
  if (res.ok) return { ok: true, merged_sha: getHeadSha(repoDir, 'HEAD'), driver: 'git-ort', weave_events: [], fallback_used: false };
  git(repoDir, ['merge', '--abort'], { allowFail: true });
  return { ok: false, error: (res.stderr || res.stdout).slice(0, 240) };
}

export function removeWorktree(db, {
  repoDir, worktreePath, branchName = null, deleteBranch = false,
  approvalId = null, branchApprovalId = null, actor = 'system', surface = 'cli',
} = {}) {
  const dirty = isWorktreeDirty(worktreePath);
  if (deleteBranch && branchName) assertSafeGitRef(branchName);
  const dirtyOpts = {
    targetId: worktreePath,
    summary: `Force-remove dirty worktree ${path.basename(worktreePath)}`,
    payload: { repo_dir: path.resolve(repoDir), worktree_path: path.resolve(worktreePath) },
    approvalId, actor, surface,
  };
  const branchOpts = {
    targetId: branchName,
    summary: `Delete git branch ${branchName}`,
    payload: { repo_dir: path.resolve(repoDir), branch_name: branchName },
    approvalId: dirty ? branchApprovalId : (branchApprovalId || approvalId), actor, surface,
  };
  if (dirty) return rejectUnsafeOperation(db, 'delete_dirty_worktree', dirtyOpts);
  if (deleteBranch && branchName) return rejectUnsafeOperation(db, 'delete_branch', branchOpts);
  if (worktreePath && fs.existsSync(worktreePath)) {
    git(repoDir, ['worktree', 'remove', worktreePath]);
    const srtWinPath = process.platform === 'win32' ? getToolPath('srt-win') : null;
    if (srtWinPath) releaseWindowsSrtWriteRoots({ srtWinPath, forgetRoots: [worktreePath] });
  }
  return { ok: true, removed_worktree: worktreePath, deleted_branch: false, was_dirty: false };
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

// Use the common base and each reviewed snapshot. No synthetic commit, shared
// index, branch move or checkout of the user's files.
export function composeSnapshots(repo, heads, root) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, 'index') };
  const read = (...args) => git(repo, ['--no-replace-objects', '-c', 'core.fsmonitor=false', ...args], {env}).stdout.trim();
  const [first, ...others] = heads;
  read('read-tree','--no-sparse-checkout', first.head_sha);
  let tree = read('write-tree');
  for (const next of others) {
    read('read-tree','--no-sparse-checkout','-i','-m', first.base_sha, tree, next.head_sha);
    tree = read('write-tree');
  }
  // Never materialize external links or incomplete submodules.
  if (read('ls-files','--stage','-z').split('\0').some(line => line && !/^100(?:644|755) /.test(line))) {
    throw makeError('UNSUPPORTED_COMPOSITION', 'Only regular file snapshots can be verified together.');
  }
  const dir = path.join(root,'files');
  fs.mkdirSync(dir);
  read('checkout-index','-a','--prefix=' + dir.split(path.sep).join('/') + '/');
  const verify = () => {
    try { read('--work-tree=' + dir,'diff','--no-ext-diff','--quiet',tree,'--'); }
    catch { throw makeError('COMPOSITION_CHANGED','Combined files differ from the checked tree.'); }
  };
  verify();
  return { dir, tree, verify };
}
