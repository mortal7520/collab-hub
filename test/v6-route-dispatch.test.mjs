import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { scanProjectAssets } from '../src/dual-graph.mjs';
import { handleV6Routes } from '../src/routes-v6.mjs';

test('each v6 JSON route is an indexed endpoint and accepts its registered method', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'v6-route-graph-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.copyFileSync(new URL('../src/routes-v6.mjs', import.meta.url), path.join(root,'routes-v6.mjs'));
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  scanProjectAssets(db, {projectDir:root, workspaceRoot:root});
  const endpoints = new Set(db.prepare("SELECT ref_path FROM asset_nodes WHERE kind='endpoint'").all().map(r => r.ref_path));
  const queries = [
    'governance/overview','escalations','institutions','institutions/rot-audit','fleet/overview',
    'fleet/workers','arena','war-rooms','routines','microapps','finops/cache-flamegraph',
  ];
  const commands = [
    'governance/charter','governance/tier','governance/pause','governance/worthiness','governance/taint-check',
    'governance/approval-bind','escalations/ingest','escalations/decide','institutions/compile',
    'institutions/falsify','fleet/worker','fleet/heartbeat-batch','fleet/checkout','fleet/pause',
    'arena/create','arena/candidate','arena/verify','arena/review-round','arena/falsify',
    'war-rooms/create','war-rooms/artifact','routines/save','routines/trigger','microapps/save',
  ];
  for (const [method, resources] of [['GET', queries], ['POST', commands]]) {
    for (const resource of resources) {
      const pathname = '/api/v6/' + resource;
      assert.ok(endpoints.has(pathname), pathname);
      const rejected = await route(method === 'GET' ? 'POST' : 'GET', pathname);
      assert.equal(rejected.handled, false, pathname);
      if (method === 'GET') {
        const accepted = await route('GET', pathname + '?demo=1');
        assert.equal(accepted.replies[0]?.status, 200, pathname);
      } else {
        const sentinel = new Error(pathname);
        await assert.rejects(route('POST', pathname, () => {throw sentinel;}), error => error === sentinel);
      }
    }
  }
});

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
