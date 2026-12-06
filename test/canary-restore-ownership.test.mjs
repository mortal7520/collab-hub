import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeAtomicRestore, recoverInterruptedRestore } from '../src/packs/canary-upgrader/index.mjs';
import { assertProps, fileIdentity as id, makeTempDir, readCol, sha256, withSqlite } from './shared-test-kit.mjs';

const RECOVER_CLI = fileURLToPath(new URL('../src/packs/canary-upgrader/recover.mjs', import.meta.url));
const database = (file, label) => withSqlite(file, (db) => {
  db.exec('CREATE TABLE sample(label TEXT)');
  db.prepare('INSERT INTO sample VALUES (?)').run(label);
});
const storedLabel = (file) => readCol(file, 'SELECT label FROM sample', 'label')[0];
const assertExist = (...files) => { for (const f of files) assert.ok(fs.existsSync(f), f); };
const assertAbsent = (...files) => { for (const f of files) assert.equal(fs.existsSync(f), false, f); };

function snapshotBytes(files) {
  const before = files.map((f) => fs.readFileSync(f));
  return () => assert.deepEqual(files.map((f) => fs.readFileSync(f)), before);
}

function withFsHook(t, method, makeImpl, fn) {
  const orig = fs[method];
  const hook = t.mock.method(fs, method, makeImpl(orig));
  try { return fn(); } finally { hook.mock.restore(); }
}

function setup(t) {
  const tmp = makeTempDir('restore-ownership-');
  t.after(tmp.cleanup);
  const { dir } = tmp;
  const target = path.join(dir, 'live.db'), snapshot = path.join(dir, 'snapshot.db');
  database(snapshot, 'new');
  const recover = (file = target, options = {}) => recoverInterruptedRestore({ target_db_path: file, allowed_roots: [dir], ...options });
  const restore = () => safeAtomicRestore({ target_db_path: target, snapshot_path: snapshot, allowed_roots: [dir] });
  return { dir, target, snapshot, restore, recover };
}

function writeState(target, snapshot, phase, { withMain = true, withWal = false } = {}) {
  const nonce = '2123456789ab', pid = process.pid;
  const stage = `${target}.stage.${pid}.${nonce}.db`, postfix = `.bak.${pid}.${nonce}`;
  const main = target + postfix, wal = `${target}-wal${postfix}`;
  const journal = `${target}.restore-journal.${nonce}.json`;
  fs.copyFileSync(snapshot, stage);
  if (withMain) database(main, 'original');
  if (withWal) fs.writeFileSync(wal, 'preserved ordinary sidecar bytes');
  const originalIds = { '': withMain ? id(main) : null, '-wal': withWal ? id(wal) : null, '-shm': null, '-journal': null };
  const record = {
    nonce, pid, phase, targetExistedInitially: withMain, originalIds, originalSidecars: withWal ? ['-wal'] : [],
    targetBase: path.basename(target), stageIdentity: id(stage), stageSha256: sha256(fs.readFileSync(stage)),
  };
  fs.writeFileSync(journal, JSON.stringify(record));
  return { stage, main, wal, journal, record };
}

function seedCoherentWal(source, main, wal, journal, record, sql) {
  withSqlite(source, (db) => {
    db.exec(sql);
    fs.copyFileSync(source, main);
    fs.copyFileSync(`${source}-wal`, wal);
  });
  record.originalIds[''] = id(main);
  record.originalIds['-wal'] = id(wal);
  fs.writeFileSync(journal, JSON.stringify(record));
}

