import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'collabhub-return-wire-'));
process.env.COLLAB_HUB_APP_ROOT = join(root, 'runtime');
process.env.COLLAB_HUB_WORKSPACE_ROOT = root;
process.env.COLLAB_HUB_POLICY_PATH = join(root, 'policy.json');
process.env.COLLAB_HUB_DB_PATH = join(root, 'hub.db');
const { openHubDb } = await import('../src/db.mjs');
const { runCliSession } = await import('../src/cli-sessions.mjs');
const { handleMcpJsonRpcMessage } = await import('../src/mcp-server.mjs');
after(() => rmSync(root, { recursive: true, force: true }));

const cli = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
const runSession = (...args) => spawnSync(process.execPath, [cli, 'session', ...args], { encoding: 'utf8', env: process.env });
function session(...args) {
  const run = runSession(...args);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('the original result survives CLI and MCP lookup without writing telemetry or launching a provider', async t => {
  const projectDir = join(root, 'project');
  mkdirSync(projectDir);
  const db = openHubDb();
  t.after(() => db.close());
  const createFixtureTurn = (id, result) => runCliSession(db, {
    action: 'create', provider: 'codex', project_dir: projectDir,
    runtime: 'native', request_id: id, prompt: `Start ${id}`,
  }, {
    turn: async (_config, { onId }) => {
      onId(id);
      return { session_id: id, text: result };
    },
  });
  const origin = await createFixtureTurn('wire-origin', 'Origin ready');
  const source = await createFixtureTurn('wire-source', 'The worker result');
  const sourceId = source.session.task_id;
  const changedReplay = runSession('handoff', '--provider', 'codex', '--dir', projectDir,
    '--request-id', source.request_id, '--prompt', 'Start wire-source',
    '--return-provider', 'codex', '--return-dir', projectDir, '--return-runtime', 'native',
    '--return-session-id', origin.session.session_id);
  assert.equal(changedReplay.status, 1, changedReplay.stdout);
  assert.equal(JSON.parse(changedReplay.stderr).code, 'SESSION_REQUEST_CONFLICT');

  const flags = [
    '--provider', 'codex', '--dir', projectDir, '--runtime', 'native',
    '--session-id', origin.session.session_id, '--task-id', sourceId,
  ];
  assert.equal(session('attach-return', ...flags).return.task_id, sourceId);
  const cliListing = session('returns', ...flags);
  assert.equal(cliListing.returns.length, 1);
  assert.equal(cliListing.returns[0].task_id, sourceId);

  const args = {
    session_action: 'returns', member: 'codex', project_dir: projectDir,
    runtime: 'native', session_id: origin.session.session_id, task_id: sourceId,
  };
  const totalChanges = () => db.prepare('SELECT total_changes() AS n').get().n;
  const options = { transport: 'http', sessionState: { detectedHostMember: 'codex', detectedClientName: 'test' } };
  const calls = [
    { name: 'collab_dispatch', arguments: args },
    { name: 'collab_mcp_call_tool', arguments: { server_id: 'collab-hub', tool_name: 'collab_dispatch', arguments: args } },
  ];
  const before = totalChanges();
  for (const [id, params] of calls.entries()) {
    const reply = await handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', id, method: 'tools/call', params }, options);
    assert.equal(reply.result?.isError, undefined, JSON.stringify(reply));
    assert.deepEqual(reply.result.structuredContent, cliListing);
  }
  assert.equal(totalChanges(), before);

  const receive = await handleMcpJsonRpcMessage(db, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'collab_dispatch', arguments: { ...args, session_action: 'receive-return' } },
  }, options);
  assert.equal(receive.result?.isError, true, JSON.stringify(receive));
  assert.equal(receive.result.structuredContent.code, 'APPROVAL_REQUIRED');
  assert.equal(receive.result.structuredContent.request_id, cliListing.returns[0].delivery_request_id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
});
