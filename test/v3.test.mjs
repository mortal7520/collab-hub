import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync, constants } from 'node:sqlite';
import { planAutostart } from '../src/autostart.mjs';
import { isOptionalIntegrationConfigured } from '../src/config.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { estimateCostUsd, getLiveAgentUsage, recordMcpClientActivity, scanLocalAgentUsage } from '../src/live-usage.mjs';
import { getDefaultClientSpecs, scanLocalMcpClients, syncMcpToClient } from '../src/mcp-hub.mjs';
import { MCP_PROFILES, TOOLS, getToolsForProfile, handleMcpJsonRpcMessage, handleToolCall } from '../src/mcp-server.mjs';
import { planDispatch, probeDsh, probeMuse } from '../src/prober.mjs';
import { TASK_CATEGORIES, buildCapabilityMatrix, classifyTaskIntent, getAgentCapabilityProfile, scoreAgentForTask } from '../src/router.mjs';
import { getIdeExtensionTargets, installNativePlugins, planPluginInstall } from '../src/plugin-installer.mjs';
import { diagnoseSystem } from '../src/self-improve.mjs';
import { applySetup, planSetup } from '../src/setup.mjs';
import { computeAgentTelemetry, computeTelemetryWindows } from '../src/telemetry.mjs';
import { deleteWebhook, deliverWebhook, formatWebhookPayload, listWebhooks, saveWebhook } from '../src/webhooks.mjs';
import {
  NOOP_DISCOVER_DEPS, insertTask, makeTempDir, seedRoster,
  withCollabHub, withDashboard, withEnv, withHubDb, withTempDb, withTempDir, writeFiles,
} from './shared-test-kit.mjs';

