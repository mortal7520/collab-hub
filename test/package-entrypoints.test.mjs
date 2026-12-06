import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// CI points this same suite at the contents of the release tarball.
const root = process.env.COLLAB_HUB_TEST_PACKAGE_ROOT || fileURLToPath(new URL('../', import.meta.url));
const home = mkdtempSync(path.join(tmpdir(), 'collabhub-install-'));
process.env.COLLAB_HUB_APP_ROOT = home;
process.env.COLLAB_HUB_WORKSPACE_ROOT = home;
after(() => rmSync(home, { recursive: true, force: true }));
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const cli = path.join(root, manifest.bin['collab-hub']);
const { createCollabHub } = await import(pathToFileURL(path.join(root, manifest.exports['.'])));
const options = { host: '127.0.0.1', port: 0, autoPoll: false, triggers: false, webhooks: false };

test('installed SDK serves both workbenches, their entry assets and the module registry', async (t) => {
  const hub = await createCollabHub({ ...options, dbPath: path.join(home, 'sdk.db') });
  t.after(() => hub.close());
  const get = async (route) => {
    const reply = await fetch(new URL(route, hub.url));
    assert.equal(reply.status, 200, route);
    return reply;
  };
  const html = await (await get('/')).text();
  const entry = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1];
  assert.ok(entry, 'built workbench entry');
  assert.match((await get(entry)).headers.get('content-type'), /javascript/);
  assert.match(await (await get('/?legacy=1')).text(), /v4-assets/);
  assert.match((await get('/cockpit')).headers.get('content-type'), /text\/html/);
  const inventory = await (await get('/api/v7/modules')).json();
  assert.equal(inventory.version, manifest.version);
  assert.ok(inventory.modules.length > 0);
  assert.ok(Object.keys(inventory.slots).length > 0);

  const retryOptions = { ...options, port: hub.port, dbPath: path.join(home, 'retry.db') };
  await assert.rejects(createCollabHub(retryOptions), { code: 'EADDRINUSE' });
  await Promise.all([hub.close(), hub.close()]);
  const restarted = await createCollabHub(retryOptions);
  await restarted.close();
});

test('installed CLI exposes its version and all MCP profiles over stdio', async (t) => {
  assert.ok(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8', cwd: home }).includes(manifest.version));
  for (const [profile, count] of Object.entries({ micro: 6, core: 16, cockpit: 36, full: 57 })) {
    await t.test(profile, async () => {
      const child = spawn(process.execPath, [cli, 'mcp', '--profile', profile], {
        cwd: home, stdio: ['pipe', 'pipe', 'inherit'], timeout: 30000,
      });
      const closed = once(child, 'close');
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let id = 0;
      const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      async function request(method, params = {}) {
        send({ id: ++id, method, params });
        for (;;) {
          const line = await lines.next();
          assert.equal(line.done, false, `MCP exited before ${method}`);
          const reply = JSON.parse(line.value);
          if (reply.id === undefined) continue;
          assert.equal(reply.id, id);
          assert.equal(reply.error, undefined);
          return reply.result;
        }
      }
      try {
        const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'release-check', version: '1' } });
        assert.equal(init.serverInfo.version, manifest.version);
        send({ method: 'notifications/initialized' });
        assert.equal((await request('tools/list')).tools.length, count);
        const uri = 'ui://collab-hub/cockpit.html';
        assert.ok((await request('resources/list')).resources.some((r) => r.uri === uri));
        assert.equal((await request('resources/read', { uri })).contents[0].mimeType, 'text/html;profile=mcp-app');
        child.stdin.end();
        assert.equal((await closed)[0], 0);
      } finally {
        child.kill();
        await closed;
      }
    });
  }
});

test('installed typed merge can parse a TypeScript module using the packaged parser', async () => {
  const { semanticThreeWayMerge } = await import(pathToFileURL(path.join(root, 'src/packs/semantic-merge/index.mjs')));
  const base = 'export const a: number = 1;\nexport const b: number = 2;\n';
  const result = semanticThreeWayMerge({ file_path: 'sample.ts', base_text: base,
    ours_text: base.replace('= 1', '= 3'), theirs_text: base.replace('= 2', '= 4') });
  assert.equal(result.clean, true);
  assert.match(result.merged_text, /a: number = 3/);
  assert.match(result.merged_text, /b: number = 4/);
});
