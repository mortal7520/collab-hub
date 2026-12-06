import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  claimApprovalForExecutionTx, computeApprovalPayloadHash, createApprovalRequest,
  evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx,
} from './approval-gates.mjs';
import { WORKTREE_DIR, assertValidAgentId, assertValidGitRef, assertValidTaskId, resolveProjectDir, toWslPath } from './config.mjs';
import { isProcessAlive, isRegisteredAgent, logEvent } from './db.mjs';
import { TEST_FILE_RE, scanDiffForTestTampering } from './diff-guards.mjs';
import { recordEvidenceReceipt } from './dual-graph.mjs';
import { auditDeliverableQuality } from './quality-gate.mjs';
import { callCapabilitySync, ensureKernelPacksBooted, resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { makeError, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';

const execFileAsync = promisify(execFile);

const normRepoPath = (p) => {
  const clean = String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
};

function normalizeRepoIdentity(repoDir) {
  let resolved = String(repoDir || '').trim();
  if (!resolved) return '';
  try { resolved = (fs.realpathSync.native || fs.realpathSync)(resolved); }
  catch { try { resolved = path.resolve(resolved); } catch { /* fallback to trimmed string */ } }
  return normRepoPath(resolved);
}

function buildMergeReceiptMarker({ repoDir, baseRef, targetSha }) {
  const repoDigest = createHash('sha256').update(normalizeRepoIdentity(repoDir), 'utf8').digest('hex').slice(0, 24);
  return `[merge-target repo=${repoDigest} base=refs/heads/${baseRef} sha=${targetSha}]`;
}

export function allocateIsolatedPort(db, taskId, excludePorts = new Set()) {
  const basePort = 15000 + (createHash('sha256').update(String(taskId || ''), 'utf8').digest().readUInt16BE(0) % 15000);
  let usedPorts = new Set();
  try {
    const rows = db.prepare("SELECT isolated_port FROM worktrees WHERE state = 'active' AND isolated_port IS NOT NULL").all();
    usedPorts = new Set(rows.map((r) => Number(r.isolated_port)).filter(Number.isInteger));
  } catch { /* ignore */ }
  for (let offset = 0; offset < 15000; offset += 1) {
    const candidate = 15000 + ((basePort - 15000 + offset) % 15000);
    if (!usedPorts.has(candidate) && !excludePorts.has(candidate)) return candidate;
  }
  throw makeError('WORKTREE_PORT_EXHAUSTED', 'WORKTREE_PORT_EXHAUSTED: No free isolated worktree port in [15000, 29999]');
}

function syncWorktreeIncludeFiles(repoTopLevel, wtPath) {
  const incFile = path.join(repoTopLevel, '.worktreeinclude');
  if (!fs.existsSync(incFile)) return [];
  const realRepo = fs.realpathSync(repoTopLevel), realWt = fs.realpathSync(wtPath);
  const copied = [];
  for (const rawLine of fs.readFileSync(incFile, 'utf8').split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry || entry.startsWith('#') || entry.includes('\0') || path.isAbsolute(entry) || entry.includes('..') || /(^|[\\/])\.git([\\/]|$)/i.test(entry)) continue;
    const src = path.resolve(realRepo, entry);
    const rel = path.relative(realRepo, src);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(src)) continue;
    const realSrc = fs.realpathSync(src);
    const realRel = path.relative(realRepo, realSrc);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) continue;
    const st = fs.statSync(realSrc);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
    const dst = path.resolve(realWt, realRel);
    const dstRel = path.relative(realWt, dst);
    if (!dstRel || dstRel.startsWith('..') || path.isAbsolute(dstRel)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const dirRel = path.relative(realWt, fs.realpathSync(path.dirname(dst)));
    if (dirRel.startsWith('..') || path.isAbsolute(dirRel)) continue;
    if (fs.existsSync(dst) && fs.lstatSync(dst).isSymbolicLink()) continue;
    fs.copyFileSync(realSrc, dst);
    copied.push(realRel.replaceAll('\\', '/'));
  }
  return copied;
}

const VERIFY_PRESETS = Object.freeze({
  'node-test': () => ({ cmd: process.execPath, args: ['--test'] }),
  'npm-test': () => ({ cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['test'] }),
  'pytest': () => ({ cmd: 'pytest', args: ['-q'] }),
  'cargo-test': () => ({ cmd: 'cargo', args: ['test'] }),
  'go-test': () => ({ cmd: 'go', args: ['./...'] }),
});

function detectVerifyPreset(wtPath) {
  const pkgPath = path.join(wtPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = safeJsonParse(fs.readFileSync(pkgPath, 'utf8'), null);
    if (pkg?.scripts?.test && /node\s+--test/.test(pkg.scripts.test)) return 'node-test';
    if (pkg?.scripts?.test) return 'npm-test';
    return 'node-test';
  }
  if (fs.existsSync(path.join(wtPath, 'Cargo.toml'))) return 'cargo-test';
  if (fs.existsSync(path.join(wtPath, 'go.mod'))) return 'go-test';
  if (fs.existsSync(path.join(wtPath, 'pyproject.toml')) || fs.existsSync(path.join(wtPath, 'pytest.ini'))) return 'pytest';
  return 'node-test';
}