const mcpPost = (url, body, headers = {}) => fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('v3.0: external onboarding aliases, optional unconfigured integrations & zero health penalty', async () => {
  const script = `
    import assert from 'node:assert/strict';
    const { APP_ROOT, WORKSPACE_ROOT, isOptionalIntegrationConfigured } = await import('./src/config.mjs');
    assert.equal(APP_ROOT, process.env.COLLAB_HUB_HOME);
    assert.equal(WORKSPACE_ROOT, process.env.COLLAB_HUB_WORKSPACE);
    assert.equal(isOptionalIntegrationConfigured('dsh'), false);
    assert.equal(isOptionalIntegrationConfigured('muse'), false);
    console.log('ENV_ALIASES_OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      COLLAB_HUB_HOME: path.join(os.tmpdir(), 'ch-home-alias'),
      COLLAB_HUB_WORKSPACE: path.join(os.tmpdir(), 'ch-ws-alias'),
      WORKSWARM_APP_DIR: '', WORKSWARM_WORKSPACE: '', WORKSWARM_WSL_DISTRO: '', WORKSWARM_WSL_USER: '', WORKSWARM_MUSE_RELAY_URL: '',
    },
    encoding: 'utf8',
  });
  assert.ok(out.includes('ENV_ALIASES_OK'));
  assert.equal(typeof isOptionalIntegrationConfigured('dsh'), 'boolean');

  await withTempDb('collabhub-v3-', async ({ db }) => {
    const dshProbe = await probeDsh(async () => ({ ok: false }), { isConfigured: false });
    const museProbe = await probeMuse(async () => ({ ok: false }), { isConfigured: false });
    assert.equal(dshProbe.state, 'unconfigured');
    assert.equal(museProbe.state, 'unconfigured');
    const diag = diagnoseSystem(db);
    assert.ok(!diag.findings.some((f) => ['dsh_offline', 'muse_offline'].includes(f.code)));
  });
});

test('v3.0: 14 mainstream market clients + multi-rootKey JSON sync (OpenCode, Zed, Cline, Cursor)', () => withTempDb('ch-clients-', async ({ dir, db }) => {
  const specs = getDefaultClientSpecs({ homedir: dir, platform: 'linux', env: {} });
  assert.equal(specs.length, 14);
  for (const id of [
    'antigravity', 'codex', 'claude-code', 'claude-desktop', 'cursor', 'windsurf', 'vscode',
    'gemini-cli', 'cline', 'roo-code', 'opencode', 'zed', 'continue', 'kiro',
  ]) {
    assert.ok(specs.some((s) => s.id === id), `Missing market client spec: ${id}`);
  }

  const opencodePath = path.join(dir, 'opencode.json');
  const zedPath = path.join(dir, 'zed.json');
  const clinePath = path.join(dir, 'cline.json');
  writeFiles(dir, {
    'opencode.json': JSON.stringify({ mcp: { existing: { type: 'local', command: ['node', 'a.js'] } } }),
    'zed.json': JSON.stringify({ context_servers: { old: { command: { path: 'npx', args: ['-y', 'demo'] } } } }),
    'cline.json': '{}',
  });

  const customSpecs = [
    { id: 'opencode', name: 'OpenCode', format: 'json', rootKey: 'mcp', paths: [opencodePath] },
    { id: 'zed', name: 'Zed', format: 'json', rootKey: 'context_servers', paths: [zedPath] },
    { id: 'cline', name: 'Cline', format: 'json', rootKey: 'mcpServers', paths: [clinePath] },
  ];
  const scan = scanLocalMcpClients({ clientSpecs: customSpecs });
  assert.equal(scan.clients.find((c) => c.id === 'opencode').servers_count, 1);
  assert.equal(scan.clients.find((c) => c.id === 'zed').servers_count, 1);

  await handleToolCall(db, 'collab_mcp_hub', {
    action: 'register', id: 'collab-hub', name: 'collab-hub', transport: 'stdio', command: 'node', args: ['bin/collab-hub.mjs', 'mcp'],
  });
  const resOC = syncMcpToClient(db, { clientId: 'opencode', serverIds: ['collab-hub'], confirmed: true, clientSpecs: customSpecs });
  assert.equal(resOC.applied, true);
  const writtenOC = JSON.parse(fs.readFileSync(opencodePath, 'utf8'));
  assert.equal(writtenOC.mcp['collab-hub'].type, 'local');
  assert.deepEqual(writtenOC.mcp['collab-hub'].command, ['node', 'bin/collab-hub.mjs', 'mcp']);

  const resZed = syncMcpToClient(db, { clientId: 'zed', serverIds: ['collab-hub'], confirmed: true, clientSpecs: customSpecs });
  assert.equal(resZed.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(zedPath, 'utf8')).context_servers['collab-hub'].source, 'custom');
}));

test('v3.0: Real-Time Cross-Agent Usage Engine (MCP telemetry + local JSONL scan, zero prompt leaks)', () => withTempDb('ch-usage-', async ({ dir, db }) => {
  const sess = { cancelledIds: new Set() };
  await handleMcpJsonRpcMessage(db, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Cursor IDE', version: '0.50' } },
  }, { transport: 'http', profile: 'cockpit', sessionState: sess });
  await handleMcpJsonRpcMessage(db, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'collab_usage', arguments: { action: 'summary', include_local_scan: false } },
  }, { transport: 'http', profile: 'cockpit', sessionState: sess });
  recordMcpClientActivity(db, { clientName: 'Windsurf Cascade', transport: 'stdio', profile: 'core', toolName: 'collab_roster', bytesIn: 240, bytesOut: 960 });

  // Synthetic Claude Code + Codex session logs containing SECRET prompt text that MUST NEVER be extracted.
  const SECRET_PROMPT = 'SUPER_SECRET_USER_PROMPT_sk-secret1234567890abcdef_DO_NOT_LEAK';
  const nowIso = new Date().toISOString();
  writeFiles(dir, {
    '.claude/projects/demo/sess1.jsonl': `${[
      JSON.stringify({ timestamp: nowIso, message: { role: 'user', content: SECRET_PROMPT } }),
      JSON.stringify({ timestamp: nowIso, message: { model: 'claude-sonnet-4-20250514', usage: { input_tokens: 1200, output_tokens: 400, cache_read_input_tokens: 800 } } }),
    ].join('\n')}\n`,
    '.codex/sessions/2026/codex1.jsonl': `${JSON.stringify({
      timestamp: nowIso,
      payload: { model: 'gpt-5-codex', prompt: SECRET_PROMPT, info: { last_token_usage: { input_tokens: 1000, output_tokens: 500, cached_input_tokens: 200, total_tokens: 1500 } } },
    })}\n`,
  });

  const localScan = scanLocalAgentUsage({ homedir: dir, cacheTtlMs: 0 });
  assert.equal(localScan.buckets.length, 2);
  const report = getLiveAgentUsage(db, { homedir: dir, includeLocalScan: true, cacheTtlMs: 0 });
  assert.equal(report.privacy_note, 'metadata_only_no_prompts');
  assert.ok(report.totals.connected_agents >= 4);
  assert.ok(report.totals.today_tokens >= 3900);
  assert.ok(report.totals.est_cost_usd_today > 0);
  assert.equal(estimateCostUsd('ollama/qwen2.5-coder', { inputTokens: 10000, outputTokens: 2000 }), 0);

  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes('SUPER_SECRET_USER_PROMPT'), 'Prompt text must NEVER appear in usage telemetry');
  assert.ok(!serialized.includes('sk-secret'), 'Secrets must NEVER appear in usage telemetry');
}));

test('local usage cache respects the requested file and byte bounds', (t) => {
  const tmp = makeTempDir('ch-usage-cache-');
  t.after(tmp.cleanup);
  let now = new Date(2026, 10, 27, 23, 59, 59).getTime();
  t.mock.method(Date, 'now', () => now);
  const entry = `${JSON.stringify({ timestamp: new Date(now).toISOString(), message: { model: 'claude-sonnet', usage: { input_tokens: 100, output_tokens: 20 } } })}\n`;
  writeFiles(tmp.dir, { '.claude/projects/demo/a.jsonl': entry, '.claude/projects/demo/b.jsonl': entry });
  const scan = (bounds) => scanLocalAgentUsage({ homedir: tmp.dir, cacheTtlMs: 30000, ...bounds }).buckets[0];
  assert.equal(scan({ maxFilesPerAgent: 2 }).sessions_7d, 2);
  assert.equal(scan({ maxFilesPerAgent: 1 }).sessions_7d, 1);
  assert.equal(scan({ maxFilesPerAgent: 1, maxBytesPerFile: 1 }).today_tokens, 0);
  assert.equal(scan({ maxFilesPerAgent: 1 }).today_tokens, 120);
  assert.equal(scan({ maxFilesPerAgent: 2 }).today_tokens, 240);
  now += 2000;
  assert.equal(scan({ maxFilesPerAgent: 2 }).today_tokens, 0);
});

test('v3.0: MCP Profiles (16/36/57), Streamable HTTP /mcp security, and SDK createCollabHub', async () => {
  assert.equal(TOOLS.length, 57);
  assert.equal(getToolsForProfile('core').length, 16);
  assert.equal(getToolsForProfile('cockpit').length, 36);
  assert.equal(getToolsForProfile('full').length, 57);
  assert.equal(getToolsForProfile('full', ['collab_roster', 'collab_usage']).length, 2);
  assert.equal(MCP_PROFILES.core.length, 16);
  assert.equal(MCP_PROFILES.cockpit.length, 36);
  const coreSet = new Set(MCP_PROFILES.core);
  const cockpitSet = new Set(MCP_PROFILES.cockpit);
  const fullSet = new Set(TOOLS.map((t) => t.name));
  for (const name of coreSet) assert.ok(cockpitSet.has(name), `core tool ${name} must be in cockpit`);
  for (const name of cockpitSet) assert.ok(fullSet.has(name), `cockpit tool ${name} must be in full`);
  assert.ok(coreSet.has('collab_worktree_review') && coreSet.has('collab_record_handoff'));
  assert.ok(cockpitSet.has('collab_mcp_call_tool') && cockpitSet.has('collab_evolve'));

  await withCollabHub({ prefix: 'ch-http-mcp-' }, async ({ url }) => {
    const infoRes = await fetch(`${url}/mcp`);
    assert.equal(infoRes.status, 200);
    assert.equal((await infoRes.json()).transport, 'streamable-http');

    assert.equal((await mcpPost(`${url}/mcp`, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await mcpPost(`${url}/mcp`, 'hello', { 'Content-Type': 'text/plain' })).status, 415);

    const initRes = await mcpPost(`${url}/mcp?profile=core`, {
      jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Kiro IDE', version: '1.0' } },
    });
    assert.equal(initRes.status, 200);
    const sessId = initRes.headers.get('mcp-session-id');
    assert.ok(sessId);

    const listRes = await mcpPost(`${url}/mcp?profile=core`, { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }, { 'Mcp-Session-Id': sessId });
    assert.equal((await listRes.json()).result.tools.length, 16);

    const usageRes = await fetch(`${url}/api/usage/live?local=0`);
    assert.equal(usageRes.status, 200);
    assert.ok((await usageRes.json()).agents.some((a) => a.agent_id === 'kiro'));
    assert.equal((await fetch(`${url}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': sessId } })).status, 204);
  });
});

