import assert from 'node:assert/strict';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { handleMcpJsonRpcMessage } from '../src/mcp-server.mjs';

test('MCP trigger operations accept the HTTP ID alias and explain a missing action', async t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  let id = 0;
  async function call(arguments_) {
    const reply = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name: 'collab_triggers', arguments: arguments_ },
    }, { profile: 'full' });
    return reply.result;
  }
  const missing = await call({ action: 'save', name: 'fixture' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /trigger_action is required/);
  const saved = await call({ action: 'save', name: 'fixture', kind: 'manual', trigger_id: 'fixture', trigger_action: 'prune_artifacts' });
  assert.equal(saved.structuredContent.trigger.trigger_id, 'fixture');
  const ran = await call({ action: 'run', id: 'fixture' });
  assert.equal(Boolean(ran.isError), false, JSON.stringify(ran));
  const deleted = await call({ action: 'delete', id: 'fixture' });
  assert.deepEqual(deleted.structuredContent, { deleted: true, trigger_id: 'fixture' });
});
