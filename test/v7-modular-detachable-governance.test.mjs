import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync, spawn } from 'node:child_process';

import { getBusStreamKey, openHubDb, openHubDbReadOnly } from '../src/db.mjs';
import { analyzeArchitectureHealth, linkAssets, listAssets, scanProjectAssets, upsertAsset } from '../src/dual-graph.mjs';
import { buildGlanceState, collectHudSnapshot } from '../src/hud.mjs';
import { detectWorktreeCollisions } from '../src/collab-v4.mjs';
import { buildV5Topology } from '../src/collab-v5.mjs';
import {
  checkoutLogicalTaskAtomic, evaluateConstitutionalGate, saveRoutine,
  toggleFleetPause, triggerRoutine, upsertLogicalWorker,
} from '../src/collab-v6.mjs';
import { dispatchBackgroundTask } from '../src/executors.mjs';
import { writeMemoryNote, searchMemoryNotes } from '../src/memory.mjs';
import { recordImprovementItem, listImprovementItems } from '../src/self-evolution.mjs';
import { scanDiffForTestTampering } from '../src/diff-guards.mjs';
import { classifyTaskIntent } from '../src/router.mjs';
import { handleToolCall, handleMcpJsonRpcMessage, getToolsForProfile, resolveEffectiveMcpScope, isMutatingToolCall, TOOLS } from '../src/mcp-server.mjs';
import { handleStreamableMcpHttp } from '../src/routes-v3.mjs';
import { recoverInterruptedRestore } from '../src/packs/canary-upgrader/index.mjs';
import { createCollabRoom, listCollabRooms } from '../src/workspace-room.mjs';
import { listApprovalRequests } from '../src/approval-gates.mjs';
import { handleV7Routes, applyAuditedModuleOverride } from '../src/routes-v7.mjs';
import { APPROVAL_POLICY_MODES, defaultPolicy, loadPolicy } from '../src/config.mjs';
import { createWorktree } from '../src/worktree.mjs';
import { validateMergeQueue, processMergeQueue, speculativeMergeTree } from '../src/merge-queue.mjs';
import { runModuleCli } from '../src/cli-module.mjs';
import {
  acquireExclusiveLock, releaseOwnedLock, loadModuleRegistry, readModuleInventory, reconcileModuleStatus,
  resolveSlotProvider, setLocalModuleOverride, validateModuleManifest, analyzeSqlQueries,
  withPackTableGuard, withMigrationSqlAuthorizer, isCapabilityActive, clearAllCapabilities,
  ensureKernelPacksBooted, resetKernelBootState, callCapabilitySync, callCapability,
  bootAllEnabledPacks, packModulesBundle, verifyModulesBundle, verifyDeclaredCapabilities,
  detectPackImportViolations, isDirectoryCaseInsensitive, isSqliteMemoryTarget, jcsStringify,
} from '../src/kernel/index.mjs';
import {
  REPO_ROOT, assertProps, fileIdentity, mkDir, readCol, sha256,
  withEnv, withHubDb, withPatched, withPlatform, withSqlite, withTempDir, writeFiles,
} from './shared-test-kit.mjs';

const cap = callCapabilitySync;
const capAsync = callCapability;
const bootClean = (opts = {}) => bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {}, ...opts });
const merge3 = (base, ours, theirs, filePath = 'mod.mjs') => cap('semantic-merge:three-way', { base_text: base, ours_text: ours, theirs_text: theirs, file_path: filePath });
const rec = (target, root, extra = {}) => recoverInterruptedRestore({ target_db_path: target, allowed_roots: [root], ...extra });
const safeRestore = (target, snap, extra = {}) => cap('canary-upgrader:safe-restore', { target_db_path: target, snapshot_path: snap, ...extra });
const shadowCanary = (src, snap, extra = {}) => cap('canary-upgrader:shadow-canary', { source_db: src, snapshot_path: snap, ...extra });
const totalChanges = (db) => db.prepare('SELECT total_changes() AS c').get().c;
const scanAssets = (db, projectDir, project, workspaceRoot, maxFiles = 50) => scanProjectAssets(db, { projectDir, project, workspaceRoot, maxFiles });
const packViolations = (pack, src) => detectPackImportViolations(path.join(REPO_ROOT, 'src', 'packs', pack, 'index.mjs'), src, path.join(REPO_ROOT, 'src', 'packs'), pack);
const rpcCall = (db, id, name, args, opts = { profile: 'full' }) => handleMcpJsonRpcMessage(db, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, opts);
const withMemDb = (fn, bootOpts) => withHubDb((d) => { if (bootOpts) bootClean({ ...bootOpts, db: d }); return fn(d); });
const assertOpenBlocked = (dbPath, re) => { assert.throws(() => openHubDb(dbPath), re); assert.throws(() => openHubDbReadOnly(dbPath), re); };

function assertMergeCases(cases) {
  for (const [base, ours, theirs, expected, msg, filePath = 'mod.mjs'] of cases) {
    assert.equal(merge3(base, ours, theirs, filePath).clean, expected, msg);
  }
}

function assertMutatingCases(cases) {
  for (const [tool, args, expected, msg] of cases) assert.equal(isMutatingToolCall(tool, args), expected, msg);
}

function withV7Test(prefix, fn, { boot = true } = {}) {
  return withTempDir(prefix, (tmpDir) => {
    const appRoot = path.join(tmpDir, 'app');
    const db = openHubDb(':memory:');
    const nowIso = new Date().toISOString();
    const cleanup = () => { resetKernelBootState(); bootClean(); db.close(); };
    let isAsync = false;
    try {
      if (boot) bootClean({ appRoot, db });
      const out = fn({ tmpDir, appRoot, db, nowIso });
      if (out && typeof out.then === 'function') { isAsync = true; return out.finally(cleanup); }
      return out;
    } finally {
      if (!isAsync) cleanup();
    }
  });
}

function restoreFixtureIdentities(target, nonce, pid, originalSidecars = [], originalMain = true) {
  const stage = `${target}.stage.${pid}.${nonce}.db`;
  if (!fs.existsSync(stage)) {
    if (fs.existsSync(target)) fs.linkSync(target, stage);
    else fs.copyFileSync(`${target}.bak.${pid}.${nonce}`, stage);
  }
  const originalIds = {};
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = target + suffix, backup = `${file}.bak.${pid}.${nonce}`;
    originalIds[suffix] = (suffix ? originalSidecars.includes(suffix) : originalMain) ? fileIdentity(fs.existsSync(backup) ? backup : file) : null;
  }
  return { stageIdentity: fileIdentity(stage), stageSha256: sha256(fs.readFileSync(stage)), originalIds, originalSidecars };
}

function writeRestoreJournal(target, nonce, phase, { pid = process.pid, existed = true, withIds = true, sidecars = [], targetBase, extra = {} } = {}) {
  const file = `${target}.restore-journal.${nonce}.json`;
  const payload = {
    ...(withIds ? restoreFixtureIdentities(target, nonce, pid, sidecars, existed) : {}),
    nonce, pid, targetExistedInitially: existed, phase,
    ...(targetBase ? { targetBase } : {}),
    ...(!withIds && sidecars.length ? { originalSidecars: sidecars } : {}),
    ...extra,
  };
  fs.writeFileSync(file, JSON.stringify(payload));
  return file;
}

function restoredDatabase(target, root) {
  const result = rec(target, root, { export_offline_copy: true });
  if (result.ok) { assert.equal(result.recovered, 1); return target; }
  const warning = result.warnings[0];
  assert.equal(warning.code, 'OFFLINE_RECOVERY_REQUIRED', JSON.stringify(result));
  assert.equal(warning.offline_recovery.copy?.state, 'verified_standalone', JSON.stringify(result));
  return warning.offline_recovery.copy.database;
}