function healWslWorktreeConfig(cwd) {
  if (process.platform !== 'win32' || !cwd) return;
  try {
    const cfgPath = path.join(cwd, '.git', 'config');
    if (!fs.existsSync(cfgPath) || !fs.statSync(cfgPath).isFile()) return;
    const raw = fs.readFileSync(cfgPath, 'utf8');
    if (!/^[ \t]*worktree[ \t]*=[ \t]*\/mnt\/[a-z]\//im.test(raw)) return;
    const cleaned = raw.replace(/^[ \t]*worktree[ \t]*=[ \t]*\/mnt\/[a-z]\/[^\r\n]*\r?\n?/gim, '');
    if (cleaned !== raw) {
      const tmp = `${cfgPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, cleaned, 'utf8');
      fs.renameSync(tmp, cfgPath);
    }
  } catch { /* best-effort */ }
}

const gitOpts = (cwd, timeout) => ({
  cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 10 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
});

function git(cwd, args, { timeout = 60000 } = {}) {
  healWslWorktreeConfig(cwd);
  return execFileSync('git', ['--no-optional-locks', ...args], gitOpts(cwd, timeout)).trim();
}

function gitStatus(cwd, args, { timeout = 30000 } = {}) {
  healWslWorktreeConfig(cwd);
  const res = spawnSync('git', ['--no-optional-locks', ...args], gitOpts(cwd, timeout));
  if (res.error || res.status === null) {
    throw makeError('GIT_EXEC_ERROR', `GIT_EXEC_ERROR: git ${args.join(' ')} failed (${res.error?.message || res.signal || 'unknown'})`);
  }
  return { status: res.status, stdout: String(res.stdout || '').trim(), stderr: String(res.stderr || '').trim() };
}

function approvalMatchesWorktreeMerge(apr, { safeTask, normRepoDir, baseRef, targetSha, expectedPayloadSha256 }) {
  if (!apr || apr.action_type !== 'worktree_merge' || !targetSha || !expectedPayloadSha256) return false;
  if (String(apr.payload_sha256 || '') !== expectedPayloadSha256) return false;
  const prev = safeJsonParse(apr.payload_preview_json, {});
  const res = safeJsonParse(apr.resume_payload_json, {});
  const aprTask = String(prev.task_id || res.taskId || res.task_id || '').trim();
  const aprRepo = String(prev.repo_dir || apr.project_dir || '').trim();
  return Boolean(
    aprTask === safeTask && aprRepo && normRepoPath(aprRepo) === normRepoDir
    && String(prev.base_ref || '').trim() === baseRef && String(prev.head_sha || '').trim() === targetSha,
  );
}

const repoBucketName = (topLevel) => `${path.basename(topLevel).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32) || 'repo'}-${createHash('sha1').update(topLevel.toLowerCase()).digest('hex').slice(0, 8)}`;

function withRepoLock(repoDir, fn) {
  const lockPath = path.join(git(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'collabhub-merge.lock');
  const lockToken = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  const acquire = () => {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, at: nowIso() })); }
    finally { fs.closeSync(fd); }
  };
  try {
    acquire();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    let staleReclaimed = false;
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (info?.pid && !isProcessAlive(info.pid)) {
        const tomb = `${lockPath}.stale.${process.pid}.${Date.now()}`;
        fs.renameSync(lockPath, tomb);
        try { fs.unlinkSync(tomb); } catch { /* ignore tomb cleanup error */ }
        acquire();
        staleReclaimed = true;
      }
    } catch { /* another racer won or lock is live */ }
    if (!staleReclaimed) throw new Error(`Repository merge lock held (${lockPath}). Wait for concurrent merge to finish or inspect stale lock.`);
  }
  try { return fn(); }
  finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur?.token === lockToken) fs.unlinkSync(lockPath);
    } catch { /* ignore lock release race */ }
  }
}

export function createWorktree(db, { repoDir, taskId, member, baseRef = null, worktreeRoot = WORKTREE_DIR, workspaceRoot }) {
  const vcsSlot = resolveEffectiveSlotProvider('vcs_backend');
  if (vcsSlot.provider === 'noop') throw makeError('VCS_BACKEND_NOOP', 'VCS_BACKEND_NOOP: vcs_backend capability slot is swapped to "noop"; git worktree creation disabled', { slot: vcsSlot });
  if (vcsSlot.provider !== 'git-worktree') throw makeError('VCS_BACKEND_UNSUPPORTED', `VCS_BACKEND_UNSUPPORTED: vcs_backend provider "${vcsSlot.provider}" is not available on this host`, { slot: vcsSlot });

  const safeTask = assertValidTaskId(taskId, 'task_id');
  const safeMember = assertValidAgentId(member);
  if (!isRegisteredAgent(db, safeMember)) throw new Error(`Unknown or disabled agent: ${safeMember}`);
  const resolved = resolveProjectDir(repoDir, { requireSubdir: true, workspaceRoot, extraRoots: [worktreeRoot] });
  const rawTop = git(resolved.windows, ['rev-parse', '--show-toplevel']);
  const topLevel = process.platform === 'win32' ? rawTop.replaceAll('/', '\\') : rawTop;
  resolveProjectDir(topLevel, { requireSubdir: true, workspaceRoot, extraRoots: [worktreeRoot] });

  const existing = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (existing && existing.state === 'active' && fs.existsSync(existing.worktree_path)) return existing;

  let currentBranch;
  if (baseRef) {
    currentBranch = assertValidGitRef(baseRef);
    git(topLevel, ['rev-parse', '--verify', '--quiet', `${currentBranch}^{commit}`]);
  } else {
    currentBranch = assertValidGitRef(git(topLevel, ['rev-parse', '--abbrev-ref', 'HEAD']));
  }

  const branchName = assertValidGitRef(`collab/${safeMember}/${safeTask}`);
  const wtPath = path.join(worktreeRoot, repoBucketName(topLevel), safeTask);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  git(topLevel, ['worktree', 'prune']);
  const branchExists = gitStatus(topLevel, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]).status === 0;
  git(topLevel, branchExists ? ['worktree', 'add', '--', wtPath, branchName] : ['worktree', 'add', '-b', branchName, '--', wtPath, currentBranch]);

  resolveProjectDir(wtPath, { requireSubdir: true, workspaceRoot, extraRoots: [worktreeRoot] });
  const syncedFiles = syncWorktreeIncludeFiles(topLevel, wtPath);
  const wslPath = toWslPath(wtPath);

  const excludePorts = new Set();
  let isolatedPort = null;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const now = nowIso();
    try {
      isolatedPort = runInTx(db, () => {
        const liveExisting = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
        let candidatePort = null;
        if (liveExisting?.isolated_port) {
          const prevPort = Number(liveExisting.isolated_port);
          const clash = db.prepare("SELECT task_id FROM worktrees WHERE state = 'active' AND isolated_port = ? AND task_id != ?").get(prevPort, safeTask);
          if (!clash && !excludePorts.has(prevPort)) candidatePort = prevPort;
        }
        if (!candidatePort) candidatePort = allocateIsolatedPort(db, safeTask, excludePorts);
        db.prepare(`
          INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, isolated_port, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET
            repo_dir = excluded.repo_dir, worktree_path = excluded.worktree_path, wsl_path = excluded.wsl_path,
            branch_name = excluded.branch_name, base_ref = excluded.base_ref, state = 'active',
            isolated_port = excluded.isolated_port, updated_at = excluded.updated_at
        `).run(safeTask, topLevel, wtPath, wslPath, branchName, safeMember, currentBranch, candidatePort, now, now);
        return candidatePort;
      });
      break;
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(String(err?.message || '')) && /isolated_port/i.test(String(err?.message || '')) && attempt < 15) {
        for (const r of db.prepare("SELECT isolated_port FROM worktrees WHERE state = 'active' AND isolated_port IS NOT NULL").all()) {
          excludePorts.add(Number(r.isolated_port));
        }
        continue;
      }
      throw err;
    }
  }

  logEvent(db, { taskId: safeTask, eventType: 'worktree.created', actor: safeMember, payload: { wtPath, branchName, baseRef: currentBranch, syncedFiles, isolatedPort } });
  tryLogProjectRoom(db, topLevel, { actor: safeMember, kind: 'worktree', message: `Created worktree \`${safeTask}\` on branch \`${branchName}\` (port ${isolatedPort})` });
  return {
    ...db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask),
    synced_files: syncedFiles, isolated_port: isolatedPort,
    isolated_env: { COLLAB_WORKTREE_ID: safeTask, COLLAB_WORKTREE_PORT: String(isolatedPort), PORT: String(isolatedPort) },
  };
}

