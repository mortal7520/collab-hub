import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cachedGraphQuery } from '../src/graph-query-cache.mjs';
import { DatabaseSync, constants } from 'node:sqlite';
import { openHubDb, openHubDbReadOnly } from '../src/db.mjs';
import { analyzeArchitectureHealth, computeBlastRadius, linkAssets, rankAssetsPageRank, upsertAsset } from '../src/dual-graph.mjs';

test('graph queries isolate results, readers, transactions and concurrent commits', t => {
  const root = mkdtempSync(join(tmpdir(), 'hub-graph-cache-'));
  const file = join(root, 'graph.db');
  const db = openHubDb(file);
  const writer = new DatabaseSync(file);
  const reader = openHubDbReadOnly(file);
  t.after(() => { reader.close(); writer.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const project = 'graph';
  const add = name => upsertAsset(db, { project, name, refPath: name, kind: 'module', meta: { path: [name] } });
  const start = add('shared.mjs');
  const caller = add('caller.mjs');
  linkAssets(db, { fromAssetId: caller.asset_id, toAssetId: start.asset_id, relation: 'depends_on' });
  const blast = (handle = db) => computeBlastRadius(handle, { project, targetAssets: [start.asset_id] });
  const first = blast();
  first.targets[0].meta.path.push('changed');
  first.direct_dependents.pop();
  assert.deepEqual(blast().targets[0].meta.path, ['shared.mjs']);
  assert.equal(blast().direct_dependents.length, 1);
  const active = db.prepare('UPDATE asset_nodes SET name = ? WHERE asset_id = ? RETURNING asset_id').iterate('inside', start.asset_id);
  assert.equal(active.next().done, false);
  assert.equal(db.isTransaction, false);
  assert.equal(blast().targets[0].name, 'inside');
  active.return();
  assert.equal(blast().targets[0].name, 'inside');
  assert.equal(blast(reader).direct_dependents.length, 1);
  db.exec('BEGIN');
  db.exec('DELETE FROM asset_edges');
  assert.equal(blast().direct_dependents.length, 0);
  assert.equal(blast(reader).direct_dependents.length, 1);
  db.exec('ROLLBACK');
  assert.equal(blast().direct_dependents.length, 1);
  writer.exec('DELETE FROM asset_edges');
  assert.equal(blast().direct_dependents.length, 0);
  assert.equal(blast(reader).direct_dependents.length, 0);
  db.exec('CREATE TEMP TABLE asset_edges AS SELECT * FROM main.asset_edges WHERE 0');
  linkAssets(writer, { fromAssetId: caller.asset_id, toAssetId: start.asset_id, relation: 'depends_on' });
  assert.equal(blast().direct_dependents.length, 0);
  db.exec('DROP TABLE temp.asset_edges');
  assert.equal(blast().direct_dependents.length, 1);
  db.setAuthorizer((op, table) => op === constants.SQLITE_READ && table === 'asset_nodes' ? constants.SQLITE_DENY : constants.SQLITE_OK);
  assert.throws(() => blast(), /prohibited|authorized/i);
  db.setAuthorizer(null);
  const health = () => analyzeArchitectureHealth(reader, { project });
  assert.equal(health().circular_count, 0);
  linkAssets(writer, { fromAssetId: start.asset_id, toAssetId: caller.asset_id, relation: 'depends_on' });
  assert.equal(health().circular_count, 1);
});

test('a write between graph SELECTs cannot populate the cache with a stale result', t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const project = 'during';
  const asset = upsertAsset(db, { project, kind: 'module', name: 'before', refPath: 'x' });
  const prepare = db.prepare.bind(db);
  let changed = false;
  db.prepare = sql => {
    if (!changed && sql.startsWith('SELECT e.from_asset_id, e.to_asset_id, e.relation FROM asset_edges')) {
      changed = true;
      prepare('UPDATE asset_nodes SET name = ? WHERE asset_id = ?').run('after', asset.asset_id);
    }
    return prepare(sql);
  };
  const query = () => computeBlastRadius(db, { project, targetAssets: [asset.asset_id] });
  assert.equal(query().targets[0].name, 'before');
  assert.equal(query().targets[0].name, 'after');
});

test('different analysis targets share the topology without leaking cached metadata', t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const project = 'shared-topology';
  const first = upsertAsset(db, { project, kind: 'endpoint', name: 'Endpoint', refPath: 'src/api.mjs',
    meta: { exports: [{ name: 'lookup' }] } });
  const second = upsertAsset(db, { project, kind: 'module', name: 'Worker', refPath: 'pkg/worker.mjs' });
  linkAssets(db, { fromAssetId: second.asset_id, toAssetId: first.asset_id, relation: 'depends_on' });
  const original = db.prepare.bind(db);
  let edgeReads = 0;
  db.prepare = sql => {
    if (sql.startsWith('SELECT e.from_asset_id, e.to_asset_id, e.relation FROM asset_edges')) edgeReads++;
    return original(sql);
  };
  const blast = (query) => computeBlastRadius(db, { project, targetAssets: [query] });
  const exposed = blast('src/API.mjs');
  assert.strictEqual(exposed.targets[0], exposed.affected_endpoints[0]);
  exposed.targets[0].meta.exports[0].name = 'changed';
  assert.equal(blast('api.mjs').targets[0].meta.exports[0].name, 'lookup');
  const ranked = rankAssetsPageRank(db, { project, focusAssets: [first.asset_id] });
  ranked.assets.find(row => row.asset_id === first.asset_id).exports[0].name = 'changed again';
  assert.equal(blast('Endpoint').targets[0].meta.exports[0].name, 'lookup');
  assert.equal(blast('worker.mjs').targets[0].asset_id, second.asset_id);
  assert.equal(edgeReads, 1);
  db.prepare('DELETE FROM asset_edges').run();
  assert.equal(blast('./src/api.mjs').direct_dependents.length, 0);
  assert.equal(edgeReads, 2);
});