test('v3.0: Outbound Webhooks SSRF guard, secret_env guard, 6 formats & HMAC-SHA256', () => withTempDb('ch-whk-', async ({ db }) => {
  const invalidHooks = [
    [{ name: 'bad-local', url: 'https://127.0.0.1:9000/hook' }, undefined, /SSRF|allowed|https|blocked|private/i],
    [{ name: 'bad-meta', url: 'https://169.254.169.254/latest' }, undefined, /SSRF|blocked|private/i],
    [{ name: 'bad-http', url: 'http://hooks.example.com/abc' }, undefined, /https/i],
    [{ name: 'bad-secret', url: 'https://hooks.example.com/abc', secretEnv: 'literal_secret_value' }, { validateUrl: async () => {} }, /secret_env/i],
  ];
  for (const [args, deps, errRe] of invalidHooks) await assert.rejects(saveWebhook(db, args, deps), errRe);

  for (const fmt of ['slack', 'discord', 'feishu', 'dingtalk', 'telegram', 'generic']) {
    assert.equal(typeof formatWebhookPayload(fmt, { event_type: 'task.completed', actor: 'codex', task_id: 't1', payload: { ok: true } }), 'object');
  }

  await withEnv({ TEST_HUB_WEBHOOK_SECRET: 'top-secret-signing-key' }, async () => {
    const hook = await saveWebhook(db, {
      name: 'prod-slack', format: 'slack', url: 'https://hooks.example.com/services/demo',
      secretEnv: 'TEST_HUB_WEBHOOK_SECRET', events: ['task.*'],
    }, { validateUrl: async () => {} });

    let capturedHeaders = null, capturedBody = null;
    const delivery = await deliverWebhook(db, hook.webhook_id, { event_type: 'task.completed', actor: 'codex', payload: { ok: true } }, {
      validateUrl: async () => {},
      fetch: async (_u, init) => { capturedHeaders = init.headers; capturedBody = init.body; return new Response('ok', { status: 200 }); },
    });
    assert.equal(delivery.ok, true);
    const expectedHmac = `sha256=${createHmac('sha256', 'top-secret-signing-key').update(capturedBody, 'utf8').digest('hex')}`;
    assert.equal(capturedHeaders['X-CollabHub-Signature-256'], expectedHmac);
    assert.equal(listWebhooks(db).length, 1);
    assert.equal(deleteWebhook(db, hook.webhook_id).deleted, true);
  });
}));

