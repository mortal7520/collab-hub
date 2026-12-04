import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { safeAtomicRestore, recoverInterruptedRestore } from '../src/packs/canary-upgrader/index.mjs';

function database(file, label) {
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE sample(label TEXT)');
    db.prepare('INSERT INTO sample VALUES (?)').run(label);
  } finally { db.close(); }
}

function id(file) {
  const s = fs.statSync(file, { bigint: true });
  return [s.dev, s.ino, s.birthtimeNs].join(':');
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-ownership-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'live.db'), snapshot = path.join(dir, 'snapshot.db');
  database(snapshot, 'new');
  const recover = (file = target, options = {}) => recoverInterruptedRestore({ target_db_path: file, allowed_roots: [dir], ...options });
  const restore = () => safeAtomicRestore({ target_db_path: target, snapshot_path: snapshot, allowed_roots: [dir] });
  return { dir, target, snapshot, restore, recover };
}

function writeState(target, snapshot, phase, { withMain = true, withWal = false } = {}) {
  const nonce = '2123456789ab', pid = process.pid;
  const stage = target + '.stage.' + pid + '.' + nonce + '.db', postfix = '.bak.' + pid + '.' + nonce;
  const main = target + postfix, wal = target + '-wal' + postfix;
  const journal = target + '.restore-journal.' + nonce + '.json';
  fs.copyFileSync(snapshot, stage);
  if (withMain) database(main, 'original');
  if (withWal) fs.writeFileSync(wal, 'preserved ordinary sidecar bytes');
  const originalIds = { '': withMain ? id(main) : null, '-wal': withWal ? id(wal) : null, '-shm': null, '-journal': null };
  const record = { nonce, pid, phase, targetExistedInitially: withMain, originalIds, originalSidecars: withWal ? ['-wal'] : [],
    targetBase: path.basename(target), stageIdentity: id(stage), stageSha256: createHash('sha256').update(fs.readFileSync(stage)).digest('hex') };
  fs.writeFileSync(journal, JSON.stringify(record));
  return { stage, main, wal, journal, record };
}

test('quarantine checks the file actually moved before retiring or publishing', t => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'original');
  const peer = path.join(dir, 'peer.db'), saved = path.join(dir, 'original.db');
  database(peer, 'peer');
  const bytes = fs.readFileSync(peer);
  const rename = fs.renameSync;
  let moved;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === target && to.includes('.bak.') && !moved) {
      rename(target, saved);
      rename(peer, target);
      moved = to;
    }
    return rename(from, to);
  });
  assert.throws(restore, /TARGET_DB_CONCURRENT_WRITE_DETECTED/);
  hook.mock.restore();
  assert.ok(moved);
  assert.deepEqual(fs.readFileSync(moved), bytes);
  assert.equal(fs.existsSync(target), false);
  assert.equal(recover().ok, false);
  assert.deepEqual(fs.readFileSync(moved), bytes);
  assert.ok(fs.readdirSync(dir).some(f => f.includes('.restore-journal.')));
  assert.ok(fs.readdirSync(dir).some(f => f.includes('.stage.')));
});

test('a concurrent identical copy at publication is preserved during either rollback phase', t => {
  const { dir, target, restore, recover } = setup(t);
  const link = fs.linkSync;
  const hook = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === target && from.includes('.stage.')) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    return link(from, to);
  });
  assert.throws(restore, /TARGET_DB_CONCURRENT_WRITE_DETECTED/);
  hook.mock.restore();
  const stage = path.join(dir, fs.readdirSync(dir).find(f => f.includes('.stage.')));
  const journal = path.join(dir, fs.readdirSync(dir).find(f => f.includes('.restore-journal.')));
  const original = JSON.parse(fs.readFileSync(journal));
  const peerId = id(target), contents = fs.readFileSync(stage);
  assert.notEqual(peerId, id(stage));
  for (const phase of ['swapping', 'rolling_back']) {
    fs.writeFileSync(journal, JSON.stringify({ ...original, phase }));
    assert.equal(recover().ok, false);
    assert.equal(id(target), peerId);
    assert.deepEqual(fs.readFileSync(target), contents);
    assert.ok(fs.existsSync(journal) && fs.existsSync(stage));
  }
});

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  test(phase + ' recovery never attaches an old WAL to an unattributed main', t => {
    const { target, snapshot, recover } = setup(t);
    const { stage, wal, journal } = writeState(target, snapshot, phase, { withMain: false, withWal: true });
    fs.copyFileSync(stage, target);
    const peerId = id(target), contents = fs.readFileSync(wal);
    assert.equal(recover().ok, false);
    assert.equal(id(target), peerId);
    assert.equal(fs.existsSync(target + '-wal'), false);
    assert.deepEqual(fs.readFileSync(wal), contents);
    assert.ok(fs.existsSync(journal) && fs.existsSync(stage));
  });
}

