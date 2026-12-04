import { needsOfflinePairing, offlineRecoveryError, recoveryGuidance } from './offline-restore.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fsyncFile, listRestoreJournalEntries, validateRestoreJournalMetadata, writeJsonAtomicDurable } from '../../kernel/contracts.mjs';
import { captureIdentity, expectIdentity, expectStageContents, finishRestoreJournal, inspectDbHealth, retireReplacedInode, sameEntryName, restoreDurability, syncRestoreEntries } from './restore-files.mjs';

const SUFFIXES = ['', '-wal', '-shm', '-journal'];
const CRITICAL = new Set(['-wal', '-journal']);
const conflicts = detail => Object.assign(new Error('RESTORE_OWNERSHIP_UNCERTAIN: ' + detail), { code: 'RESTORE_OWNERSHIP_UNCERTAIN' });
const rollbackUnavailable = detail => Object.assign(new Error(detail), { code: 'RESTORE_ROLLBACK_UNAVAILABLE' });
const unavailableGuidance = target => ({
  target, next_step: 'Keep the current database and all journal evidence. If the recorded original cannot be recovered, verify a separate backup in a new directory before switching the application with writers stopped.',
});

function validateEvidence(rec) {
  if (rec.originalIds === undefined && rec.stageIdentity === undefined) return;
  const valid = id => typeof id === 'string' && /^\d+:\d+:-?\d+$/.test(id);
  if (!valid(rec.stageIdentity) || !rec.originalIds || typeof rec.originalIds !== 'object' ||
      SUFFIXES.some(s => !Object.hasOwn(rec.originalIds, s) || (rec.originalIds[s] !== null && !valid(rec.originalIds[s]))) ||
      Boolean(rec.originalIds['']) !== rec.targetExistedInitially ||
      !Array.isArray(rec.originalSidecars) || SUFFIXES.slice(1).some(s => Boolean(rec.originalIds[s]) !== rec.originalSidecars.includes(s))) {
    throw conflicts('invalid recorded file identities');
  }
}

function removePrivate(file, expected) {
  const id = captureIdentity(file);
  if (!id) return;
  if (!expected || id !== expected) throw conflicts('private entry changed: ' + path.basename(file));
  fs.unlinkSync(file);
}

function captureEntries(target, rec, originalsOnly = false) {
  return SUFFIXES.map(suffix => {
    const live = target + suffix, backup = live + '.bak.' + rec.pid + '.' + rec.nonce;
    const backupId = captureIdentity(backup);
    const liveId = originalsOnly && (backupId || !rec.originalIds?.[suffix]) ? null : captureIdentity(live);
    const original = rec.originalIds ? rec.originalIds[suffix] : backupId;
    if (backupId && backupId !== original) throw conflicts('quarantined file changed: ' + path.basename(backup));
    return { suffix, live, backup, liveId, backupId, original };
  });
}

function validateRollback(rec, entries, stageId) {
  const main = entries[0];
  const known = rec.originalIds !== undefined;
  const planned = rec.phase === 'planned';
  const had = new Set(rec.originalSidecars ?? entries.slice(1).filter(e => e.backupId).map(e => e.suffix));
  if (!known && rec.targetExistedInitially && entries.slice(1).some(e =>
    (e.backupId && main.liveId) || (e.liveId && main.backupId))) throw conflicts('legacy main and sidecar pairing is unproven');
  for (const e of entries) {
    if (e.suffix === '') {
      if (e.liveId && (planned || e.liveId !== stageId)) {
        if (!rec.targetExistedInitially) throw conflicts('main appeared on an initially empty path');
        if (known && e.liveId !== e.original) throw conflicts('live main differs from original and staged inode');
        if (!known && e.backupId) throw conflicts('legacy main and backup both present');
      }
      if (rec.targetExistedInitially && !e.backupId && (!e.liveId || (stageId && e.liveId === stageId))) throw conflicts('original main missing');
    } else {
      if (had.has(e.suffix) && !e.liveId && !e.backupId && CRITICAL.has(e.suffix)) throw conflicts('original sidecar missing: ' + e.suffix);
      if (!e.liveId) continue;
      if (known && e.liveId !== e.original) throw conflicts('unexpected live sidecar: ' + e.suffix);
      if (!known && (e.backupId || (!planned && main.liveId && main.backupId) || (rec.originalSidecars && !had.has(e.suffix)))) {
        throw conflicts('legacy sidecar owner unknown: ' + e.suffix);
      }
    }
  }
  if (!known && !planned && !rec.originalSidecars && main.backupId && entries.slice(1).some(e => e.liveId && !e.backupId)) throw conflicts('legacy sidecar owner unknown');
}

