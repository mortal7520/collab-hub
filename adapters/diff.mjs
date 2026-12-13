import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeGitRev, makeError, resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { SECRET_FILE_RE } from '../core/sandbox.mjs';
import { getToolPath } from '../core/tools.mjs';
import { unwrapWinNpmShim } from '../drivers/cli.mjs';

export function resolveGitSha(repoDir, ref) {
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoDir, encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

function prepareSemRange(baseRef, headRef, cfg) {
  const semBin = getToolPath('sem', cfg);
  if (!semBin) return { semBin: null, range: '' };
  assertSafeGitRev(baseRef);
  assertSafeGitRev(headRef);
  return { semBin, range: `${baseRef}..${headRef}` };
}

export function runSemDiff(repoDir, { baseRef = 'HEAD~1', headRef = 'HEAD', workingTree = false, cfg = resolveRuntimeConfig() } = {}) {
  const semBin = getToolPath('sem', cfg);
  if (!semBin) return { ok: false, skipped: true, reason: 'sem binary unavailable' };
  let range = 'WORKING_TREE';
  const diffArgs = ['diff', '--json'];
  if (!workingTree) {
    assertSafeGitRev(baseRef);
    assertSafeGitRev(headRef);
    range = `${baseRef}..${headRef}`;
    diffArgs.splice(1, 0, '--from', baseRef, '--to', headRef);
  }
  try {
    const diffRaw = execFileSync(semBin, diffArgs, {
      cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    });
    let impact = null;
    if (!workingTree) {
      try {
        const impRaw = execFileSync(semBin, ['impact', '--diff', range, '--tests', '--json'], {
          cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
        });
        impact = safeJsonParse(impRaw, { raw: impRaw.trim().slice(0, 4000) });
      } catch { /* impact is optional */ }
    }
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
  const unwrapped = unwrapWinNpmShim(bin, args);
  const runExe = unwrapped.isShellShim ? (process.env.ComSpec || 'cmd.exe') : unwrapped.exe;
  const runArgs = unwrapped.isShellShim ? ['/d', '/s', '/c', bin, ...args] : unwrapped.args;
  const r = spawnSync(runExe, runArgs, { cwd: repoDir, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  const parsed = safeJsonParse(String(r.stdout || ''), null);
  if (parsed) return { ok: !r.error && r.status === 0, tool: changedSince ? 'fallow:audit' : 'fallow', findings: r.status !== 0, report: parsed };
  return { ok: false, tool: 'fallow', error: String(r.stderr || r.error?.message || '').trim().slice(0, 240) };
}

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
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { ok: false, skipped: true, reason: `HTTP ${res.status}` };
    const data = safeJsonParse(await res.text(), null);
    if (!data || typeof data !== 'object') return { ok: false, skipped: true, reason: 'invalid_json' };
    if (data.ok === false) {
      return { ...data, ok: false, tool: 'writehub:fact-lock', passed: false, reason: String(data.error || data.reason || 'fact_lock_error') };
    }
    const presentPassed = Object.hasOwn(data, 'passed');
    const presentBlocking = Object.hasOwn(data, 'blocking_count');
    const hasPassed = presentPassed && typeof data.passed === 'boolean';
    const hasBlocking = presentBlocking
      && typeof data.blocking_count === 'number'
      && Number.isInteger(data.blocking_count)
      && data.blocking_count >= 0;
    if (presentPassed && !hasPassed) {
      return { ...data, ok: false, unverified: true, tool: 'writehub:fact-lock', passed: false, reason: 'invalid_passed_field' };
    }
    if (presentBlocking && !hasBlocking) {
      return { ...data, ok: false, unverified: true, tool: 'writehub:fact-lock', passed: false, reason: 'invalid_blocking_count_field' };
    }
    if (!hasPassed && !hasBlocking) {
      return { ...data, ok: false, unverified: true, tool: 'writehub:fact-lock', passed: false, reason: 'missing_verdict_fields' };
    }
    const passed = (hasPassed ? data.passed : true) && (hasBlocking ? data.blocking_count === 0 : true);
    return { ...data, ok: true, tool: 'writehub:fact-lock', passed };
  } catch (err) {
    return { ok: false, skipped: true, reason: `WriteHub unavailable (${err.message})` };
  }
}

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

function sanitizeRelativeDiffPath(rel) {
  return String(rel || '')
    .replaceAll('\\', '/')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, '?')
    .replace(/^\/+/, '');
}

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel);
}

