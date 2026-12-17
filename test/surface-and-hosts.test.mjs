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
import { classifyPromptIntent, runHostHook } from '../surface/hooks.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import { buildHostArtifacts } from '../scripts/sync-hosts.mjs';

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
    if (args[0] === 'hud') assert.match(out, /CollabHub v11/);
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

test('Task 4: UserPromptSubmit intent router & anti-loop Stop nudge handle bilingual prompts, dedup, block opt-in, and malformed stdin', async () => {
  // Bilingual intent classification
  const revClaude = classifyPromptIntent('帮我 review 一下刚才改的代码找 bug', 'claude');
  assert.equal(revClaude.matched, true);
  assert.equal(revClaude.kind, 'review');
  assert.match(revClaude.directive, /codex:adversarial-review|collab_review/i);

  const revCodex = classifyPromptIntent('please audit this diff for security regressions', 'codex');
  assert.equal(revCodex.matched, true);
  assert.equal(revCodex.kind, 'review');
  assert.match(revCodex.directive, /collab_review/i);

  const debate = classifyPromptIntent('多模型讨论一下这个架构方案，跑个 consensus', 'gemini');
  assert.equal(debate.matched, true);
  assert.equal(debate.kind, 'deliberation');
  assert.match(debate.directive, /deliberation|consensus/i);

  for (const [text, target] of [
    ['把这个任务丢给 codex cloud 后台跑', 'codex-cloud'],
    ['交给 jules 帮我补全单元测试', 'jules'],
    ['让 muse 帮我做一下竞品调研', 'muse'],
    ['把这个 issue 交给 dots 异步跟进', 'dots'],
    ['并行修改 core 和 surface 这两个模块', 'auto'],
  ]) {
    const del = classifyPromptIntent(text, 'antigravity');
    assert.equal(del.matched, true, `expected match for: ${text}`);
    assert.equal(del.kind, 'delegate');
    assert.equal(del.target_member, target);
  }

  // Normal single-turn chat produces zero token overhead
  assert.equal(classifyPromptIntent('解释一下 SQLite WAL 模式的工作原理', 'claude').matched, false);

  // Kill-switch COLLAB_HUB_AUTO_ROUTE=0 disables prompt routing
  const offRes = await runHostHook('prompt-route', {
    client: 'claude', stdinText: JSON.stringify({ prompt: '帮我 review 代码' }), env: { ...process.env, COLLAB_HUB_AUTO_ROUTE: '0' },
  });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.output, '');

  // Malformed JSON stdin & non-git directory fail-open
  const badJson = await runHostHook('prompt-route', { client: 'codex', stdinText: '{not-valid-json', env: { ...process.env } });
  assert.equal(badJson.ok, true);
  const nonGitStop = await runHostHook('stop', { client: 'claude', cwd: os.tmpdir(), stdinText: '{broken', env: { ...process.env } });
  assert.equal(nonGitStop.ok, true);
  assert.equal(nonGitStop.output, '');

  // Dirty git repo Stop hook: remind once per diff hash, suppress repeat & stop_hook_active, support opt-in block
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-stop-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'mod.mjs'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'mod.mjs'), 'export const a = 2;\n', 'utf8');

  const stop1 = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'remind' } });
  assert.equal(stop1.ok, true);
  assert.ok(stop1.output.length > 0, 'first stop on dirty code should emit non-blocking reminder');
  assert.match(stop1.output, /review --working|codex:review/i);
  assert.match(stop1.output, /Do not ask the user to review/);

  // Repeat stop on identical diff hash MUST be suppressed (anti-loop)
  const stop2 = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'remind' } });
  assert.equal(stop2.output, '', 'repeat stop on same diff hash must not loop');

  // stop_hook_active: true MUST ALWAYS suppress even in block mode
  const activeStop = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: JSON.stringify({ stop_hook_active: true }), env: { ...process.env, COLLAB_HUB_STOP_GATE: 'block' } });
  assert.equal(activeStop.output, '');

  // Opt-in block mode on fresh dirty change returns decision: "block"
  fs.writeFileSync(path.join(dir, 'mod.mjs'), 'export const a = 3;\n', 'utf8');
  const blocked = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'block' } });
  assert.equal(JSON.parse(blocked.output).decision, 'block');

  // COLLAB_HUB_STOP_GATE=off suppresses completely
  fs.writeFileSync(path.join(dir, 'mod.mjs'), 'export const a = 4;\n', 'utf8');
  const offStop = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'off' } });
  assert.equal(offStop.output, '');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Task 5: sync-hosts emits clean 5-host manifests obeying Codex subdir rule, drift check passes, and doctor reports fleet', () => {
  const artifacts = buildHostArtifacts(REPO_ROOT);
  const expectedKeys = [
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    'skills/collab-hub/SKILL.md',
    '.agents/plugins/marketplace.json',
    'plugins/collab-hub/.codex-plugin/plugin.json',
    'plugins/collab-hub/.mcp.json',
    'plugins/collab-hub/skills/collab-hub/SKILL.md',
    'gemini-extension.json',
    '.agents/skills/collab-hub/SKILL.md',
    '.gemini/skills/collab-hub/SKILL.md',
    '.agents/mcp.json',
    'docs/dsh-integration.md',
  ];
  for (const k of expectedKeys) assert.ok(artifacts[k], `missing host artifact: ${k}`);

  // openai/codex#17066: Codex marketplace source.path MUST be a strict subdirectory!
  const codexMarket = JSON.parse(artifacts['.agents/plugins/marketplace.json']);
  assert.equal(codexMarket.plugins[0].source.path, './plugins/collab-hub');

  // Non-Claude host artifacts must never leak Claude-only tokens or personal paths
  for (const [rel, body] of Object.entries(artifacts)) {
    if (rel.startsWith('.claude-plugin/')) continue;
    assert.equal(/\$\{CLAUDE_PLUGIN_ROOT\}|mcp__collab-hub|\/reload-plugins/i.test(body), false, `Claude-only leak in ${rel}`);
    assert.equal(/[A-Za-z]:\\Users\\(?!Public|Default)/i.test(body), false, `Personal path leak in ${rel}`);
  }

  // CLI drift check and doctor JSON check
  const cli = path.join(REPO_ROOT, 'bin', 'collab-hub.mjs');
  const syncOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'sync-hosts.mjs'), '--check'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.match(syncOut, /up to date/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-doc-'));
  const docOut = execFileSync(process.execPath, [cli, 'doctor'], {
    env: { ...process.env, COLLAB_HUB_APP_ROOT: tmpDir, COLLAB_HUB_DB_PATH: path.join(tmpDir, 'v10.db') },
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  });
  const doc = JSON.parse(docOut);
  assert.ok(doc.hosts && doc.cloud_lanes && doc.oss_plugins);
  for (const h of ['claude', 'codex', 'gemini', 'antigravity', 'dsh']) assert.ok(h in doc.hosts);
  for (const c of ['codex-cloud', 'jules', 'muse', 'dots']) assert.ok(c in doc.cloud_lanes);

  // Linked Gemini extensions use .gemini-extension-install.json instead of copying gemini-extension.json
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-home-'));
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'extensions', 'collab-hub'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'extensions', 'collab-hub', '.gemini-extension-install.json'), '{"type":"link"}', 'utf8');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'extensions', 'gemini-cli-jules'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'extensions', 'gemini-cli-jules', '.gemini-extension-install.json'), '{"type":"link"}', 'utf8');
  const linkedDoc = JSON.parse(execFileSync(process.execPath, [cli, 'doctor'], {
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, COLLAB_HUB_APP_ROOT: tmpDir, COLLAB_HUB_DB_PATH: path.join(tmpDir, 'v10.db') },
    encoding: 'utf8', timeout: 8000, windowsHide: true,
  }));
  assert.equal(linkedDoc.hosts.gemini.extension_linked, true);
  assert.equal(linkedDoc.oss_plugins.jules_extension, 'ready', 'Fix #10: linked jules extension must match doctor');
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Final Fix #6, #8, #9: negative intent tests, malformed/truncated stdin safety, clean DSH docs, and Web UI formatting', async () => {
  assert.equal(classifyPromptIntent('fix the loading dots spinner in CSS', 'claude').matched, false);
  assert.equal(classifyPromptIntent('explain how codex-cloud works under the hood', 'claude').matched, false);
  const revDots = classifyPromptIntent('review the three dots menu diff', 'claude');
  assert.equal(revDots.kind, 'review');

  const malJson = await runHostHook('prompt-route', { client: 'codex', stdinText: '{"cwd":"/tmp/dots-project","prompt":"hi', env: { ...process.env } });
  assert.equal(malJson.output, '');

  const truncStop = await runHostHook('stop', { client: 'claude', cwd: REPO_ROOT, stdinText: '{"stop_hook_active":true,"big":"abc', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'block' } });
  assert.equal(truncStop.output, '');

  const dshDoc = buildHostArtifacts(REPO_ROOT)['docs/dsh-integration.md'];
  assert.equal(dshDoc.includes('--author dsh'), false);
  assert.equal(dshDoc.includes('/mnt/d/'), false);

  const uiHtml = fs.readFileSync(path.join(REPO_ROOT, 'surface', 'ui.html'), 'utf8');
  const uiJs = fs.readFileSync(path.join(REPO_ROOT, 'surface', 'ui.js'), 'utf8');
  for (const id of ['gemini', 'codex-cloud', 'jules', 'dots']) assert.match(uiHtml, new RegExp(`value="${id}"`));
  assert.match(uiJs, /typeof v === 'object'/);
});
