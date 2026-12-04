import assert from 'node:assert/strict';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { handleV3Routes } from '../src/routes-v3.mjs';

test('HTTP graph endpoints keep their own aliases while MCP accepts exact action names', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  async function post(endpoint, body) {
    let reply;
    await handleV3Routes({ method: 'POST' }, {}, new URL(endpoint, 'http://localhost'), db, {}, {
      readBoundedJson: async () => body,
      sendJson: (_res, status, data) => { reply = { status, data }; },
    });
    return reply;
  }

  const node = await post('/api/graph/nodes', {
    action: 'upsert_asset', mission_id: 'm', node_id: 'sample', title: 'Sample', kind: 'intent',
  });
  assert.equal(node.status, 200);
  assert.equal(node.data.node.node_id, 'sample');
  const asset = await post('/api/graph/assets', { action: 'constructor', kind: 'module', name: 'sample' });
  assert.ok(asset.data.asset.asset_id);
  for (const action of ['constructor', ['coverage'], ' upsert_node ']) {
    await assert.rejects(handleToolCall(db, 'collab_graph', { action }), /Unsupported collab_graph action/);
  }

  const force = { action: 'complete_intent', node_id: 'sample', force: 'true' };
  const denied = await post('/api/graph/nodes', force);
  assert.equal(denied.status, 400);
  assert.equal(denied.data.error, 'force must be a strict boolean');
  await assert.rejects(handleToolCall(db, 'collab_graph', force), /force must be a strict boolean/);
});