test('SQLite hardlinks have distinct journal namespaces and metadata must match its filename', t => {
  const { dir, target, snapshot, recover } = setup(t);
  const { stage, main, journal, record } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  const alias = path.join(dir, 'alias.db');
  fs.linkSync(target, alias);
  assert.equal(recover(alias).recovered, 0);
  assert.ok(fs.existsSync(journal) && fs.existsSync(main));
  fs.writeFileSync(journal, JSON.stringify({ ...record, targetBase: path.basename(alias) }));
  const result = recover();
  assert.equal(result.ok, false);
  assert.match(result.warnings[0].error, /journal_target_mismatch/);
  assert.ok(fs.existsSync(journal) && fs.existsSync(main));
});

test('a failed rollback barrier preserves all recovery evidence until an explicit retry completes', t => {
  const { dir, target, snapshot, recover } = setup(t);
  const { stage, main, journal } = writeState(target, snapshot, 'swapping');
  fs.linkSync(stage, target);
  const originalId = id(main), bytes = fs.readFileSync(main);
  const open = fs.openSync;
  let rejected = 0;
  const hook = t.mock.method(fs, 'openSync', (file, ...args) => {
    const atBarrier = process.platform === 'win32' ? file === journal : file === dir;
    if (atBarrier && fs.existsSync(target) && id(target) === originalId) {
      rejected++;
      throw Object.assign(new Error('ordinary test flush failure'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  });
  const failed = recover(target, { after_writers_stopped: 'rollback' });
  hook.mock.restore();
  assert.equal(failed.ok, false, JSON.stringify(failed));
  assert.ok(rejected);
  for (const file of [main, stage, journal]) assert.ok(fs.existsSync(file), file);
  assert.deepEqual(fs.readFileSync(main), bytes);
  assert.equal(recover().ok, false, 'a displaced publication still requires stopped writers on retry');
  const retried = recover(target, { after_writers_stopped: 'rollback' });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.recovered, 1);
  assert.equal(retried.durability, process.platform === 'win32' ? 'file_flush_only' : 'directory_synced');
  assert.equal(id(target), originalId);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.equal(recover().recovered, 0);
});

test('legacy metadata cannot pair a quarantined WAL with an unidentified live main', t => {
  const { target, snapshot, recover } = setup(t);
  const { journal, wal, record } = writeState(target, snapshot, 'planned', { withMain: false, withWal: true });
  database(target, 'unrelated');
  const bytes = fs.readFileSync(wal), live = id(target);
  const { originalIds, stageIdentity, ...legacy } = record;
  fs.writeFileSync(journal, JSON.stringify({ ...legacy, targetExistedInitially: true }));
  assert.equal(recover().ok, false);
  assert.equal(id(target), live);
  assert.deepEqual(fs.readFileSync(wal), bytes);
  assert.equal(fs.existsSync(target + '-wal'), false);
});

for (const phase of ['planned', 'swapping', 'rolling_back']) {
  test(phase + ' requires a durability barrier before changing the live namespace', t => {
    const { dir, target, snapshot, recover } = setup(t);
    const { journal, stage, main } = writeState(target, snapshot, phase);
    const open = fs.openSync;
    let rejected = false;
    const hook = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      if (process.platform === 'win32' ? file === journal && flags === 'r+' : file === dir) {
        rejected = true;
        throw Object.assign(new Error('injected initial flush failure'), { code: 'EINVAL' });
      }
      return open(file, flags, ...args);
    });
    const failed = recover();
    hook.mock.restore();
    assert.ok(rejected);
    assert.equal(failed.ok, false);
    assert.ok(fs.existsSync(main) && fs.existsSync(stage) && fs.existsSync(journal));
    assert.equal(fs.existsSync(target), false);
    assert.equal(recover().ok, true);
  });
}

