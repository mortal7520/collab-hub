import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  fsyncFile, fsyncParentDirBestEffort, normalizeCrossOsPath, pathEntryExistsOrSymlink,
  resolveRealAncestor, sameFileIdentity, sha256Hex, writeJsonAtomicDurable,
} from '../../kernel/contracts.mjs';
import { acquireExclusiveLock, releaseOwnedLock } from '../../kernel/registry-loader.mjs';
import { assertValidSqliteFile, captureIdentity, expectIdentity, expectStageContents, fileChecksum, finishRestoreJournal, identityFromStat, inspectDbHealth, isSqliteBusyError, retireReplacedInode, restoreDurability, syncRestoreEntries } from './restore-files.mjs';
import { recoverInterruptedRestoreInternal } from './restore-recovery.mjs';
import { withMigrationSqlAuthorizer } from '../../kernel/sql-authorizer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url)), REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const VALID_DB_EXT_RE = /\.(?:db|sqlite|sqlite3)$/i;
const FORBIDDEN_KW = new Set(['ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE']), DESTRUCTIVE_KW = new Set(['DROP', 'DELETE', 'TRUNCATE']);
const ALLOWED_CREATE_TARGETS = new Set(['TABLE', 'INDEX', 'VIEW', 'TRIGGER']), SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'], CRITICAL_SIDECARS = new Set(['-wal', '-journal']);

function resolveEffectiveAppRoot() {
  const envRoot = process.env.COLLAB_HUB_APP_ROOT || process.env.COLLAB_HUB_HOME;
  if (envRoot) return path.resolve(normalizeCrossOsPath(envRoot));
  const localCfg = path.join(REPO_ROOT, '.collab-hub.local.json');
  if (fs.existsSync(localCfg)) { try { const raw = JSON.parse(fs.readFileSync(localCfg, 'utf8'))?.appRoot; if (raw) return path.resolve(normalizeCrossOsPath(String(raw))); } catch (err) { void err; } }
  return path.join(os.homedir(), '.collab-hub');
}
function getDefaultAllowedDbRoots() {
  const effApp = resolveEffectiveAppRoot();
  return [process.env.COLLAB_HUB_DATA_DIR, process.env.COLLAB_HUB_BACKUP_DIR, path.join(effApp, 'data'), path.join(effApp, 'backups'),
    process.platform === 'win32' ? 'D:\\Apps\\CollabHub\\data' : null, process.platform === 'win32' ? 'D:\\Apps\\CollabHub\\backups' : null, os.tmpdir()]
    .filter(Boolean).map((r) => resolveRealAncestor(normalizeCrossOsPath(r)));
}
function assertContainedDbPath(rawPath, label, extraAllowedRoots = null) {
  const s = String(rawPath || '').trim();
  if (!s || s.includes('\0')) throw new Error(`Invalid ${label}: non-empty path required`);
  if (s.replaceAll('\\', '/').split('/').includes('..')) throw new Error(`Invalid ${label} "${s}": parent traversal ("..") forbidden`);
  const abs = path.resolve(s);
  if (!VALID_DB_EXT_RE.test(abs)) throw new Error(`INVALID_DB_EXTENSION: ${label} "${abs}" must end with .db, .sqlite, or .sqlite3`);
  const lst = pathEntryExistsOrSymlink(abs);
  if (lst && lst.isSymbolicLink()) throw new Error(`Invalid ${label} "${s}": symbolic links are forbidden`);
  const cmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p), candCmp = cmp(resolveRealAncestor(abs));
  const allowed = Array.isArray(extraAllowedRoots) && extraAllowedRoots.length > 0 ? extraAllowedRoots.map((r) => resolveRealAncestor(r)) : getDefaultAllowedDbRoots();
  if (!allowed.some((r) => { const rc = cmp(r); return candCmp === rc || candCmp.startsWith(`${rc}${path.sep}`); })) throw new Error(`CANARY_PATH_OUTSIDE_JAIL: ${label} "${abs}" is outside allowed data/backup roots`);
  return abs;
}
function copyFileExclusiveFresh(srcAbs, buildPath) {
  for (let a = 0; a < 8; a += 1) {
    const nonce = randomUUID().replaceAll('-', '').slice(0, 12), dst = buildPath(nonce);
    try { fs.copyFileSync(srcAbs, dst, fs.constants.COPYFILE_EXCL); return { dst, nonce }; } catch (err) { if (err?.code === 'EEXIST') continue; throw err; }
  }
  throw new Error('CANARY_TEMP_COLLISION: unable to allocate exclusive temporary copy path');
}