function initWalCrashFixture(dbPath, nonce, phase, { table = 'notes', baseRow = 'ckpt', walRows = ['wal_row'], withIds = true } = {}) {
  const walInserts = walRows.map((v) => `INSERT INTO ${table} VALUES ('${v}');`).join(' ');
  const { mainBytes, walBytes } = withSqlite(dbPath, (d) => {
    d.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE ${table}(v TEXT); INSERT INTO ${table} VALUES ('${baseRow}');`);
    d.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    d.exec(walInserts);
    return { mainBytes: fs.readFileSync(dbPath), walBytes: fs.existsSync(`${dbPath}-wal`) ? fs.readFileSync(`${dbPath}-wal`) : null };
  });
  fs.unlinkSync(dbPath);
  fs.writeFileSync(`${dbPath}.bak.${process.pid}.${nonce}`, mainBytes);
  const hasWal = Boolean(walBytes && walBytes.length > 0);
  if (hasWal) fs.writeFileSync(`${dbPath}-wal`, walBytes);
  const journal = writeRestoreJournal(dbPath, nonce, phase, { withIds, sidecars: withIds && hasWal ? ['-wal'] : [] });
  return { walBytes, hasWal, journal };
}

function insertSteer(db, id, taskId, instruction, { actor = 'operator', priority = 'normal', createdAt = new Date().toISOString() } = {}) {
  db.prepare(`
    INSERT INTO task_steering (steering_id, task_id, actor, priority, instruction, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?)
  `).run(id, taskId, actor, priority, instruction, createdAt);
}

async function runCliJson(args, envOverrides) {
  const logs = [], prevExit = process.exitCode;
  const run = () => withPatched(console, { log: (...a) => logs.push(a.join(' ')) }, () => runModuleCli(args));
  try {
    await (envOverrides ? withEnv(envOverrides, run) : run());
    return JSON.parse(logs.join('\n'));
  } finally {
    process.exitCode = prevExit;
  }
}

async function postV7Override(db, body) {
  let status = 0, respBody = null;
  await handleV7Routes({ method: 'POST' }, {}, new URL('http://127.0.0.1:5290/api/v7/modules/override'), db, {
    readBoundedJson: async () => body,
    sendJson: (_r, code, payload) => { status = code; respBody = payload; },
  });
  return { status, body: respBody };
}

function packAndTamperBundle(tmpDir, name, mutateDoc) {
  const outPath = path.join(tmpDir, name);
  packModulesBundle({ repoRoot: REPO_ROOT, outPath });
  const doc = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  mutateDoc(doc);
  const { bundle_sha256: _old, ...rest } = doc;
  doc.bundle_sha256 = sha256(jcsStringify(rest));
  fs.writeFileSync(outPath, JSON.stringify(doc));
  return { outPath, doc };
}

function upsertFact(db, scope, src, rel, dst, text, validAt) {
  return cap('temporal-memory:upsert-fact', { db, project_scope: scope, src_entity: src, rel_type: rel, dst_entity: dst, fact_text: text, valid_at: validAt });
}

function seedTemporalEdges(db, scope, rows) {
  const stmt = db.prepare(`
    INSERT INTO p_temporal_edges
      (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'observed', ?, ?, ?, NULL)
  `);
  for (const [id, src, rel, dst, text, validAt, invalidAt = null] of rows) stmt.run(id, scope, src, rel, dst, text, text, validAt, invalidAt, validAt);
}

function queryFactDsts(db, scope, asOf, extra = {}) {
  return cap('temporal-memory:query-rrf', { db, project_scope: scope, query: '', as_of: asOf, ...extra }).results.map((r) => r.dst_entity);
}

function insertApproval(db, { id, status = 'pending', summary = 's', hash = 'h', decidedAt = null, expiresAt, createdAt, updatedAt = createdAt }) {
  db.prepare(`
    INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, decided_at, expires_at, created_at, updated_at)
    VALUES (?, ?, 'high', 'worktree_merge', 'codex', ?, ?, ?, ?, ?, ?)
  `).run(id, status, summary, hash, decidedAt, expiresAt, createdAt, updatedAt);
}

function seedLegacyImp(db, { id, fp, component, title, occurrences = 1, status = 'applied', now = new Date().toISOString() }) {
  db.prepare(`
    INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
    VALUES (?, ?, 'manual', 'reliability', 'medium', '*', ?, ?, ?, ?, ?, ?)
  `).run(id, fp, component, title, occurrences, status, now, now);
}

const hasEdge = (g, fromId, toId, rel = 'depends_on') => g.edges.some((e) => (
  (!fromId || e.from_asset_id === fromId) && (!toId || e.to_asset_id === toId) && (!rel || e.relation === rel)
));

test('v7.0 Kernel #1: Single declarative modules.json, zero GPL/AGPL, Spec-vs-Status separation, and deterministic bundle verify', () => withTempDir('ch-v7-kernel-', (tmpDir) => {
  const manifestPath = path.join(REPO_ROOT, 'modules.json');
  const beforeSha = sha256(fs.readFileSync(manifestPath));

  const reg = loadModuleRegistry({ repoRoot: REPO_ROOT });
  assert.equal(reg.modules.length, 16, 'All 16 detachable packs must be declared in modules.json');
  assert.equal(Object.keys(reg.capability_slots).length, 12, 'All 12 capability slots must be declared');
  for (const mod of reg.modules) {
    assert.ok(mod.verify_cmd && mod.rollback_cmd && mod.kill_switch, `Module ${mod.id} missing audit/kill-switch metadata`);
    assert.equal(/^(?:GPL|AGPL|LGPL|SSPL|BUSL|EPL)/i.test(mod.upstream.license), false, `Forbidden license on ${mod.id}`);
  }

  const statusFile = path.join(tmpDir, 'status', 'module-status.json');
  const changelogFile = path.join(tmpDir, 'status', 'audit-changelog.jsonl');
  const statusReport = reconcileModuleStatus({
    repoRoot: REPO_ROOT, statusPath: statusFile, changelogPath: changelogFile,
    env: { COLLAB_HUB_DISABLE_MODULES: 'mutation-gate,semantic-merge', COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' },
  });

  assert.equal(sha256(fs.readFileSync(manifestPath)), beforeSha, 'Tracked modules.json spec MUST NEVER be mutated by status probes');
  assert.equal(fs.existsSync(statusFile), true, 'Separate status receipt file must be written');
  assert.equal(fs.existsSync(changelogFile), true, 'Append-only changelog must be written');
  assertProps(statusReport, { observed_generation: reg.generation, spec_sha256: beforeSha });

  assertProps(statusReport.conditions.find((c) => c.module_id === 'mutation-gate'), { type: 'Detached', status: 'True' });
  assertProps(resolveSlotProvider('vcs_backend', { repoRoot: REPO_ROOT, env: { COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' } }), { provider: 'jj-workspace', swapped: true });
  assertProps(resolveSlotProvider('approval_policy', { repoRoot: REPO_ROOT, env: {} }), { provider: 'manual_compat', swapped: false });
  assertProps(resolveSlotProvider('approval_policy', { repoRoot: REPO_ROOT, env: { COLLAB_SLOT_APPROVAL_POLICY: 'auto_dev' } }), {
    provider: 'auto_dev', swapped: true, source: 'env:COLLAB_SLOT_APPROVAL_POLICY',
  });

  bootClean({ env: { COLLAB_HUB_DISABLE_MODULES: 'semantic-merge' } });
  assert.equal(merge3('a\n', 'b\n', 'c\n', 'demo.js').detached, true);

  bootClean();
  const bundlePath = path.join(tmpDir, 'packs.chpack.json');
  assertProps(packModulesBundle({ repoRoot: REPO_ROOT, outPath: bundlePath }), { ok: true, module_count: 16 });
  assertProps(verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath }), { ok: true, middle_dot_violations: 0 });
}));

test('v7.0 Governance #2: Pillar 1-5 (Ed25519 Hash-Chain Audit Ledger, 5-Chapter Review Lens & <=400 LOC Boundary Fitness, SQL Authorizer & Seeded DST, Canary Upgrader, and Token-ROI CPVP/PCMA/TEFI)', () =>
  withV7Test('ch-v7-gov-', async ({ tmpDir, db }) => {
    // Pillar 1: Audit Ledger
    const e1 = cap('audit-ledger:append', { db, pack_id: 'kernel', actor: 'codex', action_kind: 'file_edit', target_ref: 'src/router.mjs', payload: { lines: [10, 28], model_id: 'openai/gpt-5-codex' } });
    const e2 = cap('audit-ledger:append', { db, pack_id: 'semantic-merge', actor: 'claude', action_kind: 'merge', target_ref: 'src/index.mjs', payload: { strategy: 'builtin-ast', clean: true } });
    assert.ok(e1.entry_hash && e2.entry_hash && e2.prev_hash === e1.entry_hash);
    assert.throws(() => db.prepare('UPDATE p_audit_ledger SET target_ref = ? WHERE seq = 1').run('hacked.mjs'), /AUDIT_LEDGER_IMMUTABLE/);
    assert.throws(() => db.prepare('DELETE FROM p_audit_ledger WHERE seq = 1').run(), /AUDIT_LEDGER_IMMUTABLE/);
    assertProps(cap('audit-ledger:verify', { db }), { ok: true, verified_count: 2 });
    const agentTrace = cap('audit-ledger:agent-trace', {
      revision: 'abc1234', vcs_type: 'git',
      files: [{ path: 'src/router.mjs', start_line: 10, end_line: 28, model_id: 'openai/gpt-5-codex', session_id: 'ses_1' }],
    });
    assert.equal(agentTrace.version, '0.1.0');
    assert.equal(agentTrace.files[0].conversations[0].contributor.type, 'ai');

    // Pillar 2: Review Lens
    const sampleDiff = [
      'diff --git a/test/foo.test.mjs b/test/foo.test.mjs', '--- a/test/foo.test.mjs', '+++ b/test/foo.test.mjs', '@@ -1,2 +1,3 @@', '+assert.equal(add(1, 2), 3);',
      'diff --git a/modules.json b/modules.json', '--- a/modules.json', '+++ b/modules.json', '@@ -1,2 +1,3 @@', '+  "generation": 2,',
      'diff --git a/src/packs/code-graph/index.mjs b/src/packs/code-graph/index.mjs', '--- a/src/packs/code-graph/index.mjs', '+++ b/src/packs/code-graph/index.mjs',
      '@@ -10,2 +10,4 @@', '+export function add(a, b) { return a + b; }',
      'diff --git a/src/routes-v6.mjs b/src/routes-v6.mjs', '--- a/src/routes-v6.mjs', '+++ b/src/routes-v6.mjs', '@@ -20,2 +20,3 @@', '+const sum = add(1, 2);',
    ].join('\n');
    const sliced = cap('review-lens:slice-diff', { unified_diff: sampleDiff });
    assert.equal(sliced.chapters.length, 5);
    assert.equal(sliced.chapters[0].id, 'contracts_and_invariants');
    assert.ok(sliced.chapters[0].files.includes('modules.json'));
    assert.equal(sliced.chapters[1].id, 'core_domain_callees');
    assert.ok(sliced.chapters[1].files.includes('src/packs/code-graph/index.mjs'));
    assert.equal(sliced.chapters[3].id, 'verification_and_tests');
    assert.ok(sliced.chapters[3].files.includes('test/foo.test.mjs'));

    const fitness = cap('review-lens:check-fitness', { repo_root: REPO_ROOT });
    assert.equal(fitness.ok, true, `Fitness violations: ${JSON.stringify(fitness.violations)}`);
    assert.equal(fitness.cross_pack_imports.length, 0);
    assert.equal(fitness.oversized_files.length, 0);

    // Pillar 3: Doctor-DST
    const sqlReport = cap('doctor-dst:verify-sql', {
      db,
      queries: [
        { id: 'q_rooms_join', pack_id: 'doctor-dst', sql: 'SELECT c.claim_id, r.room_dir FROM room_claims c LEFT JOIN collab_rooms r ON r.room_id = c.room_id WHERE c.status = ?' },
        { id: 'q_steering', pack_id: 'doctor-dst', sql: 'SELECT task_id, COUNT(*) AS cnt FROM task_steering WHERE status = ? GROUP BY task_id' },
      ],
    });
    assert.equal(sqlReport.ok, true);
    assert.ok(sqlReport.lineage.q_rooms_join.reads.includes('collab_rooms'));
    assert.equal(cap('doctor-dst:verify-sql', { db, queries: [{ id: 'q_broken', pack_id: 'doctor-dst', sql: 'SELECT * FROM nonexistent_ghost_table' }] }).ok, false);

    const simA = cap('doctor-dst:run-sim', { seed: 20261202, steps: 25 });
    const simB = cap('doctor-dst:run-sim', { seed: 20261202, steps: 25 });
    assert.equal(simA.ok, true);
    assert.equal(simA.state_sha256, simB.state_sha256);
    assert.equal(simA.invariant_violations.length, 0);

    // Pillar 4: Canary Upgrader
    const liveDbPath = path.join(tmpDir, 'live.db'), snapPath = path.join(tmpDir, 'pre-upgrade.db');
    await withHubDb(liveDbPath, async (liveDb) => {
      liveDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('v_marker', 'before_upgrade', new Date().toISOString());
      const canaryRes = await shadowCanary(liveDb, snapPath, {
        migrations: [{ pack_id: 'demo-pack', version: 1, name: 'add_demo_tbl', up_sql: 'CREATE TABLE IF NOT EXISTS p_demo_items (id TEXT PRIMARY KEY, label TEXT);', down_sql: 'DROP TABLE IF EXISTS p_demo_items;' }],
      });
      assert.equal(canaryRes.ok, true);
      liveDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('corrupted_v_next', 'v_marker');
    });
    fs.writeFileSync(`${liveDbPath}-wal`, Buffer.from('stale-wal-frames'));
    assert.equal(safeRestore(liveDbPath, snapPath).ok, true);
    assert.equal(fs.existsSync(`${liveDbPath}-wal`), false, 'Stale -wal file MUST be quarantined/removed before restore');
    withHubDb(liveDbPath, (reopened) => assert.equal(reopened.prepare('SELECT value FROM hub_meta WHERE key = ?').get('v_marker').value, 'before_upgrade'));

    // Pillar 5: Perf Optimizer
    const baseTurn = { db, action: 'record_turn', lane: 'codex', pack_id: 'code-graph', input_tokens: 10000, sys_hash: 'sys_v2_mutated', tools_hash: 'tools_stable', prev_tools_hash: 'tools_stable' };
    cap('perf-optimizer:token-roi', { ...baseTurn, tool_name: 'collab_evidence', tool_failed: true, cached_tokens: 1000, output_tokens: 400, cost_usd: 0.04, verified_merged: false, prev_sys_hash: 'sys_v1' });
    cap('perf-optimizer:token-roi', { ...baseTurn, tool_name: 'collab_graph', tool_failed: false, cached_tokens: 9500, output_tokens: 300, cost_usd: 0.01, verified_merged: true, prev_sys_hash: 'sys_v2_mutated' });
    const roiReport = cap('perf-optimizer:token-roi', { db, action: 'summary' });
    assert.equal(roiReport.cpvp_usd, 0.05);
    assert.ok(roiReport.pcma_counts.SYSTEM_PROMPT_MUTATED >= 1);
    assert.ok(roiReport.tefi_by_tool.collab_evidence > 0);
  }));

test('v7.0 Core Engines & Forensic Bug Fixes #3: 0 Circular Deps, SQL Bugs Fixed, Global Pause Wired, AST Merge, >40KB Graph, Oracle Guard, Multi-Label Router, and 6-Tool Micro Profile', () =>
  withV7Test('ch-v7-fixes-', async ({ tmpDir, db }) => {
    const arch = analyzeArchitectureHealth(null, { projectDir: REPO_ROOT, workspaceRoot: path.dirname(REPO_ROOT), persistScan: false });
    assert.equal(arch.circular_count, 0, `Expected 0 circular dependencies, got: ${JSON.stringify(arch.circular_dependencies)}`);

    // Fix #1: detectWorktreeCollisions joins collab_rooms & surfaces active room_claims.
    const projDir = mkDir(tmpDir, 'proj');
    const room = await createCollabRoom(db, { name: 'v7-room', projectDir: projDir, workspaceRoot: tmpDir, writeAgentPointers: false, createGitRepo: false, confirmed: true });
    const claimRes = await handleToolCall(db, 'collab_room', { action: 'claim', room_id: room?.room?.room_id || room?.room_id, project_dir: projDir, agent: 'codex', path_glob: 'src/auth/**' });
    assert.equal(claimRes.owner_agent, 'codex');
    const collisions = detectWorktreeCollisions(db, { repoDir: projDir });
    assert.ok(collisions.active_claims.length >= 1, 'Active room_claims must surface via collab_rooms join');
    assert.equal(collisions.active_claims[0].member, 'codex');

    // Fix #2: buildV5Topology reads task_steering.
    db.prepare(
      "INSERT INTO tasks (task_id, title, prompt, member, role, channel, project_dir, state, created_at, updated_at) "
      + "VALUES ('t_steer_1', 'Steer Test', 'do work', 'codex', 'implementer', 'cli', ?, 'running', datetime('now'), datetime('now'))",
    ).run(projDir);
    insertSteer(db, 'st_1', 't_steer_1', 'Switch to approach B', { priority: 'high' });
    assert.equal(buildV5Topology(db, { projectDir: projDir }).nodes.find((n) => n.id === 'task:t_steer_1')?.meta?.pending_steers, 1, 'Pending steering count must read from task_steering');

    // Fix #3: Global Fleet Pause blocks dispatchBackgroundTask.
    toggleFleetPause(db, { paused: true, reason: 'Emergency maintenance', actor: 'operator' });
    await assert.rejects(
      () => dispatchBackgroundTask(db, { member: 'codex', role: 'implementer', prompt: 'Should be blocked while fleet is paused', projectDir: projDir }, { workspaceRoot: tmpDir }),
      /FLEET_PAUSED|paused/i,
    );
    toggleFleetPause(db, { paused: false, reason: 'Resume', actor: 'operator' });

    // Fix #4: Memory self-supersede + de-noisy self-evolution fingerprint.
    const memDir = path.join(tmpDir, 'mem');
    writeMemoryNote(db, { project: 'proj', slug: 'arch-v7', title: 'V7', content: 'Initial', memoryDir: memDir });
    assert.equal(writeMemoryNote(db, { project: 'proj', slug: 'arch-v7', supersedesSlug: 'arch-v7', title: 'V7 Updated', content: 'Revised cleanly without self-supersede crash', memoryDir: memDir }).slug, 'arch-v7');
    assert.equal(searchMemoryNotes(db, { query: 'Revised cleanly', project: 'proj' }).length, 1);

    for (const [n, tot] of [[20, 256], [21, 266]]) {
      recordImprovementItem(db, {
        source: 'telemetry_analyzer', category: 'tool_ux', severity: 'high', component: 'collab_evidence',
        title: `MCP client antigravity-client hit ${n} tool error(s)`, evidenceSummary: `mcp_errors=${n}/${tot}, last_tool=collab_evidence`,
      });
    }
    const impList = listImprovementItems(db, { status: 'open' });
    assert.equal(impList.length, 1, 'Volatile error counters must normalize to one root-cause improvement item');
    assert.equal(impList[0].occurrences, 2);

    // AST 3-Way Merge resolves concurrent imports & functions.
    const astMerged = merge3(
      "import { a } from './a.mjs';\n\nexport function baseFn() {\n  return a();\n}\n",
      "import { a } from './a.mjs';\nimport { b } from './b.mjs';\n\nexport function baseFn() {\n  return a();\n}\n\nexport function oursFn() {\n  return b();\n}\n",
      "import { a } from './a.mjs';\nimport { c } from './c.mjs';\n\nexport function baseFn() {\n  return a();\n}\n\nexport function theirsFn() {\n  return c();\n}\n",
      'src/sample.mjs',
    );
    assert.equal(astMerged.clean, true);
    for (const re of [/import \{ b \} from '\.\/b\.mjs'/, /import \{ c \} from '\.\/c\.mjs'/, /export function oursFn/, /export function theirsFn/]) assert.match(astMerged.merged_text, re);

    // Dual-Graph >40 KiB scanning + TS './foo.js' -> 'foo.ts' resolution.
    const bigProj = path.join(tmpDir, 'big-proj');
    writeFiles(bigProj, {
      'src/schema.ts': `${'// pad line to exceed 45KB boundary\n'.repeat(1400)}\nCREATE TABLE late_offset_table (id TEXT PRIMARY KEY);\nexport const LATE_SYM = 1;\n`,
      'src/service.ts': "import { LATE_SYM } from './schema.js';\nexport function useSym() { return LATE_SYM; }\n",
    });
    assert.ok(scanProjectAssets(db, { projectDir: bigProj, project: 'big-proj', workspaceRoot: tmpDir }).assets_upserted >= 3);
    const bigGraph = listAssets(db, { project: 'big-proj' });
    assert.ok(bigGraph.assets.some((a) => a.kind === 'table' && a.name === 'late_offset_table'), 'Tables beyond 40 KiB offset must be indexed');
    assert.ok(bigGraph.edges.some((e) => e.relation === 'depends_on'), 'TypeScript ESM ./schema.js import must resolve to src/schema.ts');

    // Diff Guards + Mutation Gate Oracle Audit.
    const gamingDiff = [
      'diff --git a/test/gaming.test.mjs b/test/gaming.test.mjs', '--- a/test/gaming.test.mjs', '+++ b/test/gaming.test.mjs', '@@ -1,4 +1,6 @@',
      '-  assert.equal(computeTax(100), 15);', '-  assert.equal(computeTax(200), 30);',
      "+test('skipped check', { skip: true }, () => {", '+  expect(true).toBe(true);', '+  vi.spyOn(taxMod, "computeTax").mockReturnValue(15);', '+});',
      'diff --git a/README.md b/README.md', '--- a/README.md', '+++ b/README.md', '@@ -1 +1,2 @@', '+Updated docs',
    ].join('\n');
    const tamper = scanDiffForTestTampering(gamingDiff, { modifiedSymbols: ['computeTax'] });
    assert.equal(tamper.tampered, true);
    assert.equal(tamper.findings.every((f) => f.file === 'test/gaming.test.mjs'), true, 'Must never misattribute assertion drop to trailing README.md');
    for (const kind of ['skipped_test_added', 'tautological_assertion', 'sut_self_mock']) assert.ok(tamper.findings.some((f) => f.kind === kind));

    const intent = classifyTaskIntent('Design a responsive CSS login UI component layout and theme animation for user auth');
    assert.equal(intent.category, 'frontend_ui');
    assert.ok(Array.isArray(intent.secondary_categories) && intent.secondary_categories.includes('security_audit'));
    assert.equal(TOOLS.length, 57);
    assert.equal(getToolsForProfile('micro').length, 6);
  }));

test('v7.0 Adversarial Hardening #4: P0/P1/P2/P3 Security & Detachability Remediations (DSH Cross-Family Audit)', () =>
  withV7Test('ch-v7-adv-', async ({ tmpDir, db }) => {
    // 1. P0-1 + P3: MCP server_id="pack" blocks mutating packs & recursion.
    const blockedMcp = [
      [{ server_id: 'pack', tool_name: 'git-plumbing:exec-async', arguments: { repo_dir: tmpDir, args: ['status'] } }, /MCP_PACK_CAPABILITY_FORBIDDEN/],
      [{ server_id: 'pack', tool_name: 'canary-upgrader:safe-restore', arguments: { target_db_path: path.join(tmpDir, 'a.db'), snapshot_path: path.join(tmpDir, 'b.db') } }, /MCP_PACK_CAPABILITY_FORBIDDEN/],
      [{ server_id: 'pack', tool_name: 'audit-ledger:append', arguments: { actor: 'spoofed', payload: { admin: true } } }, /MCP_PACK_CAPABILITY_FORBIDDEN/],
      [{ server_id: 'collab-hub', tool_name: 'collab_mcp_call_tool', arguments: { server_id: 'collab-hub', tool_name: 'collab_cockpit' } }, /MCP_META_RECURSION_BLOCKED/],
    ];
    for (const [args, re] of blockedMcp) await assert.rejects(() => handleToolCall(db, 'collab_mcp_call_tool', args), re);
    assert.equal((await handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'pack', tool_name: 'review-lens:slice-diff', arguments: { unified_diff: 'diff --git a/SPEC.md b/SPEC.md\n--- a/SPEC.md\n+++ b/SPEC.md\n@@ -1 +1,2 @@\n+ok\n' },
    })).ok, true);

    // 2. P0-2 + P2-7: Canary Upgrader validation & non-additive SQL blocks.
    const bizDbPath = path.join(tmpDir, 'business.db'), victimTxt = path.join(tmpDir, 'victim.db'), jsonVictim = path.join(tmpDir, 'business.json');
    withHubDb(bizDbPath, (d) => d.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('important', 'intact_data', new Date().toISOString()));
    writeFiles(tmpDir, { 'business.db-wal': Buffer.from('precious-wal-bytes'), 'victim.db': 'not a sqlite database at all', 'business.json': '{"keep":true}\n' });

    assert.throws(() => safeRestore(jsonVictim, bizDbPath), /INVALID_DB_EXTENSION/);
    assert.throws(() => safeRestore(bizDbPath, victimTxt), /INVALID_SQLITE_SNAPSHOT/);
    assert.equal(fs.existsSync(`${bizDbPath}-wal`), true, 'Target -wal MUST NOT be deleted when snapshot validation fails');
    withHubDb(bizDbPath, (d) => assert.equal(d.prepare('SELECT value FROM hub_meta WHERE key = ?').get('important')?.value, 'intact_data'));

    assert.throws(() => safeRestore(bizDbPath, victimTxt, { allowed_roots: [path.join(tmpDir, 'other-jail')] }), /CANARY_PATH_OUTSIDE_JAIL/);
    assert.throws(() => cap('canary-upgrader:migrate-pack', { db, migrations: [{ pack_id: 'bad', version: 1, up_sql: 'DELETE FROM hub_meta;', down_sql: '' }] }), /Expand\/Contract violation/);
    assert.throws(() => cap('canary-upgrader:migrate-pack', { db, migrations: [{ pack_id: 'bad2', version: 1, up_sql: "ATTACH ':memory:' AS evil;", down_sql: '' }] }), /Forbidden SQL statement/);

    // 3. P1-1 + P1-2 + P2-9: Live file overrides & detached verify.
    const fakeApp = path.join(tmpDir, 'fake-app');
    assert.throws(() => setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, moduleId: 'nonexistent-pack', enabled: false }), /Unknown module_id/);
    assert.throws(() => setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, slotName: 'vcs_backend', provider: 'bogus-vcs' }), /Invalid provider/);
    setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, moduleId: 'audit-ledger', enabled: false });
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: fakeApp, db });
    assert.equal(isCapabilityActive('audit-ledger:append'), false, 'File override must immediately deactivate capability');

    const detachedVerify = await runCliJson(['verify'], { COLLAB_HUB_APP_ROOT: fakeApp, COLLAB_HUB_DISABLE_MODULES: 'review-lens,doctor-dst' });
    assert.equal(detachedVerify.ok, true, 'Disabling governance packs MUST NOT trigger false-positive red alerts');
    assert.ok(detachedVerify.detached_packs.includes('review-lens') && detachedVerify.detached_packs.includes('doctor-dst'));
    resetKernelBootState();
    bootClean({ db });

    // 4. P1-3: SQLite default-DENY withPackTableGuard.
    db.exec('CREATE TABLE owned_t (id TEXT PRIMARY KEY);');
    withPackTableGuard(db, { packId: 'test-pack', ownedTables: ['owned_t'], readGrants: [] }, () => {
      db.prepare('INSERT INTO owned_t (id) VALUES (?)').run('row_1');
      for (const sql of ['CREATE TABLE evil_new (x TEXT);', 'DROP TABLE owned_t;', `ATTACH '${path.join(tmpDir, 'evil.db').replaceAll("'", "''")}' AS x;`, 'PRAGMA writable_schema = ON;']) {
        assert.throws(() => db.exec(sql), /not authorized/i);
      }
      assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i);
    });
    assert.equal(fs.existsSync(path.join(tmpDir, 'evil.db')), false);

    // 5. P1-4: Audit Ledger trigger drop & payload tamper detection.
    withMemDb((audDb) => {
      assert.equal(cap('audit-ledger:verify', { db: audDb }).ok, true);
      assert.equal(audDb.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_audit_ledger'").get(), undefined);
      cap('audit-ledger:append', { db: audDb, actor: 'alice', payload: { verdict: 'allow', amount: 10 } });
      audDb.exec('DROP TRIGGER trg_p_audit_no_update;');
      audDb.exec(`UPDATE p_audit_ledger SET redacted_json = '{"amount":999999,"verdict":"allow"}' WHERE seq = 1;`);
      const tamperedAudit = cap('audit-ledger:verify', { db: audDb });
      assert.equal(tamperedAudit.ok, false);
      for (const reason of ['immutability_trigger_missing', 'redacted_json_tampered', 'entry_hash_tampered']) assert.ok(tamperedAudit.failures.some((f) => f.reason === reason));
    }, {});

    // 6. Core decoupling, sticky bridge, regex state, __proto__ merge, manifest validation, DST faults.
    assert.equal(cap('review-lens:check-fitness', { repo_root: REPO_ROOT }).core_hard_pack_imports.length, 0, 'Core src/*.mjs must have 0 hard imports into src/packs/*');
    clearAllCapabilities();
    assert.equal(isCapabilityActive('self-evolution:record-item'), true, 'Sticky kernel bridge must survive clearAllCapabilities');
    bootClean({ db, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
    assert.equal(isCapabilityActive('self-evolution:record-item'), false, 'self-evolution must be detachable via env');
    bootClean({ db });

    const fitRepo = path.join(tmpDir, 'fit-poc');
    writeFiles(fitRepo, {
      'src/packs/pack-a/index.mjs': "const s = 'a\u00b7b';\nconst m = await import('../../packs/pack-b/index.mjs');\nexport { s, m };\n",
      'src/packs/pack-b/index.mjs': "const t = '\u00b7x';\nexport { t };\n",
    });
    const fitRes = cap('review-lens:check-fitness', { repo_root: fitRepo });
    assert.equal(fitRes.middle_dot_files.length, 2, 'Both files with U+00B7 must be flagged without /g lastIndex state loss');
    assert.equal(fitRes.cross_pack_imports.length, 1, 'Dynamic ../../packs/pack-b import must be caught');

    const protoMerge = merge3('{"a":1}\n', '{"a":1,"__proto__":{"role":"user"}}\n', '{"a":1,"b":2}\n', 'config.json');
    assert.equal(protoMerge.clean, true);
    assert.match(protoMerge.merged_text, /"__proto__":/);
    assert.equal(({}).role, undefined, 'Object.prototype must NEVER be polluted');

    const baseMod = { verify_cmd: 'x', rollback_cmd: 'x', kill_switch: {} };
    for (const [spdx, mod, re] of [
      [['MIT'], { ...baseMod, id: 'bad-lic', entrypoint: 'src/packs/bad/index.mjs', upstream: { license: 'MPL-2.0' } }, /not in license_policy\.allowed_spdx/],
      [['MIT'], { ...baseMod, id: 'escape-path', entrypoint: '../../etc/passwd', upstream: { license: 'MIT' } }, /parent traversal/],
      [[], { ...baseMod, id: 'empty-spdx', entrypoint: 'src/packs/audit-ledger/index.mjs', upstream: { license: 'MIT' } }, /allowed_spdx must be a non-empty array/],
    ]) {
      assert.throws(() => validateModuleManifest({ schema_version: 'collabhub-modules/v1', license_policy: { allowed_spdx: spdx }, capability_slots: {}, modules: [mod] }, { repoRoot: REPO_ROOT }), re);
    }

    assert.equal(cap('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'double_spend' }).ok, false);
    assert.equal(cap('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'ledger_drift' }).ok, false);
    const dstFaultC = cap('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'stale_lease' });
    assert.equal(dstFaultC.ok, false, 'stale_lease fault MUST deterministically fail invariants at seed=42, steps=15');
    assert.ok(dstFaultC.invariant_violations.some((v) => v.invariant === 'expired_lease_lingering'));

    // 7. Round-2 Hardening: MCP self-proxy gate, nested analyzeSqlQueries, audit drop, duplex-mux steer.
    await assert.rejects(() => handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'collab-hub', tool_name: 'collab_worktree_create', arguments: { task_id: 't_bypass', member: 'codex', repo_dir: REPO_ROOT },
    }, { fromMcpProtocol: true, profile: 'micro', allowOperatorMutations: false }), /TOOL_NOT_ALLOWED_IN_PROFILE|OPERATOR_AUTHORITY_REQUIRED/);
    await assert.rejects(() => handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'collab-hub', tool_name: 'collab_worktree_create', arguments: { task_id: 't_bypass2', member: 'codex', repo_dir: REPO_ROOT },
    }, { fromMcpProtocol: true, profile: 'full', allowOperatorMutations: false }), /OPERATOR_AUTHORITY_REQUIRED/);

    withPackTableGuard(db, { packId: 'nested-test', ownedTables: ['owned_t'], readGrants: [] }, () => {
      assert.equal(analyzeSqlQueries(db, [{ id: 'q_unauth', sql: 'SELECT * FROM hub_meta' }]).ok, false);
      assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i, 'Outer guard MUST stay intact after nested analyzer error');
    });

    withMemDb((dropAudDb) => {
      cap('audit-ledger:append', { db: dropAudDb, actor: 'ops', payload: { x: 1 } });
      dropAudDb.exec('DROP TABLE p_audit_ledger;');
      const droppedVerify = cap('audit-ledger:verify', { db: dropAudDb });
      assert.equal(droppedVerify.ok, false);
      assert.ok(droppedVerify.failures.some((f) => f.reason === 'audit_ledger_table_dropped'));
    }, {});

    assertProps(await capAsync('duplex-mux:steer', { db, task_id: 't_steer_1' }), { ok: false, reason: 'no_writable_stdin' });

    // 8. Codex Deep Security PoCs: comment-in-string SQLi, PRAGMA in analyzeSqlQueries, key-swap forgery.
    withMemDb((migDb) => {
      migDb.exec('CREATE TABLE victim_tbl (x INTEGER); INSERT INTO victim_tbl VALUES (42);');
      assert.throws(() => cap('canary-upgrader:migrate-pack', {
        db: migDb, migrations: [{ pack_id: 'sneaky', version: 1, up_sql: "CREATE TABLE harmless AS SELECT '/*'; DELETE FROM victim_tbl; CREATE TABLE harmless2 AS SELECT '*/';", down_sql: '' }],
      }), /not authorized|Expand\/Contract/i);
      assert.equal(migDb.prepare('SELECT COUNT(*) AS n FROM victim_tbl').get().n, 1, 'C-level SQLite authorizer must prevent DELETE hidden inside string-comment delimiters');
    });

    withMemDb((pragmaDb) => {
      const fkBefore = pragmaDb.prepare('PRAGMA foreign_keys').get().foreign_keys;
      assert.equal(withPackTableGuard(pragmaDb, { packId: 'x', ownedTables: [] }, () => analyzeSqlQueries(pragmaDb, [{ id: 'p_fk', sql: 'PRAGMA foreign_keys = OFF' }])).ok, false);
      assert.equal(pragmaDb.prepare('PRAGMA foreign_keys').get().foreign_keys, fkBefore, 'analyzeSqlQueries MUST NOT allow PRAGMA state mutation');
    });

    withMemDb((forgeDb) => {
      cap('audit-ledger:append', { db: forgeDb, actor: 'operator', payload: { approved: false } });
      const roguePub = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
      forgeDb.exec('DROP TRIGGER trg_p_audit_no_update;');
      forgeDb.prepare('UPDATE p_audit_ledger SET pub_key_der_hex = ?, actor_key_fp = ? WHERE seq = 1').run(roguePub, sha256(roguePub).slice(0, 24));
      forgeDb.exec("CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
      const forgedRes = cap('audit-ledger:verify', { db: forgeDb });
      assert.equal(forgedRes.ok, false);
      assert.ok(forgedRes.failures.some((f) => f.reason === 'untrusted_signing_key'));
      assert.ok(forgedRes.failures.some((f) => f.reason === 'immutability_trigger_missing'));
    }, {});
  }));

test('v7.0 Codex 0.173.0 Adversarial Regression Matrix #5: All 15 P1, 18 P2, and P3 Invariants Verified', (t) =>
  withV7Test('ch-v7-codex-', async ({ tmpDir, appRoot, db, nowIso }) => {
    // 1. All declared capabilities (modules + bridges) match modules.json + blast-radius JS vs Python false-edge check.
    const capInv = readModuleInventory({ repoRoot: REPO_ROOT, appRoot, env: {} });
    const expectedCapCount = [...capInv.modules, ...capInv.bridges]
      .filter((m) => m.effective_enabled).reduce((sum, m) => sum + (m.capabilities || []).length, 0);
    assert.ok(expectedCapCount >= 45, `expected >= 45 default capabilities, got ${expectedCapCount}`);
    assertProps(verifyDeclaredCapabilities({ repoRoot: REPO_ROOT, appRoot, env: {} }), { ok: true, declared_enabled_count: expectedCapCount, registered_enabled_count: expectedCapCount });

    const sampleProj = path.join(tmpDir, 'sample-proj');
    writeFiles(sampleProj, {
      'src/a.mjs': "import { b } from './b.mjs';\nexport const a = b + 1;\n",
      'src/b.mjs': 'export const b = 42;\n',
      'src/c.mjs': "import foo from 'pkg-x';\nexport const c = foo;\n",
      'src/foo.mjs': 'export const decoy = true;\n',
    });
    scanAssets(db, sampleProj, 'sample-proj', tmpDir);
    const br = cap('code-graph:blast-radius', { db, project: 'sample-proj', target_files: ['src/b.mjs'] });
    assertProps(br, { ok: true, matched_seeds: 1 });
    assert.ok(br.impacted_files.some((f) => f.file.endsWith('src/a.mjs')));
    const brFoo = cap('code-graph:blast-radius', { db, project: 'sample-proj', target_files: ['src/foo.mjs'] });
    assert.equal(brFoo.impacted_files.some((f) => f.file.endsWith('src/c.mjs')), false, 'JS file must not produce false Python import edge');

    // 2. Post-restore cleanup error & non-standalone WAL snapshot & active writer check.
    const liveDbPath = path.join(tmpDir, 'restore-target.db'), snapDbPath = path.join(tmpDir, 'restore-snap.db');
    withHubDb(liveDbPath, (liveDb) => {
      liveDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('state', 'good_snap', nowIso);
      assert.equal(shadowCanary(liveDb, snapDbPath, { migrations: [] }).ok, true);
      liveDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('mutated', 'state');
    });
    fs.writeFileSync(`${liveDbPath}-wal`, Buffer.from('stale-wal'));

    fs.writeFileSync(`${snapDbPath}-wal`, Buffer.from('uncheckpointed-wal-frames'));
    assert.throws(() => safeRestore(liveDbPath, snapDbPath), /SNAPSHOT_NOT_STANDALONE_WAL_PRESENT/);
    fs.unlinkSync(`${snapDbPath}-wal`);

    withHubDb(liveDbPath, (busyConn) => {
      busyConn.exec('BEGIN IMMEDIATE;');
      try { assert.throws(() => safeRestore(liveDbPath, snapDbPath), /TARGET_DB_BUSY_QUIESCE_REQUIRED/); }
      finally { busyConn.exec('ROLLBACK;'); }
    });

    let cleanupUnlinks = 0;
    const unlinkMock = t.mock.method(fs, 'unlinkSync', (p) => {
      if (String(p).includes('.bak.') || String(p).includes('.restore-journal.')) {
        cleanupUnlinks += 1;
        if (cleanupUnlinks === 2) throw Object.assign(new Error('EPERM simulated post-cutover cleanup failure'), { code: 'EPERM' });
      }
      return fs.rmSync(p, { force: true });
    });
    try {
      const rest = safeRestore(liveDbPath, snapDbPath);
      assertProps(rest, { published: true, durability: 'unconfirmed' });
      assert.ok(rest.cleanup_warnings.length >= 1, 'Cleanup failure must be reported as resumable warning, not rollback');
      assert.equal(fs.existsSync(liveDbPath), true, 'Verified replacement DB MUST NOT be deleted when backup cleanup fails');
    } finally { unlinkMock.mock.restore(); }
    withHubDb(liveDbPath, (d) => assert.equal(d.prepare('SELECT value FROM hub_meta WHERE key = ?').get('state').value, 'good_snap'));

    // 3. Fail-closed authorizer, nested composition, additive ALTER TABLE, blocked COMMIT.
    assert.throws(() => withPackTableGuard({ prepare: () => {} }, { packId: 'no-auth' }, () => 1), /SQLITE_AUTHORIZER_UNAVAILABLE/);
    assert.throws(() => withMigrationSqlAuthorizer({ exec: () => {} }, {}, () => 1), /SQLITE_AUTHORIZER_UNAVAILABLE/);
    assert.equal(analyzeSqlQueries({ prepare: () => {} }, [{ id: 'q', sql: 'SELECT 1' }]).ok, false);
    withPackTableGuard(db, { packId: 'outer', ownedTables: [], readGrants: [] }, () => {
      withPackTableGuard(db, { packId: 'inner', ownedTables: [], readGrants: ['hub_meta'] }, () => {
        assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i);
      });
    });

    withMemDb((addMigDb) => {
      const mRes = cap('canary-upgrader:migrate-pack', {
        db: addMigDb,
        migrations: [
          { pack_id: 'p_add', version: 1, up_sql: 'CREATE TABLE p_add_t (id TEXT PRIMARY KEY);', down_sql: '' },
          { pack_id: 'p_add', version: 2, up_sql: 'ALTER TABLE p_add_t ADD COLUMN note TEXT;', down_sql: '' },
        ],
      });
      assert.equal(mRes.ok, true);
      assert.equal(mRes.applied_count, 2, 'Additive ALTER TABLE ADD COLUMN must be allowed by both linter and authorizer');
      const badTx = [{ pack_id: 'p_tx', version: 1, up_sql: 'CREATE TABLE p_tx_t (id INT); COMMIT;', down_sql: '' }];
      assert.throws(() => cap('canary-upgrader:migrate-pack', { db: addMigDb, migrations: badTx }), /Forbidden SQL statement|not authorized/i);
    });

    // 4. Audit ledger: read-only verify, emoji boundary, WHEN trigger, concealed drop, lost key.
    const audApp = path.join(tmpDir, 'aud-app'), keyFile = path.join(audApp, 'data', 'status', 'audit-signing-key.json');
    withMemDb((audDb) => {
      assert.equal(cap('audit-ledger:verify', { db: audDb }).ok, true);
      assert.equal(fs.existsSync(keyFile), false, 'Read-only verify must NEVER create audit-signing-key.json');
      const appEmoji = cap('audit-ledger:append', { db: audDb, actor: 'tester', payload: { msg: 'a'.repeat(4080) + '🚀'.repeat(20) } });
      assert.equal(appEmoji.ok, true);
      assert.equal(fs.existsSync(keyFile), true);
      const verEmoji = cap('audit-ledger:verify', { db: audDb });
      assert.equal(verEmoji.ok, true, `Emoji boundary payload must verify cleanly, got: ${JSON.stringify(verEmoji.failures)}`);
      audDb.exec("DROP TRIGGER trg_p_audit_no_update; CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger WHEN 0 BEGIN SELECT RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE'); END;");
      assert.equal(cap('audit-ledger:verify', { db: audDb }).ok, false);
      assert.throws(() => cap('audit-ledger:append', { db: audDb, actor: 'tester', payload: { x: 2 } }), /AUDIT_LEDGER_TAMPERED/);
      audDb.exec('DROP TABLE p_audit_ledger;');
      assert.throws(() => cap('audit-ledger:append', { db: audDb, actor: 'tester', payload: { x: 3 } }), /AUDIT_LEDGER_TAMPERED/);
    }, { appRoot: audApp });

    withMemDb((audDb2) => {
      cap('audit-ledger:append', { db: audDb2, actor: 'ops', payload: { k: 1 } });
      fs.unlinkSync(keyFile);
      assert.equal(cap('audit-ledger:verify', { db: audDb2 }).ok, false);
      assert.equal(fs.existsSync(keyFile), false, 'Verify on initialized ledger with missing key must NEVER regenerate key');
      assert.throws(() => cap('audit-ledger:append', { db: audDb2, actor: 'ops', payload: { k: 2 } }), /AUDIT_SIGNING_KEY_LOST/);
      assert.equal(fs.existsSync(keyFile), false);
    }, { appRoot: audApp });
    bootClean({ appRoot, db });

    // 5. HTTP MCP micro clamping + action-aware self-proxy gate.
    const microCap = resolveEffectiveMcpScope({ serverMaxProfile: 'micro', reqProfile: 'full' });
    assert.equal(getToolsForProfile(microCap.profile, microCap.allowlist).length, 6);
    const coreVsMicro = resolveEffectiveMcpScope({ serverMaxProfile: 'core', reqProfile: 'micro' });
    assert.equal(getToolsForProfile(coreVsMicro.profile, coreVsMicro.allowlist).map((x) => x.name).includes('collab_mcp_call_tool'), false, 'core server cap + ?profile=micro MUST NOT expose collab_mcp_call_tool');
    assertMutatingCases([
      ['collab_worktree_comments', { action: 'dispatch_rework' }, true], ['collab_merge_queue', { action: 'process' }, true],
      ['collab_room', { action: 'promote' }, true], ['collab_skills_hub', { action: 'guide' }, false], ['collab_mcp_hub', { action: 'snapshot' }, false],
    ]);
    await assert.rejects(() => handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'collab-hub', tool_name: 'collab_merge_queue', arguments: { action: 'process', confirmed: true },
    }, { fromMcpProtocol: true, profile: 'full', allowOperatorMutations: false }), /OPERATOR_AUTHORITY_REQUIRED/);

    // 6. Slot swap to noop.
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    withEnv({ COLLAB_SLOT_VCS_BACKEND: 'noop', COLLAB_SLOT_MERGE_DRIVER: 'noop' }, () => {
      assert.throws(() => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_noop', member: 'codex', workspaceRoot: path.dirname(REPO_ROOT) }), /VCS_BACKEND_NOOP/);
      assert.equal(validateMergeQueue(db).skipped, true);
      assert.equal(speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD').skipped, true);
    });
    bootClean({ appRoot, db });

    // 7. Bare ensureKernelPacksBooted retains canonical booted appRoot.
    const customApp = path.join(tmpDir, 'sticky-app');
    setLocalModuleOverride({ appRoot: customApp, repoRoot: REPO_ROOT, moduleId: 'semantic-merge', enabled: false });
    bootClean({ appRoot: customApp, db });
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false);
    ensureKernelPacksBooted();
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false, 'Bare ensureKernelPacksBooted() MUST preserve booted appRoot overrides');
    bootClean({ appRoot, db });

    // 8. Semantic merge const ordering & TDZ cycle rejection.
    const tdzClean = merge3('const b = 0;\n', 'const b = a;\n', 'const a = 1;\n\nconst b = 0;\n', 'order.mjs');
    assert.equal(tdzClean.clean, true);
    assert.ok(tdzClean.merged_text.indexOf('const a = 1;') < tdzClean.merged_text.indexOf('const b = a;'), 'const a must precede const b = a');
    assert.equal(merge3('const x = 0;\n', 'const a = b;\n\nconst x = 0;\n', 'const b = a;\n\nconst x = 0;\n', 'cycle.mjs').clean, false, 'Mutual top-level TDZ cycle must fail as conflict');

    // 9. duplex-mux atomic steering.
    insertSteer(db, 'st_1', 't_steer_live', 'focus on tests', { createdAt: nowIso });
    assert.equal((await capAsync('duplex-mux:steer', { db, task_id: 't_steer_live', live_stdin: null })).ok, false);
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_1'").get().status, 'pending');
    const writtenFrames = [];
    const delivered = await capAsync('duplex-mux:steer', { db, task_id: 't_steer_live', live_stdin: { destroyed: false, writableEnded: false, write: (chunk) => { writtenFrames.push(chunk); return true; } } });
    assertProps(delivered, { ok: true, applied_count: 1 });
    assert.equal(writtenFrames.length, 1);
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_1'").get().status, 'applied');

    // 10. Import violations, tampered bundle, git-plumbing, temporal, memory, diff-guards, self-evolution, ROI, JCS, FinOps.
    const sideEffViol = packViolations('alpha', "import '../beta/index.mjs';\nimport { x } from '../../db.mjs';\n");
    assert.ok(sideEffViol.includes('beta'), 'Side-effect cross-pack import must be caught');
    assert.ok(sideEffViol.some((v) => v.startsWith('core-boundary:')), 'Pack importing core src/db.mjs must be caught');

    const { outPath: bundleFile } = packAndTamperBundle(tmpDir, 'tampered.chpack.json', (d) => { d.entries[0].source = '// tampered embedded source\n'; });
    const bVer = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: bundleFile });
    assert.equal(bVer.ok, false);
    assert.ok(bVer.hash_mismatches.some((m) => m.error === 'embedded_source_sha_mismatch'));

    const gitExecRes = await capAsync('git-plumbing:exec-async', { repo_dir: REPO_ROOT, args: ['rev-parse', '--short', 'HEAD'] });
    assertProps(gitExecRes, { ok: true, code: 0 });
    assert.ok(gitExecRes.stdout_utf8.trim().length >= 7);
    assertProps(await capAsync('git-plumbing:batch-read', { repo_dir: REPO_ROOT, spec: 'HEAD:package.json' }), { ok: true, text: /"collab-hub"/ });

    upsertFact(db, 'hist', 'hub', 'uses', 'v6', 'January release v6', '2026-01-01T00:00:00.000Z');
    upsertFact(db, 'hist', 'hub', 'uses', 'v7', 'February release v7', '2026-02-01T00:00:00.000Z');
    assert.deepEqual(queryFactDsts(db, 'hist', '2026-01-15T00:00:00.000Z', { query: 'release' }), ['v6'], 'January as_of must return January fact even after February supersession');

    writeMemoryNote(db, { project: 'mem-lin', slug: 'old-n', title: 'Old', content: 'v1' });
    writeMemoryNote(db, { project: 'mem-lin', slug: 'new-n', title: 'New', content: 'v2', supersedesSlug: 'old-n' });
    writeMemoryNote(db, { project: 'mem-lin', slug: 'new-n', title: 'New updated', content: 'v2b' });
    const supSlug = db.prepare("SELECT supersedes_slug FROM memory_notes WHERE project = 'mem-lin' AND slug = 'new-n'").get().supersedes_slug;
    assert.equal(supSlug, 'old-n', 'Idempotent same-slug update without supersedesSlug must preserve predecessor lineage');

    assert.equal(scanDiffForTestTampering('diff --git a/test/auth.test.mjs b/test/auth.test.mjs\n--- a/test/auth.test.mjs\n+++ /dev/null\n-assert.equal(a, 1);\n-assert.equal(b, 2);').tampered, true);
    bootClean({ appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'mutation-gate' } });
    const skipDiff = 'diff --git a/test/x.test.mjs b/test/x.test.mjs\n--- a/test/x.test.mjs\n+++ b/test/x.test.mjs\n+test.skip("bypass", () => {});\n';
    assert.equal(scanDiffForTestTampering(skipDiff).tampered, true, 'Detaching mutation-gate must keep baseline skipped-test detection');
    bootClean({ appRoot, db });

    const legacyTitle = 'Legacy repeat failure';
    seedLegacyImp(db, { id: 'imp_leg1', fp: sha256(`manual|reliability|core|${legacyTitle.toLowerCase()}`).slice(0, 24), component: 'core', title: legacyTitle, occurrences: 3, status: 'open', now: nowIso });
    const recLeg = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'core', title: legacyTitle });
    assert.equal(recLeg.item_id, 'imp_leg1');
    assert.equal(recLeg.occurrences, 4);

    bootClean({ appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
    assert.equal((await handleToolCall(db, 'collab_evolve', { action: 'record', title: 'Should not write while detached' })).detached, true);
    bootClean({ appRoot, db });

    const roiBefore = cap('perf-optimizer:token-roi', { db, action: 'summary' }).turns;
    await rpcCall(db, 91, 'collab_roster', {});
    assert.ok(cap('perf-optimizer:token-roi', { db, action: 'summary' }).turns > roiBefore, 'Real MCP tool completion must populate perf-optimizer token ROI');

    // eslint-disable-next-line no-sparse-arrays
    for (const badJcs of [[1, , 3], { x: 1n }, { x: Number.NaN }, { x: Number.POSITIVE_INFINITY }, { x: '\uD800' }]) assert.throws(() => jcsStringify(badJcs), TypeError);
    assert.throws(() => cap('bandit-finops:reserve-budget', { db, scope_id: 's1', cap_cents: 100, reserve_cents: 'abc' }), /finite positive number/);
  }));