test('WAL-mode snapshot verification leaves no live sidecars and resumes failed cleanup', t => {
  const { dir, target, snapshot, recover, restore } = setup(t);
  const db = new DatabaseSync(snapshot);
  try { db.exec('PRAGMA journal_mode=WAL'); } finally { db.close(); }
  database(target, 'original');
  const unlink = fs.unlinkSync;
  let interrupted = false;
  const hook = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    if (!interrupted && file.includes('.stage.') && file.endsWith('.db')) {
      interrupted = true;
      throw Object.assign(new Error('cleanup interrupted'), { code: 'EIO' });
    }
    return unlink(file, ...args);
  });
  const result = restore();
  hook.mock.restore();
  assert.ok(interrupted && result.published);
  assert.equal(result.ok, false);
  for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(target + suffix), false);
  assert.ok(fs.readdirSync(dir).some(f => f.includes('.restore-journal.')));
  const recovered = recover();
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(target + suffix), false);
  const reader = new DatabaseSync(target, { readOnly: true });
  try { assert.equal(reader.prepare('SELECT label FROM sample').get().label, 'new'); } finally { reader.close(); }
});

for (const phase of ['swapping', 'rolling_back', 'verified']) {
  test(phase + ' preserves committed writes to the published inode', t => {
    const { target, snapshot, recover } = setup(t);
    const { stage, journal } = writeState(target, snapshot, phase, { withMain: false });
    fs.linkSync(stage, target);
    const writer = new DatabaseSync(target);
    try { writer.prepare('INSERT INTO sample VALUES (?)').run('committed later'); } finally { writer.close(); }
    const inode = id(target), bytes = fs.readFileSync(target);
    const result = recover();
    assert.equal(result.ok, false);
    assert.equal(result.durability, 'unconfirmed');
    assert.match(result.warnings[0].error, /RESTORE_CONTENT_UNCERTAIN/);
    assert.equal(id(target), inode);
    assert.deepEqual(fs.readFileSync(target), bytes);
    assert.ok(fs.existsSync(stage) && fs.existsSync(journal));
  });
}

test('recovery never installs a quarantined WAL into an unreserved live namespace', t => {
  const { dir, target, snapshot } = setup(t);
  const { wal, journal, stage } = writeState(target, snapshot, 'swapping', { withMain: false, withWal: true });
  const link = fs.linkSync;
  let installed = false;
  const spy = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === target + '-wal') installed = true;
    return link(from, to);
  });
  const result = recoverInterruptedRestore({ target_db_path: target, allowed_roots: [dir], export_offline_copy: true });
  spy.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(result.warnings[0].code, 'OFFLINE_RECOVERY_REQUIRED');
  assert.equal(installed, false);
  assert.ok(fs.existsSync(wal) && fs.existsSync(stage) && fs.existsSync(journal));
  assert.equal(fs.existsSync(target + '-wal'), false);
  const copy = result.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'original_main_absent');
  assert.deepEqual(fs.readFileSync(path.join(copy.directory, 'original.db-wal')), fs.readFileSync(wal));
});

