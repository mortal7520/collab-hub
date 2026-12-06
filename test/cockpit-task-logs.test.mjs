import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { buildCockpitAppHtml, COCKPIT_RESOURCE_URI } from '../src/mcp-app-ui.mjs';
import { handleMcpJsonRpcMessage } from '../src/mcp-server.mjs';
import { createStreamableMcpHttp } from '../src/mcp-http.mjs';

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

test('Dashboard MCP sessions belong to one listener even when the database is shared', async (t) => {
  const db = openHubDb(':memory:');
  const listeners = [0, 1].map(() => createDashboardServer(db, {
    host: '127.0.0.1', port: 0, enableWorktreeWatcher: false,
  }));
  t.after(async () => {
    await Promise.all(listeners.map((server) => server.shutdown()));
    db.close();
  });

  const [first, second] = await Promise.all(listeners.map(async (server) => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return 'http://127.0.0.1:' + server.address().port + '/mcp';
  }));
  const send = (url, method, { sessionId, params, httpMethod = 'POST' } = {}) => fetch(url, {
    method: httpMethod,
    headers: {
      'Content-Type': 'application/json',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    },
    body: httpMethod === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) : undefined,
  });

  const initialize = (url, profile) => send(url + '?profile=' + profile, 'initialize', {
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'fixture-client', version: '1.0.0' } },
  });
  const initA = await initialize(first, 'micro');
  const initB = await initialize(second, 'core');
  assert.equal(initA.status, 200);
  assert.equal(initB.status, 200);
  await Promise.all([initA.json(), initB.json()]);
  const sessionA = initA.headers.get('Mcp-Session-Id');
  const sessionB = initB.headers.get('Mcp-Session-Id');
  assert.ok(sessionA && sessionB && sessionA !== sessionB);

  const wrongListener = await send(second, 'tools/list', { sessionId: sessionA });
  assert.equal(wrongListener.status, 404);
  await wrongListener.json();

  const a = await send(first, 'tools/list', { sessionId: sessionA });
  const b = await send(second, 'tools/list', { sessionId: sessionB });
  assert.equal((await a.json()).result.tools.length, 6);
  assert.equal((await b.json()).result.tools.length, 16);

  const closeA = await send(first, undefined, { httpMethod: 'DELETE', sessionId: sessionA });
  assert.equal(closeA.status, 204);
  const closed = await send(first, 'ping', { sessionId: sessionA });
  assert.equal(closed.status, 404);
  await closed.json();
  const peer = await send(second, 'ping', { sessionId: sessionB });
  assert.deepEqual((await peer.json()).result, {});
});

test('MCP request IDs are reusable after cancellation and belong to the active call', async () => {
  const db = openHubDb(':memory:');
  try {
    const sessionState = {};
    const current = new AbortController();
    const activeControllers = new Map([['1', current]]);
    const context = { profile: 'core', sessionState, activeControllers };
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'collab_tasks', arguments: { limit: 1, persist_scan: false },
    } };
    const duplicate = await handleMcpJsonRpcMessage(db, message, context);
    assert.equal(duplicate.error.code, -32600);
    assert.equal(activeControllers.get('1'), current);

    const cancelled = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 },
    }, context);
    assert.equal(cancelled, null);
    assert.equal(current.signal.aborted, true);
    activeControllers.delete('1');
    await handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, context);
    const reused = await handleMcpJsonRpcMessage(db, message, context);
    assert.ok(reused.result.structuredContent);
    assert.equal(activeControllers.size, 0);
  } finally {
    db.close();
  }
});

test('Closing a Streamable HTTP session stops the remaining batch calls', async () => {
  for (const closingListener of [false, true]) {
    const started = Promise.withResolvers();
    const calls = [];
    const gateway = createStreamableMcpHttp(null, async (_db, message, { activeControllers }) => {
      if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: {} };
      calls.push(message.id);
      const controller = new AbortController();
      activeControllers.set(String(message.id), controller);
      started.resolve();
      await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      activeControllers.delete(String(message.id));
      return null;
    });
    const url = new URL('http://127.0.0.1:5290/mcp');
    const send = async (method, body, sessionId, headers = {}) => {
      const req = { method, headers: { host: '127.0.0.1:5290', 'content-type': 'application/json', 'mcp-session-id': sessionId, ...headers } };
      const res = Object.assign(new EventEmitter(), {
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        end() { this.writableEnded = true; },
      });
      await gateway.handle(req, res, url, {
        actualPort: 5290,
        readBoundedJson: async () => body,
        baseHeaders: {},
        sendJson(response, status, payload) {
          response.writeHead(status, {});
          response.json = payload;
          response.end();
        },
      });
      return res;
    };
    assert.equal((await send('GET', undefined, undefined, { host: 'example.invalid:5290' })).status, 421);
    assert.equal((await send('GET', undefined, undefined, { origin: 'https://example.invalid' })).status, 403);
    const init = await send('POST', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const session = init.headers['Mcp-Session-Id'];
    const batch = send('POST', [2, 3].map((id) => ({ jsonrpc: '2.0', id, method: 'tools/call' })), session);
    await started.promise;
    if (closingListener) gateway.close();
    else assert.equal((await send('DELETE', undefined, session)).status, 204);
    const stopped = await batch;
    assert.equal(stopped.status, closingListener ? 503 : 404);
    assert.equal(stopped.headers['Mcp-Session-Id'], undefined);
    assert.deepEqual(calls, [2]);
    gateway.close();
  }
});

test('MCP artifact writes record the server session actor', async () => {
  const db = openHubDb(':memory:');
  try {
    const { result } = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'collab_artifacts',
        arguments: { action: 'put', name: 'Fixture artifact', content: 'test', author: 'client label', persist_scan: false },
      },
    }, { profile: 'cockpit', operatorPrincipal: 'review-fixture' });
    assert.equal(result.structuredContent.artifact.author, 'server:stdio:review-fixture');
  } finally {
    db.close();
  }
});
