import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { listAssets } from '../src/dual-graph.mjs';
import { computeModuleStatus, readModuleInventory, reconcileModuleStatus, resolveSlotProvider, statusFromInventory } from '../src/kernel/registry-loader.mjs';
import { computeGraphBlastRadius } from '../src/packs/code-graph/index.mjs';

test('project graph preserves counts and insertion order at the page boundary', (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const node = db.prepare('INSERT INTO asset_nodes(asset_id, project, asset_key, kind, name, ref_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const edge = db.prepare("INSERT INTO asset_edges(edge_id, from_asset_id, to_asset_id, relation, created_at) VALUES (?, ?, ?, 'depends_on', '2026-01-01')");
  for (const [id, project, name] of [['a','One','a'], ['b','One','b'], ['z','One','__proto__'], ['c','Two','c']]) {
    node.run(id, project, id, 'module', name, name, '2026-01-01', '2026-01-01');
  }
  edge.run('second-by-name', 'z', 'a');
  edge.run('first-by-name', 'b', 'a');
  edge.run('cross-project', 'a', 'c');
  const full = listAssets(db, { project: 'ONE', limit: 3, edgeLimit: 2 });
  assert.equal(full.total_assets, 3);
  assert.equal(full.total_edges, 2);
  assert.equal(full.truncated, false);
  const page = listAssets(db, { project: 'one', limit: 2, edgeLimit: 1 });
  assert.equal(page.total_assets, 3);
  assert.equal(page.total_edges, 2);
  assert.equal(page.edges.length, 0);
  assert.ok(page.assets_truncated && page.edges_truncated);
  const first = listAssets(db, { project: 'one', edgeLimit: 1 });
  assert.deepEqual(first.edges.map(e => e.edge_id), ['second-by-name']);
  const blast = computeGraphBlastRadius({ db, project: 'One', target_files: ['__proto__'] });
  assert.equal(blast.hop_map.__proto__, 0);
  assert.equal(blast.edge_count, 2);
  assert.equal(Object.hasOwn(blast.hop_map, 'c'), false);
});

test('module inventory and status use one generation of manifest and overrides', (t) => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-module-inventory-'));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const local = path.join(appRoot, 'local');
  fs.mkdirSync(local);
  const override = path.join(local, 'module-overrides.json');
  fs.writeFileSync(override, JSON.stringify({ modules: { 'code-graph': false }, slots: {} }));
  const reads = [];
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', function (name, ...args) {
    reads.push(String(name));
    return read.call(this, name, ...args);
  });
  const opts = { appRoot, env: {} };
  const inventory = readModuleInventory(opts);
  fs.writeFileSync(override, JSON.stringify({ modules: {}, slots: {} }));
  const previous = statusFromInventory(inventory);
  assert.equal(reads.filter(p => p.endsWith('modules.json')).length, 1);
  assert.equal(reads.filter(p => p === override).length, 1);
  assert.equal(previous.conditions.find(m => m.module_id === 'code-graph').type, 'Detached');
  assert.equal(computeModuleStatus(opts).conditions.find(m => m.module_id === 'code-graph').type, 'Ready');
  assert.throws(() => resolveSlotProvider('constructor', opts), /Unknown capability slot/);
});

test('reconciliation detects a manifest replacement while acquiring output locks', (t) => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-status-generation-'));
  t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', function (name, ...args) {
    const raw = read.call(this, name, ...args);
    if (!String(name).endsWith('modules.json') || ++reads === 1) return raw;
    return Buffer.concat([raw, Buffer.from('\n')]);
  });
  const statusPath = path.join(appRoot, 'status.json');
  const changelogPath = path.join(appRoot, 'events.jsonl');
  assert.throws(() => reconcileModuleStatus({ appRoot, statusPath, changelogPath }), /MODULE_MANIFEST_CHANGED/);
  assert.equal(fs.existsSync(statusPath), false);
  assert.equal(fs.existsSync(changelogPath), false);
  assert.deepEqual(fs.readdirSync(appRoot), []);
});
