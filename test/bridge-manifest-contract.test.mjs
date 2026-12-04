import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bootAllEnabledPacks, ensureKernelPacksInitialized, isCapabilityActive, registerCapability,
  unregisterModuleCapabilities, verifyDeclaredCapabilities } from '../src/kernel/index.mjs';

test('boot publishes only the declared handlers and preserves the last good inventory on failure', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-declared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = JSON.parse(fs.readFileSync(new URL('../modules.json', import.meta.url), 'utf8'));
  const pack = { ...manifest.modules[0], id: 'test-pack', entrypoint: 'pack.mjs', capabilities: ['test-pack:base', 'test-pack:read'], enabled: true };
  const bridge = { enabled: true, entrypoint: 'bridge.mjs', capabilities: ['test-bridge:base', 'test-bridge:read'] };
  manifest.modules = [pack];
  manifest.kernel_bridges = { 'test-bridge': bridge };
  const writeManifest = () => fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'pack.mjs'), "export function registerPack({ registerCapability: add }) { add('test-pack:base', () => 0); add('test-pack:read', () => 1); }");
  fs.writeFileSync(path.join(dir, 'bridge.mjs'), "export function registerKernelBridge(stage) { stage('test-bridge', add => { add('test-bridge:base', () => 0); add('test-bridge:read', () => 1); }); }");
  writeManifest();
  const opts = { repoRoot: dir, appRoot: dir, env: {} };
  bootAllEnabledPacks(opts);
  assert.equal(verifyDeclaredCapabilities(opts).ok, true);
  for (const [item, name] of [[pack, 'test-pack'], [bridge, 'test-bridge']]) {
    item.capabilities = [name + ':base'];
    writeManifest();
    assert.throws(() => ensureKernelPacksInitialized(opts), new RegExp('Undeclared capability "' + name + ':read"'));
    assert.equal(isCapabilityActive(name + ':read'), true);
    item.capabilities = [name + ':base', name + ':read'];
    writeManifest();
    ensureKernelPacksInitialized(opts);
    assert.equal(verifyDeclaredCapabilities(opts).ok, true);
  }
  registerCapability('local:extension', 'local', () => 1);
  assert.throws(() => bootAllEnabledPacks(opts), /Undeclared capability "local:extension"/);
  assert.equal(isCapabilityActive('local:extension'), true);
  unregisterModuleCapabilities('local');
  bootAllEnabledPacks(opts);
  assert.equal(verifyDeclaredCapabilities(opts).ok, true);
  const override = path.join(dir, 'local/module-overrides.json');
  fs.mkdirSync(path.dirname(override));
  const time = new Date('2024-01-01T00:00:00Z');
  for (const flag of ['true ', 'false']) {
    fs.writeFileSync(override, '{"modules":{"test-bridge":' + flag + '},"slots":{}}');
    fs.utimesSync(override, time, time);
    ensureKernelPacksInitialized(opts);
    assert.equal(isCapabilityActive('test-bridge:read'), flag === 'true ');
  }
  fs.unlinkSync(override);
  fs.mkdirSync(override);
  assert.throws(() => ensureKernelPacksInitialized(opts), /MODULE_OVERRIDES_UNREADABLE/);
  fs.rmdirSync(override);
  ensureKernelPacksInitialized(opts);
  assert.equal(isCapabilityActive('test-bridge:read'), true);

  // Atomically replace the tracked manifest with the same byte length and modification time.
  const tracked = path.join(dir, 'modules.json');
  const next = path.join(dir, 'next.json');
  fs.writeFileSync(tracked, JSON.stringify(manifest) + ' ');
  fs.utimesSync(tracked, time, time);
  ensureKernelPacksInitialized(opts);
  pack.enabled = false;
  fs.writeFileSync(next, JSON.stringify(manifest));
  fs.utimesSync(next, time, time);
  assert.equal(fs.statSync(tracked).size, fs.statSync(next).size);
  fs.renameSync(next, tracked);
  ensureKernelPacksInitialized(opts);
  assert.equal(isCapabilityActive('test-pack:read'), false);
});
