import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureIdentity, expectIdentity, fileChecksum, syncRestoreEntries } from './restore-files.mjs';
import { fsyncFile } from '../../kernel/contracts.mjs';

// Installing a main and a WAL needs more than an atomic link per pathname.
// Work in a new directory when the original namespace requires multiple changes.
export function needsOfflinePairing(rec, entries, stageId) {
  const main = entries[0], sides = entries.slice(1);
  if (sides.some(e => e.backupId && !e.liveId)) return true;
  return sides.some(e => e.liveId) && (main.liveId === stageId && stageId !== null ||
    rec.targetExistedInitially && main.liveId === null);
}

const pairingGuidance = 'A quarantined original WAL or other required sidecar must be paired with its recorded main in a private copy, even when the publication has no live sidecars.';

export function recoveryGuidance(target) {
  return {
    target,
    local_command: ['node', 'src/packs/canary-upgrader/recover.mjs', '--db', target],
    maintenance: 'Stop all writers and keep them stopped. Use --after-writers-stopped rollback only for an unchanged publication without live sidecars when the original needs no sidecar pairing. For a quarantined original sidecar requiring pairing, use --export-original and verify the copy before switching. On an originally empty target, keep_publication accepts a healthy publication with recorded ownership.',
  };
}

export function offlineRecoveryError(target, entries, rec, exportCopy) {
  const err = Object.assign(new Error('OFFLINE_RECOVERY_REQUIRED: preserving the live database and journal'), { code: 'OFFLINE_RECOVERY_REQUIRED' });
  const inputs = entries.filter(e => e.original || e.backupId).map(e => ({
    suffix: e.suffix, path: e.backupId ? e.backup : e.liveId === e.original ? e.live : null, identity: e.original
  }));
  err.offline_recovery = {
    ...recoveryGuidance(target), inputs, next_step: rec.originalIds
      ? 'Use --export-original to create a private copy from the recorded originals. Stop writers before switching to the returned database.'
      : 'Stop all writers and identify original files from an independent backup before rebuilding in a separate directory.'
  };
  if (rec.originalIds?.[''] && entries.slice(1).some(e => e.backupId && e.liveId !== e.original)) {
    const guide = err.offline_recovery;
    guide.local_command = [...guide.local_command, '--export-original'];
    guide.maintenance = pairingGuidance;
    guide.next_step = 'Run the export command and verify the standalone database and its expected records. Stop all writers and keep them stopped while switching to that database.';
  }
  if (!exportCopy || !rec.originalIds) return err;
  try { err.offline_recovery.copy = exportOriginal(path.dirname(target), entries); }
  catch (failure) { err.offline_recovery.copy_error = failure.message; }
  return err;
}

function exportOriginal(parent, entries) {
  const sources = entries.filter(e => e.original && (e.backupId || e.liveId === e.original)).map(e => ({
    suffix: e.suffix, file: e.backupId ? e.backup : e.live, identity: e.original
  }));
  for (const e of entries) {
    if (e.original && e.suffix !== '-shm' && !sources.some(s => s.suffix === e.suffix)) throw new Error('Missing original file: ' + e.suffix);
  }
  if (!sources.length) return { directory: null, database: null, state: 'original_main_absent' };
  const snapshots = sources.map(s => fileChecksum(s.file, s.identity));
  const dir = fs.mkdtempSync(path.join(parent, '.ch-offline-restore-'));
  const base = path.join(dir, 'original.db');
  try {
    for (const [i, source] of sources.entries()) {
      const copy = base + source.suffix;
      fs.copyFileSync(source.file, copy, fs.constants.COPYFILE_EXCL);
      if (fileChecksum(copy, captureIdentity(copy)) !== snapshots[i]) throw new Error('Source changed during recovery copy');
    }
    for (const [i, source] of sources.entries()) {
      if (fileChecksum(source.file, source.identity) !== snapshots[i]) throw new Error('Original source changed during export');
    }
    if (!sources.some(s => s.suffix === '')) {
      for (const s of sources) fsyncFile(base + s.suffix);
      syncRestoreEntries(path.join(dir, 'original.db'), sources.map(s => base + s.suffix));
      return { directory: dir, database: null, state: 'original_main_absent', next_step: 'Keep these original sidecar bytes for offline inspection. Reconstructing a database also requires its matching original main.' };
    }
    // Shared memory is a disposable index. SQLite reconstructs it from the copied WAL.
    if (fs.existsSync(base + '-shm')) fs.unlinkSync(base + '-shm');
    const db = new DatabaseSync(base);
    try {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (checkpoint.busy || db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') throw new Error('Private copy did not become standalone');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Private copy failed integrity check');
    } finally { db.close(); }
    for (const suffix of ['-wal', '-shm', '-journal']) expectIdentity(base + suffix, null);
    fsyncFile(base);
    syncRestoreEntries(base, [base]);
    return { directory: dir, database: base, state: 'verified_standalone', sha256: fileChecksum(base, captureIdentity(base)) };
  } catch (err) { fs.rmSync(dir, { recursive: true, force: true }); throw err; }
}
