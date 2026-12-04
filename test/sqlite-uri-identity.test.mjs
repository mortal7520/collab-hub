import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fsyncParentDirBestEffort, listRestoreJournalEntries, parseSqliteTarget, sameFileIdentity } from '../src/kernel/contracts.mjs';

test('percent-encoded paths identify the same file for SQLite and restore coordination', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-uri-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ő-目录-😀-%25+#.db');
  const setup = new DatabaseSync(file);
  setup.exec('CREATE TABLE sample (value TEXT)');
  setup.close();
  const uri = pathToFileURL(file).href + '?mode=ro';
  const target = parseSqliteTarget(uri);
  assert.equal(target.openSpec, uri);
  const reader = new DatabaseSync(uri, { readOnly: true });
  try {
    assert.equal(fs.realpathSync.native(target.backingPath), fs.realpathSync.native(reader.location()));
  } finally {
    reader.close();
  }
  assert.equal(parseSqliteTarget('file:100%+raw').backingPath, path.resolve('100%+raw'));
  assert.throws(() => parseSqliteTarget('file:%ff'), /INVALID_SQLITE_URI/);
});

test('distinct existing files use device and inode even when aliases resolve to the same name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  fs.writeFileSync(a, 'first');
  fs.writeFileSync(b, 'second');
  t.mock.method(fs.realpathSync, 'native', () => a);
  assert.equal(sameFileIdentity(a, b), false);
  if (process.platform === 'win32') {
    assert.equal(fsyncParentDirBestEffort(a), false);
    assert.throws(() => fsyncParentDirBestEffort(a, { strict: true }), { code: 'ENOTSUP' });
  }
});

test('restore journals follow the target directory entry when two names share an inode', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'report.db'), alias = path.join(dir, 'archive.db');
  fs.writeFileSync(target, 'shared file');
  fs.linkSync(target, alias);
  const suffix = '.restore-journal.abcdef123456.json';
  fs.writeFileSync(alias + suffix, '{}');
  assert.equal(listRestoreJournalEntries(alias).length, 1);
  assert.deepEqual(listRestoreJournalEntries(target), []);
});