test('v7.0 Codex Pass-2 Adversarial Regression Matrix #6: All 12 P1, 14 P2, and 2 P3 Fixes Verified', () =>
  withV7Test('ch-v7-pass2-', async ({ tmpDir, appRoot, db, nowIso }) => {
    // 1. Default-DENY self-proxy gate & invalid serverMaxProfile.
    assertMutatingCases([
      ['collab_recipes', { action: 'save' }, true], ['collab_recipes', { action: 'list' }, false],
      ['collab_cooldown', { action: 'set' }, true], ['collab_worktree_verify', {}, true],
      ['collab_merge_queue', { action: 'validate' }, true], ['collab_merge_queue', { action: 'list' }, false],
      ['collab_unknown_future_tool', {}, true, 'Unclassified tool must default to mutating'],
    ]);
    assert.throws(() => resolveEffectiveMcpScope({ serverMaxProfile: 'mirco-typo', reqProfile: 'micro' }), /INVALID_MCP_SERVER_PROFILE/);

    // 2. merge_driver=noop skips processMergeQueue.
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    db.prepare(
      "INSERT INTO merge_queue (task_id, repo_dir, branch_name, head_sha, base_ref, priority, status, verify_preset, created_at, updated_at) "
      + "VALUES ('t_mq_noop', ?, 'collab/codex/t_mq_noop', 'deadbeef', 'main', 100, 'ready', 'auto', ?, ?)",
    ).run(REPO_ROOT, nowIso, nowIso);
    withEnv({ COLLAB_SLOT_MERGE_DRIVER: 'noop' }, () => {
      assertProps(processMergeQueue(db, { confirmed: true }), { skipped: true, mode: 'skipped' });
      assert.equal(db.prepare("SELECT status FROM merge_queue WHERE task_id = 't_mq_noop'").get().status, 'ready');
    });
    bootClean({ appRoot, db });

    // 3. Explicit appRoot overrides env.COLLAB_HUB_APP_ROOT.
    const explicitApp = path.join(tmpDir, 'explicit-app'), envApp = path.join(tmpDir, 'env-app');
    setLocalModuleOverride({ appRoot: explicitApp, repoRoot: REPO_ROOT, moduleId: 'semantic-merge', enabled: false });
    bootClean({ appRoot: explicitApp, db, env: { COLLAB_HUB_APP_ROOT: envApp } });
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false);
    ensureKernelPacksBooted();
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false, 'Bare boot check must preserve explicit appRoot');
    bootClean({ appRoot, db });

    // 4. Malformed global_pause fails closed in ifc-sandbox and executors.
    for (const badVal of ['', 'null', '{}', '{"paused":"yes"}']) {
      db.prepare("INSERT OR REPLACE INTO v6_governance_state (key, value_json, updated_at) VALUES ('global_pause', ?, ?)").run(badVal, nowIso);
      assertProps(cap('ifc-sandbox:evaluate-rule-of-two', { db }), { allowed: false, code: 'FLEET_PAUSE_STATE_CORRUPT' }, `global_pause=${JSON.stringify(badVal)}`);
      await assert.rejects(() => dispatchBackgroundTask(db, { taskId: 't_bad_pause', member: 'codex', role: 'researcher', projectDir: REPO_ROOT, title: 'x', prompt: 'y' }), /FLEET_PAUSE_STATE_CORRUPT/);
    }
    db.prepare("DELETE FROM v6_governance_state WHERE key = 'global_pause'").run();

    // 5. Semantic merge eager template & class static field TDZ.
    const clsBase = 'class Foo { static x = 0; }\n';
    assertMergeCases([
      ['const a = 0;\n', 'const a = `${b}`;\n', 'const a = 0;\n\nconst b = 1;\n', false, 'Branch order a->b contradicting eager template TDZ b->a MUST conflict', 'tpl-conflict.mjs'],
      [clsBase, 'class Foo { static x = b; }\n', `${clsBase}\nconst b = 7;\n`, false, 'Class static field eager TDZ contradicting branch order MUST conflict', 'cls-conflict.mjs'],
    ]);
    const tplClean = merge3('const a = 0;\n', 'const a = `${b}`;\n', 'const b = 1;\n\nconst a = 0;\n', 'tpl-clean.mjs');
    assert.equal(tplClean.clean, true);
    assert.ok(tplClean.merged_text.indexOf('const b = 1;') < tplClean.merged_text.indexOf('const a = `${b}`;'));
    const clsClean = merge3(clsBase, 'class Foo { static x = b; }\n', `const b = 7;\n\n${clsBase}`, 'cls-clean.mjs');
    assert.equal(clsClean.clean, true);
    assert.ok(clsClean.merged_text.indexOf('const b = 7;') < clsClean.merged_text.indexOf('class Foo'));

    // 6. Duplex steering Writable async failure & expired delivering claim reclaim.
    insertSteer(db, 'st_async_fail', 't_async_fail', 'do not mark applied on async error', { createdAt: nowIso });
    const failingStream = new Writable({ write(_c, _e, cb) { setImmediate(() => cb(new Error('EPIPE simulated async failure'))); } });
    failingStream.on('error', () => {});
    assertProps(await capAsync('duplex-mux:steer', { db, task_id: 't_async_fail', live_stdin: failingStream }), { ok: false, applied_count: 0 });
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_async_fail'").get().status, 'pending');

    db.prepare("UPDATE task_steering SET status = 'delivering', applied_at = 'claim:dead-worker:12345678|2020-01-01T00:00:00.000Z' WHERE steering_id = 'st_async_fail'").run();
    const okFrames = [];
    assertProps(await capAsync('duplex-mux:steer', { db, task_id: 't_async_fail', live_stdin: new Writable({ write(c, _e, cb) { okFrames.push(c.toString('utf8')); cb(); } }) }), { ok: true, applied_count: 1 });
    assert.equal(okFrames.length, 1);

    // 7. Mismatched Ed25519 key pair & non-canonical CASE trigger.
    const badKeyApp = path.join(tmpDir, 'bad-key-app');
    const pair1 = crypto.generateKeyPairSync('ed25519'), pair2 = crypto.generateKeyPairSync('ed25519');
    writeFiles(badKeyApp, {
      'data/status/audit-signing-key.json': JSON.stringify({
        pubDerHex: pair1.publicKey.export({ type: 'spki', format: 'der' }).toString('hex'),
        privDerHex: pair2.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex'),
      }),
    });
    withMemDb((d) => assert.throws(() => cap('audit-ledger:append', { db: d, actor: 'x', payload: { a: 1 } }), /AUDIT_SIGNING_KEY_MISMATCH/), { appRoot: badKeyApp });
    bootClean({ appRoot, db });

    withMemDb((trigDb) => {
      cap('audit-ledger:append', { db: trigDb, actor: 'x', payload: { a: 1 } });
      trigDb.exec("DROP TRIGGER trg_p_audit_no_update; CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger BEGIN SELECT CASE WHEN 0 THEN RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE') END; END;");
      assert.equal(cap('audit-ledger:verify', { db: trigDb }).ok, false, 'Conditional CASE trigger must fail exact trigger grammar');
    });

    // 8. Quoted "commit" column migration, single-use REINDEX, 512B-page DB, source===dest guard.
    withMemDb((migDb2) => {
      const quotedMig = cap('canary-upgrader:migrate-pack', {
        db: migDb2,
        migrations: [
          { pack_id: 'qpack', version: 1, up_sql: 'CREATE TABLE p_qpack (id TEXT PRIMARY KEY, "commit" TEXT);', down_sql: '' },
          { pack_id: 'qpack', version: 2, up_sql: 'CREATE INDEX idx_p_qpack_c ON p_qpack("commit");', down_sql: '' },
        ],
      });
      assert.equal(quotedMig.ok, true);
      assert.equal(quotedMig.applied_count, 2);
      assert.throws(() => withMigrationSqlAuthorizer(migDb2, {}, () => migDb2.exec('CREATE INDEX idx_p_qpack_2 ON p_qpack(id); REINDEX idx_p_qpack_2;')), /not authorized/i);
    });

    const smallSnap = path.join(tmpDir, 'small-512.db');
    withSqlite(smallSnap, (smallDb) => {
      smallDb.exec('PRAGMA page_size = 512; CREATE TABLE t (x INT); INSERT INTO t VALUES (1);');
      assert.throws(() => shadowCanary(smallDb, smallSnap, { overwrite: true }), /CANARY_SOURCE_DEST_IDENTICAL/);
    });
    assert.ok(fs.statSync(smallSnap).size < 4096);
    assert.equal(safeRestore(path.join(tmpDir, 'small-target.db'), smallSnap).ok, true);

    // 9. Manifest overwrite guard & template/external import detection.
    assert.throws(() => packModulesBundle({ repoRoot: REPO_ROOT, outPath: path.join(REPO_ROOT, 'modules.json') }), /immutable manifest/);
    const tplImpViol = packViolations('alpha', "const x = `${await import('../beta/index.mjs')}`;\nimport lodash from 'lodash';\n");
    assert.ok(tplImpViol.includes('beta'), 'Import inside template expression ${...} must be detected');
    assert.ok(tplImpViol.includes('external-dep:lodash'), 'Bare external package import inside pack must be flagged');

    // 10. Two-time bi-temporal, legacy counter drift, single-line Go import, memory lineage, audit-verify missing DB.
    upsertFact(db, 'bitemp2', 'svc', 'version', 'v1', 'Service running v1', '2026-01-01T00:00:00.000Z');
    upsertFact(db, 'bitemp2', 'svc', 'version', 'v2', 'Service running v2', '2026-02-01T00:00:00.000Z');
    const combinedQ = queryFactDsts(db, 'bitemp2', '2026-01-15T00:00:00.000Z', { query: 'service', tx_as_of: new Date(Date.now() + 5000).toISOString() });
    assert.deepEqual(combinedQ, ['v1'], 'Combined valid-time + tx-time query must preserve January history');

    const legTitle1 = 'Tool failed (8x)';
    seedLegacyImp(db, { id: 'imp_drift1', fp: sha256(`manual|reliability|eng|${legTitle1.toLowerCase()}`).slice(0, 24), component: 'eng', title: legTitle1, occurrences: 2, status: 'open', now: nowIso });
    assert.equal(recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'eng', title: 'Tool failed (8x)' }).item_id, 'imp_drift1');
    const hit2 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'eng', title: 'Tool failed (9x)' });
    assert.equal(hit2.item_id, 'imp_drift1', 'Reconciled legacy row must keep matching after counter changes 8x -> 9x');
    assert.equal(hit2.occurrences, 4);

    assert.deepEqual(cap('code-graph:extract-polyglot', { source_text: 'package main\nimport "example.com/app/pkg"\n', ext: '.go' }).specifiers, ['go-pkg:example.com/app/pkg']);

    writeMemoryNote(db, { project: 'mem-p3', slug: 'v1', title: 'V1', content: 'old' });
    writeMemoryNote(db, { project: 'mem-p3', slug: 'v2', title: 'V2', content: 'new', supersedesSlug: 'v1' });
    assert.equal(writeMemoryNote(db, { project: 'mem-p3', slug: 'v2', title: 'V2 edit', content: 'newer' }).supersedes_slug, 'v1', 'writeMemoryNote response must report preserved supersedes_slug');

    const missingDb = path.join(tmpDir, 'does-not-exist.db');
    assert.equal((await runCliJson(['audit-verify', '--db', missingDb])).error, 'DB_NOT_FOUND');
    assert.equal(fs.existsSync(missingDb), false, 'audit-verify must NEVER create a missing database file');
  }));

