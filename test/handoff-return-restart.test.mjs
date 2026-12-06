import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = mkdtempSync(path.join(tmpdir(), 'collabhub-return-restart-'));
process.env.COLLAB_HUB_APP_ROOT = path.join(root, 'runtime');
process.env.COLLAB_HUB_WORKSPACE_ROOT = root;
process.env.COLLAB_HUB_POLICY_PATH = path.join(root, 'policy.json');
const { openHubDb } = await import('../src/db.mjs');
const { runProviderTurn } = await import('../src/cli-session-drivers.mjs');
const { runCliSession } = await import('../src/cli-sessions.mjs');
const { runSessionClient } = await import('../src/session-client.mjs');
const { drainSessionReturns } = await import('../src/session-returns.mjs');
const { decideApprovalRequest } = await import('../src/approval-gates.mjs');
after(() => rmSync(root, { recursive: true, force: true }));

const providerPath = path.join(root, 'provider.mjs');
const workResult = 'Worker fixture completed the assigned work';
writeFileSync(providerPath, `
  import { appendFileSync } from 'node:fs';
  const [journal, freshId, mode, ...args] = process.argv.slice(2);
  const resumeIndex = args.indexOf('resume');
  const sessionId = resumeIndex === -1 ? freshId : args[resumeIndex + 1];
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  appendFileSync(journal, JSON.stringify({ sessionId, disposition: mode, prompt, resumed: resumeIndex >= 0 }) + '\\n');
  const send = event => console.log(JSON.stringify(event));
  send({ type: 'thread.started', thread_id: sessionId });
  if (mode === 'unknown') {
    process.exitCode = 13;
  } else {
    const answer = sessionId === 'worker-fixture' ? ${JSON.stringify(workResult)} : 'Origin fixture recorded the result';
    send({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
    send({ type: 'turn.completed' });
  }
`);