test('graph snapshots preserve aliases and user-defined property names across independent reads', t => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  let calls = 0;
  const read = () => cachedGraphQuery(db, 'aliases', () => {
    calls++;
    const asset = JSON.parse('{"__proto__":{"name":"original"}}');
    return { targets: [asset], related: asset };
  });
  const first = read();
  first.related.__proto__.name = 'changed';
  first.targets.push({});
  const next = read();
  assert.equal(calls, 1);
  assert.equal(next.targets.length, 1);
  assert.equal(next.targets[0], next.related);
  assert.equal(next.related.__proto__.name, 'original');
  assert.equal(Object.getPrototypeOf(next.related), Object.prototype);
  assert.notEqual(next.related, read().related);
});

test('PageRank isolates options and observes coverage commits and rollbacks', t => {
  const root = mkdtempSync(join(tmpdir(), 'hub-rank-cache-'));
  const dbFile = join(root, 'graph.db');
  const db = openHubDb(dbFile);
  const reader = openHubDbReadOnly(dbFile);
  t.after(() => { reader.close(); db.close(); rmSync(root, {recursive:true,force:true}); });
  const project = 'rank';
  const a = upsertAsset(db, {project, kind:'module', name:'a', meta:{exports:['a']}});
  const b = upsertAsset(db, {project, kind:'module', name:'b', meta:{exports:['b']}});
  const rank = (handle, focus) => rankAssetsPageRank(handle, {project, focusAssets:[focus], limit:1});
  const initial = rank(reader, a.asset_id);
  assert.equal(initial.assets[0].asset_id, a.asset_id);
  initial.assets[0].exports.push('mutated');
  assert.deepEqual(rank(reader, a.asset_id).assets[0].exports, ['a']);
  assert.equal(rank(reader, b.asset_id).assets[0].asset_id, b.asset_id);
  db.exec('BEGIN');
  db.prepare(`INSERT INTO evidence_receipts
    (receipt_id,project,asset_id,kind,summary,payload_sha256,payload_text,created_at)
    VALUES ('rank-receipt', ?, ?, 'command_output', 'verified', 'digest', 'output', '2026-01-01')`).run(project, a.asset_id);
  assert.equal(rank(db, a.asset_id).assets[0].coverage_status, 'covered');
  assert.equal(rank(reader, a.asset_id).assets[0].coverage_status, 'unexplored');
  db.exec('COMMIT');
  assert.equal(rank(reader, a.asset_id).assets[0].coverage_status, 'covered');
  db.exec("BEGIN; DELETE FROM evidence_receipts WHERE receipt_id='rank-receipt'");
  assert.equal(rank(db, a.asset_id).assets[0].coverage_status, 'unexplored');
  db.exec('ROLLBACK');
  assert.equal(rank(db, a.asset_id).assets[0].coverage_status, 'covered');
});
