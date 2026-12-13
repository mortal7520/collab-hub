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
  const text = String(rel || '');
  return /[\\"\x00-\x1f\x7f]/.test(text) ? JSON.stringify(text) : text;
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

const UNTRACKED_PER_FILE_CAP = 4000;
const UNTRACKED_PREVIEW_BYTES = Math.max(8192, UNTRACKED_PER_FILE_CAP * 4 + 1024);
const UNTRACKED_SCAN_CHUNK_BYTES = 16 * 1024;
const UNTRACKED_MAX_SCAN_FILE_BYTES = 1024 * 1024;
const UNTRACKED_MAX_SCAN_TOTAL_BYTES = 8 * 1024 * 1024;
const UNTRACKED_SUMMARY_CAP = 240;
const MIN_UNTRACKED_ENTRY_CHARS = 'diff --git a/x b/x\nnew file\n--- /dev/null\n+++ b/x\n+'.length;

function clampTextCut(text, cut) {
  let end = Math.max(0, Math.min(text.length, cut));
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  }
  return end;
}

function hasGitInventoryWarning(stderr) {
  return /^(?:warning|error|fatal):/im.test(String(stderr || ''));
}

function listUntrackedFiles(repoDir) {
  const r = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: repoDir, env: { ...process.env, LC_ALL: 'C' }, timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0 || hasGitInventoryWarning(r.stderr) || !Buffer.isBuffer(r.stdout)) {
    return { ok: false, files: [], invalid: 0 };
  }
  const out = r.stdout;
  if (out.length > 0 && out[out.length - 1] !== 0) return { ok: false, files: [], invalid: 0 };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const files = [];
  let invalid = 0;
  for (let start = 0; start < out.length;) {
    const end = out.indexOf(0, start);
    if (end > start) {
      try {
        files.push(decoder.decode(out.subarray(start, end)));
      } catch {
        invalid += 1;
      }
    }
    start = end + 1;
  }
  return { ok: true, files, invalid };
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
    if (hasSymlinkInRelativePath(absRepo, rawRel)) return { status: 'skip', st: null };
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return { status: 'skip', st: null };
    return { status: 'ok', st };
  } catch {
    return { status: 'failed', st: null };
  }
}

function readUntrackedFd(fd, expectedSize, scanState) {
  const chunkBuf = Buffer.allocUnsafe(UNTRACKED_SCAN_CHUNK_BYTES);
  const previewChunks = [];
  let previewLen = 0;
  let totalRead = 0;
  while (totalRead < expectedSize) {
    const toRead = Math.min(UNTRACKED_SCAN_CHUNK_BYTES, expectedSize - totalRead);
    const n = fs.readSync(fd, chunkBuf, 0, toRead, totalRead);
    if (n === 0) break;
    if (!(n > 0)) return { status: 'unclassified' };
    scanState.bytesScanned += n;
    const slice = chunkBuf.subarray(0, n);
    if (slice.includes(0)) return { status: 'skip' };
    totalRead += n;
    const take = Math.min(n, UNTRACKED_PREVIEW_BYTES - previewLen);
    if (take > 0) {
      previewChunks.push(Buffer.from(slice.subarray(0, take)));
      previewLen += take;
    }
  }
  if (totalRead < expectedSize) return { status: 'unclassified' };
  return { status: 'ok', buf: Buffer.concat(previewChunks, previewLen), size: totalRead };
}

function matchesUntrackedStat(current, stat) {
  return current.isFile()
    && current.dev === stat.dev
    && current.ino === stat.ino
    && current.size === stat.size
    && current.mtimeMs === stat.mtimeMs
    && current.ctimeMs === stat.ctimeMs;
}

function scanRegularUntrackedFile(fullPath, stat, scanState) {
  const rawSize = stat.size;
  const maxAllowed = Math.min(UNTRACKED_MAX_SCAN_FILE_BYTES, UNTRACKED_MAX_SCAN_TOTAL_BYTES - scanState.bytesScanned);
  const validSize = Number.isFinite(rawSize) && rawSize >= 0 && rawSize <= maxAllowed;
  if (maxAllowed <= 0 || !validSize) return { status: 'unclassified' };
  let fd = -1;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    if (!matchesUntrackedStat(fs.fstatSync(fd), stat)) return { status: 'failed' };
    const result = readUntrackedFd(fd, rawSize, scanState);
    if (!matchesUntrackedStat(fs.fstatSync(fd), stat) || !matchesUntrackedStat(fs.lstatSync(fullPath), stat)) {
      return { status: 'failed' };
    }
    return result;
  } catch {
    return { status: 'failed' };
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}

