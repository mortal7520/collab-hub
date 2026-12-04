import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { buildCockpitAppHtml } from '../src/mcp-app-ui.mjs';
import { getToolsForProfile, handleToolCall } from '../src/mcp-server.mjs';

function cockpitLogButton(mode, transport) {
  const html = buildCockpitAppHtml();
  const start = html.indexOf('function formatTaskLogText(');
  const end = html.indexOf("$('#btnTdPoll').addEventListener", start);
  const dom = {
    '#btnTdClose': { addEventListener() {} },
    '#btnTdLogs': { addEventListener(_, listener) { this.click = listener; } },
    '#taskDetailCard': { hidden: false },
    '#tdBody': { textContent: 'task detail' },
  };
  const appState = { mode, selectedTask: 'cockpit-log-test' };
  assert.ok(start >= 0 && end > start, 'generated Cockpit has a log button handler');
  runInNewContext(html.slice(start, end), {
    $: (selector) => dom[selector],
    appState,
    showToast: assert.fail,
    ...transport,
  });
  return { appState, dom, click: () => dom['#btnTdLogs'].click() };
}

test('Cockpit renders task log text from the actual HTTP and MCP contracts', async (t) => {
  const db = openHubDb(':memory:');
  const server = createDashboardServer(db, { host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.shutdown();
    db.close();
  });
  const taskId = 'cockpit-log-test';
  const ts = '2026-12-04T12:00:00.000Z';
  db.prepare(
    'INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(taskId, process.cwd(), 'codex', 'reviewer', 'test', 'Cockpit logs', 'probe', 'completed', 'task result', ts, ts);
  const insertLog = db.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)');
  insertLog.run(taskId, 'stdout', 'first <b>literal</b>', ts);
  insertLog.run(taskId, 'stderr', 'second line', ts);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const standalone = cockpitLogButton('standalone', {
    fetch: (route) => {
      assert.equal(route, '/api/tasks/logs?task_id=cockpit-log-test');
      return fetch(new URL(route, 'http://127.0.0.1:' + server.address().port));
    },
  });
  const embedded = cockpitLogButton('mcp-app', {
    callServer: (name, args) => {
      assert.equal(name, 'collab_tasks');
      assert.equal(args.task_id, taskId);
      return handleToolCall(db, name, args);
    },
  });
  for (const profile of ['core', 'cockpit', 'full']) {
    assert.ok(getToolsForProfile(profile).some((tool) => tool.name === 'collab_tasks'));
  }
  await Promise.all([standalone.click(), embedded.click()]);
  const expected = '[' + ts + '] first <b>literal</b>\n[' + ts + '] second line';
  assert.equal(standalone.dom['#tdBody'].textContent, expected);
  assert.equal(embedded.dom['#tdBody'].textContent, expected);
  db.prepare('DELETE FROM task_logs WHERE task_id = ?').run(taskId);
  await embedded.click();
  assert.equal(embedded.dom['#tdBody'].textContent, 'task result');
});

test('Cockpit does not render a log response into another task or a closed card', async () => {
  const { appState, dom, click } = cockpitLogButton('mcp-app', {
    callServer: async () => ({ live_logs: { logs: [{ text: 'old logs' }] } }),
  });
  const switching = click();
  appState.selectedTask = 'another-task';
  await switching;
  assert.equal(dom['#tdBody'].textContent, 'task detail');
  const closing = click();
  dom['#taskDetailCard'].hidden = true;
  await closing;
  assert.equal(dom['#tdBody'].textContent, 'task detail');
});