export async function verifyWorktree(db, { taskId, preset = 'auto', timeoutSec = 90 } = {}) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw new Error(`Worktree not found for task_id=${safeTask}`);
  if (!fs.existsSync(row.worktree_path)) throw new Error(`Worktree directory missing: ${row.worktree_path}`);

  const chosen = preset === 'auto' ? detectVerifyPreset(row.worktree_path) : preset;
  const builder = VERIFY_PRESETS[chosen];
  if (!builder) throw new Error(`Unsupported verify preset "${chosen}". Allowed: auto, ${Object.keys(VERIFY_PRESETS).join(', ')}`);

  const headSha = git(row.worktree_path, ['rev-parse', 'HEAD']);
  const { cmd, args } = builder();
  const started = Date.now();
  const timeoutMs = Math.max(5, Math.min(300, Number(timeoutSec) || 90)) * 1000;
  const isolatedEnv = row.isolated_port
    ? { COLLAB_WORKTREE_ID: safeTask, COLLAB_WORKTREE_PORT: String(row.isolated_port), PORT: String(row.isolated_port) }
    : {};

  let passed = false, exitCode = 0, output = '';
  try {
    const res = await execFileAsync(cmd, args, {
      cwd: row.worktree_path, env: { ...process.env, ...isolatedEnv },
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    passed = true;
    output = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  } catch (err) {
    exitCode = typeof err.code === 'number' ? err.code : 1;
    output = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
  }

  const durationMs = Date.now() - started;
  const status = passed ? 'passed' : 'failed';
  const summary = `${chosen}: ${status} (${durationMs}ms, head=${headSha.slice(0, 10)})`;
  db.prepare('UPDATE worktrees SET verified_head_sha = ?, verify_status = ?, verify_summary = ?, updated_at = ? WHERE task_id = ?')
    .run(headSha, status, summary, nowIso(), safeTask);

  let receiptId = null;
  try {
    receiptId = recordEvidenceReceipt(db, {
      project: path.basename(String(row.repo_dir || '')) || '*', taskId: safeTask, kind: 'test_run',
      actor: row.member || 'collab-hub', summary, commandOrRef: `${cmd} ${args.join(' ')}`,
      exitCode, payloadText: output.slice(0, 16000),
    }).receipt_id;
  } catch { /* best-effort */ }

  let qualityGate = null;
  try {
    const baseRef = assertValidGitRef(row.base_ref);
    const diffNames = (() => {
      try { return gitStatus(row.worktree_path, ['diff', '--name-only', `${baseRef}...HEAD`, '--']).stdout; } catch { return ''; }
    })() || (() => {
      try { return gitStatus(row.worktree_path, ['diff', '--name-only', '--']).stdout; } catch { return ''; }
    })();
    const untrackedNames = (() => {
      try { return gitStatus(row.worktree_path, ['ls-files', '--others', '--exclude-standard']).stdout; } catch { return ''; }
    })();
    const candidateNames = new Set([diffNames, untrackedNames].flatMap((b) => String(b || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)));
    const existingChanged = [...candidateNames].filter((rel) => { try { return fs.existsSync(path.join(row.worktree_path, rel)); } catch { return false; } });
    const qa = auditDeliverableQuality(db, {
      projectDir: row.worktree_path, files: existingChanged.length ? existingChanged : null,
      project: path.basename(String(row.repo_dir || '')) || '*', recordReceipt: false, workspaceRoot: row.worktree_path,
    });
    qualityGate = { score: qa.score, grade: qa.grade, verdict: qa.verdict, summary: qa.summary, counts: qa.counts, top_findings: qa.findings.slice(0, 5) };
  } catch { /* best-effort quality audit overlay */ }

  logEvent(db, { taskId: safeTask, eventType: `worktree.verify_${status}`, actor: row.member, payload: { preset: chosen, headSha, durationMs, exitCode, receipt_id: receiptId, quality_verdict: qualityGate?.verdict || null } });
  return {
    task_id: safeTask, branch_name: row.branch_name, preset: chosen, head_sha: headSha, passed, status,
    exit_code: exitCode, duration_ms: durationMs, isolated_port: row.isolated_port ?? null,
    receipt_id: receiptId, quality_gate: qualityGate, output: output.slice(0, 12000), truncated: output.length > 12000,
  };
}

export function reviewWorktree(db, { taskId, maxDiffChars = 12000 }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw new Error(`Worktree not found for task_id=${safeTask}`);
  if (!fs.existsSync(row.worktree_path)) return { ...row, exists: false, warning: 'Worktree directory is missing on disk' };

  const baseRef = assertValidGitRef(row.base_ref);
  const headSha = git(row.worktree_path, ['rev-parse', 'HEAD']);
  const statusShort = git(row.worktree_path, ['status', '--short']);
  const commits = git(row.worktree_path, ['log', '--oneline', `${baseRef}..HEAD`, '--']);
  const committedStat = git(row.worktree_path, ['diff', '--stat', `${baseRef}...HEAD`, '--']);
  const uncommittedStat = git(row.worktree_path, ['diff', '--stat', '--']);
  let diffPreview = git(row.worktree_path, ['diff', `${baseRef}...HEAD`, '--']) || git(row.worktree_path, ['diff', '--']);
  const truncated = diffPreview.length > maxDiffChars;
  if (truncated) diffPreview = diffPreview.slice(0, maxDiffChars) + '\n... [diff truncated]';

  db.prepare('UPDATE worktrees SET reviewed_head_sha = ?, updated_at = ? WHERE task_id = ?').run(headSha, nowIso(), safeTask);
  return {
    ...row, reviewed_head_sha: headSha, exists: true, dirty: Boolean(statusShort), status_short: statusShort,
    commits: commits ? commits.split('\n') : [], committed_stat: committedStat, uncommitted_stat: uncommittedStat,
    diff_preview: diffPreview, diff_truncated: truncated,
  };
}

function resolveWorktreeMergeBase(wtPath, baseRef) {
  const mb = gitStatus(wtPath, ['merge-base', baseRef, 'HEAD']);
  if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim();
  const rev = gitStatus(wtPath, ['rev-parse', baseRef]);
  return (rev.status === 0 && rev.stdout.trim()) ? rev.stdout.trim() : 'HEAD';
}

function sanitizeWorktreeRelPath(rawPath) {
  const clean = String(rawPath || '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!clean || clean.includes('\0') || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) {
    throw makeError('INVALID_WORKTREE_PATH', 'Invalid relative file path for worktree diff', { statusCode: 400 });
  }
  const segs = clean.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..') || segs[0].toLowerCase() === '.git') {
    throw makeError('INVALID_WORKTREE_PATH', 'Path traversal or .git access blocked for worktree diff', { statusCode: 400 });
  }
  return segs.join('/');
}

