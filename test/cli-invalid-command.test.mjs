import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bin = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
const dashboard = fileURLToPath(new URL('../src/dashboard.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('../src/dashboard-process.mjs', import.meta.url));

function runtime(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-command-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const home = path.join(dir, 'home');
  const env = { ...process.env, PATH: dir, COLLAB_HUB_MAIL_PORT: '0', COLLAB_HUB_APP_ROOT: home,
    COLLAB_HUB_DB_PATH: path.join(home, 'data', 'hub.db'), COLLAB_HUB_WORKSPACE_ROOT: dir,
    COLLAB_HUB_INTEGRATIONS_PATH: path.join(dir, 'integrations.json'),
    COLLAB_HUB_POLICY_PATH: path.join(home, 'policy.json') };
  return { dir, home, env };
}

test('CLI rejects unknown commands, inherited object keys and invalid ports before opening the ledger', (t) => {
  const { dir, home, env } = runtime(t);
  for (const args of [['no-such-command'], ['toString'], ['__proto__'], ['start','--port'], ['start','--port=65536']]) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1, result.error?.message);
    assert.match(result.stderr, args[0] === 'start' ? /Invalid --port/ : /Unknown command/);
    assert.equal(fs.existsSync(home), false);
  }
  const call = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(JSON.parse(call('init').stdout).initialized,true);
  assert.deepEqual(JSON.parse(call('agent','list').stdout),JSON.parse(call('agents','list').stdout));
});

for (const [condition, moduleName, message] of [
  ['missing module', 'missing-cli-tasks-commands.mjs', /Cannot find module.*missing-cli-tasks-commands\.mjs/],
  ['missing handler', 'incomplete-cli-tasks-commands.mjs', /CLI module does not provide command "tasks"/],
]) test(`CLI reports a ${condition} before initializing the runtime or ledger`, (t) => {
  const { dir, home, env } = runtime(t);
  const preload = path.join(dir, 'missing-module.mjs');
  fs.writeFileSync(path.join(dir, 'incomplete-cli-tasks-commands.mjs'), 'export const commands = {};');
  fs.writeFileSync(preload, [
    "import { registerHooks } from 'node:module';",
    'registerHooks({ resolve(specifier, context, nextResolve) {',
    "  if (specifier === './cli-tasks-commands.mjs' && context.parentURL?.endsWith('/cli-full.mjs')) {",
    `    return nextResolve(new URL('./${moduleName}', import.meta.url).href, context);`,
    '  }',
    '  return nextResolve(specifier, context);',
    '} });',
  ].join('\n'));
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, bin, 'tasks', 'list'], {
    cwd: dir, env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 1, result.error?.message || result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.existsSync(home), false, 'an unavailable CLI command must leave the runtime absent');
  assert.match(JSON.parse(result.stderr).error, message);
});

