import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cachedGraphQuery } from '../src/graph-query-cache.mjs';
import { DatabaseSync, constants } from 'node:sqlite';
import { openHubDb, openHubDbReadOnly } from '../src/db.mjs';
import { analyzeArchitectureHealth, computeBlastRadius, linkAssets, upsertAsset } from '../src/dual-graph.mjs';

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