function classifyDiffRisk(filePath) {
  const p = String(filePath || '');
  if (TEST_FILE_RE.test(p)) return { risk: 'high', risk_reason: 'test_file' };
  if (/(?:^|\/)(?:auth|security|secret|token|permission|approval|worktree|dashboard|migration|schema|routes?-v\d+|db\.m?js)/i.test(p)) {
    return { risk: 'high', risk_reason: 'security_or_core' };
  }
  if (/(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$|^public\/dist\/|^docs\/|\.md$/i.test(p)) {
    return { risk: 'low', risk_reason: 'docs_or_lockfile' };
  }
  return { risk: 'medium', risk_reason: 'source_code' };
}

function buildSyntheticAddedPatch(relPath, content) {
  const lines = String(content || '').split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${Math.max(1, lines.length)} @@\n${lines.map((l) => `+${l}`).join('\n')}`;
}

export function getWorktreeDiffManifest(db, { taskId }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw makeError('WORKTREE_NOT_FOUND', `Worktree not found for task_id=${safeTask}`, { statusCode: 404 });
  if (!fs.existsSync(row.worktree_path)) {
    return {
      task_id: safeTask, member: row.member, branch_name: row.branch_name, base_ref: row.base_ref,
      exists: false, review_status: 'missing', files: [], commits: [],
      tamper_scan: { tampered: false, severity: 'none', findings_count: 0, findings: [], files_checked: 0 },
    };
  }

  const wtPath = row.worktree_path, baseRef = assertValidGitRef(row.base_ref);
  const headSha = gitStatus(wtPath, ['rev-parse', 'HEAD']).stdout.trim() || '';
  const mergeBase = resolveWorktreeMergeBase(wtPath, baseRef);
  const statusShort = gitStatus(wtPath, ['status', '--short']).stdout.trim();
  const commitsRes = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'log', '--oneline', `${mergeBase}..HEAD`, '--']);
  const commits = commitsRes.status === 0 && commitsRes.stdout.trim() ? commitsRes.stdout.trim().split(/\r?\n/) : [];

  const fileMap = new Map();
  const nsRes = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'diff', '--name-status', '--find-renames', mergeBase, '--']);
  if (nsRes.status === 0 && nsRes.stdout.trim()) {
    for (const line of nsRes.stdout.trim().split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const ch = parts[0].trim()[0];
      if ((ch === 'R' || ch === 'C') && parts.length >= 3) {
        fileMap.set(parts[2].trim(), { path: parts[2].trim(), prev_path: parts[1].trim(), status: 'renamed', additions: 0, deletions: 0, binary: false });
      } else {
        const curPath = parts[1].trim();
        fileMap.set(curPath, { path: curPath, prev_path: null, status: ch === 'A' ? 'added' : (ch === 'D' ? 'deleted' : 'modified'), additions: 0, deletions: 0, binary: false });
      }
    }
  }

  const numRes = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'diff', '--numstat', '--find-renames', mergeBase, '--']);
  if (numRes.status === 0 && numRes.stdout.trim()) {
    for (const line of numRes.stdout.trim().split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const curPath = (parts.length >= 4 ? parts[3] : parts[2]).trim();
      const existing = fileMap.get(curPath) || { path: curPath, prev_path: null, status: 'modified', additions: 0, deletions: 0, binary: false };
      if (parts[0].trim() === '-' || parts[1].trim() === '-') existing.binary = true;
      else { existing.additions = Number(parts[0].trim()) || 0; existing.deletions = Number(parts[1].trim()) || 0; }
      fileMap.set(curPath, existing);
    }
  }

  const realWt = fs.realpathSync(wtPath);
  const untrackedRes = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard']);
  if (untrackedRes.status === 0 && untrackedRes.stdout.trim()) {
    for (const line of untrackedRes.stdout.trim().split(/\r?\n/)) {
      const rel = line.trim().replaceAll('\\', '/');
      if (!rel || fileMap.has(rel)) continue;
      let adds = 0, isBin = false;
      try {
        const abs = path.resolve(realWt, rel);
        if (abs.startsWith(realWt + path.sep) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const buf = fs.readFileSync(abs);
          isBin = buf.subarray(0, 8192).includes(0);
          if (!isBin) adds = buf.toString('utf8').split(/\r?\n/).length;
        }
      } catch { /* ignore unreadable untracked */ }
      fileMap.set(rel, { path: rel, prev_path: null, status: 'untracked', additions: adds, deletions: 0, binary: isBin });
    }
  }

  const commentCounts = new Map();
  try {
    for (const c of db.prepare('SELECT file_path, status FROM worktree_comments WHERE task_id = ?').all(safeTask)) {
      const cur = commentCounts.get(c.file_path) || { open: 0, sent: 0, resolved: 0 };
      cur[c.status === 'resolved' ? 'resolved' : c.status === 'sent' ? 'sent' : 'open'] += 1;
      commentCounts.set(c.file_path, cur);
    }
  } catch { /* ignore comment table errors */ }

  const riskRank = { high: 0, medium: 1, low: 2 };
  const files = [...fileMap.values()].map((f) => {
    const cc = commentCounts.get(f.path) || { open: 0, sent: 0, resolved: 0 };
    return { ...f, ...classifyDiffRisk(f.path), open_comments: cc.open, sent_comments: cc.sent, resolved_comments: cc.resolved };
  }).sort((a, b) => (riskRank[a.risk] - riskRank[b.risk]) || a.path.localeCompare(b.path));

  const testFiles = files.filter((f) => TEST_FILE_RE.test(f.path) && !f.binary);
  let combinedTestDiff = '';
  if (testFiles.length > 0) {
    const trackedTests = testFiles.filter((f) => f.status !== 'untracked').map((f) => f.path).slice(0, 20);
    if (trackedTests.length > 0) {
      const td = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'diff', '-U2', mergeBase, '--', ...trackedTests]);
      if (td.status === 0) combinedTestDiff += td.stdout.slice(0, 200_000);
    }
    for (const uf of testFiles.filter((f) => f.status === 'untracked').slice(0, 10)) {
      try {
        const abs = path.resolve(realWt, uf.path);
        if (abs.startsWith(realWt + path.sep) && fs.existsSync(abs) && fs.statSync(abs).size <= 200_000) {
          combinedTestDiff += `\n${buildSyntheticAddedPatch(uf.path, fs.readFileSync(abs, 'utf8'))}\n`;
        }
      } catch { /* ignore */ }
    }
  }
  const tamperRaw = combinedTestDiff ? scanDiffForTestTampering(combinedTestDiff) : { tampered: false, severity: 'none', findings_count: 0, findings: [] };

  return {
    task_id: safeTask, member: row.member, branch_name: row.branch_name, base_ref: baseRef, merge_base: mergeBase,
    head_sha: headSha, reviewed_head_sha: row.reviewed_head_sha || null, verified_head_sha: row.verified_head_sha || null,
    verify_status: row.verify_status || 'pending',
    review_status: row.reviewed_head_sha ? (row.reviewed_head_sha === headSha ? 'reviewed_current' : 'stale_head') : 'unreviewed',
    exists: true, dirty: Boolean(statusShort), commits, files_count: files.length,
    total_additions: files.reduce((s, f) => s + f.additions, 0), total_deletions: files.reduce((s, f) => s + f.deletions, 0),
    files, tamper_scan: { ...tamperRaw, files_checked: testFiles.length },
  };
}

export function getWorktreeFileDiff(db, { taskId, filePath, prevPath = null }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const relPath = sanitizeWorktreeRelPath(filePath);
  const relPrev = prevPath ? sanitizeWorktreeRelPath(prevPath) : relPath;
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw makeError('WORKTREE_NOT_FOUND', `Worktree not found for task_id=${safeTask}`, { statusCode: 404 });
  if (!fs.existsSync(row.worktree_path)) throw makeError('WORKTREE_MISSING', `Worktree directory missing for task_id=${safeTask}`, { statusCode: 404 });

  const wtPath = row.worktree_path, realWt = fs.realpathSync(wtPath);
  const mergeBase = resolveWorktreeMergeBase(wtPath, assertValidGitRef(row.base_ref));
  const oldShow = gitStatus(wtPath, ['show', `${mergeBase}:${relPrev}`]);
  const oldExists = oldShow.status === 0;
  let oldContent = oldExists ? oldShow.stdout : '';

  const targetAbs = path.resolve(realWt, relPath);
  if (!targetAbs.startsWith(realWt + path.sep)) throw makeError('WORKTREE_PATH_ESCAPE', 'Resolved path escapes worktree boundary', { statusCode: 400 });

  let newContent = '', newExists = false, binary = false, truncated = false;
  const MAX_FILE_BYTES = 512 * 1024;
  if (fs.existsSync(targetAbs)) {
    const realTarget = fs.realpathSync(targetAbs);
    if (!realTarget.startsWith(realWt + path.sep)) throw makeError('WORKTREE_SYMLINK_ESCAPE', 'Symlink path escapes worktree boundary', { statusCode: 400 });
    const st = fs.statSync(realTarget);
    if (st.isFile()) {
      newExists = true;
      if (st.size > MAX_FILE_BYTES) {
        truncated = true;
        newContent = `[File truncated: ${st.size} bytes exceeds 512 KB preview limit]`;
      } else {
        const buf = fs.readFileSync(realTarget);
        if (buf.subarray(0, 8192).includes(0)) binary = true;
        else newContent = buf.toString('utf8');
      }
    }
  }
  if (oldContent.length > MAX_FILE_BYTES) {
    truncated = true;
    oldContent = oldContent.slice(0, MAX_FILE_BYTES) + '\n[oldContent truncated at 512 KB]';
  }

  let patch = '';
  if (!binary && !truncated) {
    if (!oldExists && newExists) patch = buildSyntheticAddedPatch(relPath, newContent);
    else {
      const diffRes = gitStatus(wtPath, ['-c', 'core.quotepath=false', 'diff', '-U3', mergeBase, '--', relPath]);
      patch = diffRes.status === 0 ? diffRes.stdout : '';
    }
  }

  const comments = db.prepare('SELECT * FROM worktree_comments WHERE task_id = ? AND file_path = ? ORDER BY line_no ASC, id ASC').all(safeTask, relPath);
  return {
    task_id: safeTask, path: relPath, prev_path: relPrev !== relPath ? relPrev : null,
    status: !oldExists && newExists ? 'added' : (oldExists && !newExists ? 'deleted' : 'modified'),
    binary, truncated, oldContent: binary ? '' : oldContent, newContent: binary ? '' : newContent, patch, comments,
  };
}

function runDeferredMergeCleanup(db, { safeTask, receiptId, mergedEventId, catchErrors = false }) {
  if (!receiptId || !mergedEventId) {
    const missing = [!receiptId ? 'merge evidence receipt' : null, !mergedEventId ? 'worktree.merged audit event' : null].filter(Boolean);
    return { cleaned: false, cleanupWarning: `Cleanup deferred: ${missing.join(' and ')} could not be persisted; retry reconcileWorktreeMerge.` };
  }
  try {
    const cleanRes = cleanupWorktree(db, { taskId: safeTask, force: false, deleteBranch: true });
    return { cleaned: cleanRes.cleaned, cleanupWarning: cleanRes.branch_warning || null };
  } catch (err) {
    if (!catchErrors) throw err;
    return { cleaned: false, cleanupWarning: String(err.message || err) };
  }
}

export function mergeWorktree(db, { taskId, confirmed = false, cleanup = true, requireVerified = false, approvalId = null }) {
  if (confirmed !== true) throw new Error('Merging a worktree into the main repository requires confirmed=true after reviewing diff and tests.');
  ensureKernelPacksBooted();
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw new Error(`Worktree not found for task_id=${safeTask}`);
  if (row.state !== 'active') throw new Error(`Worktree ${safeTask} is in state=${row.state}, not active`);
  if (!fs.existsSync(row.worktree_path)) throw new Error(`Worktree directory missing: ${row.worktree_path}`);

  const baseRef = assertValidGitRef(row.base_ref);
  const branchName = assertValidGitRef(row.branch_name);

  return withRepoLock(row.repo_dir, () => {
    const mainHead = git(row.repo_dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (mainHead !== baseRef) throw new Error(`Main repo is currently on branch "${mainHead}", expected base_ref "${baseRef}". Switch branch before merging.`);
    const wtHead = git(row.worktree_path, ['rev-parse', 'HEAD']);
    if (!row.reviewed_head_sha) throw new Error('Must call collab_worktree_review before merging so the exact commit SHA is recorded and verified.');
    if (wtHead !== row.reviewed_head_sha) throw new Error(`Worktree HEAD changed after review (reviewed=${row.reviewed_head_sha.slice(0, 12)}, current=${wtHead.slice(0, 12)}). Re-run collab_worktree_review before merging.`);
    if (row.verify_status === 'failed' && row.verified_head_sha === wtHead) throw new Error(`Worktree test verification failed on HEAD ${wtHead.slice(0, 12)} (${row.verify_summary || 'failed'}). Fix tests and re-run collab_worktree_verify before merging.`);
    if (requireVerified && (row.verify_status !== 'passed' || row.verified_head_sha !== wtHead)) throw new Error(`Worktree requires passing collab_worktree_verify on current HEAD ${wtHead.slice(0, 12)} before merging.`);
    if (git(row.worktree_path, ['status', '--porcelain'])) throw new Error('Worktree has uncommitted changes. Commit or discard them inside the worktree before merging.');
    if (git(row.repo_dir, ['status', '--porcelain'])) throw new Error('Main repository has uncommitted changes. Keep main clean before merging a worktree branch.');

    const preMergeHead = git(row.repo_dir, ['rev-parse', 'HEAD']);
    const gate = evaluateExecutionGates(db, {
      actionType: 'worktree_merge', member: row.member, role: 'implementer', projectDir: row.repo_dir,
      title: branchName, prompt: wtHead, reservePaths: [branchName], extra: { task_id: safeTask, base_ref: baseRef }, approvalId,
    });
    if (gate.decision === 'deny') throw makeError(gate.code || 'EXECUTION_BRAKE_DENIED', `EXECUTION_BRAKE_DENIED: ${gate.reason}`, { gate });
    if (gate.decision === 'require_approval') {
      const approval = createApprovalRequest(db, {
        actionType: 'worktree_merge', riskLevel: gate.matched_brake?.risk_level || 'high',
        actor: row.member || 'collab-hub', member: row.member, projectDir: row.repo_dir,
        summary: `Merge worktree ${safeTask} (${branchName} @ ${wtHead.slice(0, 10)})`,
        payloadSha256: gate.payload_sha256,
        payloadPreview: { task_id: safeTask, branch_name: branchName, base_ref: baseRef, head_sha: wtHead, pre_merge_head: preMergeHead, repo_dir: row.repo_dir },
        resumePayload: { taskId: safeTask, confirmed: true, cleanup, requireVerified },
        matchedBrakeId: gate.matched_brake?.brake_id || null,
      });
      throw makeError('APPROVAL_REQUIRED', `APPROVAL_REQUIRED: ${gate.reason} (approval_id=${approval.approval_id})`, { approval, gate });
    }

    const claimedApproval = Boolean(gate.consume_approval && approvalId);
    if (claimedApproval) {
      runInTx(db, () => claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'worktree_merge', expectedPayloadSha256: gate.payload_sha256 }));
    }

    let mergeOutput;
    try {
      const mergeConfigArgs = [];
      try { const st = gitStatus(row.repo_dir, ['config', '--get', 'user.name']); if (st.status !== 0 || !st.stdout) mergeConfigArgs.push('-c', 'user.name=CollabHub'); } catch { /* ignore */ }
      try { const st = gitStatus(row.repo_dir, ['config', '--get', 'user.email']); if (st.status !== 0 || !st.stdout) mergeConfigArgs.push('-c', 'user.email=collab-hub@local'); } catch { /* ignore */ }
      mergeOutput = git(row.repo_dir, [...mergeConfigArgs, 'merge', '--no-ff', wtHead, '-m', `Merge collab worktree ${row.task_id} (${row.member})`]);
    } catch (gitErr) {
      if (claimedApproval) {
        let headUnchangedAndNotMerged = false;
        try {
          const mhSt = gitStatus(row.repo_dir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
          const headSt = gitStatus(row.repo_dir, ['rev-parse', 'HEAD']);
          const ancSt = gitStatus(row.repo_dir, ['merge-base', '--is-ancestor', wtHead, `refs/heads/${baseRef}`]);
          headUnchangedAndNotMerged = mhSt.status === 1 && headSt.status === 0 && headSt.stdout === preMergeHead && ancSt.status === 1;
        } catch { headUnchangedAndNotMerged = false; }
        if (headUnchangedAndNotMerged) {
          try { runInTx(db, () => releaseClaimedApprovalTx(db, { approvalId })); } catch { /* best-effort rollback */ }
        }
      }
      throw gitErr;
    }

    const appliedUpgrades = runInTx(db, () => {
      if (claimedApproval) finalizeApprovalExecutionTx(db, { approvalId });
      db.prepare("UPDATE worktrees SET state = 'merged', updated_at = ? WHERE task_id = ?").run(nowIso(), safeTask);
      return callCapabilitySync('self-evolution:mark-worktree-applied', { db, taskId: safeTask }, { fallback: [] });
    });
    callCapabilitySync('self-evolution:export-side-effects', { db, upgrades: appliedUpgrades, taskId: safeTask, opts: { repoDir: row.repo_dir } }, { fallback: null });

    const mergeMarker = buildMergeReceiptMarker({ repoDir: row.repo_dir, baseRef, targetSha: wtHead });
    let receiptId = null;
    try {
      receiptId = recordEvidenceReceipt(db, {
        project: path.basename(String(row.repo_dir || '')) || '*', taskId: safeTask, kind: 'git_diff',
        actor: row.member || 'collab-hub', summary: `Merged ${branchName} @ ${wtHead.slice(0, 10)}`,
        commandOrRef: `git merge --no-ff ${wtHead} -> refs/heads/${baseRef}`, exitCode: 0,
        payloadText: `${mergeMarker}\n${String(mergeOutput || `Merged ${wtHead}`)}`.slice(0, 16000),
      }).receipt_id;
    } catch { /* best-effort */ }
    const mergedEventId = receiptId
      ? logEvent(db, { taskId: safeTask, eventType: 'worktree.merged', actor: row.member, payload: { branch: branchName, base_ref: baseRef, head_sha: wtHead, receipt_id: receiptId } })
      : 0;
    tryLogProjectRoom(db, row.repo_dir, { actor: row.member, kind: 'merge', message: `Merged worktree \`${safeTask}\` (\`${branchName}\` @ ${wtHead.slice(0, 10)})` });

    const { cleaned, cleanupWarning } = cleanup
      ? runDeferredMergeCleanup(db, { safeTask, receiptId, mergedEventId, catchErrors: false })
      : { cleaned: false, cleanupWarning: null };
    return {
      merged: true, cleaned, cleanup_warning: cleanupWarning, branch_name: branchName, repo_dir: row.repo_dir,
      merge_output: mergeOutput, receipt_id: receiptId, applied_upgrades: appliedUpgrades.map((u) => u.item_id),
    };
  });
}

