import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { acquireExclusiveLock, setLocalModuleOverride } from '../src/kernel/registry-loader.mjs';

if (!isMainThread) {
  const { appRoot, gate } = workerData;
  setLocalModuleOverride({ appRoot, moduleId: 'cache-context', enabled: false }, ({ publish }) => {
    parentPort.postMessage('locked');
    const flag = new Int32Array(gate);
    if (Atomics.wait(flag, 0, 0, 30_000) === 'timed-out') throw new Error('waiter did not start');
    Atomics.wait(flag, 0, 1, 2700);
    return publish();
  });
} else {
  test('override waits for a long activation and merges the newly published fields', async (t) => {
    const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-override-wait-'));
    t.after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
    const target = path.join(appRoot, 'local/module-overrides.json');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, JSON.stringify({ metadata: 'retained', modules: {}, slots: {} }));
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const holder = new Worker(new URL(import.meta.url), { workerData: { appRoot, gate: flag.buffer } });
    t.after(() => holder.terminate());
    const end = once(holder, 'exit');
    assert.deepEqual(await once(holder, 'message'), ['locked']);
    assert.throws(() => acquireExclusiveLock(target + '.lock', 100), /Timed out acquiring lock/);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    setLocalModuleOverride({ appRoot, moduleId: 'duplex-mux', enabled: false });
    assert.deepEqual(await end, [0]);
    assert.deepEqual(JSON.parse(fs.readFileSync(target)), {
      metadata: 'retained', modules: { 'cache-context': false, 'duplex-mux': false }, slots: {},
    });
  });
}
