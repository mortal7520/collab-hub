import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeTaskLog, seedTaskLogFeed, taskLogsFor, TASK_LOG_BUFFER } from '../src/lib/taskLogFeed.ts';

test('the HTTP snapshot and SSE use the same identity and a late seed preserves the newest line', () => {
  const task = 'shared-task';
  const at = '2026-12-04T12:00:00.000Z';
  const history = [1, 2, 3].map((id) => normalizeTaskLog(task, { id, ts: at, text: 'line ' + id }));
  const sse = [3, 4].map((log_id) => normalizeTaskLog(task, { log_id, at, text: 'line ' + log_id }));
  const merged = seedTaskLogFeed(sse, history);
  assert.deepEqual(merged.map(({ log_id }) => log_id), [1, 2, 3, 4]);
  assert.equal(merged[2], sse[0]);
  assert.equal(seedTaskLogFeed(merged, history), merged);
});

test('transient logs with id zero and equal prefixes keep all distinct lines', () => {
  const fields = { log_id: 0, at: '2026-12-04T12:00:00.000Z', stream: 'stderr' };
  const text = 'prefix '.repeat(12);
  const one = normalizeTaskLog('task', { ...fields, text: text + 'A' });
  const two = normalizeTaskLog('task', { ...fields, text: text + 'B' });
  assert.notEqual(one.id, two.id);
  assert.equal(one.log_id, undefined);
  assert.deepEqual(seedTaskLogFeed([one], [one, two]), [one, two]);
});

test('seeding keeps the newest bounded tail and ignores inherited task names', () => {
  const entries = Array.from({ length: TASK_LOG_BUFFER + 20 }, (_, i) => normalizeTaskLog('constructor', { id: i + 1 }));
  const tail = seedTaskLogFeed([], entries);
  assert.equal(tail.length, TASK_LOG_BUFFER);
  assert.equal(tail[0].log_id, 21);
  assert.equal(tail.at(-1).log_id, entries.length);
  assert.deepEqual(taskLogsFor({}, 'constructor'), []);
  assert.equal(taskLogsFor({ constructor: tail }, 'constructor'), tail);
});
