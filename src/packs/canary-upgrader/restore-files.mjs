import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fsyncFile, fsyncParentDirBestEffort, pathEntryExistsOrSymlink, isDirectoryCaseInsensitive } from '../../kernel/contracts.mjs';

const SQLITE_MAGIC = 'SQLite format 3\0';
export function assertValidSqliteFile(filePath, label = 'snapshot') {
  const lst = pathEntryExistsOrSymlink(filePath);
  if (!lst) throw new Error(`${label} file does not exist: ${filePath}`);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`INVALID_SQLITE_SNAPSHOT: ${label} must be a regular non-symlink file: ${filePath}`);
  if (lst.size < 512) throw new Error(`INVALID_SQLITE_SNAPSHOT: ${label} is smaller than minimum 512B SQLite page (${lst.size}B)`);
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(100);
    if (fs.readSync(fd, hdr, 0, 100, 0) < 100 || hdr.subarray(0, 16).toString('utf8') !== SQLITE_MAGIC) throw new Error(`INVALID_SQLITE_SNAPSHOT: ${label} lacks SQLite format 3 magic header`);
    const rawPs = hdr.readUInt16BE(16), pageSize = rawPs === 1 ? 65536 : rawPs;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 || lst.size < pageSize || lst.size % pageSize !== 0) throw new Error(`INVALID_SQLITE_SNAPSHOT: ${label} has invalid SQLite page geometry (${pageSize}B / ${lst.size}B)`);
    return { walMode: hdr[18] === 2 && hdr[19] === 2 };
  } finally { fs.closeSync(fd); }
}
export const isSqliteBusyError = (err) => { const c = Number(err?.errcode); if (Number.isInteger(c) && c > 0) return (c & 0xff) === 5 || (c & 0xff) === 6; return /EBUSY|EAGAIN/i.test(String(err?.code || '')) || /database is locked|SQLITE_BUSY|SQLITE_LOCKED|EBUSY/i.test(String(err?.message || '')); };
const isSqliteCorruptError = (err) => { const c = Number(err?.errcode); if (Number.isInteger(c) && c > 0) return (c & 0xff) === 11 || (c & 0xff) === 26; return /INVALID_SQLITE_SNAPSHOT|malformed|not a database/i.test(String(err?.message || '')); };
// Opening a WAL database read-only can create live -wal/-shm files. Rebuild its
// read view in a private directory. Capture identity, length and modification time
// around the copy so a concurrent source change yields an inconclusive result.
function inspectWalCopy(dbPath) {
  const version = file => {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      return [identityFromStat(stat), stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
    } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  };
  const sources = [dbPath, dbPath + '-wal', dbPath + '-journal'];
  const before = sources.map(version);
  if (!before[0] || before[2]) return { status: 'inconclusive', error: 'WAL database unavailable or rollback journal present' };
  const dir = fs.mkdtempSync(path.join(path.dirname(dbPath), '.ch-restore-check-'));
  try {
    const copy = path.join(dir, 'snapshot.db');
    fs.copyFileSync(dbPath, copy, fs.constants.COPYFILE_EXCL);
    if (before[1]) fs.copyFileSync(sources[1], copy + '-wal', fs.constants.COPYFILE_EXCL);
    const result = inspectDbHealth(copy);
    if (sources.some((source, i) => version(source) !== before[i])) return { status: 'inconclusive', error: 'source changed during integrity check' };
    return result;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function inspectDbHealth(dbPath, { isolateWal = false } = {}) {
  let lst; try { lst = pathEntryExistsOrSymlink(dbPath); } catch (err) { return { status: 'inconclusive', error: err.message }; }
  if (!lst) return { status: 'missing' };
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'corrupt', error: 'non_regular_file' };
  try { if (assertValidSqliteFile(dbPath, 'db').walMode && isolateWal) return inspectWalCopy(dbPath); } catch (err) { return /INVALID_SQLITE_SNAPSHOT/.test(String(err?.message || '')) ? { status: 'corrupt', error: err.message } : { status: 'inconclusive', error: err.message }; }
  let chk = null;
  try { chk = new DatabaseSync(dbPath, { readOnly: true, timeout: 100 }); const row = chk.prepare('PRAGMA quick_check').get(); return row?.quick_check === 'ok' ? { status: 'healthy' } : { status: 'corrupt', error: `quick_check:${row?.quick_check || 'failed'}` }; }
  catch (err) { return isSqliteBusyError(err) ? { status: 'inconclusive', error: err.message } : (isSqliteCorruptError(err) ? { status: 'corrupt', error: err.message } : { status: 'inconclusive', error: err.message }); }
  finally { if (chk) { try { chk.close(); } catch (cErr) { void cErr; } } }
}

export const restoreDurability = () => process.platform === 'win32' ? 'file_flush_only' : 'directory_synced';

export function syncRestoreEntries(journal, files = []) {
  if (process.platform === 'win32') {
    // Node cannot request a Windows directory flush. Flush the regular entries and expose that weaker result.
    for (const file of new Set([journal, ...files])) if (fs.existsSync(file)) fsyncFile(file);
    return;
  }
  fsyncParentDirBestEffort(journal, { strict: true });
}

export function identityFromStat(stat) {
  if (!stat.isFile() || !stat.ino) throw new Error('RESTORE_IDENTITY_UNAVAILABLE: expected an identifiable regular file');
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function captureIdentity(file) {
  try { return identityFromStat(fs.lstatSync(file, { bigint: true })); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

export function expectIdentity(file, expected) {
  if (captureIdentity(file) !== expected) throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: directory entry changed: ' + path.basename(file));
}

export function sameEntryName(dir, left, right) {
  if (left === right) return true;
  if (left.toLowerCase() !== right.toLowerCase() || !isDirectoryCaseInsensitive(dir)) return false;
  const entries = new Set(fs.readdirSync(dir));
  return !entries.has(left) || !entries.has(right);
}

export function retireReplacedInode(file, expected) {
  if (!file) return { ok: true };
  try {
    const current = captureIdentity(file);
    if (!current) return { ok: true };
    if (!expected || current !== expected) throw new Error('quarantined main identity changed');
    if (process.platform === 'win32') return { ok: true };
    const fd = fs.openSync(file, 'r+');
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (identityFromStat(stat) !== expected || stat.nlink !== 1n) throw new Error('quarantined inode changed or has additional links');
      const marker = Buffer.alloc(100, 0xff);
      marker.write('COLLABHUB_REPLACED_INODE_CLOSED\0');
      fs.writeSync(fd, marker, 0, marker.length, 0);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return { ok: true };
  } catch (err) { return { ok: false, error: 'inode_retirement_failed:' + err.message }; }
}

export function fileChecksum(file, expected) {
  const fd = fs.openSync(file, 'r');
  try {
    const initial = fs.fstatSync(fd, { bigint: true });
    if (identityFromStat(initial) !== expected) throw new Error('RESTORE_CONTENT_UNCERTAIN: file identity changed');
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(256 * 1024);
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length)) !== 0;) hash.update(buffer.subarray(0, read));
    const end = fs.fstatSync(fd, { bigint: true });
    if (initial.size !== end.size || initial.mtimeNs !== end.mtimeNs || initial.ctimeNs !== end.ctimeNs) throw new Error('RESTORE_CONTENT_UNCERTAIN: file changed while reading');
    expectIdentity(file, expected);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function expectStageContents(file, expectedId, expectedHash) {
  if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash) || fileChecksum(file, expectedId) !== expectedHash) {
    throw new Error('RESTORE_CONTENT_UNCERTAIN: published stage contents differ or the original checksum is unavailable');
  }
}

export function finishRestoreJournal(journal, files = [], verifyNamespace) {
  // Before unlink, make the completed namespace durable; after unlink, persist the removal.
  const lastRecord = fs.readFileSync(journal);
  syncRestoreEntries(journal, files);
  verifyNamespace?.();
  fs.unlinkSync(journal);
  try {
    syncRestoreEntries(journal, files);
    verifyNamespace?.();
  }
  catch (err) {
    try { fs.writeFileSync(journal, lastRecord, { flag: 'wx', mode: 0o600, flush: true }); }
    catch (recreate) { if (recreate.code !== 'EEXIST') throw new AggregateError([err, recreate], 'Final recovery validation and journal recreation failed: ' + err.message + '; ' + recreate.message); }
    throw err;
  }
}