function checkHealth(file, reason, requestedRollback = false) {
  const result = inspectDbHealth(file, { isolateWal: true });
  if (result.status === 'healthy') return;
  const message = reason + ':' + result.status + ':' + (result.error || '');
  throw requestedRollback ? rollbackUnavailable(message) : new Error(message);
}

function displacedRecoveryError(target, removed) {
  const err = Object.assign(new Error('OFFLINE_RECOVERY_REQUIRED: published main was already moved during rollback'), { code: 'OFFLINE_RECOVERY_REQUIRED' });
  err.offline_recovery = {
    ...recoveryGuidance(target), retained_main: fs.existsSync(removed) ? removed : target,
    maintenance: 'Stop all writers. An unchanged displaced main with recorded ownership can be rolled back when the original needs no sidecar pairing. If its quarantined original WAL or another required sidecar needs pairing, use --export-original, verify the copy and switch with all writers stopped. For an originally empty target, keep_publication can restore the published name.',
    sidecar_paths: SUFFIXES.slice(1).map(suffix => target + suffix),
    other_sidecar_bases: [removed, removed.slice(0, -'.rollback'.length)],
    next_step: 'Stop writers and preserve all files. With independent evidence that a WAL belongs to the retained main, copy that main as publication.db and its WAL as publication.db-wal into a new private directory. Open only that copy, checkpoint it and verify its integrity and expected records. An unproven pair requires an independent backup.',
  };
  return err;
}

function verifyPrivateSidecars(target, stage, removed) {
  // A stopped operator may have opened one of these aliases in SQLite during inspection.
  for (const base of [stage, removed]) {
    if (SUFFIXES.slice(1).some(suffix => captureIdentity(base + suffix))) throw displacedRecoveryError(target, removed);
  }
}

function verifyPublicationLinks(target, stage, removed, publicationId) {
  let count = 0, owned;
  for (const name of [target, stage, removed]) {
    const observed = captureIdentity(name);
    if (!observed) continue;
    if (observed !== publicationId) throw conflicts('publication name changed: ' + name);
    count++;
    owned = name;
  }
  if (!owned || fs.lstatSync(owned, { bigint: true }).nlink !== BigInt(count)) {
    throw conflicts('publication has an unrecorded hard link; preserve all names and identify its owner');
  }
}

