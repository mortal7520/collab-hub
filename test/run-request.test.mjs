import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { openDb } from '../core/db.mjs';
import { createOrchestratedRun } from '../core/workflow.mjs';

const opts = { prompt: 'private marker', requestId: 'try-1', member: 'codex', execute: true, useWorktree: false, intent: 'review' };

test('one request survives concurrent processes and interruption before dispatch', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-request-'));
  const file = path.join(dir, 'runs.db');
  const db = openDb(file);
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const script = `
    import { openDb } from './core/db.mjs';
    import { createOrchestratedRun } from './core/workflow.mjs';
    const db = openDb(process.argv[1]);
    const r = await createOrchestratedRun(db, JSON.parse(process.argv[2]));
    console.log(r.task?.id || r.task_id);
    db.close();`;
  const args = { ...opts, projectDir: dir };
  const invoke = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, file, JSON.stringify(args)]);
  const ids = await Promise.all(Array.from({ length: 5 }, () => invoke().then(r => r.stdout.trim())));
  const [id] = ids;
  assert.match(id, /^t_[0-9a-f]{10}$/);
  assert.equal(new Set(ids).size, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1);
  const replay = await createOrchestratedRun(db, args);
  assert.deepEqual(replay, { replayed: true, task_id: id, inspection_only: true });
  assert.equal(db.prepare('SELECT status FROM tasks').get().status, 'created');
  assert.notEqual((await createOrchestratedRun(db, opts)).task.id, id);
});

test('invalid, conflicting and damaged requests fail closed', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const create = overrides => createOrchestratedRun(db, { ...opts, ...overrides });
  for (const requestId of ['', null, true, 'x y']) await assert.rejects(create({ requestId }), { code: 'INVALID_REQUEST_ID' });
  for (const o of [{ execute: false }, { dryRun: true }, { fileSets: [['a'], ['b']] }]) {
    await assert.rejects(create(o), { code: 'REQUEST_ID_UNSUPPORTED' });
  }
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'interrupt'); END");
  await assert.rejects(create(), /interrupt/);
  db.exec('DROP TRIGGER fail');
  await create();
  await assert.rejects(create({ useWorktree: true }), { code: 'REQUEST_ID_CONFLICT' });
  db.exec("UPDATE kv SET value_json='{' WHERE key LIKE 'run-request:%'");
  await assert.rejects(create(), { code: 'REQUEST_RECEIPT_INVALID' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 1);
});