test('failed final directory or file flush returns a published but unconfirmed result', t => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'original');
  const open = fs.openSync;
  let afterCleanup = false;
  const hook = t.mock.method(fs, 'openSync', (file, ...args) => {
    const relevant = process.platform === 'win32' ? file === target && args[0] === 'r+' : file === dir;
    if (relevant && fs.existsSync(target) && fs.readdirSync(dir).some(f => f.includes('.restore-journal.')) &&
        !fs.readdirSync(dir).some(f => f.includes('.stage.') || f.includes('.bak.'))) {
      afterCleanup = true;
      throw Object.assign(new Error('final cleanup barrier failed'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  });
  const report = restore();
  hook.mock.restore();
  assert.ok(afterCleanup);
  assert.equal(report.published, true);
  assert.equal(report.ok, false);
  assert.equal(report.durability, 'unconfirmed');
  assert.ok(fs.readdirSync(dir).some(f => f.includes('.restore-journal.')));
  assert.equal(recover().ok, true);
});

test('automatic replay keeps the publication reachable by a writer and explicit offline replay retains its inode', t => {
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

test('offline export checkpoints an actual WAL into a standalone database without changing its sources', t => {
  const { dir, target, snapshot } = setup(t);
  const { stage, journal, record, main, wal } = writeState(target, snapshot, 'swapping', { withWal: true });
  const original = path.join(dir, 'source.db');
  const db = new DatabaseSync(original);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE rows(v); INSERT INTO rows VALUES('base'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO rows VALUES('WAL only');");
    fs.copyFileSync(original, main);
    fs.copyFileSync(original + '-wal', wal);
  } finally { db.close(); }
  record.originalIds[''] = id(main);
  record.originalIds['-wal'] = id(wal);
  fs.writeFileSync(journal, JSON.stringify(record));
  const before = [main, wal, journal].map(p => fs.readFileSync(p));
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
    assert.equal(fs.existsSync(target + '-wal'), false);
    assert.deepEqual([main, wal, journal].map(p => fs.readFileSync(p)), before);
  }
  fs.unlinkSync(target);
  const report = recoverInterruptedRestore({ target_db_path: target, allowed_roots: [dir], export_offline_copy: true });
  const copy = report.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'verified_standalone', JSON.stringify(report));
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual([main, wal, journal].map(p => fs.readFileSync(p)), before);
  const reader = new DatabaseSync(copy.database, { readOnly: true });
  try {
    assert.deepEqual(reader.prepare('SELECT v FROM rows ORDER BY rowid').all().map(r => r.v), ['base', 'WAL only']);
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  } finally { reader.close(); }
});

test('failure after journal unlink recreates a receipt for retry', t => {
  const { dir, target, restore, recover } = setup(t);
  database(target, 'before');
  let journal, fail = true;
  const unlink = fs.unlinkSync, open = fs.openSync;
  t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    const result = unlink(file, ...args);
    if (file.includes('.restore-journal.') && file.endsWith('.json')) journal = file;
    return result;
  });
  const hook = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (fail && journal && (process.platform === 'win32' ? file === target : file === dir)) {
      fail = false;
      throw Object.assign(new Error('post-unlink durability barrier failed'), { code: 'EINVAL' });
    }
    return open(file, ...args);
  });
  const report = restore();
  hook.mock.restore();
  assert.equal(fail, false);
  assert.equal(report.published, true);
  assert.equal(report.ok, false);
  assert.equal(report.durability, 'unconfirmed');
  assert.equal(JSON.parse(fs.readFileSync(journal)).phase, 'verified');
  assert.equal(recover().ok, true);
});
function localRecovery(target, ...options) {
  const cli = fileURLToPath(new URL('../src/packs/canary-upgrader/recover.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--db', target, ...options], {encoding: 'utf8', timeout: 15000, windowsHide: true});
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test('an initially empty live name keeps its published main and a WAL committed after inspection', t => {
  const { target, snapshot, recover } = setup(t);
  const init = new DatabaseSync(snapshot);
  try { init.exec('PRAGMA journal_mode=WAL'); } finally { init.close(); }
  const { stage, journal } = writeState(target, snapshot, 'rolling_back', {withMain: false});
  fs.linkSync(stage, target);
  const liveId = id(target);
  const writer = new DatabaseSync(target);
  const close = fs.closeSync;
  let injected = false;
  const hook = t.mock.method(fs, 'closeSync', (fd, ...args) => {
    const stat = fs.fstatSync(fd, {bigint: true});
    if (!injected && [stat.dev,stat.ino,stat.birthtimeNs].join(':') === liveId) {
      injected = true;
      writer.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO sample VALUES ('late committed WAL');");
    }
    return close(fd, ...args);
  });
  try {
    const report = recover();
    assert.ok(injected);
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.recovered, 0);
    assert.equal(report.durability, 'unconfirmed');
    assert.equal(id(target), liveId);
    assert.ok(fs.existsSync(journal) && fs.existsSync(target + '-wal'));
    const reader = new DatabaseSync(target, {readOnly:true});
    try { assert.deepEqual(reader.prepare('SELECT label FROM sample ORDER BY rowid').all().map(row=>row.label), ['new','late committed WAL']); }
    finally { reader.close(); }
  } finally { hook.mock.restore(); writer.close(); }
  const keep = localRecovery(target, '--after-writers-stopped', 'keep_publication');
  assert.equal(keep.code, 0, JSON.stringify(keep));
  assert.deepEqual(keep.report.kept_publications, [target]);
  assert.equal(fs.existsSync(journal), false);
  const saved = new DatabaseSync(target, {readOnly:true});
  try { assert.deepEqual(saved.prepare('SELECT label FROM sample ORDER BY rowid').all().map(row=>row.label), ['new','late committed WAL']); }
  finally { saved.close(); }
});

