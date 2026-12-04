import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

test('VS Code HUD and chat handle failed loopback responses and recover', async (t) => {
  let failure = 'unavailable';
  const good = {
    self_improve: { health_score: 74 }, members: [{ member: 'agent', state: 'online' }],
    live_usage: { totals: { today_tokens: 2250 }, agents: [] },
  };
  const server = http.createServer((req, res) => {
    if (failure === 'truncated') {
      res.writeHead(200, { 'Content-Length': '90' });
      res.write('{"version":');
      setImmediate(() => res.destroy());
    } else if (failure) {
      res.writeHead(503);
      res.end('{"error":"maintenance"}');
    } else {
      res.end(JSON.stringify(req.url.startsWith('/api/usage/live') ? good.live_usage : good));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  const commands = new Map(), views = new Map(), clipboard = [];
  const bar = { show() {} };
  let handleChat, handleMessage;
  const vscode = {
    workspace: { getConfiguration: () => ({ get: (key, fallback) => key === 'port' ? server.address().port : fallback }) },
    window: {
      createStatusBarItem: () => bar,
      registerWebviewViewProvider: (key, view) => views.set(key, view),
      showWarningMessage() {}, showInformationMessage() {},
    },
    commands: { registerCommand: (key, run) => commands.set(key, run) },
    chat: { createChatParticipant: (_id, run) => { handleChat = run; } },
    env: { clipboard: { writeText: value => clipboard.push(value) } },
    StatusBarAlignment: { Left: 0 }, MarkdownString: class {},
  };
  const source = new URL('../extensions/collab-hub-vscode/extension.js', import.meta.url);
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  vm.runInNewContext(readFileSync(source, 'utf8'), {
    module, require: name => name === 'vscode' ? vscode : require(name),
    Buffer, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const subscriptions = [];
  module.exports.activate({ subscriptions });
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  views.get('collabHub.sidebar').resolveWebviewView({
    webview: { onDidReceiveMessage: fn => { handleMessage = fn; }, postMessage() {} },
  });
  const refresh = commands.get('collabHub.refresh');
  await refresh();
  assert.match(bar.text, /unavailable/i);
  assert.match(bar.tooltip, /503/);
  for (const command of ['usage', 'roster', 'route']) {
    let message;
    await handleChat({ command, prompt: 'task' }, {}, { markdown: value => { message = value; } });
    assert.match(message, /HTTP 503: maintenance/);
  }
  await handleMessage({ type: 'copyContext' });
  assert.deepEqual(clipboard, []);

  failure = '';
  await refresh();
  assert.match(bar.text, /74/);
  await handleMessage({ type: 'copyContext' });
  assert.match(clipboard[0], /Health=74/);
  failure = 'truncated';
  await refresh();
  assert.match(bar.text, /unavailable/i);
  await handleMessage({ type: 'copyContext' });
  assert.equal(clipboard.length, 1);
});