function localRecovery(target, ...options) {
  const result = spawnSync(process.execPath, [RECOVER_CLI, '--db', target, ...options], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  return { code: result.status, report: JSON.parse(result.stdout) };
}

function walPublication(t, phase = 'rolling_back', legacy = false) {
  const ctx = setup(t);
  const { mainBytes, walBytes } = withSqlite(ctx.snapshot, (writer) => {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sample VALUES ('committed only in WAL')");
    return { mainBytes: fs.readFileSync(ctx.snapshot), walBytes: fs.readFileSync(`${ctx.snapshot}-wal`) };
  });
  fs.writeFileSync(ctx.snapshot, mainBytes);
  const state = writeState(ctx.target, ctx.snapshot, phase, { withMain: false });
  const displaced = `${state.stage}.rollback`;
  fs.linkSync(state.stage, displaced);
  if (legacy) {
    delete state.record.originalIds;
    delete state.record.originalSidecars;
    delete state.record.stageIdentity;
    fs.writeFileSync(state.journal, JSON.stringify(state.record));
  }
  return { ...ctx, ...state, displaced, walBytes };
}

function readPairedCopy(dir, main, wal) {
  const copy = path.join(fs.mkdtempSync(path.join(dir, 'rebuild-')), 'publication.db');
  fs.copyFileSync(main, copy);
  fs.copyFileSync(wal, `${copy}-wal`);
  return withSqlite(copy, (reader) => {
    assert.equal(reader.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(reader.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    return reader.prepare('SELECT label FROM sample ORDER BY rowid').all().map((r) => r.label);
  });
}

test('quarantine checks the file actually moved before retiring or publishing', (t) => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'original');
  const peer = path.join(dir, 'peer.db'), saved = path.join(dir, 'original.db');
  database(peer, 'peer');
  const bytes = fs.readFileSync(peer);
  let moved;
  withFsHook(t, 'renameSync', (rename) => (from, to) => {
    if (from === target && to.includes('.bak.') && !moved) { rename(target, saved); rename(peer, target); moved = to; }
    return rename(from, to);
  }, () => assert.throws(restore, /TARGET_DB_CONCURRENT_WRITE_DETECTED/));
  assert.ok(moved);
  assert.deepEqual(fs.readFileSync(moved), bytes);
  assertAbsent(target);
  assert.equal(recover().ok, false);
  assert.deepEqual(fs.readFileSync(moved), bytes);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.restore-journal.')));
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.stage.')));
});

test('a concurrent identical copy at publication is preserved during either rollback phase', (t) => {
  const { dir, target, restore, recover } = setup(t);
  withFsHook(t, 'linkSync', (link) => (from, to) => {
    if (to === target && from.includes('.stage.')) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    return link(from, to);
  }, () => assert.throws(restore, /TARGET_DB_CONCURRENT_WRITE_DETECTED/));
  const stage = path.join(dir, fs.readdirSync(dir).find((f) => f.includes('.stage.')));
  const journal = path.join(dir, fs.readdirSync(dir).find((f) => f.includes('.restore-journal.')));
  const original = JSON.parse(fs.readFileSync(journal));
  const peerId = id(target), contents = fs.readFileSync(stage);
  assert.notEqual(peerId, id(stage));
  for (const phase of ['swapping', 'rolling_back']) {
    fs.writeFileSync(journal, JSON.stringify({ ...original, phase }));
    assert.equal(recover().ok, false);
    assert.equal(id(target), peerId);
    assert.deepEqual(fs.readFileSync(target), contents);
    assertExist(journal, stage);
  }
});

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  test(`${phase} recovery never attaches an old WAL to an unattributed main`, (t) => {
    const { target, snapshot, recover } = setup(t);
    const { stage, wal, journal } = writeState(target, snapshot, phase, { withMain: false, withWal: true });
    fs.copyFileSync(stage, target);
    const peerId = id(target), checkWal = snapshotBytes([wal]);
    assert.equal(recover().ok, false);
    assert.equal(id(target), peerId);
    assertAbsent(`${target}-wal`);
    checkWal();
    assertExist(journal, stage);
  });
}

test('SQLite hardlinks have distinct journal namespaces and metadata must match its filename', (t) => {
  const { dir, target, snapshot, recover } = setup(t);
  const { stage, main, journal, record } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  const alias = path.join(dir, 'alias.db');
  fs.linkSync(target, alias);
  assert.equal(recover(alias).recovered, 0);
  assertExist(journal, main);
  fs.writeFileSync(journal, JSON.stringify({ ...record, targetBase: path.basename(alias) }));
  const result = recover();
  assert.equal(result.ok, false);
  assert.match(result.warnings[0].error, /journal_target_mismatch/);
  assertExist(journal, main);
});