function formatUntrackedFileChunk(safeRel, buf, fileSize, remaining, fileMarker) {
  const header = `diff --git a/${safeRel} b/${safeRel}\nnew file\n--- /dev/null\n+++ b/${safeRel}\n`;
  const rawText = buf.toString('utf8');
  const perFileTruncated = fileSize > buf.length || rawText.length > UNTRACKED_PER_FILE_CAP;
  const sourceText = perFileTruncated ? rawText.slice(0, clampTextCut(rawText, UNTRACKED_PER_FILE_CAP)) : rawText;
  const formattedBody = sourceText.split(/\r?\n/).map((l) => `+${l}`).join('\n');
  if (!perFileTruncated && header.length + formattedBody.length <= remaining) {
    const chunk = `${header}${formattedBody}`;
    return { entry: { safeRel, header, body: formattedBody, fileMarker, truncated: false, chunk }, truncated: false, exhausted: false };
  }
  const maxBody = remaining - header.length - fileMarker.length;
  const budgetClipped = formattedBody.length > maxBody;
  const body = budgetClipped ? formattedBody.slice(0, clampTextCut(formattedBody, maxBody)) : formattedBody;
  if (body.length < 2) return { entry: null, truncated: true, exhausted: remaining < MIN_UNTRACKED_ENTRY_CHARS };
  const chunk = `${header}${body}${fileMarker}`;
  return { entry: { safeRel, header, body, fileMarker, truncated: true, chunk }, truncated: true, exhausted: budgetClipped };
}

function formatSummaryLine(prefix, verb, items, maxLen) {
  if (!items.length || maxLen <= 0) return '';
  const preview = items.slice(0, 4).join(', ') + (items.length > 4 ? `, +${items.length - 4} more` : '');
  const full = `... [${prefix}: ${items.length} file(s) ${verb}: ${preview}]`;
  const compact = `... [${prefix}: ${items.length} file(s) ${verb}]`;
  if (full.length <= maxLen) return full;
  if (maxLen >= compact.length + 5) return `${full.slice(0, clampTextCut(full, maxLen - 4))}...]`;
  if (maxLen >= compact.length) return compact;
  return '';
}

function buildUntrackedSummaryLines(state, totalBudget) {
  const specs = [];
  if (state.failed.length > 0) specs.push(['untracked incomplete', 'unreadable', state.failed]);
  if (state.unclassified.length > 0) specs.push(['untracked incomplete', 'omitted (unclassified)', state.unclassified]);
  if (state.omitted.length > 0) specs.push(['untracked truncated', 'omitted', state.omitted]);
  if (!specs.length || totalBudget <= 0) return [];
  const lines = [];
  let remaining = totalBudget;
  for (let i = 0; i < specs.length; i += 1) {
    const [prefix, verb, items] = specs[i];
    const joinCost = lines.length ? 1 : 0;
    const left = specs.length - i;
    const avail = Math.max(0, Math.floor((remaining - joinCost - (left - 1)) / left));
    const line = formatSummaryLine(prefix, verb, items, avail);
    if (!line) return ['... [untracked incomplete]'];
    lines.push(line);
    remaining -= joinCost + line.length;
  }
  return lines;
}

function buildActiveSummaryLines(state) {
  const activeCount = Number(state.failed.length > 0) + Number(state.unclassified.length > 0) + Number(state.omitted.length > 0);
  const cap = activeCount > 2 ? 300 : UNTRACKED_SUMMARY_CAP;
  return buildUntrackedSummaryLines(state, Math.min(state.maxTotal, cap));
}

function shrinkTailEntry(state, needed) {
  const tail = state.entries[state.entries.length - 1];
  const oldLen = tail.chunk.length;
  const markerAdd = tail.truncated ? 0 : tail.fileMarker.length;
  const cutLen = clampTextCut(tail.body, tail.body.length - needed - markerAdd);
  state.truncated = true;
  if (cutLen >= 2) {
    tail.body = tail.body.slice(0, cutLen);
    tail.truncated = true;
    tail.chunk = `${tail.header}${tail.body}${tail.fileMarker}`;
    state.used -= (oldLen - tail.chunk.length);
    return true;
  }
  state.entries.pop();
  state.used -= (Number(state.entries.length > 0) + oldLen);
  state.omitted.unshift(tail.safeRel);
  return false;
}

function tryCompactSummary(state) {
  const free = state.maxTotal - state.used - 1;
  if (!state.entries.length || free < 22) return null;
  const shorter = buildUntrackedSummaryLines(state, free);
  if (shorter[0] !== '... [untracked incomplete]') return shorter;
  return state.entries.length === 1 ? ['[untracked incomplete]'] : null;
}

