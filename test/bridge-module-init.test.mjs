import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { text } from 'node:stream/consumers';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('..', import.meta.url));

// Fresh module instance in this node:test file: no prior boot and no live host overlay.
test('manifest owns the built-in bridge from first import through disable and clear', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-cold-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = JSON.parse(fs.readFileSync(path.join(source, 'modules.json'), 'utf8'));
  const noBridge = { ...spec, kernel_bridges: {}, modules: [{ ...spec.modules[0], entrypoint: 'stub.mjs', capabilities: [] }] };
  fs.writeFileSync(path.join(dir, 'stub.mjs'), 'export function registerPack() {}');
  fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(noBridge));
  fs.cpSync(path.join(source, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(source, 'package.json'), path.join(dir, 'package.json'));
  const service = await import(pathToFileURL(path.join(dir, 'src/self-evolution.mjs')));
  const isolated = await import(pathToFileURL(path.join(dir, 'src/kernel/index.mjs')));
  const capability = 'self-evolution:record-item';
  assert.equal(isolated.isCapabilityActive(capability), false);
  service.registerKernelBridge();
  assert.equal(isolated.isCapabilityActive(capability), false);
  await import(pathToFileURL(path.join(dir, 'src/dashboard.mjs')));
  const opts = { repoRoot: dir, appRoot: dir, env: {} };
  isolated.bootAllEnabledPacks(opts);
  assert.equal(isolated.isCapabilityActive(capability), false);
  assert.equal(isolated.verifyDeclaredCapabilities(opts).ok, true);

  const { bootAllEnabledPacks, clearAllCapabilities, isCapabilityActive, ensureKernelPacksBooted } = await import('../src/kernel/index.mjs');
  const enabled = { repoRoot: source, appRoot: dir, env: {} };
  bootAllEnabledPacks(enabled);
  assert.equal(isCapabilityActive(capability), true);
  clearAllCapabilities();
  assert.equal(isCapabilityActive(capability), true);
  assert.equal(isCapabilityActive('cache-context:micro-tools'), false);
  ensureKernelPacksBooted(enabled);
  assert.equal(isCapabilityActive('cache-context:micro-tools'), true);
  bootAllEnabledPacks({ ...enabled, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
  clearAllCapabilities();
  assert.equal(isCapabilityActive(capability), false);
});

test('retryable registrar failures are isolated from terminal module evaluation failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bridge-init-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { bootAllEnabledPacks, callCapabilitySync, isCapabilityActive } = await import('../src/kernel/index.mjs');
  const spec = JSON.parse(fs.readFileSync(path.join(source, 'modules.json'), 'utf8'));
  spec.modules = [{ ...spec.modules[0], entrypoint: 'stub.mjs', capabilities: [] }];
  fs.writeFileSync(path.join(dir, 'stub.mjs'), 'export function registerPack() {}');
  const stage = (entrypoint) => {
    spec.kernel_bridges = { 'retry-bridge': { enabled: true, entrypoint, capabilities: ['retry:value'] } };
    fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(spec));
  };
  const opts = { repoRoot: dir, appRoot: dir, env: {} };
  const run = () => bootAllEnabledPacks(opts);
  const callbackUrl = new URL('../src/kernel/capability-bus.mjs', import.meta.url).href;
  const first = [
    'let attempts = 0, calls = 0;',
    'export function registerKernelBridge(stage) {',
    "  stage('retry-bridge', add => { calls++; add('retry:value', () => calls); });",
    "  if (++attempts === 1) throw new Error('transient initialization');",
    '}',
  ];
  fs.writeFileSync(path.join(dir, 'recover.mjs'), first.join('\n'));
  stage('recover.mjs');
  assert.throws(run, /transient initialization/);
  assert.equal(isCapabilityActive('retry:value'), false);
  run();
  assert.equal(callCapabilitySync('retry:value'), 1);

  const counter = path.join(dir, 'eval-count.txt');
  fs.writeFileSync(path.join(dir, 'broken.mjs'), [
    "import fs from 'node:fs';",
    `import { registerStickyKernelBridge } from ${JSON.stringify(callbackUrl)};`,
    `fs.appendFileSync(${JSON.stringify(counter)}, 'x');`,
    "registerStickyKernelBridge('retry-bridge', add => add('retry:value', () => 999));",
    "throw new Error('incomplete module');",
  ].join('\n'));
  stage('broken.mjs');
  for (let i = 0; i < 2; i++) {
    assert.throws(run, error => error.code === 'BRIDGE_MODULE_EVALUATION_FAILED' &&
      error.retryable === false && error.message.includes('collab-hub module disable retry-bridge') && /restart the process/i.test(error.message) && /incomplete module/.test(error.cause.message));
    assert.equal(callCapabilitySync('retry:value'), 1);
  }
  assert.equal(fs.readFileSync(counter, 'utf8'), 'x');
  spec.kernel_bridges['retry-bridge'].enabled = false;
  fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(spec));
  run();
  assert.equal(isCapabilityActive('retry:value'), false);
  fs.writeFileSync(path.join(dir, 'broken.mjs'), "export function registerKernelBridge(stage) { stage('retry-bridge', add => add('retry:value', () => 1)); }");
  stage('broken.mjs');
  assert.throws(run, { code: 'BRIDGE_MODULE_EVALUATION_FAILED' });
  const script = `import { bootAllEnabledPacks, isCapabilityActive } from ${JSON.stringify(new URL('../src/kernel/index.mjs', import.meta.url))};
    bootAllEnabledPacks(${JSON.stringify(opts)}); console.log(isCapabilityActive('retry:value'));`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim(), 'true');
  stage('recover.mjs');
  run();
  assert.equal(callCapabilitySync('retry:value'), 2);
});