test('v7.0.0: Wave C4 Pass-3 adversarial remediation matrix (restore coordination, pause parity, semantic-merge, duplex-mux, async SQL guard, JCS, bitemporal)', () =>
  withV7Test('collab-hub-v7-c4-', async ({ tmpDir, db, nowIso }) => {
    // 1. Restore coordination, dead-owner reclaim, corrupt journal abort, untrusted journal paths, POSIX DELETE-mode guard.
    const targetDbPath = path.join(tmpDir, 'target.db'), snapDbPath = path.join(tmpDir, 'snap.db');
    withHubDb(targetDbPath, (seedDb) => {
      seedDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('state', 'v1', nowIso);
      shadowCanary(seedDb, snapDbPath, { migrations: [] });
      seedDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('v2', 'state');
      assert.throws(() => safeRestore(targetDbPath, snapDbPath), /TARGET_DB_BUSY_QUIESCE_REQUIRED/);
    });

    const lockPath = `${targetDbPath}.restore.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ token: 'live-tok', pid: process.pid, ts: Date.now() }));
    assertOpenBlocked(targetDbPath, /DB_RESTORE_IN_PROGRESS/);
    fs.unlinkSync(lockPath);

    const corruptJournal = `${targetDbPath}.restore-journal.abcdef123456.json`;
    fs.writeFileSync(corruptJournal, '{not-json');
    assert.throws(() => safeRestore(targetDbPath, snapDbPath), /RESTORE_PRIOR_RECOVERY_INCOMPLETE/);
    fs.unlinkSync(corruptJournal);

    const sentinel = path.join(tmpDir, 'innocent-sentinel.txt'), absentTarget = path.join(tmpDir, 'absent.db');
    fs.writeFileSync(sentinel, 'DO_NOT_DELETE');
    fs.copyFileSync(snapDbPath, absentTarget);
    writeRestoreJournal(absentTarget, '112233445566', 'swapping', { pid: 999999, existed: false, extra: { stagePath: sentinel, target_db_path: sentinel } });
    assertProps(rec(absentTarget, tmpDir, { after_writers_stopped: 'rollback' }), { ok: true, recovered: 1 });
    assert.equal(fs.existsSync(sentinel), true, 'Recovery MUST never delete paths read from untrusted journal JSON');
    assert.equal(fs.existsSync(absentTarget), false, 'Unverified install onto initially absent target must be removed on replay');

    fs.writeFileSync(lockPath, JSON.stringify({ token: 'dead-tok', pid: 999999, ts: Date.now() }));
    assert.equal(safeRestore(targetDbPath, snapDbPath).ok, true);
    assert.equal(fs.existsSync(lockPath), false);

    if (process.platform !== 'win32') {
      const delTarget = path.join(tmpDir, 'del-mode.db'), delSnap = path.join(tmpDir, 'del-snap.db');
      const delW = new DatabaseSync(delTarget);
      delW.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('old');");
      withSqlite(delSnap, (s) => s.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('snap');"));
      const restoreDelete = () => safeRestore(delTarget, delSnap);
      let hiddenByOpenHandle = false;
      try {
        try { assert.equal(restoreDelete().ok, true); }
        catch (err) {
          if (process.platform !== 'linux' || fs.statfsSync(tmpDir).type !== 0x01021997) throw err;
          assert.match(err.message, /TARGET_DB_BUSY_QUIESCE_REQUIRED: renamed file is hidden/);
          hiddenByOpenHandle = true;
        }
        if (!hiddenByOpenHandle) assert.throws(() => delW.exec("INSERT INTO t VALUES ('ghost');"), /not a database/i);
      } finally { delW.close(); }
      if (hiddenByOpenHandle) {
        const replay = rec(delTarget, tmpDir);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(readCol(delTarget, 'SELECT v FROM t', 'v')[0], 'old');
        assert.equal(restoreDelete().ok, true);
      }
    }

    // 2. MCP mutating classification & write-free arch_health.
    assertMutatingCases([
      ['collab_roster', {}, true], ['collab_room', { action: 'status' }, true], ['collab_room', { action: 'list' }, false],
      ['collab_handoff_pack', { save_artifact: true }, true], ['collab_handoff_pack', { save_artifact: false }, false],
      ['collab_graph', { action: 'arch_health' }, true], ['collab_graph', { action: 'arch_health', persist_scan: false }, false],
    ]);
    const beforeAssets = listAssets(db, { project: 'collab-hub', limit: 10 }).assets.length;
    await handleToolCall(db, 'collab_graph', { action: 'arch_health', project_dir: REPO_ROOT, project: 'collab-hub', max_files: 5, persist_scan: false });
    assert.equal(listAssets(db, { project: 'collab-hub', limit: 10 }).assets.length, beforeAssets, 'persist_scan:false must not write assets');

    // 3. Strict fleet pause parity across checkout, routine, charter gate, and MCP IFC.
    upsertLogicalWorker(db, { worker_id: 'w-c4', name: 'Worker C4', role: 'implementer', member: 'codex' });
    saveRoutine(db, { routine_id: 'rt-c4', title: 'Routine C4', trigger_mode: 'event', action_type: 'noop' });
    for (const badVal of ['', 'null', '{}', '[]']) {
      db.prepare("INSERT OR REPLACE INTO v6_governance_state (key, value_json, updated_at) VALUES ('global_pause', ?, ?)").run(badVal, nowIso);
      assert.throws(() => checkoutLogicalTaskAtomic(db, { worker_id: 'w-c4', task_id: 't-1', expected_claim_version: 0 }), /FLEET_PAUSE_STATE_CORRUPT/);
      assert.throws(() => triggerRoutine(db, { routine_id: 'rt-c4' }), /FLEET_PAUSE_STATE_CORRUPT/);
      assert.throws(() => evaluateConstitutionalGate(db, { action_type: 'exec', command: 'echo ok' }), /FLEET_PAUSE_STATE_CORRUPT/);
    }
    toggleFleetPause(db, { paused: true, reason: 'c4-test-pause' });
    assertProps(await handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'pack', tool_name: 'ifc-sandbox:evaluate-rule-of-two', arguments: { untrusted_input: false, sensitive_access: false, external_mutation: false },
    }, { fromMcpProtocol: true, profile: 'full' }), { allowed: false, code: 'FLEET_PAUSED' });
    toggleFleetPause(db, { paused: false, reason: 'c4-resume' });

    // 4. Semantic merge 6 edge cases.
    const c4Base = 'const base = 1;\n', c4B = `${c4Base}const b = 2;\n`, c4Fn = 'function f() { return 1; }\n';
    assertMergeCases([
      [c4Base, `class A {\n  static {\n    if (true) {\n      void b;\n    }\n  }\n}\n${c4Base}`, c4B, false, 'Nested static block referencing later TDZ const b must conflict', 'a.mjs'],
      [c4Base, `class A {\n  static x =\n    b\n}\n${c4Base}`, c4B, false, 'Multiline static field referencing later TDZ const b must conflict', 'b.mjs'],
      [c4Base, `class A {\n  [getKey(b)]\n  m() { return 1; }\n}\n${c4Base}`, c4B, false, 'Uninitialized computed class field referencing later TDZ const b must conflict', 'c.mjs'],
      [c4Base, `const x = (function () { return b; })();\n${c4Base}`, c4B, false, 'Function-expression IIFE referencing later TDZ const b must conflict', 'd.mjs'],
      [`${c4Fn}${c4Base}`, `${c4Fn}use(b);\n${c4Base}`, `${c4Fn}${c4B}`, false, 'Bare eager statement following closed function must conflict on TDZ cycle', 'e.mjs'],
      [c4Base, `import { foo } from './a.mjs';\n${c4Base}`, `import { foo } from './b.mjs';\n${c4Base}`, false, 'Colliding local import bindings must conflict instead of emitting unparseable ESM', 'f.mjs'],
    ]);

    // 5. Duplex-mux steering error safety & heartbeat renewal.
    insertSteer(db, 'st-err-1', 't-mux-err', 'abort test', { createdAt: nowIso });
    const uncaught = [], onUncaught = (e) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      const errRes = await capAsync('duplex-mux:steer', { db, task_id: 't-mux-err', live_stdin: new Writable({ write(_c, _e, cb) { cb(new Error('simulated_broken_pipe')); } }) });
      await new Promise((r) => setTimeout(r, 30));
      assertProps(errRes, { ok: false, applied_count: 0 });
      assert.equal(uncaught.length, 0, 'Failing Writable stream must NEVER trigger uncaughtException');
    } finally { process.off('uncaughtException', onUncaught); }

    insertSteer(db, 'st-hb-1', 't-mux-hb', 'frame-1', { createdAt: nowIso });
    insertSteer(db, 'st-hb-2', 't-mux-hb', 'frame-2', { createdAt: new Date(Date.now() + 10).toISOString() });
    const deliveredFrames = [];
    const slowStream = new Writable({ write(c, _e, cb) { deliveredFrames.push(c.toString('utf8')); setTimeout(() => cb(), deliveredFrames.length === 1 ? 1150 : 20); } });
    const w1Promise = capAsync('duplex-mux:steer', { db, task_id: 't-mux-hb', live_stdin: slowStream, worker_id: 'w1', claim_ttl_ms: 1000 });
    await new Promise((r) => setTimeout(r, 1050));
    const w2Res = await capAsync('duplex-mux:steer', { db, task_id: 't-mux-hb', live_stdin: slowStream, worker_id: 'w2', claim_ttl_ms: 1000 });
    const w1Res = await w1Promise;
    assert.equal(w2Res.applied_count, 0, 'Heartbeat renewal must prevent active slow worker from being stolen');
    assert.equal(w1Res.applied_count, 2);
    assert.equal(deliveredFrames.length, 2, 'Zero duplicate frames written across overlapping workers');

    // 6. Pack SQL guard re-arms setAuthorizer post-await.
    let authInstallCount = 0, authClearCount = 0, beforeAwaitInstalls = 0;
    const origSetAuth = db.setAuthorizer.bind(db);
    const spyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'setAuthorizer') return (fn) => { if (fn) authInstallCount += 1; else authClearCount += 1; return origSetAuth(fn); };
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    insertSteer(db, 'st-guard-1', 't-mux-hb', 'post-await-guard', { createdAt: new Date(Date.now() + 20).toISOString() });
    assertProps(await capAsync('duplex-mux:steer', {
      db: spyDb, task_id: 't-mux-hb', live_stdin: new Writable({ write(_c, _e, cb) { beforeAwaitInstalls = authInstallCount; setTimeout(() => cb(), 25); } }),
    }), { ok: true, applied_count: 1 });
    assert.ok(authInstallCount > beforeAwaitInstalls, `Pack SQL authorizer MUST be re-armed for post-await SQL statements (${authInstallCount} vs ${beforeAwaitInstalls})`);
    assert.equal(authInstallCount, authClearCount, 'Every guarded SQL phase must cleanly clear authorizer');

    // 7. Unreadable overrides, live-PID lock, regex import scan, detached bundle validation.
    const appDir = path.join(tmpDir, 'app-ov'), ovFile = path.join(appDir, 'local', 'module-overrides.json');
    writeFiles(appDir, { 'local/module-overrides.json': '{corrupt-json' });
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot: appDir }), /MODULE_OVERRIDES_UNREADABLE/);
    assert.throws(() => setLocalModuleOverride({ appRoot: appDir, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false }), /MODULE_OVERRIDES_UNREADABLE/);
    fs.writeFileSync(ovFile, '{"modules":{},"slots":{}}\n');
    const ovLock = `${ovFile}.lock`, oldTime = new Date(Date.now() - 65000);
    fs.writeFileSync(ovLock, JSON.stringify({ token: 'live-ov', pid: process.pid, ts: Date.now() - 65000 }));
    fs.utimesSync(ovLock, oldTime, oldTime);
    assert.throws(() => setLocalModuleOverride({ appRoot: appDir, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false }), /Timed out acquiring lock/, '61s-old lock owned by live PID MUST NOT be stolen');
    fs.unlinkSync(ovLock);

    assert.ok(packViolations('code-graph', "const r = /['\"]/;\nimport evil from 'evil-external-dep';\n").includes('external-dep:evil-external-dep'), 'Regex literal with quotes must not hide subsequent imports');

    const { outPath: bOut, doc: bDoc } = packAndTamperBundle(tmpDir, 'tamper.chpack.json', (d) => { d.entries[0].source = null; d.entries[0].sha256 = null; });
    assert.equal(verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: bOut, env: { COLLAB_HUB_DISABLE_MODULES: bDoc.entries[0].id } }).ok, false, 'Detached bundle entry with null source/digest must fail verification');

    // 8-9. sqlite_autoindex_* REINDEX guard & strict JCS rejections.
    withPackTableGuard(db, { packId: 'auto-idx-test', ownedTables: ['p_auto_uniq'], allowOwnedBootstrapDdl: true }, () => {
      db.exec('CREATE TABLE p_auto_uniq (id TEXT UNIQUE) STRICT;');
      assert.throws(() => db.exec('REINDEX p_auto_uniq;'), /not authorized/i);
    });
    for (const bad of [undefined, Object(1n), new Number(1)]) assert.throws(() => jcsStringify(bad), TypeError);
    const sparse = new Array(1);
    Object.defineProperty(Array.prototype, 0, { value: 'inherited', configurable: true });
    try { assert.throws(() => jcsStringify(sparse), TypeError); } finally { delete Array.prototype[0]; }

    // 10. Backdated temporal facts split intervals cleanly.
    upsertFact(db, 'bt-c4', 'svc', 'ver', 'v1', 'v1 jan', '2026-01-01T00:00:00.000Z');
    upsertFact(db, 'bt-c4', 'svc', 'ver', 'v3', 'v3 mar', '2026-03-01T00:00:00.000Z');
    upsertFact(db, 'bt-c4', 'svc', 'ver', 'v2', 'v2 feb', '2026-02-01T00:00:00.000Z');
    for (const [asOf, expected] of [['2026-01-15T00:00:00.000Z', ['v1']], ['2026-02-15T00:00:00.000Z', ['v2']], ['2026-04-01T00:00:00.000Z', ['v3']]]) {
      assert.deepEqual(queryFactDsts(db, 'bt-c4', asOf, { query: 'svc' }), expected);
    }

    // 11. Applied legacy evolution item rotates historical fp.
    const appLegTitle = 'Worker stuck (8x)';
    seedLegacyImp(db, { id: 'imp_app_leg', fp: sha256(`manual|reliability|ops|${appLegTitle.toLowerCase()}`).slice(0, 24), component: 'ops', title: appLegTitle, occurrences: 3, status: 'applied', now: nowIso });
    const reg1 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'ops', title: 'Worker stuck (8x)' });
    const reg2 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'ops', title: 'Worker stuck (9x)' });
    assert.equal(reg1.item_id, reg2.item_id, 'Subsequent counter drift must reuse single open regression row');
    assert.equal(reg2.occurrences, 2);
    assert.equal(listImprovementItems(db, { limit: 20 }).filter((r) => r.component === 'ops').length, 2, 'Should keep 1 historical applied row + 1 open regression row');

    // 12. Git pool handles 13 distinct concurrent repo_dir keys.
    const distinctGitDirs = [
      REPO_ROOT, path.join(REPO_ROOT, 'src'), path.join(REPO_ROOT, 'src', 'kernel'), path.join(REPO_ROOT, 'src', 'packs'),
      ...['audit-ledger', 'bandit-finops', 'cache-context', 'canary-upgrader', 'code-graph', 'doctor-dst', 'duplex-mux', 'git-plumbing', 'ifc-sandbox'].map((p) => path.join(REPO_ROOT, 'src', 'packs', p)),
    ];
    const gitReads = await Promise.all(distinctGitDirs.map((repo_dir) => capAsync('git-plumbing:batch-read', { repo_dir, spec: 'HEAD:package.json' })));
    assert.equal(gitReads.length, 13);
    assert.equal(gitReads.every((r) => r.ok && !r.missing), true, 'All 13 concurrent distinct pool keys must succeed');

    // 13-15. Go package dir resolution, audit falsy payloads, stdio profile / inferred env root / GET /mcp discovery.
    const goMap = new Map([
      ['cmd/server/main.go', { asset_id: 'go1', ref_path: 'cmd/server/main.go' }],
      ['internal/auth/auth.go', { asset_id: 'go2', ref_path: 'internal/auth/auth.go' }],
      ['internal/codec/json.go', { asset_id: 'go3', ref_path: 'internal/codec/json.go' }],
    ]);
    assert.equal(cap('code-graph:resolve-specifier', { from_rel_posix: 'cmd/server/main.go', specifier: 'go-pkg:example.com/myapp/internal/auth', module_by_path: goMap })?.asset?.ref_path, 'internal/auth/auth.go');
    assert.equal(cap('code-graph:resolve-specifier', { from_rel_posix: 'cmd/server/main.go', specifier: 'go-pkg:net/http', module_by_path: goMap }), null);

    withEnv({ COLLAB_HUB_AUDIT_KEY_FILE: path.join(tmpDir, 'audit-falsy-key.json') }, () => {
      for (const p of [false, 0, '', null, {}]) assert.equal(cap('audit-ledger:append', { db, action_kind: 'falsy_test', actor: 'test', payload: p }).ok, true);
      const falsyRows = db.prepare("SELECT redacted_json, params_sha256 FROM p_audit_ledger WHERE action_kind = 'falsy_test' ORDER BY seq ASC").all();
      assert.deepEqual(falsyRows.map((r) => r.redacted_json), ['false', '0', '""', 'null', '{}']);
      assert.equal(new Set(falsyRows.map((r) => r.params_sha256)).size, 5, 'false, 0, "", null, and {} MUST produce 5 distinct params_sha256 digests');
      assert.equal(cap('audit-ledger:verify', { db }).ok, true);
    });

    assert.throws(() => resolveEffectiveMcpScope({ serverMaxProfile: 'bogus_profile', reqProfile: 'micro' }), /INVALID_MCP_SERVER_PROFILE/);
    const rootA = path.join(tmpDir, 'root-a'), rootB = path.join(tmpDir, 'root-b');
    setLocalModuleOverride({ appRoot: rootA, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false });
    setLocalModuleOverride({ appRoot: rootB, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: true });
    withEnv({ COLLAB_HUB_APP_ROOT: rootA }, () => {
      resetKernelBootState();
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      process.env.COLLAB_HUB_APP_ROOT = rootB;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), true, 'Inferred env root must switch cleanly from A to B');
    });

    let mcpDiscoveryBody = null;
    await handleStreamableMcpHttp(
      { method: 'GET', headers: { host: '127.0.0.1:5290', accept: 'application/json' } }, {}, new URL('http://127.0.0.1:5290/mcp'), db,
      { actualPort: 5290, readBoundedJson: async () => ({}), baseHeaders: {}, sendJson: (_res, _code, body) => { mcpDiscoveryBody = body; } },
    );
    assert.deepEqual(mcpDiscoveryBody?.profiles, ['micro', 'core', 'cockpit', 'full']);
  }));

test('v7.0.0: Wave C5 Pass-4 adversarial remediation matrix (restore I/O & hardlink, reclaim recovery, MCP write-free, ESM merge, SQL iterator, slots, Go, cache-context)', () =>
  withV7Test('collab-hub-v7-c5-', async ({ tmpDir, db, nowIso }) => {
    // 1. Restore hardlink refusal, corrupt target, journal open block, verified replay rollback.
    const tDb = path.join(tmpDir, 'c5-target.db'), sDb = path.join(tmpDir, 'c5-snap.db');
    withHubDb(tDb, (initDb) => {
      initDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('k', 'v1', nowIso);
      shadowCanary(initDb, sDb, { migrations: [] });
    });

    const hlAlias = path.join(tmpDir, 'hardlink-alias.db');
    fs.linkSync(tDb, hlAlias);
    assert.throws(() => safeRestore(tDb, sDb), /TARGET_DB_HARDLINKED_UNSAFE/);
    assert.equal(fs.readFileSync(hlAlias).subarray(0, 16).toString('utf8'), 'SQLite format 3\0');
    fs.unlinkSync(hlAlias);

    const badTarget = path.join(tmpDir, 'corrupt-target.db');
    fs.writeFileSync(badTarget, 'NOT_A_VALID_SQLITE_FILE_AT_ALL');
    assert.throws(() => safeRestore(badTarget, sDb), /TARGET_DB_EXCLUSIVE_LOCK_FAILED/);

    fs.writeFileSync(`${tDb}.restore.lock`, JSON.stringify({ token: 'dead', pid: 999999, ts: Date.now() }));
    const jFile = writeRestoreJournal(tDb, 'deadbeef1234', 'planned', { pid: 999999, withIds: false });
    assertOpenBlocked(tDb, /DB_RESTORE_RECOVERY_REQUIRED/);
    fs.unlinkSync(`${tDb}.restore.lock`);
    fs.unlinkSync(jFile);

    const repTarget = path.join(tmpDir, 'rep-verified.db');
    fs.copyFileSync(sDb, `${repTarget}.bak.999999.aabbccddeeff`);
    fs.writeFileSync(repTarget, 'TRUNCATED_CORRUPT_TARGET');
    writeRestoreJournal(repTarget, 'aabbccddeeff', 'verified', { pid: 999999 });
    assert.equal(rec(repTarget, tmpDir, { after_writers_stopped: 'rollback' }).ok, true);
    assert.equal(fs.readFileSync(repTarget).subarray(0, 16).toString('utf8'), 'SQLite format 3\0', 'Corrupt verified target must roll back to valid backup');

    // 2. Abandoned .reclaim marker recovered cleanly.
    const lck = path.join(tmpDir, 'reclaim-test.lock');
    fs.writeFileSync(lck, JSON.stringify({ token: 'old', pid: 999999, ts: Date.now() }));
    fs.writeFileSync(`${lck}.reclaim`, JSON.stringify({ pid: 999999, ts: Date.now() }));
    const acquiredTok = acquireExclusiveLock(lck, 500);
    assert.ok(acquiredTok);
    releaseOwnedLock(lck, acquiredTok);

    // 3. Cooldown action parity, mistyped profile, write-free JSON-RPC arch_health.
    assertMutatingCases([['collab_cooldown', { action: 'status' }, false], ['collab_cooldown', { action: 'list' }, true]]);
    await assert.rejects(() => handleToolCall(db, 'collab_cooldown', { action: 'list', member: 'codex' }), /Unsupported collab_cooldown action/);
    assert.throws(() => resolveEffectiveMcpScope({ reqProfile: 'mirco_typo' }), /INVALID_MCP_PROFILE/);
    const totalBefore = totalChanges(db);
    const rpcArch = await rpcCall(db, 77, 'collab_graph', { action: 'arch_health', project_dir: REPO_ROOT, max_files: 5, persist_scan: false });
    assert.equal(rpcArch?.result?.isError, undefined);
    assert.equal(totalChanges(db), totalBefore, 'JSON-RPC persist_scan:false must perform 0 SQLite mutations');

    // 4. Semantic merge 4 ESM cases.
    assertMergeCases([
      ['const base = 1;\n', 'class A {\n  x\n  static { void b; }\n}\nconst base = 1;\n', 'const base = 1;\nconst b = 2;\n', false, 'e1', 'e1.mjs'],
      ['const base = 1;\n', 'const x = b;\nconst base = 1;\n', 'const base = 1;\nconst a = 1, b = 2;\n', false, 'e2', 'e2.mjs'],
      ['const base = 1;\n', 'function f() { return 1; } run(b);\nconst base = 1;\n', 'const base = 1;\nconst b = 2;\n', false, 'e3', 'e3.mjs'],
      ['const base = 1;\n', 'export default function a() { return 1; }\nconst base = 1;\n', 'export default function b() { return 2; }\nconst base = 1;\n', false, 'e4', 'e4.mjs'],
    ]);

    // 5-6. Invalid overrides & unsupported vcs_backend slot.
    const badOvApp = path.join(tmpDir, 'bad-ov-app');
    for (const raw of ['{"modules":{"review-lens":"false"}}', '{"modules":[]}', '{"slots":{"merge_driver":123}}']) {
      writeFiles(badOvApp, { 'local/module-overrides.json': raw });
      assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot: badOvApp }), /MODULE_OVERRIDES_UNREADABLE/);
      assert.throws(() => setLocalModuleOverride({ appRoot: badOvApp, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: true }), /MODULE_OVERRIDES_UNREADABLE/);
    }
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db });
    withEnv({ COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' }, () => {
      assert.throws(() => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_jj_1', member: 'codex' }), /VCS_BACKEND_UNSUPPORTED/);
    });
    bootClean({ db });

    // 7. Context-aware regex & divergent bundle middle-dot scan.
    assert.ok(packViolations('code-graph', "if (ok) /['\"]/.test(x);\nconst n = 1 / 2;\nimport evil from 'evil-after-ctrl';\n").includes('external-dep:evil-after-ctrl'));
    const { outPath: divBundle } = packAndTamperBundle(tmpDir, 'div-md.chpack.json', (d) => {
      d.entries[0].source = `${d.entries[0].source}\n// middle dot \u00B7 embedded\n`;
      d.entries[0].sha256 = sha256(d.entries[0].source);
      d.entries[0].lines = d.entries[0].source.trimEnd().split('\n').length;
      d.entries[0].bytes = Buffer.byteLength(d.entries[0].source, 'utf8');
    });
    const divCheck = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: divBundle });
    assert.equal(divCheck.ok, false);
    assert.ok(divCheck.middle_dot_violations > 0, 'Divergent installed bundle must still report embedded middle-dot violations');

    // 8-9. Temporal exact retry & pre-upgrade v6 regression adoption.
    const r1 = upsertFact(db, 'retry-c5', 'api', 'owner', 'alice', 'Alice owns API', '2026-05-01T00:00:00.000Z');
    assertProps(upsertFact(db, 'retry-c5', 'api', 'owner', 'alice', 'Alice owns API', '2026-05-01T00:00:00.000Z'), { deduplicated: true, edge_id: r1.edge_id });
    assert.equal(queryFactDsts(db, 'retry-c5', '2026-05-10T00:00:00.000Z', { query: 'api' }).length, 1);

    const v6Fp = sha256('manual|reliability|c5comp|timeout error').slice(0, 24);
    seedLegacyImp(db, { id: 'imp_v6_app', fp: v6Fp, component: 'c5comp', title: 'Timeout error', occurrences: 2, status: 'applied', now: nowIso });
    seedLegacyImp(db, { id: 'imp_v6_reg', fp: `${v6Fp}_m12345`, component: 'c5comp', title: '[Regression] Timeout error (3x)', occurrences: 1, status: 'open', now: nowIso });
    assertProps(recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'c5comp', title: 'Timeout error (4x)' }), { item_id: 'imp_v6_reg', occurrences: 2 });
    assert.equal(listImprovementItems(db, { limit: 50 }).filter((r) => r.component === 'c5comp').length, 2);

    // 10-12. Go aliased import, pinned vs inferred env root, cache-context no_db, 1000-line diff scan, metadata parity.
    assert.deepEqual(cap('code-graph:extract-polyglot', { source_text: 'package main\nimport auth "example.com/myapp/internal/auth"\n', ext: '.go' }).specifiers, ['go-pkg:example.com/myapp/internal/auth']);
    const topHttpMap = new Map([['http/server.go', { asset_id: 'gh1', ref_path: 'http/server.go' }], ['internal/auth/auth.go', { asset_id: 'gh2', ref_path: 'internal/auth/auth.go' }]]);
    assert.equal(cap('code-graph:resolve-specifier', { from_rel_posix: 'main.go', specifier: 'go-pkg:net/http', module_by_path: topHttpMap }), null, 'Stdlib net/http must NEVER match top-level repo http/ package');
    const goAuthRes = cap('code-graph:resolve-specifier', { from_rel_posix: 'main.go', specifier: 'go-pkg:example.com/myapp/internal/auth', module_by_path: topHttpMap, go_module_path: 'example.com/myapp' });
    assert.equal(goAuthRes?.asset?.ref_path, 'internal/auth/auth.go');

    const rPin = path.join(tmpDir, 'root-pin');
    setLocalModuleOverride({ appRoot: rPin, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false });
    withEnv({ COLLAB_HUB_APP_ROOT: rPin }, () => {
      resetKernelBootState();
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      ensureKernelPacksBooted({ appRoot: rPin });
      delete process.env.COLLAB_HUB_APP_ROOT;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false, 'Explicitly pinned root must survive env unset');
      resetKernelBootState();
      process.env.COLLAB_HUB_APP_ROOT = rPin;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      delete process.env.COLLAB_HUB_APP_ROOT;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), true, 'Unsetting inferred root must revert to default');
    });

    const bigText = 'X'.repeat(700);
    assertProps(cap('cache-context:offload-vault', { db: null, raw_output: bigText, threshold_chars: 100 }), { offloaded: false, text: bigText });

    const bigDiff = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '+++ b/test/a.test.mjs', ...Array.from({ length: 1000 }, (_, i) => `+assert.equal(fn(${i}), ${i});`)].join('\n');
    const t0Diff = Date.now();
    scanDiffForTestTampering(bigDiff);
    assert.ok(Date.now() - t0Diff < 1000, '1000-line diff scan must not re-read modules.json per line');
    assert.match(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'server.json'), 'utf8')).description, /micro/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'), /COLLAB_HUB_SLOT_/);
  }));