function tokenizeSqlStatements(sql) {
  const s = String(sql || ''), stmts = []; let cur = [], i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '-' && s[i + 1] === '-') { while (i < s.length && s[i] !== '\n') i += 1; continue; }
    if (ch === '/' && s[i + 1] === '*') { i += 2; while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1; i += 2; continue; }
    if (ch === '\'') { i += 1; while (i < s.length) { if (s[i] === '\'' && s[i + 1] === '\'') { i += 2; continue; } if (s[i] === '\'') { i += 1; break; } i += 1; } cur.push({ type: 'str', value: '' }); continue; }
    if (ch === '"' || ch === '`' || ch === '[') {
      const endCh = ch === '[' ? ']' : ch; let val = ''; i += 1;
      while (i < s.length) { if (endCh !== ']' && s[i] === endCh && s[i + 1] === endCh) { val += endCh; i += 2; continue; } if (s[i] === endCh) { i += 1; break; } val += s[i]; i += 1; }
      cur.push({ type: 'ident', value: val }); continue;
    }
    if (ch === ';') { if (cur.length > 0) stmts.push(cur); cur = []; i += 1; continue; }
    if (/[A-Za-z_]/.test(ch)) { let end = i + 1; while (end < s.length && /[A-Za-z0-9_$]/.test(s[end])) end += 1; cur.push({ type: 'kw', value: s.slice(i, end).toUpperCase() }); i = end; continue; }
    cur.push({ type: 'punct', value: ch }); i += 1;
  }
  if (cur.length > 0) stmts.push(cur);
  return stmts;
}
function lintMigrationSql(upSql, { packId, version, allowDestructive = false }) {
  const stmts = tokenizeSqlStatements(upSql);
  if (stmts.length === 0) throw new Error(`Empty migration SQL in ${packId}@v${version}`);
  for (const toks of stmts) {
    for (const t of toks) {
      if (t.type === 'kw' && FORBIDDEN_KW.has(t.value)) throw new Error(`Forbidden SQL statement (${t.value}) in ${packId}@v${version}`);
      if (!allowDestructive && t.type === 'kw' && DESTRUCTIVE_KW.has(t.value)) throw new Error(`Expand/Contract violation in ${packId}@v${version}: destructive SQL (${t.value}) blocked`);
    }
    if (allowDestructive) continue;
    const first = toks[0];
    if (first?.type === 'kw' && first.value === 'CREATE') {
      let idx = 1; while (toks[idx]?.type === 'kw' && (toks[idx].value === 'TEMP' || toks[idx].value === 'TEMPORARY' || toks[idx].value === 'UNIQUE')) idx += 1;
      if (!(toks[idx]?.type === 'kw' && ALLOWED_CREATE_TARGETS.has(toks[idx].value))) throw new Error(`Expand/Contract violation in ${packId}@v${version}: unsupported CREATE statement`);
    } else if (first?.type === 'kw' && first.value === 'ALTER') {
      const actionIdx = (toks[3]?.type === 'punct' && toks[3].value === '.') ? 5 : 3;
      if (!(toks[1]?.type === 'kw' && toks[1].value === 'TABLE' && (toks[2]?.type === 'kw' || toks[2]?.type === 'ident') && toks[actionIdx]?.type === 'kw' && toks[actionIdx].value === 'ADD')) {
        throw new Error(`Expand/Contract violation in ${packId}@v${version}: only additive ALTER TABLE ... ADD is allowed`);
      }
    } else throw new Error(`Expand/Contract violation in ${packId}@v${version}: non-additive SQL blocked`);
  }
}