test('a failed rollback barrier preserves all recovery evidence until an explicit retry completes', (t) => {
  const { dir, target, snapshot, recover } = setup(t);
  const { stage, main, journal } = writeState(target, snapshot, 'swapping');
  fs.linkSync(stage, target);
  const originalId = id(main), bytes = fs.readFileSync(main);
  let rejected = 0;
  const failed = withFsHook(t, 'openSync', (open) => (file, ...args) => {
    const atBarrier = process.platform === 'win32' ? file === journal : file === dir;
    if (atBarrier && fs.existsSync(target) && id(target) === originalId) {
      rejected += 1;
      throw Object.assign(new Error('ordinary test flush failure'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  }, () => recover(target, { after_writers_stopped: 'rollback' }));
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.ok(rejected);
  assertExist(main, stage, journal);
  assert.deepEqual(fs.readFileSync(main), bytes);
  assert.equal(recover().ok, false, 'a displaced publication still requires stopped writers on retry');
  const retried = recover(target, { after_writers_stopped: 'rollback' });
  assertProps(retried, { ok: true, recovered: 1, durability: process.platform === 'win32' ? 'file_flush_only' : 'directory_synced' }, JSON.stringify(retried));
  assert.equal(id(target), originalId);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(recover().recovered, 0);
});

test('legacy metadata cannot pair a quarantined WAL with an unidentified live main', (t) => {
  const { target, snapshot, recover } = setup(t);
  const { journal, wal, record } = writeState(target, snapshot, 'planned', { withMain: false, withWal: true });
  database(target, 'unrelated');
  const checkWal = snapshotBytes([wal]), live = id(target);
  const { originalIds: _o, stageIdentity: _s, ...legacy } = record;
  fs.writeFileSync(journal, JSON.stringify({ ...legacy, targetExistedInitially: true }));
  assert.equal(recover().ok, false);
  assert.equal(id(target), live);
  checkWal();
  assertAbsent(`${target}-wal`);
});

for (const phase of ['planned', 'swapping', 'rolling_back']) {
  test(`${phase} requires a durability barrier before changing the live namespace`, (t) => {
    const { dir, target, snapshot, recover } = setup(t);
    const { journal, stage, main } = writeState(target, snapshot, phase);
    let rejected = false;
    const failed = withFsHook(t, 'openSync', (open) => (file, flags, ...args) => {
      if (process.platform === 'win32' ? file === journal && flags === 'r+' : file === dir) {
        rejected = true;
        throw Object.assign(new Error('injected initial flush failure'), { code: 'EINVAL' });
      }
      return open(file, flags, ...args);
    }, recover);
    assert.ok(rejected);
    assert.equal(failed.ok, false);
    assertExist(main, stage, journal);
    assertAbsent(target);
    assert.equal(recover().ok, true);
  });
}

test('WAL-mode snapshot verification leaves no live sidecars and resumes failed cleanup', (t) => {
  const { dir, target, snapshot, recover, restore } = setup(t);
  withSqlite(snapshot, (db) => db.exec('PRAGMA journal_mode=WAL'));
  database(target, 'original');
  let interrupted = false;
  const result = withFsHook(t, 'unlinkSync', (unlink) => (file, ...args) => {
    if (!interrupted && file.includes('.stage.') && file.endsWith('.db')) {
      interrupted = true;
      throw Object.assign(new Error('cleanup interrupted'), { code: 'EIO' });
    }
    return unlink(file, ...args);
  }, restore);
  assert.ok(interrupted && result.published);
  assert.equal(result.ok, false);
  assertAbsent(`${target}-wal`, `${target}-shm`);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.restore-journal.')));
  const recovered = recover();
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assertAbsent(`${target}-wal`, `${target}-shm`);
  assert.equal(storedLabel(target), 'new');
});

for (const phase of ['swapping', 'rolling_back', 'verified']) {
  test(`${phase} preserves committed writes to the published inode`, (t) => {
    const { target, snapshot, recover } = setup(t);
    const { stage, journal } = writeState(target, snapshot, phase, { withMain: false });
    fs.linkSync(stage, target);
    withSqlite(target, (writer) => writer.prepare('INSERT INTO sample VALUES (?)').run('committed later'));
    const inode = id(target), checkTarget = snapshotBytes([target]);
    const result = recover();
    assertProps(result, { ok: false, durability: 'unconfirmed' });
    assert.match(result.warnings[0].error, /RESTORE_CONTENT_UNCERTAIN/);
    assert.equal(id(target), inode);
    checkTarget();
    assertExist(stage, journal);
  });
}

test('recovery never installs a quarantined WAL into an unreserved live namespace', (t) => {
  const { dir, target, snapshot } = setup(t);
  const { wal, journal, stage } = writeState(target, snapshot, 'swapping', { withMain: false, withWal: true });
  let installed = false;
  const result = withFsHook(t, 'linkSync', (link) => (from, to) => {
    if (to === `${target}-wal`) installed = true;
    return link(from, to);
  }, () => recoverInterruptedRestore({ target_db_path: target, allowed_roots: [dir], export_offline_copy: true }));
  assert.equal(result.ok, false);
  assert.equal(result.warnings[0].code, 'OFFLINE_RECOVERY_REQUIRED');
  assert.equal(installed, false);
  assertExist(wal, stage, journal);
  assertAbsent(`${target}-wal`);
  const copy = result.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'original_main_absent');
  assert.deepEqual(fs.readFileSync(path.join(copy.directory, 'original.db-wal')), fs.readFileSync(wal));
});

test('failed final directory or file flush returns a published but unconfirmed result', (t) => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'original');
  let afterCleanup = false;
  const report = withFsHook(t, 'openSync', (open) => (file, ...args) => {
    const relevant = process.platform === 'win32' ? file === target && args[0] === 'r+' : file === dir;
    if (relevant && fs.existsSync(target) && fs.readdirSync(dir).some((f) => f.includes('.restore-journal.'))
      && !fs.readdirSync(dir).some((f) => f.includes('.stage.') || f.includes('.bak.'))) {
      afterCleanup = true;
      throw Object.assign(new Error('final cleanup barrier failed'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  }, restore);
  assert.ok(afterCleanup);
  assertProps(report, { published: true, ok: false, durability: 'unconfirmed' });
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.restore-journal.')));
  assert.equal(recover().ok, true);
});

test('automatic replay keeps the publication reachable by a writer and explicit offline replay retains its inode', (t) => {
  const { target, snapshot, recover } = setup(t);
  const { stage, main } = writeState(target, snapshot, 'rolling_back');
  fs.linkSync(stage, target);
  const originalBytes = fs.readFileSync(main), publicationId = id(target);
  const fd = fs.openSync(target, 'r+');
  try {
    const paused = recover();
    assert.equal(paused.ok, false);
    assert.equal(paused.warnings[0].code, 'OFFLINE_RECOVERY_REQUIRED');
    assert.equal(id(target), publicationId);
  } finally { fs.closeSync(fd); }
  const result = recover(target, { after_writers_stopped: 'rollback' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(id(result.retained_publications[0]), publicationId);
  assert.deepEqual(fs.readFileSync(target), originalBytes);
});

test('offline export checkpoints an actual WAL into a standalone database without changing its sources', (t) => {
  const { dir, target, snapshot } = setup(t);
  const { stage, journal, record, main, wal } = writeState(target, snapshot, 'swapping', { withWal: true });
  seedCoherentWal(path.join(dir, 'source.db'), main, wal, journal, record,
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE rows(v); INSERT INTO rows VALUES('base'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO rows VALUES('WAL only');");
  const checkSources = snapshotBytes([main, wal, journal]);
  fs.linkSync(stage, target);
  for (const options of [[], ['--after-writers-stopped', 'rollback']]) {
    const result = localRecovery(target, ...options);
    assert.equal(result.code, 1, JSON.stringify(result));
    assert.equal(result.report.recovered, 0);
    const guide = result.report.warnings[0].offline_recovery;
    assert.deepEqual(guide.local_command.slice(-3), ['--db', target, '--export-original']);
    assert.match(guide.maintenance, /WAL|sidecar/i);
    assert.match(guide.next_step, /stop.*writers.*switch/i);
    assert.equal(id(target), id(stage));
    assertAbsent(`${target}-wal`);
    checkSources();
  }
  fs.unlinkSync(target);
  const report = recoverInterruptedRestore({ target_db_path: target, allowed_roots: [dir], export_offline_copy: true });
  const copy = report.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'verified_standalone', JSON.stringify(report));
  assertAbsent(target);
  checkSources();
  withSqlite(copy.database, { readOnly: true }, (reader) => {
    assert.deepEqual(reader.prepare('SELECT v FROM rows ORDER BY rowid').all().map((r) => r.v), ['base', 'WAL only']);
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  });
});

test('failure after journal unlink recreates a receipt for retry', (t) => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'before');
  let journal, fail = true;
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    const result = unlink(file, ...args);
    if (file.includes('.restore-journal.') && file.endsWith('.json')) journal = file;
    return result;
  });
  const report = withFsHook(t, 'openSync', (open) => (file, ...args) => {
    if (fail && journal && (process.platform === 'win32' ? file === target : file === dir)) {
      fail = false;
      throw Object.assign(new Error('post-unlink durability barrier failed'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  }, restore);
  assert.equal(fail, false);
  assertProps(report, { published: true, ok: false, durability: 'unconfirmed' });
  assert.equal(JSON.parse(fs.readFileSync(journal)).phase, 'verified');
  assert.equal(recover().ok, true);
});

test('an initially empty live name keeps its published main and a WAL committed after inspection', (t) => {
  const { target, snapshot, recover } = setup(t);
  withSqlite(snapshot, (init) => init.exec('PRAGMA journal_mode=WAL'));
  const { stage, journal } = writeState(target, snapshot, 'rolling_back', { withMain: false });
  fs.linkSync(stage, target);
  const liveId = id(target);
  const writer = new DatabaseSync(target);
  let injected = false;
  try {
    const report = withFsHook(t, 'closeSync', (close) => (fd, ...args) => {
      const s = fs.fstatSync(fd, { bigint: true });
      if (!injected && [s.dev, s.ino, s.birthtimeNs].join(':') === liveId) {
        injected = true;
        writer.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO sample VALUES ('late committed WAL');");
      }
      return close(fd, ...args);
    }, recover);
    assert.ok(injected);
    assertProps(report, { ok: false, recovered: 0, durability: 'unconfirmed' }, JSON.stringify(report));
    assert.equal(id(target), liveId);
    assertExist(journal, `${target}-wal`);
    assert.deepEqual(readCol(target, 'SELECT label FROM sample ORDER BY rowid', 'label'), ['new', 'late committed WAL']);
  } finally { writer.close(); }
  const keep = localRecovery(target, '--after-writers-stopped', 'keep_publication');
  assert.equal(keep.code, 0, JSON.stringify(keep));
  assert.deepEqual(keep.report.kept_publications, [target]);
  assertAbsent(journal);
  assert.deepEqual(readCol(target, 'SELECT label FROM sample ORDER BY rowid', 'label'), ['new', 'late committed WAL']);
});

test('export over a foreign live database reads only the recorded original main and WAL', (t) => {
  const { target, snapshot } = setup(t);
  const { main, wal, journal, record } = writeState(target, snapshot, 'rolling_back', { withWal: true });
  seedCoherentWal(path.join(path.dirname(target), 'coherent-input.db'), main, wal, journal, record,
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(v); INSERT INTO items VALUES('checkpoint'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO items VALUES('only in saved WAL');");
  database(target, 'independent live file');
  const checkFiles = snapshotBytes([target, main, wal, journal]);
  const result = localRecovery(target, '--export-original');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.report.recovered, 0);
  const copy = result.report.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'verified_standalone');
  assert.deepEqual(readCol(copy.database, 'SELECT v FROM items ORDER BY rowid', 'v'), ['checkpoint', 'only in saved WAL']);
  checkFiles();
});

test('exporting a simple recoverable journal leaves its live namespace and evidence untouched', (t) => {
  const { target, snapshot } = setup(t);
  const { main, stage, journal } = writeState(target, snapshot, 'planned');
  const checkFiles = snapshotBytes([stage, main, journal]);
  const result = localRecovery(target, '--export-original');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.report.recovered, 0);
  assert.equal(result.report.warnings[0].offline_recovery.copy.state, 'verified_standalone');
  assertAbsent(target);
  checkFiles();
});

test('an unanticipated sidecar at the offline rename restores the published name and retains the journal', (t) => {
  const { target, snapshot, recover } = setup(t);
  const { stage, journal } = writeState(target, snapshot, 'rolling_back', { withMain: false });
  fs.linkSync(stage, target);
  const oldInode = id(target);
  const report = withFsHook(t, 'renameSync', (rename) => (from, to) => {
    if (from === target && to.endsWith('.rollback')) fs.writeFileSync(`${target}-wal`, 'unexpected sidecar');
    return rename(from, to);
  }, () => recover(target, { after_writers_stopped: 'rollback' }));
  assertProps(report, { ok: false, recovered: 0 });
  assert.equal(id(target), oldInode);
  assert.equal(fs.readFileSync(`${target}-wal`, 'utf8'), 'unexpected sidecar');
  assertExist(journal);
});

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  for (const withMain of [true, false]) {
    test(`operator rollback from ${phase} restores ${withMain ? 'original value 14' : 'original absence'}`, (t) => {
      const { target, snapshot } = setup(t);
      withSqlite(snapshot, (published) => published.exec("UPDATE sample SET label='21'"));
      const { stage, main, journal } = writeState(target, snapshot, phase, { withMain });
      if (withMain) withSqlite(main, (prev) => prev.exec("UPDATE sample SET label='14'"));
      const hasPublication = phase !== 'planned';
      if (hasPublication) fs.linkSync(stage, target);
      const report = localRecovery(target, '--after-writers-stopped', 'rollback');
      assert.equal(report.code, 0, JSON.stringify(report));
      assertProps(report.report, { ok: true, recovered: 1 });
      assert.equal(fs.existsSync(target), withMain, JSON.stringify(report));
      if (withMain) assert.equal(storedLabel(target), '14');
      if (hasPublication) assert.equal(storedLabel(report.report.retained_publications[0]), '21');
      assertAbsent(journal);
    });
  }
}

test('verified rollback with an unavailable original refuses before cleaning the live database', (t) => {
  const { target, snapshot } = setup(t);
  const { stage, main, journal } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  fs.unlinkSync(main);
  const checkFiles = snapshotBytes([target, stage, journal]);
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1, JSON.stringify(result));
  assertProps(result.report, { ok: false, recovered: 0 });
  assert.match(result.report.warnings[0].error, /original main missing/);
  checkFiles();
});

test('explicit rollback without provenance refuses before altering the live namespace', (t) => {
  const { target, snapshot } = setup(t);
  const { stage, main, journal, record } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  delete record.originalIds;
  delete record.stageIdentity;
  fs.writeFileSync(journal, JSON.stringify(record));
  const checkFiles = snapshotBytes([target, stage, main, journal]);
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1);
  assert.equal(result.report.warnings[0].code, 'RESTORE_ROLLBACK_UNAVAILABLE');
  assert.ok(result.report.warnings[0].offline_recovery.next_step.includes('separate backup'));
  checkFiles();
});

test('explicit rollback without a pending journal reports that the original cannot be identified', (t) => {
  const { target } = setup(t);
  database(target, '21');
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1);
  assertProps(result.report, { ok: false, recovered: 0 });
  assert.equal(result.report.warnings[0].code, 'RESTORE_ROLLBACK_UNAVAILABLE');
  assert.equal(storedLabel(target), '21');
});

