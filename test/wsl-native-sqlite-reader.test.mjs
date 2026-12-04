import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('a WSL read-only fallback includes committed Windows WAL rows in a private copy', {
  skip: process.platform !== 'win32' || process.env.COLLAB_HUB_TEST_WSL_NATIVE_DB !== '1',
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-wal-proof-'));
  const file = path.join(dir, 'live.db');
  const writer = new DatabaseSync(file);
  t.after(() => {
    writer.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  writer.exec('CREATE TABLE rows (value); INSERT INTO rows VALUES (1); PRAGMA wal_checkpoint(TRUNCATE)');
  writer.exec('INSERT INTO rows VALUES (2)');

  const distro = process.env.COLLAB_HUB_TEST_WSL_DISTRO;
  const node = process.env.COLLAB_HUB_TEST_WSL_NODE || 'node';
  const wsl = (...args) => execFileSync('wsl.exe', [...(distro ? ['-d', distro] : []), ...args], {
    windowsHide: true, encoding: 'utf8', timeout: 25000,
  }).trim();
  const workspace = wsl('--exec', 'wslpath', '-u', process.cwd());
  const source = wsl('--exec', 'wslpath', '-u', file);
  const receipt = wsl('--cd', workspace, '--exec', node, '--input-type=module', '-e', [
    "import { openHubDbReadOnly } from './src/db.mjs';",
    "import { existsSync } from 'node:fs';",
    "const db = openHubDbReadOnly(process.argv[1]);",
    "const snapshot = db.__collabHubSnapshot;",
    "const copy = db.prepare('PRAGMA database_list').get().file;",
    "const count = db.prepare('SELECT COUNT(*) AS n FROM rows').get().n;",
    "const queryOnly = db.prepare('PRAGMA query_only').get().query_only;",
    "db.close();",
    "console.log(JSON.stringify({ snapshot, count, queryOnly, removed: !existsSync(copy) }));",
  ].join('\n'), source);
  assert.deepEqual(JSON.parse(receipt), { snapshot: true, count: 2, queryOnly: 1, removed: true });
  assert.equal(writer.prepare('SELECT COUNT(*) AS n FROM rows').get().n, 2);
});
