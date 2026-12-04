import assert from 'node:assert/strict';
import test from 'node:test';
import { handleV6Routes } from '../src/routes-v6.mjs';

async function route(method, resource, readBoundedJson) {
  const replies = [];
  const handled = await handleV6Routes({method, headers:{}}, {}, new URL(resource, 'http://localhost'), null, {}, {
    sendJson: (_, status, payload) => replies.push({status, payload}),
    readBoundedJson,
  });
  return {handled, replies};
}

test('v6 reads command bodies only after matching method and path, with the original limit', async () => {
  const limitError = Object.assign(new Error('body over limit'), {statusCode:413});
  for (const [resource, expectedLimit] of [
    ['/api/v6/governance/tier', undefined],
    ['/api/v6/fleet/heartbeat-batch', 2 * 1024 * 1024],
    ['/api/v6/escalations/ingest', 2 * 1024 * 1024],
  ]) {
    let reads = 0;
    const read = (_request, limit) => {
      reads++;
      assert.equal(limit, expectedLimit);
      throw limitError;
    };
    assert.deepEqual(await route('GET', resource, read), {handled:false, replies:[]});
    assert.deepEqual(await route('POST', resource + '/', read), {handled:false, replies:[]});
    await assert.rejects(route('POST', resource, read), error => error === limitError);
    assert.equal(reads, 1);
  }
});

test('v6 caps batch operations and preserves the public error fields', async () => {
  for (const [resource, kind] of [
    ['/api/v6/fleet/heartbeat-batch', 'Heartbeat'],
    ['/api/v6/escalations/ingest', 'Escalation'],
  ]) {
    const {replies} = await route('POST', resource, () => Array(3001).fill({}));
    assert.deepEqual(replies, [{status:400, payload:{
      error:`${kind} batch size (3001) exceeds maximum of 3000.`,
      code:'BATCH_LIMIT_EXCEEDED', cap:3000,
    }}]);
  }
});
