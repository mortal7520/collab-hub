import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { registerAgent } from '../src/registry.mjs';
import { resumeDagWorkflow } from '../src/workflows.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-resume-owner-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const dbFile = path.join(root, 'hub.db');
  let db = openHubDb(dbFile);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  registerAgent(db, { agentId: 'fixture-cli', name: 'Fixture', driver: 'generic-cli', roles: ['researcher'],
    config: { command: process.execPath, args: ['-e', 'process.stdout.write("fixture complete")'], timeout_s: 10 } });
  const opts = { batchId: 'batch', waitSec: 0, saveReportToMemory: false };
  const deps = { workspaceRoot: root };
  function row(id, state, { parent = null, depends = [], time = '2026-01-01T00:00:00Z', handle = db } = {}) {
    handle.prepare(`INSERT INTO tasks (task_id, batch_id, parent_task_id, project_dir, member, role, channel, title,
        prompt, state, external_id, depends_on_json, created_at, updated_at)
      VALUES (?, 'batch', ?, ?, 'fixture-cli', 'researcher', 'generic-cli', ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, parent, project, id, id, state, 'receipt-' + id, JSON.stringify(depends), time, time);
  }
  return { row, root, dbFile, get db() { return db; }, resume: () => resumeDagWorkflow(db, opts, deps),
    restart() { db.close(); db = openHubDb(dbFile); } };
}

test('resume retries a failed upstream once while preserving the existing downstream receipt across restarts', async t => {
  const f = fixture(t);
  f.row('parent', 'failed');
  for (const state of ['running', 'submitted', 'uncertain', 'needs_input', 'stalled', 'rerouted']) {
    f.row('child_' + state, state, { depends: ['parent'] });
  }
  f.restart();
  const result = await f.resume();
  assert.deepEqual(result.retried_steps.map(r => r.task_id), ['parent_r2']);
  assert.equal(result.all_completed, false);
  assert.deepEqual(result.errors, []);
  f.restart();
  const again = await f.resume();
  assert.equal(again.resumed, false);
  for (const state of ['running', 'submitted', 'uncertain', 'needs_input', 'stalled', 'rerouted']) {
    const id = 'child_' + state;
    const task = f.db.prepare('SELECT state, external_id FROM tasks WHERE task_id=?').get(id);
    assert.equal(task.state, state);
    assert.equal(task.external_id, 'receipt-' + id);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id=?').get(id).n, 0);
  }
});

test('a retry remains the current attempt when wall clock order contradicts its parent link', async t => {
  const f = fixture(t);
  f.row('parent', 'failed', { time: '2026-01-02T00:00:00Z' });
  f.row('parent_r2', 'running', { parent: 'parent' });
  f.restart();
  const result = await f.resume();
  assert.equal(result.resumed, false);
  assert.equal(result.all_completed, false);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 2);
});

test('an independent writer claiming the same retry after the resume snapshot is never redelivered', async t => {
  const f = fixture(t);
  f.row('parent', 'failed');
  const rival = openHubDb(f.dbFile);
  const prepare = f.db.prepare.bind(f.db);
  let injected = false;
  f.db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (injected || !sql.startsWith('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at')) return stmt;
    return { all(...args) {
      const snapshot = stmt.all(...args);
      injected = true;
      f.row('parent_r2', 'submitted', { parent: 'parent', handle: rival });
      return snapshot;
    } };
  };
  try {
    const result = await f.resume();
    assert.equal(injected, true);
    assert.equal(result.all_completed, false);
    assert.deepEqual(result.errors ?? [], []);
    assert.deepEqual(result.retried_steps, []);
    assert.equal(prepare('SELECT COUNT(*) AS n FROM tasks WHERE parent_task_id=?').get('parent').n, 1);
  } finally { f.db.prepare = prepare; rival.close(); }
});


test('two concurrent operator resume requests share one confirmed retry and keep both receipts inspectable', async t => {
  const f = fixture(t);
  f.row('parent', 'failed');
  const server = createDashboardServer(f.db, { port: 0, enableWorktreeWatcher: false, dispatchDeps: { workspaceRoot: f.root } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/workflows/resume`;
  try {
    const post = async () => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-collabhub-csrf': '1' },
        body: JSON.stringify({ batch_id: 'batch', wait_sec: 0, save_report_to_memory: false }),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const responses = await Promise.all([post(), post()]);
    assert.equal(responses.flatMap(r => r.retried_steps).length, 1);
    const rows = f.db.prepare('SELECT task_id, state FROM tasks ORDER BY task_id').all();
    assert.deepEqual(rows.map(r => [r.task_id, r.state]), [['parent', 'failed'], ['parent_r2', 'completed']]);
  } finally {
    await server.shutdown();
  }
});