function testFixture(t, resultDelivery = 'complete') {
  const project = mkdtempSync(path.join(root, 'project-'));
  const dbPath = path.join(project, 'hub.db');
  const journal = path.join(project, 'provider-calls.jsonl');
  const origin = { provider: 'codex', runtime: 'native', project_dir: project, session_id: 'origin-fixture' };
  const siblingPrompt = 'Start a sibling conversation';
  const workerTurn = {
    action: 'create', provider: 'codex', runtime: 'native', project_dir: project,
    request_id: 'test-worker-source', prompt: 'Start independent worker fixture',
  };
  const freshIds = new Map([[workerTurn.prompt, 'worker-fixture'], [siblingPrompt, 'sibling-fixture']]);
  let failBeforeSend = resultDelivery === 'presend';
  const resolveProvider = (config, turn) => {
    const freshId = freshIds.get(turn.prompt) ?? 'origin-fixture';
    if (turn.sessionId === origin.session_id && failBeforeSend) {
      failBeforeSend = false;
      throw Object.assign(new Error('Fixture provider not launched'), { code: 'CLI_SPAWN_FAILED' });
    }
    const mode = turn.sessionId === origin.session_id && resultDelivery === 'unknown' ? 'unknown' : 'complete';
    return runProviderTurn(config, turn, () => ({
      exe: process.execPath, prefix: [providerPath, journal, freshId, mode], cwd: project,
    }));
  };
  const deps = {
    cli: { turn: resolveProvider },
    handoff: { probe: async () => ({ available: true, authentication: 'authenticated' }) },
  };
  let db = openHubDb(dbPath);
  t.after(() => db.close());
  const invoke = (input, access = 'cli') => runSessionClient(db, input, access, deps);
  const startTurn = (input, operator=false) => runCliSession(db, input, {...deps.cli,operator});
  return {
    origin, workerTurn, invoke, startTurn,
    drain: () => drainSessionReturns(db,deps.cli),
    approve: approvalId => decideApprovalRequest(db,{approvalId,decision:'approve',decidedBy:'test'}),
    addSibling: () => startTurn({
      action: 'create', provider: origin.provider, runtime: origin.runtime, project_dir: origin.project_dir,
      request_id: 'test-sibling-start', prompt: siblingPrompt,
    }),
    pruneEvents: () => db.exec('DELETE FROM events'),
    restart() {
      db.close();
      db = openHubDb(dbPath);
    },
    calls: () => readFileSync(journal, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    completedEvents: taskId => db.prepare("SELECT count(*) AS n FROM events WHERE task_id=? AND event_type='task.completed'").get(taskId).n,
    countReturnTurns: () => db.prepare('SELECT count(*) AS n FROM tasks WHERE session_id = ?').get(origin.session_id).n - 1,
  };
}

async function startOrigin({ origin, startTurn }) {
  const { session_id: originId, ...originScope } = origin;
  const created = await startTurn({
    ...originScope, action: 'create', request_id: 'test-origin-start', prompt: 'Start original originating conversation',
  });
  assert.equal(created.session.session_id, originId);
}

async function prepareReturn(fixture, bindAtDispatch) {
  const { origin, workerTurn, invoke, startTurn } = fixture;
  await startOrigin(fixture);
  const workerInput = bindAtDispatch ? { ...workerTurn, return_to: origin } : workerTurn;
  const worker = await startTurn(workerInput, bindAtDispatch);
  assert.equal(worker.result, workResult);
  const key = { ...origin, task_id: worker.session.task_id };
  if (bindAtDispatch) return { key, workerInput };
  const attached = await invoke({ ...key, action: 'attach-return' });
  assert.equal(attached.ok, true);
  assert.equal(attached.return.task_id, worker.session.task_id);
  return { key, workerInput };
}

test('an explicitly bound automatic return catches up after restart before any receiver was launched', async t => {
  const fixture = testFixture(t);
  await prepareReturn(fixture, true);
  assert.equal(fixture.calls().length, 2);
  fixture.restart();
  await Promise.all([fixture.drain(), fixture.drain()]);
  fixture.restart();
  await fixture.drain();
  const received = await fixture.invoke({...fixture.origin,action:'returns'},'query');
  assert.deepEqual(received.returns.map(item => item.state), ['delivered']);
  assert.deepEqual(fixture.calls().map(row => [row.sessionId,row.resumed]), [
    ['origin-fixture',false], ['worker-fixture',false], ['origin-fixture',true],
  ]);
  assert.equal(fixture.countReturnTurns(), 1);
});

test('only a proven pre-send failure can retry the same return receipt', async t => {
  const fixture = testFixture(t,'presend');
  const {key}=await prepareReturn(fixture,true);
  const input={...key,action:'receive-return'};
  await assert.rejects(fixture.invoke(input),{code:'CLI_SPAWN_FAILED'});
  fixture.restart();
  const failed=await fixture.invoke(input);
  assert.equal(failed.return.retryable_before_send,true);
  assert.equal(fixture.calls().length,2);
  await assert.rejects(fixture.invoke({...input,retry_before_send:true},'dispatch'),{code:'OPERATOR_AUTHORITY_REQUIRED'});
  await fixture.invoke({...fixture.origin,action:'resume',request_id:'later-original-turn',prompt:'Continue independently'});
  const recovered=await fixture.invoke({...input,retry_before_send:true});
  assert.equal(recovered.return.state,'delivered');
  assert.equal(recovered.session.task_id,failed.session.task_id);
  await assert.rejects(fixture.invoke({...input,retry_before_send:true}),{code:'SESSION_NOT_RETRYABLE'});
  assert.equal(fixture.calls().length,4);
  assert.equal(fixture.completedEvents(recovered.session.task_id),1);
  const latest=await fixture.invoke({...fixture.origin,action:'get'});
  assert.equal(latest.session.task_id,recovered.session.task_id);
});

test('retry of an approval-bound return reuses the exact approval', async t => {
  const fixture=testFixture(t,'presend');
  const {key}=await prepareReturn(fixture);
  const input={...key,action:'receive-return'};
  let approvalId;
  await assert.rejects(fixture.invoke(input,'dispatch'),error=>{
    approvalId=error.approval?.approval_id;
    return error.code==='APPROVAL_REQUIRED' && Boolean(approvalId);
  });
  fixture.approve(approvalId);
  await assert.rejects(fixture.invoke({...input,approval_id:approvalId},'dispatch'),{code:'CLI_SPAWN_FAILED'});
  fixture.restart();
  const failed=await fixture.invoke(input);
  await assert.rejects(fixture.invoke({...input,retry_before_send:true}),{code:'SESSION_NOT_RETRYABLE'});
  const received=await fixture.invoke({...input,retry_before_send:true,approval_id:approvalId});
  assert.equal(received.session.task_id,failed.session.task_id);
  assert.equal(received.return.state,'delivered');
  assert.equal(fixture.calls().length,3);
});

function post(server, action) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(action);
    const req = request({
      host: '127.0.0.1', port: server.address().port, path: '/return', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      res.setEncoding('utf8');
      let buffer = '';
      res.on('data', chunk => { buffer += chunk; });
      res.once('error', reject);
      res.once('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buffer) }); }
        catch (error) { reject(error); }
      });
    });
    req.once('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Timed out waiting for response')));
    req.end(body);
  });
}

