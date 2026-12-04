import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('..', import.meta.url));

test('disabled evolution implementation stays out of cold SDK, dashboard and MCP; failed boot publishes no direct registrations', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-optional-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const repo = path.join(tmp, 'repo'), app = path.join(tmp, 'app');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(app, 'local'), { recursive: true });
  for (const n of ['package.json', 'bin', 'src']) fs.cpSync(path.join(source, n), path.join(repo, n), { recursive: true });
  const spec = JSON.parse(fs.readFileSync(path.join(source, 'modules.json')));
  spec.modules = [{ ...spec.modules[0], id: 'fixture', entrypoint: 'pack.mjs', enabled: true, capabilities: ['fixture:read'] }];
  fs.writeFileSync(path.join(repo, 'modules.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(repo, 'pack.mjs'), "export function registerPack({ registerCapability: add }) { add('fixture:read', () => 0); }");
  const ov = path.join(app, 'local/module-overrides.json');
  const enable = flag => fs.writeFileSync(ov, JSON.stringify({ metadata: 'retain', modules: { 'self-evolution': flag }, slots: {} }));
  enable(false);
  const entry = path.join(repo, 'src/self-evolution.mjs'), marker = path.join(tmp, 'evaluated');
  const original = fs.readFileSync(entry, 'utf8');
  fs.writeFileSync(entry, [
    "import { registerCapability as registerFixture } from './kernel/index.mjs';",
    "import { appendFileSync as recordFixture } from 'node:fs';",
    `recordFixture(${JSON.stringify(marker)}, 'x');`,
    "registerFixture('fixture:read', 'broken-owner', () => 1);",
    "registerFixture('fixture:partial', 'self-evolution', () => 1);",
    "throw new Error('optional implementation unavailable');",
    original,
  ].join('\n'));
  const settings = { COLLAB_HUB_APP_ROOT: app, COLLAB_HUB_DB_PATH: ':memory:', COLLAB_HUB_WORKSPACE_ROOT: repo,
    COLLAB_HUB_INTEGRATIONS_PATH: path.join(tmp, 'no-bindings.json'), COLLAB_HUB_POLICY_PATH: path.join(tmp, 'no-policy.json') };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key]; process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const load = p => import(pathToFileURL(path.join(repo, 'src', p)));
  const sdk = await load('index.mjs'), mcp = await load('mcp-server.mjs'), dash = await load('dashboard.mjs');
  const kernel = await load('kernel/index.mjs'), { openHubDb } = await load('db.mjs');
  assert.equal(typeof mcp.handleToolCall, 'function');
  const db = openHubDb(':memory:');
  db.prepare('INSERT INTO improvement_items (item_id,fingerprint,source,category,title,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('fixture-saved', 'unique', 'fixture', 'testing', 'Visible without the optional implementation', '2024-01-01', '2024-01-01');
  const server = dash.createDashboardServer(db, { port: 0, enableWorktreeWatcher: false });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const get = route => fetch(url + route, { headers: { Connection: 'close' } });
  const cli = (...args) => execFileSync(process.execPath, [path.join(repo, 'bin/collab-hub.mjs'), ...args], { cwd: repo, encoding: 'utf8', windowsHide: true });
  try {
    assert.equal((await get('/api/recipes')).status, 200);
    assert.equal(sdk.getEvolutionSummary(db).open_total, 1);
    const summary = await (await get('/api/system/evolve')).json();
    assert.equal(summary.items[0].item_id, 'fixture-saved');
    const listing = await mcp.handleToolCall(db, 'collab_agent_list', {});
    assert.ok(listing);
    const rpc = execFileSync(process.execPath, [path.join(repo, 'bin/collab-hub.mjs'), 'mcp', '--profile', 'micro'], {
      cwd: repo, encoding: 'utf8', windowsHide: true, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    });
    assert.equal(JSON.parse(rpc).result.tools.length, 6);
    assert.equal(fs.existsSync(marker), false);
    // Explicit use of a broken optional operation must also stage its top-level writes.
    assert.throws(() => sdk.resolveImprovementItem(db, { itemId: 'missing' }), { code: 'BRIDGE_MODULE_EVALUATION_FAILED' });
    assert.equal(kernel.isCapabilityActive('fixture:partial'), false);
    enable(true);
    for (let i = 0; i < 2; i++) {
      const failed = await get('/api/recipes');
      assert.equal(failed.status, 500);
      assert.match(await failed.text(), /collab-hub module disable self-evolution/);
      assert.equal(kernel.isCapabilityActive('fixture:partial'), false);
      assert.equal(kernel.listRegisteredCapabilities().find(x => x.capability === 'fixture:read').module_id, 'fixture');
    }
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    cli('module', 'disable', 'self-evolution');
    assert.equal((await get('/api/recipes')).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(ov)).metadata, 'retain');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); }
});

test('boot validates distinct owners before evaluation and stages direct plus exported registrations on retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-staged-owners-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kernel = await import('../src/kernel/index.mjs');
  const spec = JSON.parse(fs.readFileSync(path.join(source, 'modules.json')));
  const pack = { ...spec.modules[0], id: 'pack', entrypoint: 'pack.mjs', enabled: true, capabilities: ['shared:read'] };
  spec.modules = [pack]; spec.kernel_bridges = { bridge: { entrypoint: 'bridge.mjs', enabled: true, capabilities: ['shared:read', 'bridge:direct'] } };
  const marker = path.join(dir, 'pack-loaded');
  fs.writeFileSync(path.join(dir, 'pack.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, '1'); export function registerPack() {}`);
  const bus = new URL('../src/kernel/capability-bus.mjs', import.meta.url).href;
  fs.writeFileSync(path.join(dir, 'bridge.mjs'), [
    `import { registerCapability } from ${JSON.stringify(bus)};`,
    "registerCapability('bridge:direct', 'bridge', () => 1);",
    'let first = true;',
    'export function registerKernelBridge(stage) {',
    "  stage('bridge', () => { registerCapability('shared:read', 'bridge', () => 1); if (first) { first = false; throw new Error('retry fixture'); } });",
    '}',
  ].join('\n'));
  const write = () => fs.writeFileSync(path.join(dir, 'modules.json'), JSON.stringify(spec));
  const opts = { repoRoot: dir, appRoot: dir, env: {} };
  const boot = () => kernel.bootAllEnabledPacks(opts);
  write();
  let published = false;
  assert.throws(() => kernel.bootAllEnabledPacks({ ...opts, overridePlan: {
    overrides: { modules: {}, slots: {} }, publish() { published = true; },
  } }), /shared:read.*multiple owners.*pack.*bridge/);
  assert.equal(published, false);
  assert.throws(boot, /shared:read.*multiple owners.*pack.*bridge/);
  assert.equal(fs.existsSync(marker), false);
  pack.capabilities = []; write();
  assert.throws(boot, /retry fixture/);
  assert.equal(kernel.isCapabilityActive('bridge:direct'), false);
  assert.equal(kernel.isCapabilityActive('shared:read'), false);
  boot();
  assert.equal(kernel.isCapabilityActive('bridge:direct'), true);
  assert.equal(kernel.isCapabilityActive('shared:read'), true);
  assert.equal(kernel.verifyDeclaredCapabilities(opts).ok, true);
});
