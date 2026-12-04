import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { packModulesBundle, verifyModulesBundle } from '../src/kernel/pack-archive.mjs';
import { jcsStringify, sha256Hex } from '../src/kernel/contracts.mjs';

test('archive preserves legacy single-file output and verifies every installed helper', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-bundle-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const relative = 'src/packs/sample/', pack = path.join(root,relative);
  fs.mkdirSync(pack,{recursive:true});
  const source = 'export const value = 1;\n';
  const entry = path.join(pack,'index.mjs');
  fs.writeFileSync(entry,source);
  fs.writeFileSync(path.join(root,'modules.json'),JSON.stringify({
    schema_version:'collabhub-modules/v1',generation:1,capability_slots:{},license_policy:{allowed_spdx:['MIT']},
    modules:[{id:'sample',enabled:true,entrypoint:relative+'index.mjs',verify_cmd:'verify',rollback_cmd:'disable',
      kill_switch:'sample',upstream:{license:'MIT'}}],
  }));
  const bundlePath = path.join(root,'bundle.json'), opts = {repoRoot:root,appRoot:root,env:{}};
  const read = () => JSON.parse(fs.readFileSync(bundlePath,'utf8'));
  const build = () => { packModulesBundle({...opts,outPath:bundlePath}); return read(); };
  const check = (env={}) => verifyModulesBundle({...opts,env,bundlePath});
  fs.writeFileSync(entry, "export {value} from './missing.mjs';\n");
  assert.throws(build, /Missing pack dependency/);
  assert.equal(fs.existsSync(bundlePath), false);
  assert.ok(verifyModulesBundle(opts).hash_mismatches.some(x => x.error === 'missing_import_target'));
  for (const end of ['\r', '\r\n', '\u2028', '\u2029']) {
    fs.writeFileSync(entry, '// pack dependency' + end + "import './missing.mjs';");
    assert.throws(build, /Missing pack dependency/);
  }
  for (const expr of ["import((('./missing.mjs')))", "require( ('./missing.cjs') )"]) {
    fs.writeFileSync(entry, expr);
    assert.throws(build, /Missing pack dependency/);
  }
  const kernelDir = path.join(root, 'src/kernel');
  fs.mkdirSync(kernelDir);
  const kernelHelper = path.join(kernelDir, 'policy.mjs');
  fs.writeFileSync(kernelHelper, source);
  fs.writeFileSync(entry, [
    'const labels = { import(x) { return x }, require(x) { return x } };',
    "labels.import(('./absent.mjs')); labels?.require('./absent.cjs');",
    "export const policy = () => import(('../../kernel/policy.mjs'));",
  ].join('\n'));
  build();
  assert.equal(check().bundle_verified, true);
  fs.unlinkSync(kernelHelper);
  assert.throws(build, /Missing pack dependency/);
  fs.renameSync(pack, path.join(root, 'offline-pack'));
  const offline = check({ COLLAB_HUB_DISABLE_MODULES: 'sample' });
  assert.equal(offline.bundle_verified, false);
  assert.ok(offline.hash_mismatches.some(hit => hit.source === 'bundle' && hit.target === '/src/kernel/policy.mjs'));
  fs.renameSync(path.join(root, 'offline-pack'), pack);
  fs.writeFileSync(entry, source);
  const legacy = build();
  assert.equal(legacy.format,'collabhub-chpack/v1');
  assert.equal(legacy.entries[0].files,undefined);
  assert.equal(check().ok,true);
  assert.equal(check().bundle_verified,true);
  assert.equal(verifyModulesBundle(opts).bundle_verified,false);

  const { bundle_sha256: digest, ...stale } = legacy;
  stale.spec_generation--;
  fs.writeFileSync(bundlePath, JSON.stringify({ ...stale, bundle_sha256: sha256Hex(jcsStringify(stale)) }));
  assert.equal(check().bundle_verified, false);
  assert.ok(check().hash_mismatches.some(hit => hit.error === 'spec_generation_mismatch'));
  build();

  const manifestPath = path.join(root, 'modules.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const cliPath = relative + 'recover.mjs';
  manifest.modules[0].required_files = [cliPath];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(build, /Missing required pack file/);
  assert.equal(check().bundle_verified, false);
  fs.writeFileSync(path.join(root, cliPath), 'export const run = () => 42;\n');
  build();
  assert.equal(check().bundle_verified, true);
  fs.unlinkSync(path.join(root, cliPath));
  delete manifest.modules[0].required_files;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  const nested = path.join(pack,'lib');
  fs.mkdirSync(nested);
  const helper = path.join(nested,'a.mjs'), helperRel = relative+'lib/a.mjs';
  const original = 'export const a=1;\r\n';
  fs.writeFileSync(helper,original);
  fs.writeFileSync(path.join(pack,'b.mjs'),'export const b=2;\n');
  assert.equal(check().ok,false,'old bundle cannot attest added sources');
  fs.writeFileSync(entry,"export {a} from './lib/a.mjs';\n");
  const multi = build(), serialized=fs.readFileSync(bundlePath);
  assert.equal(multi.format,'collabhub-chpack/v2');
  assert.deepEqual(multi.entries[0].files.map(f=>f.path),[relative+'b.mjs',helperRel]);
  assert.equal(multi.entries[0].files[1].sha256,sha256Hex(fs.readFileSync(helper)));
  build();
  assert.deepEqual(fs.readFileSync(bundlePath),serialized);
  assert.equal(check().ok,true);
  fs.writeFileSync(helper,original.replace('\r\n','\n'));
  assert.ok(check().hash_mismatches.some(m=>m.file===helperRel));
  fs.unlinkSync(helper);
  assert.ok(check().hash_mismatches.some(m=>m.file===helperRel));
  assert.ok(check({COLLAB_HUB_DISABLE_MODULES:'sample'}).hash_mismatches.some(m=>m.file===helperRel));
  fs.writeFileSync(helper,'// source line\n'.repeat(401));
  assert.ok(verifyModulesBundle(opts).loc_violations.some(v=>v.file===helperRel));
  fs.writeFileSync(helper,"import '../../another-pack/index.mjs';\n");
  assert.ok(verifyModulesBundle(opts).cross_pack_violations.some(v=>v.target_pack==='another-pack'));
  fs.writeFileSync(helper,original);

  fs.renameSync(pack,path.join(root,'detached'));
  const detached={COLLAB_HUB_DISABLE_MODULES:'sample'};
  assert.equal(check(detached).ok,true);
  const {bundle_sha256, ...changed}=read();
  changed.entries[0].files[1].source='export const a=2;\r\n';
  fs.writeFileSync(bundlePath,JSON.stringify({...changed,bundle_sha256:sha256Hex(jcsStringify(changed))}));
  assert.ok(check(detached).hash_mismatches.some(m=>m.file===helperRel && m.error==='embedded_source_sha_mismatch'));
});

