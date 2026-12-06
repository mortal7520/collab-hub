import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { REPO_ROOT } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { createHttpServer } from '../surface/http.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

test('Gate #2: hooks exit 0 in <1.5s read-only when server is offline, statusline prints cleanly, and MCP stays compact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v10-host-'));
  const cli = path.join(REPO_ROOT, 'bin', 'collab-hub.mjs');
  const env = { ...process.env, COLLAB_HUB_APP_ROOT: dir, COLLAB_HUB_DB_PATH: path.join(dir, 'v10.db'), COLLAB_HUB_PORT: '59998' };

  for (const args of [
    ['hook', 'session-start', '--client', 'claude'],
    ['hook', 'session-start', '--client', 'antigravity'],
    ['hook', 'post-tool', '--client', 'antigravity'],
    ['hook', 'stop', '--client', 'claude'],
    ['hud', '--format', 'statusline'],
  ]) {
    const t0 = Date.now();
    const out = execFileSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 1500, windowsHide: true });
    assert.ok(Date.now() - t0 < 1500);
    if (args[0] === 'hud') assert.match(out, /CollabHub v10/);
    if (args[1] === 'session-start') assert.ok(JSON.parse(out.trim()));
  }

  const db = openDb(':memory:');
  const init = await handleMcpJsonRpc(db, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'collab-hub');
  const list = await handleMcpJsonRpc(db, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.ok(Array.isArray(list.result.tools) && list.result.tools.length <= 6);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P0-2: HTTP rejects DNS-rebinding Host, text/plain POST /mcp, wrong-port Origin, and missing CSRF', async () => {
  const db = openDb(':memory:');
  const cfg = {
    appRoot: os.tmpdir(), workspaceRoot: os.tmpdir(), dataDir: os.tmpdir(), dbPath: ':memory:',
    legacyDbPath: '', worktreeDir: os.tmpdir(), statusDir: os.tmpdir(), logDir: os.tmpdir(),
    integrationsPath: '', host: '127.0.0.1', port: 0, mailUrl: 'http://127.0.0.1:59997',
    integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };
  const { server } = createHttpServer(db, cfg, { startLoop: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);

    const usage = await (await fetch(`${base}/api/usage/live`)).json();
    assert.ok(usage.totals && Array.isArray(usage.agents));

    // GET / must NEVER set any auth cookie or leak tokens (P0-A)
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get('set-cookie'), null);

    // P0-2: text/plain POST /mcp MUST be rejected with 415!
    const textMcp = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(textMcp.status, 415);

    // P0-2: wrong-port localhost Origin on POST /mcp MUST be rejected with 403!
    const wrongPort = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(wrongPort.status, 403);

    // P0-2: missing CSRF on same-origin browser POST MUST be rejected with 403!
    const noCsrf = await fetch(`${base}/api/reconcile`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // P0-2: DNS-rebinding Host header MUST be rejected with 403!
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/status', method: 'GET', headers: { Host: 'evil.attacker.com:5290' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    // Valid exact-port Origin + CSRF + application/json succeeds
    const okRec = await fetch(`${base}/api/reconcile`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-CollabHub-CSRF': '1' }, body: '{}',
    });
    assert.equal(okRec.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
  }
});