test('export over a foreign live database reads only the recorded original main and WAL', t => {
  const { target, snapshot } = setup(t);
  const { main, wal, journal, record } = writeState(target, snapshot, 'rolling_back', {withWal:true});
  const source = path.join(path.dirname(target), 'coherent-input.db');
  const db = new DatabaseSync(source);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(v); INSERT INTO items VALUES('checkpoint'); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO items VALUES('only in saved WAL');");
    fs.copyFileSync(source, main);
    fs.copyFileSync(source + '-wal', wal);
  } finally { db.close(); }
  record.originalIds[''] = id(main);
  record.originalIds['-wal'] = id(wal);
  fs.writeFileSync(journal, JSON.stringify(record));
  database(target, 'independent live file');
  const before = [target,main,wal,journal].map(file=>fs.readFileSync(file));
  const result = localRecovery(target, '--export-original');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.report.recovered, 0);
  const copy = result.report.warnings[0].offline_recovery.copy;
  assert.equal(copy.state, 'verified_standalone');
  const reader = new DatabaseSync(copy.database, {readOnly:true});
  try { assert.deepEqual(reader.prepare('SELECT v FROM items ORDER BY rowid').all().map(row=>row.v), ['checkpoint','only in saved WAL']); }
  finally { reader.close(); }
  assert.deepEqual([target,main,wal,journal].map(file=>fs.readFileSync(file)), before);
});

test('exporting a simple recoverable journal leaves its live namespace and evidence untouched', t => {
  const { target, snapshot } = setup(t);
  const { main, stage, journal } = writeState(target, snapshot, 'planned');
  const before = [stage,main,journal].map(file=>fs.readFileSync(file));
  const result = localRecovery(target, '--export-original');
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.report.recovered, 0);
  assert.equal(result.report.warnings[0].offline_recovery.copy.state, 'verified_standalone');
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual([stage,main,journal].map(file=>fs.readFileSync(file)), before);
});
test('an unanticipated sidecar at the offline rename restores the published name and retains the journal', t => {
  const { target, snapshot, recover } = setup(t);
  const { stage, journal } = writeState(target, snapshot, 'rolling_back', {withMain:false});
  fs.linkSync(stage, target);
  const oldInode = id(target);
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === target && to.endsWith('.rollback')) fs.writeFileSync(target + '-wal', 'unexpected sidecar');
    return rename(from, to);
  });
  const report = recover(target, {after_writers_stopped:'rollback'});
  hook.mock.restore();
  assert.equal(report.ok, false);
  assert.equal(report.recovered, 0);
  assert.equal(id(target), oldInode);
  assert.equal(fs.readFileSync(target + '-wal', 'utf8'), 'unexpected sidecar');
  assert.ok(fs.existsSync(journal));
});
function storedLabel(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT label FROM sample').get().label; }
  finally { db.close(); }
}

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  for (const withMain of [true, false]) {
    test('operator rollback from ' + phase + ' restores ' + (withMain ? 'original value 14' : 'original absence'), t => {
      const { target, snapshot } = setup(t);
      const published = new DatabaseSync(snapshot);
      try { published.exec("UPDATE sample SET label='21'"); } finally { published.close(); }
      const { stage, main, journal } = writeState(target, snapshot, phase, { withMain });
      if (withMain) {
        const previous = new DatabaseSync(main);
        try { previous.exec("UPDATE sample SET label='14'"); } finally { previous.close(); }
      }
      const hasPublication = phase !== 'planned';
      if (hasPublication) fs.linkSync(stage, target);
      const report = localRecovery(target, '--after-writers-stopped', 'rollback');
      assert.equal(report.code, 0, JSON.stringify(report));
      assert.equal(report.report.ok, true);
      assert.equal(report.report.recovered, 1);
      assert.equal(fs.existsSync(target), withMain, JSON.stringify(report));
      if (withMain) assert.equal(storedLabel(target), '14');
      if (hasPublication) assert.equal(storedLabel(report.report.retained_publications[0]), '21');
      assert.equal(fs.existsSync(journal), false);
    });
  }
}