function keepNewPublication(target, entries, rec, stage, removed, journal) {
  const displaced = captureIdentity(removed);
  if (rec.targetExistedInitially || !rec.originalIds || Object.values(rec.originalIds).some(Boolean) || !rec.stageIdentity ||
      (displaced && displaced !== rec.stageIdentity) || (entries[0].liveId ?? displaced) !== rec.stageIdentity) {
    if (displaced) throw displacedRecoveryError(target, removed);
    throw conflicts('keep_publication requires the recorded published inode on an originally empty target');
  }
  const wasDisplaced = Boolean(displaced || rec.keepDisplaced);
  const verifyNamespace = () => {
    verifyPublicationLinks(target, stage, removed, rec.stageIdentity);
    verifyPrivateSidecars(target, stage, removed);
    for (const e of entries.slice(1)) {
      if (wasDisplaced && captureIdentity(e.live)) throw displacedRecoveryError(target, removed);
      expectIdentity(e.live, e.liveId);
    }
    expectIdentity(target, rec.stageIdentity);
  };
  verifyPublicationLinks(target, stage, removed, rec.stageIdentity);
  verifyPrivateSidecars(target, stage, removed);
  if (wasDisplaced && entries.slice(1).some(e => e.liveId)) throw displacedRecoveryError(target, removed);
  if (displaced && !rec.keepDisplaced) {
    // Persist the offline choice before retiring its evidence. A crash after the last alias
    // is removed must still require confirmation and recheck both private SQLite namespaces.
    writeJsonAtomicDurable(journal, { ...rec, keepDisplaced: true }, { strictDirSync: process.platform !== 'win32' });
  }
  if (!entries[0].liveId) {
    expectStageContents(removed, rec.stageIdentity, rec.stageSha256);
    checkHealth(removed, 'publication_unhealthy');
    // The operator stopped all writers. Never replace an occupied canonical name.
    fs.linkSync(removed, target);
  }
  verifyNamespace();
  checkHealth(target, 'publication_unhealthy');
  const files = [target];
  fsyncFile(target);
  for (const e of entries.slice(1)) {
    expectIdentity(e.live, e.liveId);
    if (e.liveId) { fsyncFile(e.live); files.push(e.live); }
  }
  // The operator chose the current publication, including committed writes after staging.
  // Make its canonical name durable before releasing the two private names for the same inode.
  syncRestoreEntries(journal, files);
  verifyNamespace();
  removePrivate(stage, rec.stageIdentity);
  verifyNamespace();
  removePrivate(removed, rec.stageIdentity);
  const verifyKept = () => {
    verifyNamespace();
    expectIdentity(stage, null);
    expectIdentity(removed, null);
  };
  finishRestoreJournal(journal, files, verifyKept);
  return { kept: target };
}

