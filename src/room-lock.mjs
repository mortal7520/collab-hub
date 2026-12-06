import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isProcessAlive } from './db.mjs';
import { makeError, nowIso, safeJsonParse } from './kernel/util.mjs';

export const ROOM_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/i;
export const SAFE_AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
export const CASE_FOLD_ROOM_PATHS = process.platform === 'win32' || process.platform === 'darwin';
const WIN_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const UNRELEASED_BARRIER_TOKENS = new Set();
const UNRELEASED_BARRIER_RETRY_TIMERS = new Map();
const LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

const isTransientFsErr = (err) => err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';

export function pathExistsNoFollow(targetPath) {
  try { fs.lstatSync(targetPath); return true; }
  catch (err) { if (err?.code === 'ENOENT') return false; throw err; }
}

export function assertWithinRoot(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path must stay strictly inside allowed root (${rootDir})`);
}

export function assertWithinRootOrSelf(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Path must stay inside allowed root (${rootDir})`);
}

export function normalizeClaimPath(raw) {
  const s = String(raw || '').trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!s || s.includes('\0') || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) throw new Error(`Invalid room claim path "${raw}"`);
  const parts = s.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`Invalid room claim path "${raw}"`);
    if (process.platform === 'win32' && (/[. ]$/.test(seg) || WIN_RESERVED_SEGMENT_RE.test(seg))) {
      throw new Error(`Invalid Windows room path segment "${seg}" in "${raw}"`);
    }
  }
  return parts.join('/');
}

export const canonicalRoomPath = (raw) => {
  const norm = normalizeClaimPath(raw);
  return CASE_FOLD_ROOM_PATHS ? norm.toLowerCase() : norm;
};