test('verified rollback with an unavailable original refuses before cleaning the live database', t => {
  const { target, snapshot } = setup(t);
  const { stage, main, journal } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  fs.unlinkSync(main);
  const before = [target, stage, journal].map(file => fs.readFileSync(file));
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1, JSON.stringify(result));
  assert.equal(result.report.ok, false);
  assert.equal(result.report.recovered, 0);
  assert.match(result.report.warnings[0].error, /original main missing/);
  assert.deepEqual([target, stage, journal].map(file => fs.readFileSync(file)), before);
});
test('explicit rollback without provenance refuses before altering the live namespace', t => {
  const { target, snapshot } = setup(t);
  const { stage, main, journal, record } = writeState(target, snapshot, 'verified');
  fs.linkSync(stage, target);
  delete record.originalIds;
  delete record.stageIdentity;
  fs.writeFileSync(journal, JSON.stringify(record));
  const before = [target, stage, main, journal].map(file => fs.readFileSync(file));
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1);
  assert.equal(result.report.warnings[0].code, 'RESTORE_ROLLBACK_UNAVAILABLE');
  assert.ok(result.report.warnings[0].offline_recovery.next_step.includes('separate backup'));
  assert.deepEqual([target, stage, main, journal].map(file => fs.readFileSync(file)), before);
});

test('explicit rollback without a pending journal reports that the original cannot be identified', t => {
  const { target } = setup(t);
  database(target, '21');
  const result = localRecovery(target, '--after-writers-stopped', 'rollback');
  assert.equal(result.code, 1);
  assert.equal(result.report.ok, false);
  assert.equal(result.report.recovered, 0);
  assert.equal(result.report.warnings[0].code, 'RESTORE_ROLLBACK_UNAVAILABLE');
  assert.equal(storedLabel(target), '21');
});

for (const state of ['absent', 'corrupt', 'healthy', 'missing parent']) {
  test('explicit keep cannot verify a ' + state + ' target without its journal', t => {
    const ctx = setup(t);
    const target = state === 'missing parent' ? path.join(ctx.dir, 'missing', 'live.db') : ctx.target;
    if (state === 'healthy') database(target, 'unattributed publication');
    if (state === 'corrupt') fs.writeFileSync(target, 'ordinary invalid database');
    const files = fs.readdirSync(ctx.dir);
    const initial = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const result = localRecovery(target, '--after-writers-stopped', 'keep_publication');
    assert.equal(result.code, 1, JSON.stringify(result));
    assert.equal(result.report.ok, false);
    assert.equal(result.report.recovered, 0);
    assert.deepEqual(result.report.kept_publications, []);
    assert.equal(result.report.warnings[0].code, 'RESTORE_PUBLICATION_UNVERIFIED');
    assert.match(result.report.warnings[0].error, /no pending restore journal/i);
    assert.deepEqual(fs.readdirSync(ctx.dir), files);
    assert.deepEqual(fs.existsSync(target) ? fs.readFileSync(target) : null, initial);
  });
}

