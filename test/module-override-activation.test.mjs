import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('module overrides through HTTP and CLI remain recoverable across failures and concurrent writers', async (t) => {
  const source = fileURLToPath(new URL('..', import.meta.url));
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-override-'));
  t.after(() => fs.rmSync(run, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const repo = path.join(run, 'repo');
  const appRoot = path.join(run, 'app');
  const target = path.join(appRoot, 'local/module-overrides.json');
  const settings = {
    COLLAB_HUB_APP_ROOT: appRoot,
    COLLAB_HUB_WORKSPACE_ROOT: repo,
    COLLAB_HUB_DB_PATH: ':memory:',
    COLLAB_HUB_ENABLE_ONLY: '',
    COLLAB_HUB_DISABLE_MODULES: '',
    LOCALAPPDATA: path.join(run, 'appdata'),
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  for (const name of ['src', 'bin', 'package.json', 'modules.json']) {
    fs.cpSync(path.join(source, name), path.join(repo, name), { recursive: true });
  }
  const manifestFile = path.join(repo, 'modules.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const included = new Set(['audit-ledger', 'cache-context', 'code-graph', 'duplex-mux']);
  manifest.modules = manifest.modules.filter(mod => included.has(mod.id));
  for (const mod of manifest.modules) mod.enabled = mod.id !== 'code-graph';
  manifest.modules.find(mod => mod.id === 'code-graph').entrypoint = 'src/packs/code-graph/absent.mjs';
  manifest.kernel_bridges = { sample: { entrypoint: 'src/sample-bridge.mjs', capabilities: ['sample:status'], enabled: false } };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(path.join(repo, 'src/sample-bridge.mjs'), [
    "import { registerStickyKernelBridge } from './kernel/index.mjs';",
    "registerStickyKernelBridge('sample', add => add('sample:status', () => 'ready'));",
  ].join('\n'));
  const load = file => import(pathToFileURL(path.join(repo, file)));
  const { createDashboardServer } = await load('src/dashboard.mjs');
  const { openHubDb } = await load('src/db.mjs');
  const kernel = await load('src/kernel/index.mjs');
  const db = openHubDb(':memory:');
  const server = createDashboardServer(db, { port: 0, enableWorktreeWatcher: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(id, enabled) {
    const response = await fetch(base + '/api/v7/modules/override', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-collabhub-csrf': '1' },
      body: JSON.stringify({ module_id: id, enabled }),
    });
    return { code: response.status, body: await response.json() };
  }
  async function cli(...args) {
    const child = spawn(process.execPath, [path.join(repo, 'bin/collab-hub.mjs'), 'module', ...args], {
      cwd: repo, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    return { code, stderr };
  }
  const read = () => JSON.parse(fs.readFileSync(target, 'utf8'));
  function seed(enabled) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ metadata: 'retained', modules: { 'code-graph': enabled }, slots: {} }, null, 4));
  }
  async function withFailedRename(match, action) {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (match(to)) throw new Error('fixture publication unavailable');
      return rename(from, to);
    };
    try { return await action(); } finally { fs.renameSync = rename; }
  }
  try {
    assert.equal((await fetch(base + '/api/v7/modules')).status, 200);
    await t.test('failed activation preserves original bytes or absence', async () => {
      const failed = await request('code-graph', true);
      assert.equal(failed.code, 500);
      assert.equal(failed.body.applied, false);
      assert.equal(fs.existsSync(target), false);
      seed(false);
      const before = fs.readFileSync(target);
      assert.equal((await request('code-graph', true)).code, 500);
      assert.equal((await cli('enable', 'code-graph')).code, 1);
      assert.deepEqual(fs.readFileSync(target), before);
      assert.equal(kernel.isCapabilityActive('cache-context:micro-tools'), true);
    });
    await t.test('an entrypoint that omits its declared capability set cannot be published', async () => {
      const missingEntry = path.join(repo, 'src/packs/code-graph/absent.mjs');
      fs.writeFileSync(missingEntry, 'export function registerPack() {}');
      const before = fs.readFileSync(target);
      try {
        const result = await request('code-graph', true);
        assert.equal(result.code, 500);
        assert.equal(result.body.applied, false);
        assert.match(result.body.error, /Declared capability/);
        assert.deepEqual(fs.readFileSync(target), before);
      } finally { fs.unlinkSync(missingEntry); }
    });
    await t.test('both entry points can disable a previously persisted bad module', async () => {
      seed(true);
      assert.equal((await request('code-graph', false)).code, 200);
      assert.equal(read().modules['code-graph'], false);
      seed(true);
      assert.equal((await cli('disable', 'code-graph')).code, 0);
      assert.equal(read().modules['code-graph'], false);
    });
    await t.test('concurrent writers preserve successful fields and private operator metadata', async () => {
      const results = await Promise.all([
        cli('disable', 'cache-context'), cli('enable', 'code-graph'), cli('disable', 'duplex-mux'),
      ]);
      assert.deepEqual(results.map(r => r.code), [0, 1, 0], JSON.stringify(results));
      assert.deepEqual(read().modules, { 'code-graph': false, 'cache-context': false, 'duplex-mux': false });
      assert.equal(read().metadata, 'retained');
    });
    await t.test('newly imported bridge survives publication failure and retry', async () => {
      const failed = await withFailedRename(to => to === target, () => request('sample', true));
      assert.equal(failed.code, 500);
      assert.equal(failed.body.applied, false);
      assert.equal(kernel.isCapabilityActive('sample:status'), false);
      assert.equal(read().modules.sample, undefined);
      assert.equal((await request('sample', true)).code, 200);
      assert.equal(kernel.callCapabilitySync('sample:status'), 'ready');
    });
    await t.test('changing a bridge entrypoint replaces its registrar; clearing before its removal retains no obsolete capability', async () => {
      const replacement = 'src/replacement-bridge.mjs';
      fs.writeFileSync(path.join(repo, replacement), [
        "import { registerStickyKernelBridge } from './kernel/index.mjs';",
        "export function registerKernelBridge() { registerStickyKernelBridge('sample', add => add('sample:status', () => 'updated')); }",
      ].join('\n'));
      manifest.kernel_bridges.sample.entrypoint = replacement;
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
      assert.equal((await fetch(base + '/api/v7/modules')).status, 200);
      assert.equal(kernel.callCapabilitySync('sample:status'), 'updated');
      kernel.clearAllCapabilities();
      delete manifest.kernel_bridges.sample;
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
      assert.equal((await fetch(base + '/api/v7/modules')).status, 200);
      assert.equal(kernel.isCapabilityActive('sample:status'), false);
    });
    await t.test('disable audit remains committed, fails closed and retries idempotently', async () => {
      const failed = await withFailedRename(to => to === target, () => request('audit-ledger', false));
      assert.equal(failed.body.applied, false);
      assert.equal(failed.body.audit_committed, true);
      assert.equal(kernel.isCapabilityActive('audit-ledger:append'), true);
      assert.equal(read().modules['audit-ledger'], undefined);
      db.exec('BEGIN');
      try { assert.equal((await request('audit-ledger', false)).code, 409); } finally { db.exec('ROLLBACK'); }
      assert.equal((await request('audit-ledger', false)).code, 200);
      assert.equal((await request('audit-ledger', false)).body.already_disabled, true);
      const audit = db.prepare("SELECT COUNT(*) AS n FROM p_audit_ledger WHERE action_kind='module_override' AND target_ref='audit-ledger'").get();
      assert.equal(audit.n, 2);
    });
    await t.test('failure to publish status reports an already applied configuration', async () => {
      const failed = await withFailedRename(to => to.endsWith('module-status.json'), () => request('duplex-mux', true));
      assert.equal(failed.code, 500);
      assert.equal(failed.body.applied, true);
      assert.equal(read().modules['duplex-mux'], true);
    });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
});