function reclaimTailForSummaries(state) {
  while (true) {
    const summaryLines = buildActiveSummaryLines(state);
    if (!summaryLines.length) return [];
    const needed = state.used + Number(state.entries.length > 0) + summaryLines.join('\n').length - state.maxTotal;
    if (needed <= 0) return summaryLines;
    if (state.entries.length === 0) return buildUntrackedSummaryLines(state, state.maxTotal);
    const compactLines = tryCompactSummary(state);
    if (compactLines) return compactLines;
    const chosen = state.entries.length === 1 ? ['[untracked incomplete]'] : summaryLines;
    if (shrinkTailEntry(state, state.used + 1 + chosen.join('\n').length - state.maxTotal)) return chosen;
  }
}

function recordUntrackedOutcome(state, safeRel, status) {
  if (status === 'skip') return;
  state[status].push(safeRel);
  state.truncated = true;
}

function collectSingleUntrackedFile(state, absRepo, rawRel) {
  const cand = inspectUntrackedCandidate(absRepo, rawRel);
  if (cand.skip) return;
  const statRes = statUntrackedRegularFile(absRepo, cand.rawRel, cand.fullPath);
  if (statRes.status !== 'ok') { recordUntrackedOutcome(state, cand.safeRel, statRes.status); return; }
  const joinCost = Number(state.entries.length > 0);
  const summaryLines = buildActiveSummaryLines(state);
  // Before any entry is kept, reserve only the compact fallback notice so an oversized earlier notice cannot consume the whole budget; tryCompactSummary formats the final notice.
  const reserved = summaryLines.length
    ? (state.entries.length ? summaryLines.join('\n').length : '[untracked incomplete]'.length) + 1
    : 0;
  const remaining = state.maxTotal - state.used - joinCost - reserved;
  if (state.exhausted || remaining < MIN_UNTRACKED_ENTRY_CHARS) { state.exhausted = true; recordUntrackedOutcome(state, cand.safeRel, 'omitted'); return; }
  if (statRes.st.size > UNTRACKED_MAX_SCAN_FILE_BYTES) { recordUntrackedOutcome(state, cand.safeRel, 'unclassified'); return; }
  const fileMarker = `\n... [untracked truncated: ${cand.safeRel}]`;
  // At most 3 UTF-8 bytes per UTF-16 code unit (CRLF becomes LF plus the next '+' prefix); a marked partial needs '+' plus at least 1 char and fileMarker.
  const minUsefulSize = MIN_UNTRACKED_ENTRY_CHARS + 3 * (cand.safeRel.length - 1) + Math.min(Math.ceil(statRes.st.size / 3), fileMarker.length + 1);
  if (remaining < minUsefulSize) { recordUntrackedOutcome(state, cand.safeRel, 'omitted'); return; }
  const loaded = scanRegularUntrackedFile(cand.fullPath, statRes.st, state);
  if (loaded.status !== 'ok') { recordUntrackedOutcome(state, cand.safeRel, loaded.status); return; }
  const formatted = formatUntrackedFileChunk(cand.safeRel, loaded.buf, loaded.size, remaining, fileMarker);
  state.truncated = state.truncated || formatted.truncated;
  state.exhausted = state.exhausted || formatted.exhausted;
  if (!formatted.entry) { state.omitted.push(cand.safeRel); return; }
  state.entries.push(formatted.entry);
  state.used += joinCost + formatted.entry.chunk.length;
  if (state.used >= state.maxTotal) state.exhausted = true;
}

function readUntrackedDiffs(repoDir, maxTotal = 12000) {
  const compact = maxTotal >= 22 ? '[untracked incomplete]' : '';
  const listed = listUntrackedFiles(repoDir);
  if (!listed.ok) return { diff: maxTotal < 50 ? compact : '... [untracked incomplete: enumeration failed]'.slice(0, maxTotal), truncated: true };
  const absRepo = path.resolve(repoDir);
  const state = { entries: [], omitted: [], failed: [], unclassified: [], used: 0, maxTotal, truncated: false, exhausted: maxTotal <= 0, bytesScanned: 0 };
  if (listed.invalid > 0) {
    state.truncated = true;
    state.failed = Array(listed.invalid).fill('<invalid UTF-8 path>');
  }
  for (const rawRel of listed.files) collectSingleUntrackedFile(state, absRepo, rawRel);
  if (state.truncated && maxTotal < 50) return { diff: compact, truncated: true };
  const summaryLines = reclaimTailForSummaries(state);
  const parts = [...state.entries.map((e) => e.chunk), ...summaryLines];
  return { diff: parts.join('\n'), truncated: state.truncated };
}

const MAX_DIFF_CHARS = 24000;

function normalizeMaxDiffChars(maxDiffChars) {
  if (maxDiffChars == null) return MAX_DIFF_CHARS;
  const n = Number(maxDiffChars);
  return Number.isFinite(n) ? Math.min(MAX_DIFF_CHARS, Math.max(0, Math.floor(n))) : MAX_DIFF_CHARS;
}