function hasSymlinkInRelativePath(rootDir, relPath) {
  const normalized = process.platform === 'win32' ? relPath.replaceAll('\\', '/') : relPath;
  const segs = normalized.split('/').filter(Boolean);
  let cur = rootDir;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function readBoundedFileBytes(filePath, maxBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

const UNTRACKED_PER_FILE_CAP = 4000;
const UNTRACKED_READ_CAP_BYTES = Math.max(8192, UNTRACKED_PER_FILE_CAP * 4 + 1024);
const UNTRACKED_OMITTED_RESERVE = 240;

function listUntrackedFiles(repoDir) {
  try {
    const out = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, files: out.split('\0').filter(Boolean) };
  } catch {
    return { ok: false, files: [] };
  }
}

function inspectUntrackedCandidate(absRepo, rawRel) {
  const relPosix = rawRel.replaceAll('\\', '/');
  const safeRel = sanitizeRelativeDiffPath(rawRel);
  if (!safeRel || SECRET_FILE_RE.test(rawRel) || SECRET_FILE_RE.test(relPosix) || SECRET_FILE_RE.test(safeRel)) {
    return { skip: true, safeRel: '' };
  }
  const fullPath = path.resolve(absRepo, rawRel);
  if (!isInsideDir(absRepo, fullPath)) return { skip: true, safeRel: '' };
  return { skip: false, safeRel, rawRel, fullPath };
}

function statUntrackedRegularFile(absRepo, rawRel, fullPath) {
  try {
    if (hasSymlinkInRelativePath(absRepo, rawRel)) return { skip: true, failed: false, st: null };
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return { skip: true, failed: false, st: null };
    return { skip: false, failed: false, st };
  } catch {
    return { skip: false, failed: true, st: null };
  }
}

function readRegularUntrackedBuffer(fullPath, fileSize) {
  try {
    const buf = fileSize > 0 ? readBoundedFileBytes(fullPath, Math.min(fileSize, UNTRACKED_READ_CAP_BYTES)) : Buffer.alloc(0);
    return { ok: true, binary: buf.includes(0), buf };
  } catch {
    return { ok: false, binary: false, buf: null };
  }
}

function loadUntrackedFile(absRepo, cand) {
  const statRes = statUntrackedRegularFile(absRepo, cand.rawRel, cand.fullPath);
  if (statRes.skip) return { status: 'skip' };
  if (statRes.failed) return { status: 'failed' };
  const readRes = readRegularUntrackedBuffer(cand.fullPath, statRes.st.size);
  if (!readRes.ok) return { status: 'failed' };
  if (readRes.binary) return { status: 'skip' };
  return { status: 'ok', buf: readRes.buf, size: statRes.st.size };
}

function buildUntrackedFraming(safeRel) {
  return {
    header: `diff --git a/${safeRel} b/${safeRel}\nnew file\n--- /dev/null\n+++ b/${safeRel}\n`,
    fileMarker: `\n... [untracked truncated: ${safeRel}]`,
  };
}

function computeUntrackedRemaining(state, safeRel, hasMore) {
  const { header, fileMarker } = buildUntrackedFraming(safeRel);
  const joinCost = state.parts.length ? 1 : 0;
  const reserve = (hasMore || state.failed.length > 0) ? UNTRACKED_OMITTED_RESERVE : 0;
  const remaining = state.maxTotal - state.used - joinCost - reserve;
  return { joinCost, remaining, fits: remaining >= header.length + fileMarker.length + 1 };
}

function formatUntrackedFileChunk(safeRel, buf, fileSize, remaining) {
  const { header, fileMarker } = buildUntrackedFraming(safeRel);
  const rawText = buf.toString('utf8');
  const perFileTruncated = fileSize > buf.length || rawText.length > UNTRACKED_PER_FILE_CAP;
  const sourceText = perFileTruncated ? rawText.slice(0, UNTRACKED_PER_FILE_CAP) : rawText;
  const formattedBody = sourceText.split(/\r?\n/).map((l) => `+${l}`).join('\n');
  if (!perFileTruncated && header.length + formattedBody.length <= remaining) {
    return { chunk: `${header}${formattedBody}`, truncated: false, exhausted: false };
  }
  const maxBody = Math.max(0, remaining - header.length - fileMarker.length);
  const budgetClipped = formattedBody.length > maxBody;
  const body = budgetClipped ? formattedBody.slice(0, maxBody) : formattedBody;
  return { chunk: `${header}${body}${fileMarker}`, truncated: true, exhausted: budgetClipped };
}

function appendUntrackedSummary(parts, maxTotal, used, prefix, verb, items, reserveAfter = 0) {
  if (!items.length) return used;
  const joinCost = parts.length ? 1 : 0;
  const avail = Math.max(0, maxTotal - used - joinCost - reserveAfter);
  if (avail === 0) return used;
  const preview = items.slice(0, 4).join(', ') + (items.length > 4 ? `, +${items.length - 4} more` : '');
  const full = `... [${prefix}: ${items.length} file(s) ${verb}: ${preview}]`;
  const compact = `... [${prefix}: ${items.length} file(s) ${verb}]`;
  let line = full;
  if (line.length > avail) {
    if (avail >= compact.length + 5) line = `${full.slice(0, avail - 4)}...]`;
    else if (avail >= compact.length) line = compact;
    else line = compact.slice(0, avail);
  }
  parts.push(line);
  return used + joinCost + line.length;
}

function collectSingleUntrackedFile(state, absRepo, rawRel, hasMore) {
  const cand = inspectUntrackedCandidate(absRepo, rawRel);
  if (cand.skip) return;
  if (state.exhausted) { state.omitted.push(cand.safeRel); state.truncated = true; return; }
  const budget = computeUntrackedRemaining(state, cand.safeRel, hasMore);
  if (!budget.fits) { state.exhausted = true; state.truncated = true; state.omitted.push(cand.safeRel); return; }
  const loaded = loadUntrackedFile(absRepo, cand);
  if (loaded.status === 'skip') return;
  if (loaded.status === 'failed') { state.failed.push(cand.safeRel); state.truncated = true; return; }
  const formatted = formatUntrackedFileChunk(cand.safeRel, loaded.buf, loaded.size, budget.remaining);
  state.parts.push(formatted.chunk);
  state.used += budget.joinCost + formatted.chunk.length;
  if (formatted.truncated) state.truncated = true;
  if (formatted.exhausted) state.exhausted = true;
}

function readUntrackedDiffs(repoDir, maxTotal = 12000) {
  const listed = listUntrackedFiles(repoDir);
  if (!listed.ok) return { diff: '... [untracked incomplete: enumeration failed]'.slice(0, maxTotal), truncated: true };
  const absRepo = path.resolve(repoDir);
  const state = { parts: [], omitted: [], failed: [], used: 0, maxTotal, truncated: false, exhausted: false };
  for (let i = 0; i < listed.files.length; i += 1) {
    collectSingleUntrackedFile(state, absRepo, listed.files[i], i < listed.files.length - 1);
  }
  if (state.failed.length > 0) {
    state.truncated = true;
    const omitReserve = state.omitted.length > 0 ? Math.min(120, Math.floor(Math.max(0, maxTotal - state.used) / 2)) : 0;
    state.used = appendUntrackedSummary(state.parts, maxTotal, state.used, 'untracked incomplete', 'unreadable', state.failed, omitReserve);
  }
  if (state.omitted.length > 0) {
    state.truncated = true;
    state.used = appendUntrackedSummary(state.parts, maxTotal, state.used, 'untracked truncated', 'omitted', state.omitted, 0);
  }
  return { diff: state.parts.join('\n'), truncated: state.truncated };
}

export function buildBlindReviewPacket({
  repoDir, baseRef = 'HEAD~1', headRef = 'HEAD', spec = '', workingTree = false,
  compressDiff = false, maxDiffChars = 24000, cfg = resolveRuntimeConfig(),
} = {}) {
  let range = 'WORKING_TREE..HEAD';
  let stat = '';
  let rawDiff = '';
  let untrackedTruncated = false;
  let sem = { ok: false, skipped: true, reason: 'working_tree' };
  let cert = { ok: false, skipped: true, reason: 'working_tree' };
  let fallow = { ok: false, skipped: true, reason: 'working_tree' };

  if (workingTree) {
    const hasHead = Boolean(resolveGitSha(repoDir, 'HEAD'));
    const wtStat = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim() : '(unborn HEAD)';
    const untrackedStatus = execFileSync('git', ['-c', 'core.quotePath=false', 'status', '--short', '--untracked-files=normal'], { cwd: repoDir, encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    stat = [wtStat, untrackedStatus ? `Status:\n${untrackedStatus}` : ''].filter(Boolean).join('\n');
    const trackedDiff = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }) : '';
    const untracked = readUntrackedDiffs(repoDir);
    untrackedTruncated = untracked.truncated;
    rawDiff = [trackedDiff, untracked.diff].filter(Boolean).join('\n');
    sem = hasHead ? runSemDiff(repoDir, { workingTree: true, cfg }) : sem;
    fallow = hasHead ? runFallowCheck(repoDir, { changedSince: 'HEAD', cfg }) : fallow;
  } else {
    assertSafeGitRev(baseRef);
    assertSafeGitRev(headRef);
    let effectiveBase = baseRef;
    try {
      const mb = execFileSync('git', ['merge-base', baseRef, headRef], { cwd: repoDir, encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
      if (mb) effectiveBase = mb;
    } catch { /* direct ancestor */ }
    range = `${effectiveBase}..${headRef}`;
    stat = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', range], { cwd: repoDir, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
    rawDiff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', range], { cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    sem = runSemDiff(repoDir, { baseRef: effectiveBase, headRef, cfg });
    cert = runSemCertify(repoDir, { baseRef: effectiveBase, headRef, cfg });
    fallow = runFallowCheck(repoDir, { changedSince: effectiveBase, cfg });
  }

  const rawDiffTruncated = rawDiff.length > maxDiffChars;
  const diffTruncated = rawDiffTruncated || untrackedTruncated;
  const clippedDiff = rawDiffTruncated ? `${rawDiff.slice(0, maxDiffChars)}\n... [truncated ${rawDiff.length - maxDiffChars} chars]` : rawDiff;
  const diffView = compressDiff ? compressReadOnlyDiff(clippedDiff, cfg) : { compressed: false, text: clippedDiff };
  const prompt = [
    '# Independent Blind Review (Zero Author Transcript)',
    'Evaluate strictly against the Specification and Diff below. Reject scope creep, disabled tests, or hidden regressions.',
    '', '## Specification (Uncompressed)', String(spec || '(no spec provided)').trim(),
    '', '## Diff Stat', stat || '(empty)',
    '', '## Semantic Review Certificate (sem certify / diff)',
    cert.ok ? JSON.stringify(cert.certificate).slice(0, 6000) : (sem.ok ? JSON.stringify(sem.diff).slice(0, 6000) : `(sem unavailable: ${sem.reason || sem.error})`),
    '', '## Static Delta Audit (fallow audit)',
    fallow.report ? JSON.stringify(fallow.report).slice(0, 3000) : `(fallow skipped: ${fallow.reason || fallow.error || 'n/a'})`,
    '', '## Unified Diff', diffView.text || '(empty)',
  ].join('\n');

  return {
    range, stat, sem, cert, fallow, diff_truncated: diffTruncated,
    diff_compressed: Boolean(diffView.compressed),
    recovery_handle: diffView.recovery_handle || null,
    contains_author_transcript: false,
    prompt,
  };
}