function walPublication(t, phase = 'rolling_back', legacy = false) {
  const ctx = setup(t);
  const writer = new DatabaseSync(ctx.snapshot);
  let mainBytes, walBytes;
  try {
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sample VALUES ('committed only in WAL')");
    mainBytes = fs.readFileSync(ctx.snapshot);
    walBytes = fs.readFileSync(ctx.snapshot + '-wal');
  } finally { writer.close(); }
  fs.writeFileSync(ctx.snapshot, mainBytes);
  const state = writeState(ctx.target, ctx.snapshot, phase, { withMain: false });
  const displaced = state.stage + '.rollback';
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
  fs.copyFileSync(wal, copy + '-wal');
  const reader = new DatabaseSync(copy);
  try {
    assert.equal(reader.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(reader.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    return reader.prepare('SELECT label FROM sample ORDER BY rowid').all().map(r => r.label);
  } finally { reader.close(); }
}

for (const legacy of [true, false]) {
  for (const timing of ['early', 'during replay']) {
    test((legacy ? 'legacy' : 'recorded') + ' displaced main keeps the ' + timing + ' WAL and journal across retries', t => {
      const { dir, target, stage, displaced, journal, walBytes, recover } = walPublication(t, 'rolling_back', legacy);
      const wal = target + '-wal';
      const evidence = [stage, displaced, journal].map(p => fs.readFileSync(p));
      if (timing === 'early') fs.writeFileSync(wal, walBytes);
      const stat = fs.lstatSync;
      const hook = t.mock.method(fs, 'lstatSync', (p, ...args) => {
        if (timing === 'during replay' && p === displaced && !fs.existsSync(wal)) fs.writeFileSync(wal, walBytes);
        return stat(p, ...args);
      });
      const initial = recover();
      hook.mock.restore();
      assert.equal(initial.ok, false);
      assert.equal(initial.recovered, 0);
      assert.equal(initial.warnings[0].offline_recovery.retained_main, displaced);
      for (const options of [[], [], ['--after-writers-stopped', 'rollback'], ['--after-writers-stopped', 'keep_publication']]) {
        const retry = localRecovery(target, ...options);
        assert.equal(retry.code, 1, JSON.stringify(retry));
        assert.equal(retry.report.recovered, 0);
        assert.equal(retry.report.warnings[0].offline_recovery.retained_main, displaced);
        assert.equal(fs.existsSync(target), false);
        assert.deepEqual([stage, displaced, journal].map(p => fs.readFileSync(p)), evidence);
        assert.deepEqual(fs.readFileSync(wal), walBytes);
      }
      // The fixture recorded the actual SQLite connection and matching WAL at commit.
      // This independent provenance lets an operator verify the pair in a private copy.
      assert.deepEqual(readPairedCopy(dir, displaced, wal), ['new', 'committed only in WAL']);
    });
  }
}

for (const phase of ['planned', 'swapping', 'rolling_back', 'verified']) {
  test('displacement evidence requires an explicit choice even with no WAL in ' + phase, t => {
    const { dir, target, displaced, stage, journal } = walPublication(t, phase);
    const publishedId = id(displaced);
    const before = [displaced, stage, journal].map(p => fs.readFileSync(p));
    assert.equal(localRecovery(target).code, 1);
    assert.deepEqual([displaced, stage, journal].map(p => fs.readFileSync(p)), before);
    const choice = phase === 'planned' || phase === 'verified' ? 'keep_publication' : 'rollback';
    const result = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.report.recovered, 1);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(fs.existsSync(target), choice === 'keep_publication');
    if (choice === 'rollback') {
      assert.deepEqual(result.report.retained_publications, [displaced]);
      assert.equal(storedLabel(displaced), 'new');
    } else {
      assert.deepEqual(result.report.kept_publications, [target]);
      assert.deepEqual(result.report.retained_publications, []);
      assert.equal(fs.existsSync(stage) || fs.existsSync(displaced), false);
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
  test('WAL arriving while explicit rollback removes its ' + cleanup + ' preserves the recovery record', t => {
    const { dir, target, recover, displaced, stage, journal, walBytes } = walPublication(t);
    const unlink = fs.unlinkSync;
    const hook = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
      const result = unlink(file, ...args);
      if (file === (cleanup === 'stage' ? stage : journal)) fs.writeFileSync(target + '-wal', walBytes);
      return result;
    });
    const failed = recover(target, { after_writers_stopped: 'rollback' });
    hook.mock.restore();
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.recovered, 0);
    assert.ok(fs.existsSync(journal));
    assert.equal(localRecovery(target).code, 1);
    assert.deepEqual(readPairedCopy(dir, displaced, target + '-wal'), ['new', 'committed only in WAL']);
  });
}

test('a legacy displacement still preserves evidence when its stage alias is already gone', t => {
  const { target, stage, journal, displaced, walBytes } = walPublication(t, 'rolling_back', true);
  fs.unlinkSync(stage);
  fs.writeFileSync(target + '-wal', walBytes);
  for (const args of [[], ['--after-writers-stopped', 'rollback'], ['--after-writers-stopped', 'keep_publication']]) {
    const result = localRecovery(target, ...args);
    assert.equal(result.code, 1);
    assert.equal(result.report.warnings[0].offline_recovery.retained_main, displaced);
    assert.ok(fs.existsSync(journal));
  }
});

test('an operator cannot republish or discard a displaced inode with its own WAL namespace', t => {
  const { dir, target, journal, displaced, walBytes } = walPublication(t);
  fs.writeFileSync(displaced + '-wal', walBytes);
  for (const choice of ['keep_publication', 'rollback']) {
    const result = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(result.code, 1);
    assert.ok(fs.existsSync(journal));
    assert.equal(fs.existsSync(target), false);
  }
  assert.deepEqual(readPairedCopy(dir, displaced, displaced + '-wal'), ['new', 'committed only in WAL']);
});


for (const interrupt of ['stage', 'displaced', 'journal']) {
  test('failed keep after unlinking the ' + interrupt + ' retains the selected publication and retries', t => {
    const { dir, target, stage, displaced, journal, recover } = walPublication(t, 'verified');
    const published = id(displaced);
    const unlink = fs.unlinkSync;
    const when = { stage, displaced, journal }[interrupt];
    let journalRemoved = false;
    const hook = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
      const result = unlink(file, ...args);
      if (file === journal) journalRemoved = true;
      if (file === when && interrupt !== 'journal') throw new Error('injected private alias cleanup failure');
      return result;
    });
    const open = fs.openSync;
    const flush = t.mock.method(fs, 'openSync', (file, ...args) => {
      if (interrupt === 'journal' && journalRemoved && file === (process.platform === 'win32' ? target : dir)) {
        throw new Error('injected final durability failure');
      }
      return open(file, ...args);
    });
    const failed = recover(target, { after_writers_stopped: 'keep_publication' });
    hook.mock.restore();
    flush.mock.restore();
    assert.equal(failed.ok, false);
    assert.ok(fs.existsSync(journal));
    assert.equal(id(target), published);
    assert.equal(recover().ok, false, 'automatic recovery cannot supersede an unfinished offline choice');
    const retried = localRecovery(target, '--after-writers-stopped', 'keep_publication');
    assert.equal(retried.code, 0, JSON.stringify(retried));
    assert.deepEqual(retried.report.kept_publications, [target]);
    assert.deepEqual(retried.report.retained_publications, []);
    assert.equal(fs.statSync(target).nlink, 1);
    assert.equal(id(target), published);
    assert.equal(storedLabel(target), 'new');
    assert.equal(fs.existsSync(stage) || fs.existsSync(displaced) || fs.existsSync(journal), false);
  });
}