for (const [entry, args] of [['CLI dashboard', [bin, 'start', '--port=0', '--json']],
  ['direct dashboard', [dashboard, '--json']]]) {
  test(entry + ' announces a reachable kernel-assigned port', async (t) => {
    const { dir, home, env } = runtime(t);
    env.COLLAB_HUB_PORT = '0';
    const child = spawn(process.execPath, args, {
      cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const closed = once(child, 'close');
    const input = readline.createInterface({ input: child.stdout });
    child.stderr.resume();
    try {
      const [line] = await Promise.race([
        once(input, 'line', { signal: AbortSignal.timeout(10000) }),
        closed.then(([code]) => { throw new Error('Dashboard exited before listening: ' + code); }),
      ]);
      const event = JSON.parse(line);
      assert.equal(event.event, 'dashboard.listening');
      assert.ok(Number(new URL(event.url).port) > 0);
      assert.equal(event.app_root, args[0] === bin ? home : undefined);
      assert.equal(event.workspace_root, args[0] === bin ? dir : undefined);
      const response = await fetch(event.url + '/.well-known/agent-card.json', { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      assert.ok((await response.json()).name);
    } finally {
      input.close();
      child.kill(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM');
      const [code] = await closed;
      if (process.platform !== 'win32') assert.equal(code, 0);
    }
  });
}

for (const [label, exitCode] of [
  ['without announcing readiness', 0],
  ['and reports shutdown failure', 1],
  ['and allows a second interrupt to force exit', 130],
  ['and allows a second terminate signal to force exit', 143],
]) {
  test('dashboard handles an early signal ' + label, t => {
    const { dir, env } = runtime(t);
    const preload = path.join(dir, 'early-signal.mjs');
    const fixture = [
      "import net from 'node:net';",
      "const listen = net.Server.prototype.listen;",
      "net.Server.prototype.listen = function (...args) {",
      "  queueMicrotask(() => process.emit('SIGTERM'));",
      "  return listen.apply(this, args);",
      "};",
    ];
    if (exitCode === 1) fixture.push("net.Server.prototype.close = () => { throw new Error('fixture close error'); };");
    if (exitCode > 1) {
      const signal = exitCode === 130 ? 'SIGINT' : 'SIGTERM';
      fixture.push("net.Server.prototype.close = () => setTimeout(() => process.emit('" + signal + "'), 25);");
    }
    fs.writeFileSync(preload, fixture.join('\n'));
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, bin, 'start', '--port=0', '--json'], {
      cwd: dir, env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, exitCode, result.error?.message || result.stderr);
    assert.equal(result.stdout, '');
    if (exitCode === 1) assert.match(result.stderr, /Dashboard shutdown failed: Error: fixture close error/);
  });
}

test('failed dashboard startup removes its signal handlers', t => {
  const { dir, env } = runtime(t);
  const probe = path.join(dir, 'failed-start.mjs');
  fs.writeFileSync(probe, [
    "import assert from 'node:assert/strict';",
    "import net from 'node:net';",
    "import { pathToFileURL } from 'node:url';",
    "const api = await import(pathToFileURL(process.argv[2]));",
    "const { startDashboardProcess } = await import(pathToFileURL(process.argv[3]));",
    "assert.equal(Object.hasOwn(api, 'startDashboardProcess'), false);",
    "const profiles = () => ['SIGINT', 'SIGTERM'].map(signal => process.listeners(signal));",
    "const before = profiles();",
    "net.Server.prototype.listen = function () {",
    "  queueMicrotask(() => {",
    "    process.emit('SIGTERM');",
    "    this.emit('error', new Error('fixture startup error'));",
    "  });",
    "};",
    "await assert.rejects(startDashboardProcess(api.createCollabHub, { port: 0 }), /fixture startup error/);",
    "assert.deepEqual(profiles(), before);",
    "net.Server.prototype.close = () => { throw new Error('fixture cleanup error'); };",
    "await assert.rejects(startDashboardProcess(api.createCollabHub, { port: 0 }), error =>",
    "  error instanceof AggregateError && error.cause.message === 'fixture startup error'",
    "    && error.errors[1].message === 'fixture cleanup error');",
    "assert.deepEqual(profiles(), before);",
    "net.Server.prototype.listen = function () { queueMicrotask(() => this.emit('error', null)); };",
    "await assert.rejects(startDashboardProcess(api.createCollabHub, { port: 0 }), error =>",
    "  error instanceof AggregateError && error.cause === null && error.errors[0] === null);",
    "assert.deepEqual(profiles(), before);",
  ].join('\n'));
  const result = spawnSync(process.execPath, [probe, dashboard, launcher], {
    cwd: dir, env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(result.stdout, '');
});

test('a stalled HTTP request cannot hold dashboard shutdown open', t => {
  const { dir, env } = runtime(t);
  const probe = path.join(dir, 'stalled-http.mjs');
  fs.writeFileSync(probe, [
    "import assert from 'node:assert/strict';",
    "import { once } from 'node:events';",
    "import http from 'node:http';",
    "import { pathToFileURL } from 'node:url';",
    "const { createCollabHub } = await import(pathToFileURL(process.argv[2]));",
    "const { server, port, close } = await createCollabHub({ port: 0, autoPoll: false, triggers: false, webhooks: false });",
    "let connection;",
    "server.removeAllListeners('request');",
    "server.on('request', (_request, response) => { connection = response.socket; response.write('still running'); });",
    "const client = http.get({ host: '127.0.0.1', port });",
    "const [response] = await once(client, 'response');",
    "response.on('error', () => {});",
    "response.resume();",
    "assert.equal(connection.destroyed, false);",
    "await server.shutdown({ drainMs: 25 });",
    "assert.equal(connection.destroyed, true);",
    "client.destroy();",
    "await close();",
  ].join('\n'));
  const result = spawnSync(process.execPath, [probe, dashboard], {
    cwd: dir, env, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});