for (const state of ['absent', 'corrupt', 'healthy', 'missing parent']) {
  test(`explicit keep cannot verify a ${state} target without its journal`, (t) => {
    const ctx = setup(t);
    const target = state === 'missing parent' ? path.join(ctx.dir, 'missing', 'live.db') : ctx.target;
    if (state === 'healthy') database(target, 'unattributed publication');
    if (state === 'corrupt') fs.writeFileSync(target, 'ordinary invalid database');
    const files = fs.readdirSync(ctx.dir);
    const initial = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const result = localRecovery(target, '--after-writers-stopped', 'keep_publication');
    assert.equal(result.code, 1, JSON.stringify(result));
    assertProps(result.report, { ok: false, recovered: 0, kept_publications: [] });
    assertProps(result.report.warnings[0], { code: 'RESTORE_PUBLICATION_UNVERIFIED', error: /no pending restore journal/i });
    assert.deepEqual(fs.readdirSync(ctx.dir), files);
    assert.deepEqual(fs.existsSync(target) ? fs.readFileSync(target) : null, initial);
  });
}

for (const legacy of [true, false]) {
  for (const timing of ['early', 'during replay']) {
    test(`${legacy ? 'legacy' : 'recorded'} displaced main keeps the ${timing} WAL and journal across retries`, (t) => {
      const { dir, target, stage, displaced, journal, walBytes, recover } = walPublication(t, 'rolling_back', legacy);
      const wal = `${target}-wal`, checkEvidence = snapshotBytes([stage, displaced, journal]);
      if (timing === 'early') fs.writeFileSync(wal, walBytes);
      const initial = withFsHook(t, 'lstatSync', (stat) => (p, ...args) => {
        if (timing === 'during replay' && p === displaced && !fs.existsSync(wal)) fs.writeFileSync(wal, walBytes);
        return stat(p, ...args);
      }, recover);
      assertProps(initial, { ok: false, recovered: 0 });
      assert.equal(initial.warnings[0].offline_recovery.retained_main, displaced);
      for (const options of [[], [], ['--after-writers-stopped', 'rollback'], ['--after-writers-stopped', 'keep_publication']]) {
        const retry = localRecovery(target, ...options);
        assert.equal(retry.code, 1, JSON.stringify(retry));
        assert.equal(retry.report.recovered, 0);
        assert.equal(retry.report.warnings[0].offline_recovery.retained_main, displaced);
        assertAbsent(target);
        checkEvidence();
        assert.deepEqual(fs.readFileSync(wal), walBytes);
      }
      assert.deepEqual(readPairedCopy(dir, displaced, wal), ['new', 'committed only in WAL']);
    });
  }
}

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  test(`displacement evidence requires an explicit choice even with no WAL in ${phase}`, (t) => {
    const { dir, target, displaced, stage, journal } = walPublication(t, phase);
    const publishedId = id(displaced), checkFiles = snapshotBytes([displaced, stage, journal]);
    assert.equal(localRecovery(target).code, 1);
    checkFiles();
    const choice = phase === 'planned' || phase === 'verified' ? 'keep_publication' : 'rollback';
    const result = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.report.recovered, 1);
    assertAbsent(journal);
    assert.equal(fs.existsSync(target), choice === 'keep_publication');
    if (choice === 'rollback') {
      assert.deepEqual(result.report.retained_publications, [displaced]);
      assert.equal(storedLabel(displaced), 'new');
    } else {
      assertProps(result.report, { kept_publications: [target], retained_publications: [] });
      assertAbsent(stage, displaced);
      assert.equal(id(target), publishedId);
      assert.equal(fs.statSync(target).nlink, 1);
      assert.equal(storedLabel(target), 'new');
      const next = path.join(dir, 'next.db');
      database(next, 'next restore');
      const restored = safeAtomicRestore({ target_db_path: target, snapshot_path: next, allowed_roots: [dir] });
      assert.ok(restored.ok && restored.published, JSON.stringify(restored));
      assert.equal(storedLabel(target), 'next restore');
    }
  });
}

