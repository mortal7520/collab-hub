import assert from 'node:assert/strict';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { collectTuiData, renderTaskDrawer, startInteractiveTui } from '../src/tui.mjs';

test('the TUI drawer reads its own chronological tail even when another task floods the preview', (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const time = '2026-12-04T12:00:00.000Z';
  const selected = 'inspection-task';
  const noisy = 'constructor';
  const putTask = db.prepare(
    'INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const id of [selected, noisy]) {
    putTask.run(id, process.cwd(), 'codex', 'reviewer', 'test', id, 'probe', 'completed', time, time);
  }
  const putLog = db.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)');
  for (let i = 1; i <= 40; i++) putLog.run(selected, 'stdout', 'selected-line-' + i, time);
  for (let i = 1; i <= 260; i++) putLog.run(noisy, 'stderr', 'noisy-line-' + i, time);

  const preview = collectTuiData(db);
  assert.equal(preview.logs[selected], undefined);
  assert.equal(preview.logs[noisy].length, 8);
  assert.equal(preview.logs[noisy][0].text, 'noisy-line-253');

  const data = collectTuiData(db, { drawerTaskId: selected });
  assert.deepEqual(data.logs[selected].map((row) => row.text),
    Array.from({ length: 16 }, (_, index) => 'selected-line-' + (25 + index)));
  assert.deepEqual(data.logs[noisy], preview.logs[noisy]);
  const drawer = renderTaskDrawer(data, { drawer: { task_id: selected }, width: 120, height: 40, colorLevel: 0 });
  assert.deepEqual(drawer.join('\n').match(/selected-line-\d+/g),
    Array.from({ length: 10 }, (_, index) => 'selected-line-' + (31 + index)));
});

test('terminal preview loads its own tail and keyboard focus stays with the drawer after a reorder', async (t) => {
  const db = openHubDb(':memory:');
  t.after(() => db.close());
  const time = '2026-12-04T12:00:00.000Z';
  const putTask = db.prepare(
    'INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  putTask.run('task-A', process.cwd(), 'codex', 'reviewer', 'test', 'Task A', 'probe', 'running', time, time);
  putTask.run('task-B', process.cwd(), 'codex', 'reviewer', 'test', 'Task B', 'probe', 'completed', time, time);
  const putLog = db.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)');
  putLog.run('task-A', 'stdout', 'A independently indexed', time);
  for (let i = 0; i < 250; i++) putLog.run('task-B', 'stdout', 'B noise ' + i, time);

  const frames = [];
  const patches = [[process.stdin, 'isTTY', true], [process.stdout, 'isTTY', true], [process.stdin, 'setRawMode', () => {}]];
  const original = patches.map(([object, name]) => Object.getOwnPropertyDescriptor(object, name));
  const send = (input) => process.stdin.emit('data', input);
  const restore = () => patches.forEach(([object, name], i) => {
    if (original[i]) Object.defineProperty(object, name, original[i]);
    else delete object[name];
  });
  let session;
  try {
    for (const [object, name, value] of patches) Object.defineProperty(object, name, { configurable: true, value });
    for (const name of ['resume', 'pause', 'setEncoding']) t.mock.method(process.stdin, name, () => process.stdin);
    t.mock.method(process.stdout, 'write', (frame) => { frames.push(String(frame)); return true; });
    session = startInteractiveTui(db, { width: 120, height: 42 });
    send('2');
    assert.match(frames.at(-1), /A independently indexed/);
    send('\r');
    assert.match(frames.at(-1), /TASK DETAIL.*task-A/);
    db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'task-A'").run();
    db.prepare("UPDATE tasks SET state = 'running' WHERE task_id = 'task-B'").run();
    send('r');
    assert.match(frames.at(-1), /TASK DETAIL.*task-A/);
    send('x');
    assert.match(frames.at(-1), /task-A is already terminal/);
    assert.equal(db.prepare("SELECT state FROM tasks WHERE task_id = 'task-B'").get().state, 'running');
    send('k');
    assert.match(frames.at(-1), /TASK DETAIL.*task-B/);
    send('\x1b');
    assert.doesNotMatch(frames.at(-1), /TASK DETAIL/);
    assert.match(frames.at(-1), /B noise 249/);
  } finally {
    if (session) {
      send('q');
      await session;
    }
    t.mock.restoreAll();
    restore();
  }
});
