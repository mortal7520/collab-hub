import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { openHubDb } from '../src/db.mjs';
import { sendClaudeTask } from '../src/executor-dispatch-providers.mjs';
import { pollBackgroundTask } from '../src/executor-poll.mjs';
import { uuidv5Url } from '../src/executor-drivers.mjs';

const expectedResult = 'Verified source output about provider quotas';
const completedReceipt = requestId => ({
  requestId, agent: 'claude', surface: 'background-cli', sessionId: 'session-42',
  deliveryState: 'sent', status: 'completed', output: expectedResult, outputTruncated: false,
});

function seedTask(db, taskId, { member = 'claude', channel = 'claude-cli', externalId = null, state = 'dispatching', sessionId = null } = {}) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO tasks (task_id,project_dir,member,role,channel,title,prompt,state,external_id,session_id,created_at,updated_at) VALUES (?,?,?,'reviewer',?,'fixture','fixture',?,?,?,?,?)",
  ).run(taskId, process.cwd(), member, channel, state, externalId, sessionId, now, now);
}

function eventCount(db, taskId) {
  return db.prepare("SELECT count(*) AS n FROM events WHERE task_id=? AND event_type='task.completed'").get(taskId).n;
}

function senderFixture() {
  return {
    terminalLeaseContext: () => null,
    releaseAndPersistTerminalLeases: async () => {},
  };
}

test('Claude send preflight recovers committed output from the original receipt without sending', async t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const taskId = 'claude-existing-result';
  const originalRequest = uuidv5Url('collab-hub-claude-cli:' + taskId);
  seedTask(db, taskId);
  const task = await sendClaudeTask(db, { safeTaskId: taskId, metaObj: {} }, senderFixture(), {
    callClaudeWorker: async (method, { requestId }) => {
      assert.equal(method, 'read');
      assert.equal(requestId, originalRequest);
      return completedReceipt(requestId);
    },
  });
  assert.equal(task.state, 'completed');
  assert.equal(task.external_id, originalRequest);
  assert.equal(task.result_text, expectedResult);
  assert.ok(task.completed_at);
  assert.equal(task.error_code, null);
  assert.equal(eventCount(db, taskId), 1);
  assert.deepEqual(await pollBackgroundTask(db, taskId, {
    waitSec: 0,
  }, { callClaudeWorker: () => assert.fail('A terminal task must not read or send') }), task);
});

test('Claude preflight held receipts never publish unverifiable output or send again', async t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const cases = [
    [{ requestId: 'wrong-id' }, 'WORKER_RECEIPT_IDENTITY_MISMATCH'],
    [{ sessionId: 'other-session' }, 'WORKER_RECEIPT_SESSION_MISMATCH'],
    [{ surface: 'desktop-native' }, 'WORKER_RECEIPT_SURFACE_MISMATCH'],
    [{ status: 'queued', output: undefined }, 'WORKER_RECEIPT_ALREADY_EXISTS'],
    [{ requestId: undefined }, 'WORKER_COMPLETION_UNPROVED'],
    [{ output: 'Received.' }, 'WORKER_COMPLETION_UNPROVED'],
    [{ outputTruncated: true }, 'WORKER_COMPLETION_UNPROVED'],
  ];
  for (const [index, [changes, code]] of cases.entries()) {
    const taskId = 'claude-invalid-result-' + index;
    seedTask(db, taskId, { sessionId: 'session-42' });
    const task = await sendClaudeTask(db, { safeTaskId: taskId, metaObj: {} }, senderFixture(), {
      callClaudeWorker: async (method, { requestId }) => {
        assert.equal(method, 'read');
        return { ...completedReceipt(requestId), ...changes };
      },
    });
    assert.equal(task.state, 'uncertain');
    assert.equal(task.error_code, code);
    assert.equal(task.session_id, 'session-42');
    assert.equal(task.result_text, null);
    assert.equal(eventCount(db, taskId), 0);
  }
});

test('Claude result survives coordinator restart and concurrent original-receipt reads', async t => {
  const temp = mkdtempSync(path.join(tmpdir(), 'collabhub-worker-result-'));
  const file = path.join(temp, 'hub.sqlite');
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const taskId = 'claude-restart-result';
  const originalRequest = uuidv5Url('collab-hub-claude-cli:' + taskId);
  const oldDb = openHubDb(file);
  try { seedTask(oldDb, taskId); } finally { oldDb.close(); }
  const db = openHubDb(file);
  try {
    let arrived = 0;
    const gate = Promise.withResolvers();
    const deps = {
      callClaudeWorker: async (method, { requestId }) => {
        assert.equal(method, 'read');
        assert.equal(requestId, originalRequest);
        if (++arrived === 2) gate.resolve();
        await gate.promise;
        return completedReceipt(requestId);
      },
    };
    const original = await Promise.all([0, 1].map(() => pollBackgroundTask(db, taskId, { waitSec: 0 }, deps)));
    assert.equal(arrived, 2);
    assert.deepEqual(original.map(task => task.result_text), [expectedResult, expectedResult]);
    assert.equal(eventCount(db, taskId), 1);
  } finally { db.close(); }
  const reopened = openHubDb(file);
  try {
    const task = await pollBackgroundTask(reopened, taskId, { waitSec: 0 });
    assert.equal(task.result_text, expectedResult);
    assert.equal(task.external_id, originalRequest);
    assert.equal(eventCount(reopened, taskId), 1);
  } finally { reopened.close(); }
});

test('Muse concurrent polls emit one completion for the verified request and final generation', async t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const taskId = 'muse-race-result';
  const requestId = 'muse-original-request';
  seedTask(db, taskId, { member: 'muse', channel: 'muse-tailnet', externalId: requestId });
  let arrived = 0;
  const gate = Promise.withResolvers();
  const deps = {
    runMuseOperator: async method => {
      assert.equal(method, 'GET');
      if (++arrived === 2) gate.resolve();
      await gate.promise;
      return { ok: true, http_status: 200, result: {
        task_id: taskId, request_id: requestId,
        upstream: {
          status: 'answered', request: { id: requestId, from: 'workswarm', to: 'muse' },
          reply: {
            request_id: requestId, from: 'muse', generation: 2, status: 'answered', kept_open: false,
            body: JSON.stringify({
              task_id: taskId, actor_id: 'muse', role: 'reviewer', status: 'completed',
              result: expectedResult, evidence: [], blockers: [],
            }),
          },
        },
      } };
    },
  };
  const results = await Promise.all([0, 1].map(() => pollBackgroundTask(db, taskId, { waitSec: 0 }, deps)));
  assert.equal(arrived, 2);
  assert.deepEqual(results.map(result => [result.reply_generation, result.result_text]), [[2, expectedResult], [2, expectedResult]]);
  assert.equal(eventCount(db, taskId), 1);
});