for (const cleanup of ['stage', 'journal']) {
  test(`WAL arriving while explicit rollback removes its ${cleanup} preserves the recovery record`, (t) => {
    const { dir, target, recover, displaced, stage, journal, walBytes } = walPublication(t);
    const failed = withFsHook(t, 'unlinkSync', (unlink) => (file, ...args) => {
      const result = unlink(file, ...args);
      if (file === (cleanup === 'stage' ? stage : journal)) fs.writeFileSync(`${target}-wal`, walBytes);
      return result;
    }, () => recover(target, { after_writers_stopped: 'rollback' }));
    assertProps(failed, { ok: false, recovered: 0 }, JSON.stringify(failed));
    assertExist(journal);
    assert.equal(localRecovery(target).code, 1);
    assert.deepEqual(readPairedCopy(dir, displaced, `${target}-wal`), ['new', 'committed only in WAL']);
  });
}

test('a legacy displacement still preserves evidence when its stage alias is already gone', (t) => {
  const { target, stage, journal, displaced, walBytes } = walPublication(t, 'rolling_back', true);
  fs.unlinkSync(stage);
  fs.writeFileSync(`${target}-wal`, walBytes);
  for (const args of [[], ['--after-writers-stopped', 'rollback'], ['--after-writers-stopped', 'keep_publication']]) {
    const result = localRecovery(target, ...args);
    assert.equal(result.code, 1);
    assert.equal(result.report.warnings[0].offline_recovery.retained_main, displaced);
    assertExist(journal);
  }
});