export function claimsOverlap(aRaw, bRaw) {
  const a = canonicalRoomPath(aRaw).replace(/\/\*+$/, '');
  const b = canonicalRoomPath(bRaw).replace(/\/\*+$/, '');
  return !a || !b || a === '*' || b === '*' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function safeRoomRealDir(roomDir) {
  if (!roomDir || !fs.existsSync(roomDir)) return null;
  const lst = fs.lstatSync(roomDir);
  return (lst.isSymbolicLink() || !lst.isDirectory()) ? null : fs.realpathSync(roomDir);
}

export function canonicalDirKey(dirPath) {
  if (!dirPath) return '';
  const resolved = path.resolve(String(dirPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const canonicalDirHash16 = (dirPath) => createHash('sha256').update(canonicalDirKey(dirPath), 'utf8').digest('hex').slice(0, 16);

export function sameCanonicalDir(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a)), nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function readFdExact(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (!n || n <= 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

export function readExactSliceUtf8(fd, offset, length) {
  const rawBuf = readFdExact(fd, offset, length);
  return { text: rawBuf.toString('utf8'), rawBuf, firstByte: rawBuf[0] ?? null, lastByte: rawBuf[rawBuf.length - 1] ?? null, bytesRead: rawBuf.length };
}

export function writeAtomicTemp(dir, targetPath, prefix, data) {
  const tmp = path.join(dir, `${prefix}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
  try {
    if (Buffer.isBuffer(data)) fs.writeFileSync(tmp, data);
    else fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function writeFileExclusiveAtomic(dir, fname, content) {
  const target = path.join(dir, fname);
  if (pathExistsNoFollow(target)) {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Security rule: room scaffold file ${fname} must not be a symlink or non-file`);
    return false;
  }
  const tmp = path.join(dir, `.${fname}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    try { fs.linkSync(tmp, target); return true; }
    catch (linkErr) {
      if (linkErr?.code === 'EEXIST') return false;
      if (['EXDEV', 'ENOTSUP', 'ENOSYS', 'EROFS', 'EPERM'].includes(linkErr?.code)) {
        throw makeError(linkErr.code, `EXCLUSIVE_PUBLISH_UNSUPPORTED: filesystem refused atomic non-overwriting linkSync for ${fname} (${linkErr.code})`, { cause: linkErr });
      }
      throw linkErr;
    }
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

export function assertNoSymlinkSegments(relPath, baseRealDir) {
  let cur = baseRealDir;
  for (const seg of String(relPath || '').split('/').filter(Boolean)) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`Security rule: symlink segment forbidden inside room (${seg})`);
      assertWithinRoot(fs.realpathSync(cur), baseRealDir);
    }
  }
  return cur;
}

export function publishGuardedRoomBuffer({ rootDir, dstRel, dstAbs, buf, overwrite = true, prefix = '.room', conflictMsg = null }) {
  assertNoSymlinkSegments(dstRel, rootDir);
  const parentDir = path.dirname(dstAbs);
  fs.mkdirSync(parentDir, { recursive: true });
  assertWithinRootOrSelf(fs.realpathSync(parentDir), rootDir);
  const tmp = path.join(parentDir, `${prefix}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try { fs.writeFileSync(fd, buf); } finally { fs.closeSync(fd); }
  try {
    if (!overwrite) {
      try { fs.linkSync(tmp, dstAbs); }
      catch (linkErr) {
        if (linkErr?.code === 'EEXIST') throw new Error(conflictMsg || `File already exists: ${dstRel}`);
        throw linkErr;
      }
      try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    } else fs.renameSync(tmp, dstAbs);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

export function isValidGitWorkTree(dirPath) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], {
      cwd: dirPath, encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = String(out || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2 || lines[0] !== 'true') return false;
    const rp = fs.realpathSync.native || fs.realpathSync;
    const norm = (p) => {
      let resolved = path.resolve(String(p));
      try { resolved = rp(resolved); } catch { /* ignore */ }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return norm(lines[1]) === norm(dirPath);
  } catch { return false; }
}

function clearUnreleasedBarrierToken(token) {
  if (!token) return;
  UNRELEASED_BARRIER_TOKENS.delete(token);
  const timer = UNRELEASED_BARRIER_RETRY_TIMERS.get(token);
  if (timer) { clearTimeout(timer); UNRELEASED_BARRIER_RETRY_TIMERS.delete(token); }
}

function parseLegacyLockContent(rawContent, st) {
  const parsed = safeJsonParse(rawContent, null);
  const released = Boolean(parsed && typeof parsed === 'object' && parsed.released === true);
  const lockPid = parsed && typeof parsed === 'object' ? Number(parsed.pid || 0) : 0;
  const lockToken = parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token ? parsed.token : null;
  const stale = (released || (lockToken && UNRELEASED_BARRIER_TOKENS.has(lockToken))) ? true
    : (Number.isSafeInteger(lockPid) && lockPid > 0) ? !isProcessAlive(lockPid)
    : (Date.now() - Number(st?.mtimeMs || 0)) > 5000;
  return { exists: true, busy: false, st, rawContent, parsed, lockPid, lockToken, released, stale };
}

function inspectLegacyLockFile(targetPath) {
  let st;
  try { st = fs.lstatSync(targetPath); }
  catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, stale: false, busy: false };
    if (isTransientFsErr(err)) return { exists: true, stale: false, busy: true };
    throw err;
  }
  if (st.isSymbolicLink()) throw new Error(`Security rule: ${path.basename(targetPath)} must not be a symlink`);
  if (st.isDirectory()) return { exists: true, isDir: true, stale: false, busy: false, st };
  let rawContent = '';
  try { rawContent = fs.readFileSync(targetPath, 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, stale: false, busy: false };
    if (isTransientFsErr(err)) return { exists: true, stale: false, busy: true };
    throw err;
  }
  return parseLegacyLockContent(rawContent, st);
}

const matchesLegacyGeneration = (expected, current) => {
  if (!expected || !current || !current.exists || current.busy) return false;
  if (expected.lockToken !== null) return current.lockToken === expected.lockToken && current.lockPid === expected.lockPid;
  return current.rawContent === expected.rawContent && Number(current.st?.mtimeMs || 0) === Number(expected.st?.mtimeMs || 0);
};

function releaseBarrierTokenFile(targetPath, ownerToken, { maxAttempts = 6, retryDelayMs = 5, scheduleRetryOnFail = true } = {}) {
  let sawTransientFailure = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink()) { clearUnreleasedBarrierToken(ownerToken); return true; }
      const raw = fs.readFileSync(targetPath, 'utf8');
      if (!raw.trim()) {
        sawTransientFailure = true;
        if (attempt < maxAttempts - 1 && retryDelayMs > 0) { Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs); continue; }
        break;
      }
      const cur = safeJsonParse(raw, null);
      if (!cur || typeof cur !== 'object' || cur.token !== ownerToken || cur.released === true) { clearUnreleasedBarrierToken(ownerToken); return true; }
      try { fs.unlinkSync(targetPath); clearUnreleasedBarrierToken(ownerToken); return true; }
      catch (unlinkErr) {
        if (unlinkErr?.code === 'ENOENT') { clearUnreleasedBarrierToken(ownerToken); return true; }
        if (attempt < maxAttempts - 1 && isTransientFsErr(unlinkErr)) {
          sawTransientFailure = true;
          if (retryDelayMs > 0) Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs);
          continue;
        }
        if (isTransientFsErr(unlinkErr)) sawTransientFailure = true;
        if (fs.lstatSync(targetPath).isSymbolicLink()) { clearUnreleasedBarrierToken(ownerToken); return true; }
        fs.writeFileSync(targetPath, JSON.stringify({ pid: 0, released: true, token: ownerToken, released_at: nowIso() }), 'utf8');
        try { const past = new Date(Date.now() - 60000); fs.utimesSync(targetPath, past, past); } catch { /* ignore */ }
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
    } catch (err) {
      if (err?.code === 'ENOENT') { clearUnreleasedBarrierToken(ownerToken); return true; }
      if (isTransientFsErr(err)) {
        sawTransientFailure = true;
        if (attempt < maxAttempts - 1) { if (retryDelayMs > 0) Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs); continue; }
      } else { clearUnreleasedBarrierToken(ownerToken); return true; }
    }
  }
  if (!sawTransientFailure) { clearUnreleasedBarrierToken(ownerToken); return true; }
  UNRELEASED_BARRIER_TOKENS.add(ownerToken);
  if (UNRELEASED_BARRIER_TOKENS.size > 4096) clearUnreleasedBarrierToken(UNRELEASED_BARRIER_TOKENS.values().next().value);
  if (scheduleRetryOnFail && !UNRELEASED_BARRIER_RETRY_TIMERS.has(ownerToken)) {
    let delayMs = 25;
    const scheduleNext = (ms) => {
      if (!UNRELEASED_BARRIER_TOKENS.has(ownerToken)) { UNRELEASED_BARRIER_RETRY_TIMERS.delete(ownerToken); return; }
      const timer = setTimeout(() => {
        UNRELEASED_BARRIER_RETRY_TIMERS.delete(ownerToken);
        if (!UNRELEASED_BARRIER_TOKENS.has(ownerToken)) return;
        if (!releaseBarrierTokenFile(targetPath, ownerToken, { maxAttempts: 1, retryDelayMs: 0, scheduleRetryOnFail: false }) && UNRELEASED_BARRIER_TOKENS.has(ownerToken)) {
          delayMs = Math.min(250, delayMs * 2);
          scheduleNext(delayMs);
        }
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      UNRELEASED_BARRIER_RETRY_TIMERS.set(ownerToken, timer);
    };
    scheduleNext(delayMs);
  }
  return false;
}

export function withRoomFileLock(realDir, lockName, fn, { timeoutMs = 8000 } = {}) {
  const legacyLockPath = path.join(realDir, lockName);
  const reapPath = `${legacyLockPath}.reap`, reapGuardPath = `${reapPath}.guard`, lockDbPath = path.join(realDir, `${lockName}.db`);
  const guardedPaths = [legacyLockPath, reapPath, reapGuardPath, lockDbPath, `${lockDbPath}-journal`, `${lockDbPath}-wal`, `${lockDbPath}-shm`];
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 8000);
  const makeBusyErr = () => makeError('EBUSY', `EBUSY: timed out waiting for ${lockName}`);
  const checkDeadline = () => { if (Date.now() >= deadline) throw makeBusyErr(); };
  const sleepBackoff = (ms = 10) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw makeBusyErr();
    Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, Math.min(ms, remaining));
    checkDeadline();
  };
  const assertSafeLockPaths = () => {
    for (const p of guardedPaths) {
      let st;
      try { st = fs.lstatSync(p); } catch (err) { if (err?.code === 'ENOENT') continue; throw err; }
      if (st.isSymbolicLink()) throw new Error(`Security rule: ${path.basename(p)} must not be a symlink`);
      if (p === lockDbPath && st.isDirectory()) throw new Error(`Security rule: ${path.basename(p)} must not be a directory`);
    }
  };
  const isSqliteBusy = (err) => {
    const ec = Number(err?.errcode || 0), msg = String(err?.message || '').toLowerCase();
    return ec === 5 || ec === 6 || msg.includes('database is locked') || msg.includes('database table is locked') || isTransientFsErr(err);
  };

  const tryExclCreate = (targetPath, body) => {
    let fd = null;
    try { fd = fs.openSync(targetPath, 'wx'); fs.writeSync(fd, body); fs.closeSync(fd); fd = null; return { ok: true }; }
    catch (err) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } try { fs.unlinkSync(targetPath); } catch { /* ignore */ } }
      return { ok: false, code: err?.code || null, error: err };
    }
  };

  const takeOverStaleLockViaFd = (guardPath, guardToken, guardPayload, expectedObs) => {
    let preSt;
    try { preSt = fs.lstatSync(guardPath); }
    catch (err) {
      if (err?.code === 'ENOENT') return tryExclCreate(guardPath, guardPayload).ok;
      if (isTransientFsErr(err)) return false;
      throw err;
    }
    if (preSt.isSymbolicLink()) throw new Error(`Security rule: ${path.basename(guardPath)} must not be a symlink`);
    if (preSt.isDirectory()) return false;
    let fd = null;
    try { fd = fs.openSync(guardPath, fs.constants.O_RDWR | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)); }
    catch (err) {
      if (err?.code === 'ENOENT') return tryExclCreate(guardPath, guardPayload).ok;
      if (err?.code === 'ELOOP') throw new Error(`Security rule: ${path.basename(guardPath)} must not be a symlink`);
      if (isTransientFsErr(err)) return false;
      throw err;
    }
    let installed = false, verified = false;
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.dev !== preSt.dev || fst.ino !== preSt.ino) return false;
      const fdObs = parseLegacyLockContent(readFdExact(fd, 0, Math.min(Math.max(Number(fst.size || 0), 1), 65536)).toString('utf8'), fst);
      if (!fdObs.stale || !matchesLegacyGeneration(expectedObs, fdObs)) return false;
      const writeBuf = Buffer.from(guardPayload, 'utf8');
      fs.ftruncateSync(fd, 0);
      for (let w = 0; w < writeBuf.length;) w += fs.writeSync(fd, writeBuf, w, writeBuf.length - w, w);
      installed = true; fs.closeSync(fd); fd = null;
      if (fdObs.lockToken) clearUnreleasedBarrierToken(fdObs.lockToken);
      const current = inspectLegacyLockFile(guardPath);
      return (verified = current.exists && !current.busy && current.lockToken === guardToken);
    } catch (err) { if (isTransientFsErr(err)) return false; throw err; }
    finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      if (installed && !verified) releaseBarrierTokenFile(guardPath, guardToken);
    }
  };

  const reapStaleLock = (lockPath, expected, token, body) => {
    const current = inspectLegacyLockFile(lockPath);
    if (!current.exists) return 'vacant';
    if (current.busy || !current.stale || !matchesLegacyGeneration(expected, current)) return 'blocked';
    try { fs.unlinkSync(lockPath); }
    catch (err) {
      if (isTransientFsErr(err)) return takeOverStaleLockViaFd(lockPath, token, body, current) ? 'acquired' : 'blocked';
      if (err?.code !== 'ENOENT') throw err;
    }
    if (current.lockToken) clearUnreleasedBarrierToken(current.lockToken);
    return 'vacant';
  };

  const acquireLegacyBarrier = (legacyToken) => {
    const payload = JSON.stringify({ pid: process.pid, token: legacyToken, protocol: 'v3.2-sqlite', acquired_at: nowIso() });
    const observedPre = inspectLegacyLockFile(legacyLockPath);
    if (observedPre.exists && (observedPre.busy || !observedPre.stale)) return false;
    const first = tryExclCreate(legacyLockPath, payload);
    if (first.ok) return true;
    if (isTransientFsErr(first)) return false;
    if (first.code !== 'EEXIST') throw first.error;

    const observed = inspectLegacyLockFile(legacyLockPath);
    if (!observed.exists) return tryExclCreate(legacyLockPath, payload).ok;
    if (observed.busy || !observed.stale) return false;

    const reapToken = randomUUID(), reapPayload = JSON.stringify({ pid: process.pid, token: reapToken, acquired_at: nowIso() });
    let reapAcq = tryExclCreate(reapPath, reapPayload);
    if (!reapAcq.ok) {
      if (isTransientFsErr(reapAcq)) return false;
      if (reapAcq.code !== 'EEXIST') throw reapAcq.error;
      const reapObs = inspectLegacyLockFile(reapPath);
      if (!reapObs.exists) { if (!tryExclCreate(reapPath, reapPayload).ok) return false; }
      else if (reapObs.busy || !reapObs.stale) return false;
      else {
        const guardToken = randomUUID(), guardPayload = JSON.stringify({ pid: process.pid, token: guardToken, acquired_at: nowIso() });
        const guardAcq = tryExclCreate(reapGuardPath, guardPayload);
        let guardOwned = guardAcq.ok;
        if (!guardOwned) {
          if (isTransientFsErr(guardAcq)) return false;
          if (guardAcq.code !== 'EEXIST') throw guardAcq.error;
          const guardObs = inspectLegacyLockFile(reapGuardPath);
          if (!guardObs.exists) guardOwned = tryExclCreate(reapGuardPath, guardPayload).ok;
          else if (!guardObs.busy && guardObs.stale) guardOwned = takeOverStaleLockViaFd(reapGuardPath, guardToken, guardPayload, guardObs);
        }
        if (!guardOwned) return false;
        let out;
        try { out = reapStaleLock(reapPath, reapObs, reapToken, reapPayload); }
        finally { releaseBarrierTokenFile(reapGuardPath, guardToken, { maxAttempts: 4, retryDelayMs: 5, scheduleRetryOnFail: true }); }
        if (out === 'blocked' || (out === 'vacant' && !tryExclCreate(reapPath, reapPayload).ok)) return false;
      }
    }
    let outcome;
    try { outcome = reapStaleLock(legacyLockPath, observed, legacyToken, payload); }
    finally { releaseBarrierTokenFile(reapPath, reapToken, { maxAttempts: 4, retryDelayMs: 5, scheduleRetryOnFail: true }); }
    if (outcome === 'blocked') return false;
    if (outcome === 'acquired') return true;
    const retry = tryExclCreate(legacyLockPath, payload);
    if (retry.ok) return true;
    if (retry.code === 'EEXIST' || isTransientFsErr(retry)) return false;
    throw retry.error;
  };

  const legacyToken = randomUUID();
  let legacyAcquired = false, lockDb = null, persistApplied = false, inTx = false;
  try {
    while (true) {
      checkDeadline();
      assertSafeLockPaths();
      try {
        if (!lockDb) { lockDb = new DatabaseSync(lockDbPath); lockDb.exec('PRAGMA busy_timeout = 0;'); }
        if (!persistApplied) {
          const jmRow = lockDb.prepare('PRAGMA journal_mode = PERSIST;').get();
          if (String(jmRow?.journal_mode || '').toLowerCase() !== 'persist') throw new Error(`Failed to enforce PERSIST journal_mode on ${lockName}.db`);
          persistApplied = true;
        }
        let needsInit = !fs.existsSync(lockDbPath) || Number(fs.statSync(lockDbPath).size || 0) === 0;
        if (!needsInit) {
          lockDb.exec('BEGIN EXCLUSIVE;'); inTx = true;
          try {
            if (!lockDb.prepare('SELECT id FROM _lock WHERE id = 1').get()) {
              lockDb.exec('INSERT OR IGNORE INTO _lock (id) VALUES (1); COMMIT;'); inTx = false; continue;
            }
          } catch (queryErr) {
            if (String(queryErr?.message || '').toLowerCase().includes('no such table')) { lockDb.exec('ROLLBACK;'); inTx = false; needsInit = true; }
            else throw queryErr;
          }
        }
        if (needsInit) {
          lockDb.exec('BEGIN EXCLUSIVE;'); inTx = true;
          lockDb.exec('CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL DEFAULT 0); INSERT OR IGNORE INTO _lock (id) VALUES (1); COMMIT;');
          inTx = false; continue;
        }
        if (!acquireLegacyBarrier(legacyToken)) { lockDb.exec('ROLLBACK;'); inTx = false; sleepBackoff(10); continue; }
        legacyAcquired = true;
        break;
      } catch (err) {
        if (inTx) { try { lockDb.exec('ROLLBACK;'); } catch { /* ignore */ } inTx = false; }
        if (err?.message?.startsWith('Security rule:') || !isSqliteBusy(err)) throw err;
        sleepBackoff(10);
      }
    }
    return fn();
  } finally {
    if (legacyAcquired) releaseBarrierTokenFile(legacyLockPath, legacyToken);
    if (lockDb) {
      if (inTx) { try { lockDb.exec('ROLLBACK;'); } catch { /* ignore */ } }
      try { lockDb.close(); } catch { /* ignore */ }
    }
  }
}
