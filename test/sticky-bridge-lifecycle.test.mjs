import assert from 'node:assert/strict';
import test from 'node:test';

const bus = (name) => import(`../src/kernel/capability-bus.mjs?case=${name}`);
const returns = (value) => () => value;
const registrar = (cap, value) => (add) => { add(cap, returns(value)); };

test('replacement retires only this bridge registration and leaves manual replacements alive', async () => {
  const b = await bus('direct');
  b.registerStickyKernelBridge('proxy', (add) => {
    add('old', returns('old'));
    add('reused', returns('old owner'));
  });
  b.registerCapability('manual', 'proxy', returns('same module manual'));
  b.registerCapability('reused', 'fresh-owner', returns('new owner'));
  b.registerStickyKernelBridge('proxy', registrar('next', 'next'));
  assert.equal(b.isCapabilityActive('old'), false);
  assert.equal(b.callCapabilitySync('reused'), 'new owner');
  assert.equal(b.callCapabilitySync('manual'), 'same module manual');
  assert.equal(b.callCapabilitySync('next'), 'next');
  assert.throws(() => b.registerStickyKernelBridge('proxy', (add) => {
    add('partial', returns(1));
    throw new Error('registrar failed');
  }), /registrar failed/);
  assert.equal(b.isCapabilityActive('partial'), false);
  b.rehydrateStickyBridges();
  assert.equal(b.callCapabilitySync('next'), 'next');
});

test('rehydration is atomic across registrars, including failed clear and retry', async () => {
  const b = await bus('rehydrate');
  let revision = 'before', fail = false;
  b.registerStickyKernelBridge('one', (add) => { add(revision, returns(revision)); });
  b.registerStickyKernelBridge('two', (add) => {
    add('second', returns(revision));
    if (fail) throw new Error('late failure');
  });
  b.registerCapability('manual', 'other', returns(42));
  revision = 'after';
  fail = true;
  for (const renew of [b.rehydrateStickyBridges, b.clearAllCapabilities]) {
    assert.throws(() => renew(), /late failure/);
    assert.equal(b.callCapabilitySync('before'), 'before');
    assert.equal(b.callCapabilitySync('second'), 'before');
    assert.equal(b.isCapabilityActive('after'), false);
    assert.equal(b.callCapabilitySync('manual'), 42);
  }
  fail = false;
  b.rehydrateStickyBridges();
  assert.equal(b.callCapabilitySync('after'), 'after');
  assert.equal(b.isCapabilityActive('before'), false);
  assert.equal(b.callCapabilitySync('manual'), 42);
});

test('staged reboot retires old handlers and preserves fresh owners, even after rejected reboots', async () => {
  const b = await bus('boot');
  b.registerStickyKernelBridge('proxy', registrar('old', 'A'));
  b.applyBootedCapabilities({ staged: [{ id: 'pack', cap: 'transferred', fn: returns('original') }] });
  b.registerCapability('transferred', 'other', returns('replacement'));
  b.registerCapability('aux', 'proxy', returns('manual'));
  const broken = (add) => { add('partial', returns(4)); throw new Error('invalid bridge'); };
  assert.throws(() => b.applyBootedCapabilities({
    stagedBridges: new Map([['proxy', registrar('next', 'B')], ['broken', broken]]),
    disabledSet: new Set(['other']),
  }), /invalid bridge/);
  assert.equal(b.callCapabilitySync('old'), 'A');
  assert.equal(b.callCapabilitySync('transferred'), 'replacement');
  assert.equal(b.isCapabilityActive('partial'), false);
  assert.equal(b.isCapabilityActive('next'), false);
  b.applyBootedCapabilities({
    stagedBridges: new Map([['proxy', registrar('next', 'B')]]),
  });
  assert.equal(b.isCapabilityActive('old'), false);
  assert.equal(b.callCapabilitySync('next'), 'B');
  assert.equal(b.callCapabilitySync('transferred'), 'replacement');
  assert.equal(b.callCapabilitySync('aux'), 'manual');
});
