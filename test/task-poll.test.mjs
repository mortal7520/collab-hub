import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { openDb } from '../core/db.mjs';
import { createTask, getTask, listTasks } from '../core/runtime.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

const id = 't_poll';
function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  createTask(db, { id, prompt: 'private transcript' });
  const cli = (flags = {}, sub = id) => runDbCommand(db, 'poll', sub, flags);
  const mcp = async (args = {}) => (await handleMcpJsonRpc(db, {
    id: 1, method: 'tools/call', params: { name: 'collab_poll', arguments: { task_id: id, ...args } },
  }, {})).result;
  return { db, cli, mcp };
}

test('legacy reads, lists and missing tasks retain their surface-specific responses', async t => {
  const { db, cli, mcp } = fixture(t);
  db.exec('PRAGMA query_only = ON');
  const expected = { task: getTask(db, id) };
  assert.deepEqual(await cli(), expected);
  assert.equal((await mcp()).content[0].text, JSON.stringify(expected, null, 2));
  assert.deepEqual(await cli({}, ''), { tasks: listTasks(db) });
  assert.deepEqual((await mcp({ task_id: '', status: 'failed' })).structuredContent, { tasks: [] });
  assert.deepEqual(await cli({}, 'missing'), { task: null });
  assert.equal(JSON.parse((await mcp({ task_id: 'missing' })).content[0].text).code, 'TASK_NOT_FOUND');
});

test('unchanged waits expire with only metadata and no writes', async t => {
  const { db, cli, mcp } = fixture(t);
  db.exec('PRAGMA query_only = ON');
  const { task, revision } = await cli({ 'wait-ms': '0' });
  assert.equal(revision, createHash('sha256').update(JSON.stringify(task)).digest('hex'));
  const start = performance.now();
  const reply = await mcp({ since: revision.toUpperCase(), wait_ms: 60 });
  assert.ok(performance.now() - start >= 55);
  assert.ok(performance.now() - start < 1000);
  const expected = { unchanged: true, task_id: id, status: 'created', revision };
  assert.deepEqual(reply.structuredContent, expected);
  assert.deepEqual(JSON.parse(reply.content[0].text), expected);
  assert.deepEqual(await cli({ since: revision }), expected);
});

test('step-only change wakes a matching revision even on a completed task', async t => {
  const { db, cli, mcp } = fixture(t);
  db.exec(`UPDATE tasks SET status='completed';
    INSERT INTO steps (id,task_id,step_key,kind) VALUES ('s','t_poll','k','engine_turn')`);
  const { revision } = (await mcp({ wait_ms: 0 })).structuredContent;
  const pending = cli({ since: revision, 'wait-ms': '2000' });
  setTimeout(() => db.exec(`UPDATE steps SET output_json='{"message":"new"}'`), 30);
  const start = performance.now();
  const changed = await pending;
  assert.equal(changed.task.steps[0].output.message, 'new');
  assert.notEqual(changed.revision, revision);
  assert.deepEqual((await mcp({ since: revision, wait_ms: 2000 })).structuredContent, changed);
  assert.ok(performance.now() - start < 1500);
});

test('initial wait follows progress until a decision and returns a full task on timeout', async t => {
  const { db, cli } = fixture(t);
  const start = performance.now();
  const timed = await cli({ 'wait-ms': '50' });
  assert.ok(performance.now() - start >= 45);
  assert.equal(timed.task.status, 'created');
  const pending = cli({ 'wait-ms': '2000' });
  db.exec("UPDATE tasks SET status='running'");
  setTimeout(() => db.exec("UPDATE tasks SET status='ci_failed', error_code='CI_FAILED'"), 320);
  assert.equal((await pending).task.status, 'ci_failed');
  assert.ok(performance.now() - start < 1500);
});

test('MCP advertises bounded polling and waits for a confirmed dispatch', async t => {
  const { db, mcp } = fixture(t);
  const { result } = await handleMcpJsonRpc(db, { id: 1, method: 'tools/list' }, {});
  const poll = result.tools.find(tool => tool.name === 'collab_poll');
  const { wait_ms, since } = poll.inputSchema.properties;
  assert.deepEqual(wait_ms, { type: 'integer', minimum: 0, maximum: 25000 });
  assert.match('a'.repeat(64), new RegExp(since.pattern));
  db.exec("UPDATE tasks SET status='dispatched', remote_active=1, external_id='remote'");
  const pending = mcp({ wait_ms: 1500 });
  db.exec("UPDATE tasks SET error_code='REMOTE_WAIT_TIMEOUT'");
  const reply = await pending;
  assert.equal(reply.structuredContent.task.error_code, 'REMOTE_WAIT_TIMEOUT');
});

test('initial waits return promptly for decisions and uncertain delivery', async t => {
  const { db, mcp } = fixture(t);
  const start = performance.now();
  for (const status of ['completed', 'failed', 'needs_human', 'orphaned', 'cancelled', 'ci_failed', 'dispatched']) {
    db.prepare('UPDATE tasks SET status=?').run(status);
    assert.equal((await mcp({ wait_ms: 1000 })).structuredContent.task.status, status);
  }
  db.exec("UPDATE tasks SET status='running', remote_active=1");
  assert.equal((await mcp({ wait_ms: 1000 })).structuredContent.task.remote_active, 1);
  assert.ok(performance.now() - start < 900);
});

test('invalid options fail before waiting', async t => {
  const { cli, mcp } = fixture(t);
  for (const raw of ['', true, '-1', '1.2', '25001', '1e3', 'Infinity', ' 5']) {
    await assert.rejects(cli({ 'wait-ms': raw }), { code: 'INVALID_WAIT_MS' });
  }
  for (const wait_ms of [null, false, '20', -1, 25001, 0.5, NaN, Infinity]) {
    assert.equal(JSON.parse((await mcp({ wait_ms })).content[0].text).code, 'INVALID_WAIT_MS');
  }
  for (const since of [null, true, '', 'a'.repeat(63), 'g'.repeat(64), '0'.repeat(65)]) {
    await assert.rejects(cli({ since }), { code: 'INVALID_SINCE' });
    assert.equal(JSON.parse((await mcp({ since })).content[0].text).code, 'INVALID_SINCE');
  }
});
