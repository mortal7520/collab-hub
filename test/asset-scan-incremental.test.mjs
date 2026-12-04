import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { linkAssets, scanProjectAssets, upsertAsset } from '../src/dual-graph.mjs';
import { registerCapability } from '../src/kernel/capability-bus.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-scan-'));
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const dbPath = path.join(root, 'index.db');
  const db = openHubDb(dbPath);
  t.after(() => {db.close(); fs.rmSync(root,{recursive:true,force:true});});
  const scan = (maxFiles = 200) => scanProjectAssets(db, {projectDir:dir, project:'repo', workspaceRoot:root, maxFiles});
  const exportsAt = file => JSON.parse(db.prepare('SELECT meta_json FROM asset_nodes WHERE ref_path=?').get(file).meta_json).exports;
  return {dir, db, dbPath, scan, exportsAt};
}

test('repeated scans observe limited inventories, same-size edits, and independent edge ownership', t => {
  const {dir, db, dbPath, scan, exportsAt} = fixture(t);
  const file = path.join(dir, 'entry.js');
  const sameName = path.join(dir, 'child', 'entry.js');
  fs.mkdirSync(path.dirname(sameName));
  fs.writeFileSync(file, 'export const alpha=1;');
  fs.writeFileSync(sameName, 'export const alpha=1;');
  const scratch = fs.mkdtempSync(path.join(dir, '.collabhub-tmp-'));
  fs.writeFileSync(path.join(scratch, 'generated.ts'), 'export const temporary = true;');
  const first = scan();
  assert.equal(first.scanned_files, 2);
  const counts = [first.assets_upserted,first.edges_upserted,first.import_edges_linked];
  const originalMtime = fs.statSync(file).mtime;
  execFileSync(process.execPath, ['--input-type=module','-e',`
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const [file,stamp,dbPath]=process.argv.slice(1);
    fs.writeFileSync(file,'export const bravo=2;');
    fs.utimesSync(file,new Date(stamp),new Date(stamp));
    const writer=new DatabaseSync(dbPath);
    writer.prepare("UPDATE asset_edges SET meta_json=? WHERE relation='contains'").run('{"note":"manually maintained"}');
    writer.close();
  `,file,originalMtime.toISOString(),dbPath]);
  assert.equal(scan(1).scanned_files, 1);
  assert.deepEqual(exportsAt('entry.js'), ['bravo']);
  assert.deepEqual(exportsAt('child/entry.js'), ['alpha']);
  db.exec('BEGIN');
  fs.writeFileSync(file,'export const delta=3;');
  scan();
  assert.deepEqual(exportsAt('entry.js'), ['delta']);
  db.exec('ROLLBACK');
  assert.deepEqual(exportsAt('entry.js'), ['bravo']);
  const after = scan();
  assert.deepEqual([after.assets_upserted,after.edges_upserted,after.import_edges_linked],counts);
  assert.deepEqual(exportsAt('entry.js'), ['delta']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM asset_edges WHERE json_extract(meta_json,'$.note')='manually maintained'").get().n, 2);
});

test('provider extraction and specifier resolution still run on unchanged input', t => {
  const {dir, db, scan} = fixture(t);
  fs.writeFileSync(path.join(dir,'main.py'), 'pass\n');
  fs.writeFileSync(path.join(dir,'one.js'), 'export const one=1;\n');
  fs.writeFileSync(path.join(dir,'two.js'), 'export const two=2;\n');
  scan();
  let target = 'one.js';
  let extractions = 0;
  registerCapability('code-graph:extract-polyglot','code-graph', () => {
    extractions++;
    return {specifiers:['./' + target]};
  });
  const targetOf = () => db.prepare(`SELECT t.ref_path FROM asset_edges e
    JOIN asset_nodes s ON s.asset_id=e.from_asset_id JOIN asset_nodes t ON t.asset_id=e.to_asset_id
    WHERE s.ref_path='main.py' AND e.relation='depends_on'`).get().ref_path;
  scan();
  assert.equal(targetOf(),'one.js');
  target = 'two.js';
  scan();
  assert.equal(targetOf(),'two.js');
  assert.equal(extractions,2);
});

test('previously indexed turn files cannot become import targets', t => {
  const {dir, db, scan} = fixture(t);
  const scratch = '.collabhub-tmp-abc';
  fs.mkdirSync(path.join(dir, scratch));
  fs.writeFileSync(path.join(dir, scratch, 'dep.js'), 'export const value = 1;');
  fs.writeFileSync(path.join(dir, 'app.js'), `import {value} from './${scratch}/dep.js';`);
  const add = refPath => upsertAsset(db, {project:'repo', kind:'module', name:path.basename(refPath), refPath});
  const entry = add('app.js'), stale = add(scratch + '/dep.js');
  linkAssets(db, {fromAssetId:entry.asset_id, toAssetId:stale.asset_id, relation:'depends_on', meta:{scanner_owned:true}});
  linkAssets(db, {fromAssetId:entry.asset_id, toAssetId:stale.asset_id, relation:'verifies', meta:{note:'manual'}});
  const result = scan();
  assert.equal(result.import_edges_linked, 0);
  assert.deepEqual(db.prepare('SELECT relation FROM asset_edges WHERE to_asset_id=?').all(stale.asset_id)
    .map(edge => edge.relation), ['verifies']);
});