export function cleanupWorktree(db, { taskId, force = false, deleteBranch = false }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!row) throw new Error(`Worktree not found for task_id=${safeTask}`);
  const branchName = assertValidGitRef(row.branch_name);

  if (fs.existsSync(row.worktree_path)) git(row.repo_dir, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', row.worktree_path]);
  else git(row.repo_dir, ['worktree', 'prune']);

  let branchDeleted = false, branchWarning = null;
  if (deleteBranch) {
    try { git(row.repo_dir, ['branch', force ? '-D' : '-d', '--', branchName]); branchDeleted = true; }
    catch (err) { branchWarning = `Branch ${branchName} not deleted (${err.message.split('\n')[0]})`; }
  }
  db.prepare("UPDATE worktrees SET state = 'cleaned', updated_at = ? WHERE task_id = ?").run(nowIso(), safeTask);
  logEvent(db, { taskId: safeTask, eventType: 'worktree.cleaned', actor: row.member, payload: { deleteBranch, branchDeleted, branchWarning } });
  return { cleaned: true, task_id: safeTask, branch_name: branchName, branch_deleted: branchDeleted, branch_warning: branchWarning };
}

export const listWorktrees = (db, { state = null } = {}) => (
  state
    ? db.prepare('SELECT * FROM worktrees WHERE state = ? ORDER BY updated_at DESC').all(state)
    : db.prepare('SELECT * FROM worktrees ORDER BY updated_at DESC').all()
);