async function openListener(invoke, onCommitted = () => false) {
  const server = createServer(async (req, res) => {
    const parts = [];
    try {
      for await (const chunk of req) parts.push(chunk);
      const result = await invoke(JSON.parse(Buffer.concat(parts).toString('utf8')));
      if (onCommitted(result)) return res.destroy();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: error.code, error: error.message }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function closeListener(server) {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

test('the same completed worker result survives a dropped HTTP response and SQLite restart', async t => {
  const fixture = testFixture(t);
  const { key, workerInput } = await prepareReturn(fixture, true);
  fixture.pruneEvents();
  fixture.restart();
  const input = { ...key, action: 'receive-return' };
  const committed = Promise.withResolvers();
  const server = await openListener(fixture.invoke, result => {
    committed.resolve(result);
    return true;
  });
  t.after(() => closeListener(server));

  await assert.rejects(post(server, input), { code: 'ECONNRESET' });
  const first = await committed.promise;
  assert.equal(first.ok, true);
  assert.equal(first.action, 'receive-return');
  assert.equal(first.session.session_id, key.session_id);
  assert.ok(first.session.task_id);
  await closeListener(server);
  fixture.restart();

  const listed = await fixture.invoke({ ...fixture.origin, action: 'returns' }, 'query');
  assert.deepEqual(listed.returns.map(item => [item.task_id, item.delivery_request_id]), [
    [key.task_id, first.request_id],
  ]);
  const reconnected = await openListener(fixture.invoke);
  t.after(() => closeListener(reconnected));
  const retries = await Promise.all([post(reconnected, input), post(reconnected, input)]);
  for (const replay of retries) {
    assert.equal(replay.status, 200);
    assert.equal(replay.body.ok, true);
    assert.equal(replay.body.request_id, first.request_id);
    assert.equal(replay.body.session.task_id, first.session.task_id);
    assert.equal(replay.body.session.session_id, key.session_id);
  }

  assert.equal((await fixture.invoke(workerInput)).result, workResult);
  const calls = fixture.calls();
  assert.deepEqual(calls.map(row => [row.sessionId, row.resumed]), [
    ['origin-fixture', false], ['worker-fixture', false], ['origin-fixture', true],
  ]);
  assert.ok(calls[2].prompt.includes(workResult));
  assert.equal(fixture.countReturnTurns(), 1);
});

test('a different session cannot receive the result and an uncertain native delivery is never resent', async t => {
  const fixture = testFixture(t, 'unknown');
  const { key, workerInput } = await prepareReturn(fixture);
  const sibling = await fixture.addSibling();
  const input = { ...key, action: 'receive-return' };
  const server = await openListener(fixture.invoke);
  t.after(() => closeListener(server));

  const wrong = await post(server, { ...input, session_id: sibling.session.session_id });
  assert.equal(wrong.body.code, 'UNKNOWN_RETURN_SOURCE');
  assert.equal(wrong.body.ok ?? false, false);
  assert.equal(JSON.stringify(wrong.body).includes(workResult), false);
  assert.equal(fixture.calls().length, 3);

  const siblingReturns = await fixture.invoke({ ...fixture.origin, session_id: sibling.session.session_id, action: 'returns' }, 'query');
  assert.deepEqual(siblingReturns.returns, []);

  const first = await post(server, input);
  assert.equal(first.body.code, 'CLI_EXIT_FAILED');
  await closeListener(server);
  fixture.restart();

  const reconnected = await openListener(fixture.invoke);
  t.after(() => closeListener(reconnected));
  for (let attempt = 0; attempt < 2; attempt++) {
    const replay = await post(reconnected, input);
    assert.equal(replay.body.ok, false);
    assert.equal(replay.body.return.state, 'uncertain');
    assert.equal(replay.body.session.error_code, 'CLI_EXIT_FAILED');
  }
  await assert.rejects(fixture.invoke({...input,retry_before_send:true}),{code:'SESSION_NOT_RETRYABLE'});
  const calls = fixture.calls();
  assert.deepEqual(calls.map(row => [row.sessionId, row.disposition]), [
    ['origin-fixture', 'complete'], ['worker-fixture', 'complete'], ['sibling-fixture', 'complete'], ['origin-fixture', 'unknown'],
  ]);
  assert.equal(fixture.countReturnTurns(), 1);
  assert.equal((await fixture.invoke(workerInput)).result, workResult);
  assert.equal(fixture.calls().length, 4);
});

test('retrying a lost handoff acknowledgement never dispatches the worker or the automatic return again', async t => {
  const fixture = testFixture(t);
  await startOrigin(fixture);
  const input = { ...fixture.workerTurn, action: 'handoff', return_to: fixture.origin };
  const committed = Promise.withResolvers();
  const server = await openListener(fixture.invoke, result => {
    committed.resolve(result);
    return true;
  });
  t.after(() => closeListener(server));

  await assert.rejects(post(server, input), { code: 'ECONNRESET' });
  const original = await committed.promise;
  assert.equal(original.ok, true);
  assert.equal(original.return.state, 'delivered');
  await closeListener(server);
  fixture.restart();

  const replay = await fixture.invoke(input);
  assert.equal(replay.session.task_id, original.session.task_id);
  assert.deepEqual(replay.return, original.return);
  assert.deepEqual(fixture.calls().map(row => [row.sessionId, row.resumed]), [
    ['origin-fixture', false], ['worker-fixture', false], ['origin-fixture', true],
  ]);
  assert.equal(fixture.countReturnTurns(), 1);
});