export function ensurePackMigrationsTable(db) { db.exec('CREATE TABLE IF NOT EXISTS _pack_migrations (pack_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, up_sha256 TEXT NOT NULL, down_sql TEXT NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (pack_id, version)) STRICT;'); }
export function applyPackMigrations({ db, migrations = [], allow_destructive = false } = {}) {
  if (!db) throw new Error('db is required for canary-upgrader:migrate-pack');
  ensurePackMigrationsTable(db);
  const applied = [];
  for (const m of migrations) {
    const packId = String(m.pack_id || '').trim(), version = Number(m.version), upSql = String(m.up_sql || '').trim(), downSql = String(m.down_sql || '').trim();
    if (!packId || !Number.isInteger(version) || version < 1 || !upSql) throw new Error(`Invalid migration descriptor for pack "${packId}"`);
    lintMigrationSql(upSql, { packId, version, allowDestructive: Boolean(allow_destructive) });
    const upSha = sha256Hex(upSql); db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = db.prepare('SELECT up_sha256 FROM _pack_migrations WHERE pack_id = ? AND version = ?').get(packId, version);
      if (existing) { if (existing.up_sha256 !== upSha) throw new Error(`Migration checksum drift detected for ${packId}@v${version}`); db.exec('COMMIT;'); continue; }
      withMigrationSqlAuthorizer(db, { allowDestructive: Boolean(allow_destructive), allowAdditiveAlter: true }, () => { db.exec(upSql); });
      db.prepare('INSERT INTO _pack_migrations (pack_id, version, name, up_sha256, down_sql, applied_at) VALUES (?, ?, ?, ?, ?, ?)').run(packId, version, String(m.name || `v${version}`), upSha, downSql, new Date().toISOString());
      db.exec('COMMIT;'); applied.push({ pack_id: packId, version, up_sha256: upSha });
    } catch (err) { try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; } throw err; }
  }
  return { ok: true, applied_count: applied.length, applied };
}
const hashFileMeta = (p) => (fs.existsSync(p) ? { sha: sha256Hex(fs.readFileSync(p)), size: fs.statSync(p).size } : null);
export function runShadowCanary({ source_db, snapshot_path, migrations = [], overwrite = false, allowed_roots = null } = {}) {
  if (!source_db || !snapshot_path) throw new Error('source_db and snapshot_path are required for shadow-canary');
  const snapAbs = assertContainedDbPath(snapshot_path, 'snapshot_path', allowed_roots);
  const srcLoc = typeof source_db.location === 'function' ? source_db.location() : null;
  if (srcLoc && srcLoc !== ':memory:' && sameFileIdentity(srcLoc, snapAbs)) throw new Error('CANARY_SOURCE_DEST_IDENTICAL: snapshot_path must not target the live source database');
  fs.mkdirSync(path.dirname(snapAbs), { recursive: true });
  const workDir = fs.mkdtempSync(path.join(path.dirname(snapAbs), '.ch-canary-'));
  let shadowDb = null, swapRes = null;
  try {
    const vacTmp = path.join(workDir, 'vac.db'); source_db.exec(`VACUUM INTO '${vacTmp.replaceAll("'", "''")}';`); fsyncFile(vacTmp);
    const snapshotSha256 = sha256Hex(fs.readFileSync(vacTmp)), shadowPath = path.join(workDir, 'shadow.db');
    fs.copyFileSync(vacTmp, shadowPath, fs.constants.COPYFILE_EXCL); shadowDb = new DatabaseSync(shadowPath);
    const migRes = applyPackMigrations({ db: shadowDb, migrations }), qc = shadowDb.prepare('PRAGMA quick_check').get(); shadowDb.close(); shadowDb = null;
    if (qc?.quick_check !== 'ok') return { ok: false, published: false, snapshot_path: snapAbs, snapshot_sha256: snapshotSha256, migrations_applied: migRes.applied_count, quick_check: qc?.quick_check || 'unknown' };
    const destLockPath = `${snapAbs}.restore.lock`; let destTok;
    try { destTok = acquireExclusiveLock(destLockPath, 2000); } catch (lErr) { throw new Error(`CANARY_PUBLISH_LOCK_HELD: ${lErr.message}`); }
    try {
      const recRes = recoverInterruptedRestoreInternal({ targetAbs: snapAbs });
      if (!recRes.ok) throw new Error(`RESTORE_PRIOR_RECOVERY_INCOMPLETE: resolve interrupted restore journals first (${JSON.stringify(recRes.warnings)})`);
      if (!overwrite) {
        if (fs.existsSync(snapAbs)) throw new Error(`Snapshot file already exists (refusing to overwrite without overwrite: true): ${snapAbs}`);
        for (const sfx of ['-wal', '-shm', '-journal']) if (fs.existsSync(`${snapAbs}${sfx}`)) throw new Error(`SNAPSHOT_SIDECAR_EXISTS: refusing publish while "${sfx}" sidecar exists at destination`);
        try { fs.linkSync(vacTmp, snapAbs); } catch (lkErr) {
          if (lkErr?.code === 'EEXIST') throw new Error(`Snapshot file already exists (refusing to overwrite without overwrite: true): ${snapAbs}`);
          if (lkErr?.code === 'EXDEV' || lkErr?.code === 'EPERM' || lkErr?.code === 'ENOSYS') { try { fs.copyFileSync(vacTmp, snapAbs, fs.constants.COPYFILE_EXCL); fsyncFile(snapAbs); } catch (cpErr) { if (cpErr?.code === 'EEXIST') throw new Error(`Snapshot file already exists (refusing to overwrite without overwrite: true): ${snapAbs}`); throw cpErr; } } else throw lkErr;
        }
        fsyncParentDirBestEffort(snapAbs);
      } else {
        if (fs.existsSync(snapAbs)) assertValidSqliteFile(snapAbs, 'existing snapshot_path');
        const { dst: stagePath, nonce: restoreNonce } = copyFileExclusiveFresh(vacTmp, (n) => `${snapAbs}.stage.${process.pid}.${n}.db`);
        try { fsyncFile(stagePath); } catch (sErr) { try { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); } catch (uErr) { void uErr; } throw sErr; }
        swapRes = executeJournaledSwapUnderLock({ targetAbs: snapAbs, stagePath, restoreNonce });
      }
    } finally { releaseOwnedLock(destLockPath, destTok); }
    return { ok: swapRes ? Boolean(swapRes.ok) : true, published: true, snapshot_path: snapAbs, snapshot_sha256: snapshotSha256, migrations_applied: migRes.applied_count, quick_check: 'ok', ...(swapRes ? { durability: swapRes.durability, cleanup_warnings: swapRes.cleanup_warnings || [] } : {}) };
  } finally { if (shadowDb) { try { shadowDb.close(); } catch (cErr) { void cErr; } } try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (rmErr) { void rmErr; } }
}
function executeJournaledSwapUnderLock({ targetAbs, stagePath, restoreNonce }) {
  let probeDb = null, ownsStage = true;
  const closeProbe = () => { if (!probeDb) return; try { probeDb.exec('ROLLBACK;'); } catch (r) { void r; } try { probeDb.close(); } catch (c) { void c; } probeDb = null; };
  try {
    const targetExistedInitially = fs.existsSync(targetAbs);
    // DrvFS (9P) can discard a renamed, delete-on-close SQLite sidecar while its probe is open.
    const nineP = process.platform === 'linux' && fs.statfsSync(path.dirname(targetAbs)).type === 0x01021997;
    const closeBeforeRename = process.platform === 'win32' || nineP;
    let preMainMeta = null, preWalMeta = null, preJournalMeta = null, origMainStat = null;
    if (targetExistedInitially) {
      origMainStat = fs.lstatSync(targetAbs, { bigint: true });
      if (origMainStat.nlink > 1n) throw new Error(`TARGET_DB_HARDLINKED_UNSAFE: refusing restore on multiply-linked target (nlink=${origMainStat.nlink})`);
      try { probeDb = new DatabaseSync(targetAbs, { timeout: 250 }); probeDb.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;'); }
      catch (err) {
        closeProbe();
        if (isSqliteBusyError(err)) throw new Error(`TARGET_DB_BUSY_QUIESCE_REQUIRED: target database is actively locked (${err.message})`);
        throw new Error(`TARGET_DB_EXCLUSIVE_LOCK_FAILED: cannot acquire exclusive lock on target (${err.message})`);
      }
      if (closeBeforeRename) {
        probeDb.exec('ROLLBACK;');
        if (String(probeDb.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase() === 'wal' && probeDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy) throw new Error('TARGET_DB_BUSY_QUIESCE_REQUIRED: wal checkpoint busy during Windows quiesce');
        preMainMeta = hashFileMeta(targetAbs); preWalMeta = hashFileMeta(`${targetAbs}-wal`); preJournalMeta = hashFileMeta(`${targetAbs}-journal`); closeProbe();
      }
    }
    const stageIdentity = captureIdentity(stagePath);
    const stageSha256 = fileChecksum(stagePath, stageIdentity);
    const journalPath = `${targetAbs}.restore-journal.${restoreNonce}.json`;
    const backupSuffixes = targetExistedInitially ? ['-wal', '-shm', '-journal', ''] : ['-wal', '-shm', '-journal'];
    if (!targetExistedInitially && fs.existsSync(targetAbs)) throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: target main appeared before quarantine');
    const originalIds = Object.fromEntries(SIDECAR_SUFFIXES.map(sfx => [sfx, captureIdentity(targetAbs + sfx)]));
    if (originalIds[''] !== (origMainStat ? identityFromStat(origMainStat) : null)) throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: main changed before quarantine');
    const plannedBackups = backupSuffixes.filter(sfx => originalIds[sfx]).map(sfx => ({ orig: targetAbs + sfx, bak: targetAbs + sfx + '.bak.' + process.pid + '.' + restoreNonce, sfx }));
    const quarantinedSidecars = plannedBackups.filter(b => b.sfx).map(b => b.sfx);
    let concurrentReappeared = false;
    try {
      const jBase = { nonce: restoreNonce, pid: process.pid, targetBase: path.basename(targetAbs), stageSha256, stageIdentity, originalIds, targetExistedInitially, originalSidecars: quarantinedSidecars };
      writeJsonAtomicDurable(journalPath, { ...jBase, phase: 'planned' }, { strictDirSync: process.platform !== 'win32' }); ownsStage = false;
      for (const b of plannedBackups) {
        expectIdentity(b.orig, originalIds[b.sfx]);
        expectIdentity(b.bak, null);
        fs.renameSync(b.orig, b.bak);
        if (nineP && captureIdentity(b.bak) === null && fs.readdirSync(path.dirname(b.bak)).includes(path.basename(b.bak))) {
          throw new Error('TARGET_DB_BUSY_QUIESCE_REQUIRED: renamed file is hidden by an open 9P handle. Close the handle, then recover and retry.');
        }
        expectIdentity(b.bak, originalIds[b.sfx]);
      }
      for (const reqSfx of quarantinedSidecars) if (CRITICAL_SIDECARS.has(reqSfx) && !fs.existsSync(`${targetAbs}${reqSfx}.bak.${process.pid}.${restoreNonce}`)) throw new Error(`RESTORE_CRITICAL_SIDECAR_NOT_BACKED_UP: ${reqSfx}`);
      if (fs.existsSync(targetAbs)) { concurrentReappeared = true; throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: target main reappeared before cutover'); }
      if (closeBeforeRename && targetExistedInitially) {
        const postMain = hashFileMeta(`${targetAbs}.bak.${process.pid}.${restoreNonce}`), postWal = hashFileMeta(`${targetAbs}-wal.bak.${process.pid}.${restoreNonce}`), postJournal = hashFileMeta(`${targetAbs}-journal.bak.${process.pid}.${restoreNonce}`);
        const walOk = postWal === null ? (!preWalMeta || preWalMeta.size === 0) : (preWalMeta !== null && postWal.sha === preWalMeta.sha);
        if (!postMain || !preMainMeta || postMain.sha !== preMainMeta.sha || !walOk || (postJournal?.sha || null) !== (preJournalMeta?.sha || null) || fs.existsSync(`${targetAbs}-wal`) || fs.existsSync(`${targetAbs}-journal`)) throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: target modified during quiesce window');
      }
      writeJsonAtomicDurable(journalPath, { ...jBase, phase: 'swapping' }, { strictDirSync: process.platform !== 'win32' });
      for (const suffix of SIDECAR_SUFFIXES) expectIdentity(targetAbs + suffix, null);
      try { fs.linkSync(stagePath, targetAbs); }
      catch (lkErr) {
        if (lkErr?.code === 'EEXIST') { concurrentReappeared = true; throw new Error('TARGET_DB_CONCURRENT_WRITE_DETECTED: target main created concurrently at cutover'); }
        throw new Error(`ATOMIC_NO_REPLACE_UNSUPPORTED: hardlink cutover failed (${lkErr.message})`);
      }
      expectIdentity(targetAbs, stageIdentity);
      syncRestoreEntries(journalPath, [targetAbs]);
      for (const suffix of SIDECAR_SUFFIXES.slice(1)) expectIdentity(targetAbs + suffix, null);
      const health = inspectDbHealth(targetAbs, { isolateWal: true });
      if (health.status !== 'healthy') throw new Error('Post-restore quick_check failed: ' + (health.error || health.status));
      for (const suffix of SIDECAR_SUFFIXES.slice(1)) expectIdentity(targetAbs + suffix, null);
      expectIdentity(targetAbs, stageIdentity);
      expectStageContents(targetAbs, stageIdentity, stageSha256);
      writeJsonAtomicDurable(journalPath, { ...jBase, phase: 'verified' }, { strictDirSync: process.platform !== 'win32' });
    } catch (err) {
      closeProbe();
      if (fs.existsSync(journalPath)) ownsStage = false;
      if (!concurrentReappeared && fs.existsSync(journalPath)) { try { recoverInterruptedRestoreInternal({ targetAbs }); } catch (rbErr) { void rbErr; } }
      if (!/ATOMIC_NO_REPLACE_UNSUPPORTED|TARGET_DB_CONCURRENT_WRITE_DETECTED/.test(String(err?.message || '')) && /EBUSY|EPERM/i.test(String(err?.code || err?.message || ''))) throw new Error(`TARGET_DB_BUSY_QUIESCE_REQUIRED: target database handle is open (${err.message})`);
      throw err;
    }
    const cleanupWarnings = [];
    let stageCleaned = false, finishingJournal = false;
    const mainBak = plannedBackups.find(b => !b.sfx)?.bak;
    expectStageContents(targetAbs, stageIdentity, stageSha256);
    const retired = retireReplacedInode(mainBak, originalIds['']);
    closeProbe();
    if (!retired.ok) cleanupWarnings.push({ path: mainBak, error: retired.error });
    else {
      try {
        expectIdentity(targetAbs, stageIdentity);
        expectIdentity(stagePath, stageIdentity);
        fs.unlinkSync(stagePath);
        stageCleaned = true;
        for (const b of plannedBackups) {
          expectIdentity(b.bak, originalIds[b.sfx]);
          fs.unlinkSync(b.bak);
        }
        finishingJournal = true;
        finishRestoreJournal(journalPath, [targetAbs]);
      } catch (err) { cleanupWarnings.push({ path: journalPath, error: err.message }); }
    }
    return { ok: retired.ok && stageCleaned && !(finishingJournal && cleanupWarnings.length), published: true, restored_path: targetAbs, quarantined_sidecars: quarantinedSidecars, cleanup_warnings: cleanupWarnings, durability: cleanupWarnings.length ? 'unconfirmed' : restoreDurability() };
  } finally { closeProbe(); if (ownsStage && fs.existsSync(stagePath)) { try { fs.unlinkSync(stagePath); } catch (uErr) { void uErr; } } }
}
export function recoverInterruptedRestore({ target_db_path, allowed_roots = null, export_offline_copy = false, after_writers_stopped = null } = {}) {
  if (![null, 'rollback', 'keep_publication'].includes(after_writers_stopped) || (export_offline_copy && after_writers_stopped)) {
    throw new Error('Choose export_offline_copy or a single supported after_writers_stopped resolution');
  }
  const targetAbs = assertContainedDbPath(target_db_path, 'target_db_path', allowed_roots);
  if (!fs.existsSync(path.dirname(targetAbs))) return recoverInterruptedRestoreInternal({ targetAbs, afterWritersStopped: after_writers_stopped });
  const maintLockPath = `${targetAbs}.restore.lock`; let lockToken;
  try { lockToken = acquireExclusiveLock(maintLockPath, 0); } catch (lErr) { throw new Error(`RESTORE_MAINTENANCE_LOCK_HELD: another live restore is active on target (${lErr.message})`); }
  try { return recoverInterruptedRestoreInternal({ targetAbs, exportCopy: export_offline_copy === true, afterWritersStopped: after_writers_stopped }); } finally { releaseOwnedLock(maintLockPath, lockToken); }
}
export function safeAtomicRestore({ target_db_path, snapshot_path, allowed_roots = null } = {}) {
  if (!target_db_path || !snapshot_path) throw new Error('target_db_path and snapshot_path are required for safe-restore');
  const targetAbs = assertContainedDbPath(target_db_path, 'target_db_path', allowed_roots), snapAbs = assertContainedDbPath(snapshot_path, 'snapshot_path', allowed_roots);
  if (sameFileIdentity(targetAbs, snapAbs)) throw new Error('target_db_path and snapshot_path must differ');
  assertValidSqliteFile(snapAbs, 'snapshot_path');
  for (const sfx of ['-wal', '-journal']) if (fs.existsSync(`${snapAbs}${sfx}`) && fs.statSync(`${snapAbs}${sfx}`).size > 0) throw new Error(`SNAPSHOT_NOT_STANDALONE_WAL_PRESENT: snapshot has non-empty "${sfx}" sidecar`);
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  const maintLockPath = `${targetAbs}.restore.lock`; let lockToken;
  try { lockToken = acquireExclusiveLock(maintLockPath, 0); } catch (lErr) { throw new Error(`RESTORE_MAINTENANCE_LOCK_HELD: another live restore is active on target (${lErr.message})`); }
  try {
    const recRes = recoverInterruptedRestoreInternal({ targetAbs });
    if (!recRes.ok) throw new Error(`RESTORE_PRIOR_RECOVERY_INCOMPLETE: resolve interrupted restore journals first (${JSON.stringify(recRes.warnings)})`);
    const { dst: stagePath, nonce: restoreNonce } = copyFileExclusiveFresh(snapAbs, (n) => `${targetAbs}.stage.${process.pid}.${n}.db`);
    try {
      const stageDb = new DatabaseSync(stagePath); let qcOk = false;
      try { qcOk = stageDb.prepare('PRAGMA quick_check').get()?.quick_check === 'ok'; } finally { stageDb.close(); for (const sfx of ['-wal', '-shm', '-journal']) if (fs.existsSync(`${stagePath}${sfx}`)) fs.unlinkSync(`${stagePath}${sfx}`); }
      if (!qcOk) throw new Error('Snapshot failed pre-restore PRAGMA quick_check');
      fsyncFile(stagePath);
    } catch (err) { if (fs.existsSync(stagePath)) fs.unlinkSync(stagePath); throw err; }
    return executeJournaledSwapUnderLock({ targetAbs, stagePath, restoreNonce });
  } finally { releaseOwnedLock(maintLockPath, lockToken); }
}
export function registerPack({ registerCapability }) {
  registerCapability('canary-upgrader:migrate-pack', applyPackMigrations, { privileged: true });
  registerCapability('canary-upgrader:shadow-canary', runShadowCanary, { privileged: true });
  registerCapability('canary-upgrader:safe-restore', safeAtomicRestore, { privileged: true });
}