test('v3.0: Guided Setup Wizard (.bak + Claude statusLine) & Cross-Platform Autostart Planner', () => withTempDb('ch-setup-', async ({ dir, db }) => {
  const cursorCfg = path.join(dir, '.cursor', 'mcp.json');
  const claudeCfg = path.join(dir, '.claude', 'settings.json');
  writeFiles(dir, {
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { unrelated: { command: 'echo', args: ['hi'] } } }, null, 2),
    '.claude/settings.json': JSON.stringify({ theme: 'dark' }, null, 2),
  });

  const sharedOpts = {
    profile: 'cockpit', homedir: dir, discoveryDeps: NOOP_DISCOVER_DEPS,
    clientSpecs: [{ id: 'cursor', name: 'Cursor', format: 'json', rootKey: 'mcpServers', paths: [cursorCfg] }],
  };
  const plan = await planSetup(db, sharedOpts);
  assert.equal(plan.dry_run, true);
  assert.equal(plan.detected_clients[0].server_count, 1);
  assert.equal(plan.claude_statusline.will_write, true);

  const applied = await applySetup(db, { ...sharedOpts, confirmed: true });
  assert.equal(applied.dry_run, false);
  assert.equal(applied.client_syncs[0].ok, true);
  assert.equal(applied.client_syncs[0].backup_created, true);
  assert.equal(applied.claude_statusline.ok, true);

  const updatedCursor = JSON.parse(fs.readFileSync(cursorCfg, 'utf8'));
  assert.ok(updatedCursor.mcpServers.unrelated);
  assert.ok(updatedCursor.mcpServers['collab-hub']);
  assert.ok(JSON.parse(fs.readFileSync(claudeCfg, 'utf8')).statusLine.command.includes('hud --format statusline'));

  const macPlan = planAutostart({ platform: 'darwin', homedir: dir });
  const linPlan = planAutostart({ platform: 'linux', homedir: dir });
  const winPlan = planAutostart({ platform: 'win32', homedir: dir });
  assert.ok(macPlan.content.includes('io.github.mortal7520.collab-hub'));
  assert.ok(linPlan.content.includes('[Service]') && linPlan.content.includes('COLLAB_HUB_HOME'));
  assert.equal(winPlan.manager, 'schtasks');
}));

