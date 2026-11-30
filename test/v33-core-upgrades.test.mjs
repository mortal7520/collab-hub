/**
 * CollabHub v3.3.0 - Universal core upgrade regression suite:
 *  1. Codex TOML `.env` sub-table parser & sync upsert fix
 *  2. Zero-dependency Headroom-inspired Context Compressor (`compressContextPayload`, `collab_usage`, `handoff`)
 *  3. Caura-inspired Governed Shared Memory (`trust_tier`, `supersedes_slug` / `superseded_by`, Session Brief)
 *  4. Fallow-inspired Architecture Graph Health (`analyzeArchitectureHealth`, opt-in `quality_audit` `includeArchHealth`)
 *  5. HTTP routes (`/api/graph/arch-health`, `/api/context/compress`, `/api/memory*`) & schema/tool invariants
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { compressContextPayload } from '../src/context-compressor.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb } from '../src/db.mjs';
import { analyzeArchitectureHealth } from '../src/dual-graph.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import {
  buildMcpHubSnapshot, parseCodexTomlMcpServers, registerMcpServer, syncMcpToClient,
} from '../src/mcp-hub.mjs';
import { MCP_PROFILES, TOOLS, getToolsForProfile, handleToolCall } from '../src/mcp-server.mjs';
import {
  MEMORY_TRUST_TIERS, listMemoryNotes, searchMemoryNotes, writeMemoryNote,
} from '../src/memory.mjs';
import { auditDeliverableQuality } from '../src/quality-gate.mjs';
import { listRecipes } from '../src/recipes.mjs';
import { buildSessionBrief } from '../src/session-hooks.mjs';

function makeTempDir(prefix = 'collabhub-v33-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('v3.3 MCP Hub: Codex TOML .env sub-table parsing attaches env_keys cleanly without phantom servers', () => {
  const tmp = makeTempDir('ch-v33-toml-');
  const db = openHubDb(':memory:');
  try {
    const codexToml = path.join(tmp.dir, 'config.toml');
    fs.writeFileSync(codexToml, [
      'model = "gpt-5"',
      '',
      '[mcp_servers.alpha-tool]',
      'command = "python"',
      'args = ["-m", "alpha_tool"]',
      '',
      '[mcp_servers.alpha-tool.env]',
      'PYTHONUTF8 = "1"',
      'ALPHA_HOME = "${HOME}/alpha"',
      '',
      '[mcp_servers."my.dotted"]',
      'url = "https://example.com/mcp"',
      '',
      '[mcp_servers."my.dotted".env]',
      'CUSTOM_HEADER_ENV = "1"',
      '',
    ].join('\n'), 'utf8');

    const parsed = parseCodexTomlMcpServers(fs.readFileSync(codexToml, 'utf8'));
    assert.equal(Object.hasOwn(parsed, 'alpha-tool.env'), false);
    assert.equal(Object.hasOwn(parsed, 'my.dotted.env'), false);
    assert.equal(parsed['alpha-tool'].command, 'python');
    assert.deepEqual(parsed['alpha-tool'].env_keys, ['ALPHA_HOME', 'PYTHONUTF8']);
    assert.equal(parsed['my.dotted'].url, 'https://example.com/mcp');
    assert.deepEqual(parsed['my.dotted'].env_keys, ['CUSTOM_HEADER_ENV']);

    const clientSpecs = [{ id: 'codex', name: 'Codex', format: 'toml', rootKey: 'mcp_servers', paths: [codexToml] }];
    const snap = buildMcpHubSnapshot(db, { clientSpecs });
    assert.equal(snap.servers.some((s) => s.id.endsWith('.env')), false);

    registerMcpServer(db, {
      id: 'alpha-tool',
      name: 'alpha-tool',
      transport: 'stdio',
      command: 'python3',
      args: ['-m', 'alpha_tool.mcp'],
      env_keys: ['PYTHONUTF8', 'EXTRA_KEY'],
      tags: ['tools'],
      group_name: 'tools',
    });

    const dry = syncMcpToClient(db, { clientId: 'codex', serverIds: ['alpha-tool'], confirmed: false, clientSpecs });
    assert.equal(dry.mode, 'dry_run');
    assert.equal(dry.applied, false);
    assert.ok(dry.diff_preview.includes('EXTRA_KEY'));

    const applied = syncMcpToClient(db, { clientId: 'codex', serverIds: ['alpha-tool'], confirmed: true, clientSpecs });
    assert.equal(applied.mode, 'applied');
    assert.equal(applied.applied, true);
    const rewritten = fs.readFileSync(codexToml, 'utf8');
    const envMatches = rewritten.match(/\[mcp_servers\.alpha-tool\.env\]/g) || [];
    assert.equal(envMatches.length, 1);
    const reparsed = parseCodexTomlMcpServers(rewritten);
    assert.equal(reparsed['alpha-tool'].command, 'python3');
    assert.deepEqual(reparsed['alpha-tool'].env_keys, ['EXTRA_KEY', 'PYTHONUTF8']);
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v3.3 Headroom Context Compressor: folds JSON tables, deduplicates logs preserving errors, trims diffs, integrates MCP & handoff', async () => {
  const db = openHubDb(':memory:');
  const tmp = makeTempDir('ch-v33-comp-');
  try {
    const uniformRows = Array.from({ length: 20 }, (_, i) => ({
      id: `item_${i}`,
      repository: `owner/project-${i}`,
      stars: 1000 + i * 50,
      language: 'TypeScript',
      description: 'Autonomous multi-agent coding harness repository entry with metadata',
      emptyNote: '',
      unusedNull: null,
    }));
    const rawPrettyJson = JSON.stringify({ query: 'agent harness', items: uniformRows }, null, 2);
    const jsonComp = compressContextPayload(rawPrettyJson);
    assert.equal(jsonComp.mode_used, 'json');
    assert.ok(jsonComp.techniques.includes('json_schema_fold'));
    assert.ok(jsonComp.saved_pct >= 40, `Expected >=40% JSON savings, got ${jsonComp.saved_pct}%`);
    const parsedFold = JSON.parse(jsonComp.text);
    assert.equal(parsedFold.items._total, 20);
    assert.ok(Array.isArray(parsedFold.items._schema));

    const logLines = [];
    for (let i = 0; i < 24; i += 1) {
      logLines.push(`2026-11-30T10:00:${String(i).padStart(2, '0')}Z INFO worker-${i % 3} heartbeat pid=${1000 + i} request_id=abc${i}def012345`);
    }
    logLines.push('2026-11-30T10:01:00Z ERROR database lock wait timeout on task_123');
    logLines.push('2026-11-30T10:01:02Z FATAL aborting merge_queue transaction');
    const logComp = compressContextPayload(logLines.join('\n'), { mode: 'logs' });
    assert.equal(logComp.mode_used, 'logs');
    assert.ok(logComp.techniques.includes('log_dedup'));
    assert.ok(logComp.saved_pct >= 40, `Expected >=40% log savings, got ${logComp.saved_pct}%`);
    assert.ok(logComp.text.includes('ERROR database lock wait timeout'));
    assert.ok(logComp.text.includes('FATAL aborting merge_queue'));

    const diffText = [
      'diff --git a/src/demo.mjs b/src/demo.mjs',
      '--- a/src/demo.mjs',
      '+++ b/src/demo.mjs',
      '@@ -1,15 +1,16 @@',
      ' const a = 1;',
      ' const b = 2;',
      ' const c = 3;',
      ' const d = 4;',
      ' const e = 5;',
      ' const f = 6;',
      '-const oldVal = true;',
      '+const newVal = true;',
      ' export { a, b };',
    ].join('\n');
    const diffComp = compressContextPayload(diffText);
    assert.equal(diffComp.mode_used, 'diff');
    assert.ok(diffComp.techniques.includes('diff_context_trim'));
    assert.ok(diffComp.text.includes('unchanged lines'));
    assert.ok(diffComp.text.includes('-const oldVal = true;'));
    assert.ok(diffComp.text.includes('+const newVal = true;'));

    const mcpRes = await handleToolCall(db, 'collab_usage', { action: 'compress_context', payload: uniformRows });
    assert.equal(mcpRes.mode_used, 'json');
    assert.ok(mcpRes.saved_tokens_est > 0);

    const projDir = path.join(tmp.dir, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    const pack = buildHandoffPack(db, { projectDir: projDir, workspaceRoot: tmp.dir, compress: true });
    assert.ok(pack.compression && typeof pack.compression.saved_chars === 'number');
    assert.ok(pack.cache_prefix_sha256 && pack.cache_prefix_sha256.length === 64);
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v3.3 Caura Governed Memory: trust_tier validation, atomic supersedes_slug lineage, filtered recall & Session Brief', () => {
  const tmp = makeTempDir('ch-v33-mem-');
  const db = openHubDb(':memory:');
  try {
    const ws = path.join(tmp.dir, 'ws');
    const memDir = path.join(tmp.dir, 'mem');
    const projDir = path.join(ws, 'gov-proj');
    fs.mkdirSync(projDir, { recursive: true });

    assert.deepEqual([...MEMORY_TRUST_TIERS], ['speculative', 'observed', 'verified']);
    assert.throws(
      () => writeMemoryNote(db, { project: 'gov-proj', title: 'Bad', content: 'x', trustTier: 'bogus', memoryDir: memDir }),
      /Invalid trust_tier/i,
    );
    assert.throws(
      () => writeMemoryNote(db, { project: 'gov-proj', slug: 'same-slug', title: 'Self', content: 'x', supersedesSlug: 'same-slug', memoryDir: memDir }),
      /cannot supersede itself/i,
    );

    const plainNote = writeMemoryNote(db, {
      project: 'gov-proj', slug: 'baseline-note', title: 'Baseline Note', content: 'Standard project conventions.', memoryDir: memDir,
    });
    const plainMd = fs.readFileSync(plainNote.file_path, 'utf8');
    assert.equal(plainMd.includes('trust_tier:'), false);
    assert.equal(plainMd.includes('superseded_by:'), false);

    const v1 = writeMemoryNote(db, {
      project: 'gov-proj',
      slug: 'auth-choice',
      title: 'Auth Choice v1',
      content: 'Use cookie token legacy draft',
      trustTier: 'speculative',
      memoryDir: memDir,
    });
    assert.equal(v1.trust_tier, 'speculative');

    const v2 = writeMemoryNote(db, {
      project: 'gov-proj',
      slug: 'auth-choice-v2',
      title: 'Auth Choice v2',
      content: 'Use signed header token enforced',
      trustTier: 'verified',
      supersedesSlug: 'auth-choice',
      memoryDir: memDir,
    });
    assert.equal(v2.trust_tier, 'verified');
    assert.equal(v2.supersedes_slug, 'auth-choice');
    assert.equal(v2.superseded_target_found, true);

    const activeList = listMemoryNotes(db, { project: 'gov-proj' });
    assert.equal(activeList.some((n) => n.slug === 'auth-choice'), false);
    assert.equal(activeList.some((n) => n.slug === 'auth-choice-v2' && n.trust_tier === 'verified'), true);

    const fullList = listMemoryNotes(db, { project: 'gov-proj', includeSuperseded: true });
    const oldRow = fullList.find((n) => n.slug === 'auth-choice');
    assert.equal(oldRow?.superseded_by, 'auth-choice-v2');

    const activeSearch = searchMemoryNotes(db, { query: 'token', project: 'gov-proj' });
    assert.equal(activeSearch.length, 1);
    assert.equal(activeSearch[0].slug, 'auth-choice-v2');

    const verifiedOnly = listMemoryNotes(db, { project: 'gov-proj', minTrustTier: 'verified' });
    assert.deepEqual(verifiedOnly.map((n) => n.slug), ['auth-choice-v2']);

    const v1Md = fs.readFileSync(v1.file_path, 'utf8');
    assert.ok(v1Md.includes('superseded_by: "auth-choice-v2"'));

    const brief = buildSessionBrief(db, { projectDir: projDir, workspaceRoot: ws, client: 'antigravity' });
    assert.ok(brief.brief.includes('[verified] Auth Choice v2'));
    assert.equal(brief.brief.includes('Auth Choice v1'), false);
    assert.equal(brief.brief.includes('\u00b7'), false);
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v3.3 Fallow Architecture Health: detects circular imports, complexity hotspots & duplicates when enabled', async () => {
  const tmp = makeTempDir('ch-v33-arch-');
  const db = openHubDb(':memory:');
  try {
    const ws = path.join(tmp.dir, 'ws');
    const badProj = path.join(ws, 'bad-arch');
    const cleanProj = path.join(ws, 'clean-arch');
    fs.mkdirSync(path.join(badProj, 'src'), { recursive: true });
    fs.mkdirSync(path.join(badProj, 'test'), { recursive: true });
    fs.mkdirSync(path.join(cleanProj, 'src'), { recursive: true });
    fs.mkdirSync(path.join(cleanProj, 'test'), { recursive: true });

    const sharedDupLines = [
      'const stepOne = normalizeInputValue(rawPayload.alpha, "default-alpha-config");',
      'const stepTwo = computeWeightedDigest(stepOne, rawPayload.beta, 42, "sha256");',
      'const stepThree = formatDeterministicSummary(stepOne, stepTwo, rawPayload.gamma);',
      'const stepFour = evaluateThresholdBounds(stepThree.score, 10, 90, stepTwo.weight);',
      'const stepFive = buildStructuredAuditEntry("normalized", stepFour, stepThree.meta);',
      'const stepSix = serializeCanonicalEnvelope(stepFive, stepFour.bounded, true);',
      'const stepSeven = verifyEnvelopeChecksum(stepSix, rawPayload.expectedChecksum);',
      'const stepEight = appendDiagnosticFooter(stepSix, stepSeven.verified, stepFour);',
    ].join('\n  ');

    const branches = Array.from({ length: 24 }, (_, idx) => `if (x === ${idx}) acc += ${idx + 1};`).join('\n  ');
    fs.writeFileSync(path.join(badProj, 'SPEC.md'), '# SPEC.md\n\n## Goal\nTest architecture health.\n');
    fs.writeFileSync(path.join(badProj, 'test', 'sample.test.mjs'), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    fs.writeFileSync(path.join(badProj, 'src', 'a.mjs'), [
      "import { bFn } from './b.mjs';",
      'export function aFn(x, rawPayload) {',
      '  let acc = bFn(x);',
      `  ${branches}`,
      `  ${sharedDupLines}`,
      '  return acc + stepEight.length;',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(badProj, 'src', 'b.mjs'), [
      "import { aFn } from './a.mjs';",
      'export function bFn(x) {',
      '  return x > 0 ? aFn(0, {}) : 1;',
      '}',
      'export function dupHolder(rawPayload) {',
      `  ${sharedDupLines}`,
      '  return stepEight;',
      '}',
    ].join('\n'));

    const arch = analyzeArchitectureHealth(db, { projectDir: badProj, workspaceRoot: ws, persistScan: true });
    assert.ok(arch.circular_count >= 1);
    assert.ok(arch.circular_dependencies[0].files.includes('src/a.mjs'));
    assert.ok(arch.circular_dependencies[0].files.includes('src/b.mjs'));
    assert.ok(arch.hotspot_count >= 1);
    assert.equal(arch.hotspots[0].name, 'aFn');
    assert.ok(arch.hotspots[0].cyclomatic >= 22);
    assert.ok(arch.duplicate_count >= 1);

    const mcpArch = await handleToolCall(db, 'collab_graph', { action: 'arch_health', project: 'bad-arch' });
    assert.ok(mcpArch.circular_count >= 1);

    // Default audit stays fast & leaves arch_health null unless opted in
    const qaDefault = auditDeliverableQuality(db, { projectDir: badProj, workspaceRoot: ws });
    assert.equal(qaDefault.arch_health, null);

    // Opt-in includeArchHealth: true triggers full structural findings
    const qaArch = auditDeliverableQuality(db, { projectDir: badProj, workspaceRoot: ws, includeArchHealth: true });
    assert.ok(qaArch.arch_health && qaArch.arch_health.circular_count >= 1);
    const rules = new Set(qaArch.findings.map((f) => f.rule));
    assert.equal(rules.has('circular-dependency'), true);
    assert.equal(rules.has('complexity-hotspot'), true);
    assert.equal(rules.has('duplicate-code-block'), true);

    fs.writeFileSync(path.join(cleanProj, 'SPEC.md'), '# SPEC.md\n\n## Goal\nClean acyclic service.\n');
    fs.writeFileSync(path.join(cleanProj, 'test', 'clean.test.mjs'), 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n');
    fs.writeFileSync(path.join(cleanProj, 'src', 'leaf.mjs'), 'export function add(a, b) { return a + b; }\n');
    fs.writeFileSync(path.join(cleanProj, 'src', 'entry.mjs'), "import { add } from './leaf.mjs';\nexport function run() { return add(2, 3); }\n");

    const qaClean = auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: ws, includeArchHealth: true });
    assert.equal(qaClean.arch_health.circular_count, 0);
    assert.equal(qaClean.arch_health.hotspot_count, 0);
    assert.equal(qaClean.arch_health.duplicate_count, 0);
    assert.ok(qaClean.score >= 90);
    assert.equal(qaClean.grade, 'A');
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v3.3 HTTP routes & core invariants: /api/graph/arch-health, /api/context/compress, /api/memory*, 57 tools, SCHEMA_VERSION=320 & 20 recipes', async () => {
  const tmp = makeTempDir('ch-v33-http-');
  const db = openHubDb(':memory:');
  let server = null;
  try {
    const ws = path.join(tmp.dir, 'ws');
    const memDir = path.join(tmp.dir, 'mem');
    const projDir = path.join(ws, 'http-proj');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'src', 'x.mjs'), "import { y } from './y.mjs';\nexport function x() { return y(); }\n");
    fs.writeFileSync(path.join(projDir, 'src', 'y.mjs'), "import { x } from './x.mjs';\nexport function y() { return x(); }\n");

    server = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      autoPoller: false,
      dispatchDeps: { workspaceRoot: ws, memoryDir: memDir },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const headers = { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: `http://127.0.0.1:${port}` };

    const archRes = await fetch(`http://127.0.0.1:${port}/api/graph/arch-health`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_dir: projDir }),
    });
    assert.equal(archRes.status, 200);
    const archJson = await archRes.json();
    assert.ok(archJson.circular_count >= 1);

    const rows = Array.from({ length: 12 }, (_, i) => ({ idx: i, status: 'ok', label: `entry_${i}_payload` }));
    const compRes = await fetch(`http://127.0.0.1:${port}/api/context/compress`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ payload: rows }),
    });
    assert.equal(compRes.status, 200);
    const compJson = await compRes.json();
    assert.equal(compJson.mode_used, 'json');
    assert.ok(compJson.saved_pct >= 20);

    await fetch(`http://127.0.0.1:${port}/api/memory/write`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project: 'http-proj', slug: 'm1', title: 'M1', content: 'old draft', trust_tier: 'speculative' }),
    });
    await fetch(`http://127.0.0.1:${port}/api/memory/write`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project: 'http-proj', slug: 'm2', title: 'M2', content: 'verified rule', trust_tier: 'verified', supersedes_slug: 'm1' }),
    });
    const memActive = await fetch(`http://127.0.0.1:${port}/api/memory?project=http-proj`).then((r) => r.json());
    assert.deepEqual(memActive.results.map((r) => r.slug), ['m2']);
    const memAll = await fetch(`http://127.0.0.1:${port}/api/memory?project=http-proj&include_superseded=true`).then((r) => r.json());
    assert.equal(memAll.results.length, 2);

    assert.equal(TOOLS.length, 57);
    assert.equal(MCP_PROFILES.core.length, 16);
    assert.equal(MCP_PROFILES.cockpit.length, 36);
    assert.equal(getToolsForProfile('full').length, 57);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 320);
    assert.equal(listRecipes(db).length, 20);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});
