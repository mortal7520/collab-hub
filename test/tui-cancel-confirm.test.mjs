import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openHubDb, openHubDbReadOnly } from '../src/db.mjs';
import { startInteractiveTui } from '../src/tui.mjs';

const TASK_TIME = '2026-12-04T12:00:00.000Z';
const LATER = '2026-12-04T12:00:10.000Z';

function putTask(db, id, state, updatedAt = TASK_TIME) {
  db.prepare(
    'INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, process.cwd(), 'codex', 'reviewer', 'test', id, 'probe', state, TASK_TIME, updatedAt);
}

const stateOf = (db, id) => db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(id).state;

/**
 * Drive the real interactive TUI on fake TTY handles, with `Date.now` pinned to a
 * mutable clock. Returns the captured frames and a key sender.
 */
function openCockpit(t, db, nowRef) {
  const frames = [];
  const patches = [
    [process.stdin, 'isTTY', true],
    [process.stdout, 'isTTY', true],
    [process.stdin, 'setRawMode', () => {}],
  ];
  const originals = patches.map(([object, name]) => Object.getOwnPropertyDescriptor(object, name));
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    patches.forEach(([object, name], i) => {
      if (originals[i]) Object.defineProperty(object, name, originals[i]);
      else delete object[name];
    });
  };
  t.after(restore);
  for (const [object, name, value] of patches) Object.defineProperty(object, name, { configurable: true, value });
  for (const name of ['resume', 'pause', 'setEncoding']) t.mock.method(process.stdin, name, () => process.stdin);
  const realWrite = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...rest) => {
    const text = String(chunk);
    if (text.startsWith('\x1b')) { // swallow cockpit control output, keep the test reporter flowing
      if (text.startsWith('\x1b[H')) frames.push(text);
      return true;
    }
    return realWrite(chunk, ...rest);
  });
  t.mock.method(Date, 'now', () => nowRef.now);

  const session = startInteractiveTui(db, { width: 120, height: 42 });
  return {
    frames,
    send: (input) => process.stdin.emit('data', input),
    async close() {
      process.stdin.emit('data', 'q');
      await session;
      restore();
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('TUI cancel: 400 ms dwell blocks a double tap, safe cancel then forced cancel each need their own window', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  putTask(db, 'task-A', 'running', LATER);
  const nowRef = { now: Date.parse(LATER) + 60_000 };
  const ui = openCockpit(t, db, nowRef);

  ui.send('x');
  assert.match(ui.frames.at(-1), /Confirm cancel task-A\? Press x again within 4s/);
  ui.send('x'); // same millisecond: inside the 400 ms dwell, must be ignored
  assert.match(ui.frames.at(-1), /Confirm cancel task-A\?/);
  assert.equal(stateOf(db, 'task-A'), 'running');

  nowRef.now += 400; // exactly at the dwell boundary the press is accepted
  ui.send('x');
  await flush();
  assert.equal(stateOf(db, 'task-A'), 'running');
  assert.match(ui.frames.at(-1), /Cancel unconfirmed for task-A .* press x again within 4s to force/);

  ui.send('x'); // forcing has its own 400 ms dwell
  assert.match(ui.frames.at(-1), /Cancel unconfirmed for task-A/);
  assert.equal(stateOf(db, 'task-A'), 'running');

  nowRef.now += 400;
  ui.send('x');
  await flush();
  assert.equal(stateOf(db, 'task-A'), 'cancelled');
  assert.match(ui.frames.at(-1), /Cancelled task-A \(forced\)/);
  await ui.close();
});

test('TUI cancel: an overdue arm re-confirms even when its 4 s timer never fired', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  putTask(db, 'task-C', 'running', LATER);
  const nowRef = { now: Date.parse(LATER) + 60_000 };
  const ui = openCockpit(t, db, nowRef);

  ui.send('x');
  assert.match(ui.frames.at(-1), /Confirm cancel task-C\?/);
  nowRef.now += 4000; // timer slept through the whole window: only the clock counts
  ui.send('x');
  await flush();
  assert.equal(stateOf(db, 'task-C'), 'running');
  assert.match(ui.frames.at(-1), /Confirm cancel task-C\? Press x again within 4s/);

  nowRef.now += 399; // the fresh arm is still inside its own 400 ms dwell
  ui.send('x');
  assert.doesNotMatch(ui.frames.at(-1), /Cancel unconfirmed/);
  nowRef.now += 1;
  ui.send('x');
  await flush();
  assert.match(ui.frames.at(-1), /Cancel unconfirmed for task-C/);
  assert.equal(stateOf(db, 'task-C'), 'running');
  await ui.close();
});

test('TUI cancel: switching tasks drops the arm so the previous task cannot be confirmed', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  putTask(db, 'task-A', 'running', LATER);
  putTask(db, 'task-B', 'running', TASK_TIME);
  const nowRef = { now: Date.parse(LATER) + 60_000 };
  const ui = openCockpit(t, db, nowRef);

  ui.send('x');
  assert.match(ui.frames.at(-1), /Confirm cancel task-A\?/);
  nowRef.now += 400;
  ui.send('j'); // move the selection to task-B
  ui.send('x');
  assert.match(ui.frames.at(-1), /Confirm cancel task-B\?/);
  nowRef.now += 400;
  ui.send('x');
  await flush();
  assert.equal(stateOf(db, 'task-A'), 'running');
  assert.match(ui.frames.at(-1), /Cancel unconfirmed for task-B/);
  await ui.close();
});

test('TUI cancel: a terminal task answers immediately instead of arming', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  putTask(db, 'task-D', 'completed', LATER);
  const nowRef = { now: Date.parse(LATER) + 60_000 };
  const ui = openCockpit(t, db, nowRef);

  ui.send('x');
  assert.match(ui.frames.at(-1), /task-D is already terminal \(COMPLETED\)/);
  assert.doesNotMatch(ui.frames.at(-1), /Confirm cancel task-D\?/);
  ui.send('x');
  assert.match(ui.frames.at(-1), /task-D is already terminal \(COMPLETED\)/);
  await ui.close();
});

test('TUI cancel: a read-only handle answers immediately instead of arming', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-tui-cancel-'));
  let db;
  t.after(() => {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const dbPath = path.join(dir, 'hub.db');
  const writable = openHubDb(dbPath);
  putTask(writable, 'task-E', 'running', LATER);
  writable.close();

  db = openHubDbReadOnly(dbPath);
  const nowRef = { now: Date.parse(LATER) + 60_000 };
  const ui = openCockpit(t, db, nowRef);

  ui.send('x');
  assert.match(ui.frames.at(-1), /Read-only DB — cannot mutate/);
  assert.doesNotMatch(ui.frames.at(-1), /Confirm cancel/);
  await ui.close();
});