export function reconcileWorktreeMerge(db, { taskId, approvalId = null, cleanup = false } = {}) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const initialRow = db.prepare('SELECT repo_dir FROM worktrees WHERE task_id = ?').get(safeTask);
  if (!initialRow) throw new Error(`Worktree not found for task_id=${safeTask}`);

  return withRepoLock(initialRow.repo_dir, () => {
    const row = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(safeTask);
    if (!row) throw new Error(`Worktree not found for task_id=${safeTask}`);
    const baseRef = assertValidGitRef(row.base_ref), branchName = assertValidGitRef(row.branch_name), normRepoDir = normRepoPath(row.repo_dir);

    const baseTipSt = gitStatus(row.repo_dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseRef}`]);
    if (baseTipSt.status !== 0) throw makeError('GIT_RECONCILE_ERROR', `GIT_RECONCILE_ERROR: Target branch refs/heads/${baseRef} does not exist (${baseTipSt.stderr || `exit ${baseTipSt.status}`})`);
    const baseTipSha = baseTipSt.stdout;

    let targetSha = row.reviewed_head_sha || null;
    if (!targetSha && row.worktree_path && fs.existsSync(row.worktree_path)) {
      const wtHeadSt = gitStatus(row.worktree_path, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      if (wtHeadSt.status === 0) targetSha = wtHeadSt.stdout;
    }
    if (!targetSha) {
      const brSt = gitStatus(row.repo_dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
      if (brSt.status === 0) targetSha = brSt.stdout;
    }

    const mhSt = gitStatus(row.repo_dir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
    if (mhSt.status !== 0 && mhSt.status !== 1) throw makeError('GIT_RECONCILE_ERROR', `GIT_RECONCILE_ERROR: git MERGE_HEAD check returned exit=${mhSt.status}: ${mhSt.stderr}`);
    const hasMergeHead = mhSt.status === 0;

    let isMerged = row.state === 'merged';
    if (!isMerged) {
      if (targetSha) {
        const objSt = gitStatus(row.repo_dir, ['rev-parse', '--verify', '--quiet', `${targetSha}^{commit}`]);
        if (objSt.status !== 0) throw makeError('GIT_RECONCILE_ERROR', `GIT_RECONCILE_ERROR: Commit ${targetSha} missing from repository (${objSt.stderr || `exit ${objSt.status}`})`);
        const ancSt = gitStatus(row.repo_dir, ['merge-base', '--is-ancestor', targetSha, `refs/heads/${baseRef}`]);
        if (ancSt.status !== 0 && ancSt.status !== 1) throw makeError('GIT_RECONCILE_ERROR', `GIT_RECONCILE_ERROR: git merge-base returned exit=${ancSt.status}: ${ancSt.stderr}`);
        isMerged = ancSt.status === 0;
      } else if (row.state !== 'cleaned') {
        throw makeError('GIT_RECONCILE_ERROR', `GIT_RECONCILE_ERROR: Cannot determine reviewed commit SHA for worktree ${safeTask}`);
      }
    }

    const expectedPayloadSha256 = targetSha
      ? computeApprovalPayloadHash({
          actionType: 'worktree_merge', member: row.member, role: 'implementer', projectDir: row.repo_dir,
          title: branchName, prompt: targetSha, reservePaths: [branchName], extra: { task_id: safeTask, base_ref: baseRef },
        })
      : null;

    let execApr = null;
    if (approvalId) {
      const apr = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId));
      if (!apr) throw makeError('APPROVAL_NOT_FOUND', `Approval request not found: ${approvalId}`);
      if (apr.action_type !== 'worktree_merge') throw makeError('APPROVAL_ACTION_MISMATCH', `APPROVAL_ACTION_MISMATCH: Expected worktree_merge, got ${apr.action_type}`);
      if (!approvalMatchesWorktreeMerge(apr, { safeTask, normRepoDir, baseRef, targetSha, expectedPayloadSha256 })) {
        throw makeError('APPROVAL_PAYLOAD_MISMATCH', `APPROVAL_PAYLOAD_MISMATCH: Approval ${approvalId} is not bound to worktree ${safeTask} (${baseRef} @ ${targetSha || 'unknown'})`);
      }
      if (apr.status === 'executing') execApr = apr;
    } else if (expectedPayloadSha256) {
      const candidates = db.prepare("SELECT * FROM approval_requests WHERE action_type = 'worktree_merge' AND status = 'executing' AND payload_sha256 = ? ORDER BY updated_at DESC").all(expectedPayloadSha256);
      execApr = candidates.find((c) => approvalMatchesWorktreeMerge(c, { safeTask, normRepoDir, baseRef, targetSha, expectedPayloadSha256 })) || null;
    }

    if (hasMergeHead) {
      return {
        reconciled: false, outcome: 'merge_in_progress', task_id: safeTask, base_ref: baseRef, head_sha: baseTipSha,
        worktree_state: row.state, approval_id: execApr?.approval_id || null, approval_status: execApr?.status || null,
      };
    }

    const cleanedResult = (approvalStatus) => ({
      reconciled: true, outcome: 'already_cleaned', task_id: safeTask, base_ref: baseRef, head_sha: baseTipSha,
      worktree_state: 'cleaned', approval_id: execApr?.approval_id || null, approval_status: approvalStatus,
      receipt_id: null, applied_upgrades: [], cleaned: true, cleanup_warning: null,
    });

    if (row.state === 'cleaned') {
      let finalized = false, released = false;
      if (execApr) {
        runInTx(db, () => {
          if (isMerged) { finalizeApprovalExecutionTx(db, { approvalId: execApr.approval_id }); finalized = true; }
          else released = releaseClaimedApprovalTx(db, { approvalId: execApr.approval_id }).released;
        });
      }
      return cleanedResult(finalized ? 'consumed' : released ? 'approved' : null);
    }

    if (isMerged) {
      let finalized = false, latestWasCleaned = false, transitionedToMerged = false, appliedUpgrades = [];
      ensureKernelPacksBooted();
      runInTx(db, () => {
        if (execApr) { finalizeApprovalExecutionTx(db, { approvalId: execApr.approval_id }); finalized = true; }
        const latestState = db.prepare('SELECT state FROM worktrees WHERE task_id = ?').get(safeTask)?.state;
        if (latestState === 'cleaned') { latestWasCleaned = true; return; }
        if (latestState && latestState !== 'merged') {
          transitionedToMerged = Number(db.prepare("UPDATE worktrees SET state = 'merged', updated_at = ? WHERE task_id = ? AND state NOT IN ('merged', 'cleaned')").run(nowIso(), safeTask).changes || 0) === 1;
        }
        appliedUpgrades = callCapabilitySync('self-evolution:mark-worktree-applied', { db, taskId: safeTask }, { fallback: [] });
      });
      if (latestWasCleaned) return cleanedResult(finalized ? 'consumed' : null);
      callCapabilitySync('self-evolution:export-side-effects', { db, upgrades: appliedUpgrades, taskId: safeTask, opts: { repoDir: row.repo_dir } }, { fallback: null });

      const expectedProject = path.basename(String(row.repo_dir || '')) || '*';
      const effectiveSha = targetSha || baseTipSha;
      const expectedMarker = buildMergeReceiptMarker({ repoDir: row.repo_dir, baseRef, targetSha: effectiveSha });
      const expectedReconcileCmd = `git merge-base --is-ancestor ${effectiveSha} refs/heads/${baseRef}`;
      const expectedMergeCmd = targetSha ? `git merge --no-ff ${targetSha} -> refs/heads/${baseRef}` : expectedReconcileCmd;
      const candidateReceipts = db.prepare(`
        SELECT receipt_id, payload_text FROM evidence_receipts
        WHERE task_id = ? AND project = ? AND kind = 'git_diff' AND exit_code = 0 AND verified = 1 AND (command_or_ref = ? OR command_or_ref = ?)
        ORDER BY created_at DESC LIMIT 20
      `).all(safeTask, expectedProject, expectedMergeCmd, expectedReconcileCmd);
      let receiptId = candidateReceipts.find((r) => String(r.payload_text || '').split(/\r?\n/, 1)[0] === expectedMarker)?.receipt_id || null;
      if (!receiptId) {
        try {
          receiptId = recordEvidenceReceipt(db, {
            project: expectedProject, taskId: safeTask, kind: 'git_diff', actor: row.member || 'collab-hub',
            summary: `Reconciled merge ${row.branch_name} into ${baseRef} @ ${effectiveSha.slice(0, 10)}`,
            commandOrRef: expectedReconcileCmd, exitCode: 0,
            payloadText: `${expectedMarker}\nReconciled merge for ${safeTask} on refs/heads/${baseRef} (${baseTipSha})`,
          }).receipt_id;
        } catch { /* best-effort */ }
      }

      const existingMergedEvents = db.prepare("SELECT id, payload_json FROM events WHERE task_id = ? AND event_type = 'worktree.merged' ORDER BY id DESC LIMIT 20").all(safeTask);
      const matchedMergedEvent = receiptId
        ? existingMergedEvents.find((ev) => {
            const p = safeJsonParse(ev.payload_json, null);
            return Boolean(p && typeof p === 'object' && p.receipt_id === receiptId && p.base_ref === baseRef && p.head_sha === effectiveSha);
          })
        : null;
      let mergedEventId = Number(matchedMergedEvent?.id || 0);
      if (receiptId && (transitionedToMerged || !mergedEventId)) {
        const loggedId = logEvent(db, {
          taskId: safeTask, eventType: 'worktree.merged', actor: row.member,
          payload: { branch: row.branch_name, base_ref: baseRef, head_sha: effectiveSha, receipt_id: receiptId, reconciled: true },
        });
        if (loggedId > 0) mergedEventId = loggedId;
        tryLogProjectRoom(db, row.repo_dir, { actor: row.member, kind: 'merge', message: `Reconciled merged worktree \`${safeTask}\` (\`${row.branch_name}\` -> \`${baseRef}\`)` });
      }

      const { cleaned, cleanupWarning } = cleanup
        ? runDeferredMergeCleanup(db, { safeTask, receiptId, mergedEventId, catchErrors: true })
        : { cleaned: false, cleanupWarning: null };
      return {
        reconciled: true, outcome: 'merged_finalized', task_id: safeTask, base_ref: baseRef, head_sha: baseTipSha,
        worktree_state: cleaned ? 'cleaned' : 'merged', approval_id: execApr?.approval_id || null,
        approval_status: finalized ? 'consumed' : null, receipt_id: receiptId,
        applied_upgrades: appliedUpgrades.map((u) => u.item_id), cleaned, cleanup_warning: cleanupWarning,
      };
    }

    const released = execApr ? runInTx(db, () => releaseClaimedApprovalTx(db, { approvalId: execApr.approval_id }).released) : false;
    return {
      reconciled: true, outcome: 'not_merged_released', task_id: safeTask, base_ref: baseRef, head_sha: baseTipSha,
      worktree_state: row.state, approval_id: execApr?.approval_id || null, approval_status: released ? 'approved' : null,
    };
  });
}
