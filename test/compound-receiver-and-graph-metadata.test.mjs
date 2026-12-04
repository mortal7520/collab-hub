import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { scanProjectAssets, upsertAsset } from '../src/dual-graph.mjs';
import { semanticThreeWayMerge } from '../src/packs/semantic-merge/index.mjs';

test('merged compound member reads account for getter dependencies of receiver alternatives', async () => {
  const base = 'const holder = { get p() { return 1; } };\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  const evaluate = async (code) => (await import('data:text/javascript,' + encodeURIComponent(code))).opt;
  const merge = (theirs) => semanticThreeWayMerge({
    base_text: base, ours_text: ours, theirs_text: theirs, file_path: 'sample.mjs',
  });
  assert.equal(await evaluate(ours), 2);
  for (const receiver of ['(holder || {}).p', '((holder ?? {}))?.p', '(false ? {} : holder).p']) {
    const theirs = base.replace('opt = 2', 'opt = ' + receiver);
    assert.equal(await evaluate(theirs), 1);
    const result = merge(theirs);
    assert.equal(result.clean, false);
    assert.deepEqual(result.conflicts, [{ entity: 'opt', reason: 'self_tdz_initialization' }]);
  }
  const passive = merge(base.replace('opt = 2', 'opt = holder === undefined'));
  assert.equal(passive.clean, true);
  assert.equal(await evaluate(passive.merged_text), false);
});

test('legacy path migration requires complete sibling directory metadata', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-path-inspection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const projectDir = path.join(root, 'project');
  const prefix = 'a'.repeat(150) + '/' + 'b'.repeat(150) + '/' + 'c'.repeat(18);
  assert.equal(prefix.length,320);
  const visible = prefix + '_visible/file.mjs';
  const hidden = prefix + '_hidden/file.mjs';
  for (const file of [visible,hidden]) {
    const target = path.join(projectDir,file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target,'export const value = 1;');
  }

  for (const stage of ['lstat','realpath']) {
    const legacy = upsertAsset(db,{project:stage,name:'legacy',kind:'module',refPath:prefix});
    const object = stage === 'lstat' ? fs : fs.realpathSync;
    const method = stage === 'lstat' ? 'lstatSync' : 'native';
    const original = object[method];
    const hiddenDir = fs.realpathSync.native(path.dirname(path.join(projectDir,hidden)));
    let failures = 0;
    const mock = t.mock.method(object,method,function (name,...args) {
      if (path.resolve(String(name)) === hiddenDir) {
        failures++;
        throw Object.assign(new Error('directory metadata unavailable'), {code:'EIO'});
      }
      return original.call(this,name,...args);
    });
    try {
      scanProjectAssets(db,{project:stage,projectDir,workspaceRoot:root});
    } finally {
      mock.mock.restore();
    }
    assert.ok(failures);
    const query = db.prepare('SELECT asset_id FROM asset_nodes WHERE project = ? AND ref_path = ?');
    assert.equal(query.get(stage,prefix)?.asset_id,legacy.asset_id);
    assert.ok(query.get(stage,visible));
    assert.notEqual(query.get(stage,visible).asset_id,legacy.asset_id);
  }

  fs.unlinkSync(path.join(projectDir,hidden));
  const legacy = upsertAsset(db,{project:'complete',kind:'module',name:'legacy',refPath:prefix});
  scanProjectAssets(db,{project:'complete',projectDir,workspaceRoot:root});
  assert.equal(db.prepare('SELECT ref_path FROM asset_nodes WHERE asset_id=?').get(legacy.asset_id).ref_path,visible);
});
