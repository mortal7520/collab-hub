import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeGitRev, makeError, resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { listAgents } from '../core/db.mjs';
import { runEngineTurn, selectEngine } from '../core/engines.mjs';
import { getToolPath } from '../core/tools.mjs';

// P1-8: Ambiguous multi-vendor pools cannot satisfy strict cross-family blind review
const AMBIGUOUS_FAMILIES = new Set(['multi', 'api-pool', 'muse', 'unknown']);

function assertCrossFamily(authorFamily, reviewerFamily) {
  const a = String(authorFamily || '').trim().toLowerCase();
  const r = String(reviewerFamily || '').trim().toLowerCase();
  if (!a || !r) throw makeError('MISSING_FAMILY', 'Both author_family and reviewer_family are required');
  if (AMBIGUOUS_FAMILIES.has(a)) {
    throw makeError('AMBIGUOUS_AUTHOR_FAMILY', `Author family "${a}" is multi-vendor/ambiguous and cannot guarantee cross-family separation`);
  }
  if (AMBIGUOUS_FAMILIES.has(r)) {
    throw makeError('AMBIGUOUS_REVIEWER_FAMILY', `Reviewer family "${r}" is multi-vendor/ambiguous and cannot guarantee cross-family independence`);
  }
  if (a === r) {
    throw makeError('SAME_FAMILY_REVIEW_FORBIDDEN', `Cross-family review required: author family "${a}" cannot be reviewed by same family "${r}"`);
  }
  return true;
}

function inferAuthorFromGitCommit(repoDir, headRef) {
  try {
    // Only inspect author name, author email, and git trailers (not freeform commit body); reject ambiguous multi-family hits
    const meta = execFileSync('git', ['log', '-1', '--format=%an%n%ae%n%(trailers:only)', headRef], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).toLowerCase();
    const hits = [];
    if (/\bclaude\b|anthropic/i.test(meta)) hits.push('claude');
    if (/\bcodex\b|openai/i.test(meta)) hits.push('codex');
    if (/\bantigravity\b|\bagy\b|\bgemini\b/i.test(meta)) hits.push('agy');
    return hits.length === 1 ? hits[0] : null;
  } catch { /* ignore */ }
  return null;
}