test('cold CLI and HTTP reject an incomplete module and can disable it while MCP schemas stay available', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-bridge-cold-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  const repo = path.join(dir, 'repo'), app = path.join(dir, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(app, 'local'), { recursive: true });
  for (const rel of ['src', 'bin', 'package.json']) fs.cpSync(path.join(source, rel), path.join(repo, rel), { recursive: true });
  const spec = JSON.parse(fs.readFileSync(path.join(source, 'modules.json'), 'utf8'));
  spec.modules = [{ ...spec.modules[0], id: 'incomplete', entrypoint: 'stub.mjs', enabled: true, capabilities: ['incomplete:declared'] }];
  spec.kernel_bridges = { observer: { enabled: true, entrypoint: 'observer.mjs', capabilities: ['observer:list'] } };
  fs.writeFileSync(path.join(repo, 'observer.mjs'), "export function registerKernelBridge(stage) { stage('observer', add => add('observer:list', () => [])); }");
  fs.writeFileSync(path.join(repo, 'modules.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(repo, 'stub.mjs'), 'export function registerPack() {}');
  const target = path.join(app, 'local', 'module-overrides.json');
  const original = JSON.stringify({ modules: { incomplete: true }, slots: {}, note: 'keep' });
  fs.writeFileSync(target, original);
  for (const [key, value] of Object.entries({ COLLAB_HUB_APP_ROOT: app, COLLAB_HUB_WORKSPACE_ROOT: repo, COLLAB_HUB_DB_PATH: ':memory:' })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const load = file => import(pathToFileURL(path.join(repo, 'src', file)));
  const kernel = await load('kernel/index.mjs');
  assert.throws(() => kernel.bootAllEnabledPacks({ repoRoot: repo, appRoot: app }), /incomplete:declared/);
  const { createDashboardServer } = await load('dashboard.mjs');
  const { openHubDb } = await load('db.mjs');
  const db = openHubDb(':memory:');
  const server = createDashboardServer(db, { port: 0, enableWorktreeWatcher: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const headers = { 'Content-Type': 'application/json', 'x-collabhub-csrf': '1', Connection: 'close' };
  const post = (url, body, requestHeaders = headers) => fetch(base + url, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
  const override = body => post('/api/v7/modules/override', body);
  async function invoke(args, input) {
    const child = spawn(process.execPath, [path.join(repo, 'bin/collab-hub.mjs'), ...args], {
      cwd: repo, env: process.env, timeout: 60000, windowsHide: true, stdio: 'pipe',
    });
    const outputs = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
    child.stdin.end(input);
    const [[status], stdout, stderr] = await outputs;
    return { status, stdout, stderr };
  }
  const cli = (...args) => invoke(['module', ...args]);
  try {
    for (const [profile, count] of Object.entries({ micro: 6, core: 16, cockpit: 36, full: 57 })) {
      const res = await post('/mcp?profile=' + profile, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal((await res.json()).result.tools.length, count);
      const stdio = await invoke(['mcp', '--profile', profile],
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
      assert.equal(stdio.status, 0, stdio.stderr);
      assert.equal(JSON.parse(stdio.stdout).result.tools.length, count);
    }
    assert.equal((await override({ slot: 'llm_backend', provider: 'noop' })).status, 500);
    assert.match((await cli('swap', 'llm_backend', 'noop')).stderr, /incomplete:declared/);
    assert.equal(fs.readFileSync(target, 'utf8'), original);
    assert.equal((await override({ module_id: 'incomplete', enabled: false })).status, 200);
    fs.writeFileSync(target, original);
    const repaired = await cli('disable', 'incomplete');
    assert.equal(repaired.status, 0, repaired.stderr);
    const swapped = await cli('swap', 'llm_backend', 'noop');
    assert.equal(swapped.status, 0, swapped.stderr);
    assert.equal(JSON.parse(swapped.stdout).resolved.provider, 'noop');
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).note, 'keep');
    assert.equal(kernel.isCapabilityActive('observer:list'), true);
    const disabled = await cli('disable', 'observer');
    assert.equal(disabled.status, 0, disabled.stderr);
    const session = await post('/mcp?profile=full', {
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } },
    });
    const sessionId = session.headers.get('Mcp-Session-Id');
    assert.ok(sessionId);
    const listing = await post('/mcp?profile=full', {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'collab_agent_list', arguments: {} },
    }, { ...headers, 'Mcp-Session-Id': sessionId });
    const listed = await listing.json();
    assert.ok(listed.result && !listed.result.isError, JSON.stringify(listed));
    assert.equal(kernel.isCapabilityActive('observer:list'), false);
    const enabled = await cli('enable', 'observer');
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal((await fetch(base + '/api/recipes', { headers })).status, 200);
    assert.equal(kernel.isCapabilityActive('observer:list'), true);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close();
  }
});