test('v7.0.0: Wave C6 Pass-5 adversarial remediation matrix (all 7 P1 + 11 P2 + 2 P3)', () =>
  withV7Test('ch-v7-c6-', async ({ tmpDir, appRoot, db, nowIso }) => {
    // 1-3. Verified replay transient BUSY, tombstoned backup, missing target+backup, lock held, corrupt verified journal.
    const rDir = mkDir(tmpDir, 'restore-c6');
    const targetDb = path.join(rDir, 'target.db'), nonce1 = 'aabbccddeeff', bakPath = `${targetDb}.bak.${process.pid}.${nonce1}`;
    withSqlite(targetDb, (d) => d.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('committed_new');"));
    withSqlite(bakPath, (d) => d.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('old_backup');"));
    const jPath1 = writeRestoreJournal(targetDb, nonce1, 'verified');
    withSqlite(targetDb, (holder) => {
      holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
      try {
        assertProps(rec(targetDb, rDir), { ok: false, recovered: 0 }, 'Transient SQLITE_BUSY must return ok:false without rolling back');
        assert.equal(fs.existsSync(jPath1), true, 'Journal must be preserved on inconclusive health check');
      } finally { holder.exec('ROLLBACK;'); }
    });
    assertProps(rec(targetDb, rDir), { ok: true, recovered: 1 });
    assert.equal(readCol(targetDb, 'SELECT v FROM t', 'v')[0], 'committed_new', 'Committed target data must survive transient busy replay');

    const tombTarget = path.join(rDir, 'tomb.db'), nonce2 = '112233445566';
    const tb = Buffer.alloc(4096, 0xff); tb.write('COLLABHUB_REPLACED_INODE_CLOSED\0', 0, 'utf8');
    fs.writeFileSync(tombTarget, Buffer.alloc(64, 0x00));
    fs.writeFileSync(`${tombTarget}.bak.${process.pid}.${nonce2}`, tb);
    const jPath2 = writeRestoreJournal(tombTarget, nonce2, 'verified');
    assert.equal(rec(tombTarget, rDir).ok, false, 'Tombstoned backup must never be promoted as live');
    assert.equal(fs.existsSync(jPath2), true);
    fs.unlinkSync(jPath2);

    const missTarget = path.join(rDir, 'missing.db');
    const jPath3 = writeRestoreJournal(missTarget, '665544332211', 'planned', { withIds: false });
    assert.equal(rec(missTarget, rDir).ok, false, 'Missing target AND missing backup must return ok:false');
    assert.equal(fs.existsSync(jPath3), true);
    fs.unlinkSync(jPath3);

    const liveTarget = path.join(rDir, 'live.db'), liveLock = `${liveTarget}.restore.lock`;
    const liveTok = acquireExclusiveLock(liveLock, 0);
    const liveJournal = writeRestoreJournal(liveTarget, '001122334455', 'planned', { existed: false, withIds: false });
    try {
      assert.throws(() => rec(liveTarget, rDir), /RESTORE_MAINTENANCE_LOCK_HELD/);
      assert.equal(fs.existsSync(liveJournal), true, 'Direct replay must not delete planned journal of live restore');
    } finally { releaseOwnedLock(liveLock, liveTok); fs.unlinkSync(liveJournal); }

    const gateTarget = path.join(rDir, 'gate.db'), badVerifiedJournal = `${gateTarget}.restore-journal.abcdef012345.json`;
    withSqlite(gateTarget, (gd) => gd.exec('CREATE TABLE k(x INTEGER);'));
    fs.writeFileSync(badVerifiedJournal, JSON.stringify({ phase: 'verified' }));
    assertOpenBlocked(gateTarget, /DB_RESTORE_RECOVERY_REQUIRED/);
    fs.unlinkSync(badVerifiedJournal);

    // 4. Semantic merge 5 cases.
    const c6A = 'export const a = 1;\n', c6Ok = 'export function ok() { return 1; }\n', c6Base = 'export function base() { const x = 0; return x; }\n';
    assertMergeCases([
      [c6A, `${c6A}export default a;\n`, `${c6A}export { a as default };\n`, false, 'export default + export { a as default } must conflict'],
      [c6A, `${c6A}export const b = 2, c = 3;\n`, `${c6A}export const d = 4;\nexport { d as c };\n`, false, 'export const b, c + export { d as c } must conflict'],
      ['export function helper() { return 1; }\nexport const b = 2;\n', 'export function helper() { return b; }\nexport const b = 2;\n',
        'export function helper() { return 1; }\nexport const eager = helper();\nexport const b = 2;\n', false, 'Transitive eager call to const declared later must conflict'],
      [`const helper = 42;\n${c6Ok}`, c6Ok, `const helper = 42;\n${c6Ok}export const val = helper + 1;\n`, false, 'Deleting helper while other branch adds eager use must conflict'],
      [c6Base, `${c6Base}export function f1() { const x = 1; return x; }\n`, `${c6Base}export function f2() { const x = 2; return x; }\n`,
        true, 'Identical local const inside separate functions must still merge cleanly'],
    ]);

    // 5-6. merge_driver=sem-sidecar & HTTP disable audit-ledger failure.
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    withEnv({ COLLAB_SLOT_MERGE_DRIVER: 'sem-sidecar' }, () => assert.throws(() => speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD'), /MERGE_DRIVER_UNSUPPORTED/));
    bootClean({ appRoot, db });

    const ovCheckPath = path.join(appRoot, 'local', 'module-overrides.json');
    const brokenDb = openHubDb(':memory:'); brokenDb.close();
    const ovResp = await postV7Override(brokenDb, { module_id: 'audit-ledger', enabled: false });
    assert.equal(ovResp.status, 500);
    assert.match(String(ovResp.body?.error || ''), /AUDIT_LEDGER_APPEND_FAILED/);
    if (fs.existsSync(ovCheckPath)) assert.notEqual(JSON.parse(fs.readFileSync(ovCheckPath, 'utf8'))?.modules?.['audit-ledger'], false, 'audit-ledger must NOT be disabled after append failure');

    // 7. Quoted Go module directive & stale edge pruning.
    const goProj = path.join(tmpDir, 'go-c6');
    writeFiles(goProj, {
      'go.mod': 'module "example.com/quotedmod"\n\ngo 1.22\n',
      'main.go': 'package main\nimport "example.com/quotedmod/internal/util"\nfunc main() { util.Run() }\n',
      'internal/util/util.go': 'package util\nfunc Run() {}\n',
      'root.go': 'package main\nfunc Helper() {}\n',
    });
    assert.deepEqual(cap('code-graph:extract-polyglot', { source_text: 'package main\nimport "myapp"\n', ext: '.go' }).specifiers, ['go-pkg:myapp']);
    assert.equal(analyzeArchitectureHealth(db, { projectDir: goProj, project: 'go-c6', persistScan: false, workspaceRoot: tmpDir }).scanned_files, 3, 'Non-persistent arch health must scan all 3 Go files');
    scanAssets(db, goProj, 'go-c6', tmpDir);
    assert.equal(listAssets(db, { project: 'go-c6' }).edges.filter((e) => e.relation === 'depends_on').length, 1, 'Quoted go.mod must resolve local Go import');
    fs.writeFileSync(path.join(goProj, 'main.go'), 'package main\nimport "net/http"\nfunc main() { _ = http.StatusOK }\n');
    scanAssets(db, goProj, 'go-c6', tmpDir);
    assert.equal(listAssets(db, { project: 'go-c6' }).edges.filter((e) => e.relation === 'depends_on').length, 0, 'Rescan must prune obsolete depends_on edge');

    // 8-10. Zero-timeout dead lock reclaim, blank reqProfile, write-free MCP call with desktop host.
    const deadLock = path.join(rDir, 'dead.lock');
    fs.writeFileSync(deadLock, JSON.stringify({ token: 'old', pid: 999999, ts: Date.now() - 60000 }));
    fs.writeFileSync(`${deadLock}.reclaim`, JSON.stringify({ pid: 999999, ts: Date.now() - 60000 }));
    const reclaimedTok = acquireExclusiveLock(deadLock, 0);
    assert.ok(reclaimedTok);
    releaseOwnedLock(deadLock, reclaimedTok);
    for (const blank of ['', '   ']) assert.throws(() => resolveEffectiveMcpScope({ reqProfile: blank }), /INVALID_MCP_PROFILE/);

    const sess = { detectedHostMember: 'codex', detectedClientName: 'Codex Desktop', cancelledIds: new Set() };
    const chBefore = totalChanges(db);
    const httpOpts = { transport: 'http', profile: 'full', sessionState: sess };
    const okNonPersist = await rpcCall(db, 101, 'collab_graph', { action: 'arch_health', project_dir: REPO_ROOT, persist_scan: false, max_files: 10 }, httpOpts);
    assert.equal(okNonPersist.result.isError, undefined, `Expected success: ${okNonPersist.result?.content?.[0]?.text}`);
    assert.equal((await rpcCall(db, 102, 'collab_graph', { action: 'invalid_action_xyz', persist_scan: false }, httpOpts)).result.isError, true);
    assert.equal(totalChanges(db), chBefore, 'persist_scan:false must produce 0 SQLite writes on both success and error with desktop host');

    // 11. Read-only room & approval lists (skipExpire: true).
    const roomDir = mkDir(tmpDir, 'room-c6');
    const roomRes = await createCollabRoom(db, { name: 'c6-room', projectDir: roomDir, workspaceRoot: tmpDir, writeAgentPointers: false, createGitRepo: false, confirmed: true });
    const roomId = roomRes.room?.room_id || roomRes.room_id, pastIso = '2000-01-01T00:00:00.000Z';
    db.prepare(
      "INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, status, lease_expires_at, created_at, updated_at) "
      + "VALUES ('clm_old', ?, 'src/a.mjs', 'codex', 't1', 'active', ?, ?, ?)",
    ).run(roomId, pastIso, pastIso, pastIso);
    insertApproval(db, { id: 'apr_old', summary: 'old', hash: 'abc', expiresAt: pastIso, createdAt: pastIso });
    const roBefore = totalChanges(db);
    const roRooms = listCollabRooms(db, { skipExpire: true });
    const roApprovals = listApprovalRequests(db, { status: 'pending', skipExpire: true });
    assert.equal(totalChanges(db), roBefore, 'skipExpire:true must make 0 DB writes');
    assert.equal(roRooms.find((r) => r.room_id === roomId).active_claims, 0, 'Expired lease must report 0 active_claims');
    assert.equal(roApprovals.approvals.length, 0, 'Expired approval must not appear in pending list');
    assertProps(roApprovals.counts, { pending: 0, expired: 1 });

    // 12-13. Temporal duplicate collapse & case-divergent regression adoption.
    upsertFact(db, 'c6', 'S', 'uses', 'D', 'dup', '2026-01-01T00:00:00.000Z');
    seedTemporalEdges(db, 'c6', [['tme_manual_dup', 'S', 'uses', 'D', 'dup', '2026-01-01T00:00:00.000Z']]);
    assert.equal(upsertFact(db, 'c6', 'S', 'uses', 'D', 'dup', '2026-01-01T00:00:00.000Z').deduplicated, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM p_temporal_edges WHERE project_scope = 'c6' AND src_entity = 'S' AND expired_at IS NULL").get().c, 1, 'Temporal retry must expire pre-existing redundant duplicate');

    const cFp = sha256('manual|reliability|router|drift err').slice(0, 24);
    seedLegacyImp(db, { id: 'imp_case_app', fp: cFp, component: 'Router', title: 'Drift err', status: 'applied', now: nowIso });
    seedLegacyImp(db, { id: 'imp_case_reg', fp: `${cFp}_m99`, component: 'Router', title: '[Regression] Drift err', status: 'open', now: nowIso });
    assert.equal(recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'router', title: 'Drift err' }).item_id, 'imp_case_reg');
    assert.equal(listImprovementItems(db, { limit: 50 }).filter((r) => r.component.toLowerCase() === 'router').length, 2);

    // 14-16. POSIX extra roots, allow-root invalid config, torn changelog repair, fresh process 45/45 verify, docs parity.
    if (process.platform !== 'win32') {
      withEnv({ COLLAB_HUB_EXTRA_ROOTS: '/one:/two:D:\\win\\proj' }, () => {
        const pol = loadPolicy();
        assert.ok(pol.extraAllowedRoots.includes('/one') && pol.extraAllowedRoots.includes('/two'), 'Must split POSIX /one:/two');
        assert.ok(pol.extraAllowedRoots.includes('/mnt/d/win/proj'), 'Must preserve Windows drive prefix on POSIX');
      });
    }
    writeFiles(appRoot, { 'local/config.json': JSON.stringify({ extraAllowedRoots: [42] }) });
    await withEnv({ COLLAB_HUB_APP_ROOT: appRoot }, () => assert.rejects(() => runModuleCli(['allow-root', goProj]), /LOCAL_CONFIG_UNREADABLE/));
    fs.unlinkSync(path.join(appRoot, 'local', 'config.json'));

    const tornLog = path.join(tmpDir, 'status', 'audit-changelog.jsonl');
    writeFiles(tmpDir, { 'status/audit-changelog.jsonl': '{"ts":"2026-01-01","status_sha256":"p' });
    reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'status', 'module-status.json'), changelogPath: tornLog });
    const repairedLines = fs.readFileSync(tornLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(repairedLines.length, 1);
    assert.ok(JSON.parse(repairedLines[0]).status_sha256);

    const freshCode = "import { bootAllEnabledPacks, verifyDeclaredCapabilities } from './src/kernel/index.mjs';"
      + ' bootAllEnabledPacks({ repoRoot: process.cwd(), env: {} });'
      + ' console.log(JSON.stringify(verifyDeclaredCapabilities({ repoRoot: process.cwd(), env: {} })));';
    const freshVer = JSON.parse(execFileSync(process.execPath, ['-e', freshCode], { cwd: REPO_ROOT, encoding: 'utf8' }).trim());
    const freshInv = readModuleInventory({ repoRoot: REPO_ROOT, appRoot, env: {} });
    const expectedFreshCapCount = [...freshInv.modules, ...freshInv.bridges]
      .filter((m) => m.effective_enabled).reduce((sum, m) => sum + (m.capabilities || []).length, 0);
    assert.ok(expectedFreshCapCount >= 45);
    assertProps(freshVer, { ok: true, declared_enabled_count: expectedFreshCapCount, registered_enabled_count: expectedFreshCapCount });
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'), /COLLAB_HUB_SLOT_/);
    assert.match(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).description, /6\/16\/36\/57 profiles/);
  }));

