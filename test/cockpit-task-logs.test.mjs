import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { buildCockpitAppHtml, COCKPIT_RESOURCE_URI } from '../src/mcp-app-ui.mjs';
import { handleMcpJsonRpcMessage } from '../src/mcp-server.mjs';

function cockpitLogButton(mode, transport) {
  const html = buildCockpitAppHtml();
  const start = html.indexOf('function formatTaskLogText(');
  const end = html.indexOf("$('#btnTdPoll').addEventListener", start);
  const dom = {
    '#btnTdClose': { addEventListener() {} },
    '#btnTdLogs': { addEventListener(_, listener) { this.click = listener; } },
    '#taskDetailCard': { hidden: false },
    '#tdTitle': {},
    '#tdMeta': {},
    '#tdBody': { textContent: 'task detail' },
  };
  const appState = {
    mode,
    selectedTask: 'cockpit-log-test',
    data: { tasks: [{ task_id: 'cockpit-log-test', result_text: 'task result' }] },
  };
  assert.ok(start >= 0 && end > start, 'generated Cockpit has a log button handler');
  const openTask = runInNewContext(html.slice(start, end) + '\nshowTaskDetail;', {
    $: (selector) => dom[selector],
    appState,
    showToast: assert.fail,
    ...transport,
  });
  return { appState, dom, openTask, click: () => dom['#btnTdLogs'].click() };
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
    callServer: async (name, args) => {
      assert.equal(name, 'collab_tasks');
      assert.equal(args.task_id, taskId);
      const { result } = await handleMcpJsonRpcMessage(db, {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      }, { profile: 'cockpit' });
      assert.equal(Boolean(result.isError), false);
      return result.structuredContent;
    },
  });
  await Promise.all([standalone.click(), embedded.click()]);
  const expected = '[' + ts + '] first <b>literal</b>\n[' + ts + '] second line';
  assert.equal(standalone.dom['#tdBody'].textContent, expected);
  assert.equal(embedded.dom['#tdBody'].textContent, expected);
  db.prepare('DELETE FROM task_logs WHERE task_id = ?').run(taskId);
  await Promise.all([standalone.click(), embedded.click()]);
  assert.equal(standalone.dom['#tdBody'].textContent, 'task result');
  assert.equal(embedded.dom['#tdBody'].textContent, 'task result');
});

test('Cockpit only offers task logs when its MCP connection has the read tool', async () => {
  const readCockpit = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: COCKPIT_RESOURCE_URI } };
  for (const [profile, allowlist, enabled] of [
    ['micro', null, false],
    ['core', null, true],
    ['cockpit', null, true],
    ['full', null, true],
    ['full', ['collab_cockpit'], false],
    ['full', ['collab_cockpit', 'collab_tasks'], true],
  ]) {
    const { result } = await handleMcpJsonRpcMessage(null, readCockpit, { profile, allowlist });
    assert.equal(result.contents[0].text.includes('id="btnTdLogs"'), enabled, profile + ' ' + allowlist);
  }
});

test('Cockpit renders the newest request and keeps details intact when a task reopens', async () => {
  const pending = [];
  const { dom, click, openTask } = cockpitLogButton('mcp-app', {
    callServer: () => new Promise((resolve) => pending.push(resolve)),
  });
  const old = click();
  const current = click();
  pending[1]({ live_logs: { logs: [{ text: 'newest' }] } });
  await current;
  pending[0]({ live_logs: { logs: [{ text: 'outdated' }] } });
  await old;
  assert.equal(dom['#tdBody'].textContent, '[] newest');

  const beforeReopen = click();
  dom['#taskDetailCard'].hidden = true;
  openTask('cockpit-log-test');
  pending[2]({ live_logs: { logs: [{ text: 'before reopening' }] } });
  await beforeReopen;
  assert.equal(dom['#tdBody'].textContent, 'task result');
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
