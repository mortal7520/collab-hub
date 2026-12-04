import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { canReplaceTerminalReader, openHubDb } from '../src/db.mjs';
import { runHudCli } from '../src/hud.mjs';

test('a coherent Windows backup or live reader takes priority over a checkpoint', () => {
  const checkpoint = { isOpen: true, __collabHubSnapshotMode: 'checkpoint' };
  const backup = { isOpen: true, __collabHubSnapshotMode: 'windows-backup' };
  const live = { isOpen: true };
  assert.equal(canReplaceTerminalReader(backup, checkpoint), false);
  assert.equal(canReplaceTerminalReader(live, checkpoint), false);
  assert.equal(canReplaceTerminalReader({ ...live, isOpen: false }, checkpoint), true);
  assert.equal(canReplaceTerminalReader(checkpoint, checkpoint), true);
  assert.equal(canReplaceTerminalReader(backup, live), true);
});

test('HUD refresh is asynchronous, keeps the live reader and closes a late refresh after stop', async (t) => {
  const initial = openHubDb(':memory:');
  const live = openHubDb(':memory:');
  const older = openHubDb(':memory:');
  const late = openHubDb(':memory:');
  t.after(() => {
    for (const db of [initial, live, older, late]) if (db.isOpen) db.close();
  });
  initial.__collabHubSnapshot = true;
  initial.__collabHubSnapshotMode = older.__collabHubSnapshotMode = 'checkpoint';
  const requests = [];
  const frames = [];
  t.mock.timers.enable({ apis: ['setInterval'] });
  const hud = await runHudCli(initial, {
    watch: true,
    intervalMs: 100,
    stream: { isTTY: true, columns: 100, write(frame) { frames.push(frame); } },
    stdinJson: {},
    reopenDb: () => new Promise((resolve) => requests.push(resolve)),
  });
  t.after(hud.stop);

  t.mock.timers.tick(1600);
  assert.equal(requests.length, 1);
  const before = frames.length;
  t.mock.timers.tick(1600);
  assert.ok(frames.length > before);
  assert.equal(requests.length, 1);
  requests[0](live);
  await setImmediate();
  t.mock.timers.tick(1600);
  assert.equal(requests.length, 2);
  requests[1](older);
  await setImmediate();
  assert.equal(older.isOpen, false);
  assert.equal(live.isOpen, true);
  t.mock.timers.tick(1600);
  assert.equal(requests.length, 3);
  hud.stop();
  await hud.done;
  assert.equal(initial.isOpen, true);
  assert.equal(live.isOpen, false);
  requests[2](late);
  await setImmediate();
  assert.equal(late.isOpen, false);
});