test('pack resolves literal CommonJS paths from the pack inventory and leaves ESM paths exact', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-cjs-pack-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prefix = 'src/packs/sample/';
  const pack = path.join(root, prefix);
  const entry = path.join(pack, 'entry.cjs');
  const bundlePath = path.join(root, 'bundle.json');
  const opts = { repoRoot: root, appRoot: root, env: {} };
  const build = () => packModulesBundle({ ...opts, outPath: bundlePath });
  const verify = (env = {}) => verifyModulesBundle({ ...opts, env, bundlePath });
  function write(file, text) {
    const name = path.join(pack, file);
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
  }
  fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify({
    schema_version: 'collabhub-modules/v1', generation: 1, capability_slots: {}, license_policy: { allowed_spdx: ['MIT'] },
    modules: [{ id: 'sample', enabled: true, entrypoint: prefix + 'entry.cjs', verify_cmd: 'verify',
      rollback_cmd: 'disable', kill_switch: 'sample', upstream: { license: 'MIT' } }],
  }));
  const inertSource = "throw new Error('fixture code was executed');\n";
  const files = {
    'defaults.json': '{}', 'lib.js': inertSource, 'explicit.cjs': inertSource, 'explicit.mjs': inertSource,
    'indexOnly/index.json': '{}', 'indexJs/index.js': inertSource, 'hash#name.json': '{}',
    'chosen/package.json': '{"main":"./cfg/options"}', 'chosen/cfg/options.json': '{}',
    'folder/package.json': '\ufeff{"main":"./lib"}', 'folder/lib/index.js': inertSource,
  };
  for (const [file, text] of Object.entries(files)) write(file, text);
  const cases = {
    './defaults': 'defaults.json', './lib': 'lib.js', './explicit.cjs': 'explicit.cjs', './explicit.mjs': 'explicit.mjs',
    './indexOnly/': 'indexOnly/index.json', './indexJs': 'indexJs/index.js', './hash#name': 'hash#name.json',
    './chosen': 'chosen/cfg/options.json', './folder': 'folder/lib/index.js',
  };
  const nodeRequire = createRequire(entry);
  const windowsSpelling = process.platform === 'win32';
  if (windowsSpelling) {
    write('windows/package.json', JSON.stringify({ main: '.\\cfg\\options' }));
    write('windows/cfg/options.json', '{}');
    Object.assign(cases, {
      '.\\defaults': 'defaults.json',
      '.\\chosen\\..\\folder\\': 'folder/lib/index.js',
      '.\\windows': 'windows/cfg/options.json',
    });
  }
  for (const [specifier, file] of Object.entries(cases)) {
    assert.equal(nodeRequire.resolve(specifier), path.join(pack, file), specifier);
  }
  const source = inertSource + Object.keys(cases).map(spec => 'require(' + JSON.stringify(spec) + ');').join('\n');
  write('entry.cjs', source);
  build();
  assert.equal(verify().ok, true);

  for (const rejected of [
    "import('./defaults')", "import('./folder')", "require('./explicit')", "require('./lib/')",
    "require('\\x2e\\x2fmissing')", "require('\\u002e/\\u{006d}issing')",
  ]) {
    write('entry.cjs', rejected);
    assert.throws(build, /Missing pack dependency/, rejected);
  }
  if (windowsSpelling) {
    const missing = '.\\missing-settings';
    assert.throws(() => nodeRequire.resolve(missing), { code: 'MODULE_NOT_FOUND' });
    write('entry.cjs', 'require(' + JSON.stringify(missing) + ')');
    assert.throws(build, /Missing pack dependency/);
    assert.ok(verify().hash_mismatches.some(row => row.error === 'missing_import_target'));
  }
  write('entry.cjs', source);
  fs.renameSync(pack, path.join(root, 'detached'));
  const disabled = { COLLAB_HUB_DISABLE_MODULES: 'sample' };
  assert.equal(verify(disabled).ok, true);
  const { bundle_sha256, ...payload } = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  const helpers = payload.entries[0].files;
  if (windowsSpelling) {
    helpers.splice(helpers.findIndex(file => file.path === prefix + 'windows/cfg/options.json'), 1);
  }
  helpers.splice(helpers.findIndex(file => file.path === prefix + 'chosen/cfg/options.json'), 1);
  fs.writeFileSync(bundlePath, JSON.stringify({ ...payload, bundle_sha256: sha256Hex(jcsStringify(payload)) }));
  const check = verify(disabled);
  assert.equal(check.ok, false);
  assert.equal(check.bundle_verified, false);
  if (windowsSpelling) {
    assert.ok(check.hash_mismatches.some(row => row.error === 'missing_import_target' &&
      row.target === '/' + prefix + 'windows' && row.source === 'bundle'));
  }
  assert.ok(check.hash_mismatches.some(row => row.error === 'missing_import_target' &&
    row.file === prefix + 'entry.cjs' && row.target === '/' + prefix + 'chosen' && row.source === 'bundle'));
});
