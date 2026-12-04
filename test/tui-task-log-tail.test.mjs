import assert from 'node:assert/strict';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { collectTuiData, renderTaskDrawer } from '../src/tui.mjs';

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