function fitFallbackClip(rawDiff, limit, clipsUntracked) {
  const fallbacks = clipsUntracked
    ? ['... [truncated; untracked incomplete]', '... [untracked incomplete]', '[untracked incomplete]']
    : ['... [truncated]', '[truncated]'];
  for (const label of fallbacks) {
    if (label.length + 2 <= limit) {
      const keepLen = clampTextCut(rawDiff, limit - label.length - 1);
      return keepLen > 0 ? `${rawDiff.slice(0, keepLen)}\n${label}` : label;
    }
    if (label.length <= limit) return label;
  }
  return fallbacks[fallbacks.length - 1].slice(0, limit);
}

function clipUnifiedDiff(rawDiff, limit, clipsUntracked, forceNotice = false) {
  if (limit === 0) return { text: '', truncated: rawDiff.length > 0 || forceNotice };
  if (!forceNotice && rawDiff.length <= limit) return { text: rawDiff, truncated: false };
  if (forceNotice && !rawDiff) return { text: fitFallbackClip(rawDiff, limit, true), truncated: true };
  const suffix = clipsUntracked ? '; untracked incomplete]' : ']';
  const makeMarker = (omitted) => `... [truncated ${omitted} chars${suffix}`;
  let keepLen = clampTextCut(rawDiff, limit - makeMarker(rawDiff.length).length - 1);
  if (keepLen > 0) {
    let marker = makeMarker(rawDiff.length - keepLen);
    const nextKeep = clampTextCut(rawDiff, Math.min(rawDiff.length, limit - marker.length - 1));
    const nextMarker = makeMarker(rawDiff.length - nextKeep);
    if (nextKeep > keepLen && nextKeep + nextMarker.length + 1 <= limit) {
      keepLen = nextKeep;
      marker = nextMarker;
    }
    return { text: `${rawDiff.slice(0, keepLen)}\n${marker}`, truncated: true };
  }
  const fullOnly = makeMarker(rawDiff.length);
  if (fullOnly.length <= limit) return { text: fullOnly, truncated: true };
  return { text: fitFallbackClip(rawDiff, limit, clipsUntracked), truncated: true };
}

function readWorkingTreeStatus(repoDir) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', 'status', '--short', '--untracked-files=normal'], {
    cwd: repoDir, env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0 || hasGitInventoryWarning(r.stderr)) {
    return { text: '... [git status incomplete]', truncated: true };
  }
  return { text: String(r.stdout || '').trim(), truncated: false };
}

export function buildBlindReviewPacket({
  repoDir, baseRef = 'HEAD~1', headRef = 'HEAD', spec = '', workingTree = false,
  compressDiff = false, maxDiffChars = 24000, cfg = resolveRuntimeConfig(),
} = {}) {
  const diffLimit = normalizeMaxDiffChars(maxDiffChars);
  let range = 'WORKING_TREE..HEAD';
  let stat = '';
  let rawDiff = '';
  let untrackedDiff = '';
  let untrackedTruncated = false;
  let statusTruncated = false;
  let sem = { ok: false, skipped: true, reason: 'working_tree' };
  let cert = { ok: false, skipped: true, reason: 'working_tree' };
  let fallow = { ok: false, skipped: true, reason: 'working_tree' };

  if (workingTree) {
    const hasHead = Boolean(resolveGitSha(repoDir, 'HEAD'));
    const wtStat = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 15000, windowsHide: true }).trim() : '(unborn HEAD)';
    const wtStatus = readWorkingTreeStatus(repoDir);
    statusTruncated = wtStatus.truncated;
    stat = [wtStat, wtStatus.text ? `Status:\n${wtStatus.text}` : ''].filter(Boolean).join('\n');
    const trackedDiff = hasHead ? execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }) : '';
    const untracked = readUntrackedDiffs(repoDir, Math.min(12000, Math.max(0, diffLimit - trackedDiff.length - Number(Boolean(trackedDiff)))));
    untrackedDiff = untracked.diff;
    untrackedTruncated = untracked.truncated;
    rawDiff = [trackedDiff, untrackedDiff].filter(Boolean).join('\n');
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

  const forceUntrackedNotice = untrackedTruncated && !untrackedDiff;
  const clipsUntracked = (rawDiff.length > diffLimit && (Boolean(untrackedDiff) || untrackedTruncated)) || forceUntrackedNotice;
  const clipped = clipUnifiedDiff(rawDiff, diffLimit, clipsUntracked, forceUntrackedNotice);
  const diffTruncated = clipped.truncated || untrackedTruncated || statusTruncated;
  const diffView = compressDiff ? compressReadOnlyDiff(clipped.text, cfg) : { compressed: false, text: clipped.text };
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
