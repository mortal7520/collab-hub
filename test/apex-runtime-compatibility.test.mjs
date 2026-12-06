import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCollabHub } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { createCollabHubV6Server } from '../src/server-v6-bootstrap.mjs';

const timestamp = '2026-12-05T00:00:00.000Z';
const taskId = 'apex-existing-task';
const options = { port: 0, autoPoll: false, triggers: false, webhooks: false };
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 'check', method, params });
const jsonRequest = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-collabhub-csrf': '1' },
  body: JSON.stringify(body),
});

async function readFirstEvent(url) {
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
    signal: AbortSignal.timeout(3500),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  try {
    const chunk = await reader.read();
    return new TextDecoder().decode(chunk.value);
  } finally {
    await reader.cancel();
  }
}

test('Apex keeps a pre-existing v320 task across two real launches and shares the Dashboard routes', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'apex-compat-'));
  const dbPath = path.join(temp, 'hub.db');
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const oldDb = openHubDb(dbPath);
  try {
    oldDb.prepare(`INSERT INTO tasks
      (task_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(taskId, temp, 'codex', 'reviewer', 'test', 'Existing task', 'private fixture prompt',
      'completed', 'private fixture result', timestamp, timestamp);
  } finally {
    oldDb.close();
  }

  const legacy = await createCollabHub({ ...options, dbPath });
  const pathToTask = '/api/tasks/' + taskId;
  let before;
  try {
    before = await (await fetch(legacy.url + pathToTask)).json();
    assert.equal(before.task.result_text, 'private fixture result');
  } finally {
    await legacy.close();
  }

  const apex = await createCollabHubV6Server({ ...options, dbPath });
  let approvalId;
  try {
    const read = (route, opts) => fetch(apex.url + route, opts);
    const readiness = await read('/api/apex/health');
    assert.deepEqual(await readiness.json(), { ok: true, compatibility: 1, schema_version: 320, persistent: true });
    assert.deepEqual(await (await read(pathToTask)).json(), before);
    for (const route of ['/api/overview', '/api/doctor', '/api/approvals', '/api/v7/modules', '/?legacy=1']) {
      const response = await read(route, { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200, route);
      await response.arrayBuffer();
    }
    const acpRequest = jsonRequest(rpc('initialize', { protocolVersion: 1 }));
    const acpCanonical = await (await read('/api/v6/acp/rpc', acpRequest)).json();
    assert.ok(acpCanonical.result, JSON.stringify(acpCanonical));
    assert.deepEqual(await (await read('/acp', acpRequest)).json(), acpCanonical);
    assert.deepEqual(await (await read('/a2a')).json(), await (await read('/.well-known/agent-card.json')).json());
    const status = await (await read('/a2a', jsonRequest(rpc('GetTask', { id: taskId })))).json();
    assert.deepEqual(status, { jsonrpc: '2.0', id: 'check', result: {
      id: taskId, contextId: taskId, status: { state: 'TASK_STATE_COMPLETED', timestamp },
    } });
    const missing = await (await read('/a2a', jsonRequest(rpc('GetTask', { id: 'not-present' })))).json();
    assert.equal(missing.error.code, -32001);
    const unsupported = await (await read('/a2a', jsonRequest(rpc('unknown', {})))).json();
    assert.equal(unsupported.error.code, -32601);

    const legacyEvents = await read('/api/events', { headers: { accept: 'text/event-stream;q=0, application/json' } });
    assert.ok(Array.isArray((await legacyEvents.json()).events));
    assert.match(await readFirstEvent(apex.url + '/api/events'), /"type":"connected"/);
    assert.match(await readFirstEvent(apex.url + '/ag-ui?once=1'), /RUN_STARTED/);

    const requested = await read('/api/approvals/request', jsonRequest({
      action_type: 'custom', risk_level: 'high', summary: 'Apex inert persistence check',
    }));
    assert.equal(requested.status, 200);
    const { approval } = await requested.json();
    assert.equal(approval.status, 'pending');
    approvalId = approval.approval_id;
    const rejected = await read('/api/approvals/decide', jsonRequest({
      approval_id: approvalId, decision: 'reject',
    }));
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json()).approval.status, 'rejected');
  } finally {
    await apex.close();
  }
  const reopened = await createCollabHubV6Server({ ...options, dbPath });
  try {
    assert.deepEqual(await (await fetch(reopened.url + pathToTask)).json(), before);
    const { approvals } = await (await fetch(reopened.url + '/api/approvals?status=rejected')).json();
    assert.ok(approvals.some((approval) => approval.approval_id === approvalId && approval.status === 'rejected'));
  } finally {
    await reopened.close();
  }
});