test('v3.0: Capability & Model-Strength Smart Router (bilingual classification, strength scoring & /api/route/*)', async () => {
  assert.equal(TASK_CATEGORIES.length, 10);
  assert.equal(classifyTaskIntent({ prompt: '编写双语 README 与产品推广文案', role: 'synthesizer' }).category, 'copywriting');
  const secCls = classifyTaskIntent({ prompt: 'Audit SSRF and CSRF security boundaries', role: 'reviewer' });
  assert.equal(secCls.category, 'security_audit');
  assert.equal(secCls.complexity, 'high');
  assert.equal(classifyTaskIntent({ prompt: 'Fix Ubuntu WSL Docker bash CI failure', role: 'tester' }).category, 'linux_ops');
  assert.equal(classifyTaskIntent({ prompt: 'quick typo fix', role: 'implementer' }).complexity, 'low');

  await withCollabHub({ prefix: 'ch-router-' }, async ({ db, url }) => {
    seedRoster(db, [
      ['dsh', 'dsh-baton', 'online', 'WSL ok'], ['muse', 'muse-tailnet', 'online', 'Tailnet ok'],
      ['agy', 'desktop-native', 'online', 'Active'], ['codex', 'desktop-native', 'online', 'Active'], ['claude', 'desktop-native', 'online', 'Active'],
    ]);

    const copyPlan = planDispatch(db, { role: 'synthesizer', prompt: '撰写双语 README 和推广文案' });
    assert.ok(['agy', 'claude'].includes(copyPlan.recommended.member));
    assert.ok(copyPlan.recommended.routing_reasons.length >= 1);
    assert.equal(planDispatch(db, { role: 'reviewer', prompt: 'Deep security audit of SSRF & HMAC boundaries', strategy: 'quality' }).recommended.member, 'codex');
    assert.equal(planDispatch(db, { role: 'implementer', prompt: 'Fix Linux Docker bash CI workflow' }).recommended.member, 'dsh');

    await handleToolCall(db, 'collab_agent_register', {
      agent_id: 'ollama-qwen', name: 'Ollama Qwen', driver: 'openai-http', roles: ['researcher', 'synthesizer'],
      config: { base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
    });
    upsertMemberStatus(db, { member: 'ollama-qwen', channel: 'openai-http', state: 'online', detail: 'Local' });
    assert.equal(planDispatch(db, { role: 'researcher', prompt: 'quick format summary', strategy: 'cost' }).recommended.member, 'ollama-qwen');

    const matRes = await fetch(`${url}/api/route/matrix`);
    assert.equal(matRes.status, 200);
    const matJson = await matRes.json();
    assert.equal(matJson.categories.length, 10);
    assert.ok(matJson.matrix.some((m) => m.member === 'ollama-qwen' && m.cost_tier === 'free'));

    const recRes = await mcpPost(`${url}/api/route/recommend`, { role: 'reviewer', prompt: 'Security audit of SSRF' }, { 'X-CollabHub-CSRF': '1' });
    assert.equal(recRes.status, 200);
    assert.equal((await recRes.json()).recommended.member, 'codex');
    assert.ok(buildCapabilityMatrix([{ member: 'codex', config: {} }])[0].top_strengths.length === 3);
    assert.equal(getAgentCapabilityProfile({ member: 'agy' }).tier, 'flagship');
    assert.ok(scoreAgentForTask({ member: 'ollama-local', config: { model: 'ollama/qwen' } }, { category: 'fast_cheap', strategy: 'cost' }).delta > 0);
  });
});

test('v3.0: Cross-IDE Native Resident Plugin Installer (VS Code/Cursor/Windsurf/AGY/Kiro) & extension manifest', () => withTempDir('ch-plugins-', (dir) => {
  const agyExtRoot = path.join(dir, '.antigravity', 'extensions');
  const extDirs = [
    '.vscode/extensions', '.cursor/extensions',
    '.antigravity/extensions/mortal7520.collab-hub-3.0.0',
    '.antigravity/extensions/mortal7520.collab-hub-3.1.0',
    '.antigravity/extensions/mortal7520.collab-hub-3.0.0.bak.1700000',
  ];
  for (const sub of extDirs) fs.mkdirSync(path.join(dir, sub), { recursive: true });

  assert.equal(getIdeExtensionTargets({ homedir: dir }).length, 5);
  const plan = planPluginInstall({ homedir: dir });
  assert.equal(plan.dry_run, true);
  assert.equal(plan.source_exists, true);
  assert.equal(plan.ides.filter((i) => i.detected).length, 3);

  const applied = installNativePlugins({ confirmed: true, homedir: dir });
  assert.equal(applied.dry_run, false);
  assert.equal(applied.installed_count, 3);
  for (const id of ['vscode', 'cursor', 'antigravity']) {
    const r = applied.results.find((x) => x.id === id);
    assert.equal(r.installed, true);
    assert.ok(fs.existsSync(path.join(r.install_dir, 'extension.js')));
    assert.ok(fs.existsSync(path.join(r.install_dir, 'package.json')));
  }
  const agyRes = applied.results.find((x) => x.id === 'antigravity');
  assert.deepEqual([...(agyRes.pruned_old_versions || [])].sort(), ['mortal7520.collab-hub-3.0.0', 'mortal7520.collab-hub-3.1.0']);
  assert.equal(fs.existsSync(path.join(agyExtRoot, 'mortal7520.collab-hub-3.0.0')), false);
  assert.equal(fs.existsSync(path.join(agyExtRoot, 'mortal7520.collab-hub-3.1.0')), false);
  assert.equal(fs.existsSync(path.join(agyExtRoot, 'mortal7520.collab-hub-3.0.0.bak.1700000')), true);
  const extPkg = JSON.parse(fs.readFileSync(path.resolve('extensions/collab-hub-vscode/package.json'), 'utf8'));
  assert.equal(extPkg.name, 'collab-hub');
  assert.ok(extPkg.contributes.views.collabhub.length === 1);
  assert.equal(planPluginInstall({ ides: [], homedir: dir }).ides.filter((i) => i.will_install).length, 0);
}));

test('v3.0 regressions: router fast-tier order, task token rollup, /mcp 404 session, webhook redaction & fail-closed signing, autostart escaping', async () => {
  for (const [member, model] of [['custom-mini', 'gpt-5-mini'], ['custom-flash', 'gemini-2.5-flash'], ['custom-haiku', 'claude-4-haiku']]) {
    assert.equal(getAgentCapabilityProfile({ member, config: { model } }).tier, 'fast');
  }

  await withCollabHub({ prefix: 'ch-reg-' }, async ({ db, url, dir }) => {
    insertTask(db, {
      taskId: 't_reg_tok_1', projectDir: dir, member: 'codex', role: 'reviewer', channel: 'codex-bridge',
      title: 'Audit PR', prompt: 'Audit security', state: 'completed',
      evidenceJson: { usage: { prompt_tokens: 2500, completion_tokens: 1200, total_tokens: 3700 } },
    });
    const codexRow = getLiveAgentUsage(db, { includeLocalScan: false, homedir: dir }).agents.find((a) => a.agent_id === 'codex');
    assert.ok(codexRow, 'codex task ledger row should appear in live usage');
    assert.equal(codexRow.task_tokens, 3700);
    assert.ok(codexRow.today_tokens >= 3700);

    // Streamable HTTP /mcp session checks
    assert.equal((await mcpPost(`${url}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { 'Mcp-Session-Id': 'nonexistent-session-id' })).status, 404);
    assert.equal((await mcpPost(`${url}/mcp`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'collab_roster', arguments: {} } })).status, 400);
    assert.equal((await fetch(`${url}/mcp`, { headers: { Accept: 'text/event-stream' } })).status, 405);

    // Empty `clients: []` stays empty in planSetup
    const cursorCfg = path.join(dir, '.cursor', 'mcp.json');
    writeFiles(dir, { '.cursor/mcp.json': '{"mcpServers":{}}' });
    const setupEmpty = await planSetup(db, {
      clients: [], homedir: dir, discoveryDeps: NOOP_DISCOVER_DEPS,
      clientSpecs: [{ id: 'cursor', name: 'Cursor', format: 'json', rootKey: 'mcpServers', paths: [cursorCfg] }],
    });
    assert.deepEqual(setupEmpty.target_clients, []);

    // Webhook credential rejection, URL redaction, and fail-closed missing secret_env
    await assert.rejects(saveWebhook(db, { name: 'bad-userinfo', url: 'https://user:pass@hooks.example.com/a' }, { validateUrl: async () => {} }), /credentials|userinfo/i);
    await assert.rejects(saveWebhook(db, { name: 'bad-qtok', url: 'https://hooks.example.com/hook?token=abc123' }, { validateUrl: async () => {} }), /query parameter|secret_env/i);
    let saved;
    await withEnv({ REG_HOOK_SIGN_SECRET: 'reg-secret-value' }, async () => {
      saved = await saveWebhook(db, {
        name: 'redacted-hook', format: 'slack',
        url: 'https://hooks.example.com/services/T0000000000000000/B1111111111111111/SUPERSECRETSEGMENT999',
        secretEnv: 'REG_HOOK_SIGN_SECRET',
      }, { validateUrl: async () => {} });
    });
    assert.ok(!saved.url.includes('SUPERSECRETSEGMENT999'));
    assert.ok(listWebhooks(db).every((h) => !h.url.includes('SUPERSECRETSEGMENT999')));
    await assert.rejects(
      deliverWebhook(db, saved.webhook_id, { event_type: 'task.completed', payload: {} }, {
        validateUrl: async () => ({ parsed: new URL('https://hooks.example.com/hook') }),
        fetch: async () => new Response('ok', { status: 200 }),
      }),
      /secret env.*not set|refusing unsigned/i,
    );

    // Autostart validation & escaping
    assert.throws(() => planAutostart({ platform: 'linux', workspaceRoot: '/tmp/bad\nExecStart=evil' }), /control character/i);
    assert.ok(planAutostart({ platform: 'linux', homedir: dir, workspaceRoot: '/tmp/foo%bar' }).content.includes('/tmp/foo%%bar'));
    assert.ok(planAutostart({ platform: 'win32', port: 5399 }).preview.includes('--port 5399'));
  });
});

test('v3.0 chat-adjacent embedding: inline chat-strip MCP App, GET /api/route/recommend, MV3 browser companion & IDE chatParticipant', async () => {
  const vm = await import('node:vm');
  await withCollabHub({ prefix: 'ch-embed-' }, async ({ db, url, dir }) => {
    const resList = await handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} });
    const uris = resList.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('ui://collab-hub/cockpit.html') && uris.includes('ui://collab-hub/chat-strip.html'));

    const stripRead = await handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'ui://collab-hub/chat-strip.html' } });
    assert.equal(stripRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    const html = stripRead.result.contents[0].text;
    const m = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
    assert.ok(m, 'chat-strip inline script must exist');
    new vm.Script(m[1]);
    assert.ok(html.includes('ui/update-model-context'));

    assert.equal(TOOLS.find((t) => t.name === 'collab_plan')._meta.ui.resourceUri, 'ui://collab-hub/chat-strip.html');
    assert.equal(TOOLS.find((t) => t.name === 'collab_usage')._meta.ui.resourceUri, 'ui://collab-hub/chat-strip.html');
    assert.equal(TOOLS.length, 57);

    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'Active' });
    const getRoute = await fetch(`${url}/api/route/recommend?prompt=Audit+SSRF&strategy=quality`);
    assert.equal(getRoute.status, 200);
    const routeJson = await getRoute.json();
    assert.ok(routeJson.recommended?.member && Array.isArray(routeJson.recommended.routing_reasons));

    const stripHttp = await fetch(`${url}/chat-strip`);
    assert.equal(stripHttp.status, 200);
    assert.ok((await stripHttp.text()).includes('CollabHub In-Chat HUD'));

    const mv3 = JSON.parse(fs.readFileSync(path.resolve('extensions/collab-hub-browser/manifest.json'), 'utf8'));
    assert.equal(mv3.manifest_version, 3);
    assert.ok(mv3.host_permissions.every((h) => /^http:\/\/(127\.0\.0\.1|localhost):/.test(h)));
    assert.ok(fs.readFileSync(path.resolve('extensions/collab-hub-browser/content.js'), 'utf8').includes('attachShadow'));

    const vsPkg = JSON.parse(fs.readFileSync(path.resolve('extensions/collab-hub-vscode/package.json'), 'utf8'));
    assert.ok(vsPkg.contributes.viewsContainers.panel.some((p) => p.id === 'collabhub-panel'));
    assert.ok(vsPkg.contributes.chatParticipants.some((p) => p.name === 'collabhub'));
    assert.ok(fs.existsSync(path.resolve('extensions/terminal-hud/tmux-sidebar.sh')));

    // Windows UTF-8 BOM JSON config tolerance across setup & mcp-hub
    const bomMcp = path.join(dir, 'bom-cursor.json');
    writeFiles(dir, {
      '.claude/settings.json': `\uFEFF${JSON.stringify({ theme: 'dark', statusLine: { type: 'command', command: 'echo ok' } })}`,
      'bom-cursor.json': `\uFEFF${JSON.stringify({ mcpServers: { existing: { command: 'node', args: ['a.js'] } } })}`,
    });
    const bomPlan = await planSetup(db, {
      homedir: dir, discoveryDeps: NOOP_DISCOVER_DEPS,
      clientSpecs: [{ id: 'cursor', name: 'Cursor', format: 'json', rootKey: 'mcpServers', paths: [bomMcp] }],
    });
    assert.equal(bomPlan.claude_statusline.parse_error, null);
    assert.equal(bomPlan.claude_statusline.current_command, 'echo ok');
    assert.equal(bomPlan.detected_clients[0].server_count, 1);
  });
});

test('overlapping telemetry windows share the ledger and obey authorization and writer changes', async (t) => {
  const tmp = makeTempDir('collabhub-v3-');
  const dbPath = path.join(tmp.dir, 'hub.db');
  const db = openHubDb(dbPath);
  const writer = new DatabaseSync(dbPath);
  t.after(() => { writer.close(); db.close(); tmp.cleanup(); });
  const add = (id, daysAgo, state, evidence) => {
    const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
    insertTask(writer, { taskId: id, projectDir: '.', member: 'claude', role: 'tester', channel: 'claude-cli', title: 'test', prompt: '', state, createdAt: at, updatedAt: at, evidenceJson: evidence });
  };
  add('today', 0, 'completed', { model: '__proto__', usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 5 } });
  add('week', 2, 'stalled', { usage: { prompt_tokens: 9, completion_tokens: 1 } });
  add('month', 20, 'failed', { usage: { total_tokens: 3 } });
  const read = () => computeTelemetryWindows(db, [30, 14, 7, 1]);
  const windows = read();
  const report = computeAgentTelemetry(db);
  report.agents.claude.total_tokens = 0;
  assert.equal(read().get(30).agents.claude.total_tokens, 25);
  assert.throws(() => { windows.get(30).agents.claude.total_tokens = 0; }, TypeError);
  assert.deepEqual([...windows.values()].map((x) => [x.total_tasks, x.total_tokens]), [[3, 25], [2, 22], [2, 22], [1, 12]]);
  assert.equal(windows.get(1).agents.claude.models.__proto__.runs, 1);
  assert.equal(Object.prototype.runs, undefined);
  assert.equal(getLiveAgentUsage(db, { includeLocalScan: false }, windows).totals.today_tokens, 12);
  assert.equal(getLiveAgentUsage(db, { includeLocalScan: false }, new Map()).totals.today_tokens, 12);
  assert.deepEqual([...computeTelemetryWindows(writer, [30, 14, 7, 1])], [...windows]);
  add('another', 0, 'running', { usage: { input_tokens: 'invalid', cached_tokens: 6, output_tokens: 2 } });
  assert.equal(read().get(1).agents.claude.active, 1);
  assert.equal(read().get(1).agents.claude.total_tokens, 20);
  db.exec('BEGIN');
  db.exec("DELETE FROM tasks WHERE task_id = 'month'");
  assert.equal(read().get(30).total_tasks, 3);
  db.exec('ROLLBACK');
  assert.equal(read().get(30).total_tasks, 4);
  await t.test('a changed authorizer bypasses cached telemetry', { skip: typeof db.setAuthorizer !== 'function' }, () => {
    db.setAuthorizer((op, table) => (op === constants.SQLITE_READ && table === 'tasks' ? constants.SQLITE_DENY : constants.SQLITE_OK));
    assert.throws(() => read(), /prohibited|authorized/i);
    assert.throws(() => computeAgentTelemetry(db), /prohibited|authorized/i);
    db.setAuthorizer(null);
    assert.deepEqual(computeAgentTelemetry(db), read().get(30));
  });
});

test('v3 autostart status resolves the dedicated provider route', () => withHubDb((db) => withDashboard(db, { enableWorktreeWatcher: false }, async ({ get }) => {
  const status = await get('/api/autostart/status');
  assert.equal(status.status, 200);
  assert.equal(typeof status.json.platform, 'string');
})));