function resolveGitSha(repoDir, ref) {
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoDir, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

/**
 * Derive author from authoritative server state (SQLite task row bound to branch tip -> branch -> git commit metadata).
 * Rejects caller-supplied authorMember AND rejects task_id whose bound branch tip does not match headRef!
 */
function resolveServerAuthor(db, repoDir, { taskId = null, headRef = 'HEAD', authorMember = null, agents = [] } = {}) {
  let derived = null;
  let source = null;

  if (taskId) {
    const row = db.prepare('SELECT id, member, branch_name FROM tasks WHERE id = ?').get(String(taskId));
    if (!row) throw makeError('TASK_NOT_FOUND', `Review task_id not found: ${taskId}`);
    if (!row.branch_name) {
      throw makeError('TASK_BRANCH_UNBOUND', `Task "${taskId}" has no recorded branch_name and cannot authorize head_ref "${headRef}"`, { status_code: 403 });
    }
    const reqSha = resolveGitSha(repoDir, headRef);
    const taskSha = resolveGitSha(repoDir, row.branch_name);
    if (!reqSha || !taskSha || reqSha !== taskSha) {
      throw makeError('AUTHOR_MISMATCH', `Requested head_ref "${headRef}" (${reqSha || 'missing'}) does not match task "${taskId}" branch "${row.branch_name}" (${taskSha || 'missing'})`, { status_code: 403 });
    }
    derived = row.member;
    source = 'task_db';
  } else {
    let branchName = headRef;
    if (headRef === 'HEAD') {
      try {
        branchName = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      } catch { /* detached */ }
    }
    const byBranch = branchName ? db.prepare('SELECT member FROM tasks WHERE branch_name = ? ORDER BY updated_at DESC LIMIT 1').get(branchName) : null;
    if (byBranch?.member) {
      derived = byBranch.member;
      source = 'branch_task_db';
    } else {
      const m = /^collab\/([a-z0-9_-]+)\//i.exec(String(branchName || ''));
      if (m) { derived = m[1].toLowerCase(); source = 'collab_branch'; }
      else {
        const fromGit = inferAuthorFromGitCommit(repoDir, headRef);
        if (fromGit) { derived = fromGit; source = 'git_commit_meta'; }
      }
    }
  }

  if (!derived) {
    throw makeError('AUTHOR_UNVERIFIABLE', 'Server cannot verify commit author (caller declaration is untrusted): pass task_id, review a collab/<member>/<task> branch, or commit with identifiable agent metadata', { status_code: 403 });
  }
  if (authorMember && String(authorMember) !== derived) {
    throw makeError('AUTHOR_MISMATCH', `Declared author "${authorMember}" contradicts server-derived author "${derived}" (${source})`, { status_code: 403 });
  }
  const author = agents.find((a) => a.id === derived);
  if (!author) throw makeError('UNKNOWN_AUTHOR', `Derived author "${derived}" is not a registered engine`);
  return { author, author_source: source };
}

function prepareSemRange(baseRef, headRef, cfg) {
  const semBin = getToolPath('sem', cfg);
  if (!semBin) return { semBin: null, range: '' };
  assertSafeGitRev(baseRef);
  assertSafeGitRev(headRef);
  return { semBin, range: `${baseRef}..${headRef}` };
}

/**
 * P1-8: Never silently falls back to working-tree diff when an explicit commit range fails.
 */
export function runSemDiff(repoDir, { baseRef = 'HEAD~1', headRef = 'HEAD', cfg = resolveRuntimeConfig() } = {}) {
  const { semBin, range } = prepareSemRange(baseRef, headRef, cfg);
  if (!semBin) return { ok: false, skipped: true, reason: 'sem binary unavailable' };
  try {
    const diffRaw = execFileSync(semBin, ['diff', '--from', baseRef, '--to', headRef, '--json'], {
      cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    let impact = null;
    try {
      const impRaw = execFileSync(semBin, ['impact', '--diff', range, '--tests', '--json'], {
        cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      });
      impact = safeJsonParse(impRaw, { raw: impRaw.trim().slice(0, 4000) });
    } catch { /* impact is optional */ }
    return { ok: true, tool: 'sem', range, diff: safeJsonParse(diffRaw, { raw: diffRaw.trim().slice(0, 8000) }), impact };
  } catch (err) {
    return { ok: false, tool: 'sem', range, error: String(err.stderr || err.message || '').trim().slice(0, 240) };
  }
}

export function runSemCertify(repoDir, { baseRef = 'HEAD~1', headRef = 'HEAD', cfg = resolveRuntimeConfig() } = {}) {
  const { semBin, range } = prepareSemRange(baseRef, headRef, cfg);
  if (!semBin) return { ok: false, skipped: true, reason: 'sem binary unavailable' };
  const r = spawnSync(semBin, ['certify', range, '--json'], {
    cwd: repoDir, encoding: 'utf8', timeout: 25000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  if (!r.error && r.status === 0) {
    return { ok: true, tool: 'sem:certify', range, certificate: safeJsonParse(r.stdout, { raw: String(r.stdout || '').trim().slice(0, 6000) }) };
  }
  return { ok: false, tool: 'sem:certify', range, error: String(r.stderr || r.error?.message || '').trim().slice(0, 240) };
}

export function selectAffectedTests(repoDir, { baseRef = 'HEAD~1', headRef = 'HEAD', cfg = resolveRuntimeConfig() } = {}) {
  const { semBin, range } = prepareSemRange(baseRef, headRef, cfg);
  if (!semBin) return { ok: false, skipped: true, tests: [], reason: 'sem binary unavailable' };
  const r = spawnSync(semBin, ['impact', '--diff', range, '--tests', '--json'], {
    cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = safeJsonParse(r.stdout, null);
  const tests = Array.isArray(parsed?.tests) ? parsed.tests : (Array.isArray(parsed) ? parsed : []);
  return { ok: !r.error && r.status === 0, tool: 'sem:impact-tests', range, tests, raw: parsed || String(r.stdout || '').trim().slice(0, 2000) };
}

export function runFallowCheck(repoDir, { changedSince = null, cfg = resolveRuntimeConfig() } = {}) {
  const bin = getToolPath('fallow', cfg);
  if (!bin) return { ok: false, skipped: true, reason: 'fallow binary unavailable' };
  const args = changedSince
    ? ['audit', '--changed-since', assertSafeGitRev(changedSince), '--format', 'json']
    : ['--format', 'json'];
  const r = spawnSync(bin, args, { cwd: repoDir, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  const parsed = safeJsonParse(String(r.stdout || ''), null);
  if (parsed) return { ok: !r.error && r.status === 0, tool: changedSince ? 'fallow:audit' : 'fallow', findings: r.status !== 0, report: parsed };
  return { ok: false, tool: 'fallow', error: String(r.stderr || r.error?.message || '').trim().slice(0, 240) };
}

/**
 * Local gem (WriteHub :5292): optional real fact-lock provenance check (strictly loopback, fail-open if offline).
 */
export async function checkWriteHubFactLock({ draftText = '', evidenceText = '', env = process.env } = {}) {
  const rawUrl = String(env.COLLAB_HUB_WRITEHUB_URL || 'http://127.0.0.1:5292').trim();
  let baseUrl = 'http://127.0.0.1:5292';
  try {
    const u = new URL(rawUrl);
    if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) baseUrl = u.origin;
  } catch { /* use default */ }
  if (!String(draftText || '').trim() || !String(evidenceText || '').trim()) {
    return { ok: true, skipped: true, reason: 'empty_input' };
  }
  try {
    const res = await fetch(`${baseUrl}/api/fact`, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'verify', text: String(draftText).slice(0, 24000), evidence_text: String(evidenceText).slice(0, 24000) }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return { ok: false, skipped: true, reason: `HTTP ${res.status}` };
    const data = safeJsonParse(await res.text(), null);
    if (!data) return { ok: false, skipped: true, reason: 'invalid_json' };
    return { ok: true, tool: 'writehub:fact-lock', passed: data.passed !== false && Number(data.blocking_count || 0) === 0, ...data };
  } catch (err) {
    return { ok: false, skipped: true, reason: `WriteHub unavailable (${err.message})` };
  }
}

/**
 * Optional read-only code-diff compression via real caveman-engine.
 * STRICT RULE (OpenClaw lesson): ONLY compresses read-only code diff, NEVER instructions or gates!
 */
export function compressReadOnlyDiff(diffText, cfg = resolveRuntimeConfig()) {
  const raw = String(diffText || '');
  if (raw.length < 2000) return { compressed: false, text: raw, reason: 'below_threshold' };
  const bin = getToolPath('caveman-engine', cfg);
  if (!bin) return { compressed: false, text: raw, reason: 'caveman-engine unavailable' };
  try {
    const r = spawnSync(bin, ['compress'], {
      input: raw, encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    const out = String(r.stdout || '');
    const metaLine = String(r.stderr || '').split(/\r?\n/).find((l) => l.trim().startsWith('{')) || '';
    const meta = safeJsonParse(metaLine, {});
    if (r.status === 0 && out.trim() && out.length < raw.length) {
      return {
        compressed: true, text: out,
        recovery_handle: meta?.recovery_handle || null,
        tokens_before: meta?.tokens_before || null,
        tokens_after: meta?.tokens_after || null,
      };
    }
    return { compressed: false, text: raw, reason: r.status === 0 ? 'no_reduction' : 'caveman_nonzero' };
  } catch {
    return { compressed: false, text: raw, reason: 'caveman_exec_failed' };
  }
}

export function retrieveCavemanHandle(handle, cfg = resolveRuntimeConfig()) {
  if (!handle || !/^[A-Za-z0-9_-]{6,80}$/.test(String(handle))) {
    throw makeError('INVALID_HANDLE', `Invalid caveman recovery handle: "${handle}"`);
  }
  const bin = getToolPath('caveman-engine', cfg);
  if (!bin) return { ok: false, skipped: true, reason: 'caveman-engine unavailable' };
  const r = spawnSync(bin, ['retrieve', String(handle)], { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return { ok: !r.error && r.status === 0, handle, text: String(r.stdout || ''), error: r.status === 0 ? null : String(r.stderr || '').trim().slice(0, 200) };
}

function detectHostAuthorMember(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_CI) return 'codex';
  if (env.GEMINI_CLI || env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return 'gemini';
  if (env.ANTIGRAVITY_AGENT || env.AGY_SESSION_ID) return 'agy';
  return null;
}

const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.|$)|id_rsa|id_ed25519|.*credentials.*)|(?:\.pem|\.key|\.p12|\.pfx)$/i;

function readUntrackedDiffs(repoDir, maxTotal = 12000) {
  let list = [];
  try {
    list = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean);
  } catch { return ''; }
  const parts = [];
  let used = 0;
  for (const rel of list) {
    if (used >= maxTotal || SECRET_FILE_RE.test(rel.replaceAll('\\', '/'))) continue;
    try {
      const buf = fs.readFileSync(path.join(repoDir, rel));
      if (buf.includes(0)) continue;
      const body = buf.toString('utf8').slice(0, Math.min(4000, maxTotal - used));
      parts.push(`diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n${body.split(/\r?\n/).map((l) => `+${l}`).join('\n')}`);
      used += body.length;
    } catch { /* ignore unreadable */ }
  }
  return parts.join('\n');
}

function buildBlindReviewPacket({
  repoDir, baseRef = 'HEAD~1', headRef = 'HEAD', spec = '', workingTree = false,
  authorFamily = '', reviewerFamily = '', compressDiff = false, maxDiffChars = 24000,
  cfg = resolveRuntimeConfig(),
} = {}) {
  if (authorFamily && reviewerFamily) assertCrossFamily(authorFamily, reviewerFamily);
  let range = 'WORKING_TREE..HEAD';
  let stat = '';
  let rawDiff = '';
  let sem = { ok: false, skipped: true, reason: 'working_tree' };
  let cert = { ok: false, skipped: true, reason: 'working_tree' };
  let fallow = { ok: false, skipped: true, reason: 'working_tree' };

  if (workingTree) {
    const hasHead = Boolean(resolveGitSha(repoDir, 'HEAD'));
    const wtStat = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim() : '(unborn HEAD)';
    const untrackedStatus = execFileSync('git', ['status', '--short', '--untracked-files=normal'], { cwd: repoDir, encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    stat = [wtStat, untrackedStatus ? `Status:\n${untrackedStatus}` : ''].filter(Boolean).join('\n');
    const trackedDiff = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }) : '';
    const untrackedDiff = readUntrackedDiffs(repoDir);
    rawDiff = [trackedDiff, untrackedDiff].filter(Boolean).join('\n');
    fallow = hasHead ? runFallowCheck(repoDir, { changedSince: 'HEAD', cfg }) : fallow;
  } else {
    assertSafeGitRev(baseRef);
    assertSafeGitRev(headRef);
    let effectiveBase = baseRef;
    try {
      const mb = execFileSync('git', ['merge-base', baseRef, headRef], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
      if (mb) effectiveBase = mb;
    } catch { /* single-branch HEAD~1..HEAD has direct ancestor */ }
    range = `${effectiveBase}..${headRef}`;
    stat = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', range], { cwd: repoDir, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
    rawDiff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', range], { cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    sem = runSemDiff(repoDir, { baseRef: effectiveBase, headRef, cfg });
    cert = runSemCertify(repoDir, { baseRef: effectiveBase, headRef, cfg });
    fallow = runFallowCheck(repoDir, { changedSince: effectiveBase, cfg });
  }
  const diffTruncated = rawDiff.length > maxDiffChars;
  const clippedDiff = diffTruncated ? `${rawDiff.slice(0, maxDiffChars)}\n... [truncated ${rawDiff.length - maxDiffChars} chars]` : rawDiff;
  const diffView = compressDiff ? compressReadOnlyDiff(clippedDiff, cfg) : { compressed: false, text: clippedDiff };

  const prompt = [
    '# Independent Blind Review (Zero Author Transcript)',
    'Evaluate strictly against the Specification and Diff below. Reject scope creep, disabled tests, or hidden regressions.',
    '',
    '## Specification (Uncompressed)',
    String(spec || '(no spec provided)').trim(),
    '',
    '## Diff Stat',
    stat || '(empty)',
    '',
    '## Semantic Review Certificate (sem certify / diff)',
    cert.ok ? JSON.stringify(cert.certificate).slice(0, 6000) : (sem.ok ? JSON.stringify(sem.diff).slice(0, 6000) : `(sem unavailable: ${sem.reason || sem.error})`),
    '',
    '## Static Delta Audit (fallow audit)',
    fallow.report ? JSON.stringify(fallow.report).slice(0, 3000) : `(fallow skipped: ${fallow.reason || fallow.error || 'n/a'})`,
    '',
    '## Unified Diff',
    diffView.text || '(empty)',
  ].join('\n');

  return {
    range, stat, sem, cert, fallow, diff_truncated: diffTruncated,
    diff_compressed: Boolean(diffView.compressed),
    recovery_handle: diffView.recovery_handle || null,
    contains_author_transcript: false,
    prompt,
  };
}

export async function runBlindReview(db, {
  repoDir, baseRef = 'HEAD~1', headRef = 'HEAD', spec = '', taskId = null, workingTree = false,
  authorMember = null, reviewerMember = 'auto', compressDiff = false,
  execute = false, verifyFactLock = false, testExecutor = null, cfg = resolveRuntimeConfig(),
} = {}) {
  const agents = listAgents(db);
  let author;
  let author_source;
  if (workingTree) {
    if (taskId) throw makeError('INVALID_REVIEW_MODE', 'working_tree review cannot be combined with tracked task_id verification', { status_code: 400 });
    const hostAuthor = detectHostAuthorMember();
    const declared = String(authorMember || '').trim().toLowerCase();
    if (hostAuthor && declared && declared !== hostAuthor) {
      throw makeError('AUTHOR_MISMATCH', `Declared author "${declared}" contradicts detected host environment "${hostAuthor}"`, { status_code: 403 });
    }
    const detected = hostAuthor || declared;
    if (!detected) throw makeError('AUTHOR_UNVERIFIABLE', 'Working-tree review requires --author <claude|codex|gemini|agy> or a detected host environment', { status_code: 403 });
    author = agents.find((a) => a.id === detected);
    if (!author) throw makeError('UNKNOWN_AUTHOR', `Unknown author "${detected}"`);
    author_source = hostAuthor ? 'working_tree_host' : 'working_tree_declared';
  } else {
    assertSafeGitRev(headRef);
    ({ author, author_source } = resolveServerAuthor(db, repoDir, { taskId, headRef, authorMember, agents }));
  }
  const verifiedCommitAuthor = !workingTree;
  const authorFamily = author.family;
  if (AMBIGUOUS_FAMILIES.has(authorFamily)) {
    throw makeError('AMBIGUOUS_AUTHOR_FAMILY', `Author "${author.id}" has ambiguous family "${authorFamily}" and cannot guarantee cross-family separation`);
  }

  let reviewer;
  if (reviewerMember && reviewerMember !== 'auto') {
    reviewer = agents.find((a) => a.id === reviewerMember);
    if (!reviewer) throw makeError('REVIEWER_NOT_FOUND', `Unknown reviewer "${reviewerMember}"`);
    assertCrossFamily(authorFamily, reviewer.family);
  } else {
    const excluded = agents.filter((a) => a.family === authorFamily || AMBIGUOUS_FAMILIES.has(a.family) || a.capabilities.includes('remote_cloud')).map((a) => a.id);
    reviewer = selectEngine(db, { member: 'auto', role: 'reviewer', intent: 'review', exclude: excluded }).agent;
    assertCrossFamily(authorFamily, reviewer.family);
  }

  const packet = buildBlindReviewPacket({
    repoDir, baseRef, headRef, spec, workingTree, authorFamily, reviewerFamily: reviewer.family, compressDiff, cfg,
  });

  if (!execute) {
    return { ok: true, executed: false, author: author.id, author_source, verified_commit_author: verifiedCommitAuthor, author_family: authorFamily, reviewer: reviewer.id, reviewer_family: reviewer.family, packet };
  }

  const turn = await runEngineTurn(db, reviewer, {
    cwd: repoDir, prompt: packet.prompt, intent: 'review', cfg, testExecutor,
  });
  const factLock = verifyFactLock ? await checkWriteHubFactLock({ draftText: turn.text, evidenceText: `${packet.stat}\n${packet.prompt}` }) : null;
  return {
    ok: true, executed: true, author: author.id, author_source, verified_commit_author: verifiedCommitAuthor, author_family: authorFamily,
    reviewer: reviewer.id, reviewer_family: reviewer.family,
    sem_ok: packet.sem.ok, diff_truncated: packet.diff_truncated,
    contains_author_transcript: false,
    ...(factLock ? { fact_lock: factLock } : {}),
    review_text: turn.text,
  };
}