test('an operator cannot republish or discard a displaced inode with its own WAL namespace', (t) => {
  const { dir, target, journal, displaced, walBytes } = walPublication(t);
  fs.writeFileSync(`${displaced}-wal`, walBytes);
  for (const choice of ['keep_publication', 'rollback']) {
    const result = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(result.code, 1);
    assertExist(journal);
    assertAbsent(target);
  }
  assert.deepEqual(readPairedCopy(dir, displaced, `${displaced}-wal`), ['new', 'committed only in WAL']);
});

for (const interrupt of ['stage', 'displaced', 'journal']) {
  test(`failed keep after unlinking the ${interrupt} retains the selected publication and retries`, (t) => {
    const { dir, target, stage, displaced, journal, recover } = walPublication(t, 'verified');
    const published = id(displaced), when = { stage, displaced, journal }[interrupt];
    let journalRemoved = false;
    const failed = withFsHook(t, 'unlinkSync', (unlink) => (file, ...args) => {
      const result = unlink(file, ...args);
      if (file === journal) journalRemoved = true;
      if (file === when && interrupt !== 'journal') throw new Error('injected private alias cleanup failure');
      return result;
    }, () => withFsHook(t, 'openSync', (open) => (file, ...args) => {
      if (interrupt === 'journal' && journalRemoved && file === (process.platform === 'win32' ? target : dir)) {
        throw new Error('injected final durability failure');
      }
      return open(file, ...args);
    }, () => recover(target, { after_writers_stopped: 'keep_publication' })));
    assert.equal(failed.ok, false);
    assertExist(journal);
    assert.equal(id(target), published);
    assert.equal(recover().ok, false, 'automatic recovery cannot supersede an unfinished offline choice');
    const retried = localRecovery(target, '--after-writers-stopped', 'keep_publication');
    assert.equal(retried.code, 0, JSON.stringify(retried));
    assert.deepEqual(retried.report.kept_publications, [target]);
    assert.deepEqual(retried.report.retained_publications, []);
    assert.equal(fs.statSync(target).nlink, 1);
    assert.equal(id(target), published);
    assert.equal(storedLabel(target), 'new');
    assertAbsent(stage, displaced, journal);
  });
}