function recoverEntry(dir, entry, rec, { exportCopy, afterWritersStopped }) {
  const target = path.join(dir, entry.candBase);
  const journal = entry.fullPath;
  // Export is strictly read-only with respect to every live and journal entry, even when ordinary replay could finish.
  if (exportCopy) throw offlineRecoveryError(target, captureEntries(target, rec, true), rec, true);
  const stage = target + '.stage.' + rec.pid + '.' + rec.nonce + '.db';
  const removed = stage + '.rollback';
  const stageOnDisk = captureIdentity(stage);
  const stageId = rec.stageIdentity ?? stageOnDisk;
  if (stageOnDisk && stageOnDisk !== stageId) throw conflicts('staging file changed');
  const removedId = captureIdentity(removed);
  // A previous process may have displaced the publication before its journal was replayed.
  // Its canonical sidecars can still receive commits from a writer holding the old inode.
  if (rec.keepDisplaced && !afterWritersStopped) throw displacedRecoveryError(target, removed);
  if (removedId && (!afterWritersStopped || !rec.originalIds)) throw displacedRecoveryError(target, removed);
  if (removedId && removedId !== stageId) throw conflicts('rollback quarantine belongs to another file');
  if (removedId || rec.keepDisplaced) verifyPrivateSidecars(target, stage, removed);
  const entries = captureEntries(target, rec);
  const main = entries[0];
  if ((removedId || rec.keepDisplaced) && entries.slice(1).some(e => e.liveId && (!main.liveId || e.liveId !== e.original))) {
    throw displacedRecoveryError(target, removed);
  }
  if (afterWritersStopped === 'keep_publication') return keepNewPublication(target, entries, rec, stage, removed, journal);
  try {
    if (stageOnDisk && (rec.stageSha256 || rec.phase !== 'planned')) expectStageContents(stage, stageId, rec.stageSha256);
    if (removedId) expectStageContents(removed, stageId, rec.stageSha256);
    if (!stageOnDisk && main.liveId && main.liveId === stageId) expectStageContents(target, stageId, rec.stageSha256);
  } catch (err) {
    const offline = offlineRecoveryError(target, entries, rec, exportCopy);
    offline.message = err.message;
    throw offline;
  }

  const requestedRollback = afterWritersStopped === 'rollback';
  if (requestedRollback) {
    if (!rec.originalIds) throw rollbackUnavailable('Legacy journal has no original identities to prove rollback');
    if (main.original && main.original === stageId) throw rollbackUnavailable('Publication and original main have the same recorded identity');
    if (rec.targetExistedInitially && !main.backupId && main.liveId !== main.original) throw rollbackUnavailable('Recorded original main missing from both live and backup paths');
  }
  let health;
  // A verified phase permits automatic commit cleanup. An explicit rollback chooses the original instead.
  if (rec.phase === 'verified' && !requestedRollback) {
    if (main.liveId && main.liveId !== stageId) throw conflicts('cannot attribute verified live main');
    if (entries.slice(1).some(e => e.liveId)) throw conflicts('unattributed sidecar on verified target');
    if (main.backupId && !rec.originalIds) throw conflicts('legacy verified backup owner unknown');
    syncRestoreEntries(journal, main.liveId ? [target] : []);
    health = inspectDbHealth(target, { isolateWal: true });
    for (const e of entries.slice(1)) expectIdentity(e.live, null);
  }
  if (health?.status === 'healthy') {
    expectStageContents(target, stageId, rec.stageSha256);
    const retired = retireReplacedInode(main.backup, main.original);
    if (!retired.ok) throw new Error(retired.error);
  } else {
    if (health && (health.status === 'inconclusive' || !rec.targetExistedInitially)) throw new Error('verified_target_unrecoverable:' + health.status);
    validateRollback(rec, entries, stageId);
    // An SQLite lock cannot prevent an idle external handle from later opening a WAL.
    // Automatic recovery must not vacate the canonical published name while a writer might use it.
    if (main.liveId && main.liveId === stageId && afterWritersStopped !== 'rollback') {
      throw offlineRecoveryError(target, entries, rec, false);
    }
    if (needsOfflinePairing(rec, entries, stageId)) throw offlineRecoveryError(target, entries, rec, exportCopy);
    if (main.backupId && !entries[1].backupId && !entries[1].liveId) checkHealth(main.backup, 'backup_unhealthy', requestedRollback);
    if (rec.phase !== 'planned' && rec.phase !== 'rolling_back') {
      writeJsonAtomicDurable(journal, { ...rec, phase: 'rolling_back' }, { strictDirSync: process.platform !== 'win32' });
    }
    syncRestoreEntries(journal);
    if (main.liveId && main.liveId === stageId && !removedId) {
      for (const side of entries.slice(1)) expectIdentity(side.live, null);
      expectStageContents(target, stageId, rec.stageSha256);
      fs.renameSync(target, removed);
      try {
        expectStageContents(removed, stageId, rec.stageSha256);
        for (const side of entries.slice(1)) expectIdentity(side.live, null);
      }
      catch (err) {
        // A rename can move a peer that changed since preflight. Keep it and restore its name only when vacant.
        try { fs.linkSync(removed, target); } catch (relink) { if (relink.code !== 'EEXIST') throw new AggregateError([err, relink], err.message + '; live name could not be restored: ' + relink.message); }
        throw err;
      }
    } else if (main.liveId && main.liveId === stageId) throw conflicts('published main and rollback quarantine both present');

    // A hard link installs only into an empty name. Keep every backup through the durability barrier.
    for (const e of entries) {
      if (e.suffix) expectIdentity(target, rec.targetExistedInitially ? (main.original || main.liveId) : null);
      if (!e.backupId) continue;
      expectIdentity(e.backup, e.backupId);
      const live = captureIdentity(e.live);
      if (live === null) {
        if (e.suffix) throw offlineRecoveryError(target, entries, rec, exportCopy);
        for (const side of entries.slice(1)) expectIdentity(side.live, null);
        fs.linkSync(e.backup, e.live);
        for (const side of entries.slice(1)) expectIdentity(side.live, null);
      }
      expectIdentity(e.live, e.backupId);
    }
    if (rec.targetExistedInitially) checkHealth(target, 'post_restore_unhealthy');
    else {
      expectIdentity(target, null);
      for (const side of entries.slice(1)) expectIdentity(side.live, side.liveId);
    }
    syncRestoreEntries(journal, entries.filter(e => fs.existsSync(e.live)).map(e => e.live));
  }

  if (captureIdentity(stage) && (rec.stageSha256 || rec.phase !== 'planned')) expectStageContents(stage, stageId, rec.stageSha256);
  // Another process can still write through an open descriptor after the digest check.
  // Preserve the displaced published inode and report its name, including after a retry.
  const retained = captureIdentity(removed) ? removed : null;
  if (retained) expectStageContents(retained, stageId, rec.stageSha256);
  const verifyRollback = () => {
    if (!requestedRollback) return;
    if (retained) verifyPrivateSidecars(target, stage, removed);
    for (const e of entries) {
      const observed = captureIdentity(e.live);
      if (e.suffix === '-shm' && !observed) continue;
      if (observed === e.original) continue;
      if (retained) throw displacedRecoveryError(target, retained);
      throw conflicts('live namespace changed during rollback cleanup');
    }
  };
  verifyRollback();
  removePrivate(stage, stageId);
  verifyRollback();
  for (const e of entries) removePrivate(e.backup, e.original);
  finishRestoreJournal(journal, retained ? [retained] : [], verifyRollback);
  return { retained };
}