test('v7.0.0: Wave C7 Pass-6 adversarial remediation matrix (all 7 P1 + 11 P2 + 3 P3)', () =>
  withV7Test('ch-v7-c7-', async ({ tmpDir, appRoot, db, nowIso }) => {
    // 1-3. Planned WAL recovery, verified missing target, malformed journal filename.
    const rDir = mkDir(tmpDir, 'restore-wal');
    const walTarget = path.join(rDir, 'wal-live.db');
    const { hasWal } = initWalCrashFixture(walTarget, 'aa11bb22cc33', 'planned', { table: 'notes', baseRow: 'checkpointed', walRows: ['wal_only_committed'] });
    const walRows = readCol(restoredDatabase(walTarget, rDir), 'SELECT v FROM notes ORDER BY rowid', 'v');
    assert.ok(walRows.includes('checkpointed'));
    if (hasWal) assert.ok(walRows.includes('wal_only_committed'), 'Committed WAL-only row must survive planned recovery');

    const verMissing = path.join(rDir, 'ver-missing.db');
    const vmJournal = writeRestoreJournal(verMissing, 'bb22cc33dd44', 'verified', { existed: false, withIds: false });
    assertProps(rec(verMissing, rDir), { ok: false, recovered: 0 }, 'Verified missing target with targetExistedInitially:false must NOT succeed');
    assert.equal(fs.existsSync(vmJournal), true);
    fs.unlinkSync(vmJournal);

    const badJDb = path.join(rDir, 'bad-j.db'), badJFile = `${badJDb}.restore-journal.BADNONCE.json`;
    withSqlite(badJDb, (d) => d.exec('CREATE TABLE t(x INT);'));
    fs.writeFileSync(badJFile, JSON.stringify({ phase: 'verified' }));
    assert.throws(() => openHubDb(badJDb), /DB_RESTORE_RECOVERY_REQUIRED/);
    const badJRec = rec(badJDb, rDir);
    assert.equal(badJRec.ok, false);
    assert.equal(badJRec.warnings[0]?.error, 'malformed_journal_filename');
    fs.unlinkSync(badJFile);

    // 4. Semantic merge 5 cases.
    const c7Ok = 'export function ok() { return 1; }\n', c7Keep = 'export function keep() { return 0; }\n', c7A = 'export const a = 1;\n';
    assertMergeCases([
      ['export function f() { return 1; }\n', 'export function f() { return x; }\n', 'export function f() { return 1; }\nexport const x = f();\n', false, 'Self-initialization TDZ through called function must conflict'],
      [`const arr = [1, 2];\n${c7Ok}`, c7Ok, `const arr = [1, 2];\n${c7Ok}export const copy = [...arr];\n`, false, 'Deleted binding referenced via spread syntax ...arr must conflict'],
      [c7Keep, `${c7Keep}export const a = 1\n`, `${c7Keep}(globalThis.__asiTest = 2)\n`, false, 'ASI-hazardous boundary (const a = 1 followed by (...)) must conflict'],
      [c7A, `${c7A}export default a;\n`, `${c7A}export { a as "\\u0064efault" };\n`, false, 'Escaped string export alias "\\u0064efault" must conflict with export default'],
      [c7A, `${c7A}export default a;\n`, `${c7A}export { a as \\u0064efault };\n`, false, 'Unicode-escaped export identifier must fail closed'],
    ]);

    // 5-6. Explicit appRoot + env retained; HTTP audit-ledger disable refused on outer tx & env-detached.
    const customSlotApp = path.join(tmpDir, 'custom-slot-app');
    setLocalModuleOverride({ appRoot: customSlotApp, repoRoot: REPO_ROOT, slotName: 'merge_driver', provider: 'sem-sidecar' });
    bootClean({ appRoot: customSlotApp, db, env: { COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' } });
    assert.throws(() => speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD'), /MERGE_DRIVER_UNSUPPORTED/);
    assert.throws(() => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_c7_jj', member: 'codex' }), /VCS_BACKEND_UNSUPPORTED/);
    bootClean({ appRoot, db });

    db.exec('BEGIN IMMEDIATE;');
    try {
      assert.equal((await postV7Override(db, { module_id: 'audit-ledger', enabled: false })).status, 409, 'Outer uncommitted transaction must block audit-ledger disable');
    } finally { db.exec('ROLLBACK;'); }
    await withEnv({ COLLAB_HUB_DISABLE_MODULES: 'audit-ledger' }, async () => {
      resetKernelBootState();
      assert.equal((await postV7Override(db, { module_id: 'audit-ledger', enabled: false })).status, 409, 'Env-detached audit-ledger must refuse persistent disable without audit event');
    });
    resetKernelBootState();
    bootClean({ appRoot, db });

    // 7. Go \x escape, _test.go exclusion, manual edge survival, partial vs full rescan.
    const goProj = path.join(tmpDir, 'go-c7');
    writeFiles(goProj, {
      'go.mod': 'module "example.com/\\x64emo"\n\ngo 1.22\n',
      'main.go': 'package main\nimport "example.com/demo/pkg/sub"\nfunc main() { sub.Work() }\n',
      'pkg/sub/a_test.go': 'package sub\nimport "testing"\nfunc TestW(t *testing.T) {}\n',
      'pkg/sub/z_prod.go': 'package sub\nfunc Work() {}\n',
    });
    scanAssets(db, goProj, 'go-c7', tmpDir);
    const g1 = listAssets(db, { project: 'go-c7' });
    const mainNode = g1.assets.find((a) => a.ref_path === 'main.go'), prodNode = g1.assets.find((a) => a.ref_path === 'pkg/sub/z_prod.go'), testNode = g1.assets.find((a) => a.ref_path === 'pkg/sub/a_test.go');
    assert.ok(hasEdge(g1, mainNode.asset_id, prodNode.asset_id), 'Go \\x64 escape + non-test rep z_prod.go must resolve');
    assert.ok(!hasEdge(g1, null, testNode.asset_id), 'a_test.go must never be chosen as Go pkg representative');
    linkAssets(db, { fromAssetId: prodNode.asset_id, toAssetId: mainNode.asset_id, relation: 'depends_on' });
    scanAssets(db, goProj, 'go-c7', tmpDir);
    assert.ok(hasEdge(listAssets(db, { project: 'go-c7' }), prodNode.asset_id, mainNode.asset_id, null), 'Manual depends_on edge must survive rescan');
    scanAssets(db, goProj, 'go-c7', tmpDir, 1);
    assert.ok(hasEdge(listAssets(db, { project: 'go-c7' }), mainNode.asset_id, prodNode.asset_id, null), 'Partial rescan must not drop valid edge to unvisited file');
    fs.unlinkSync(path.join(goProj, 'main.go'));
    scanAssets(db, goProj, 'go-c7', tmpDir);
    assert.ok(!hasEdge(listAssets(db, { project: 'go-c7' }), mainNode.asset_id, null), 'Complete rescan must prune scanner edges from deleted source');

    // 8-13. Snapshot 0-writes, 22 expired + 1 live approval, temporal day-7, Unicode regression, changelog/bridge/manifest/docs.
    await withMemDb(async (snapDb) => {
      snapDb.__collabHubSnapshot = true;
      const snapBefore = totalChanges(snapDb);
      await handleMcpJsonRpcMessage(snapDb, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Codex Desktop' } } }, { transport: 'http', profile: 'full' });
      assert.equal(totalChanges(snapDb), snapBefore, 'Snapshot initialize must make 0 DB writes');
    });

    const pBefore = totalChanges(db);
    for (const [id, args] of [[201, { action: 'arch_health', project_dir: REPO_ROOT, persist_scan: false, max_files: 5 }], [202, { action: 'bad_act', persist_scan: false }]]) {
      await rpcCall(db, id, 'collab_mcp_call_tool', { server_id: 'collab-hub', tool_name: 'collab_graph', arguments: args }, { transport: 'http', profile: 'full' });
    }
    assert.equal(totalChanges(db), pBefore, 'Self-proxied persist_scan:false must make 0 writes on success and error');

    const expIso = '2000-01-01T00:00:00.000Z';
    for (let i = 0; i < 22; i += 1) {
      insertApproval(db, { id: `apr_exp_${i}`, summary: 'exp', hash: 'h', expiresAt: expIso, createdAt: `2000-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, updatedAt: expIso });
    }
    insertApproval(db, { id: 'apr_live_1', summary: 'live work', hash: 'h2', expiresAt: '2099-01-01T00:00:00.000Z', createdAt: nowIso });
    assert.ok(buildGlanceState(db).attention_queue.some((a) => a.id === 'apr_live_1'), 'Live pending approval must not be hidden behind 22 expired approvals');

    upsertFact(db, 'c7t', 'E', 'r', 'D1', 'd1', '2026-01-01T00:00:00.000Z');
    seedTemporalEdges(db, 'c7t', [['e_d5', 'E', 'r', 'D5', 'd5', '2026-01-05T00:00:00.000Z'], ['e_d10', 'E', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z']]);
    upsertFact(db, 'c7t', 'E', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z');
    assert.deepEqual(queryFactDsts(db, 'c7t', '2026-01-07T00:00:00.000Z'), ['D5'], 'Day 7 must return exactly 1 non-overlapping historical fact');

    const uFp = sha256('manual|reliability|réseau|net err').slice(0, 24);
    seedLegacyImp(db, { id: 'imp_u_app', fp: uFp, component: 'RÉSEAU', title: 'Net err', status: 'applied', now: nowIso });
    seedLegacyImp(db, { id: 'imp_u_reg', fp: `${uFp}_m1`, component: 'RÉSEAU', title: '[Regression] Net err', status: 'open', now: nowIso });
    assert.equal(recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'réseau', title: 'Net err' }).item_id, 'imp_u_reg');

    const nlLog = path.join(tmpDir, 'status', 'nl.jsonl');
    writeFiles(tmpDir, { 'status/nl.jsonl': '{"ts":"2026-01-01","status_sha256":"prior_valid_no_nl"}' });
    reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'status', 'st.json'), changelogPath: nlLog });
    const nlLines = fs.readFileSync(nlLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(nlLines.length, 2, 'Valid last JSON record missing only trailing newline must be preserved');
    assert.equal(JSON.parse(nlLines[0]).status_sha256, 'prior_valid_no_nl');

    assert.notEqual(
      reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, env: {} }).status_sha256,
      reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } }).status_sha256,
      'Bridge detach must change status_sha256',
    );
    bootClean({ appRoot, db, env: { COLLAB_HUB_ENABLE_ONLY: 'audit-ledger' } });
    const onlyAudit = verifyDeclaredCapabilities({ repoRoot: REPO_ROOT, appRoot, env: { COLLAB_HUB_ENABLE_ONLY: 'audit-ledger' } });
    assert.equal(onlyAudit.ok, true);
    assert.equal(onlyAudit.declared_enabled_count, 3, 'ENABLE_ONLY=audit-ledger must disable self-evolution bridge too');

    const baseMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    assert.throws(() => validateModuleManifest({ ...baseMan, kernel_bridges: { 'empty-b': { entrypoint: 'src/self-evolution.mjs', capabilities: [] } } }, { repoRoot: REPO_ROOT }), /non-empty/);
    assert.throws(() => validateModuleManifest({ ...baseMan, kernel_bridges: { 'audit-ledger': { entrypoint: 'src/self-evolution.mjs', capabilities: ['x:y'] } } }, { repoRoot: REPO_ROOT }), /collides/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'), /22\.13/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'), /22\.13/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8'), /modules-override\.json|COLLAB_HUB_SLOT_/);
  }));

test('v7.0.0: Wave C8 Pass-7 adversarial remediation matrix (all 6 P1 + 8 P2 + 3 P3)', () =>
  withV7Test('ch-v7-c8-', async ({ tmpDir, appRoot, db }) => {
    // 1-3. Resumable rolling_back WAL & stray WAL, planned no-del sidecars, private shadow-canary workdir.
    const rDir = mkDir(tmpDir, 'c8-restore'), cDir = mkDir(tmpDir, 'c8-canary');

    const rbWalTarget = path.join(rDir, 'rb-wal.db');
    const { hasWal } = initWalCrashFixture(rbWalTarget, '112233445566', 'rolling_back', { table: 'notes', baseRow: 'ckpt', walRows: ['wal_row'] });
    const restoredRbTarget = restoredDatabase(rbWalTarget, rDir);
    const rbRows = readCol(restoredRbTarget, 'SELECT v FROM notes ORDER BY rowid', 'v');
    assert.ok(rbRows.includes('ckpt'));
    if (hasWal) assert.ok(rbRows.includes('wal_row'), 'WAL row must survive resumable rolling_back');

    const noWalTarget = path.join(rDir, 'no-wal-orig.db'), nwNonce = '223344556677';
    withSqlite(noWalTarget, (d) => d.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('orig_clean');"));
    fs.renameSync(noWalTarget, `${noWalTarget}.bak.${process.pid}.${nwNonce}`);
    withSqlite(noWalTarget, (d) => d.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('new_bad');"));
    fs.writeFileSync(`${noWalTarget}-wal`, Buffer.from('corrupt_stray_new_wal_bytes'));
    writeRestoreJournal(noWalTarget, nwNonce, 'rolling_back');
    assert.equal(rec(noWalTarget, rDir).ok, false, 'rollback must preserve the unknown WAL');
    assert.equal(fs.readFileSync(`${noWalTarget}-wal`, 'utf8'), 'corrupt_stray_new_wal_bytes');
    fs.renameSync(`${noWalTarget}-wal`, `${noWalTarget}-wal.inspected`);
    assert.equal(rec(noWalTarget, rDir, { after_writers_stopped: 'rollback' }).ok, true);
    assert.equal(fs.existsSync(`${noWalTarget}-wal`), false, 'Stray new -wal must be removed before restoring non-WAL original');
    assert.equal(readCol(noWalTarget, 'SELECT v FROM t', 'v')[0], 'orig_clean');

    const planTarget = path.join(rDir, 'planned-no-del.db'), plNonce = '334455667788';
    fs.writeFileSync(`${planTarget}-wal`, Buffer.from('preserve_unmoved_wal'));
    fs.writeFileSync(`${planTarget}.stage.${process.pid}.${plNonce}.db`, Buffer.from('stage_junk'));
    writeRestoreJournal(planTarget, plNonce, 'planned', { existed: false, withIds: false, sidecars: ['-wal'] });
    assert.equal(rec(planTarget, rDir).ok, true);
    assert.equal(fs.existsSync(`${planTarget}.stage.${process.pid}.${plNonce}.db`), false, 'Stage file must be cleaned');
    assert.equal(fs.existsSync(`${planTarget}-wal`), true, 'Unmoved original sidecar must NOT be deleted during planned recovery');

    const foreignMarker = path.join(cDir, 'snap.db.vac.foreign.tmp'), snapPath = path.join(cDir, 'snap.db');
    fs.writeFileSync(foreignMarker, 'do_not_touch');
    withSqlite(path.join(cDir, 'src.db'), (srcDb) => {
      srcDb.exec("CREATE TABLE items(k TEXT); INSERT INTO items VALUES ('v1');");
      assert.equal(shadowCanary(srcDb, snapPath, { allowed_roots: [cDir] }).ok, true);
      assert.throws(() => shadowCanary(srcDb, snapPath, { overwrite: false, allowed_roots: [cDir] }), /already exists/);
    });
    assert.equal(fs.existsSync(foreignMarker), true, 'Foreign file in snapshot dir must remain untouched');
    assert.deepEqual(fs.readdirSync(cDir).filter((n) => n.startsWith('.ch-canary-')), [], 'Private canary workdir must always be cleaned up');
    assert.equal(safeRestore(restoredRbTarget, snapPath, { allowed_roots: [rDir, cDir] }).ok, true);
    assert.equal(readCol(restoredRbTarget, 'SELECT k FROM items', 'k')[0], 'v1');

    // 4. Semantic merge backtick ASI & passive vs tagged template call.
    const backtickAsi = merge3('export function keep() { return 0; }\n', 'export function keep() { return 0; }\nexport const a = 1\n', 'export function keep() { return 0; }\n`tagged_asi_hazard`\n');
    assert.equal(backtickAsi.clean, false, 'Leading backtick after semicolon-less const must trigger asi_boundary_hazard');
    assert.equal(backtickAsi.conflicts[0]?.reason, 'asi_boundary_hazard');
    const hBase = 'export function handler() { return 1; }\n';
    const passiveFnRef = merge3(hBase, 'export function handler() { return cfg; }\n', `${hBase}export const cfg = { label: "handler()", onRun: handler };\n`);
    assert.equal(passiveFnRef.clean, true, `Plain function value ref + string literal must NOT false-conflict: ${JSON.stringify(passiveFnRef.conflicts)}`);
    const eagerTagCall = merge3('export function tag() { return 1; }\n', 'export function tag() { return x; }\n', 'export function tag() { return 1; }\nexport const x = tag`hello`;\n');
    assert.equal(eagerTagCall.clean, false, 'Eager tagged-template invocation must still detect self_tdz_initialization');
    assert.equal(eagerTagCall.conflicts[0]?.reason, 'self_tdz_initialization');

    // 5-6. LAST_BOOT_SIGNATURE refresh & CLI audited disable + repeat HTTP disable 0 writes.
    const bootApp = path.join(tmpDir, 'boot-sig-app');
    resetKernelBootState();
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: bootApp, db, env: {} });
    assert.equal(isCapabilityActive('perf-optimizer:record-latency'), true);
    setLocalModuleOverride({ appRoot: bootApp, repoRoot: REPO_ROOT, moduleId: 'perf-optimizer', enabled: false });
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: bootApp, db, env: {} });
    assert.equal(isCapabilityActive('perf-optimizer:record-latency'), false, 'Override file mutation must invalidate LAST_BOOT_SIGNATURE and reboot');
    bootClean({ appRoot, db });

    const cliApp = path.join(tmpDir, 'cli-audit-app');
    await withEnv({ COLLAB_HUB_APP_ROOT: cliApp, COLLAB_HUB_DISABLE_MODULES: 'audit-ledger' }, async () => {
      await assert.rejects(() => runModuleCli(['disable', 'audit-ledger']), /AUDIT_LEDGER_DETACHED_CANNOT_AUDIT_DISABLE/);
      assert.equal(fs.existsSync(path.join(cliApp, 'local', 'module-overrides.json')), false, 'Refused CLI disable must not persist override');
      delete process.env.COLLAB_HUB_DISABLE_MODULES;
      await runModuleCli(['disable', 'audit-ledger']);
      assert.equal(JSON.parse(fs.readFileSync(path.join(cliApp, 'local', 'module-overrides.json'), 'utf8')).modules['audit-ledger'], false);
      const cliDb = openHubDbReadOnly(path.join(cliApp, 'data', 'hub.db'));
      const auditRow = cliDb.prepare("SELECT actor, action_kind, target_ref FROM p_audit_ledger WHERE action_kind = 'module_override' AND target_ref = 'audit-ledger' ORDER BY seq DESC LIMIT 1").get();
      cliDb.close();
      assert.equal(auditRow?.actor, 'operator_cli', 'CLI disable must commit an operator_cli audit event');
      const statusFile = path.join(cliApp, 'data', 'status', 'module-status.json');
      if (fs.existsSync(statusFile)) fs.unlinkSync(statusFile);
      const repRes = applyAuditedModuleOverride({ db, repoRoot: REPO_ROOT, appRoot: cliApp, dataDir: path.join(cliApp, 'data'), moduleId: 'audit-ledger', enabled: false, actor: 'operator_http' });
      assert.equal(repRes.statusCode, 200);
      assert.equal(repRes.body.already_disabled, true);
      assert.equal(fs.existsSync(statusFile), false, 'Repeat already-persisted audit-ledger disable must perform 0 status file writes');
    });
    bootClean({ appRoot, db });

    // 7. Fresh 0-byte lock & shared changelogPath lock serialization.
    const lockTestPath = path.join(tmpDir, 'fresh-zero.lock');
    fs.writeFileSync(lockTestPath, '');
    assert.throws(() => acquireExclusiveLock(lockTestPath, 0), /Timed out acquiring lock/, 'Fresh 0-byte lock file must not be treated as stale');
    fs.unlinkSync(lockTestPath);

    const sharedLog = path.join(tmpDir, 'shared', 'modules-changelog.jsonl');
    const st1 = reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'shared', 'st1.json'), changelogPath: sharedLog, env: {} });
    const st2Opts = { repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'shared', 'st2.json'), changelogPath: sharedLog, env: { COLLAB_HUB_DISABLE_MODULES: 'perf-optimizer' } };
    const heldTok = acquireExclusiveLock(`${sharedLog}.reconcile.lock`, 0);
    try {
      assert.throws(() => reconcileModuleStatus(st2Opts), /Timed out acquiring lock/, 'Shared changelogPath lock must serialize distinct statusPath reconcilers');
    } finally { releaseOwnedLock(`${sharedLog}.reconcile.lock`, heldTok); }
    const st2 = reconcileModuleStatus(st2Opts);
    const logLines = fs.readFileSync(sharedLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(logLines.map((l) => l.status_sha256), [st1.status_sha256, st2.status_sha256]);
    assert.equal(fs.existsSync(`${sharedLog}.reconcile.lock`), false, 'Shared changelog lock must be released');

    // 8-10. Manual graph metadata preservation, temporal bounded interval, glance nowMs & CHANGELOG slot parity.
    const gProj = path.join(tmpDir, 'go-c8');
    writeFiles(gProj, {
      'go.mod': 'module example.com/demo\n\ngo 1.22\n',
      'main.go': 'package main\nimport (\n  // "example.com/demo/fake"\n  "example.com/\\x64emo/pkg/sub"\n)\nfunc main() { sub.Work() }\n',
      'pkg/sub/work.go': 'package sub\nfunc Work() {}\n',
      'api.mjs': "import './helper.mjs';\napp.get('/api/c8', () => db.exec('CREATE TABLE IF NOT EXISTS c8_items(id INT)'));\n",
      'helper.mjs': 'export const h = 1;\n',
    });
    scanAssets(db, gProj, 'go-c8', tmpDir);
    const cg1 = listAssets(db, { project: 'go-c8' });
    const goMain = cg1.assets.find((a) => a.ref_path === 'main.go'), goWork = cg1.assets.find((a) => a.ref_path === 'pkg/sub/work.go'), apiNode = cg1.assets.find((a) => a.ref_path === 'api.mjs');
    const repoNode = cg1.assets.find((a) => a.kind === 'repo'), epNode = cg1.assets.find((a) => a.kind === 'endpoint'), tblNode = cg1.assets.find((a) => a.kind === 'table');
    assert.ok(hasEdge(cg1, goMain.asset_id, goWork.asset_id), 'Escaped Go import literal \\x64 must resolve to pkg/sub/work.go');
    linkAssets(db, { fromAssetId: repoNode.asset_id, toAssetId: apiNode.asset_id, relation: 'contains', meta: { owner: 'manual_team' } });
    if (epNode) linkAssets(db, { fromAssetId: apiNode.asset_id, toAssetId: epNode.asset_id, relation: 'exposes', meta: { owner: 'manual_ep' } });
    if (tblNode) linkAssets(db, { fromAssetId: apiNode.asset_id, toAssetId: tblNode.asset_id, relation: 'reads_writes', meta: { owner: 'manual_tbl' } });
    fs.unlinkSync(path.join(gProj, 'main.go'));
    scanAssets(db, gProj, 'go-c8', tmpDir);
    const cg2 = listAssets(db, { project: 'go-c8' }), helperNode = cg2.assets.find((a) => a.ref_path === 'helper.mjs');
    assert.equal(cg2.edges.find((e) => e.from_asset_id === repoNode.asset_id && e.to_asset_id === apiNode.asset_id && e.relation === 'contains')?.meta?.owner, 'manual_team');
    if (epNode) assert.equal(cg2.edges.find((e) => e.from_asset_id === apiNode.asset_id && e.to_asset_id === epNode.asset_id && e.relation === 'exposes')?.meta?.owner, 'manual_ep');
    if (tblNode) assert.equal(cg2.edges.find((e) => e.from_asset_id === apiNode.asset_id && e.to_asset_id === tblNode.asset_id && e.relation === 'reads_writes')?.meta?.owner, 'manual_tbl');
    assert.ok(!hasEdge(cg2, goMain.asset_id, null), 'Genuinely deleted main.go must have its scanner edges pruned');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const apiPath = path.join(gProj, 'api.mjs');
      fs.chmodSync(apiPath, 0o000);
      try {
        scanAssets(db, gProj, 'go-c8', tmpDir);
        assert.ok(hasEdge(listAssets(db, { project: 'go-c8' }), apiNode.asset_id, helperNode.asset_id), 'Present unreadable file must retain its scanner edges');
      } finally { fs.chmodSync(apiPath, 0o644); }
    }

    upsertFact(db, 'c8t', 'S', 'r', 'D1', 'd1', '2026-01-01T00:00:00.000Z');
    seedTemporalEdges(db, 'c8t', [['c8_d5', 'S', 'r', 'D5', 'd5', '2026-01-05T00:00:00.000Z', '2026-01-08T00:00:00.000Z'], ['c8_d10', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z']]);
    upsertFact(db, 'c8t', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z');
    for (const [iso, expected] of [['2026-01-03T00:00:00.000Z', ['D1']], ['2026-01-07T00:00:00.000Z', ['D5']], ['2026-01-09T00:00:00.000Z', []], ['2026-01-11T00:00:00.000Z', ['D10']]]) {
      assert.deepEqual(queryFactDsts(db, 'c8t', iso), expected);
    }

    insertApproval(db, { id: 'apr_c8_hist', summary: 'hist', hash: 'h3', expiresAt: '2026-06-01T00:00:00.000Z', createdAt: '2026-04-01T00:00:00.000Z' });
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-05-01T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c8_hist'), true, 'Historical nowMs before expiry must surface pending approval');
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-07-01T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c8_hist'), false, 'nowMs after expiry must hide expired approval');

    const changelogText = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    for (const slotKey of Object.keys(loadModuleRegistry({ repoRoot: REPO_ROOT }).capability_slots)) {
      assert.ok(changelogText.includes(slotKey), `CHANGELOG.md must list exact slot key "${slotKey}"`);
    }
  }));

test('v7.0.0: Wave C9 Pass-8 adversarial remediation matrix (all 8 P1 + 6 P2 + 1 P3)', () =>
  withV7Test('ch-v7-c9-', async ({ tmpDir, appRoot, db }) => {
    // 1-2. Legacy WAL recovery & shadow-canary overwrite clears stale destination WAL.
    const rDir = mkDir(tmpDir, 'c9-restore'), cDir = mkDir(tmpDir, 'c9-canary');
    const legDbPath = path.join(rDir, 'legacy.db'), legNonce = '445566778899';
    const { walBytes: legWal, hasWal: hasLegWal } = initWalCrashFixture(legDbPath, legNonce, 'rolling_back', { table: 'rows', baseRow: 'ckpt', walRows: ['wal-A', 'wal-B'], withIds: false });
    let recoveredLegacyPath = legDbPath;
    const legRec = rec(legDbPath, rDir);
    if (hasLegWal) {
      assert.equal(legRec.ok, false, 'legacy metadata cannot establish ownership of the remaining WAL');
      assert.deepEqual(fs.readFileSync(`${legDbPath}-wal`), legWal);
      writeRestoreJournal(legDbPath, legNonce, 'rolling_back', { sidecars: ['-wal'] });
      recoveredLegacyPath = restoredDatabase(legDbPath, rDir);
    } else assert.equal(legRec.ok, true, JSON.stringify(legRec));
    const legRows = readCol(recoveredLegacyPath, 'SELECT v FROM rows ORDER BY rowid', 'v');
    assert.ok(legRows.includes('ckpt'));
    if (hasLegWal) assert.deepEqual(legRows, ['ckpt', 'wal-A', 'wal-B'], 'All 3 committed WAL rows must survive legacy journal retry');

    const staleSnap = path.join(cDir, 'dest.db');
    const savedDestWal = withSqlite(staleSnap, (oldDest) => {
      oldDest.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE data(v TEXT); INSERT INTO data VALUES ('old1');");
      oldDest.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO data VALUES ('old2'); INSERT INTO data VALUES ('old3');");
      return fs.existsSync(`${staleSnap}-wal`) ? fs.readFileSync(`${staleSnap}-wal`) : null;
    });
    if (savedDestWal && savedDestWal.length > 0) fs.writeFileSync(`${staleSnap}-wal`, savedDestWal);
    const owRes = withSqlite(path.join(cDir, 'fresh.db'), (freshSrc) => {
      freshSrc.exec("CREATE TABLE data(v TEXT); INSERT INTO data VALUES ('fresh_only');");
      return shadowCanary(freshSrc, staleSnap, { overwrite: true, allowed_roots: [cDir] });
    });
    assert.equal(owRes.ok, true);
    assert.equal(fs.existsSync(`${staleSnap}-wal`), false, 'overwrite:true must remove stale destination -wal');
    assert.equal(owRes.snapshot_sha256, sha256(fs.readFileSync(staleSnap)));
    assert.deepEqual(readCol(staleSnap, 'SELECT v FROM data', 'v'), ['fresh_only']);
    assert.equal(fs.existsSync(`${staleSnap}.canary.lock`), false);

    // 3. 4 concurrent worker processes reclaiming dead-PID lock produce EXACTLY 1 acquisition.
    const raceLock = path.join(tmpDir, 'race-mutex.lock');
    fs.writeFileSync(raceLock, JSON.stringify({ token: 'dead-race', pid: 999999, ts: Date.now() }));
    const regUrl = new URL('../src/kernel/registry-loader.mjs', import.meta.url).href;
    const workerCode = `import { acquireExclusiveLock } from ${JSON.stringify(regUrl)};`
      + " try { acquireExclusiveLock(process.argv[1], 120); console.log('ACQ'); await new Promise((r) => setTimeout(r, 1500)); } catch { console.log('BUSY'); }";
    const workerOuts = await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve) => {
      const pr = spawn(process.execPath, ['--input-type=module', '-e', workerCode, raceLock]);
      let buf = ''; pr.stdout.on('data', (c) => { buf += c; }); pr.on('close', () => resolve(buf.trim()));
    })));
    assert.equal(workerOuts.filter((o) => o === 'ACQ').length, 1, `Expected exactly 1 lock winner among 4 concurrent workers, got: ${JSON.stringify(workerOuts)}`);
    assert.equal(workerOuts.filter((o) => o === 'BUSY').length, 3);
    const postTok = acquireExclusiveLock(raceLock, 500);
    releaseOwnedLock(raceLock, postTok);
    assert.equal(fs.existsSync(raceLock), false);

    // 4-5. CLI DB path precedence & failed boot preserves live audit handlers.
    const cliApp = path.join(tmpDir, 'cli-db-prec-app'), explicitDbPath = path.join(tmpDir, 'service-ledger', 'custom.db');
    await withEnv({ COLLAB_HUB_APP_ROOT: cliApp, COLLAB_HUB_DB_PATH: explicitDbPath }, async () => {
      await runModuleCli(['disable', 'audit-ledger']);
      assert.equal(fs.existsSync(path.join(cliApp, 'data', 'hub.db')), false, 'CLI must NOT create derived data/hub.db when COLLAB_HUB_DB_PATH is set');
      const svcDb = openHubDbReadOnly(explicitDbPath);
      const ev = svcDb.prepare("SELECT actor, target_ref FROM p_audit_ledger WHERE action_kind = 'module_override' AND target_ref = 'audit-ledger' ORDER BY seq DESC LIMIT 1").get();
      svcDb.close();
      assert.equal(ev?.actor, 'operator_cli', 'Configured COLLAB_HUB_DB_PATH must receive the operator_cli audit event');
    });
    bootClean({ appRoot, db });

    const fakeRepo = path.join(tmpDir, 'fake-broken-repo');
    const rawMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    rawMan.modules[0].entrypoint = 'src/packs/does-not-exist/index.mjs';
    writeFiles(fakeRepo, { 'modules.json': JSON.stringify(rawMan, null, 2) });
    assert.equal(isCapabilityActive('audit-ledger:append'), true);
    assert.throws(() => bootAllEnabledPacks({ repoRoot: fakeRepo, appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'audit-ledger' } }), /missing or symlinked/);
    assert.equal(isCapabilityActive('audit-ledger:append'), true, 'Failed boot must NOT wipe previously active audit-ledger capabilities');
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    assert.equal(isCapabilityActive('audit-ledger:append'), true);

    // 6. Semantic merge TDZ hazards & passive closure.
    const fBase = 'export function f() { return 1; }\n';
    for (const [label, rhs] of [['paren_call', '(f)()'], ['optional_spaced_call', 'f?. ()'], ['callback_arg', '[0].map(f)']]) {
      assert.equal(merge3(fBase, 'export function f() { return option; }\n', `${fBase}export const option = ${rhs};\n`).clean, false, `${label} must reject self_tdz_initialization`);
    }
    const passiveCfg = merge3(fBase, 'export function f() { return cfg; }\n', `${fBase}export const cfg = { label: \`hello\`, onRun: f };\n`);
    assert.equal(passiveCfg.clean, true, 'Pure passive object/untagged-template closure must still merge cleanly');

    // 7-12. targetExistedInitially:false swapping/rolling_back, status===changelog collision, edge pruning, temporal reuse, Go tokenizer, HUD historical approval.
    const absTarget = path.join(rDir, 'absent-with-sidecars.db'), absNonce = '5566778899aa', allSidecars = ['-wal', '-shm', '-journal'];
    fs.writeFileSync(absTarget, Buffer.from('unverified_new_main'));
    for (const sfx of allSidecars) fs.writeFileSync(`${absTarget}${sfx}.bak.${process.pid}.${absNonce}`, Buffer.from(`orig_${sfx}`));
    writeRestoreJournal(absTarget, absNonce, 'swapping', { existed: false, sidecars: allSidecars });
    const absRec1 = rec(absTarget, rDir, { export_offline_copy: true });
    assert.equal(absRec1.warnings[0].code, 'OFFLINE_RECOVERY_REQUIRED');
    assert.equal(fs.readFileSync(absTarget, 'utf8'), 'unverified_new_main');
    const orphanCopy = absRec1.warnings[0].offline_recovery.copy;
    assert.equal(orphanCopy.database, null);
    const offlineTarget = path.join(orphanCopy.directory, 'original.db');
    for (const sfx of allSidecars) assert.equal(fs.readFileSync(offlineTarget + sfx, 'utf8'), `orig_${sfx}`);
    writeRestoreJournal(offlineTarget, '66778899aabb', 'rolling_back', { existed: false, withIds: false, sidecars: allSidecars });
    assert.equal(rec(offlineTarget, rDir).ok, true);
    for (const sfx of allSidecars) assert.equal(fs.readFileSync(`${offlineTarget}${sfx}`, 'utf8'), `orig_${sfx}`, 'rolling_back retry must keep already-restored original sidecars');

    const colPath = path.join(tmpDir, 'collide.json');
    fs.writeFileSync(colPath, '{"keep":true}\n');
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: colPath, changelogPath: colPath, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    assert.equal(fs.readFileSync(colPath, 'utf8'), '{"keep":true}\n');

    const dProj = path.join(tmpDir, 'dg-c9');
    writeFiles(dProj, { 'api.mjs': "import './h.mjs';\napp.get('/api/c9', () => db.exec('CREATE TABLE IF NOT EXISTS c9_tbl(id INT)'));\n", 'h.mjs': 'export const h = 1;\n' });
    scanAssets(db, dProj, 'dg-c9', tmpDir);
    const dg1 = listAssets(db, { project: 'dg-c9' }), dgApi = dg1.assets.find((a) => a.ref_path === 'api.mjs');
    assert.ok(hasEdge(dg1, null, dgApi.asset_id, 'contains') && hasEdge(dg1, dgApi.asset_id, null, 'exposes') && hasEdge(dg1, dgApi.asset_id, null, 'reads_writes'));
    fs.unlinkSync(path.join(dProj, 'api.mjs'));
    scanAssets(db, dProj, 'dg-c9', tmpDir);
    const dg2 = listAssets(db, { project: 'dg-c9' });
    assert.equal(hasEdge(dg2, null, dgApi.asset_id, 'contains'), false, 'Deleted api.mjs scanner contains edge must be pruned');
    const apiOut = dg2.edges.some((e) => e.from_asset_id === dgApi.asset_id && ['exposes', 'reads_writes', 'depends_on'].includes(e.relation));
    assert.equal(apiOut, false, 'Deleted api.mjs scanner exposes/reads_writes/depends_on edges must be pruned');

    upsertFact(db, 'c9t', 'S', 'r', 'D1', 'd1', '2026-01-01T00:00:00.000Z');
    seedTemporalEdges(db, 'c9t', [
      ['c9_d1_b', 'S', 'r', 'D1', 'd1', '2026-01-01T00:00:00.000Z', '2026-01-05T00:00:00.000Z'],
      ['c9_d5', 'S', 'r', 'D5', 'd5', '2026-01-05T00:00:00.000Z', '2026-01-08T00:00:00.000Z'],
      ['c9_d10', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z'],
    ]);
    assert.equal(upsertFact(db, 'c9t', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z').deduplicated, true);
    assert.deepEqual(queryFactDsts(db, 'c9t', '2026-01-03T00:00:00.000Z'), ['D1'], 'Day 3 must NOT duplicate D1');

    const goSrc9 = 'package main\nimport("example.com/demo/a")\nimport/* note */"example.com/demo/b"\nconst raw = `import "testing"`\nfunc main() {}\n';
    const goSpecs = cap('code-graph:extract-polyglot', { source_text: goSrc9, ext: '.go' }).specifiers;
    assert.ok(goSpecs.includes('go-pkg:example.com/demo/a') && goSpecs.includes('go-pkg:example.com/demo/b'));
    assert.equal(goSpecs.includes('go-pkg:testing'), false, 'Raw backtick string must NOT yield false Go import');

    insertApproval(db, { id: 'apr_c9_future', summary: 'june1', hash: 'h4', expiresAt: '2026-07-01T00:00:00.000Z', createdAt: '2026-06-01T00:00:00.000Z' });
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-05-30T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c9_future'), false, 'May 30 historical snapshot must NOT show June 1 approval');
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-06-15T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c9_future'), true, 'June 15 snapshot MUST show June 1 approval');
  }));

test('v7.0.0: Wave C10 Pass-9 adversarial remediation matrix (all 7 P1 + 8 P2 + 2 P3)', () =>
  withV7Test('ch-v7-c10-', async ({ tmpDir, appRoot, db }) => {
    // 1-2. Shadow quick_check, lone -shm, shared restore lock, legacy no-main swapping.
    const cDir = mkDir(tmpDir, 'c10-canary');
    const badDest = path.join(cDir, 'bad-dest.db');
    const badRes = withSqlite(path.join(cDir, 'bad-src.db'), (badSrc) => {
      badSrc.exec('CREATE TABLE c(x INT CHECK (x > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO c VALUES (-1); PRAGMA ignore_check_constraints = OFF;');
      return shadowCanary(badSrc, badDest, { allowed_roots: [cDir] });
    });
    assert.equal(badRes.ok, false, 'CHECK constraint violation must return ok:false');
    assert.equal(fs.existsSync(badDest), false, 'Failed quick_check canary MUST NOT publish destination file');

    withSqlite(path.join(cDir, 'good-src.db'), (goodSrc) => {
      goodSrc.exec("CREATE TABLE ok_t(v TEXT); INSERT INTO ok_t VALUES ('good');");
      const shmDest = path.join(cDir, 'lone-shm.db');
      fs.writeFileSync(`${shmDest}-shm`, Buffer.from('lone_shm'));
      assert.throws(() => shadowCanary(goodSrc, shmDest, { overwrite: false, allowed_roots: [cDir] }), /SNAPSHOT_SIDECAR_EXISTS/);
      assert.equal(fs.existsSync(shmDest), false);
      fs.unlinkSync(`${shmDest}-shm`);

      const sharedLockDest = path.join(cDir, 'shared-lock.db'), heldTok = acquireExclusiveLock(`${sharedLockDest}.restore.lock`, 0);
      try {
        assert.throws(() => shadowCanary(goodSrc, sharedLockDest, { overwrite: false, allowed_roots: [cDir] }), /CANARY_PUBLISH_LOCK_HELD/);
      } finally { releaseOwnedLock(`${sharedLockDest}.restore.lock`, heldTok); }
    });

    const legNoMain = path.join(cDir, 'legacy-nomain.db'), lnmNonce = '778899aabbcc';
    fs.writeFileSync(legNoMain, Buffer.from('unverified_main'));
    fs.writeFileSync(`${legNoMain}-wal.bak.${process.pid}.${lnmNonce}`, Buffer.from('orig_wal_bak'));
    fs.writeFileSync(`${legNoMain}-journal`, Buffer.from('orig_live_journal'));
    writeRestoreJournal(legNoMain, lnmNonce, 'swapping', { existed: false, withIds: false });
    fs.linkSync(legNoMain, `${legNoMain}.stage.${process.pid}.${lnmNonce}.db`);
    assert.equal(rec(legNoMain, cDir).ok, false);
    assert.equal(fs.readFileSync(legNoMain, 'utf8'), 'unverified_main');
    assert.equal(fs.readFileSync(`${legNoMain}-wal.bak.${process.pid}.${lnmNonce}`, 'utf8'), 'orig_wal_bak');
    assert.equal(fs.readFileSync(`${legNoMain}-journal`, 'utf8'), 'orig_live_journal', 'Legacy no-main swapping must preserve unknown-provenance live -journal');

    // 3. Failed pack boot to appB preserves established appA signing-key context.
    const appA = path.join(tmpDir, 'app-a'), appB = path.join(tmpDir, 'app-b');
    withMemDb((ledgerDb) => {
      assert.equal(cap('audit-ledger:append', { db: ledgerDb, pack_id: 'kernel', actor: 'test', action_kind: 'init', target_ref: 'k1', payload: { ok: 1 } }).ok, true);
      const brokenRepo = path.join(tmpDir, 'broken-late-pack'), brokMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
      brokMan.modules[brokMan.modules.length - 1].entrypoint = 'src/packs/missing-late/index.mjs';
      writeFiles(brokenRepo, { 'modules.json': JSON.stringify(brokMan, null, 2) });
      assert.throws(() => bootAllEnabledPacks({ repoRoot: brokenRepo, appRoot: appB, db: ledgerDb, env: {} }), /missing or symlinked/);
      assert.equal(cap('audit-ledger:verify', { db: ledgerDb }).ok, true, 'Failed boot to appB must NOT corrupt established appA audit-ledger verify');
      assert.equal(cap('audit-ledger:append', { db: ledgerDb, pack_id: 'kernel', actor: 'test', action_kind: 'after', target_ref: 'k2', payload: { ok: 2 } }).ok, true);
    }, { appRoot: appA });
    bootClean({ appRoot, db });

    // 4. Semantic merge holder.run(), valueOf: f, passive { onRun: (f) }.
    const fn1 = 'export function f() { return 1; }\n', fnOpt = 'export function f() { return option; }\n';
    const hLine = 'export const holder = { run: f };\n', bLine = 'export const box = { valueOf: f };\n';
    assertMergeCases([
      [`${fn1}${hLine}`, `${fnOpt}${hLine}`, `${fn1}${hLine}export const option = holder.run();\n`, false, 'holder.run() transitive call to f reading option must conflict'],
      [`${fn1}${bLine}`, `${fnOpt}${bLine}`, `${fn1}${bLine}export const option = box + 1;\n`, false, 'Implicit box + 1 invoking valueOf: f must conflict'],
      [fn1, 'export function f() { return cfg; }\n', `${fn1}export const cfg = { onRun: (f) };\n`, true, 'Parenthesized passive reference { onRun: (f) } must merge cleanly'],
    ]);

    // 5-6. Hard-link & lock reconcile collision; CLI :memory: preservation.
    const recDir = path.join(tmpDir, 'rec-col'), stFile = path.join(recDir, 'status.json'), hlFile = path.join(recDir, 'status-hardlink.json');
    writeFiles(recDir, { 'status.json': '{"keep":1}\n' });
    try { fs.linkSync(stFile, hlFile); } catch {}
    if (fs.existsSync(hlFile)) assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: stFile, changelogPath: hlFile, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    const lockAsLog = `${stFile}.reconcile.lock`;
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: stFile, changelogPath: lockAsLog, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    assert.equal(fs.existsSync(lockAsLog), false, 'Colliding lock destination must not be written');

    await withEnv({ COLLAB_HUB_APP_ROOT: path.join(tmpDir, 'cli-mem-app'), COLLAB_HUB_DB_PATH: ':memory:' }, async () => {
      await runModuleCli(['disable', 'perf-optimizer']);
      assert.equal(fs.existsSync(path.join(process.cwd(), ':memory:')), false);
    });
    bootClean({ appRoot, db });

    // 7-9. Integrated Go Unicode alias & >512 KiB truncation retention; temporal empty [5,5) & [5,8); Glance vs HUD agreement.
    const goIntProj = path.join(tmpDir, 'go-c10');
    writeFiles(goIntProj, {
      'go.mod': 'module example.com/demo\n\ngo 1.22\n',
      'pkg/p.go': 'package pkg\nfunc Run() {}\n',
      'testing/t.go': 'package testing\nfunc Fake() {}\n',
      'main.go': [
        'package main', '// import "example.com/demo/testing"', 'import Φ "example.com/demo/pkg"',
        'var Φimport = "example.com/demo/testing"', 'const raw = `import "example.com/demo/testing"`', 'func main() { Φ.Run() }',
      ].join('\n') + '\n',
      'big.mjs': "import './small.mjs';\nexport const a = 1;\n",
      'small.mjs': 'export const s = 2;\n',
    });
    scanAssets(db, goIntProj, 'go-c10', tmpDir);
    const g10 = listAssets(db, { project: 'go-c10' });
    const g10Main = g10.assets.find((a) => a.ref_path === 'main.go'), g10Pkg = g10.assets.find((a) => a.ref_path === 'pkg/p.go'), g10Test = g10.assets.find((a) => a.ref_path === 'testing/t.go');
    const bigNode = g10.assets.find((a) => a.ref_path === 'big.mjs'), smallNode = g10.assets.find((a) => a.ref_path === 'small.mjs');
    assert.ok(hasEdge(g10, g10Main.asset_id, g10Pkg.asset_id), 'Unicode alias Φ must resolve pkg/p.go');
    assert.equal(hasEdge(g10, g10Main.asset_id, g10Test.asset_id, null), false, 'Comments, raw strings, and Φimport must yield 0 false Go edges');
    assert.ok(hasEdge(g10, bigNode.asset_id, smallNode.asset_id, null));
    fs.writeFileSync(path.join(goIntProj, 'big.mjs'), `${'// '.repeat(200 * 1024)}\nimport './small.mjs';\n`);
    scanAssets(db, goIntProj, 'go-c10', tmpDir);
    assert.ok(hasEdge(listAssets(db, { project: 'go-c10' }), bigNode.asset_id, smallNode.asset_id, null), '512 KiB truncated prefix read must retain existing scanner edges');

    upsertFact(db, 'c10t', 'S', 'r', 'D1', 'd1', '2026-01-01T00:00:00.000Z');
    seedTemporalEdges(db, 'c10t', [['c10_empty', 'S', 'r', 'EMP', 'emp', '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z'], ['c10_d10', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z']]);
    upsertFact(db, 'c10t', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z');
    assert.deepEqual(queryFactDsts(db, 'c10t', '2026-01-07T00:00:00.000Z'), ['D1'], 'Empty [5,5) must NOT split day-7 coverage');

    upsertFact(db, 'c10t2', 'S', 'r', 'D5', 'd5', '2026-01-05T00:00:00.000Z');
    seedTemporalEdges(db, 'c10t2', [['c10_d5_b', 'S', 'r', 'D5', 'd5', '2026-01-05T00:00:00.000Z', '2026-01-08T00:00:00.000Z'], ['c10_d10_b', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z']]);
    upsertFact(db, 'c10t2', 'S', 'r', 'D10', 'd10', '2026-01-10T00:00:00.000Z');
    assert.deepEqual(queryFactDsts(db, 'c10t2', '2026-01-09T00:00:00.000Z'), [], 'Existing [5,8) must NOT be extended to day 10');

    withMemDb((hudDb) => {
      insertApproval(hudDb, {
        id: 'apr_c10_dec', status: 'approved', summary: 'decided june 16', hash: 'h5',
        decidedAt: '2026-06-16T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z', createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '2026-06-16T00:00:00.000Z',
      });
      for (const [iso, expected] of [['2026-05-30T00:00:00.000Z', 0], ['2026-06-15T00:00:00.000Z', 1], ['2026-06-16T00:00:00.000Z', 0]]) {
        const ts = Date.parse(iso);
        assert.equal(buildGlanceState(hudDb, { nowMs: ts }).attention_queue.length, expected, `Glance mismatch at ${iso}`);
        assert.equal(collectHudSnapshot(hudDb, { now: ts }).graph.pending_approvals, expected, `Aggregate HUD mismatch at ${iso}`);
      }
    });
  }));

test('v7.0 Kernel #14: Wave C11 Pass-10 adversarial remediation matrix '
  + '(durable verified cleanup, Win32 full-hash cutover, case-alias recovery, raw handler staging, JS/JSON merge, named memory URIs, graph & temporal)', () =>
  withV7Test('ch-v7-c11-', ({ tmpDir, db }) => {
    resetKernelBootState();
    bootClean({ appRoot: tmpDir, db });

    // 1. Verified cleanup parent-dir fsync EIO guard.
    const p11Dir = mkDir(tmpDir, 'p11'), p11DbPath = path.join(p11Dir, 'target.db'), p11Nonce = '112233445566';
    openHubDb(p11DbPath).close();
    const p11MainBak = `${p11DbPath}.bak.${process.pid}.${p11Nonce}`;
    fs.copyFileSync(p11DbPath, p11MainBak);
    const p11BakBefore = fs.readFileSync(p11MainBak);
    const p11Journal = writeRestoreJournal(p11DbPath, p11Nonce, 'verified');
    const origOpen = fs.openSync;
    withPlatform('linux', () => withPatched(fs, {
      openSync: (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(p11Dir)) throw Object.assign(new Error('injected dir EIO'), { code: 'EIO' });
        return origOpen(p, ...rest);
      },
    }, () => {
      assert.equal(rec(p11DbPath, tmpDir).ok, false, 'Verified cleanup must fail closed on parent-dir fsync EIO');
      assert.equal(fs.existsSync(p11MainBak), true, 'Backup must be preserved when verified parent-dir fsync fails');
      assert.equal(Buffer.compare(fs.readFileSync(p11MainBak), p11BakBefore), 0, 'Backup inode must NOT be tombstoned before durable verified fsync');
      assert.equal(fs.existsSync(p11Journal), true);
    }));
    const rPass = rec(p11DbPath, tmpDir);
    assert.equal(rPass.ok, true, JSON.stringify(rPass));
    assert.equal(fs.existsSync(p11MainBak), false);

    // 2. Win32 cutover concurrent writer detection.
    const p12Dir = mkDir(tmpDir, 'p12'), p12Target = path.join(p12Dir, 'live.db'), p12Snap = path.join(p12Dir, 'snap.db');
    withSqlite(p12Target, (d12) => {
      d12.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, 'v1');");
      d12.exec(`VACUUM INTO '${p12Snap.replaceAll("'", "''")}';`);
    });
    const origRename = fs.renameSync;
    let injectedConcurrentCommit = false;
    withPlatform('win32', () => withPatched(fs, {
      renameSync: (from, to) => {
        if (!injectedConcurrentCommit && String(from) === p12Target && String(to).includes('.bak.')) {
          injectedConcurrentCommit = true;
          withSqlite(p12Target, (w) => w.exec("INSERT INTO items VALUES (2, 'concurrent_row2');"));
        }
        return origRename(from, to);
      },
    }, () => assert.throws(() => safeRestore(p12Target, p12Snap, { allowed_roots: [tmpDir] }), /TARGET_DB_CONCURRENT_WRITE_DETECTED/)));
    assert.equal(readCol(p12Target, 'SELECT COUNT(*) AS c FROM items', 'c')[0], 2, 'Concurrent writer row 2 must survive rolled-back Win32 cutover');

    // 3. Case-alias journal discovery.
    if (isDirectoryCaseInsensitive(tmpDir)) {
      const p13Dir = mkDir(tmpDir, 'p13'), origPath = path.join(p13Dir, 'Example.db'), upperAlias = path.join(p13Dir, 'EXAMPLE.DB'), n13 = 'abcdef123456';
      openHubDb(origPath).close();
      fs.copyFileSync(origPath, `${origPath}.bak.${process.pid}.${n13}`);
      writeRestoreJournal(origPath, n13, 'swapping');
      assertOpenBlocked(upperAlias, /DB_RESTORE_RECOVERY_REQUIRED/);
      assertProps(rec(upperAlias, tmpDir, { after_writers_stopped: 'rollback' }), { ok: true, recovered: 1 });
    }

    // 4. Malformed raw handler (42) rejected BEFORE wrapping; live audit-ledger key context preserved.
    const appGood = mkDir(tmpDir, 'app-good'), appBad = mkDir(tmpDir, 'app-bad'), badRepo = path.join(tmpDir, 'bad-pack-repo');
    resetKernelBootState();
    bootClean({ appRoot: appGood, db });
    withMemDb((ledDb) => {
      cap('audit-ledger:append', { db: ledDb, actor: 'test', action: 'c11_live', payload: { ok: 1 } });
      assert.equal(cap('audit-ledger:verify', { db: ledDb }).ok, true);
      fs.cpSync(path.join(REPO_ROOT, 'src', 'kernel'), path.join(badRepo, 'src', 'kernel'), { recursive: true });
      fs.mkdirSync(path.join(badRepo, 'src', 'packs', 'audit-ledger'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'src', 'packs', 'audit-ledger', 'index.mjs'), path.join(badRepo, 'src', 'packs', 'audit-ledger', 'index.mjs'));
      const baseMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
      const alMod = baseMan.modules.find((m) => m.id === 'audit-ledger');
      const brokenMod = {
        ...alMod, id: 'broken-pack', name: 'Broken Pack', entrypoint: 'src/packs/broken-pack/index.mjs',
        capabilities: ['broken:bad'], required_paths: ['src/packs/broken-pack/index.mjs'], table_prefixes: [],
      };
      writeFiles(badRepo, {
        'src/packs/broken-pack/index.mjs': 'export function registerPack({ registerCapability }) { registerCapability("broken:bad", 42); }\n',
        'modules.json': JSON.stringify({ ...baseMan, kernel_bridges: {}, modules: [alMod, brokenMod] }, null, 2),
      });
      assert.throws(() => bootAllEnabledPacks({ repoRoot: badRepo, appRoot: appBad, db: ledDb, env: {} }), /handler must be a function/);
      assert.equal(cap('audit-ledger:verify', { db: ledDb }).ok, true, 'Failed pack boot must NOT switch live audit-ledger signing key context');
    });
    resetKernelBootState();
    bootClean({ appRoot: tmpDir, db });

    // 5-6. JS & JSON semantic merge cases.
    const seedBase = 'export const seed = 1;\n', seedTheirs = 'export const seed = 1;\nexport const other = 2;\n';
    assertMergeCases([
      [seedBase, 'export const seed = 1;\nclass Box { static get prop() { return option; } }\nconst alias = Box;\nexport const option = alias.prop;\n', seedTheirs, false, 'Aliased static getter TDZ must conflict'],
      [seedBase, 'export const seed = 1;\nconst key = { toString() { return option; } };\nconst obj = { a: 1 };\nexport const option = obj[key];\n', seedTheirs, false, 'Computed property key coercion TDZ must conflict'],
      [seedBase, 'export const seed = 1;\nconst box = { valueOf() { return option; } };\nexport const option = box | 0;\n', seedTheirs, false, 'Bitwise coercion TDZ must conflict'],
      [seedBase, 'export const seed = 1;\nfunction read() { return option$; }\nexport const option$ = read();\n', seedTheirs, false, '$ identifier TDZ must conflict'],
      [seedBase, 'export const seed = 1;\nfunction read() { return __exp_config; }\nexport const __exp_config = read();\n', seedTheirs, false, '__exp_config identifier must not collide with synthetic export key'],
    ]);
    for (const expr of ['!holder', 'holder === 1', 'holder !== 1']) {
      assert.equal(merge3(
        'const holder = { valueOf() { return later; } };\nexport const later = 1;\n',
        `const holder = { valueOf() { return later; } };\nexport const check = ${expr};\nexport const later = 1;\n`,
        'const holder = { valueOf() { return later; } };\nexport const later = 1;\nexport const extra = 2;\n',
      ).clean, true, `Non-coercing expression "${expr}" should merge cleanly`);
    }

    const jHead = '{\n  "big": 9007199254740993,\n  "huge": 1e400,\n';
    const jBig = merge3(`${jHead}  "a": 1,\n  "b": 2\n}\n`, `${jHead}  "a": 10,\n  "b": 2\n}\n`, `${jHead}  "a": 1,\n  "b": 20\n}\n`, 'data.json');
    assert.equal(jBig.clean, true);
    assert.ok(jBig.merged_text.includes('9007199254740993'), 'Big int lexeme must be preserved');
    assert.ok(jBig.merged_text.includes('1e400'), '1e400 lexeme must be preserved (not turned into null)');
    assert.ok(jBig.merged_text.includes('"a": 10') && jBig.merged_text.includes('"b": 20'));

    // 7-10. Legacy live -journal preservation, stage fsync ENOSPC cleanup, released lock & SRC case guard, named memory URIs.
    const p21Dir = mkDir(tmpDir, 'p21'), p21Db = path.join(p21Dir, 'leg.db'), n21 = 'fedcba654321';
    openHubDb(p21Db).close();
    fs.copyFileSync(p21Db, `${p21Db}.bak.${process.pid}.${n21}`);
    fs.writeFileSync(`${p21Db}-journal`, 'live-rollback-journal-bytes');
    writeRestoreJournal(p21Db, n21, 'swapping', { withIds: false });
    assertProps(rec(p21Db, tmpDir), { ok: false, recovered: 0 });
    assert.equal(fs.existsSync(`${p21Db}-journal`), true, 'Unknown live -journal must NOT be deleted on legacy rollback');

    const p22Dir = mkDir(tmpDir, 'p22'), p22Snap = path.join(p22Dir, 'ov.db');
    withMemDb((src22) => {
      shadowCanary(src22, p22Snap, { allowed_roots: [tmpDir] });
      const origOpen22 = fs.openSync, origFsync2 = fs.fsyncSync, stageFds = new Set();
      let stageFsyncInjected = false;
      withPatched(fs, {
        openSync: (p, ...rest) => { const fd = origOpen22(p, ...rest); if (String(p).includes('.stage.')) stageFds.add(fd); return fd; },
        fsyncSync: (fd) => { if (stageFds.has(fd)) { stageFsyncInjected = true; throw Object.assign(new Error('stage ENOSPC'), { code: 'ENOSPC' }); } return origFsync2(fd); },
      }, () => assert.throws(() => shadowCanary(src22, p22Snap, { overwrite: true, allowed_roots: [tmpDir] }), /stage ENOSPC/));
      assert.equal(stageFsyncInjected, true, 'Stage fsync fault hook must actually fire on the stage descriptor');
      assert.equal(fs.readdirSync(p22Dir).filter((f) => f.includes('.stage.')).length, 0, 'Stage file must be removed when stage fsync fails');
    });

    const p23Db = path.join(tmpDir, 'released-open.db');
    openHubDb(p23Db).close();
    fs.writeFileSync(`${p23Db}.restore.lock`, JSON.stringify({ token: 'tok', pid: 0, released: true, ts: 0 }));
    openHubDb(p23Db).close();
    const d23Ro = openHubDbReadOnly(p23Db); assert.ok(d23Ro); d23Ro.close();
    if (isDirectoryCaseInsensitive(REPO_ROOT)) {
      const evilOpts = { repoRoot: REPO_ROOT, appRoot: tmpDir, statusPath: path.join(REPO_ROOT, 'SRC', 'evil.json'), changelogPath: path.join(tmpDir, 'cl.jsonl'), emit: true };
      assert.throws(() => reconcileModuleStatus(evilOpts), /tracked source directory/i);
    }

    assert.equal(isSqliteMemoryTarget('file:nonexistent_dir_c11/mem?mode=memory'), true);
    assert.equal(isSqliteMemoryTarget('file:mem_c11_a?mode=memory&cache=shared'), true);
    const m1 = openHubDb('file:nonexistent_dir_c11/mem1?mode=memory'), m2 = openHubDb('file:nonexistent_dir_c11/mem2?mode=memory');
    try {
      assert.equal(fs.existsSync(path.resolve('nonexistent_dir_c11')), false, 'Named memory URI with directory must NOT call mkdir');
      assert.notEqual(getBusStreamKey(m1), getBusStreamKey(m2), 'Independent private named memory handles must have distinct stream keys');
      assert.equal(m1.prepare("SELECT value FROM hub_meta WHERE key = 'db_canonical_path'").get(), undefined, 'Memory URI must not store cwd db_canonical_path');
    } finally { m1.close(); m2.close(); }

    // 11-12. Short read retention, detached code-graph retention, 320-char long-path migration, temporal [8,10) suffix.
    const dgProj = path.join(tmpDir, 'dg-c11');
    writeFiles(dgProj, {
      'go.mod': 'module example.com/c11\n\ngo 1.22\n',
      'pkg/a/a.go': 'package a\nfunc A() {}\n',
      'main.go': 'package main\nimport "example.com/c11/pkg/a"\nfunc main() { a.A() }\n',
      'helper.mjs': 'export const H = 1;\n',
      'app.mjs': "import { H } from './helper.mjs';\nexport const A = H;\n",
    });
    scanAssets(db, dgProj, 'dg-c11', tmpDir);
    const g1 = listAssets(db, { project: 'dg-c11' }), appNode = g1.assets.find((a) => a.ref_path === 'app.mjs'), mainGoNode = g1.assets.find((a) => a.ref_path === 'main.go');
    assert.ok(hasEdge(g1, appNode.asset_id, null) && hasEdge(g1, mainGoNode.asset_id, null));

    const origOpenS = fs.openSync, origReadS = fs.readSync, origCloseS = fs.closeSync, appFdMap = new Map(), shortReadPaths = new Set();
    withPatched(fs, {
      openSync: (p, ...rest) => { const fd = origOpenS(p, ...rest); if (path.basename(String(p)) === 'app.mjs') appFdMap.set(fd, 'app.mjs'); return fd; },
      readSync: (fd, buf, off, len, pos) => {
        const name = appFdMap.get(fd);
        if (name && pos === 0) { shortReadPaths.add(name); return origReadS(fd, buf, off, Math.min(3, len), pos); }
        return name && pos >= 3 ? 0 : origReadS(fd, buf, off, len, pos);
      },
      closeSync: (fd) => { appFdMap.delete(fd); return origCloseS(fd); },
    }, () => scanAssets(db, dgProj, 'dg-c11', tmpDir));
    assert.deepEqual([...shortReadPaths], ['app.mjs'], 'Short-read fault hook must affect ONLY app.mjs');
    assert.ok(hasEdge(listAssets(db, { project: 'dg-c11' }), appNode.asset_id, null), 'Short read must mark incomplete and retain prior scanner edges');

    resetKernelBootState();
    bootClean({ appRoot: tmpDir, db, env: { COLLAB_HUB_DISABLE_MODULES: 'code-graph' } });
    scanAssets(db, dgProj, 'dg-c11', tmpDir);
    assert.ok(hasEdge(listAssets(db, { project: 'dg-c11' }), mainGoNode.asset_id, null), 'Detached code-graph must retain prior Go depends_on edges');
    resetKernelBootState();
    bootClean({ appRoot: tmpDir, db });

    const full348 = `${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(100)}/${'d'.repeat(30)}/unique_file.mjs`;
    const legacyTrunc = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'unique_file.mjs', refPath: full348.slice(0, 320) });
    const manualTarget = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'target.mjs', refPath: 'target.mjs' });
    linkAssets(db, { fromAssetId: legacyTrunc.asset_id, toAssetId: manualTarget.asset_id, relation: 'depends_on', meta: { manual: true } });
    const distinctDirect = upsertAsset(db, { project: 'dg-long-direct', kind: 'module', name: 'exact320.mjs', refPath: full348.slice(0, 320) });
    const distinct330 = upsertAsset(db, { project: 'dg-long-direct', kind: 'module', name: 'extra.mjs', refPath: `${full348.slice(0, 320)}_extra.mjs` });
    assert.notEqual(distinct330.asset_id, distinctDirect.asset_id, 'Direct upsertAsset must preserve distinct 320-char vs 330-char identities by default');
    const migrated = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'unique_file.mjs', refPath: full348, allowTruncatedMigration: true });
    assert.equal(migrated.asset_id, legacyTrunc.asset_id, 'Explicit unambiguous 348-char migration must migrate 320-char legacy row in place preserving asset_id');
    assert.equal(migrated.ref_path, full348);

    cap('temporal-memory:query-rrf', { db, project_scope: 'c11t', query: '' });
    seedTemporalEdges(db, 'c11t', [
      ['c11_f1', 'S', 'r', 'F1', 'f1', '2026-01-03T00:00:00.000Z', '2026-01-08T00:00:00.000Z'],
      ['c11_f2', 'S', 'r', 'F2', 'f2', '2026-01-05T00:00:00.000Z'],
    ]);
    upsertFact(db, 'c11t', 'S', 'r', 'F3', 'f3', '2026-01-10T00:00:00.000Z');
    assert.deepEqual(queryFactDsts(db, 'c11t', '2026-01-09T00:00:00.000Z'), ['F2'], 'Uniquely covered [8,10) suffix must remain queryable on day 9');
  }));

test('v7.0 Kernel #15: Wave C12 Pass-11 adversarial remediation matrix '
  + '(atomic no-replace cutover, ambiguous legacy resume, EMFILE verified sync, SQLite URI parity, deep JSON dupes, JS merge, RO memory query_only, replay idempotency)', () =>
  withV7Test('ch-v7-c12-', ({ tmpDir, db }) => {
    resetKernelBootState();
    bootClean({ appRoot: tmpDir, db });

    // 1-3. Recreated main cutover guard, legacy rolling_back ambiguous WAL refusal, EMFILE verified sync.
    const p1Dir = mkDir(tmpDir, 'c12-p1'), p1Target = path.join(p1Dir, 'recreated.db'), p1Snap = path.join(p1Dir, 'snap.db');
    withSqlite(p1Snap, (s) => s.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('snap');"));
    const origLink = fs.linkSync;
    let recreatedWriter = false;
    withPatched(fs, {
      linkSync: (src, dst) => {
        if (!recreatedWriter && String(dst) === p1Target) {
          recreatedWriter = true;
          withSqlite(p1Target, (w) => w.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('writer_new');"));
        }
        return origLink(src, dst);
      },
    }, () => assert.throws(() => safeRestore(p1Target, p1Snap, { allowed_roots: [tmpDir] }), /TARGET_DB_CONCURRENT_WRITE_DETECTED/));
    assert.equal(recreatedWriter, true);
    assert.equal(readCol(p1Target, 'SELECT v FROM t', 'v')[0], 'writer_new', 'Recreated main must NOT be overwritten by cutover');

    const p2Dir = mkDir(tmpDir, 'c12-p2'), p2Target = path.join(p2Dir, 'ambig.db'), n2 = '123456abcdef';
    openHubDb(p2Target).close();
    fs.copyFileSync(p2Target, `${p2Target}.bak.${process.pid}.${n2}`);
    fs.writeFileSync(`${p2Target}-wal`, 'replacement-wal-bytes');
    writeRestoreJournal(p2Target, n2, 'rolling_back', { withIds: false });
    assertProps(rec(p2Target, tmpDir), { ok: false, recovered: 0 });
    assert.equal(fs.existsSync(`${p2Target}-wal`), true);

    const p3Dir = mkDir(tmpDir, 'c12-p3'), p3Db = path.join(p3Dir, 'emfile.db'), n3 = 'fedcba123456', p3Bak = `${p3Db}.bak.${process.pid}.${n3}`;
    openHubDb(p3Db).close();
    fs.copyFileSync(p3Db, p3Bak);
    writeRestoreJournal(p3Db, n3, 'verified');
    const origOpen3 = fs.openSync;
    withPlatform('linux', () => withPatched(fs, {
      openSync: (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(p3Dir)) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        return origOpen3(p, ...rest);
      },
    }, () => {
      assert.equal(rec(p3Db, tmpDir).ok, false, 'EMFILE on verified parent-dir sync must block destructive cleanup');
      assert.equal(fs.existsSync(p3Bak), true);
    }));

    // 4. Semantic merge JS & deep JSON duplicate keys + Wave C13 JS/JSON cases.
    const aBase = 'export const a = 1;\n', aTheirs = `${aBase}export const b = 2;\n`;
    const inBase = 'const $in = 1;\n', lat = 'export const later = 2;\n';
    const hGet = 'const h = { get p() { return later; } };\nconst other = { v: 1 };\n';
    assertMergeCases([
      [aBase, `${aBase}const box = { toString() { return opt; } };\nexport const opt = { [box]() {} };\n`, aTheirs, false, 'Computed method key TDZ must conflict', 'm.mjs'],
      [aBase, `${aBase}const h = { toString() { return opt; } };\nexport const opt = {}[h];\n`, aTheirs, false, '{}[h] coercion TDZ must conflict', 'm.mjs'],
      [aBase, `${aBase}const o = { get "p"() { return opt; } };\nconst al = o;\nexport const opt = al.p;\n`, aTheirs, false, 'Quoted getter through alias must conflict', 'm.mjs'],
      [aBase, `${aBase}function r() { return from; }\nexport const from = r();\n`, aTheirs, false, 'Contextual keyword binding "from" TDZ must conflict', 'm.mjs'],
      [`${inBase}${lat}`, `${inBase}export const ok = $in;\n${lat}`, `${inBase}${lat}export const z = 3;\n`, true, 'Passive $in identifier must merge cleanly', 'm.mjs'],
      [`${hGet}${lat}`, `${hGet}export const ok = h === other.v;\n${lat}`, `${hGet}${lat}export const z = 3;\n`, true, 'Strict comparison against another object property must merge cleanly', 'm.mjs'],
      [aBase, `${aBase}export const __collabhub_default_export__ = 9;\nexport default 42;\n`, aTheirs, true, 'User binding __collabhub_default_export__ must not collide with syntax validation', 'm.mjs'],
      ['{"a":1,"a":2}', '{"a":1,"a":2}', '{"a":1,"a":2}', false, 'dup top-level json', 'dup.json'],
      ['{"n":{"k":1,"k":2},"x":1}', '{"n":{"k":1,"k":2},"x":2}', '{"n":{"k":1,"k":2},"x":1,"y":3}', false, 'dup nested json', 'dup.json'],
      [aBase, `${aBase}const h = { get p() { return opt; } };\nexport const opt = (h).p;\n`, aTheirs, false, '(h).p', 'm.mjs'],
      [aBase, `${aBase}const h = { get p() { return opt; } };\nexport const opt = (h)?.p;\n`, aTheirs, false, '(h)?.p', 'm.mjs'],
      [aBase, `${aBase}const h = { get"p"() { return opt; } };\nexport const opt = h.p;\n`, aTheirs, false, 'get"p"()', 'm.mjs'],
      ['{invalid', '{"a":1}', '{"a":1}', false, 'invalid base json', 'bad.json'],
    ]);

    // 5. SQLite URI memory classifier parity & read-only memory query_only = ON.
    for (const [uri, expected] of [
      ['file:a?mode=%6Demory', true], ['file:b?mode=memory&mode=rwc', false], ['file:c?mode=rwc&mode=memory', true],
      ['file:d?mode=MEMORY', false], ['file:%3Amemory%3A', true], ['FILE:e?mode=memory', false],
    ]) assert.equal(isSqliteMemoryTarget(uri), expected);
    assert.throws(() => isSqliteMemoryTarget('file:a?mode%00x=1&mode=memory'), /INVALID_SQLITE_URI/);
    const sharedUri = `file:c12_ro_${Date.now()}?mode=memory&cache=shared`;
    const rwShared = openHubDb(sharedUri), roShared = openHubDbReadOnly(sharedUri);
    try {
      assert.throws(() => roShared.exec('CREATE TABLE evil (id INTEGER);'), /readonly/i, 'Read-only named-memory handle must enforce PRAGMA query_only = ON');
    } finally { roShared.close(); rwShared.close(); }

    // 6-7. Temporal replay idempotency, Wave C13 journal right-anchoring & mismatched targetBase, deterministic overlap replay.
    cap('temporal-memory:query-rrf', { db, project_scope: 'c12t', query: '' });
    seedTemporalEdges(db, 'c12t', [
      ['c12_a5', 'S', 'r', 'A', 'a', '2026-01-05T00:00:00.000Z', '2026-01-08T00:00:00.000Z'],
      ['c12_b10', 'S', 'r', 'B', 'b', '2026-01-10T00:00:00.000Z'],
    ]);
    assert.equal(upsertFact(db, 'c12t', 'S', 'r', 'A', 'a', '2026-01-05T00:00:00.000Z').edge_id, 'c12_a5', 'Replaying identical bounded A@5 must preserve its original edge_id');
    assert.deepEqual(queryFactDsts(db, 'c12t', '2026-01-09T00:00:00.000Z'), [], 'Day 9 must remain empty after replaying bounded A@5');

    const pC13Dir = mkDir(tmpDir, 'c13-j'), weirdDb = path.join(pC13Dir, 'foo.restore-journal.x.db'), misDb = path.join(pC13Dir, 'hub.db'), nW = 'aabbccddeeff';
    openHubDb(weirdDb).close();
    fs.copyFileSync(weirdDb, `${weirdDb}.bak.${process.pid}.${nW}`);
    writeRestoreJournal(weirdDb, nW, 'swapping', { targetBase: path.basename(weirdDb) });
    assertProps(rec(weirdDb, tmpDir, { after_writers_stopped: 'rollback' }), { ok: true, recovered: 1 });

    openHubDb(misDb).close();
    writeRestoreJournal(misDb, nW, 'swapping', { withIds: false, targetBase: 'unrelated.db', extra: { originalSidecars: [] } });
    assert.equal(rec(misDb, tmpDir).ok, false);
    assert.equal(fs.existsSync(misDb), true, 'Mismatched targetBase must NEVER delete hub.db');

    seedTemporalEdges(db, 'c13t', [
      ['c13_short', 'S', 'r', 'A', 'a', '2026-01-05T00:00:00.000Z', '2026-01-08T00:00:00.000Z'],
      ['c13_long', 'S', 'r', 'A', 'a', '2026-01-05T00:00:00.000Z', '2026-01-10T00:00:00.000Z'],
      ['c13_b10', 'S', 'r', 'B', 'b', '2026-01-10T00:00:00.000Z'],
    ]);
    assert.equal(upsertFact(db, 'c13t', 'S', 'r', 'A', 'a', '2026-01-05T00:00:00.000Z').edge_id, 'c13_long');
    assert.deepEqual(queryFactDsts(db, 'c13t', '2026-01-09T00:00:00.000Z'), ['A']);
  }));

test('approval_policy config defaults and fail-closed loadPolicy normalization', () => {
  assert.equal(Object.isFrozen(APPROVAL_POLICY_MODES), true);
  assert.deepEqual([...APPROVAL_POLICY_MODES], ['manual_compat', 'auto_safe', 'auto_dev', 'strict_manual']);
  assert.deepEqual(defaultPolicy().approvalPolicy, { mode: 'manual_compat' });

  withTempDir('ch-approval-policy-cfg-', (tmpDir) => {
    const checkRaw = (name, raw, expected, msg) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, raw, 'utf8');
      assert.deepEqual(loadPolicy(p).approvalPolicy, expected, msg);
    };
    assert.deepEqual(loadPolicy(path.join(tmpDir, 'missing-policy.json')).approvalPolicy, { mode: 'manual_compat' });
    checkRaw('omitted-policy.json', JSON.stringify({ schemaVersion: 1 }), { mode: 'manual_compat' });
    for (const mode of APPROVAL_POLICY_MODES) checkRaw(`valid-${mode}.json`, JSON.stringify({ schemaVersion: 1, approvalPolicy: { mode } }), { mode });

    const invalidCases = [{ mode: 'yolo' }, { mode: '' }, {}, null, 'auto_dev', ['auto_dev']];
    invalidCases.forEach((approvalPolicy, i) => {
      checkRaw(`invalid-${i}.json`, JSON.stringify({ schemaVersion: 1, approvalPolicy }), { mode: 'strict_manual' }, `Invalid approvalPolicy fixture #${i} must fail closed to strict_manual`);
    });
    checkRaw('corrupt-policy.json', '{broken', { mode: 'strict_manual' }, 'Corrupt JSON policy file must fail closed to strict_manual');
    for (const [label, raw] of [['null', 'null'], ['array', '[]'], ['string', '"manual_compat"']]) {
      checkRaw(`non-object-${label}.json`, raw, { mode: 'strict_manual' }, `Non-object JSON policy (${label}) must fail closed to strict_manual`);
    }

    const dirPolicyPath = mkDir(tmpDir, 'policy-dir');
    assert.deepEqual(loadPolicy(dirPolicyPath).approvalPolicy, { mode: 'strict_manual' }, 'Non-ENOENT read error on existing policy path must fail closed to strict_manual');
  });
});