test('keeping refuses an unrecorded hard link without removing any publication evidence', t => {
  const { dir, target, stage, displaced, journal } = walPublication(t);
  const foreign = path.join(dir, 'unrecorded.db');
  fs.linkSync(displaced, foreign);
  const initial = [stage, displaced, journal].map(p => fs.readFileSync(p));
  const result = localRecovery(target, '--after-writers-stopped', 'keep_publication');
  assert.equal(result.code, 1);
  assert.equal(result.report.recovered, 0);
  assert.ok(fs.existsSync(foreign));
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual([stage, displaced, journal].map(p => fs.readFileSync(p)), initial);
});


test('a private WAL discovered after releasing its main alias blocks both offline choices on retry', t => {
  const { dir, target, displaced, journal, recover, walBytes } = walPublication(t);
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    const result = unlink(file, ...args);
    if (file === displaced) fs.writeFileSync(displaced + '-wal', walBytes);
    return result;
  });
  const failed = recover(target, { after_writers_stopped: 'keep_publication' });
  hook.mock.restore();
  assert.equal(failed.ok, false);
  for (const choice of ['keep_publication', 'rollback']) {
    const retry = localRecovery(target, '--after-writers-stopped', choice);
    assert.equal(retry.code, 1);
    assert.equal(retry.report.warnings[0].offline_recovery.retained_main, target);
    assert.ok(fs.existsSync(journal));
    assert.equal(fs.existsSync(displaced), false);
    assert.deepEqual(readPairedCopy(dir, target, displaced + '-wal'), ['new', 'committed only in WAL']);
  }
});