export function recoverInterruptedRestoreInternal({ targetAbs, exportCopy = false, afterWritersStopped = null }) {
  const dir = path.dirname(targetAbs), requested = path.basename(targetAbs);
  const warnings = [], retainedPublications = [], keptPublications = [];
  let recovered = 0;
  if (fs.existsSync(dir)) for (const entry of listRestoreJournalEntries(targetAbs)) {
    if (!sameEntryName(dir, entry.candBase, requested)) continue;
    try {
      if (!entry.validName) throw new Error('malformed_journal_filename');
      const rec = JSON.parse(fs.readFileSync(entry.fullPath, 'utf8'));
      if (!validateRestoreJournalMetadata(rec, entry.nonce)) throw new Error('invalid_journal_metadata');
      if (rec.targetBase !== undefined && (typeof rec.targetBase !== 'string' || !sameEntryName(dir, rec.targetBase, entry.candBase))) throw new Error('journal_target_mismatch');
      validateEvidence(rec);
      const result = recoverEntry(dir, entry, rec, { exportCopy, afterWritersStopped });
      if (result.retained) retainedPublications.push(result.retained);
      if (result.kept) keptPublications.push(result.kept);
      recovered++;
    } catch (err) {
      const warning = { path: entry.fullPath, error: err.message };
      if (err.code) warning.code = err.code;
      if (err.code === 'RESTORE_ROLLBACK_UNAVAILABLE') warning.offline_recovery = unavailableGuidance(targetAbs);
      else if (err.offline_recovery) warning.offline_recovery = err.offline_recovery;
      else if (err.code === 'RESTORE_OWNERSHIP_UNCERTAIN' || /TARGET_DB_CONCURRENT_WRITE_DETECTED/.test(err.message)) warning.offline_recovery = recoveryGuidance(targetAbs);
      warnings.push(warning);
    }
  }
  if (afterWritersStopped === 'rollback' && recovered === 0 && warnings.length === 0) {
    warnings.push({ path: targetAbs, code: 'RESTORE_ROLLBACK_UNAVAILABLE', error: 'No pending restore journal identifies the requested original state', offline_recovery: unavailableGuidance(targetAbs) });
  }
  if (afterWritersStopped === 'keep_publication' && recovered === 0 && warnings.length === 0) {
    warnings.push({
      path: targetAbs, code: 'RESTORE_PUBLICATION_UNVERIFIED', error: 'No pending restore journal identifies the publication to keep',
      offline_recovery: { target: targetAbs, next_step: 'Preserve any existing files. Verify the database and its provenance independently before using it, or recover from a verified backup.' },
    });
  }
  return { ok: warnings.length === 0, recovered, warnings, retained_publications: retainedPublications, kept_publications: keptPublications, durability: warnings.length ? 'unconfirmed' : restoreDurability() };
}
