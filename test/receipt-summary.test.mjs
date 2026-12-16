import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT, resolveRuntimeConfig } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { receiptSummary } from '../core/receipt-summary.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

const project = path.resolve('PRIVATE-project');
const filter = (process.platform === 'win32' ? project.toUpperCase() : project) + '/child/..';

function seed(db) {
  const insert = db.prepare(`INSERT INTO tasks
    (id, member, project_dir, status, remote_active, created_at, updated_at,
     title, prompt, result_text, external_id, error_message, worktree_path)
    VALUES (?, 'codex', ?, ?, ?, '2025', ?, 'PRIVATE', 'PRIVATE', 'PRIVATE', 'PRIVATE', 'PRIVATE', 'PRIVATE')`);
  insert.run('mine', project, 'failed', 1, '2025');
  for (let i = 0; i < 16; i++) {
    const active = ['running', 'dispatched', 'finalizing'][i];
    insert.run('other' + i, project + '-other', active || 'done', active ? 1 : 0, '2026');
  }
  db.exec(`INSERT INTO approvals (id, action, expires_at, created_at, summary, payload_sha256, payload_json)
    VALUES ('live', 'external_send', '2999-01-01', '2025', 'PRIVATE', 'hash', '{"key":"PRIVATE"}'),
           ('old', 'external_send', '2000-01-01', '1999', 'PRIVATE', 'hash', '{}')`);
}

function checkSafe(data, scoped = false) {
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE/);
  assert.deepEqual({ ...data.counts }, { active: scoped ? 0 : 3, uncertain: 1, pending: scoped ? 0 : 1 });
  assert.equal(data.recent_tasks.length, scoped ? 1 : 15);
  assert.deepEqual(Object.keys(data.recent_tasks[0]).sort(),
    ['ci_round', 'error_code', 'id', 'member', 'remote_active', 'role', 'status', 'updated_at']);
  if (scoped) {
    assert.equal(data.recent_tasks[0].id, 'mine');
    assert.deepEqual(data.pending_approvals, []);
  } else {
    assert.deepEqual(data.pending_approvals.map(a => a.id), ['live']);
    assert.deepEqual(Object.keys(data.pending_approvals[0]).sort(), ['action', 'expires_at', 'id', 'status']);
  }
}

test('receipt queries scope before limiting and fail closed for invalid filters', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  seed(db);
  checkSafe(receiptSummary(db));
  checkSafe(receiptSummary(db, { project_dir: filter, details: true }), true);
  for (const project_dir of ['', true, null, project + '-missing']) {
    const data = receiptSummary(db, { project_dir, details: true });
    assert.deepEqual(data.recent_tasks, []);
    assert.deepEqual(data.pending_approvals, []);
  }
});

test('CLI and MCP status require explicit unscoped details and preserve poll', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'));
  const env = { ...process.env, COLLAB_HUB_APP_ROOT: root, COLLAB_HUB_DB_PATH: path.join(root, 'test.db'),
    COLLAB_HUB_WORKTREE_DIR: path.join(root, 'worktrees') };
  const cfg = resolveRuntimeConfig(env);
  const db = openDb(cfg.dbPath);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  seed(db);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    [path.join(REPO_ROOT, 'bin/collab-hub.mjs'), ...args], { env, encoding: 'utf8' }));
  const rpc = async (args, name = 'collab_status') => {
    const { result } = await handleMcpJsonRpc(db, { id: 1, method: 'tools/call', params: { name, arguments: args } }, cfg);
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  checkSafe(cli('status'));
  checkSafe(cli('status', '--details=false'));
  checkSafe(cli('status', '--details', '--project-dir', filter), true);
  checkSafe(await rpc({}));
  checkSafe(await rpc({ details: 'false' }));
  checkSafe(await rpc({ details: true, project_dir: filter }), true);
  for (const full of [cli('status', '--details'), await rpc({ details: true })]) {
    assert.equal(full.recent_tasks[0].prompt, 'PRIVATE');
    assert.deepEqual(full.pending_approvals.map(a => a.payload.key), ['PRIVATE']);
  }
  assert.equal(cli('poll').tasks[0].prompt, 'PRIVATE');
  assert.equal((await rpc({ task_id: 'mine' }, 'collab_poll')).task.prompt, 'PRIVATE');
});

test('legacy occupancy requires a matching last DSH receipt and never edits history', async t => {
  const { getTask, listTasks } = await import('../core/runtime.mjs');
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO tasks(id,status,member,external_id,remote_active,created_at,updated_at) VALUES('legacy','completed','dsh','run',1,'a','a')");
  db.exec("INSERT INTO steps(id,task_id,step_key,kind,status) VALUES('s','legacy','turn','engine_turn','completed')");
  const proof = { external_id: 'run', pending_remote: false, reattached: true };
  const check = n => {
    assert.equal(receiptSummary(db).counts.uncertain, n);
    assert.equal(getTask(db,'legacy').remote_active, n);
    assert.equal(listTasks(db)[0].remote_active, n);
    assert.equal(db.prepare('SELECT remote_active FROM tasks').get().remote_active, 1);
  };
  for (const data of ['{', '{}', JSON.stringify({...proof, external_id:'other'}), JSON.stringify({...proof, pending_remote:true})]) {
    db.prepare('UPDATE steps SET output_json=?').run(data);
    check(1);
  }
  db.prepare('UPDATE steps SET output_json=?').run(JSON.stringify(proof));
  check(0);
  db.exec("UPDATE steps SET exec_gen=1");
  check(1);
  db.exec("UPDATE steps SET exec_gen=0; UPDATE tasks SET member='muse', status='failed'");
  check(1);
});