test('keeping refuses an unrecorded hard link without removing any publication evidence', (t) => {
  const { dir, target, stage, displaced, journal } = walPublication(t);
  const foreign = path.join(dir, 'unrecorded.db');
  fs.linkSync(displaced, foreign);
  const checkFiles = snapshotBytes([stage, displaced, journal]);
  const result = localRecovery(target, '--after-writers-stopped', 'keep_publication');
  assert.equal(result.code, 1);
  assert.equal(result.report.recovered, 0);
  assertExist(foreign);
  assertAbsent(target);
  checkFiles();
});

test('a private WAL discovered after releasing its main alias blocks both offline choices on retry', (t) => {
  const { dir, target, displaced, journal, recover, walBytes } = walPublication(t);
  const failed = withFsHook(t, 'unlinkSync', (unlink) => (file, ...args) => {
    const result = unlink(file, ...args);
    if (file === displaced) fs.writeFileSync(`${displaced}-wal`, walBytes);
    return result;
  }, () => recover(target, { after_writers_stopped: 'keep_publication' }));
  assert.equal(failed.ok, false);
  for (const choice of ['keep_publication', 'rollback']) {
    const retry = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(retry.code, 1);
    assert.equal(retry.report.warnings[0].offline_recovery.retained_main, target);
    assertExist(journal);
    assertAbsent(displaced);
    assert.deepEqual(readPairedCopy(dir, target, `${displaced}-wal`), ['new', 'committed only in WAL']);
  }
});
