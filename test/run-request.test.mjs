import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { openDb } from '../core/db.mjs';
import { createTaskBatch } from '../core/runtime.mjs';
import { createOrchestratedRun } from '../core/workflow.mjs';
import { createHttpServer } from '../surface/http.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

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
  db.exec('UPDATE agents SET enabled=0');
  const cli = await promisify(execFile)(process.execPath, ['bin/collab-hub.mjs', 'run', '--execute',
    '--cwd', dir, '--member', 'codex', '--intent', 'review', '--no-worktree', '--prompt', opts.prompt, '--request-id', opts.requestId],
  { env: { ...process.env, COLLAB_HUB_APP_ROOT: dir, COLLAB_HUB_DB_PATH: file } });
  assert.deepEqual(JSON.parse(cli.stdout), replay);
  const rpc = async extra => (await handleMcpJsonRpc(db, { id: 1, method: 'tools/call', params: {
    name: 'collab_run', arguments: { ...form, project_dir: dir, ...extra },
  } })).result;
  assert.deepEqual((await rpc()).structuredContent, replay);
  assert.equal((await rpc({ resume_task_id: id })).isError, true);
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

const form = { prompt: 'private marker', request_id: 'try-1', member: 'codex', execute: true, use_worktree: false, intent: 'review' };

test('concurrent HTTP retries start one turn and return inspection receipts only', async t => {
  const db = openDb(':memory:');
  let calls = 0;
  const { server } = createHttpServer(db, undefined, { startLoop: false, testExecutor: async () => {
    calls++;
    return { ok: true, text: 'done' };
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = async body => {
    const res = await fetch(origin + '/api/runs', { method: 'POST', body: JSON.stringify(body),
      headers: { origin, 'content-type': 'application/json', 'x-collabhub-csrf': '1' } });
    return { status: res.status, data: await res.json() };
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => post(form)));
  const count = () => db.prepare('SELECT COUNT(*) n FROM tasks').get().n;
  for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM tasks WHERE status != 'completed'").get(); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  t.diagnostic(`8 requests, ${count()} tasks, ${calls} turns`);
  assert.equal(count(), 1);
  assert.equal(calls, 1);
  const first = results.filter(r => r.status === 201);
  assert.equal(first.length, 1);
  const replay = { status: 200, data: { replayed: true, task_id: first[0].data.task.id, inspection_only: true } };
  for (const r of results.filter(r => r.status !== 201)) assert.deepEqual(r, replay);
  assert.deepEqual(await post(form), replay);
  assert.equal((await post({ ...form, prompt: 'different' })).status, 409);
  assert.equal(count(), 1);
  assert.equal((await post({ ...form, execute: 'false' })).status, 400);
  assert.equal((await post({ ...form, issue_plan_handle: true })).status, 400);
  assert.equal((await post({ ...form, request_id: undefined, execute: false })).status, 201);
  assert.equal(count(), 2);
});

test('a failed batch transaction cannot leave a partial assignment, constraints, or enabled scheduling',t=>{
  const db=openDb(':memory:');
  t.after(()=>db.close());
  const entries=['a','b'].map(name=>({batchId:'b_1234567890',member:'codex',prompt:'bounded',
    fileSets:[[name+'.mjs']],wantWorktree:true,verifyCmd:'node --version'}));
  const original=db.prepare('SELECT * FROM kv ORDER BY key').all();
  const register={bindBatch(){throw new Error('binding interrupted')}};
  assert.throws(()=>createTaskBatch(db,entries,register,2),/binding interrupted/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n,0);
  assert.deepEqual(db.prepare('SELECT * FROM kv ORDER BY key').all(),original);
});
