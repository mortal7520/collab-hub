import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { bootAllEnabledPacks, isCapabilityActive, listRegisteredCapabilities, registerCapability, registerStickyKernelBridge, unregisterModuleCapabilities } from '../src/kernel/index.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-registration-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = JSON.parse(fs.readFileSync(new URL('../modules.json', import.meta.url)));
  spec.modules = [{ ...spec.modules[0], id: 'fixture', entrypoint: 'pack.mjs', capabilities: [] }];
  spec.kernel_bridges = { observer: { enabled: true, entrypoint: 'bridge.mjs', capabilities: ['observer:current'] } };
  fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(root, 'pack.mjs'), 'export function registerPack() {}');
  const write = source => fs.writeFileSync(path.join(root, 'bridge.mjs'), source);
  const load = file => import(pathToFileURL(path.join(root, file)));
  const boot = () => bootAllEnabledPacks({ repoRoot: root, appRoot: root, env: {} });
  return { write, load, boot, root };
}
const bus = JSON.stringify(new URL('../src/kernel/capability-bus.mjs', import.meta.url).href);

test('jobs from failed module evaluation expire while unrelated event-loop registrations remain live', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'events.mjs'), `
    export const events = [];
    export const { promise: finished, resolve: finish } = Promise.withResolvers();
  `);
  const events = await f.load('events.mjs');
  f.write(`
    import { registerCapability, registerStickyKernelBridge } from ${bus};
    import { events, finish } from './events.mjs';
    queueMicrotask(() => { registerCapability('observer:micro', 'observer', () => 1); events.push('micro'); });
    Promise.resolve().then(() => { registerCapability('observer:promise', 'observer', () => 1); events.push('promise'); });
    setTimeout(() => {
      registerStickyKernelBridge('observer', add => add('observer:timer', () => 1));
      events.push('timer'); finish();
    }, 0);
    throw new Error('fixture evaluation failed');
  `);
  assert.throws(f.boot, { code: 'BRIDGE_MODULE_EVALUATION_FAILED' });
  t.after(() => unregisterModuleCapabilities('outside'));
  const external = new Promise(resolve => setImmediate(() => {
    registerCapability('outside:ordinary', 'outside', () => 1); resolve();
  }));
  await Promise.all([events.finished, external]);
  assert.deepEqual(events.events, ['micro', 'promise', 'timer']);
  for (const suffix of ['micro', 'promise', 'timer']) assert.equal(isCapabilityActive('observer:' + suffix), false);
  assert.equal(isCapabilityActive('outside:ordinary'), true);
});

test('retry publishes only synchronous registrations; callbacks from both attempts expire', async t => {
  const f = fixture(t);
  f.write(`
    import { registerCapability, registerStickyKernelBridge } from ${bus};
    export const pending = [], stages = [], adds = [];
    let attempt = 0;
    export function registerKernelBridge(stage) {
      stages.push(stage);
      const n = ++attempt;
      pending.push(Promise.resolve().then(() => registerCapability('observer:current', 'old-' + n, () => n)));
      stage('observer', add => {
        adds.push(add);
        add('observer:current', () => n);
        pending.push(new Promise((resolve, reject) => setTimeout(() => {
          try { add('', null); registerStickyKernelBridge('late', null); resolve(); } catch (error) { reject(error); }
        }, 0)));
      });
      if (n === 1) throw new Error('retry fixture');
    }
  `);
  assert.throws(f.boot, /retry fixture/);
  f.boot();
  const fixtureModule = await f.load('bridge.mjs');
  await Promise.all(fixtureModule.pending);
  for (const stage of fixtureModule.stages) assert.doesNotThrow(() => stage('expired', null));
  for (const add of fixtureModule.adds) assert.doesNotThrow(() => add('', null));
  const current = listRegisteredCapabilities().find(x => x.capability === 'observer:current');
  assert.equal(current.module_id, 'observer');
  assert.equal(current.active, true);
});

test('an asynchronous registrar is rejected synchronously and its eventual rejection is observed', async () => {
  let rejection;
  assert.throws(() => registerStickyKernelBridge('async-fixture', async add => {
    await Promise.resolve();
    add('', null);
    throw new Error('async fixture rejected');
  }), error => { rejection = Object.freeze(error); return /registration must complete synchronously/.test(error.message); });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(rejection.cause.message, /async fixture rejected/);
});
