import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { getBusStreamKey, openHubDb, openHubDbReadOnly } from '../src/db.mjs';
import { analyzeArchitectureHealth, linkAssets, listAssets, scanProjectAssets, upsertAsset } from '../src/dual-graph.mjs';
import { buildGlanceState, collectHudSnapshot } from '../src/hud.mjs';
import { detectWorktreeCollisions } from '../src/collab-v4.mjs';
import { buildV5Topology } from '../src/collab-v5.mjs';
import {
  checkoutLogicalTaskAtomic,
  evaluateConstitutionalGate,
  saveRoutine,
  toggleFleetPause,
  triggerRoutine,
  upsertLogicalWorker,
} from '../src/collab-v6.mjs';
import { dispatchBackgroundTask } from '../src/executors.mjs';
import { writeMemoryNote, searchMemoryNotes } from '../src/memory.mjs';
import { recordImprovementItem, listImprovementItems } from '../src/self-evolution.mjs';
import { scanDiffForTestTampering } from '../src/diff-guards.mjs';
import { classifyTaskIntent } from '../src/router.mjs';
import { Writable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { handleToolCall, handleMcpJsonRpcMessage, getToolsForProfile, resolveEffectiveMcpScope, isMutatingToolCall, TOOLS } from '../src/mcp-server.mjs';
import { handleStreamableMcpHttp } from '../src/routes-v3.mjs';
import { recoverInterruptedRestore } from '../src/packs/canary-upgrader/index.mjs';
import { createCollabRoom, listCollabRooms } from '../src/workspace-room.mjs';
import { listApprovalRequests } from '../src/approval-gates.mjs';
import { handleV7Routes, applyAuditedModuleOverride } from '../src/routes-v7.mjs';
import { loadPolicy } from '../src/config.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createWorktree } from '../src/worktree.mjs';
import { validateMergeQueue, processMergeQueue, speculativeMergeTree } from '../src/merge-queue.mjs';
import { runModuleCli } from '../src/cli-module.mjs';

import {
  acquireExclusiveLock,
  releaseOwnedLock,
  loadModuleRegistry,
  reconcileModuleStatus,
  resolveSlotProvider,
  setLocalModuleOverride,
  validateModuleManifest,
  analyzeSqlQueries,
  withPackTableGuard,
  withMigrationSqlAuthorizer,
  isCapabilityActive,
  clearAllCapabilities,
  ensureKernelPacksBooted,
  resetKernelBootState,
  callCapabilitySync,
  callCapability,
  bootAllEnabledPacks,
  packModulesBundle,
  verifyModulesBundle,
  verifyDeclaredCapabilities,
  detectPackImportViolations,
  isDirectoryCaseInsensitive,
  isSqliteMemoryTarget,
  jcsStringify,
} from '../src/kernel/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// These crash fixtures construct a published staging inode and original files independently.
function restoreFixtureIdentities(target, nonce, pid, originalSidecars = [], originalMain = true) {
  const id = p => { const s = fs.statSync(p, { bigint: true }); return [s.dev, s.ino, s.birthtimeNs].join(':'); };
  const stage = target + '.stage.' + pid + '.' + nonce + '.db';
  if (!fs.existsSync(stage)) {
    if (fs.existsSync(target)) fs.linkSync(target, stage);
    else fs.copyFileSync(target + '.bak.' + pid + '.' + nonce, stage);
  }
  const originalIds = {};
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = target + suffix, backup = file + '.bak.' + pid + '.' + nonce;
    originalIds[suffix] = (suffix ? originalSidecars.includes(suffix) : originalMain) ? id(fs.existsSync(backup) ? backup : file) : null;
  }
  return { stageIdentity: id(stage), stageSha256: crypto.createHash('sha256').update(fs.readFileSync(stage)).digest('hex'), originalIds, originalSidecars };
}

function restoredDatabase(target, root) {
  const result = recoverInterruptedRestore({ target_db_path: target, allowed_roots: [root], export_offline_copy: true });
  if (result.ok) { assert.equal(result.recovered, 1); return target; }
  const warning = result.warnings[0];
  assert.equal(warning.code, 'OFFLINE_RECOVERY_REQUIRED', JSON.stringify(result));
  assert.equal(warning.offline_recovery.copy?.state, 'verified_standalone', JSON.stringify(result));
  return warning.offline_recovery.copy.database;
}

test('v7.0 Kernel #1: Single declarative modules.json, zero GPL/AGPL, Spec-vs-Status separation, and deterministic bundle verify', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-kernel-'));
  const manifestPath = path.join(REPO_ROOT, 'modules.json');
  const beforeSha = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');

  try {
    const reg = loadModuleRegistry({ repoRoot: REPO_ROOT });
    assert.equal(reg.modules.length, 16, 'All 16 detachable packs must be declared in modules.json');
    assert.equal(Object.keys(reg.capability_slots).length, 11, 'All 11 capability slots must be declared');

    for (const mod of reg.modules) {
      assert.ok(mod.verify_cmd && mod.rollback_cmd && mod.kill_switch, `Module ${mod.id} missing audit/kill-switch metadata`);
      assert.equal(/^(?:GPL|AGPL|LGPL|SSPL|BUSL|EPL)/i.test(mod.upstream.license), false, `Forbidden license on ${mod.id}`);
    }

    const statusFile = path.join(tmpDir, 'status', 'module-status.json');
    const changelogFile = path.join(tmpDir, 'status', 'audit-changelog.jsonl');
    const statusReport = reconcileModuleStatus({
      repoRoot: REPO_ROOT,
      statusPath: statusFile,
      changelogPath: changelogFile,
      env: {
        COLLAB_HUB_DISABLE_MODULES: 'mutation-gate,semantic-merge',
        COLLAB_SLOT_VCS_BACKEND: 'jj-workspace',
      },
    });

    const afterSha = crypto.createHash('sha256').update(fs.readFileSync(manifestPath)).digest('hex');
    assert.equal(afterSha, beforeSha, 'Tracked modules.json spec MUST NEVER be mutated by status probes');
    assert.equal(fs.existsSync(statusFile), true, 'Separate status receipt file must be written');
    assert.equal(fs.existsSync(changelogFile), true, 'Append-only changelog must be written');
    assert.equal(statusReport.observed_generation, reg.generation);
    assert.equal(statusReport.spec_sha256, beforeSha);

    const mutCond = statusReport.conditions.find((c) => c.module_id === 'mutation-gate');
    assert.equal(mutCond?.type, 'Detached');
    assert.equal(mutCond?.status, 'True');

    const slotResolved = resolveSlotProvider('vcs_backend', {
      repoRoot: REPO_ROOT,
      env: { COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' },
    });
    assert.equal(slotResolved.provider, 'jj-workspace');
    assert.equal(slotResolved.swapped, true);

    // Graceful zero-break fallback when calling a disabled module capability
    bootAllEnabledPacks({
      repoRoot: REPO_ROOT,
      env: { COLLAB_HUB_DISABLE_MODULES: 'semantic-merge' },
    });
    const detachedRes = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'a\n',
      ours_text: 'b\n',
      theirs_text: 'c\n',
      file_path: 'demo.js',
    });
    assert.equal(detachedRes.detached, true);

    // Re-boot all packs enabled and verify deterministic bundle archive (.chpack)
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    const bundlePath = path.join(tmpDir, 'packs.chpack.json');
    const packed = packModulesBundle({ repoRoot: REPO_ROOT, outPath: bundlePath });
    assert.equal(packed.ok, true);
    assert.equal(packed.module_count, 16);
    const verified = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath });
    assert.equal(verified.ok, true);
    assert.equal(verified.middle_dot_violations, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Governance #2: Pillar 1-5 (Ed25519 Hash-Chain Audit Ledger, 5-Chapter Review Lens & <=400 LOC Boundary Fitness, SQL Authorizer & Seeded DST, Canary Upgrader, and Token-ROI CPVP/PCMA/TEFI)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-gov-'));
  const db = openHubDb(':memory:');
  bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

  try {
    // Pillar 1: Audit Ledger (RFC-8785 SHA-256 chain + Ed25519 signature + SQLite RAISE(ABORT) immutability + Agent Trace v0.1)
    const e1 = callCapabilitySync('audit-ledger:append', {
      db,
      pack_id: 'kernel',
      actor: 'codex',
      action_kind: 'file_edit',
      target_ref: 'src/router.mjs',
      payload: { lines: [10, 28], model_id: 'openai/gpt-5-codex' },
    });
    const e2 = callCapabilitySync('audit-ledger:append', {
      db,
      pack_id: 'semantic-merge',
      actor: 'claude',
      action_kind: 'merge',
      target_ref: 'src/index.mjs',
      payload: { strategy: 'builtin-ast', clean: true },
    });
    assert.ok(e1.entry_hash && e2.entry_hash && e2.prev_hash === e1.entry_hash);

    // Attempt direct SQLite tampering -> MUST fail via BEFORE UPDATE/DELETE trigger
    assert.throws(
      () => db.prepare('UPDATE p_audit_ledger SET target_ref = ? WHERE seq = 1').run('hacked.mjs'),
      /AUDIT_LEDGER_IMMUTABLE/,
    );
    assert.throws(
      () => db.prepare('DELETE FROM p_audit_ledger WHERE seq = 1').run(),
      /AUDIT_LEDGER_IMMUTABLE/,
    );
    const verifyChain = callCapabilitySync('audit-ledger:verify', { db });
    assert.equal(verifyChain.ok, true);
    assert.equal(verifyChain.verified_count, 2);

    const agentTrace = callCapabilitySync('audit-ledger:agent-trace', {
      revision: 'abc1234',
      vcs_type: 'git',
      files: [{ path: 'src/router.mjs', start_line: 10, end_line: 28, model_id: 'openai/gpt-5-codex', session_id: 'ses_1' }],
    });
    assert.equal(agentTrace.version, '0.1.0');
    assert.equal(agentTrace.files[0].conversations[0].contributor.type, 'ai');

    // Pillar 2: Review Lens (5-Chapter Topological Diff Slicing + <=400 LOC & Zero Cross-Pack Boundary Fitness)
    const sampleDiff = [
      'diff --git a/test/foo.test.mjs b/test/foo.test.mjs',
      '--- a/test/foo.test.mjs',
      '+++ b/test/foo.test.mjs',
      '@@ -1,2 +1,3 @@',
      '+assert.equal(add(1, 2), 3);',
      'diff --git a/modules.json b/modules.json',
      '--- a/modules.json',
      '+++ b/modules.json',
      '@@ -1,2 +1,3 @@',
      '+  "generation": 2,',
      'diff --git a/src/packs/code-graph/index.mjs b/src/packs/code-graph/index.mjs',
      '--- a/src/packs/code-graph/index.mjs',
      '+++ b/src/packs/code-graph/index.mjs',
      '@@ -10,2 +10,4 @@',
      '+export function add(a, b) { return a + b; }',
      'diff --git a/src/routes-v6.mjs b/src/routes-v6.mjs',
      '--- a/src/routes-v6.mjs',
      '+++ b/src/routes-v6.mjs',
      '@@ -20,2 +20,3 @@',
      '+const sum = add(1, 2);',
    ].join('\n');

    const sliced = callCapabilitySync('review-lens:slice-diff', { unified_diff: sampleDiff });
    assert.equal(sliced.chapters.length, 5);
    assert.equal(sliced.chapters[0].id, 'contracts_and_invariants');
    assert.ok(sliced.chapters[0].files.includes('modules.json'));
    assert.equal(sliced.chapters[1].id, 'core_domain_callees');
    assert.ok(sliced.chapters[1].files.includes('src/packs/code-graph/index.mjs'));
    assert.equal(sliced.chapters[3].id, 'verification_and_tests');
    assert.ok(sliced.chapters[3].files.includes('test/foo.test.mjs'));

    const fitness = callCapabilitySync('review-lens:check-fitness', { repo_root: REPO_ROOT });
    assert.equal(fitness.ok, true, `Fitness violations: ${JSON.stringify(fitness.violations)}`);
    assert.equal(fitness.cross_pack_imports.length, 0);
    assert.equal(fitness.oversized_files.length, 0);

    // Pillar 3: Doctor-DST (Compile-time node:sqlite setAuthorizer lineage + pack write sandboxing + Seeded DST replay)
    const sqlReport = callCapabilitySync('doctor-dst:verify-sql', {
      db,
      queries: [
        { id: 'q_rooms_join', pack_id: 'doctor-dst', sql: 'SELECT c.claim_id, r.room_dir FROM room_claims c LEFT JOIN collab_rooms r ON r.room_id = c.room_id WHERE c.status = ?' },
        { id: 'q_steering', pack_id: 'doctor-dst', sql: 'SELECT task_id, COUNT(*) AS cnt FROM task_steering WHERE status = ? GROUP BY task_id' },
      ],
    });
    assert.equal(sqlReport.ok, true);
    assert.ok(sqlReport.lineage.q_rooms_join.reads.includes('collab_rooms'));

    const badSqlReport = callCapabilitySync('doctor-dst:verify-sql', {
      db,
      queries: [{ id: 'q_broken', pack_id: 'doctor-dst', sql: 'SELECT * FROM nonexistent_ghost_table' }],
    });
    assert.equal(badSqlReport.ok, false);

    // Deterministic Simulation Testing: identical seed MUST yield byte-identical state digest
    const simA = callCapabilitySync('doctor-dst:run-sim', { seed: 20261202, steps: 25 });
    const simB = callCapabilitySync('doctor-dst:run-sim', { seed: 20261202, steps: 25 });
    assert.equal(simA.ok, true);
    assert.equal(simA.state_sha256, simB.state_sha256);
    assert.equal(simA.invariant_violations.length, 0);

    // Pillar 4: Canary Upgrader (Expand/Contract lint + VACUUM INTO shadow canary + stale -wal/-shm quarantine restore)
    const liveDbPath = path.join(tmpDir, 'live.db');
    const liveDb = openHubDb(liveDbPath);
    liveDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('v_marker', 'before_upgrade', new Date().toISOString());
    const snapPath = path.join(tmpDir, 'pre-upgrade.db');
    const canaryRes = await callCapabilitySync('canary-upgrader:shadow-canary', {
      source_db: liveDb,
      snapshot_path: snapPath,
      migrations: [
        { pack_id: 'demo-pack', version: 1, name: 'add_demo_tbl', up_sql: 'CREATE TABLE IF NOT EXISTS p_demo_items (id TEXT PRIMARY KEY, label TEXT);', down_sql: 'DROP TABLE IF EXISTS p_demo_items;' },
      ],
    });
    assert.equal(canaryRes.ok, true);
    // Mutate liveDb so -wal has post-snapshot frames, close, then test safe-restore quarantining stale -wal!
    liveDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('corrupted_v_next', 'v_marker');
    liveDb.close();
    fs.writeFileSync(`${liveDbPath}-wal`, Buffer.from('stale-wal-frames'));
    const restored = callCapabilitySync('canary-upgrader:safe-restore', {
      target_db_path: liveDbPath,
      snapshot_path: snapPath,
    });
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(`${liveDbPath}-wal`), false, 'Stale -wal file MUST be quarantined/removed before restore');
    const reopened = openHubDb(liveDbPath);
    assert.equal(reopened.prepare('SELECT value FROM hub_meta WHERE key = ?').get('v_marker').value, 'before_upgrade');
    reopened.close();

    // Pillar 5: Perf Optimizer (CPVP, PCMA cache-miss attribution, TEFI tool-error friction, and domain dirty epochs)
    callCapabilitySync('perf-optimizer:token-roi', {
      db,
      action: 'record_turn',
      lane: 'codex',
      pack_id: 'code-graph',
      tool_name: 'collab_evidence',
      tool_failed: true,
      input_tokens: 10000,
      cached_tokens: 1000,
      output_tokens: 400,
      cost_usd: 0.04,
      verified_merged: false,
      sys_hash: 'sys_v2_mutated',
      prev_sys_hash: 'sys_v1',
      tools_hash: 'tools_stable',
      prev_tools_hash: 'tools_stable',
    });
    callCapabilitySync('perf-optimizer:token-roi', {
      db,
      action: 'record_turn',
      lane: 'codex',
      pack_id: 'code-graph',
      tool_name: 'collab_graph',
      tool_failed: false,
      input_tokens: 10000,
      cached_tokens: 9500,
      output_tokens: 300,
      cost_usd: 0.01,
      verified_merged: true,
      sys_hash: 'sys_v2_mutated',
      prev_sys_hash: 'sys_v2_mutated',
      tools_hash: 'tools_stable',
      prev_tools_hash: 'tools_stable',
    });
    const roiReport = callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' });
    assert.equal(roiReport.cpvp_usd, 0.05);
    assert.ok(roiReport.pcma_counts.SYSTEM_PROMPT_MUTATED >= 1);
    assert.ok(roiReport.tefi_by_tool.collab_evidence > 0);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Core Engines & Forensic Bug Fixes #3: 0 Circular Deps, SQL Bugs Fixed, Global Pause Wired, AST Merge, >40KB Graph, Oracle Guard, Multi-Label Router, and 6-Tool Micro Profile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-fixes-'));
  const db = openHubDb(':memory:');
  bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

  try {
    // 1. Zero circular dependencies across CollabHub src/
    const arch = analyzeArchitectureHealth(null, {
      projectDir: REPO_ROOT,
      workspaceRoot: path.dirname(REPO_ROOT),
      persistScan: false,
    });
    assert.equal(arch.circular_count, 0, `Expected 0 circular dependencies, got: ${JSON.stringify(arch.circular_dependencies)}`);

    // 2. Fix #1: collab-v4 detectWorktreeCollisions joins collab_rooms & surfaces active room_claims
    const projDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projDir, { recursive: true });
    const room = await createCollabRoom(db, {
      name: 'v7-room',
      projectDir: projDir,
      workspaceRoot: tmpDir,
      writeAgentPointers: false,
      createGitRepo: false,
      confirmed: true,
    });
    // Also verifies MCP collab_room claim accepts `agent` alias AND `project_dir` room lookup!
    const claimRes = await handleToolCall(db, 'collab_room', {
      action: 'claim',
      room_id: room?.room?.room_id || room?.room_id,
      project_dir: projDir,
      agent: 'codex',
      path_glob: 'src/auth/**',
    });
    assert.equal(claimRes.owner_agent, 'codex');
    const collisions = detectWorktreeCollisions(db, { repoDir: projDir });
    assert.ok(collisions.active_claims.length >= 1, 'Active room_claims must surface via collab_rooms join');
    assert.equal(collisions.active_claims[0].member, 'codex');

    // 3. Fix #2: collab-v5 buildV5Topology queries task_steering (not nonexistent steering_notes)
    db.prepare(`
      INSERT INTO tasks (task_id, title, prompt, member, role, channel, project_dir, state, created_at, updated_at)
      VALUES ('t_steer_1', 'Steer Test', 'do work', 'codex', 'implementer', 'cli', ?, 'running', datetime('now'), datetime('now'))
    `).run(projDir);
    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, actor, priority, instruction, status, created_at)
      VALUES ('st_1', 't_steer_1', 'operator', 'high', 'Switch to approach B', 'pending', datetime('now'))
    `).run();
    const topo = buildV5Topology(db, { projectDir: projDir });
    const tNode = topo.nodes.find((n) => n.id === 'task:t_steer_1');
    assert.equal(tNode?.meta?.pending_steers, 1, 'Pending steering count must read from task_steering');

    // 4. Fix #3: Global Fleet Pause actually blocks dispatchBackgroundTask!
    toggleFleetPause(db, { paused: true, reason: 'Emergency maintenance', actor: 'operator' });
    await assert.rejects(
      () => dispatchBackgroundTask(db, {
        member: 'codex',
        role: 'implementer',
        prompt: 'Should be blocked while fleet is paused',
        projectDir: projDir,
      }, { workspaceRoot: tmpDir }),
      /FLEET_PAUSED|paused/i,
    );
    toggleFleetPause(db, { paused: false, reason: 'Resume', actor: 'operator' });

    // 5. Fix #4: Memory idempotent self-supersede & zero read-path disk writes + de-noisy self-evolution fingerprint
    const memDir = path.join(tmpDir, 'mem');
    writeMemoryNote(db, { project: 'proj', slug: 'arch-v7', title: 'V7', content: 'Initial', memoryDir: memDir });
    const updatedNote = writeMemoryNote(db, {
      project: 'proj',
      slug: 'arch-v7',
      supersedesSlug: 'arch-v7',
      title: 'V7 Updated',
      content: 'Revised cleanly without self-supersede crash',
      memoryDir: memDir,
    });
    assert.equal(updatedNote.slug, 'arch-v7');
    const memHits = searchMemoryNotes(db, { query: 'Revised cleanly', project: 'proj' });
    assert.equal(memHits.length, 1);

    recordImprovementItem(db, {
      source: 'telemetry_analyzer',
      category: 'tool_ux',
      severity: 'high',
      component: 'collab_evidence',
      title: 'MCP client antigravity-client hit 20 tool error(s)',
      evidenceSummary: 'mcp_errors=20/256, last_tool=collab_evidence',
    });
    recordImprovementItem(db, {
      source: 'telemetry_analyzer',
      category: 'tool_ux',
      severity: 'high',
      component: 'collab_evidence',
      title: 'MCP client antigravity-client hit 21 tool error(s)',
      evidenceSummary: 'mcp_errors=21/266, last_tool=collab_evidence',
    });
    const impList = listImprovementItems(db, { status: 'open' });
    assert.equal(impList.length, 1, 'Volatile error counters must normalize to one root-cause improvement item');
    assert.equal(impList[0].occurrences, 2);

    // 6. AST / Entity Semistructured 3-Way Merge resolves concurrent imports & functions cleanly
    const baseCode = `import { a } from './a.mjs';\n\nexport function baseFn() {\n  return a();\n}\n`;
    const oursCode = `import { a } from './a.mjs';\nimport { b } from './b.mjs';\n\nexport function baseFn() {\n  return a();\n}\n\nexport function oursFn() {\n  return b();\n}\n`;
    const theirsCode = `import { a } from './a.mjs';\nimport { c } from './c.mjs';\n\nexport function baseFn() {\n  return a();\n}\n\nexport function theirsFn() {\n  return c();\n}\n`;
    const astMerged = callCapabilitySync('semantic-merge:three-way', {
      base_text: baseCode,
      ours_text: oursCode,
      theirs_text: theirsCode,
      file_path: 'src/sample.mjs',
    });
    assert.equal(astMerged.clean, true);
    assert.match(astMerged.merged_text, /import \{ b \} from '\.\/b\.mjs'/);
    assert.match(astMerged.merged_text, /import \{ c \} from '\.\/c\.mjs'/);
    assert.match(astMerged.merged_text, /export function oursFn/);
    assert.match(astMerged.merged_text, /export function theirsFn/);

    // 7. Dual-Graph >40 KiB scanning + TS './foo.js' -> 'foo.ts' resolution
    const bigProj = path.join(tmpDir, 'big-proj');
    fs.mkdirSync(path.join(bigProj, 'src'), { recursive: true });
    const padding = '// pad line to exceed 45KB boundary\n'.repeat(1400);
    fs.writeFileSync(path.join(bigProj, 'src', 'schema.ts'), `${padding}\nCREATE TABLE late_offset_table (id TEXT PRIMARY KEY);\nexport const LATE_SYM = 1;\n`);
    fs.writeFileSync(path.join(bigProj, 'src', 'service.ts'), `import { LATE_SYM } from './schema.js';\nexport function useSym() { return LATE_SYM; }\n`);
    const scanRes = scanProjectAssets(db, { projectDir: bigProj, project: 'big-proj', workspaceRoot: tmpDir });
    assert.ok(scanRes.assets_upserted >= 3);
    const bigGraph = listAssets(db, { project: 'big-proj' });
    assert.ok(bigGraph.assets.some((a) => a.kind === 'table' && a.name === 'late_offset_table'), 'Tables beyond 40 KiB offset must be indexed');
    assert.ok(bigGraph.edges.some((e) => e.relation === 'depends_on'), 'TypeScript ESM ./schema.js import must resolve to src/schema.ts');

    // 8. Diff Guards + Mutation Gate Oracle Audit (per-file counter reset, node:test { skip: true }, tautological expect(true).toBe(true), SUT self-mock)
    const gamingDiff = [
      'diff --git a/test/gaming.test.mjs b/test/gaming.test.mjs',
      '--- a/test/gaming.test.mjs',
      '+++ b/test/gaming.test.mjs',
      '@@ -1,4 +1,6 @@',
      '-  assert.equal(computeTax(100), 15);',
      '-  assert.equal(computeTax(200), 30);',
      "+test('skipped check', { skip: true }, () => {",
      '+  expect(true).toBe(true);',
      '+  vi.spyOn(taxMod, "computeTax").mockReturnValue(15);',
      '+});',
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -1 +1,2 @@',
      '+Updated docs',
    ].join('\n');
    const tamper = scanDiffForTestTampering(gamingDiff, { modifiedSymbols: ['computeTax'] });
    assert.equal(tamper.tampered, true);
    assert.equal(tamper.findings.every((f) => f.file === 'test/gaming.test.mjs'), true, 'Must never misattribute assertion drop to trailing README.md');
    assert.ok(tamper.findings.some((f) => f.kind === 'skipped_test_added'));
    assert.ok(tamper.findings.some((f) => f.kind === 'tautological_assertion'));
    assert.ok(tamper.findings.some((f) => f.kind === 'sut_self_mock'));

    // 9. Multi-Label Router: "Design a responsive login UI component for user auth" -> frontend_ui primary, not hijacked by first-match auth!
    const intent = classifyTaskIntent('Design a responsive CSS login UI component layout and theme animation for user auth');
    assert.equal(intent.category, 'frontend_ui');
    assert.ok(Array.isArray(intent.secondary_categories) && intent.secondary_categories.includes('security_audit'));

    // 10. Frozen 6-Tool `micro` MCP Profile alongside preserved 16/36/57 profiles
    assert.equal(TOOLS.length, 57);
    const microTools = getToolsForProfile('micro');
    assert.equal(microTools.length, 6);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Adversarial Hardening #4: P0/P1/P2/P3 Security & Detachability Remediations (DSH Cross-Family Audit)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-adv-'));
  const db = openHubDb(':memory:');
  bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

  try {
    // 1. P0-1 + P3: MCP server_id="pack" blocks arbitrary git/canary/audit mutations & recursive self-calls
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'pack',
        tool_name: 'git-plumbing:exec-async',
        arguments: { repo_dir: tmpDir, args: ['status'] },
      }),
      /MCP_PACK_CAPABILITY_FORBIDDEN/,
    );
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'pack',
        tool_name: 'canary-upgrader:safe-restore',
        arguments: { target_db_path: path.join(tmpDir, 'a.db'), snapshot_path: path.join(tmpDir, 'b.db') },
      }),
      /MCP_PACK_CAPABILITY_FORBIDDEN/,
    );
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'pack',
        tool_name: 'audit-ledger:append',
        arguments: { actor: 'spoofed', payload: { admin: true } },
      }),
      /MCP_PACK_CAPABILITY_FORBIDDEN/,
    );
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'collab-hub',
        tool_name: 'collab_mcp_call_tool',
        arguments: { server_id: 'collab-hub', tool_name: 'collab_cockpit' },
      }),
      /MCP_META_RECURSION_BLOCKED/,
    );
    const safePackCall = await handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'pack',
      tool_name: 'review-lens:slice-diff',
      arguments: { unified_diff: 'diff --git a/SPEC.md b/SPEC.md\n--- a/SPEC.md\n+++ b/SPEC.md\n@@ -1 +1,2 @@\n+ok\n' },
    });
    assert.equal(safePackCall.ok, true);

    // 2. P0-2 + P2-7: Canary Upgrader validates snapshot BEFORE touching target/sidecars + blocks non-additive SQL
    const bizDbPath = path.join(tmpDir, 'business.db');
    const bizDb = openHubDb(bizDbPath);
    bizDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('important', 'intact_data', new Date().toISOString());
    bizDb.close();
    fs.writeFileSync(`${bizDbPath}-wal`, Buffer.from('precious-wal-bytes'));
    const victimTxt = path.join(tmpDir, 'victim.db');
    fs.writeFileSync(victimTxt, 'not a sqlite database at all');
    const jsonVictim = path.join(tmpDir, 'business.json');
    fs.writeFileSync(jsonVictim, '{"keep":true}\n');

    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', {
        target_db_path: jsonVictim,
        snapshot_path: bizDbPath,
      }),
      /INVALID_DB_EXTENSION/,
    );

    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', {
        target_db_path: bizDbPath,
        snapshot_path: victimTxt,
      }),
      /INVALID_SQLITE_SNAPSHOT/,
    );
    assert.equal(fs.existsSync(`${bizDbPath}-wal`), true, 'Target -wal MUST NOT be deleted when snapshot validation fails');
    const reopenedBiz = openHubDb(bizDbPath);
    assert.equal(reopenedBiz.prepare('SELECT value FROM hub_meta WHERE key = ?').get('important')?.value, 'intact_data');
    reopenedBiz.close();

    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', {
        target_db_path: bizDbPath,
        snapshot_path: victimTxt,
        allowed_roots: [path.join(tmpDir, 'other-jail')],
      }),
      /CANARY_PATH_OUTSIDE_JAIL/,
    );
    assert.throws(
      () => callCapabilitySync('canary-upgrader:migrate-pack', {
        db,
        migrations: [{ pack_id: 'bad', version: 1, up_sql: 'DELETE FROM hub_meta;', down_sql: '' }],
      }),
      /Expand\/Contract violation/,
    );
    assert.throws(
      () => callCapabilitySync('canary-upgrader:migrate-pack', {
        db,
        migrations: [{ pack_id: 'bad2', version: 1, up_sql: "ATTACH ':memory:' AS evil;", down_sql: '' }],
      }),
      /Forbidden SQL statement/,
    );

    // 3. P1-1 + P1-2 + P2-9: Live file overrides re-boot active capabilities + detached verify stays green
    const fakeApp = path.join(tmpDir, 'fake-app');
    assert.throws(
      () => setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, moduleId: 'nonexistent-pack', enabled: false }),
      /Unknown module_id/,
    );
    assert.throws(
      () => setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, slotName: 'vcs_backend', provider: 'bogus-vcs' }),
      /Invalid provider/,
    );
    setLocalModuleOverride({ appRoot: fakeApp, repoRoot: REPO_ROOT, moduleId: 'audit-ledger', enabled: false });
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: fakeApp, db });
    assert.equal(isCapabilityActive('audit-ledger:append'), false, 'File override must immediately deactivate capability');

    const prevDisableEnv = process.env.COLLAB_HUB_DISABLE_MODULES;
    const prevAppEnv = process.env.COLLAB_HUB_APP_ROOT;
    const prevExitCode = process.exitCode;
    const capturedLogs = [];
    const origLog = console.log;
    let detachedVerify = null;
    try {
      process.env.COLLAB_HUB_APP_ROOT = fakeApp;
      process.env.COLLAB_HUB_DISABLE_MODULES = 'review-lens,doctor-dst';
      console.log = (...a) => capturedLogs.push(a.join(' '));
      await runModuleCli(['verify']);
      detachedVerify = JSON.parse(capturedLogs.join('\n'));
    } finally {
      console.log = origLog;
      process.exitCode = prevExitCode;
      if (prevDisableEnv === undefined) delete process.env.COLLAB_HUB_DISABLE_MODULES;
      else process.env.COLLAB_HUB_DISABLE_MODULES = prevDisableEnv;
      if (prevAppEnv === undefined) delete process.env.COLLAB_HUB_APP_ROOT;
      else process.env.COLLAB_HUB_APP_ROOT = prevAppEnv;
    }
    assert.equal(detachedVerify.ok, true, 'Disabling governance packs MUST NOT trigger false-positive red alerts');
    assert.ok(detachedVerify.detached_packs.includes('review-lens'));
    assert.ok(detachedVerify.detached_packs.includes('doctor-dst'));

    // Restore clean boot state
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

    // 4. P1-3: SQLite default-DENY withPackTableGuard blocks CREATE/DROP/ATTACH/PRAGMA/unowned tables
    db.exec('CREATE TABLE owned_t (id TEXT PRIMARY KEY);');
    withPackTableGuard(db, { packId: 'test-pack', ownedTables: ['owned_t'], readGrants: [] }, () => {
      db.prepare('INSERT INTO owned_t (id) VALUES (?)').run('row_1');
      assert.throws(() => db.exec('CREATE TABLE evil_new (x TEXT);'), /not authorized/i);
      assert.throws(() => db.exec('DROP TABLE owned_t;'), /not authorized/i);
      assert.throws(() => db.exec(`ATTACH '${path.join(tmpDir, 'evil.db').replaceAll("'", "''")}' AS x;`), /not authorized/i);
      assert.throws(() => db.exec('PRAGMA writable_schema = ON;'), /not authorized/i);
      assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i);
    });
    assert.equal(fs.existsSync(path.join(tmpDir, 'evil.db')), false);

    // 5. P1-4: Audit Ledger signs redacted_json & pub_key_der_hex and detects trigger drop + payload tampering
    const audDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db: audDb, env: {} });
    const emptyVerify = callCapabilitySync('audit-ledger:verify', { db: audDb });
    assert.equal(emptyVerify.ok, true);
    assert.equal(
      audDb.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_audit_ledger'").get(),
      undefined,
    );
    callCapabilitySync('audit-ledger:append', {
      db: audDb,
      actor: 'alice',
      payload: { verdict: 'allow', amount: 10 },
    });
    audDb.exec('DROP TRIGGER trg_p_audit_no_update;');
    audDb.exec(`UPDATE p_audit_ledger SET redacted_json = '{"amount":999999,"verdict":"allow"}' WHERE seq = 1;`);
    const tamperedAudit = callCapabilitySync('audit-ledger:verify', { db: audDb });
    assert.equal(tamperedAudit.ok, false);
    assert.ok(tamperedAudit.failures.some((f) => f.reason === 'immutability_trigger_missing'));
    assert.ok(tamperedAudit.failures.some((f) => f.reason === 'redacted_json_tampered'));
    assert.ok(tamperedAudit.failures.some((f) => f.reason === 'entry_hash_tampered'));
    audDb.close();

    // 6. P1-5, P1-6, P2-1..P2-5, P2-8: Core decoupling, sticky bridge, regex state, __proto__ JSON merge, SPDX & DST fault sensitivity
    const fit = callCapabilitySync('review-lens:check-fitness', { repo_root: REPO_ROOT });
    assert.equal(fit.core_hard_pack_imports.length, 0, 'Core src/*.mjs must have 0 hard imports into src/packs/*');

    clearAllCapabilities();
    assert.equal(isCapabilityActive('self-evolution:record-item'), true, 'Sticky kernel bridge must survive clearAllCapabilities');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
    assert.equal(isCapabilityActive('self-evolution:record-item'), false, 'self-evolution must be detachable via env');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

    const fitRepo = path.join(tmpDir, 'fit-poc');
    fs.mkdirSync(path.join(fitRepo, 'src', 'packs', 'pack-a'), { recursive: true });
    fs.mkdirSync(path.join(fitRepo, 'src', 'packs', 'pack-b'), { recursive: true });
    fs.writeFileSync(path.join(fitRepo, 'src', 'packs', 'pack-a', 'index.mjs'), "const s = 'a\u00b7b';\nconst m = await import('../../packs/pack-b/index.mjs');\nexport { s, m };\n");
    fs.writeFileSync(path.join(fitRepo, 'src', 'packs', 'pack-b', 'index.mjs'), "const t = '\u00b7x';\nexport { t };\n");
    const fitRes = callCapabilitySync('review-lens:check-fitness', { repo_root: fitRepo });
    assert.equal(fitRes.middle_dot_files.length, 2, 'Both files with U+00B7 must be flagged without /g lastIndex state loss');
    assert.equal(fitRes.cross_pack_imports.length, 1, 'Dynamic ../../packs/pack-b import must be caught');

    const protoMerge = callCapabilitySync('semantic-merge:three-way', {
      base_text: '{"a":1}\n',
      ours_text: '{"a":1,"__proto__":{"role":"user"}}\n',
      theirs_text: '{"a":1,"b":2}\n',
      file_path: 'config.json',
    });
    assert.equal(protoMerge.clean, true);
    assert.match(protoMerge.merged_text, /"__proto__":/);
    assert.equal(({}).role, undefined, 'Object.prototype must NEVER be polluted');

    assert.throws(
      () => validateModuleManifest({
        schema_version: 'collabhub-modules/v1',
        license_policy: { allowed_spdx: ['MIT'] },
        capability_slots: {},
        modules: [{
          id: 'bad-lic',
          entrypoint: 'src/packs/bad/index.mjs',
          verify_cmd: 'x',
          rollback_cmd: 'x',
          kill_switch: {},
          upstream: { license: 'MPL-2.0' },
        }],
      }, { repoRoot: REPO_ROOT }),
      /not in license_policy\.allowed_spdx/,
    );
    assert.throws(
      () => validateModuleManifest({
        schema_version: 'collabhub-modules/v1',
        license_policy: { allowed_spdx: ['MIT'] },
        capability_slots: {},
        modules: [{
          id: 'escape-path',
          entrypoint: '../../etc/passwd',
          verify_cmd: 'x',
          rollback_cmd: 'x',
          kill_switch: {},
          upstream: { license: 'MIT' },
        }],
      }, { repoRoot: REPO_ROOT }),
      /parent traversal/,
    );
    assert.throws(
      () => validateModuleManifest({
        schema_version: 'collabhub-modules/v1',
        license_policy: { allowed_spdx: [] },
        capability_slots: {},
        modules: [{
          id: 'empty-spdx',
          entrypoint: 'src/packs/audit-ledger/index.mjs',
          verify_cmd: 'x',
          rollback_cmd: 'x',
          kill_switch: {},
          upstream: { license: 'MIT' },
        }],
      }, { repoRoot: REPO_ROOT }),
      /allowed_spdx must be a non-empty array/,
    );

    const dstFaultA = callCapabilitySync('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'double_spend' });
    const dstFaultB = callCapabilitySync('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'ledger_drift' });
    const dstFaultC = callCapabilitySync('doctor-dst:run-sim', { seed: 42, steps: 15, inject_fault: 'stale_lease' });
    assert.equal(dstFaultA.ok, false);
    assert.equal(dstFaultB.ok, false);
    assert.equal(dstFaultC.ok, false, 'stale_lease fault MUST deterministically fail invariants at seed=42, steps=15');
    assert.ok(dstFaultC.invariant_violations.some((v) => v.invariant === 'expired_lease_lingering'));

    // 7. Round-2 Hardening: MCP self-proxy profile/operator gate, nested analyzeSqlQueries authorizer token, audit table drop & duplex-mux steer
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'collab-hub',
        tool_name: 'collab_worktree_create',
        arguments: { task_id: 't_bypass', member: 'codex', repo_dir: REPO_ROOT },
      }, { fromMcpProtocol: true, profile: 'micro', allowOperatorMutations: false }),
      /TOOL_NOT_ALLOWED_IN_PROFILE|OPERATOR_AUTHORITY_REQUIRED/,
    );
    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'collab-hub',
        tool_name: 'collab_worktree_create',
        arguments: { task_id: 't_bypass2', member: 'codex', repo_dir: REPO_ROOT },
      }, { fromMcpProtocol: true, profile: 'full', allowOperatorMutations: false }),
      /OPERATOR_AUTHORITY_REQUIRED/,
    );

    withPackTableGuard(db, { packId: 'nested-test', ownedTables: ['owned_t'], readGrants: [] }, () => {
      const nestedSql = analyzeSqlQueries(db, [{ id: 'q_unauth', sql: 'SELECT * FROM hub_meta' }]);
      assert.equal(nestedSql.ok, false);
      assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i, 'Outer guard MUST stay intact after nested analyzer error');
    });

    const dropAudDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db: dropAudDb, env: {} });
    callCapabilitySync('audit-ledger:append', { db: dropAudDb, actor: 'ops', payload: { x: 1 } });
    dropAudDb.exec('DROP TABLE p_audit_ledger;');
    const droppedVerify = callCapabilitySync('audit-ledger:verify', { db: dropAudDb });
    assert.equal(droppedVerify.ok, false);
    assert.ok(droppedVerify.failures.some((f) => f.reason === 'audit_ledger_table_dropped'));
    dropAudDb.close();

    const steerNoStdin = await callCapability('duplex-mux:steer', { db, task_id: 't_steer_1' });
    assert.equal(steerNoStdin.ok, false);
    assert.equal(steerNoStdin.reason, 'no_writable_stdin');

    // 8. Codex Deep Security PoCs: comment-in-string SQLi migration bypass, PRAGMA mutation in analyzeSqlQueries, and self-signed audit key-swap forgery
    const migDb = openHubDb(':memory:');
    migDb.exec('CREATE TABLE victim_tbl (x INTEGER); INSERT INTO victim_tbl VALUES (42);');
    const sneakySql = "CREATE TABLE harmless AS SELECT '/*'; DELETE FROM victim_tbl; CREATE TABLE harmless2 AS SELECT '*/';";
    assert.throws(
      () => callCapabilitySync('canary-upgrader:migrate-pack', {
        db: migDb,
        migrations: [{ pack_id: 'sneaky', version: 1, up_sql: sneakySql, down_sql: '' }],
      }),
      /not authorized|Expand\/Contract/i,
    );
    assert.equal(migDb.prepare('SELECT COUNT(*) AS n FROM victim_tbl').get().n, 1, 'C-level SQLite authorizer must prevent DELETE hidden inside string-comment delimiters');
    migDb.close();

    const pragmaDb = openHubDb(':memory:');
    const fkBefore = pragmaDb.prepare('PRAGMA foreign_keys').get().foreign_keys;
    const pragmaRes = withPackTableGuard(pragmaDb, { packId: 'x', ownedTables: [] }, () => (
      analyzeSqlQueries(pragmaDb, [{ id: 'p_fk', sql: 'PRAGMA foreign_keys = OFF' }])
    ));
    assert.equal(pragmaRes.ok, false);
    assert.equal(pragmaDb.prepare('PRAGMA foreign_keys').get().foreign_keys, fkBefore, 'analyzeSqlQueries MUST NOT allow PRAGMA state mutation');
    pragmaDb.close();

    const forgeDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db: forgeDb, env: {} });
    callCapabilitySync('audit-ledger:append', { db: forgeDb, actor: 'operator', payload: { approved: false } });
    const rogueKeys = crypto.generateKeyPairSync('ed25519');
    const roguePub = rogueKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
    const rogueFp = crypto.createHash('sha256').update(roguePub).digest('hex').slice(0, 24);
    forgeDb.exec('DROP TRIGGER trg_p_audit_no_update;');
    forgeDb.prepare('UPDATE p_audit_ledger SET pub_key_der_hex = ?, actor_key_fp = ? WHERE seq = 1').run(roguePub, rogueFp);
    forgeDb.exec("CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    const forgedRes = callCapabilitySync('audit-ledger:verify', { db: forgeDb });
    assert.equal(forgedRes.ok, false);
    assert.ok(forgedRes.failures.some((f) => f.reason === 'untrusted_signing_key'));
    assert.ok(forgedRes.failures.some((f) => f.reason === 'immutability_trigger_missing'));
    forgeDb.close();
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Codex 0.173.0 Adversarial Regression Matrix #5: All 15 P1, 18 P2, and P3 Invariants Verified', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-codex-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');

  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1 #13 + Wave C6 P2-10: All 45/45 declared capabilities live (42 packs + 3 self-evolution bridge)
    const capCheck = verifyDeclaredCapabilities({ repoRoot: REPO_ROOT, appRoot, env: {} });
    assert.equal(capCheck.ok, true);
    assert.equal(capCheck.declared_enabled_count, 45);
    assert.equal(capCheck.registered_enabled_count, 45);

    const sampleProj = path.join(tmpDir, 'sample-proj');
    fs.mkdirSync(path.join(sampleProj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(sampleProj, 'src', 'a.mjs'), "import { b } from './b.mjs';\nexport const a = b + 1;\n");
    fs.writeFileSync(path.join(sampleProj, 'src', 'b.mjs'), 'export const b = 42;\n');
    // Also verify P2 #15: JS file with `import foo` does not trigger Python extractor false edge!
    fs.writeFileSync(path.join(sampleProj, 'src', 'c.mjs'), "import foo from 'pkg-x';\nexport const c = foo;\n");
    fs.writeFileSync(path.join(sampleProj, 'src', 'foo.mjs'), 'export const decoy = true;\n');
    scanProjectAssets(db, { projectDir: sampleProj, project: 'sample-proj', workspaceRoot: tmpDir, maxFiles: 50 });
    const br = callCapabilitySync('code-graph:blast-radius', {
      db,
      project: 'sample-proj',
      target_files: ['src/b.mjs'],
    });
    assert.equal(br.ok, true);
    assert.equal(br.matched_seeds, 1);
    assert.ok(br.impacted_files.some((f) => f.file.endsWith('src/a.mjs')));
    const brDecoy = callCapabilitySync('code-graph:blast-radius', {
      db,
      project: 'sample-proj',
      target_files: ['src/foo.mjs'],
    });
    assert.equal(brDecoy.impacted_files.some((f) => f.file.endsWith('src/c.mjs')), false, 'JS file must not produce false Python import edge');

    // 2. P1 #1 & #2: Post-restore cleanup error MUST NOT destroy verified target DB; non-standalone WAL snapshot rejected
    const liveDbPath = path.join(tmpDir, 'restore-target.db');
    const snapDbPath = path.join(tmpDir, 'restore-snap.db');
    const liveDb = openHubDb(liveDbPath);
    liveDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('state', 'good_snap', new Date().toISOString());
    const can = callCapabilitySync('canary-upgrader:shadow-canary', {
      source_db: liveDb,
      snapshot_path: snapDbPath,
      migrations: [],
    });
    assert.equal(can.ok, true);
    liveDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('mutated', 'state');
    liveDb.close();
    fs.writeFileSync(`${liveDbPath}-wal`, Buffer.from('stale-wal'));

    // Reject non-standalone snapshot with non-empty -wal sibling
    fs.writeFileSync(`${snapDbPath}-wal`, Buffer.from('uncheckpointed-wal-frames'));
    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: liveDbPath, snapshot_path: snapDbPath }),
      /SNAPSHOT_NOT_STANDALONE_WAL_PRESENT/,
    );
    fs.unlinkSync(`${snapDbPath}-wal`);

    // Active writer holding exclusive lock must fail with TARGET_DB_BUSY_QUIESCE_REQUIRED before renaming
    const busyConn = openHubDb(liveDbPath);
    busyConn.exec('BEGIN IMMEDIATE;');
    try {
      assert.throws(
        () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: liveDbPath, snapshot_path: snapDbPath }),
        /TARGET_DB_BUSY_QUIESCE_REQUIRED/,
      );
    } finally {
      busyConn.exec('ROLLBACK;');
      busyConn.close();
    }

    // Simulate unlink failure during Phase 3 cleanup AFTER main .bak unlink succeeds -> replacement DB MUST survive!
    let cleanupUnlinks = 0;
    const unlinkMock = t.mock.method(fs, 'unlinkSync', (p) => {
      const sp = String(p);
      if (sp.includes('.bak.') || sp.includes('.restore-journal.')) {
        cleanupUnlinks += 1;
        if (cleanupUnlinks === 2) {
          const e = new Error('EPERM simulated post-cutover cleanup failure');
          e.code = 'EPERM';
          throw e;
        }
      }
      return fs.rmSync(p, { force: true });
    });
    try {
      const rest = callCapabilitySync('canary-upgrader:safe-restore', {
        target_db_path: liveDbPath,
        snapshot_path: snapDbPath,
      });
      assert.equal(rest.published, true);
      assert.equal(rest.durability, 'unconfirmed');
      assert.ok(rest.cleanup_warnings.length >= 1, 'Cleanup failure must be reported as resumable warning, not rollback');
      assert.equal(fs.existsSync(liveDbPath), true, 'Verified replacement DB MUST NOT be deleted when backup cleanup fails');
    } finally {
      unlinkMock.mock.restore();
    }
    const checkRestored = openHubDb(liveDbPath);
    assert.equal(checkRestored.prepare('SELECT value FROM hub_meta WHERE key = ?').get('state').value, 'good_snap');
    checkRestored.close();

    // 3. P1 #3 & #4 & P2 #4 & #5: Fail-closed authorizer, nested authorizer composition, additive ALTER TABLE, blocked COMMIT in migration
    assert.throws(() => withPackTableGuard({ prepare: () => {} }, { packId: 'no-auth' }, () => 1), /SQLITE_AUTHORIZER_UNAVAILABLE/);
    assert.throws(() => withMigrationSqlAuthorizer({ exec: () => {} }, {}, () => 1), /SQLITE_AUTHORIZER_UNAVAILABLE/);
    assert.equal(analyzeSqlQueries({ prepare: () => {} }, [{ id: 'q', sql: 'SELECT 1' }]).ok, false);

    // Nested composition: outer guard DENY on hub_meta must remain effective inside inner guard
    withPackTableGuard(db, { packId: 'outer', ownedTables: [], readGrants: [] }, () => {
      withPackTableGuard(db, { packId: 'inner', ownedTables: [], readGrants: ['hub_meta'] }, () => {
        assert.throws(() => db.prepare('SELECT * FROM hub_meta').all(), /not authorized|prohibited/i);
      });
    });

    const addMigDb = openHubDb(':memory:');
    const mRes = callCapabilitySync('canary-upgrader:migrate-pack', {
      db: addMigDb,
      migrations: [
        { pack_id: 'p_add', version: 1, up_sql: 'CREATE TABLE p_add_t (id TEXT PRIMARY KEY);', down_sql: '' },
        { pack_id: 'p_add', version: 2, up_sql: 'ALTER TABLE p_add_t ADD COLUMN note TEXT;', down_sql: '' },
      ],
    });
    assert.equal(mRes.ok, true);
    assert.equal(mRes.applied_count, 2, 'Additive ALTER TABLE ADD COLUMN must be allowed by both linter and authorizer');
    assert.throws(
      () => callCapabilitySync('canary-upgrader:migrate-pack', {
        db: addMigDb,
        migrations: [{ pack_id: 'p_tx', version: 1, up_sql: 'CREATE TABLE p_tx_t (id INT); COMMIT;', down_sql: '' }],
      }),
      /Forbidden SQL statement|not authorized/i,
    );
    addMigDb.close();

    // 4. P1 #5, #6, #7: Emoji surrogate-pair truncation, read-only verify never creates key file, append refuses concealed drop & lost key & WHEN trigger
    const audApp = path.join(tmpDir, 'aud-app');
    const keyFile = path.join(audApp, 'data', 'status', 'audit-signing-key.json');
    const audDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: audApp, db: audDb, env: {} });
    // Read-only verify on fresh DB creates zero key file
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: audDb }).ok, true);
    assert.equal(fs.existsSync(keyFile), false, 'Read-only verify must NEVER create audit-signing-key.json');

    // Append payload with emoji crossing UTF-16 index 4096 boundary -> MUST verify cleanly!
    const emojiStr = 'a'.repeat(4080) + '🚀'.repeat(20);
    const appEmoji = callCapabilitySync('audit-ledger:append', {
      db: audDb,
      actor: 'tester',
      payload: { msg: emojiStr },
    });
    assert.equal(appEmoji.ok, true);
    assert.equal(fs.existsSync(keyFile), true);
    const verEmoji = callCapabilitySync('audit-ledger:verify', { db: audDb });
    assert.equal(verEmoji.ok, true, `Emoji boundary payload must verify cleanly, got: ${JSON.stringify(verEmoji.failures)}`);

    // Conditional WHEN trigger bypass must fail BOTH verify AND append
    audDb.exec('DROP TRIGGER trg_p_audit_no_update;');
    audDb.exec("CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger WHEN 0 BEGIN SELECT RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE'); END;");
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: audDb }).ok, false);
    assert.throws(
      () => callCapabilitySync('audit-ledger:append', { db: audDb, actor: 'tester', payload: { x: 2 } }),
      /AUDIT_LEDGER_TAMPERED/,
    );

    // Dropping table then attempting append MUST throw instead of concealing drop
    audDb.exec('DROP TABLE p_audit_ledger;');
    assert.throws(
      () => callCapabilitySync('audit-ledger:append', { db: audDb, actor: 'tester', payload: { x: 3 } }),
      /AUDIT_LEDGER_TAMPERED/,
    );
    audDb.close();

    // Deleting key file on an initialized ledger: verify fails WITHOUT recreating key, append fails with AUDIT_SIGNING_KEY_LOST
    const audDb2 = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: audApp, db: audDb2, env: {} });
    callCapabilitySync('audit-ledger:append', { db: audDb2, actor: 'ops', payload: { k: 1 } });
    fs.unlinkSync(keyFile);
    const verMissingKey = callCapabilitySync('audit-ledger:verify', { db: audDb2 });
    assert.equal(verMissingKey.ok, false);
    assert.equal(fs.existsSync(keyFile), false, 'Verify on initialized ledger with missing key must NEVER regenerate key');
    assert.throws(
      () => callCapabilitySync('audit-ledger:append', { db: audDb2, actor: 'ops', payload: { k: 2 } }),
      /AUDIT_SIGNING_KEY_LOST/,
    );
    assert.equal(fs.existsSync(keyFile), false);
    audDb2.close();

    // Restore normal appRoot
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 5. P1 #8 & #9: HTTP MCP micro profile clamping + non-nested core/micro intersection + action-aware self-proxy gate
    const microCap = resolveEffectiveMcpScope({ serverMaxProfile: 'micro', reqProfile: 'full' });
    assert.equal(getToolsForProfile(microCap.profile, microCap.allowlist).length, 6);
    const coreVsMicro = resolveEffectiveMcpScope({ serverMaxProfile: 'core', reqProfile: 'micro' });
    const coreVsMicroNames = getToolsForProfile(coreVsMicro.profile, coreVsMicro.allowlist).map((x) => x.name);
    assert.equal(coreVsMicroNames.includes('collab_mcp_call_tool'), false, 'core server cap + ?profile=micro MUST NOT expose collab_mcp_call_tool');
    assert.equal(isMutatingToolCall('collab_worktree_comments', { action: 'dispatch_rework' }), true);
    assert.equal(isMutatingToolCall('collab_merge_queue', { action: 'process' }), true);
    assert.equal(isMutatingToolCall('collab_room', { action: 'promote' }), true);
    assert.equal(isMutatingToolCall('collab_skills_hub', { action: 'guide' }), false);
    assert.equal(isMutatingToolCall('collab_mcp_hub', { action: 'snapshot' }), false);

    await assert.rejects(
      () => handleToolCall(db, 'collab_mcp_call_tool', {
        server_id: 'collab-hub',
        tool_name: 'collab_merge_queue',
        arguments: { action: 'process', confirmed: true },
      }, { fromMcpProtocol: true, profile: 'full', allowOperatorMutations: false }),
      /OPERATOR_AUTHORITY_REQUIRED/,
    );

    // 6. P1 #10: Slot swap to noop actually stops worktree creation & merge-queue validation
    const prevVcsSlot = process.env.COLLAB_SLOT_VCS_BACKEND;
    const prevMergeSlot = process.env.COLLAB_SLOT_MERGE_DRIVER;
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    try {
      process.env.COLLAB_SLOT_VCS_BACKEND = 'noop';
      assert.throws(
        () => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_noop', member: 'codex', workspaceRoot: path.dirname(REPO_ROOT) }),
        /VCS_BACKEND_NOOP/,
      );
      process.env.COLLAB_SLOT_MERGE_DRIVER = 'noop';
      assert.equal(validateMergeQueue(db).skipped, true);
      assert.equal(speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD').skipped, true);
    } finally {
      if (prevVcsSlot === undefined) delete process.env.COLLAB_SLOT_VCS_BACKEND;
      else process.env.COLLAB_SLOT_VCS_BACKEND = prevVcsSlot;
      if (prevMergeSlot === undefined) delete process.env.COLLAB_SLOT_MERGE_DRIVER;
      else process.env.COLLAB_SLOT_MERGE_DRIVER = prevMergeSlot;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 7. P1 #11: Bare ensureKernelPacksBooted() retains canonical booted appRoot and never reactivates disabled packs
    const customApp = path.join(tmpDir, 'sticky-app');
    setLocalModuleOverride({ appRoot: customApp, repoRoot: REPO_ROOT, moduleId: 'semantic-merge', enabled: false });
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: customApp, db, env: {} });
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false);
    ensureKernelPacksBooted();
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false, 'Bare ensureKernelPacksBooted() MUST preserve booted appRoot overrides');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 8. P1 #14: Semantic merge orders top-level const declarations safely & rejects TDZ cycles
    const tdzClean = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'const b = 0;\n',
      ours_text: 'const b = a;\n',
      theirs_text: 'const a = 1;\n\nconst b = 0;\n',
      file_path: 'order.mjs',
    });
    assert.equal(tdzClean.clean, true);
    assert.ok(tdzClean.merged_text.indexOf('const a = 1;') < tdzClean.merged_text.indexOf('const b = a;'), 'const a must precede const b = a');
    const tdzCycle = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'const x = 0;\n',
      ours_text: 'const a = b;\n\nconst x = 0;\n',
      theirs_text: 'const b = a;\n\nconst x = 0;\n',
      file_path: 'cycle.mjs',
    });
    assert.equal(tdzCycle.clean, false, 'Mutual top-level TDZ cycle must fail as conflict');

    // 9. P1 #15: duplex-mux requires writable stdin and delivers JSON-RPC turn/steer atomically
    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, instruction, priority, status, created_at)
      VALUES ('st_1', 't_steer_live', 'focus on tests', 'normal', 'pending', ?)
    `).run(new Date().toISOString());
    const noSink = await callCapability('duplex-mux:steer', { db, task_id: 't_steer_live', live_stdin: null });
    assert.equal(noSink.ok, false);
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_1'").get().status, 'pending');
    const writtenFrames = [];
    const fakeStdin = { destroyed: false, writableEnded: false, write: (chunk) => { writtenFrames.push(chunk); return true; } };
    const delivered = await callCapability('duplex-mux:steer', { db, task_id: 't_steer_live', live_stdin: fakeStdin });
    assert.equal(delivered.ok, true);
    assert.equal(delivered.applied_count, 1);
    assert.equal(writtenFrames.length, 1);
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_1'").get().status, 'applied');

    // 10. P2 #6, #7, #8, #10, #11, #12, #13, #14, #17, #18: Pack archive, side-effect import, git-plumbing bus, temporal as_of, memory, self-evolution, ROI, JCS
    const sideEffViol = detectPackImportViolations(
      path.join(REPO_ROOT, 'src', 'packs', 'alpha', 'index.mjs'),
      "import '../beta/index.mjs';\nimport { x } from '../../db.mjs';\n",
      path.join(REPO_ROOT, 'src', 'packs'),
      'alpha',
    );
    assert.ok(sideEffViol.includes('beta'), 'Side-effect cross-pack import must be caught');
    assert.ok(sideEffViol.some((v) => v.startsWith('core-boundary:')), 'Pack importing core src/db.mjs must be caught');

    const bundleFile = path.join(tmpDir, 'tampered.chpack.json');
    packModulesBundle({ repoRoot: REPO_ROOT, outPath: bundleFile });
    const bDoc = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
    bDoc.entries[0].source = '// tampered embedded source\n';
    const { bundle_sha256: _old, ...bRest } = bDoc;
    bDoc.bundle_sha256 = crypto.createHash('sha256').update(jcsStringify(bRest)).digest('hex');
    fs.writeFileSync(bundleFile, JSON.stringify(bDoc));
    const bVer = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: bundleFile });
    assert.equal(bVer.ok, false);
    assert.ok(bVer.hash_mismatches.some((m) => m.error === 'embedded_source_sha_mismatch'));

    // git-plumbing capabilities via bus
    const gitExec = await callCapability('git-plumbing:exec-async', { repo_dir: REPO_ROOT, args: ['rev-parse', '--short', 'HEAD'] });
    assert.equal(gitExec.ok, true);
    assert.equal(gitExec.code, 0);
    assert.ok(gitExec.stdout_utf8.trim().length >= 7);
    const gitBlob = await callCapability('git-plumbing:batch-read', { repo_dir: REPO_ROOT, spec: 'HEAD:package.json' });
    assert.equal(gitBlob.ok, true);
    assert.match(gitBlob.text, /"collab-hub"/);

    // Bi-temporal historical as_of after supersession
    callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'hist', src_entity: 'hub', rel_type: 'uses', dst_entity: 'v6',
      fact_text: 'January release v6', valid_at: '2026-01-01T00:00:00.000Z',
    });
    callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'hist', src_entity: 'hub', rel_type: 'uses', dst_entity: 'v7',
      fact_text: 'February release v7', valid_at: '2026-02-01T00:00:00.000Z',
    });
    const janFact = callCapabilitySync('temporal-memory:query-rrf', {
      db, project_scope: 'hist', query: 'release', as_of: '2026-01-15T00:00:00.000Z',
    });
    assert.equal(janFact.results.length, 1);
    assert.equal(janFact.results[0].dst_entity, 'v6', 'January as_of must return January fact even after February supersession');

    // Memory idempotent update preserves supersedes_slug
    writeMemoryNote(db, { project: 'mem-lin', slug: 'old-n', title: 'Old', content: 'v1' });
    writeMemoryNote(db, { project: 'mem-lin', slug: 'new-n', title: 'New', content: 'v2', supersedesSlug: 'old-n' });
    writeMemoryNote(db, { project: 'mem-lin', slug: 'new-n', title: 'New updated', content: 'v2b' });
    assert.equal(
      db.prepare("SELECT supersedes_slug FROM memory_notes WHERE project = 'mem-lin' AND slug = 'new-n'").get().supersedes_slug,
      'old-n',
      'Idempotent same-slug update without supersedesSlug must preserve predecessor lineage',
    );

    // Deleted test file & detached skipped-test fallback in diff-guards
    const delDiff = [
      'diff --git a/test/auth.test.mjs b/test/auth.test.mjs',
      '--- a/test/auth.test.mjs',
      '+++ /dev/null',
      '-assert.equal(a, 1);',
      '-assert.equal(b, 2);',
    ].join('\n');
    assert.equal(scanDiffForTestTampering(delDiff).tampered, true);

    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'mutation-gate' } });
    const skipDiff = 'diff --git a/test/x.test.mjs b/test/x.test.mjs\n--- a/test/x.test.mjs\n+++ b/test/x.test.mjs\n+test.skip("bypass", () => {});\n';
    assert.equal(scanDiffForTestTampering(skipDiff).tampered, true, 'Detaching mutation-gate must keep baseline skipped-test detection');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // Legacy self-evolution fingerprint reconciliation + detached MCP record
    const legacyTitle = 'Legacy repeat failure';
    const legacyFp = crypto.createHash('sha256').update(`manual|reliability|core|${legacyTitle.toLowerCase()}`).digest('hex').slice(0, 24);
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
      VALUES ('imp_leg1', ?, 'manual', 'reliability', 'medium', '*', 'core', ?, 3, 'open', ?, ?)
    `).run(legacyFp, legacyTitle, nowIso, nowIso);
    const recLeg = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'core', title: legacyTitle });
    assert.equal(recLeg.item_id, 'imp_leg1');
    assert.equal(recLeg.occurrences, 4);

    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
    const detRec = await handleToolCall(db, 'collab_evolve', { action: 'record', title: 'Should not write while detached' });
    assert.equal(detRec.detached, true);
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // Real MCP tool completion records into perf-optimizer:token-roi
    const roiBefore = callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' }).turns;
    await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 91,
      method: 'tools/call',
      params: { name: 'collab_roster', arguments: {} },
    }, { profile: 'full' });
    const roiAfter = callCapabilitySync('perf-optimizer:token-roi', { db, action: 'summary' }).turns;
    assert.ok(roiAfter > roiBefore, 'Real MCP tool completion must populate perf-optimizer token ROI');

    // JCS strict signing-domain conformance: reject sparse arrays, BigInt, non-finite numbers, lone surrogates
    // eslint-disable-next-line no-sparse-arrays
    assert.throws(() => jcsStringify([1, , 3]), TypeError);
    assert.throws(() => jcsStringify({ x: 1n }), TypeError);
    assert.throws(() => jcsStringify({ x: Number.NaN }), TypeError);
    assert.throws(() => jcsStringify({ x: Number.POSITIVE_INFINITY }), TypeError);
    assert.throws(() => jcsStringify({ x: '\uD800' }), TypeError);

    // Bandit FinOps NaN budget bypass protection
    assert.throws(
      () => callCapabilitySync('bandit-finops:reserve-budget', { db, scope_id: 's1', cap_cents: 100, reserve_cents: 'abc' }),
      /finite positive number/,
    );
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Codex Pass-2 Adversarial Regression Matrix #6: All 12 P1, 14 P2, and 2 P3 Fixes Verified', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-pass2-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');

  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1 #5 & #6: Default-DENY self-proxy gate & invalid serverMaxProfile rejection
    assert.equal(isMutatingToolCall('collab_recipes', { action: 'save' }), true);
    assert.equal(isMutatingToolCall('collab_recipes', { action: 'list' }), false);
    assert.equal(isMutatingToolCall('collab_cooldown', { action: 'set' }), true);
    assert.equal(isMutatingToolCall('collab_worktree_verify', {}), true);
    assert.equal(isMutatingToolCall('collab_merge_queue', { action: 'validate' }), true);
    assert.equal(isMutatingToolCall('collab_merge_queue', { action: 'list' }), false);
    assert.equal(isMutatingToolCall('collab_unknown_future_tool', {}), true, 'Unclassified tool must default to mutating');
    assert.throws(
      () => resolveEffectiveMcpScope({ serverMaxProfile: 'mirco-typo', reqProfile: 'micro' }),
      /INVALID_MCP_SERVER_PROFILE/,
    );

    // 2. P1 #7: merge_driver=noop skips processMergeQueue without touching ready rows
    const prevMergeSlot = process.env.COLLAB_SLOT_MERGE_DRIVER;
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    try {
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT INTO merge_queue (task_id, repo_dir, branch_name, head_sha, base_ref, priority, status, verify_preset, created_at, updated_at)
        VALUES ('t_mq_noop', ?, 'collab/codex/t_mq_noop', 'deadbeef', 'main', 100, 'ready', 'auto', ?, ?)
      `).run(REPO_ROOT, nowIso, nowIso);
      process.env.COLLAB_SLOT_MERGE_DRIVER = 'noop';
      const mqRes = processMergeQueue(db, { confirmed: true });
      assert.equal(mqRes.skipped, true);
      assert.equal(mqRes.mode, 'skipped');
      assert.equal(db.prepare("SELECT status FROM merge_queue WHERE task_id = 't_mq_noop'").get().status, 'ready');
    } finally {
      if (prevMergeSlot === undefined) delete process.env.COLLAB_SLOT_MERGE_DRIVER;
      else process.env.COLLAB_SLOT_MERGE_DRIVER = prevMergeSlot;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 3. P1 #8: Explicit appRoot overrides env.COLLAB_HUB_APP_ROOT across bare ensureKernelPacksBooted()
    const explicitApp = path.join(tmpDir, 'explicit-app');
    const envApp = path.join(tmpDir, 'env-app');
    setLocalModuleOverride({ appRoot: explicitApp, repoRoot: REPO_ROOT, moduleId: 'semantic-merge', enabled: false });
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: explicitApp, db, env: { COLLAB_HUB_APP_ROOT: envApp } });
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false);
    ensureKernelPacksBooted();
    assert.equal(isCapabilityActive('semantic-merge:three-way'), false, 'Bare boot check must preserve explicit appRoot');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 4. P1 #9: Malformed global_pause ("", "null", "{}") fails closed in BOTH ifc-sandbox and executors
    const nowIso = new Date().toISOString();
    for (const badVal of ['', 'null', '{}', '{"paused":"yes"}']) {
      db.prepare("INSERT OR REPLACE INTO v6_governance_state (key, value_json, updated_at) VALUES ('global_pause', ?, ?)").run(badVal, nowIso);
      const ifcRes = callCapabilitySync('ifc-sandbox:evaluate-rule-of-two', { db });
      assert.equal(ifcRes.allowed, false, `ifc-sandbox must fail closed on global_pause=${JSON.stringify(badVal)}`);
      assert.equal(ifcRes.code, 'FLEET_PAUSE_STATE_CORRUPT');
      await assert.rejects(
        () => dispatchBackgroundTask(db, {
          taskId: 't_bad_pause', member: 'codex', role: 'researcher', projectDir: REPO_ROOT, title: 'x', prompt: 'y',
        }),
        /FLEET_PAUSE_STATE_CORRUPT/,
      );
    }
    db.prepare("DELETE FROM v6_governance_state WHERE key = 'global_pause'").run();

    // 5. P1 #10: Semantic merge catches eager template `${b}` and class static field TDZ conflicts, and cleanly orders compatible branches
    const tplConflict = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'const a = 0;\n',
      ours_text: 'const a = `${b}`;\n',
      theirs_text: 'const a = 0;\n\nconst b = 1;\n',
      file_path: 'tpl-conflict.mjs',
    });
    assert.equal(tplConflict.clean, false, 'Branch order a->b contradicting eager template TDZ b->a MUST conflict');

    const tplClean = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'const a = 0;\n',
      ours_text: 'const a = `${b}`;\n',
      theirs_text: 'const b = 1;\n\nconst a = 0;\n',
      file_path: 'tpl-clean.mjs',
    });
    assert.equal(tplClean.clean, true);
    assert.ok(tplClean.merged_text.indexOf('const b = 1;') < tplClean.merged_text.indexOf('const a = `${b}`;'));

    const clsConflict = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'class Foo { static x = 0; }\n',
      ours_text: 'class Foo { static x = b; }\n',
      theirs_text: 'class Foo { static x = 0; }\n\nconst b = 7;\n',
      file_path: 'cls-conflict.mjs',
    });
    assert.equal(clsConflict.clean, false, 'Class static field eager TDZ contradicting branch order MUST conflict');

    const clsClean = callCapabilitySync('semantic-merge:three-way', {
      base_text: 'class Foo { static x = 0; }\n',
      ours_text: 'class Foo { static x = b; }\n',
      theirs_text: 'const b = 7;\n\nclass Foo { static x = 0; }\n',
      file_path: 'cls-clean.mjs',
    });
    assert.equal(clsClean.clean, true);
    assert.ok(clsClean.merged_text.indexOf('const b = 7;') < clsClean.merged_text.indexOf('class Foo'));

    // 6. P1 #11: Duplex steering waits for real Node Writable async failure & reclaims expired delivering rows
    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, instruction, priority, status, created_at)
      VALUES ('st_async_fail', 't_async_fail', 'do not mark applied on async error', 'normal', 'pending', ?)
    `).run(nowIso);
    const failingStream = new Writable({
      write(_chunk, _enc, cb) {
        setImmediate(() => cb(new Error('EPIPE simulated async failure')));
      },
    });
    failingStream.on('error', () => {});
    const failSteer = await callCapability('duplex-mux:steer', {
      db, task_id: 't_async_fail', live_stdin: failingStream,
    });
    assert.equal(failSteer.ok, false);
    assert.equal(failSteer.applied_count, 0);
    assert.equal(db.prepare("SELECT status FROM task_steering WHERE steering_id = 'st_async_fail'").get().status, 'pending');

    // Stranded expired delivering claim must be automatically reclaimed on next steer
    const expiredMarker = `claim:dead-worker:12345678|2020-01-01T00:00:00.000Z`;
    db.prepare("UPDATE task_steering SET status = 'delivering', applied_at = ? WHERE steering_id = 'st_async_fail'").run(expiredMarker);
    const okFrames = [];
    const okStream = new Writable({
      write(chunk, _enc, cb) { okFrames.push(chunk.toString('utf8')); cb(); },
    });
    const reclaimedSteer = await callCapability('duplex-mux:steer', {
      db, task_id: 't_async_fail', live_stdin: okStream,
    });
    assert.equal(reclaimedSteer.ok, true);
    assert.equal(reclaimedSteer.applied_count, 1);
    assert.equal(okFrames.length, 1);

    // 7. P1 #3 & #4: Audit ledger rejects mismatched Ed25519 key pair & non-canonical trigger body
    const badKeyApp = path.join(tmpDir, 'bad-key-app');
    const badKeyFile = path.join(badKeyApp, 'data', 'status', 'audit-signing-key.json');
    fs.mkdirSync(path.dirname(badKeyFile), { recursive: true });
    const pair1 = crypto.generateKeyPairSync('ed25519');
    const pair2 = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(badKeyFile, JSON.stringify({
      pubDerHex: pair1.publicKey.export({ type: 'spki', format: 'der' }).toString('hex'),
      privDerHex: pair2.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('hex'),
    }));
    const badAudDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: badKeyApp, db: badAudDb, env: {} });
    assert.throws(
      () => callCapabilitySync('audit-ledger:append', { db: badAudDb, actor: 'x', payload: { a: 1 } }),
      /AUDIT_SIGNING_KEY_MISMATCH/,
    );
    badAudDb.close();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    const trigDb = openHubDb(':memory:');
    callCapabilitySync('audit-ledger:append', { db: trigDb, actor: 'x', payload: { a: 1 } });
    trigDb.exec('DROP TRIGGER trg_p_audit_no_update;');
    trigDb.exec("CREATE TRIGGER trg_p_audit_no_update BEFORE UPDATE ON p_audit_ledger BEGIN SELECT CASE WHEN 0 THEN RAISE(ABORT, 'AUDIT_LEDGER_IMMUTABLE') END; END;");
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: trigDb }).ok, false, 'Conditional CASE trigger must fail exact trigger grammar');
    trigDb.close();

    // 8. P1 #1, #2 & P2 #4, #5: Quoted "commit" column migration, 1024B 512B-page DB, source/dest identity guard
    const migDb2 = openHubDb(':memory:');
    const quotedMig = callCapabilitySync('canary-upgrader:migrate-pack', {
      db: migDb2,
      migrations: [
        { pack_id: 'qpack', version: 1, up_sql: 'CREATE TABLE p_qpack (id TEXT PRIMARY KEY, "commit" TEXT);', down_sql: '' },
        { pack_id: 'qpack', version: 2, up_sql: 'CREATE INDEX idx_p_qpack_c ON p_qpack("commit");', down_sql: '' },
      ],
    });
    assert.equal(quotedMig.ok, true);
    assert.equal(quotedMig.applied_count, 2);
    // Single-use REINDEX: explicit REINDEX after CREATE INDEX in same guard must be denied
    assert.throws(
      () => withMigrationSqlAuthorizer(migDb2, {}, () => {
        migDb2.exec('CREATE INDEX idx_p_qpack_2 ON p_qpack(id); REINDEX idx_p_qpack_2;');
      }),
      /not authorized/i,
    );
    migDb2.close();

    // Small 1,024-byte (512B page) valid SQLite snapshot accepted & source===dest rejected
    const smallSnap = path.join(tmpDir, 'small-512.db');
    const smallDb = new DatabaseSync(smallSnap);
    smallDb.exec('PRAGMA page_size = 512; CREATE TABLE t (x INT); INSERT INTO t VALUES (1);');
    assert.throws(
      () => callCapabilitySync('canary-upgrader:shadow-canary', { source_db: smallDb, snapshot_path: smallSnap, overwrite: true }),
      /CANARY_SOURCE_DEST_IDENTICAL/,
    );
    smallDb.close();
    assert.ok(fs.statSync(smallSnap).size < 4096);
    const smallTarget = path.join(tmpDir, 'small-target.db');
    const smallRest = callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: smallTarget, snapshot_path: smallSnap });
    assert.equal(smallRest.ok, true);

    // 9. P1 #12 & P2 #7, #8: packModulesBundle blocks manifest overwrite; scanner catches template ${import} & bare external dep; detached tampered bundle entry fails
    assert.throws(
      () => packModulesBundle({ repoRoot: REPO_ROOT, outPath: path.join(REPO_ROOT, 'modules.json') }),
      /immutable manifest/,
    );
    const tplImpViol = detectPackImportViolations(
      path.join(REPO_ROOT, 'src', 'packs', 'alpha', 'index.mjs'),
      "const x = `${await import('../beta/index.mjs')}`;\nimport lodash from 'lodash';\n",
      path.join(REPO_ROOT, 'src', 'packs'),
      'alpha',
    );
    assert.ok(tplImpViol.includes('beta'), 'Import inside template expression ${...} must be detected');
    assert.ok(tplImpViol.includes('external-dep:lodash'), 'Bare external package import inside pack must be flagged');

    // 10. P2 #11, #13, #14 & P3 #1: Two-time bi-temporal query, legacy fingerprint reconciliation across counter drift, single-line Go import, memory lineage response
    const t0 = '2026-01-01T00:00:00.000Z';
    const t1 = '2026-02-01T00:00:00.000Z';
    callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'bitemp2', src_entity: 'svc', rel_type: 'version', dst_entity: 'v1',
      fact_text: 'Service running v1', valid_at: t0,
    });
    callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'bitemp2', src_entity: 'svc', rel_type: 'version', dst_entity: 'v2',
      fact_text: 'Service running v2', valid_at: t1,
    });
    const afterUpdateTx = new Date(Date.now() + 5000).toISOString();
    const combinedQ = callCapabilitySync('temporal-memory:query-rrf', {
      db, project_scope: 'bitemp2', query: 'service', as_of: '2026-01-15T00:00:00.000Z', tx_as_of: afterUpdateTx,
    });
    assert.equal(combinedQ.results.length, 1, 'Combined valid-time + tx-time query must preserve January history');
    assert.equal(combinedQ.results[0].dst_entity, 'v1');

    // Legacy fingerprint reconciliation across subsequent telemetry counter change
    const legTitle1 = 'Tool failed (8x)';
    const legFp1 = crypto.createHash('sha256').update(`manual|reliability|eng|${legTitle1.toLowerCase()}`).digest('hex').slice(0, 24);
    db.prepare(`
      INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
      VALUES ('imp_drift1', ?, 'manual', 'reliability', 'medium', '*', 'eng', ?, 2, 'open', ?, ?)
    `).run(legFp1, legTitle1, nowIso, nowIso);
    const hit1 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'eng', title: 'Tool failed (8x)' });
    const hit2 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'eng', title: 'Tool failed (9x)' });
    assert.equal(hit1.item_id, 'imp_drift1');
    assert.equal(hit2.item_id, 'imp_drift1', 'Reconciled legacy row must keep matching after counter changes 8x -> 9x');
    assert.equal(hit2.occurrences, 4);

    // Single-line Go import extraction preserves full package path
    const goSingle = callCapabilitySync('code-graph:extract-polyglot', {
      source_text: 'package main\nimport "example.com/app/pkg"\n',
      ext: '.go',
    });
    assert.deepEqual(goSingle.specifiers, ['go-pkg:example.com/app/pkg']);

    // Memory write response reports preserved supersedes_slug
    writeMemoryNote(db, { project: 'mem-p3', slug: 'v1', title: 'V1', content: 'old' });
    writeMemoryNote(db, { project: 'mem-p3', slug: 'v2', title: 'V2', content: 'new', supersedesSlug: 'v1' });
    const updRes = writeMemoryNote(db, { project: 'mem-p3', slug: 'v2', title: 'V2 edit', content: 'newer' });
    assert.equal(updRes.supersedes_slug, 'v1', 'writeMemoryNote response must report preserved supersedes_slug');

    // P2 #1: audit-verify refuses missing DB without creating it
    const missingDb = path.join(tmpDir, 'does-not-exist.db');
    const prevExit = process.exitCode;
    const logs = [];
    const origLog = console.log;
    try {
      console.log = (...a) => logs.push(a.join(' '));
      await runModuleCli(['audit-verify', '--db', missingDb]);
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
    assert.equal(fs.existsSync(missingDb), false, 'audit-verify must NEVER create a missing database file');
    assert.equal(JSON.parse(logs.join('\n')).error, 'DB_NOT_FOUND');
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C4 Pass-3 adversarial remediation matrix (restore coordination, pause parity, semantic-merge, duplex-mux, async SQL guard, JCS, bitemporal)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hub-v7-c4-'));
  const db = openHubDb(':memory:');
  const nowIso = new Date().toISOString();
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

    // 1. P1 #1/#2/#3: Restore lock coordination, dead-owner reclaim, corrupt journal abort, untrusted journal paths ignored, live WAL & POSIX inode guard
    const targetDbPath = path.join(tmpDir, 'target.db');
    const snapDbPath = path.join(tmpDir, 'snap.db');
    const seedDb = openHubDb(targetDbPath);
    seedDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('state', 'v1', nowIso);
    callCapabilitySync('canary-upgrader:shadow-canary', { source_db: seedDb, snapshot_path: snapDbPath, migrations: [] });
    seedDb.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run('v2', 'state');
    // Live WAL handle open -> safe-restore MUST refuse with TARGET_DB_BUSY_QUIESCE_REQUIRED
    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: targetDbPath, snapshot_path: snapDbPath }),
      /TARGET_DB_BUSY_QUIESCE_REQUIRED/,
    );
    seedDb.close();

    // Live restore maintenance lock -> openHubDb & openHubDbReadOnly MUST refuse with DB_RESTORE_IN_PROGRESS
    const lockPath = `${targetDbPath}.restore.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ token: 'live-tok', pid: process.pid, ts: Date.now() }));
    assert.throws(() => openHubDb(targetDbPath), /DB_RESTORE_IN_PROGRESS/);
    assert.throws(() => openHubDbReadOnly(targetDbPath), /DB_RESTORE_IN_PROGRESS/);
    fs.unlinkSync(lockPath);

    // Corrupt prior restore journal MUST abort subsequent safe-restore
    const corruptJournal = `${targetDbPath}.restore-journal.abcdef123456.json`;
    fs.writeFileSync(corruptJournal, '{not-json');
    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: targetDbPath, snapshot_path: snapDbPath }),
      /RESTORE_PRIOR_RECOVERY_INCOMPLETE/,
    );
    fs.unlinkSync(corruptJournal);

    // Untrusted paths inside journal JSON MUST be ignored (derived strictly from targetAbs/pid/nonce); absent target cleans up
    const sentinel = path.join(tmpDir, 'innocent-sentinel.txt');
    fs.writeFileSync(sentinel, 'DO_NOT_DELETE');
    const absentTarget = path.join(tmpDir, 'absent.db');
    fs.copyFileSync(snapDbPath, absentTarget);
    const fakeJournal = `${absentTarget}.restore-journal.112233445566.json`;
    fs.writeFileSync(fakeJournal, JSON.stringify({
      ...restoreFixtureIdentities(absentTarget, '112233445566', 999999, [], false),
      nonce: '112233445566',
      pid: 999999,
      targetExistedInitially: false,
      phase: 'swapping',
      stagePath: sentinel,
      target_db_path: sentinel,
    }));
    const recRes = recoverInterruptedRestore({ target_db_path: absentTarget, allowed_roots: [tmpDir], after_writers_stopped: 'rollback' });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.recovered, 1);
    assert.equal(fs.existsSync(sentinel), true, 'Recovery MUST never delete paths read from untrusted journal JSON');
    assert.equal(fs.existsSync(absentTarget), false, 'Unverified install onto initially absent target must be removed on replay');

    // Dead-owner lock reclaimed automatically by safe-restore
    fs.writeFileSync(lockPath, JSON.stringify({ token: 'dead-tok', pid: 999999, ts: Date.now() }));
    const restored = callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: targetDbPath, snapshot_path: snapDbPath });
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(lockPath), false);

    // POSIX DELETE-mode pre-existing idle handle cannot write to replaced inode after restore
    if (process.platform !== 'win32') {
      const delTarget = path.join(tmpDir, 'del-mode.db');
      const delSnap = path.join(tmpDir, 'del-snap.db');
      const delW = new DatabaseSync(delTarget);
      delW.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('old');");
      const delS = new DatabaseSync(delSnap);
      delS.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('snap');");
      delS.close();
      const restoreDelete = () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: delTarget, snapshot_path: delSnap });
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
        const replay = recoverInterruptedRestore({ target_db_path: delTarget, allowed_roots: [tmpDir] });
        assert.equal(replay.ok, true, JSON.stringify(replay));
        const original = new DatabaseSync(delTarget, { readOnly: true });
        try { assert.equal(original.prepare('SELECT v FROM t').get().v, 'old'); } finally { original.close(); }
        assert.equal(restoreDelete().ok, true);
      }
    }

    // 2. P1 #4: MCP self-proxy mutating classification + write-free arch_health(persist_scan:false)
    assert.equal(isMutatingToolCall('collab_roster', {}), true);
    assert.equal(isMutatingToolCall('collab_room', { action: 'status' }), true);
    assert.equal(isMutatingToolCall('collab_room', { action: 'list' }), false);
    assert.equal(isMutatingToolCall('collab_handoff_pack', { save_artifact: true }), true);
    assert.equal(isMutatingToolCall('collab_handoff_pack', { save_artifact: false }), false);
    assert.equal(isMutatingToolCall('collab_graph', { action: 'arch_health' }), true);
    assert.equal(isMutatingToolCall('collab_graph', { action: 'arch_health', persist_scan: false }), false);
    const beforeAssets = listAssets(db, { project: 'collab-hub', limit: 10 }).assets.length;
    await handleToolCall(db, 'collab_graph', { action: 'arch_health', project_dir: REPO_ROOT, project: 'collab-hub', max_files: 5, persist_scan: false });
    assert.equal(listAssets(db, { project: 'collab-hub', limit: 10 }).assets.length, beforeAssets, 'persist_scan:false must not write assets');

    // 3. P1 #5: Strict fleet pause parity across checkout, routine, charter gate, and MCP IFC pack adapter
    upsertLogicalWorker(db, { worker_id: 'w-c4', name: 'Worker C4', role: 'implementer', member: 'codex' });
    saveRoutine(db, { routine_id: 'rt-c4', title: 'Routine C4', trigger_mode: 'event', action_type: 'noop' });
    for (const badVal of ['', 'null', '{}', '[]']) {
      db.prepare("INSERT OR REPLACE INTO v6_governance_state (key, value_json, updated_at) VALUES ('global_pause', ?, ?)").run(badVal, nowIso);
      assert.throws(() => checkoutLogicalTaskAtomic(db, { worker_id: 'w-c4', task_id: 't-1', expected_claim_version: 0 }), /FLEET_PAUSE_STATE_CORRUPT/);
      assert.throws(() => triggerRoutine(db, { routine_id: 'rt-c4' }), /FLEET_PAUSE_STATE_CORRUPT/);
      assert.throws(() => evaluateConstitutionalGate(db, { action_type: 'exec', command: 'echo ok' }), /FLEET_PAUSE_STATE_CORRUPT/);
    }
    toggleFleetPause(db, { paused: true, reason: 'c4-test-pause' });
    const mcpIfc = await handleToolCall(db, 'collab_mcp_call_tool', {
      server_id: 'pack',
      tool_name: 'ifc-sandbox:evaluate-rule-of-two',
      arguments: { untrusted_input: false, sensitive_access: false, external_mutation: false },
    }, { fromMcpProtocol: true, profile: 'full' });
    assert.equal(mcpIfc.allowed, false);
    assert.equal(mcpIfc.code, 'FLEET_PAUSED');
    toggleFleetPause(db, { paused: false, reason: 'c4-resume' });

    // 4. P1 #6: Semantic merge edge cases (nested static block, multiline static field, computed key, function IIFE, post-fn stmt, duplicate imports)
    const sm1 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'a.mjs',
      base_text: 'const base = 1;\n',
      ours_text: 'class A {\n  static {\n    if (true) {\n      void b;\n    }\n  }\n}\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(sm1.clean, false, 'Nested static block referencing later TDZ const b must conflict');

    const sm2 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'b.mjs',
      base_text: 'const base = 1;\n',
      ours_text: 'class A {\n  static x =\n    b\n}\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(sm2.clean, false, 'Multiline static field referencing later TDZ const b must conflict');

    const sm3 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'c.mjs',
      base_text: 'const base = 1;\n',
      ours_text: 'class A {\n  [getKey(b)]\n  m() { return 1; }\n}\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(sm3.clean, false, 'Uninitialized computed class field referencing later TDZ const b must conflict');

    const sm4 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'd.mjs',
      base_text: 'const base = 1;\n',
      ours_text: 'const x = (function () { return b; })();\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(sm4.clean, false, 'Function-expression IIFE referencing later TDZ const b must conflict');

    const sm5 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'e.mjs',
      base_text: 'function f() { return 1; }\nconst base = 1;\n',
      ours_text: 'function f() { return 1; }\nuse(b);\nconst base = 1;\n',
      theirs_text: 'function f() { return 1; }\nconst base = 1;\nconst b = 2;\n',
    });
    assert.equal(sm5.clean, false, 'Bare eager statement following closed function must conflict on TDZ cycle');

    const sm6 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'f.mjs',
      base_text: 'const base = 1;\n',
      ours_text: "import { foo } from './a.mjs';\nconst base = 1;\n",
      theirs_text: "import { foo } from './b.mjs';\nconst base = 1;\n",
    });
    assert.equal(sm6.clean, false, 'Colliding local import bindings must conflict instead of emitting unparseable ESM');

    // 5. P1 #7: Duplex-mux steering (no uncaughtException on Writable error; heartbeat prevents live overlap double-delivery)
    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, instruction, priority, status, created_at)
      VALUES ('st-err-1', 't-mux-err', 'abort test', 'normal', 'pending', ?)
    `).run(nowIso);
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      const failStream = new Writable({
        write(_chunk, _enc, cb) { cb(new Error('simulated_broken_pipe')); },
      });
      const errRes = await callCapability('duplex-mux:steer', { db, task_id: 't-mux-err', live_stdin: failStream });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(errRes.ok, false);
      assert.equal(errRes.applied_count, 0);
      assert.equal(uncaught.length, 0, 'Failing Writable stream must NEVER trigger uncaughtException');
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, instruction, priority, status, created_at)
      VALUES ('st-hb-1', 't-mux-hb', 'frame-1', 'normal', 'pending', ?), ('st-hb-2', 't-mux-hb', 'frame-2', 'normal', 'pending', ?)
    `).run(nowIso, new Date(Date.now() + 10).toISOString());
    const deliveredFrames = [];
    const slowStream = new Writable({
      write(chunk, _enc, cb) {
        deliveredFrames.push(chunk.toString('utf8'));
        setTimeout(() => cb(), deliveredFrames.length === 1 ? 1150 : 20);
      },
    });
    const w1Promise = callCapability('duplex-mux:steer', {
      db, task_id: 't-mux-hb', live_stdin: slowStream, worker_id: 'w1', claim_ttl_ms: 1000,
    });
    await new Promise((r) => setTimeout(r, 1050));
    const w2Res = await callCapability('duplex-mux:steer', {
      db, task_id: 't-mux-hb', live_stdin: slowStream, worker_id: 'w2', claim_ttl_ms: 1000,
    });
    const w1Res = await w1Promise;
    assert.equal(w2Res.applied_count, 0, 'Heartbeat renewal must prevent active slow worker from being stolen');
    assert.equal(w1Res.applied_count, 2);
    assert.equal(deliveredFrames.length, 2, 'Zero duplicate frames written across overlapping workers');

    // 6. P1 #8: Pack SQL guard remains active across async await boundary (post-await SQLite calls re-arm setAuthorizer)
    let authInstallCount = 0;
    let authClearCount = 0;
    const origSetAuth = db.setAuthorizer.bind(db);
    const spyDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'setAuthorizer') {
          return (fn) => {
            if (fn) authInstallCount += 1;
            else authClearCount += 1;
            return origSetAuth(fn);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    db.prepare(`
      INSERT INTO task_steering (steering_id, task_id, instruction, priority, status, created_at)
      VALUES ('st-guard-1', 't-mux-hb', 'post-await-guard', 'normal', 'pending', ?)
    `).run(new Date(Date.now() + 20).toISOString());
    let beforeAwaitInstalls = 0;
    const guardStream = new Writable({
      write(_chunk, _enc, cb) {
        beforeAwaitInstalls = authInstallCount;
        setTimeout(() => cb(), 25);
      },
    });
    const asyncGuardResult = await callCapability('duplex-mux:steer', {
      db: spyDb,
      task_id: 't-mux-hb',
      live_stdin: guardStream,
    });
    assert.equal(asyncGuardResult.ok, true);
    assert.equal(asyncGuardResult.applied_count, 1);
    assert.ok(
      authInstallCount > beforeAwaitInstalls,
      `Pack SQL authorizer MUST be re-armed for post-await SQL statements (${authInstallCount} vs ${beforeAwaitInstalls})`,
    );
    assert.equal(authInstallCount, authClearCount, 'Every guarded SQL phase must cleanly clear authorizer');

    // 7. P1 #9 + P2 #2 + P2 #5 + P2 #6: Unreadable overrides fail closed, live-PID lock not stolen, regex import scan, detached bundle validation
    const appDir = path.join(tmpDir, 'app-ov');
    fs.mkdirSync(path.join(appDir, 'local'), { recursive: true });
    const ovFile = path.join(appDir, 'local', 'module-overrides.json');
    fs.writeFileSync(ovFile, '{corrupt-json');
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot: appDir }), /MODULE_OVERRIDES_UNREADABLE/);
    assert.throws(() => setLocalModuleOverride({ appRoot: appDir, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false }), /MODULE_OVERRIDES_UNREADABLE/);
    fs.writeFileSync(ovFile, '{"modules":{},"slots":{}}\n');
    const ovLock = `${ovFile}.lock`;
    fs.writeFileSync(ovLock, JSON.stringify({ token: 'live-ov', pid: process.pid, ts: Date.now() - 65000 }));
    const oldTime = new Date(Date.now() - 65000);
    fs.utimesSync(ovLock, oldTime, oldTime);
    assert.throws(
      () => setLocalModuleOverride({ appRoot: appDir, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false }),
      /Timed out acquiring lock/,
      '61s-old lock owned by live PID MUST NOT be stolen',
    );
    fs.unlinkSync(ovLock);

    const reImportHits = detectPackImportViolations(
      path.join(REPO_ROOT, 'src', 'packs', 'code-graph', 'index.mjs'),
      "const r = /['\"]/;\nimport evil from 'evil-external-dep';\n",
      path.join(REPO_ROOT, 'src', 'packs'),
      'code-graph',
    );
    assert.ok(reImportHits.includes('external-dep:evil-external-dep'), 'Regex literal with quotes must not hide subsequent imports');

    // Detached bundle entry with 401 lines or null source rejected even if missing on disk
    const bOut = path.join(tmpDir, 'tamper.chpack.json');
    packModulesBundle({ repoRoot: REPO_ROOT, outPath: bOut });
    const bDoc = JSON.parse(fs.readFileSync(bOut, 'utf8'));
    bDoc.entries[0].source = null;
    bDoc.entries[0].sha256 = null;
    const { bundle_sha256: _oldB, ...bRest } = bDoc;
    bDoc.bundle_sha256 = crypto.createHash('sha256').update(jcsStringify(bRest)).digest('hex');
    fs.writeFileSync(bOut, JSON.stringify(bDoc));
    const bCheck = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: bOut, env: { COLLAB_HUB_DISABLE_MODULES: bDoc.entries[0].id } });
    assert.equal(bCheck.ok, false, 'Detached bundle entry with null source/digest must fail verification');

    // 8. P2 #1: sqlite_autoindex_* does NOT leave leftover REINDEX allowance
    withPackTableGuard(db, { packId: 'auto-idx-test', ownedTables: ['p_auto_uniq'], allowOwnedBootstrapDdl: true }, () => {
      db.exec('CREATE TABLE p_auto_uniq (id TEXT UNIQUE) STRICT;');
      assert.throws(() => db.exec('REINDEX p_auto_uniq;'), /not authorized/i);
    });

    // 9. P2 #7: Strict JCS rejects undefined, boxed BigInt, and inherited sparse arrays
    assert.throws(() => jcsStringify(undefined), TypeError);
    assert.throws(() => jcsStringify(Object(1n)), TypeError);
    assert.throws(() => jcsStringify(new Number(1)), TypeError);
    const sparse = new Array(1);
    Object.defineProperty(Array.prototype, 0, { value: 'inherited', configurable: true });
    try {
      assert.throws(() => jcsStringify(sparse), TypeError);
    } finally {
      delete Array.prototype[0];
    }

    // 10. P2 #8: Backdated temporal facts split intervals without overlap
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'bt-c4', src_entity: 'svc', rel_type: 'ver', dst_entity: 'v1', fact_text: 'v1 jan', valid_at: '2026-01-01T00:00:00.000Z' });
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'bt-c4', src_entity: 'svc', rel_type: 'ver', dst_entity: 'v3', fact_text: 'v3 mar', valid_at: '2026-03-01T00:00:00.000Z' });
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'bt-c4', src_entity: 'svc', rel_type: 'ver', dst_entity: 'v2', fact_text: 'v2 feb', valid_at: '2026-02-01T00:00:00.000Z' });
    const qJan = callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'bt-c4', query: 'svc', as_of: '2026-01-15T00:00:00.000Z' });
    const qFeb = callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'bt-c4', query: 'svc', as_of: '2026-02-15T00:00:00.000Z' });
    const qApr = callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'bt-c4', query: 'svc', as_of: '2026-04-01T00:00:00.000Z' });
    assert.deepEqual(qJan.results.map((r) => r.dst_entity), ['v1']);
    assert.deepEqual(qFeb.results.map((r) => r.dst_entity), ['v2']);
    assert.deepEqual(qApr.results.map((r) => r.dst_entity), ['v3']);

    // 11. P2 #9: Applied legacy evolution item rotates historical fp -> single open regression across counter drift
    const appLegTitle = 'Worker stuck (8x)';
    const appLegFp = crypto.createHash('sha256').update(`manual|reliability|ops|${appLegTitle.toLowerCase()}`).digest('hex').slice(0, 24);
    db.prepare(`
      INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
      VALUES ('imp_app_leg', ?, 'manual', 'reliability', 'medium', '*', 'ops', ?, 3, 'applied', ?, ?)
    `).run(appLegFp, appLegTitle, nowIso, nowIso);
    const reg1 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'ops', title: 'Worker stuck (8x)' });
    const reg2 = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'ops', title: 'Worker stuck (9x)' });
    assert.equal(reg1.item_id, reg2.item_id, 'Subsequent counter drift must reuse single open regression row');
    assert.equal(reg2.occurrences, 2);
    const allOps = listImprovementItems(db, { limit: 20 }).filter((r) => r.component === 'ops');
    assert.equal(allOps.length, 2, 'Should keep 1 historical applied row + 1 open regression row');

    // 12. P2 #10: Git pool handles 13 distinct concurrent repo_dir keys (> MAX_POOL_SESSIONS=12) without closing active reads
    const distinctGitDirs = [
      REPO_ROOT,
      path.join(REPO_ROOT, 'src'),
      path.join(REPO_ROOT, 'src', 'kernel'),
      path.join(REPO_ROOT, 'src', 'packs'),
      path.join(REPO_ROOT, 'src', 'packs', 'audit-ledger'),
      path.join(REPO_ROOT, 'src', 'packs', 'bandit-finops'),
      path.join(REPO_ROOT, 'src', 'packs', 'cache-context'),
      path.join(REPO_ROOT, 'src', 'packs', 'canary-upgrader'),
      path.join(REPO_ROOT, 'src', 'packs', 'code-graph'),
      path.join(REPO_ROOT, 'src', 'packs', 'doctor-dst'),
      path.join(REPO_ROOT, 'src', 'packs', 'duplex-mux'),
      path.join(REPO_ROOT, 'src', 'packs', 'git-plumbing'),
      path.join(REPO_ROOT, 'src', 'packs', 'ifc-sandbox'),
    ];
    const gitReads = await Promise.all(
      distinctGitDirs.map((repoDir) => callCapability('git-plumbing:batch-read', {
        repo_dir: repoDir,
        spec: 'HEAD:package.json',
      })),
    );
    assert.equal(gitReads.length, 13);
    assert.equal(gitReads.every((r) => r.ok && !r.missing), true, 'All 13 concurrent distinct pool keys must succeed');

    // 13. P2 #11: Go package directory resolution
    const goMap = new Map([
      ['cmd/server/main.go', { asset_id: 'go1', ref_path: 'cmd/server/main.go' }],
      ['internal/auth/auth.go', { asset_id: 'go2', ref_path: 'internal/auth/auth.go' }],
      ['internal/codec/json.go', { asset_id: 'go3', ref_path: 'internal/codec/json.go' }],
    ]);
    const goRes = callCapabilitySync('code-graph:resolve-specifier', {
      from_rel_posix: 'cmd/server/main.go',
      specifier: 'go-pkg:example.com/myapp/internal/auth',
      module_by_path: goMap,
    });
    assert.equal(goRes?.asset?.ref_path, 'internal/auth/auth.go');
    assert.equal(
      callCapabilitySync('code-graph:resolve-specifier', { from_rel_posix: 'cmd/server/main.go', specifier: 'go-pkg:net/http', module_by_path: goMap }),
      null,
    );

    // 14. P2 #12: Audit ledger preserves distinct falsy payloads
    const prevKey = process.env.COLLAB_HUB_AUDIT_KEY_FILE;
    process.env.COLLAB_HUB_AUDIT_KEY_FILE = path.join(tmpDir, 'audit-falsy-key.json');
    try {
      for (const p of [false, 0, '', null, {}]) {
        const app = callCapabilitySync('audit-ledger:append', { db, action_kind: 'falsy_test', actor: 'test', payload: p });
        assert.equal(app.ok, true);
      }
      const falsyRows = db.prepare("SELECT redacted_json, params_sha256 FROM p_audit_ledger WHERE action_kind = 'falsy_test' ORDER BY seq ASC").all();
      assert.deepEqual(falsyRows.map((r) => r.redacted_json), ['false', '0', '""', 'null', '{}']);
      assert.equal(new Set(falsyRows.map((r) => r.params_sha256)).size, 5, 'false, 0, "", null, and {} MUST produce 5 distinct params_sha256 digests');
      const vAudit = callCapabilitySync('audit-ledger:verify', { db });
      assert.equal(vAudit.ok, true);
    } finally {
      if (prevKey === undefined) delete process.env.COLLAB_HUB_AUDIT_KEY_FILE;
      else process.env.COLLAB_HUB_AUDIT_KEY_FILE = prevKey;
    }

    // 15. P2 #13/#14 + P3 #1: Stdio profile validation, inferred env root switch A->B, GET /mcp lists all 4 profiles
    assert.throws(
      () => resolveEffectiveMcpScope({ serverMaxProfile: 'bogus_profile', reqProfile: 'micro' }),
      /INVALID_MCP_SERVER_PROFILE/,
    );
    const rootA = path.join(tmpDir, 'root-a');
    const rootB = path.join(tmpDir, 'root-b');
    setLocalModuleOverride({ appRoot: rootA, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false });
    setLocalModuleOverride({ appRoot: rootB, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: true });
    const prevAppEnv = process.env.COLLAB_HUB_APP_ROOT;
    try {
      resetKernelBootState();
      process.env.COLLAB_HUB_APP_ROOT = rootA;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      process.env.COLLAB_HUB_APP_ROOT = rootB;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), true, 'Inferred env root must switch cleanly from A to B');
    } finally {
      if (prevAppEnv === undefined) delete process.env.COLLAB_HUB_APP_ROOT;
      else process.env.COLLAB_HUB_APP_ROOT = prevAppEnv;
    }

    let mcpDiscoveryBody = null;
    await handleStreamableMcpHttp(
      { method: 'GET', headers: { accept: 'application/json' } },
      {},
      new URL('http://127.0.0.1:5290/mcp'),
      db,
      { actualPort: 5290, readBoundedJson: async () => ({}), baseHeaders: {}, sendJson: (_res, _code, body) => { mcpDiscoveryBody = body; } },
    );
    assert.deepEqual(mcpDiscoveryBody?.profiles, ['micro', 'core', 'cockpit', 'full']);
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C5 Pass-4 adversarial remediation matrix (restore I/O & hardlink, reclaim recovery, MCP write-free, ESM merge, SQL iterator, slots, Go, cache-context)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hub-v7-c5-'));
  const db = openHubDb(':memory:');
  const nowIso = new Date().toISOString();
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });

    // 1. P1 #1/#2/#3/#4: Restore hardlink refusal, non-busy open failure abort, journal blocks DB open, verified replay checks DB health
    const tDb = path.join(tmpDir, 'c5-target.db');
    const sDb = path.join(tmpDir, 'c5-snap.db');
    const initDb = openHubDb(tDb);
    initDb.prepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run('k', 'v1', nowIso);
    callCapabilitySync('canary-upgrader:shadow-canary', { source_db: initDb, snapshot_path: sDb, migrations: [] });
    initDb.close();
    // Hardlink alias MUST be refused without damaging alias
    const hlAlias = path.join(tmpDir, 'hardlink-alias.db');
    fs.linkSync(tDb, hlAlias);
    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: tDb, snapshot_path: sDb }),
      /TARGET_DB_HARDLINKED_UNSAFE/,
    );
    assert.equal(fs.readFileSync(hlAlias).subarray(0, 16).toString('utf8'), 'SQLite format 3\0');
    fs.unlinkSync(hlAlias);

    // Non-SQLite/corrupt target open error MUST abort restore (never silently rename)
    const badTarget = path.join(tmpDir, 'corrupt-target.db');
    fs.writeFileSync(badTarget, 'NOT_A_VALID_SQLITE_FILE_AT_ALL');
    assert.throws(
      () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: badTarget, snapshot_path: sDb }),
      /TARGET_DB_EXCLUSIVE_LOCK_FAILED/,
    );

    // Dead lock + outstanding journal MUST block openHubDb & openHubDbReadOnly
    const jFile = `${tDb}.restore-journal.deadbeef1234.json`;
    fs.writeFileSync(`${tDb}.restore.lock`, JSON.stringify({ token: 'dead', pid: 999999, ts: Date.now() }));
    fs.writeFileSync(jFile, JSON.stringify({ nonce: 'deadbeef1234', pid: 999999, targetExistedInitially: true, phase: 'planned' }));
    assert.throws(() => openHubDb(tDb), /DB_RESTORE_RECOVERY_REQUIRED/);
    assert.throws(() => openHubDbReadOnly(tDb), /DB_RESTORE_RECOVERY_REQUIRED/);
    fs.unlinkSync(`${tDb}.restore.lock`);
    fs.unlinkSync(jFile);

    // Verified replay with corrupt target restores recoverable backup instead of deleting it
    const repTarget = path.join(tmpDir, 'rep-verified.db');
    const repBak = `${repTarget}.bak.999999.aabbccddeeff`;
    fs.copyFileSync(sDb, repBak);
    fs.writeFileSync(repTarget, 'TRUNCATED_CORRUPT_TARGET');
    fs.writeFileSync(`${repTarget}.restore-journal.aabbccddeeff.json`, JSON.stringify({
      ...restoreFixtureIdentities(repTarget, 'aabbccddeeff', 999999), nonce: 'aabbccddeeff', pid: 999999, targetExistedInitially: true, phase: 'verified',
    }));
    const repOut = recoverInterruptedRestore({ target_db_path: repTarget, allowed_roots: [tmpDir], after_writers_stopped: 'rollback' });
    assert.equal(repOut.ok, true);
    assert.equal(fs.readFileSync(repTarget).subarray(0, 16).toString('utf8'), 'SQLite format 3\0', 'Corrupt verified target must roll back to valid backup');

    // 2. P1 #5: Abandoned .reclaim marker recovered cleanly; live lock times out cleanly
    const lck = path.join(tmpDir, 'reclaim-test.lock');
    fs.writeFileSync(lck, JSON.stringify({ token: 'old', pid: 999999, ts: Date.now() }));
    fs.writeFileSync(`${lck}.reclaim`, JSON.stringify({ pid: 999999, ts: Date.now() }));
    const acquiredTok = acquireExclusiveLock(lck, 500);
    assert.ok(acquiredTok);
    releaseOwnedLock(lck, acquiredTok);

    // 3. P1 #6/#7 + P2 #10: cooldown action parity, mistyped profile rejected, persist_scan:false JSON-RPC makes 0 DB changes
    assert.equal(isMutatingToolCall('collab_cooldown', { action: 'status' }), false);
    assert.equal(isMutatingToolCall('collab_cooldown', { action: 'list' }), true);
    await assert.rejects(
      () => handleToolCall(db, 'collab_cooldown', { action: 'list', member: 'codex' }),
      /Unsupported collab_cooldown action/,
    );
    assert.throws(() => resolveEffectiveMcpScope({ reqProfile: 'mirco_typo' }), /INVALID_MCP_PROFILE/);
    const totalBefore = db.prepare('SELECT total_changes() AS c').get().c;
    const rpcArch = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'collab_graph', arguments: { action: 'arch_health', project_dir: REPO_ROOT, max_files: 5, persist_scan: false } },
    }, { profile: 'full' });
    assert.equal(rpcArch?.result?.isError, undefined);
    const totalAfter = db.prepare('SELECT total_changes() AS c').get().c;
    assert.equal(totalAfter, totalBefore, 'JSON-RPC persist_scan:false must perform 0 SQLite mutations');

    // 4. P1 #8: Semantic merge 4 ESM cases (class field + static block, multi-declarator, same-line post-fn stmt, duplicate default export)
    const e1 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'e1.mjs', base_text: 'const base = 1;\n',
      ours_text: 'class A {\n  x\n  static { void b; }\n}\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(e1.clean, false);

    const e2 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'e2.mjs', base_text: 'const base = 1;\n',
      ours_text: 'const x = b;\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst a = 1, b = 2;\n',
    });
    assert.equal(e2.clean, false);

    const e3 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'e3.mjs', base_text: 'const base = 1;\n',
      ours_text: 'function f() { return 1; } run(b);\nconst base = 1;\n',
      theirs_text: 'const base = 1;\nconst b = 2;\n',
    });
    assert.equal(e3.clean, false);

    const e4 = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'e4.mjs', base_text: 'const base = 1;\n',
      ours_text: 'export default function a() { return 1; }\nconst base = 1;\n',
      theirs_text: 'export default function b() { return 2; }\nconst base = 1;\n',
    });
    assert.equal(e4.clean, false);

    // 5. P1 #10: Structurally invalid overrides fail closed (non-boolean module flag, array modules, non-string slot)
    const badOvApp = path.join(tmpDir, 'bad-ov-app');
    fs.mkdirSync(path.join(badOvApp, 'local'), { recursive: true });
    for (const raw of ['{"modules":{"review-lens":"false"}}', '{"modules":[]}', '{"slots":{"merge_driver":123}}']) {
      fs.writeFileSync(path.join(badOvApp, 'local', 'module-overrides.json'), raw);
      assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot: badOvApp }), /MODULE_OVERRIDES_UNREADABLE/);
      assert.throws(() => setLocalModuleOverride({ appRoot: badOvApp, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: true }), /MODULE_OVERRIDES_UNREADABLE/);
    }

    // 6. P1 #11: Unsupported vcs_backend slot rejected cleanly at execution boundary
    const prevVcsSlot = process.env.COLLAB_SLOT_VCS_BACKEND;
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, db });
    try {
      process.env.COLLAB_SLOT_VCS_BACKEND = 'jj-workspace';
      assert.throws(
        () => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_jj_1', member: 'codex' }),
        /VCS_BACKEND_UNSUPPORTED/,
      );
    } finally {
      if (prevVcsSlot === undefined) delete process.env.COLLAB_SLOT_VCS_BACKEND;
      else process.env.COLLAB_SLOT_VCS_BACKEND = prevVcsSlot;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, db, env: {} });
    }

    // 7. P2 #1: Context-aware regex after `if (...)` + digits + divergent bundle embedded middle-dot scan
    const reCtrlHits = detectPackImportViolations(
      path.join(REPO_ROOT, 'src', 'packs', 'code-graph', 'index.mjs'),
      "if (ok) /['\"]/.test(x);\nconst n = 1 / 2;\nimport evil from 'evil-after-ctrl';\n",
      path.join(REPO_ROOT, 'src', 'packs'),
      'code-graph',
    );
    assert.ok(reCtrlHits.includes('external-dep:evil-after-ctrl'));

    const divBundle = path.join(tmpDir, 'div-md.chpack.json');
    packModulesBundle({ repoRoot: REPO_ROOT, outPath: divBundle });
    const divDoc = JSON.parse(fs.readFileSync(divBundle, 'utf8'));
    divDoc.entries[0].source = `${divDoc.entries[0].source}\n// middle dot \u00B7 embedded\n`;
    divDoc.entries[0].sha256 = crypto.createHash('sha256').update(divDoc.entries[0].source).digest('hex');
    divDoc.entries[0].lines = divDoc.entries[0].source.trimEnd().split('\n').length;
    divDoc.entries[0].bytes = Buffer.byteLength(divDoc.entries[0].source, 'utf8');
    const { bundle_sha256: _ds, ...divRest } = divDoc;
    divDoc.bundle_sha256 = crypto.createHash('sha256').update(jcsStringify(divRest)).digest('hex');
    fs.writeFileSync(divBundle, JSON.stringify(divDoc));
    const divCheck = verifyModulesBundle({ repoRoot: REPO_ROOT, bundlePath: divBundle });
    assert.equal(divCheck.ok, false);
    assert.ok(divCheck.middle_dot_violations > 0, 'Divergent installed bundle must still report embedded middle-dot violations');

    // 8. P2 #2: Temporal exact retry deduplicates without overlap; correction expires prior row
    const r1 = callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'retry-c5', src_entity: 'api', rel_type: 'owner', dst_entity: 'alice', fact_text: 'Alice owns API', valid_at: '2026-05-01T00:00:00.000Z',
    });
    const r2 = callCapabilitySync('temporal-memory:upsert-fact', {
      db, project_scope: 'retry-c5', src_entity: 'api', rel_type: 'owner', dst_entity: 'alice', fact_text: 'Alice owns API', valid_at: '2026-05-01T00:00:00.000Z',
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.edge_id, r1.edge_id);
    const qRetry = callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'retry-c5', query: 'api', as_of: '2026-05-10T00:00:00.000Z' });
    assert.equal(qRetry.results.length, 1);

    // 9. P2 #3: Pre-upgrade v6 applied row + timestamp-suffixed open regression adopts existing open regression (total 2 rows)
    const v6Fp = crypto.createHash('sha256').update('manual|reliability|c5comp|timeout error').digest('hex').slice(0, 24);
    db.prepare(`
      INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
      VALUES ('imp_v6_app', ?, 'manual', 'reliability', 'medium', '*', 'c5comp', 'Timeout error', 2, 'applied', ?, ?),
             ('imp_v6_reg', ?, 'manual', 'reliability', 'medium', '*', 'c5comp', '[Regression] Timeout error (3x)', 1, 'open', ?, ?)
    `).run(v6Fp, nowIso, nowIso, `${v6Fp}_m12345`, nowIso, nowIso);
    const adopted = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'c5comp', title: 'Timeout error (4x)' });
    assert.equal(adopted.item_id, 'imp_v6_reg');
    assert.equal(adopted.occurrences, 2);
    assert.equal(listImprovementItems(db, { limit: 50 }).filter((r) => r.component === 'c5comp').length, 2);

    // 10. P2 #5: Go aliased single import + net/http never matches top-level http/ + go.mod resolution
    const goAliased = callCapabilitySync('code-graph:extract-polyglot', {
      source_text: 'package main\nimport auth "example.com/myapp/internal/auth"\n',
      ext: '.go',
    });
    assert.deepEqual(goAliased.specifiers, ['go-pkg:example.com/myapp/internal/auth']);
    const topHttpMap = new Map([
      ['http/server.go', { asset_id: 'gh1', ref_path: 'http/server.go' }],
      ['internal/auth/auth.go', { asset_id: 'gh2', ref_path: 'internal/auth/auth.go' }],
    ]);
    assert.equal(
      callCapabilitySync('code-graph:resolve-specifier', { from_rel_posix: 'main.go', specifier: 'go-pkg:net/http', module_by_path: topHttpMap }),
      null,
      'Stdlib net/http must NEVER match top-level repo http/ package',
    );
    const goModHit = callCapabilitySync('code-graph:resolve-specifier', {
      from_rel_posix: 'main.go', specifier: 'go-pkg:example.com/myapp/internal/auth', module_by_path: topHttpMap, go_module_path: 'example.com/myapp',
    });
    assert.equal(goModHit?.asset?.ref_path, 'internal/auth/auth.go');

    // 11. P2 #6: Unsetting inferred env root reverts to default; pinning inferred root survives cache hit
    const rPin = path.join(tmpDir, 'root-pin');
    setLocalModuleOverride({ appRoot: rPin, repoRoot: REPO_ROOT, moduleId: 'review-lens', enabled: false });
    const prevA = process.env.COLLAB_HUB_APP_ROOT;
    try {
      resetKernelBootState();
      process.env.COLLAB_HUB_APP_ROOT = rPin;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      // Pin current inferred root explicitly on cache hit
      ensureKernelPacksBooted({ appRoot: rPin });
      delete process.env.COLLAB_HUB_APP_ROOT;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false, 'Explicitly pinned root must survive env unset');
      // Now test unsetting non-pinned inferred root reverts cleanly
      resetKernelBootState();
      process.env.COLLAB_HUB_APP_ROOT = rPin;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), false);
      delete process.env.COLLAB_HUB_APP_ROOT;
      ensureKernelPacksBooted();
      assert.equal(isCapabilityActive('review-lens:slice-diff'), true, 'Unsetting inferred root must revert to default');
    } finally {
      if (prevA === undefined) delete process.env.COLLAB_HUB_APP_ROOT;
      else process.env.COLLAB_HUB_APP_ROOT = prevA;
    }

    // 12. P2 #12/#13 + P3 #2: cache-context no_db preserves full output, diff-guards 1,000-line scan fast, metadata parity
    const bigText = 'X'.repeat(700);
    const noDbVault = callCapabilitySync('cache-context:offload-vault', { db: null, raw_output: bigText, threshold_chars: 100 });
    assert.equal(noDbVault.offloaded, false);
    assert.equal(noDbVault.text, bigText);

    const bigDiff = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '+++ b/test/a.test.mjs', ...Array.from({ length: 1000 }, (_, i) => `+assert.equal(fn(${i}), ${i});`)].join('\n');
    const t0Diff = Date.now();
    scanDiffForTestTampering(bigDiff);
    assert.ok((Date.now() - t0Diff) < 1000, '1000-line diff scan must not re-read modules.json per line');

    const srvJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'server.json'), 'utf8'));
    assert.match(srvJson.description, /micro/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'), /COLLAB_HUB_SLOT_/);
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C6 Pass-5 adversarial remediation matrix (all 7 P1 + 11 P2 + 2 P3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c6-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1-1: Verified replay with transient SQLITE_BUSY must preserve committed DB & journal, then recover once unlocked
    const rDir = path.join(tmpDir, 'restore-c6');
    fs.mkdirSync(rDir, { recursive: true });
    const targetDb = path.join(rDir, 'target.db');
    const initDb = new DatabaseSync(targetDb);
    initDb.exec('CREATE TABLE t(v TEXT); INSERT INTO t VALUES (\'committed_new\');');
    initDb.close();
    const nonce1 = 'aabbccddeeff';
    const bakPath = `${targetDb}.bak.${process.pid}.${nonce1}`;
    const bakDb = new DatabaseSync(bakPath);
    bakDb.exec('CREATE TABLE t(v TEXT); INSERT INTO t VALUES (\'old_backup\');');
    bakDb.close();
    const jPath1 = `${targetDb}.restore-journal.${nonce1}.json`;
    fs.writeFileSync(jPath1, JSON.stringify({ ...restoreFixtureIdentities(targetDb, nonce1, process.pid), nonce: nonce1, pid: process.pid, targetExistedInitially: true, phase: 'verified' }));
    const holder = new DatabaseSync(targetDb);
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    try {
      const busyRes = recoverInterruptedRestore({ target_db_path: targetDb, allowed_roots: [rDir] });
      assert.equal(busyRes.ok, false, 'Transient SQLITE_BUSY must return ok:false without rolling back');
      assert.equal(busyRes.recovered, 0);
      assert.equal(fs.existsSync(jPath1), true, 'Journal must be preserved on inconclusive health check');
    } finally {
      holder.exec('ROLLBACK;');
      holder.close();
    }
    const afterUnlock = recoverInterruptedRestore({ target_db_path: targetDb, allowed_roots: [rDir] });
    assert.equal(afterUnlock.ok, true);
    assert.equal(afterUnlock.recovered, 1);
    const checkCommitted = new DatabaseSync(targetDb, { readOnly: true });
    assert.equal(checkCommitted.prepare('SELECT v FROM t').get().v, 'committed_new', 'Committed target data must survive transient busy replay');
    checkCommitted.close();

    // P1-1b: Tombstoned backup must NEVER be installed as live; missing target+backup must return ok:false
    const tombTarget = path.join(rDir, 'tomb.db');
    fs.writeFileSync(tombTarget, Buffer.alloc(64, 0x00)); // corrupt target
    const nonce2 = '112233445566';
    const tombBak = `${tombTarget}.bak.${process.pid}.${nonce2}`;
    const tb = Buffer.alloc(4096, 0xff);
    tb.write('COLLABHUB_REPLACED_INODE_CLOSED\0', 0, 'utf8');
    fs.writeFileSync(tombBak, tb);
    const jPath2 = `${tombTarget}.restore-journal.${nonce2}.json`;
    fs.writeFileSync(jPath2, JSON.stringify({ ...restoreFixtureIdentities(tombTarget, nonce2, process.pid), nonce: nonce2, pid: process.pid, targetExistedInitially: true, phase: 'verified' }));
    const tombRes = recoverInterruptedRestore({ target_db_path: tombTarget, allowed_roots: [rDir] });
    assert.equal(tombRes.ok, false, 'Tombstoned backup must never be promoted as live');
    assert.equal(fs.existsSync(jPath2), true);
    fs.unlinkSync(jPath2);

    const missTarget = path.join(rDir, 'missing.db');
    const nonce3 = '665544332211';
    const jPath3 = `${missTarget}.restore-journal.${nonce3}.json`;
    fs.writeFileSync(jPath3, JSON.stringify({ nonce: nonce3, pid: process.pid, targetExistedInitially: true, phase: 'planned' }));
    const missRes = recoverInterruptedRestore({ target_db_path: missTarget, allowed_roots: [rDir] });
    assert.equal(missRes.ok, false, 'Missing target AND missing backup must return ok:false');
    assert.equal(fs.existsSync(jPath3), true);
    fs.unlinkSync(jPath3);

    // 2. P1-2: Direct recoverInterruptedRestore must acquire maintenance lock and reject active restore
    const liveTarget = path.join(rDir, 'live.db');
    const liveLock = `${liveTarget}.restore.lock`;
    const liveTok = acquireExclusiveLock(liveLock, 0);
    const nonce4 = '001122334455';
    const liveJournal = `${liveTarget}.restore-journal.${nonce4}.json`;
    fs.writeFileSync(liveJournal, JSON.stringify({ nonce: nonce4, pid: process.pid, targetExistedInitially: false, phase: 'planned' }));
    try {
      assert.throws(
        () => recoverInterruptedRestore({ target_db_path: liveTarget, allowed_roots: [rDir] }),
        /RESTORE_MAINTENANCE_LOCK_HELD/,
      );
      assert.equal(fs.existsSync(liveJournal), true, 'Direct replay must not delete planned journal of live restore');
    } finally {
      releaseOwnedLock(liveLock, liveTok);
      fs.unlinkSync(liveJournal);
    }

    // 3. P1-3: openHubDb & openHubDbReadOnly reject structurally corrupt phase:"verified" journal
    const gateTarget = path.join(rDir, 'gate.db');
    const gd = new DatabaseSync(gateTarget);
    gd.exec('CREATE TABLE k(x INTEGER);');
    gd.close();
    const badVerifiedJournal = `${gateTarget}.restore-journal.abcdef012345.json`;
    fs.writeFileSync(badVerifiedJournal, JSON.stringify({ phase: 'verified' })); // missing nonce, pid, targetExistedInitially
    assert.throws(() => openHubDb(gateTarget), /DB_RESTORE_RECOVERY_REQUIRED/);
    assert.throws(() => openHubDbReadOnly(gateTarget), /DB_RESTORE_RECOVERY_REQUIRED/);
    fs.unlinkSync(badVerifiedJournal);

    // 4. P1-4: Semantic merge rejects invalid ESM merges (duplicate default, multi-declarator export, ASI, transitive TDZ, deletion-use)
    const dupDefault = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export const a = 1;\n',
      ours_text: 'export const a = 1;\nexport default a;\n',
      theirs_text: 'export const a = 1;\nexport { a as default };\n',
    });
    assert.equal(dupDefault.clean, false, 'export default + export { a as default } must conflict');

    const dupMultiDecl = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export const a = 1;\n',
      ours_text: 'export const a = 1;\nexport const b = 2, c = 3;\n',
      theirs_text: 'export const a = 1;\nexport const d = 4;\nexport { d as c };\n',
    });
    assert.equal(dupMultiDecl.clean, false, 'export const b, c + export { d as c } must conflict');

    const transitiveTdz = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function helper() { return 1; }\nexport const b = 2;\n',
      ours_text: 'export function helper() { return b; }\nexport const b = 2;\n',
      theirs_text: 'export function helper() { return 1; }\nexport const eager = helper();\nexport const b = 2;\n',
    });
    assert.equal(transitiveTdz.clean, false, 'Transitive eager call to const declared later must conflict');

    const deletionUse = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'const helper = 42;\nexport function ok() { return 1; }\n',
      ours_text: 'export function ok() { return 1; }\n',
      theirs_text: 'const helper = 42;\nexport function ok() { return 1; }\nexport const val = helper + 1;\n',
    });
    assert.equal(deletionUse.clean, false, 'Deleting helper while other branch adds eager use must conflict');

    const validLocalShadow = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function base() { const x = 0; return x; }\n',
      ours_text: 'export function base() { const x = 0; return x; }\nexport function f1() { const x = 1; return x; }\n',
      theirs_text: 'export function base() { const x = 0; return x; }\nexport function f2() { const x = 2; return x; }\n',
    });
    assert.equal(validLocalShadow.clean, true, 'Identical local const inside separate functions must still merge cleanly');

    // 5. P1-5: speculativeMergeTree rejects sem-sidecar; room-sqlite-only mail does not mark mail_reserve_attempted
    const prevMergeEnv = process.env.COLLAB_SLOT_MERGE_DRIVER;
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db });
    try {
      process.env.COLLAB_SLOT_MERGE_DRIVER = 'sem-sidecar';
      assert.throws(() => speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD'), /MERGE_DRIVER_UNSUPPORTED/);
    } finally {
      if (prevMergeEnv === undefined) delete process.env.COLLAB_SLOT_MERGE_DRIVER;
      else process.env.COLLAB_SLOT_MERGE_DRIVER = prevMergeEnv;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 6. P1-6: HTTP disable of audit-ledger must NOT persist override when audit-ledger:append fails
    const prevAppRoot = process.env.COLLAB_HUB_APP_ROOT;
    const ovCheckPath = path.join(appRoot, 'local', 'module-overrides.json');
    try {
      const brokenDb = openHubDb(':memory:');
      brokenDb.close();
      let respStatus = 0;
      let respBody = null;
      const fakeReq = { method: 'POST' };
      const fakeRes = {};
      await handleV7Routes(fakeReq, fakeRes, new URL('http://127.0.0.1:5290/api/v7/modules/override'), brokenDb, {
        readBoundedJson: async () => ({ module_id: 'audit-ledger', enabled: false }),
        sendJson: (_r, code, payload) => { respStatus = code; respBody = payload; },
      });
      assert.equal(respStatus, 500);
      assert.match(String(respBody?.error || ''), /AUDIT_LEDGER_APPEND_FAILED/);
      if (fs.existsSync(ovCheckPath)) {
        const persisted = JSON.parse(fs.readFileSync(ovCheckPath, 'utf8'));
        assert.notEqual(persisted?.modules?.['audit-ledger'], false, 'audit-ledger must NOT be disabled after append failure');
      }
    } finally {
      if (prevAppRoot === undefined) delete process.env.COLLAB_HUB_APP_ROOT;
      else process.env.COLLAB_HUB_APP_ROOT = prevAppRoot;
    }

    // 7. P1-7 + P2-7: Quoted Go module directive, module-root import, nonpersistent Go count, and stale edge cleanup on rescan
    const goProj = path.join(tmpDir, 'go-c6');
    fs.mkdirSync(path.join(goProj, 'internal', 'util'), { recursive: true });
    fs.writeFileSync(path.join(goProj, 'go.mod'), 'module "example.com/quotedmod"\n\ngo 1.22\n');
    fs.writeFileSync(path.join(goProj, 'main.go'), 'package main\nimport "example.com/quotedmod/internal/util"\nfunc main() { util.Run() }\n');
    fs.writeFileSync(path.join(goProj, 'internal', 'util', 'util.go'), 'package util\nfunc Run() {}\n');
    fs.writeFileSync(path.join(goProj, 'root.go'), 'package main\nfunc Helper() {}\n');

    const rootModExtract = callCapabilitySync('code-graph:extract-polyglot', { source_text: 'package main\nimport "myapp"\n', ext: '.go' });
    assert.deepEqual(rootModExtract.specifiers, ['go-pkg:myapp']);

    const nonPersistArch = analyzeArchitectureHealth(db, { projectDir: goProj, project: 'go-c6', persistScan: false, workspaceRoot: tmpDir });
    assert.equal(nonPersistArch.scanned_files, 3, 'Non-persistent arch health must scan all 3 Go files');

    scanProjectAssets(db, { projectDir: goProj, project: 'go-c6', workspaceRoot: tmpDir, maxFiles: 50 });
    const firstAssets = listAssets(db, { project: 'go-c6' });
    assert.equal(firstAssets.edges.filter((e) => e.relation === 'depends_on').length, 1, 'Quoted go.mod must resolve local Go import');
    // Now change main.go to import stdlib net/http and rescan -> stale depends_on edge must be removed
    fs.writeFileSync(path.join(goProj, 'main.go'), 'package main\nimport "net/http"\nfunc main() { _ = http.StatusOK }\n');
    scanProjectAssets(db, { projectDir: goProj, project: 'go-c6', workspaceRoot: tmpDir, maxFiles: 50 });
    const afterRescan = listAssets(db, { project: 'go-c6' });
    assert.equal(afterRescan.edges.filter((e) => e.relation === 'depends_on').length, 0, 'Rescan must prune obsolete depends_on edge');

    // 8. P2-1: Zero-timeout acquireExclusiveLock reclaims dead lock + dead .reclaim marker on first call
    const deadLock = path.join(rDir, 'dead.lock');
    fs.writeFileSync(deadLock, JSON.stringify({ token: 'old', pid: 999999, ts: Date.now() - 60000 }));
    fs.writeFileSync(`${deadLock}.reclaim`, JSON.stringify({ pid: 999999, ts: Date.now() - 60000 }));
    const reclaimedTok = acquireExclusiveLock(deadLock, 0);
    assert.ok(reclaimedTok);
    releaseOwnedLock(deadLock, reclaimedTok);

    // 9. P2-2: Explicit blank/whitespace reqProfile throws INVALID_MCP_PROFILE
    assert.throws(() => resolveEffectiveMcpScope({ reqProfile: '' }), /INVALID_MCP_PROFILE/);
    assert.throws(() => resolveEffectiveMcpScope({ reqProfile: '   ' }), /INVALID_MCP_PROFILE/);

    // 10. P2-3: Nonpersistent MCP call writes 0 DB changes even with recognized desktop host AND on error
    const sess = { detectedHostMember: 'codex', detectedClientName: 'Codex Desktop', cancelledIds: new Set() };
    const chBefore = db.prepare('SELECT total_changes() AS c').get().c;
    const okNonPersist = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: 101, method: 'tools/call',
      params: { name: 'collab_graph', arguments: { action: 'arch_health', project_dir: REPO_ROOT, persist_scan: false, max_files: 10 } },
    }, { transport: 'http', profile: 'full', sessionState: sess });
    assert.equal(okNonPersist.result.isError, undefined, `Expected success: ${okNonPersist.result?.content?.[0]?.text}`);
    const errNonPersist = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: 102, method: 'tools/call',
      params: { name: 'collab_graph', arguments: { action: 'invalid_action_xyz', persist_scan: false } },
    }, { transport: 'http', profile: 'full', sessionState: sess });
    assert.equal(errNonPersist.result.isError, true);
    const chAfter = db.prepare('SELECT total_changes() AS c').get().c;
    assert.equal(chAfter, chBefore, 'persist_scan:false must produce 0 SQLite writes on both success and error with desktop host');

    // 11. P2-4: Read-only room & approval lists accurately compute effective expiration with 0 DB writes
    const roomDir = path.join(tmpDir, 'room-c6');
    fs.mkdirSync(roomDir, { recursive: true });
    const roomRes = await createCollabRoom(db, {
      name: 'c6-room',
      projectDir: roomDir,
      workspaceRoot: tmpDir,
      writeAgentPointers: false,
      createGitRepo: false,
      confirmed: true,
    });
    const roomId = roomRes.room?.room_id || roomRes.room_id;
    const pastIso = '2000-01-01T00:00:00.000Z';
    db.prepare(`
      INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, status, lease_expires_at, created_at, updated_at)
      VALUES ('clm_old', ?, 'src/a.mjs', 'codex', 't1', 'active', ?, ?, ?)
    `).run(roomId, pastIso, pastIso, pastIso);
    db.prepare(`
      INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, expires_at, created_at, updated_at)
      VALUES ('apr_old', 'pending', 'high', 'worktree_merge', 'codex', 'old', 'abc', ?, ?, ?)
    `).run(pastIso, pastIso, pastIso);
    const roBefore = db.prepare('SELECT total_changes() AS c').get().c;
    const roRooms = listCollabRooms(db, { skipExpire: true });
    const roApprovals = listApprovalRequests(db, { status: 'pending', skipExpire: true });
    const roAfter = db.prepare('SELECT total_changes() AS c').get().c;
    assert.equal(roAfter, roBefore, 'skipExpire:true must make 0 DB writes');
    assert.equal(roRooms.find((r) => r.room_id === roomId).active_claims, 0, 'Expired lease must report 0 active_claims');
    assert.equal(roApprovals.approvals.length, 0, 'Expired approval must not appear in pending list');
    assert.equal(roApprovals.counts.pending, 0);
    assert.equal(roApprovals.counts.expired, 1);

    // 12. P2-5: Temporal exact retry starting with 2 duplicate live edges collapses to 1 live edge
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c6', src_entity: 'S', rel_type: 'uses', dst_entity: 'D', fact_text: 'dup', valid_at: '2026-01-01T00:00:00.000Z' });
    db.prepare(`
      INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at)
      VALUES ('tme_manual_dup', 'c6', 'S', 'uses', 'D', 'dup', 'dup', 'observed', '2026-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z', NULL)
    `).run();
    const dedupRes = callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c6', src_entity: 'S', rel_type: 'uses', dst_entity: 'D', fact_text: 'dup', valid_at: '2026-01-01T00:00:00.000Z' });
    assert.equal(dedupRes.deduplicated, true);
    const liveEdges = db.prepare("SELECT COUNT(*) AS c FROM p_temporal_edges WHERE project_scope = 'c6' AND src_entity = 'S' AND expired_at IS NULL").get().c;
    assert.equal(liveEdges, 1, 'Temporal retry must expire pre-existing redundant duplicate');

    // 13. P2-6: Case-divergent component adopts existing open regression
    const nowIso = new Date().toISOString();
    const cFp = crypto.createHash('sha256').update('manual|reliability|router|drift err').digest('hex').slice(0, 24);
    db.prepare(`
      INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at)
      VALUES ('imp_case_app', ?, 'manual', 'reliability', 'medium', '*', 'Router', 'Drift err', 1, 'applied', ?, ?),
             ('imp_case_reg', ?, 'manual', 'reliability', 'medium', '*', 'Router', '[Regression] Drift err', 1, 'open', ?, ?)
    `).run(cFp, nowIso, nowIso, `${cFp}_m99`, nowIso, nowIso);
    const adoptedCase = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'router', title: 'Drift err' });
    assert.equal(adoptedCase.item_id, 'imp_case_reg');
    assert.equal(listImprovementItems(db, { limit: 50 }).filter((r) => r.component.toLowerCase() === 'router').length, 2);

    // 14. P2-8: POSIX COLLAB_HUB_EXTRA_ROOTS splits /one:/two while preserving Windows drive prefixes; allow-root rejects [42]
    if (process.platform !== 'win32') {
      const prevExtra = process.env.COLLAB_HUB_EXTRA_ROOTS;
      try {
        process.env.COLLAB_HUB_EXTRA_ROOTS = '/one:/two:D:\\win\\proj';
        const pol = loadPolicy();
        assert.ok(pol.extraAllowedRoots.includes('/one'), 'Must split POSIX /one:/two');
        assert.ok(pol.extraAllowedRoots.includes('/two'), 'Must split POSIX /one:/two');
        assert.ok(pol.extraAllowedRoots.includes('/mnt/d/win/proj'), 'Must preserve Windows drive prefix on POSIX');
      } finally {
        if (prevExtra === undefined) delete process.env.COLLAB_HUB_EXTRA_ROOTS;
        else process.env.COLLAB_HUB_EXTRA_ROOTS = prevExtra;
      }
    }
    const cfgDir = path.join(appRoot, 'local');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ extraAllowedRoots: [42] }));
    const prevCliApp = process.env.COLLAB_HUB_APP_ROOT;
    try {
      process.env.COLLAB_HUB_APP_ROOT = appRoot;
      await assert.rejects(
        () => runModuleCli(['allow-root', goProj]),
        /LOCAL_CONFIG_UNREADABLE/,
      );
    } finally {
      if (prevCliApp === undefined) delete process.env.COLLAB_HUB_APP_ROOT;
      else process.env.COLLAB_HUB_APP_ROOT = prevCliApp;
    }
    fs.unlinkSync(path.join(cfgDir, 'config.json'));

    // 15. P2-9: Torn changelog tail repaired on first retry
    const tornLog = path.join(tmpDir, 'status', 'audit-changelog.jsonl');
    fs.mkdirSync(path.dirname(tornLog), { recursive: true });
    fs.writeFileSync(tornLog, '{"ts":"2026-01-01","status_sha256":"p'); // 37-byte torn append
    reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'status', 'module-status.json'), changelogPath: tornLog });
    const repairedLines = fs.readFileSync(tornLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(repairedLines.length, 1);
    assert.ok(JSON.parse(repairedLines[0]).status_sha256);

    // 16. P2-10 + P3-2: Fresh Node process booting kernel activates self-evolution bridge; localized README & package.json aligned
    const freshOut = execFileSync(process.execPath, ['-e', `
      import { bootAllEnabledPacks, verifyDeclaredCapabilities } from './src/kernel/index.mjs';
      bootAllEnabledPacks({ repoRoot: process.cwd(), env: {} });
      const v = verifyDeclaredCapabilities({ repoRoot: process.cwd(), env: {} });
      console.log(JSON.stringify(v));
    `], { cwd: REPO_ROOT, encoding: 'utf8' });
    const freshVer = JSON.parse(freshOut.trim());
    assert.equal(freshVer.ok, true);
    assert.equal(freshVer.declared_enabled_count, 45);
    assert.equal(freshVer.registered_enabled_count, 45);

    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'), /COLLAB_HUB_SLOT_/);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.match(pkgJson.description, /6\/16\/36\/57 profiles/);
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C7 Pass-6 adversarial remediation matrix (all 7 P1 + 11 P2 + 3 P3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c7-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1-1a: Interruption after main DB rename leaving original WAL at original path MUST preserve WAL data
    const rDir = path.join(tmpDir, 'restore-wal');
    fs.mkdirSync(rDir, { recursive: true });
    const walTarget = path.join(rDir, 'wal-live.db');
    const wdb = new DatabaseSync(walTarget);
    wdb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE notes(v TEXT); INSERT INTO notes VALUES (\'checkpointed\');');
    wdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    wdb.exec("INSERT INTO notes VALUES ('wal_only_committed');");
    // Copy WAL before closing so uncheckpointed WAL survives simulate crash
    const savedWalBytes = fs.existsSync(`${walTarget}-wal`) ? fs.readFileSync(`${walTarget}-wal`) : null;
    const savedMainBytes = fs.readFileSync(walTarget);
    wdb.close();
    const walNonce = 'aa11bb22cc33';
    fs.writeFileSync(`${walTarget}.bak.${process.pid}.${walNonce}`, savedMainBytes);
    fs.unlinkSync(walTarget);
    if (savedWalBytes && savedWalBytes.length > 0) fs.writeFileSync(`${walTarget}-wal`, savedWalBytes);
    const walJournal = `${walTarget}.restore-journal.${walNonce}.json`;
    fs.writeFileSync(walJournal, JSON.stringify({
      ...restoreFixtureIdentities(walTarget, walNonce, process.pid, savedWalBytes?.length ? ['-wal'] : []),
      nonce: walNonce, pid: process.pid, targetExistedInitially: true,
      originalSidecars: savedWalBytes && savedWalBytes.length > 0 ? ['-wal'] : [], phase: 'planned',
    }));
    const checkWalDb = new DatabaseSync(restoredDatabase(walTarget, rDir), { readOnly: true });
    const walRows = checkWalDb.prepare('SELECT v FROM notes ORDER BY rowid').all().map((r) => r.v);
    checkWalDb.close();
    assert.ok(walRows.includes('checkpointed'));
    if (savedWalBytes && savedWalBytes.length > 0) {
      assert.ok(walRows.includes('wal_only_committed'), 'Committed WAL-only row must survive planned recovery');
    }

    // 2. P1-1b: Verified restore with targetExistedInitially:false and missing target must return ok:false & retain journal
    const verMissing = path.join(rDir, 'ver-missing.db');
    const vmNonce = 'bb22cc33dd44';
    const vmJournal = `${verMissing}.restore-journal.${vmNonce}.json`;
    fs.writeFileSync(vmJournal, JSON.stringify({ nonce: vmNonce, pid: process.pid, targetExistedInitially: false, phase: 'verified' }));
    const vmRec = recoverInterruptedRestore({ target_db_path: verMissing, allowed_roots: [rDir] });
    assert.equal(vmRec.ok, false, 'Verified missing target with targetExistedInitially:false must NOT succeed');
    assert.equal(vmRec.recovered, 0);
    assert.equal(fs.existsSync(vmJournal), true);
    fs.unlinkSync(vmJournal);

    // 3. P2-1: Malformed restore journal filename reported by BOTH openHubDb and recoverInterruptedRestore
    const badJDb = path.join(rDir, 'bad-j.db');
    const bjd = new DatabaseSync(badJDb); bjd.exec('CREATE TABLE t(x INT);'); bjd.close();
    const badJFile = `${badJDb}.restore-journal.BADNONCE.json`;
    fs.writeFileSync(badJFile, JSON.stringify({ phase: 'verified' }));
    assert.throws(() => openHubDb(badJDb), /DB_RESTORE_RECOVERY_REQUIRED/);
    const badJRec = recoverInterruptedRestore({ target_db_path: badJDb, allowed_roots: [rDir] });
    assert.equal(badJRec.ok, false);
    assert.equal(badJRec.warnings[0]?.error, 'malformed_journal_filename');
    fs.unlinkSync(badJFile);

    // 4. P1-4: Semantic merge rejects self-init TDZ via callee, spread deleted binding, ASI hazard, and escaped default alias
    const selfTdz = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function f() { return 1; }\n',
      ours_text: 'export function f() { return x; }\n',
      theirs_text: 'export function f() { return 1; }\nexport const x = f();\n',
    });
    assert.equal(selfTdz.clean, false, 'Self-initialization TDZ through called function must conflict');

    const spreadDel = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'const arr = [1, 2];\nexport function ok() { return 1; }\n',
      ours_text: 'export function ok() { return 1; }\n',
      theirs_text: 'const arr = [1, 2];\nexport function ok() { return 1; }\nexport const copy = [...arr];\n',
    });
    assert.equal(spreadDel.clean, false, 'Deleted binding referenced via spread syntax ...arr must conflict');

    const asiHazard = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function keep() { return 0; }\n',
      ours_text: 'export function keep() { return 0; }\nexport const a = 1\n',
      theirs_text: 'export function keep() { return 0; }\n(globalThis.__asiTest = 2)\n',
    });
    assert.equal(asiHazard.clean, false, 'ASI-hazardous boundary (const a = 1 followed by (...)) must conflict');

    const escDefaultStr = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export const a = 1;\n',
      ours_text: 'export const a = 1;\nexport default a;\n',
      theirs_text: 'export const a = 1;\nexport { a as "\\u0064efault" };\n',
    });
    assert.equal(escDefaultStr.clean, false, 'Escaped string export alias "\\u0064efault" must conflict with export default');

    const escIdent = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export const a = 1;\n',
      ours_text: 'export const a = 1;\nexport default a;\n',
      theirs_text: 'export const a = 1;\nexport { a as \\u0064efault };\n',
    });
    assert.equal(escIdent.clean, false, 'Unicode-escaped export identifier must fail closed');

    // 5. P1-5: Explicit kernel appRoot + env retained during provider selection
    const customSlotApp = path.join(tmpDir, 'custom-slot-app');
    setLocalModuleOverride({ appRoot: customSlotApp, repoRoot: REPO_ROOT, slotName: 'merge_driver', provider: 'sem-sidecar' });
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: customSlotApp, db, env: { COLLAB_SLOT_VCS_BACKEND: 'jj-workspace' } });
    assert.throws(() => speculativeMergeTree(REPO_ROOT, 'HEAD', 'HEAD'), /MERGE_DRIVER_UNSUPPORTED/);
    assert.throws(() => createWorktree(db, { repoDir: REPO_ROOT, taskId: 't_c7_jj', member: 'codex' }), /VCS_BACKEND_UNSUPPORTED/);
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 6. P1-6: HTTP audit-ledger disable refused on outer transaction AND env-detached ledger (0 overrides persisted)
    db.exec('BEGIN IMMEDIATE;');
    try {
      let txStatus = 0;
      await handleV7Routes({ method: 'POST' }, {}, new URL('http://127.0.0.1:5290/api/v7/modules/override'), db, {
        readBoundedJson: async () => ({ module_id: 'audit-ledger', enabled: false }),
        sendJson: (_r, code) => { txStatus = code; },
      });
      assert.equal(txStatus, 409, 'Outer uncommitted transaction must block audit-ledger disable');
    } finally {
      db.exec('ROLLBACK;');
    }
    const prevDis = process.env.COLLAB_HUB_DISABLE_MODULES;
    try {
      process.env.COLLAB_HUB_DISABLE_MODULES = 'audit-ledger';
      resetKernelBootState();
      let detStatus = 0;
      await handleV7Routes({ method: 'POST' }, {}, new URL('http://127.0.0.1:5290/api/v7/modules/override'), db, {
        readBoundedJson: async () => ({ module_id: 'audit-ledger', enabled: false }),
        sendJson: (_r, code) => { detStatus = code; },
      });
      assert.equal(detStatus, 409, 'Env-detached audit-ledger must refuse persistent disable without audit event');
    } finally {
      if (prevDis === undefined) delete process.env.COLLAB_HUB_DISABLE_MODULES;
      else process.env.COLLAB_HUB_DISABLE_MODULES = prevDis;
      resetKernelBootState();
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 7. P1-7-bis + P2-7: Manual graph edge survives rescan; Go \x escape decoded; _test.go never chosen as pkg rep; partial vs full rescan
    const goProj = path.join(tmpDir, 'go-c7');
    fs.mkdirSync(path.join(goProj, 'pkg', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(goProj, 'go.mod'), 'module "example.com/\\x64emo"\n\ngo 1.22\n');
    fs.writeFileSync(path.join(goProj, 'main.go'), 'package main\nimport "example.com/demo/pkg/sub"\nfunc main() { sub.Work() }\n');
    fs.writeFileSync(path.join(goProj, 'pkg', 'sub', 'a_test.go'), 'package sub\nimport "testing"\nfunc TestW(t *testing.T) {}\n');
    fs.writeFileSync(path.join(goProj, 'pkg', 'sub', 'z_prod.go'), 'package sub\nfunc Work() {}\n');
    scanProjectAssets(db, { projectDir: goProj, project: 'go-c7', workspaceRoot: tmpDir, maxFiles: 50 });
    const g1 = listAssets(db, { project: 'go-c7' });
    const mainNode = g1.assets.find((a) => a.ref_path === 'main.go');
    const prodNode = g1.assets.find((a) => a.ref_path === 'pkg/sub/z_prod.go');
    const testNode = g1.assets.find((a) => a.ref_path === 'pkg/sub/a_test.go');
    assert.ok(g1.edges.some((e) => e.from_asset_id === mainNode.asset_id && e.to_asset_id === prodNode.asset_id && e.relation === 'depends_on'), 'Go \\x64 escape + non-test rep z_prod.go must resolve');
    assert.ok(!g1.edges.some((e) => e.to_asset_id === testNode.asset_id && e.relation === 'depends_on'), 'a_test.go must never be chosen as Go pkg representative');
    // Add manual linkAssets edge (default empty meta) and verify full rescan preserves it
    linkAssets(db, { fromAssetId: prodNode.asset_id, toAssetId: mainNode.asset_id, relation: 'depends_on' });
    scanProjectAssets(db, { projectDir: goProj, project: 'go-c7', workspaceRoot: tmpDir, maxFiles: 50 });
    const g2 = listAssets(db, { project: 'go-c7' });
    assert.ok(g2.edges.some((e) => e.from_asset_id === prodNode.asset_id && e.to_asset_id === mainNode.asset_id), 'Manual depends_on edge must survive rescan');
    // Partial 1-file rescan must preserve main.go -> z_prod.go
    scanProjectAssets(db, { projectDir: goProj, project: 'go-c7', workspaceRoot: tmpDir, maxFiles: 1 });
    const gPartial = listAssets(db, { project: 'go-c7' });
    assert.ok(gPartial.edges.some((e) => e.from_asset_id === mainNode.asset_id && e.to_asset_id === prodNode.asset_id), 'Partial rescan must not drop valid edge to unvisited file');
    // Complete rescan after deleting main.go must remove main.go's obsolete scanner-owned edge
    fs.unlinkSync(path.join(goProj, 'main.go'));
    scanProjectAssets(db, { projectDir: goProj, project: 'go-c7', workspaceRoot: tmpDir, maxFiles: 50 });
    const gAfterDel = listAssets(db, { project: 'go-c7' });
    assert.ok(!gAfterDel.edges.some((e) => e.from_asset_id === mainNode.asset_id && e.relation === 'depends_on'), 'Complete rescan must prune scanner edges from deleted source');

    // 8. P2-3: Self-proxied nonpersistent MCP call & snapshot initialize make 0 SQLite writes
    const snapDb = openHubDb(':memory:');
    snapDb.__collabHubSnapshot = true;
    const snapBefore = snapDb.prepare('SELECT total_changes() AS c').get().c;
    await handleMcpJsonRpcMessage(snapDb, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Codex Desktop' } } }, { transport: 'http', profile: 'full' });
    assert.equal(snapDb.prepare('SELECT total_changes() AS c').get().c, snapBefore, 'Snapshot initialize must make 0 DB writes');
    snapDb.close();

    const pBefore = db.prepare('SELECT total_changes() AS c').get().c;
    await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: 201, method: 'tools/call',
      params: { name: 'collab_mcp_call_tool', arguments: { server_id: 'collab-hub', tool_name: 'collab_graph', arguments: { action: 'arch_health', project_dir: REPO_ROOT, persist_scan: false, max_files: 5 } } },
    }, { transport: 'http', profile: 'full' });
    await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0', id: 202, method: 'tools/call',
      params: { name: 'collab_mcp_call_tool', arguments: { server_id: 'collab-hub', tool_name: 'collab_graph', arguments: { action: 'bad_act', persist_scan: false } } },
    }, { transport: 'http', profile: 'full' });
    assert.equal(db.prepare('SELECT total_changes() AS c').get().c, pBefore, 'Self-proxied persist_scan:false must make 0 writes on success and error');

    // 9. P2-4: 22 expired approvals + 1 live pending approval must surface live approval in buildGlanceState
    const oldTs = '2000-01-01T00:00:00.000Z', futureTs = '2099-01-01T00:00:00.000Z';
    for (let i = 0; i < 22; i += 1) {
      db.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, expires_at, created_at, updated_at) VALUES (?, 'pending', 'high', 'worktree_merge', 'codex', 'exp', 'h', ?, ?, ?)`)
        .run(`apr_exp_${i}`, oldTs, `2000-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, oldTs);
    }
    db.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, expires_at, created_at, updated_at) VALUES ('apr_live_1', 'pending', 'high', 'worktree_merge', 'codex', 'live work', 'h2', ?, ?, ?)`)
      .run(futureTs, new Date().toISOString(), new Date().toISOString());
    const glance = buildGlanceState(db);
    assert.ok(glance.attention_queue.some((a) => a.id === 'apr_live_1'), 'Live pending approval must not be hidden behind 22 expired approvals');

    // 10. P2-5: Temporal retry on days 1, 5, 10 reconstructs non-overlapping historical intervals (day 7 returns 1 fact)
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c7t', src_entity: 'E', rel_type: 'r', dst_entity: 'D1', fact_text: 'd1', valid_at: '2026-01-01T00:00:00.000Z' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES ('e_d5','c7t','E','r','D5','d5','d5','observed','2026-01-05T00:00:00.000Z',NULL,'2026-01-05T00:00:00.000Z',NULL),('e_d10','c7t','E','r','D10','d10','d10','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c7t', src_entity: 'E', rel_type: 'r', dst_entity: 'D10', fact_text: 'd10', valid_at: '2026-01-10T00:00:00.000Z' });
    const day7 = callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c7t', query: '', as_of: '2026-01-07T00:00:00.000Z' });
    assert.equal(day7.results.length, 1, 'Day 7 must return exactly 1 non-overlapping historical fact');
    assert.equal(day7.results[0].dst_entity, 'D5');

    // 11. P2-6: Unicode component case normalization (RÉSEAU vs réseau) adopts existing open regression
    const uNow = new Date().toISOString();
    const uFp = crypto.createHash('sha256').update('manual|reliability|réseau|net err').digest('hex').slice(0, 24);
    db.prepare(`INSERT INTO improvement_items (item_id, fingerprint, source, category, severity, project, component, title, occurrences, status, created_at, updated_at) VALUES ('imp_u_app',?,'manual','reliability','medium','*','RÉSEAU','Net err',1,'applied',?,?),('imp_u_reg',?,'manual','reliability','medium','*','RÉSEAU','[Regression] Net err',1,'open',?,?)`)
      .run(uFp, uNow, uNow, `${uFp}_m1`, uNow, uNow);
    const adoptedU = recordImprovementItem(db, { source: 'manual', category: 'reliability', component: 'réseau', title: 'Net err' });
    assert.equal(adoptedU.item_id, 'imp_u_reg');

    // 12. P2-9 + P2-10: Missing-newline changelog preserved; bridge detach changes status_sha256; ENABLE_ONLY excludes bridge
    const nlLog = path.join(tmpDir, 'status', 'nl.jsonl');
    fs.mkdirSync(path.dirname(nlLog), { recursive: true });
    fs.writeFileSync(nlLog, '{"ts":"2026-01-01","status_sha256":"prior_valid_no_nl"}');
    reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'status', 'st.json'), changelogPath: nlLog });
    const nlLines = fs.readFileSync(nlLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(nlLines.length, 2, 'Valid last JSON record missing only trailing newline must be preserved');
    assert.equal(JSON.parse(nlLines[0]).status_sha256, 'prior_valid_no_nl');

    const stEnabled = reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, env: {} });
    const stBridgeOff = reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, env: { COLLAB_HUB_DISABLE_MODULES: 'self-evolution' } });
    assert.notEqual(stEnabled.status_sha256, stBridgeOff.status_sha256, 'Bridge detach must change status_sha256');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: { COLLAB_HUB_ENABLE_ONLY: 'audit-ledger' } });
    const onlyAudit = verifyDeclaredCapabilities({ repoRoot: REPO_ROOT, appRoot, env: { COLLAB_HUB_ENABLE_ONLY: 'audit-ledger' } });
    assert.equal(onlyAudit.ok, true);
    assert.equal(onlyAudit.declared_enabled_count, 3, 'ENABLE_ONLY=audit-ledger must disable self-evolution bridge too');

    // 13. P3-2 + P3-3: Manifest rejects empty bridge capabilities & colliding IDs; docs match Node >= 24.10.0 & module-overrides.json
    const baseMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    assert.throws(() => validateModuleManifest({ ...baseMan, kernel_bridges: { 'empty-b': { entrypoint: 'src/self-evolution.mjs', capabilities: [] } } }, { repoRoot: REPO_ROOT }), /non-empty/);
    assert.throws(() => validateModuleManifest({ ...baseMan, kernel_bridges: { 'audit-ledger': { entrypoint: 'src/self-evolution.mjs', capabilities: ['x:y'] } } }, { repoRoot: REPO_ROOT }), /collides/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'), /22\.13/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'), /22\.13/);
    assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8'), /modules-override\.json|COLLAB_HUB_SLOT_/);
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C8 Pass-7 adversarial remediation matrix (all 6 P1 + 8 P2 + 3 P3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c8-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1-1: Resumable rolling_back preserves WAL when sidecar already restored and clears stray new WAL when original had none
    const rDir = path.join(tmpDir, 'c8-restore');
    fs.mkdirSync(rDir, { recursive: true });
    const rbWalTarget = path.join(rDir, 'rb-wal.db');
    const wdb = new DatabaseSync(rbWalTarget);
    wdb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE notes(v TEXT); INSERT INTO notes VALUES ('ckpt');");
    wdb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    wdb.exec("INSERT INTO notes VALUES ('wal_row');");
    const origWal = fs.existsSync(`${rbWalTarget}-wal`) ? fs.readFileSync(`${rbWalTarget}-wal`) : null;
    const origMain = fs.readFileSync(rbWalTarget);
    wdb.close();
    const rbNonce = '112233445566';
    fs.unlinkSync(rbWalTarget);
    fs.writeFileSync(`${rbWalTarget}.bak.${process.pid}.${rbNonce}`, origMain);
    if (origWal && origWal.length > 0) fs.writeFileSync(`${rbWalTarget}-wal`, origWal);
    fs.writeFileSync(`${rbWalTarget}.restore-journal.${rbNonce}.json`, JSON.stringify({
      ...restoreFixtureIdentities(rbWalTarget, rbNonce, process.pid, origWal?.length ? ['-wal'] : []),
      nonce: rbNonce, pid: process.pid, targetExistedInitially: true,
      originalSidecars: origWal && origWal.length > 0 ? ['-wal'] : [], phase: 'rolling_back',
    }));
    const restoredRbTarget = restoredDatabase(rbWalTarget, rDir);
    const rbChk = new DatabaseSync(restoredRbTarget, { readOnly: true });
    const rbRows = rbChk.prepare('SELECT v FROM notes ORDER BY rowid').all().map((r) => r.v);
    rbChk.close();
    assert.ok(rbRows.includes('ckpt'));
    if (origWal && origWal.length > 0) assert.ok(rbRows.includes('wal_row'), 'WAL row must survive resumable rolling_back');

    const noWalTarget = path.join(rDir, 'no-wal-orig.db');
    const nwDb = new DatabaseSync(noWalTarget); nwDb.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('orig_clean');"); nwDb.close();
    const nwNonce = '223344556677';
    fs.renameSync(noWalTarget, `${noWalTarget}.bak.${process.pid}.${nwNonce}`);
    const newDb = new DatabaseSync(noWalTarget); newDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('new_bad');"); newDb.close();
    fs.writeFileSync(`${noWalTarget}-wal`, Buffer.from('corrupt_stray_new_wal_bytes'));
    fs.writeFileSync(`${noWalTarget}.restore-journal.${nwNonce}.json`, JSON.stringify({
      ...restoreFixtureIdentities(noWalTarget, nwNonce, process.pid), nonce: nwNonce, pid: process.pid, targetExistedInitially: true, phase: 'rolling_back',
    }));
    const nwRec = recoverInterruptedRestore({ target_db_path: noWalTarget, allowed_roots: [rDir] });
    assert.equal(nwRec.ok, false, 'rollback must preserve the unknown WAL');
    assert.equal(fs.readFileSync(noWalTarget + '-wal', 'utf8'), 'corrupt_stray_new_wal_bytes');
    fs.renameSync(noWalTarget + '-wal', noWalTarget + '-wal.inspected');
    assert.equal(recoverInterruptedRestore({ target_db_path: noWalTarget, allowed_roots: [rDir], after_writers_stopped: 'rollback' }).ok, true);
    assert.equal(fs.existsSync(`${noWalTarget}-wal`), false, 'Stray new -wal must be removed before restoring non-WAL original');
    const nwVerify = new DatabaseSync(noWalTarget, { readOnly: true });
    assert.equal(nwVerify.prepare('SELECT v FROM t').get().v, 'orig_clean');
    nwVerify.close();

    // 2. P1-2: planned recovery with targetExistedInitially:false MUST NOT delete unmoved original sidecars
    const planTarget = path.join(rDir, 'planned-no-del.db');
    const plNonce = '334455667788';
    fs.writeFileSync(`${planTarget}-wal`, Buffer.from('preserve_unmoved_wal'));
    fs.writeFileSync(`${planTarget}.stage.${process.pid}.${plNonce}.db`, Buffer.from('stage_junk'));
    fs.writeFileSync(`${planTarget}.restore-journal.${plNonce}.json`, JSON.stringify({
      nonce: plNonce, pid: process.pid, targetExistedInitially: false, originalSidecars: ['-wal'], phase: 'planned',
    }));
    const plRec = recoverInterruptedRestore({ target_db_path: planTarget, allowed_roots: [rDir] });
    assert.equal(plRec.ok, true);
    assert.equal(fs.existsSync(`${planTarget}.stage.${process.pid}.${plNonce}.db`), false, 'Stage file must be cleaned');
    assert.equal(fs.existsSync(`${planTarget}-wal`), true, 'Unmoved original sidecar must NOT be deleted during planned recovery');

    // 3. P1-3: runShadowCanary uses private mkdtempSync dir (0 leaked dirs, 0 foreign collisions, safeAtomicRestore end-to-end)
    const cDir = path.join(tmpDir, 'c8-canary');
    fs.mkdirSync(cDir, { recursive: true });
    const srcCanaryDbPath = path.join(cDir, 'src.db');
    const srcCanaryDb = new DatabaseSync(srcCanaryDbPath);
    srcCanaryDb.exec("CREATE TABLE items(k TEXT); INSERT INTO items VALUES ('v1');");
    const foreignMarker = path.join(cDir, 'snap.db.vac.foreign.tmp');
    fs.writeFileSync(foreignMarker, 'do_not_touch');
    const snapPath = path.join(cDir, 'snap.db');
    const cRes = callCapabilitySync('canary-upgrader:shadow-canary', { source_db: srcCanaryDb, snapshot_path: snapPath, allowed_roots: [cDir] });
    assert.equal(cRes.ok, true);
    assert.throws(() => callCapabilitySync('canary-upgrader:shadow-canary', { source_db: srcCanaryDb, snapshot_path: snapPath, overwrite: false, allowed_roots: [cDir] }), /already exists/);
    srcCanaryDb.close();
    assert.equal(fs.existsSync(foreignMarker), true, 'Foreign file in snapshot dir must remain untouched');
    assert.deepEqual(fs.readdirSync(cDir).filter((n) => n.startsWith('.ch-canary-')), [], 'Private canary workdir must always be cleaned up');
    const liveRestoreRes = callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: restoredRbTarget, snapshot_path: snapPath, allowed_roots: [rDir, cDir] });
    assert.equal(liveRestoreRes.ok, true);
    const liveChk = new DatabaseSync(restoredRbTarget, { readOnly: true });
    assert.equal(liveChk.prepare('SELECT k FROM items').get().k, 'v1');
    liveChk.close();

    // 4. P1-4: semantic-merge rejects leading backtick ASI hazard & distinguishes plain function value ref from eager invocation
    const backtickAsi = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function keep() { return 0; }\n',
      ours_text: 'export function keep() { return 0; }\nexport const a = 1\n',
      theirs_text: 'export function keep() { return 0; }\n`tagged_asi_hazard`\n',
    });
    assert.equal(backtickAsi.clean, false, 'Leading backtick after semicolon-less const must trigger asi_boundary_hazard');
    assert.equal(backtickAsi.conflicts[0]?.reason, 'asi_boundary_hazard');

    const passiveFnRef = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function handler() { return 1; }\n',
      ours_text: 'export function handler() { return cfg; }\n',
      theirs_text: 'export function handler() { return 1; }\nexport const cfg = { label: "handler()", onRun: handler };\n',
    });
    assert.equal(passiveFnRef.clean, true, `Plain function value ref + string literal must NOT false-conflict: ${JSON.stringify(passiveFnRef.conflicts)}`);

    const eagerTagCall = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function tag() { return 1; }\n',
      ours_text: 'export function tag() { return x; }\n',
      theirs_text: 'export function tag() { return 1; }\nexport const x = tag`hello`;\n',
    });
    assert.equal(eagerTagCall.clean, false, 'Eager tagged-template invocation must still detect self_tdz_initialization');
    assert.equal(eagerTagCall.conflicts[0]?.reason, 'self_tdz_initialization');

    // 5. P1-5: Single-snapshot override boot & LAST_BOOT_SIGNATURE refresh on override file mutation
    const bootApp = path.join(tmpDir, 'boot-sig-app');
    resetKernelBootState();
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: bootApp, db, env: {} });
    assert.equal(isCapabilityActive('perf-optimizer:record-latency'), true);
    setLocalModuleOverride({ appRoot: bootApp, repoRoot: REPO_ROOT, moduleId: 'perf-optimizer', enabled: false });
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot: bootApp, db, env: {} });
    assert.equal(isCapabilityActive('perf-optimizer:record-latency'), false, 'Override file mutation must invalidate LAST_BOOT_SIGNATURE and reboot');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 6. P1-6 + P2-8: CLI module disable enforces audited precondition & repeat HTTP disable makes 0 writes
    const cliApp = path.join(tmpDir, 'cli-audit-app');
    const prevAppRoot = process.env.COLLAB_HUB_APP_ROOT;
    const prevDisable = process.env.COLLAB_HUB_DISABLE_MODULES;
    try {
      process.env.COLLAB_HUB_APP_ROOT = cliApp;
      process.env.COLLAB_HUB_DISABLE_MODULES = 'audit-ledger';
      await assert.rejects(() => runModuleCli(['disable', 'audit-ledger']), /AUDIT_LEDGER_DETACHED_CANNOT_AUDIT_DISABLE/);
      assert.equal(fs.existsSync(path.join(cliApp, 'local', 'module-overrides.json')), false, 'Refused CLI disable must not persist override');
      delete process.env.COLLAB_HUB_DISABLE_MODULES;
      await runModuleCli(['disable', 'audit-ledger']);
      const cliOv = JSON.parse(fs.readFileSync(path.join(cliApp, 'local', 'module-overrides.json'), 'utf8'));
      assert.equal(cliOv.modules['audit-ledger'], false);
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
    } finally {
      if (prevAppRoot === undefined) delete process.env.COLLAB_HUB_APP_ROOT; else process.env.COLLAB_HUB_APP_ROOT = prevAppRoot;
      if (prevDisable === undefined) delete process.env.COLLAB_HUB_DISABLE_MODULES; else process.env.COLLAB_HUB_DISABLE_MODULES = prevDisable;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 7. P2-2 + P2-6: Fresh 0-byte lock not prematurely stolen + shared changelogPath lock serialization
    const lockTestPath = path.join(tmpDir, 'fresh-zero.lock');
    fs.writeFileSync(lockTestPath, '');
    assert.throws(() => acquireExclusiveLock(lockTestPath, 0), /Timed out acquiring lock/, 'Fresh 0-byte lock file must not be treated as stale');
    fs.unlinkSync(lockTestPath);

    const sharedLog = path.join(tmpDir, 'shared', 'modules-changelog.jsonl');
    const st1 = reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'shared', 'st1.json'), changelogPath: sharedLog, env: {} });
    const heldTok = acquireExclusiveLock(`${sharedLog}.reconcile.lock`, 0);
    try {
      assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'shared', 'st2.json'), changelogPath: sharedLog, env: { COLLAB_HUB_DISABLE_MODULES: 'perf-optimizer' } }), /Timed out acquiring lock/, 'Shared changelogPath lock must serialize distinct statusPath reconcilers');
    } finally { releaseOwnedLock(`${sharedLog}.reconcile.lock`, heldTok); }
    const st2 = reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: path.join(tmpDir, 'shared', 'st2.json'), changelogPath: sharedLog, env: { COLLAB_HUB_DISABLE_MODULES: 'perf-optimizer' } });
    const logLines = fs.readFileSync(sharedLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(logLines.length, 2);
    assert.equal(logLines[0].status_sha256, st1.status_sha256);
    assert.equal(logLines[1].status_sha256, st2.status_sha256);
    assert.equal(fs.existsSync(`${sharedLog}.reconcile.lock`), false, 'Shared changelog lock must be released');

    // 8. P2-3 + P2-4: Manual contains/exposes/reads_writes metadata preserved, oversized present file retains edges, escaped Go import decoded
    const gProj = path.join(tmpDir, 'go-c8');
    fs.mkdirSync(path.join(gProj, 'pkg', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(gProj, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
    fs.writeFileSync(path.join(gProj, 'main.go'), 'package main\nimport (\n  // "example.com/demo/fake"\n  "example.com/\\x64emo/pkg/sub"\n)\nfunc main() { sub.Work() }\n');
    fs.writeFileSync(path.join(gProj, 'pkg', 'sub', 'work.go'), 'package sub\nfunc Work() {}\n');
    fs.writeFileSync(path.join(gProj, 'api.mjs'), "import './helper.mjs';\napp.get('/api/c8', () => db.exec('CREATE TABLE IF NOT EXISTS c8_items(id INT)'));\n");
    fs.writeFileSync(path.join(gProj, 'helper.mjs'), 'export const h = 1;\n');
    scanProjectAssets(db, { projectDir: gProj, project: 'go-c8', workspaceRoot: tmpDir, maxFiles: 50 });
    const cg1 = listAssets(db, { project: 'go-c8' });
    const goMain = cg1.assets.find((a) => a.ref_path === 'main.go');
    const goWork = cg1.assets.find((a) => a.ref_path === 'pkg/sub/work.go');
    const apiNode = cg1.assets.find((a) => a.ref_path === 'api.mjs');
    const repoNode = cg1.assets.find((a) => a.kind === 'repo');
    const epNode = cg1.assets.find((a) => a.kind === 'endpoint');
    const tblNode = cg1.assets.find((a) => a.kind === 'table');
    assert.ok(cg1.edges.some((e) => e.from_asset_id === goMain.asset_id && e.to_asset_id === goWork.asset_id && e.relation === 'depends_on'), 'Escaped Go import literal \\x64 must resolve to pkg/sub/work.go');
    linkAssets(db, { fromAssetId: repoNode.asset_id, toAssetId: apiNode.asset_id, relation: 'contains', meta: { owner: 'manual_team' } });
    if (epNode) linkAssets(db, { fromAssetId: apiNode.asset_id, toAssetId: epNode.asset_id, relation: 'exposes', meta: { owner: 'manual_ep' } });
    if (tblNode) linkAssets(db, { fromAssetId: apiNode.asset_id, toAssetId: tblNode.asset_id, relation: 'reads_writes', meta: { owner: 'manual_tbl' } });
    fs.unlinkSync(path.join(gProj, 'main.go'));
    scanProjectAssets(db, { projectDir: gProj, project: 'go-c8', workspaceRoot: tmpDir, maxFiles: 50 });
    const cg2 = listAssets(db, { project: 'go-c8' });
    const helperNode = cg2.assets.find((a) => a.ref_path === 'helper.mjs');
    assert.equal(cg2.edges.find((e) => e.from_asset_id === repoNode.asset_id && e.to_asset_id === apiNode.asset_id && e.relation === 'contains')?.meta?.owner, 'manual_team');
    if (epNode) assert.equal(cg2.edges.find((e) => e.from_asset_id === apiNode.asset_id && e.to_asset_id === epNode.asset_id && e.relation === 'exposes')?.meta?.owner, 'manual_ep');
    if (tblNode) assert.equal(cg2.edges.find((e) => e.from_asset_id === apiNode.asset_id && e.to_asset_id === tblNode.asset_id && e.relation === 'reads_writes')?.meta?.owner, 'manual_tbl');
    assert.ok(!cg2.edges.some((e) => e.from_asset_id === goMain.asset_id && e.relation === 'depends_on'), 'Genuinely deleted main.go must have its scanner edges pruned');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const apiPath = path.join(gProj, 'api.mjs');
      fs.chmodSync(apiPath, 0o000);
      try {
        scanProjectAssets(db, { projectDir: gProj, project: 'go-c8', workspaceRoot: tmpDir, maxFiles: 50 });
        const cgUnreadable = listAssets(db, { project: 'go-c8' });
        assert.ok(cgUnreadable.edges.some((e) => e.from_asset_id === apiNode.asset_id && e.to_asset_id === helperNode.asset_id && e.relation === 'depends_on'), 'Present unreadable file must retain its scanner edges');
      } finally { fs.chmodSync(apiPath, 0o644); }
    }

    // 9. P2-5: Temporal memory bounded intervening interval D1=[day1,null), D5=[day5,day8), D10=[day10,null)
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c8t', src_entity: 'S', rel_type: 'r', dst_entity: 'D1', fact_text: 'd1', valid_at: '2026-01-01T00:00:00.000Z' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES ('c8_d5','c8t','S','r','D5','d5','d5','observed','2026-01-05T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),('c8_d10','c8t','S','r','D10','d10','d10','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c8t', src_entity: 'S', rel_type: 'r', dst_entity: 'D10', fact_text: 'd10', valid_at: '2026-01-10T00:00:00.000Z' });
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c8t', query: '', as_of: '2026-01-03T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['D1']);
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c8t', query: '', as_of: '2026-01-07T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['D5']);
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c8t', query: '', as_of: '2026-01-09T00:00:00.000Z' }).results.map((r) => r.dst_entity), []);
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c8t', query: '', as_of: '2026-01-11T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['D10']);

    // 10. P2-7 + P3-3: buildGlanceState binds nowMs on approval expiry + CHANGELOG lists all 11 exact slot keys
    db.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, expires_at, created_at, updated_at) VALUES ('apr_c8_hist', 'pending', 'high', 'worktree_merge', 'codex', 'hist', 'h3', '2026-06-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`).run();
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-05-01T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c8_hist'), true, 'Historical nowMs before expiry must surface pending approval');
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-07-01T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c8_hist'), false, 'nowMs after expiry must hide expired approval');

    const reg = loadModuleRegistry({ repoRoot: REPO_ROOT });
    const changelogText = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    for (const slotKey of Object.keys(reg.capability_slots)) {
      assert.ok(changelogText.includes(slotKey), `CHANGELOG.md must list exact slot key "${slotKey}"`);
    }
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C9 Pass-8 adversarial remediation matrix (all 8 P1 + 6 P2 + 1 P3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c9-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1-2: Legacy journal omitting originalSidecars preserves WAL rows on retry across swapping -> rolling_back
    const rDir = path.join(tmpDir, 'c9-restore');
    fs.mkdirSync(rDir, { recursive: true });
    const legDbPath = path.join(rDir, 'legacy.db');
    const ldb = new DatabaseSync(legDbPath);
    ldb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE rows(v TEXT); INSERT INTO rows VALUES ('ckpt');");
    ldb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    ldb.exec("INSERT INTO rows VALUES ('wal-A'); INSERT INTO rows VALUES ('wal-B');");
    const legWal = fs.existsSync(`${legDbPath}-wal`) ? fs.readFileSync(`${legDbPath}-wal`) : null;
    const legMain = fs.readFileSync(legDbPath);
    ldb.close();
    const legNonce = '445566778899';
    fs.unlinkSync(legDbPath);
    fs.writeFileSync(`${legDbPath}.bak.${process.pid}.${legNonce}`, legMain);
    if (legWal && legWal.length > 0) fs.writeFileSync(`${legDbPath}-wal`, legWal);
    // Legacy rolling_back journal omitting originalSidecars completely
    fs.writeFileSync(`${legDbPath}.restore-journal.${legNonce}.json`, JSON.stringify({
      nonce: legNonce, pid: process.pid, targetExistedInitially: true, phase: 'rolling_back',
    }));
    let recoveredLegacyPath = legDbPath;
    const legRec = recoverInterruptedRestore({ target_db_path: legDbPath, allowed_roots: [rDir] });
    if (legWal && legWal.length > 0) {
      assert.equal(legRec.ok, false, 'legacy metadata cannot establish ownership of the remaining WAL');
      assert.deepEqual(fs.readFileSync(legDbPath + '-wal'), legWal);
      fs.writeFileSync(legDbPath + '.restore-journal.' + legNonce + '.json', JSON.stringify({
        ...restoreFixtureIdentities(legDbPath, legNonce, process.pid, ['-wal']),
        nonce: legNonce, pid: process.pid, targetExistedInitially: true, phase: 'rolling_back',
      }));
      recoveredLegacyPath = restoredDatabase(legDbPath, rDir);
    } else assert.equal(legRec.ok, true, JSON.stringify(legRec));
    const legChk = new DatabaseSync(recoveredLegacyPath, { readOnly: true });
    const legRows = legChk.prepare('SELECT v FROM rows ORDER BY rowid').all().map((r) => r.v);
    legChk.close();
    assert.ok(legRows.includes('ckpt'));
    if (legWal && legWal.length > 0) assert.deepEqual(legRows, ['ckpt', 'wal-A', 'wal-B'], 'All 3 committed WAL rows must survive legacy journal retry');

    // 2. P1-3 + P1-4: runShadowCanary overwrite:true clears stale destination WAL & returns exact validated snapshot SHA-256
    const cDir = path.join(tmpDir, 'c9-canary');
    fs.mkdirSync(cDir, { recursive: true });
    const staleSnap = path.join(cDir, 'dest.db');
    const oldDest = new DatabaseSync(staleSnap);
    oldDest.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE data(v TEXT); INSERT INTO data VALUES ('old1');");
    oldDest.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    oldDest.exec("INSERT INTO data VALUES ('old2'); INSERT INTO data VALUES ('old3');");
    const savedDestWal = fs.existsSync(`${staleSnap}-wal`) ? fs.readFileSync(`${staleSnap}-wal`) : null;
    oldDest.close();
    if (savedDestWal && savedDestWal.length > 0) fs.writeFileSync(`${staleSnap}-wal`, savedDestWal);
    const freshSrcPath = path.join(cDir, 'fresh.db');
    const freshSrc = new DatabaseSync(freshSrcPath);
    freshSrc.exec("CREATE TABLE data(v TEXT); INSERT INTO data VALUES ('fresh_only');");
    const owRes = callCapabilitySync('canary-upgrader:shadow-canary', {
      source_db: freshSrc, snapshot_path: staleSnap, overwrite: true, allowed_roots: [cDir],
    });
    freshSrc.close();
    assert.equal(owRes.ok, true);
    assert.equal(fs.existsSync(`${staleSnap}-wal`), false, 'overwrite:true must remove stale destination -wal');
    assert.equal(owRes.snapshot_sha256, crypto.createHash('sha256').update(fs.readFileSync(staleSnap)).digest('hex'));
    const checkFresh = new DatabaseSync(staleSnap, { readOnly: true });
    assert.deepEqual(checkFresh.prepare('SELECT v FROM data').all().map((r) => r.v), ['fresh_only']);
    checkFresh.close();
    assert.equal(fs.existsSync(`${staleSnap}.canary.lock`), false);

    // 3. P1-5: 4 real concurrent worker processes reclaiming dead-PID lock produce EXACTLY 1 acquisition (OS kernel mutex)
    const raceLock = path.join(tmpDir, 'race-mutex.lock');
    fs.writeFileSync(raceLock, JSON.stringify({ token: 'dead-race', pid: 999999, ts: Date.now() }));
    const regUrl = new URL('../src/kernel/registry-loader.mjs', import.meta.url).href;
    const workerCode = `
      import { acquireExclusiveLock } from ${JSON.stringify(regUrl)};
      try {
        acquireExclusiveLock(process.argv[1], 120);
        console.log('ACQ');
        await new Promise((r) => setTimeout(r, 400));
      } catch (e) {
        console.log('BUSY');
      }
    `;
    const workers = [0, 1, 2, 3].map(() => spawn(process.execPath, ['--input-type=module', '-e', workerCode, raceLock]));
    const workerOuts = await Promise.all(workers.map((pr) => new Promise((resolve) => {
      let buf = '';
      pr.stdout.on('data', (c) => { buf += c; });
      pr.on('close', () => resolve(buf.trim()));
    })));
    assert.equal(workerOuts.filter((o) => o === 'ACQ').length, 1, `Expected exactly 1 lock winner among 4 concurrent workers, got: ${JSON.stringify(workerOuts)}`);
    assert.equal(workerOuts.filter((o) => o === 'BUSY').length, 3);
    // After the winner exits without releasing, a fresh caller reclaims cleanly
    const postTok = acquireExclusiveLock(raceLock, 500);
    releaseOwnedLock(raceLock, postTok);
    assert.equal(fs.existsSync(raceLock), false);

    // 4. P1-6: CLI module disable gives COLLAB_HUB_DB_PATH precedence over COLLAB_HUB_APP_ROOT
    const cliApp = path.join(tmpDir, 'cli-db-prec-app');
    const explicitDbPath = path.join(tmpDir, 'service-ledger', 'custom.db');
    const prevApp = process.env.COLLAB_HUB_APP_ROOT, prevDb = process.env.COLLAB_HUB_DB_PATH;
    try {
      process.env.COLLAB_HUB_APP_ROOT = cliApp;
      process.env.COLLAB_HUB_DB_PATH = explicitDbPath;
      await runModuleCli(['disable', 'audit-ledger']);
      assert.equal(fs.existsSync(path.join(cliApp, 'data', 'hub.db')), false, 'CLI must NOT create derived data/hub.db when COLLAB_HUB_DB_PATH is set');
      const svcDb = openHubDbReadOnly(explicitDbPath);
      const ev = svcDb.prepare("SELECT actor, target_ref FROM p_audit_ledger WHERE action_kind = 'module_override' AND target_ref = 'audit-ledger' ORDER BY seq DESC LIMIT 1").get();
      svcDb.close();
      assert.equal(ev?.actor, 'operator_cli', 'Configured COLLAB_HUB_DB_PATH must receive the operator_cli audit event');
    } finally {
      if (prevApp === undefined) delete process.env.COLLAB_HUB_APP_ROOT; else process.env.COLLAB_HUB_APP_ROOT = prevApp;
      if (prevDb === undefined) delete process.env.COLLAB_HUB_DB_PATH; else process.env.COLLAB_HUB_DB_PATH = prevDb;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 5. P1-7: Failed boot preserves live audit handlers AND invalidates LAST_BOOT_SIGNATURE so rollback rebuilds
    const fakeRepo = path.join(tmpDir, 'fake-broken-repo');
    fs.mkdirSync(fakeRepo, { recursive: true });
    const rawMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    rawMan.modules[0].entrypoint = 'src/packs/does-not-exist/index.mjs';
    fs.writeFileSync(path.join(fakeRepo, 'modules.json'), JSON.stringify(rawMan, null, 2));
    assert.equal(isCapabilityActive('audit-ledger:append'), true);
    assert.throws(() => bootAllEnabledPacks({ repoRoot: fakeRepo, appRoot, db, env: { COLLAB_HUB_DISABLE_MODULES: 'audit-ledger' } }), /missing or symlinked/);
    assert.equal(isCapabilityActive('audit-ledger:append'), true, 'Failed boot must NOT wipe previously active audit-ledger capabilities');
    ensureKernelPacksBooted({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    assert.equal(isCapabilityActive('audit-ledger:append'), true);

    // 6. P1-8: semantic-merge rejects (f)(), f?. (), and [0].map(f) TDZ hazards while keeping passive closure clean
    for (const [label, rhs] of [
      ['paren_call', '(f)()'],
      ['optional_spaced_call', 'f?. ()'],
      ['callback_arg', '[0].map(f)'],
    ]) {
      const mRes = callCapabilitySync('semantic-merge:three-way', {
        file_path: 'mod.mjs',
        base_text: 'export function f() { return 1; }\n',
        ours_text: 'export function f() { return option; }\n',
        theirs_text: `export function f() { return 1; }\nexport const option = ${rhs};\n`,
      });
      assert.equal(mRes.clean, false, `${label} must reject self_tdz_initialization`);
    }
    const passiveOk = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function f() { return 1; }\n',
      ours_text: 'export function f() { return cfg; }\n',
      theirs_text: 'export function f() { return 1; }\nexport const cfg = { label: `hello`, onRun: f };\n',
    });
    assert.equal(passiveOk.clean, true, 'Pure passive object/untagged-template closure must still merge cleanly');

    // 7. P2-1: targetExistedInitially:false swapping & rolling_back restore and preserve original sidecars idempotently
    const absTarget = path.join(rDir, 'absent-with-sidecars.db');
    const absNonce = '5566778899aa';
    fs.writeFileSync(absTarget, Buffer.from('unverified_new_main'));
    for (const sfx of ['-wal', '-shm', '-journal']) fs.writeFileSync(`${absTarget}${sfx}.bak.${process.pid}.${absNonce}`, Buffer.from(`orig_${sfx}`));
    fs.writeFileSync(`${absTarget}.restore-journal.${absNonce}.json`, JSON.stringify({
      ...restoreFixtureIdentities(absTarget, absNonce, process.pid, ['-wal', '-shm', '-journal'], false), nonce: absNonce, pid: process.pid, targetExistedInitially: false, phase: 'swapping',
    }));
    const absRec1 = recoverInterruptedRestore({ target_db_path: absTarget, allowed_roots: [rDir], export_offline_copy: true });
    assert.equal(absRec1.warnings[0].code, 'OFFLINE_RECOVERY_REQUIRED');
    assert.equal(fs.readFileSync(absTarget, 'utf8'), 'unverified_new_main');
    const orphanCopy = absRec1.warnings[0].offline_recovery.copy;
    assert.equal(orphanCopy.database, null);
    // Exercise idempotent recovery against the preserved private sidecar files.
    const offlineTarget = path.join(orphanCopy.directory, 'original.db');
    for (const sfx of ['-wal', '-shm', '-journal']) assert.equal(fs.readFileSync(offlineTarget + sfx, 'utf8'), 'orig_' + sfx);
    const absNonce2 = '66778899aabb';
    fs.writeFileSync(`${offlineTarget}.restore-journal.${absNonce2}.json`, JSON.stringify({
      nonce: absNonce2, pid: process.pid, targetExistedInitially: false, originalSidecars: ['-wal', '-shm', '-journal'], phase: 'rolling_back',
    }));
    const absRec2 = recoverInterruptedRestore({ target_db_path: offlineTarget, allowed_roots: [rDir] });
    assert.equal(absRec2.ok, true);
    for (const sfx of ['-wal', '-shm', '-journal']) assert.equal(fs.readFileSync(`${offlineTarget}${sfx}`, 'utf8'), `orig_${sfx}`, 'rolling_back retry must keep already-restored original sidecars');

    // 8. P2-2 + P2-3: reconcileModuleStatus rejects colliding statusPath === changelogPath before writing
    const colPath = path.join(tmpDir, 'collide.json');
    fs.writeFileSync(colPath, '{"keep":true}\n');
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: colPath, changelogPath: colPath, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    assert.equal(fs.readFileSync(colPath, 'utf8'), '{"keep":true}\n');

    // 9. P2-4: Deleting api.mjs prunes scanner-owned contains, exposes, reads_writes, and depends_on edges
    const dProj = path.join(tmpDir, 'dg-c9');
    fs.mkdirSync(dProj, { recursive: true });
    fs.writeFileSync(path.join(dProj, 'api.mjs'), "import './h.mjs';\napp.get('/api/c9', () => db.exec('CREATE TABLE IF NOT EXISTS c9_tbl(id INT)'));\n");
    fs.writeFileSync(path.join(dProj, 'h.mjs'), 'export const h = 1;\n');
    scanProjectAssets(db, { projectDir: dProj, project: 'dg-c9', workspaceRoot: tmpDir, maxFiles: 50 });
    const dg1 = listAssets(db, { project: 'dg-c9' });
    const dgApi = dg1.assets.find((a) => a.ref_path === 'api.mjs');
    assert.ok(dg1.edges.some((e) => e.to_asset_id === dgApi.asset_id && e.relation === 'contains'));
    assert.ok(dg1.edges.some((e) => e.from_asset_id === dgApi.asset_id && e.relation === 'exposes'));
    assert.ok(dg1.edges.some((e) => e.from_asset_id === dgApi.asset_id && e.relation === 'reads_writes'));
    fs.unlinkSync(path.join(dProj, 'api.mjs'));
    scanProjectAssets(db, { projectDir: dProj, project: 'dg-c9', workspaceRoot: tmpDir, maxFiles: 50 });
    const dg2 = listAssets(db, { project: 'dg-c9' });
    assert.equal(dg2.edges.some((e) => e.to_asset_id === dgApi.asset_id && e.relation === 'contains'), false, 'Deleted api.mjs scanner contains edge must be pruned');
    assert.equal(dg2.edges.some((e) => e.from_asset_id === dgApi.asset_id && ['exposes', 'reads_writes', 'depends_on'].includes(e.relation)), false, 'Deleted api.mjs scanner exposes/reads_writes/depends_on edges must be pruned');

    // 10. P2-5: Temporal memory reuses existing bounded D1=[1,5) without duplicating on day-10 retry
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c9t', src_entity: 'S', rel_type: 'r', dst_entity: 'D1', fact_text: 'd1', valid_at: '2026-01-01T00:00:00.000Z' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c9_d1_b','c9t','S','r','D1','d1','d1','observed','2026-01-01T00:00:00.000Z','2026-01-05T00:00:00.000Z','2026-01-01T00:00:00.000Z',NULL),
      ('c9_d5','c9t','S','r','D5','d5','d5','observed','2026-01-05T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c9_d10','c9t','S','r','D10','d10','d10','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    const retry10 = callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c9t', src_entity: 'S', rel_type: 'r', dst_entity: 'D10', fact_text: 'd10', valid_at: '2026-01-10T00:00:00.000Z' });
    assert.equal(retry10.deduplicated, true);
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c9t', query: '', as_of: '2026-01-03T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['D1'], 'Day 3 must NOT duplicate D1');

    // 11. P2-6: Go tokenizer parses import("..."), import/* note */"...", and ignores raw-string `import "testing"`
    const goSrc = 'package main\nimport("example.com/demo/a")\nimport/* note */"example.com/demo/b"\nconst raw = `import "testing"`\nfunc main() {}\n';
    const goSpecs = callCapabilitySync('code-graph:extract-polyglot', { source_text: goSrc, ext: '.go' }).specifiers;
    assert.ok(goSpecs.includes('go-pkg:example.com/demo/a'));
    assert.ok(goSpecs.includes('go-pkg:example.com/demo/b'));
    assert.equal(goSpecs.includes('go-pkg:testing'), false, 'Raw backtick string must NOT yield false Go import');

    // 12. P3-1: Historical HUD snapshot on May 30 hides approval created June 1
    db.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, expires_at, created_at, updated_at) VALUES ('apr_c9_future', 'pending', 'high', 'worktree_merge', 'codex', 'june1', 'h4', '2026-07-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`).run();
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-05-30T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c9_future'), false, 'May 30 historical snapshot must NOT show June 1 approval');
    assert.equal(buildGlanceState(db, { nowMs: Date.parse('2026-06-15T00:00:00.000Z') }).attention_queue.some((a) => a.id === 'apr_c9_future'), true, 'June 15 snapshot MUST show June 1 approval');
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0.0: Wave C10 Pass-9 adversarial remediation matrix (all 7 P1 + 8 P2 + 2 P3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c10-'));
  const appRoot = path.join(tmpDir, 'app');
  const db = openHubDb(':memory:');
  try {
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 1. P1-3 + P1-4 + P2-2: Failed shadow quick_check MUST NOT publish; lone -shm blocks no-overwrite; canonical lock shared with restore
    const cDir = path.join(tmpDir, 'c10-canary');
    fs.mkdirSync(cDir, { recursive: true });
    const badSrcPath = path.join(cDir, 'bad-src.db');
    const badSrc = new DatabaseSync(badSrcPath);
    badSrc.exec('CREATE TABLE c(x INT CHECK (x > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO c VALUES (-1); PRAGMA ignore_check_constraints = OFF;');
    const badDest = path.join(cDir, 'bad-dest.db');
    const badRes = callCapabilitySync('canary-upgrader:shadow-canary', { source_db: badSrc, snapshot_path: badDest, allowed_roots: [cDir] });
    badSrc.close();
    assert.equal(badRes.ok, false, 'CHECK constraint violation must return ok:false');
    assert.equal(fs.existsSync(badDest), false, 'Failed quick_check canary MUST NOT publish destination file');

    const goodSrc = new DatabaseSync(path.join(cDir, 'good-src.db'));
    goodSrc.exec("CREATE TABLE ok_t(v TEXT); INSERT INTO ok_t VALUES ('good');");
    const shmDest = path.join(cDir, 'lone-shm.db');
    fs.writeFileSync(`${shmDest}-shm`, Buffer.from('lone_shm'));
    assert.throws(() => callCapabilitySync('canary-upgrader:shadow-canary', { source_db: goodSrc, snapshot_path: shmDest, overwrite: false, allowed_roots: [cDir] }), /SNAPSHOT_SIDECAR_EXISTS/);
    assert.equal(fs.existsSync(shmDest), false);
    fs.unlinkSync(`${shmDest}-shm`);

    const sharedLockDest = path.join(cDir, 'shared-lock.db');
    const heldTok = acquireExclusiveLock(`${sharedLockDest}.restore.lock`, 0);
    try {
      assert.throws(() => callCapabilitySync('canary-upgrader:shadow-canary', { source_db: goodSrc, snapshot_path: sharedLockDest, overwrite: false, allowed_roots: [cDir] }), /CANARY_PUBLISH_LOCK_HELD/);
    } finally { releaseOwnedLock(`${sharedLockDest}.restore.lock`, heldTok); }
    goodSrc.close();

    // 2. P2-1: Legacy no-main swapping (omitting originalSidecars) preserves live -journal while restoring -wal.bak
    const legNoMain = path.join(cDir, 'legacy-nomain.db');
    const lnmNonce = '778899aabbcc';
    fs.writeFileSync(legNoMain, Buffer.from('unverified_main'));
    fs.writeFileSync(`${legNoMain}-wal.bak.${process.pid}.${lnmNonce}`, Buffer.from('orig_wal_bak'));
    fs.writeFileSync(`${legNoMain}-journal`, Buffer.from('orig_live_journal'));
    fs.writeFileSync(`${legNoMain}.restore-journal.${lnmNonce}.json`, JSON.stringify({
      nonce: lnmNonce, pid: process.pid, targetExistedInitially: false, phase: 'swapping',
    }));
    fs.linkSync(legNoMain, legNoMain + '.stage.' + process.pid + '.' + lnmNonce + '.db');
    const lnmRec = recoverInterruptedRestore({ target_db_path: legNoMain, allowed_roots: [cDir] });
    assert.equal(lnmRec.ok, false);
    assert.equal(fs.readFileSync(legNoMain, 'utf8'), 'unverified_main');
    assert.equal(fs.readFileSync(legNoMain + '-wal.bak.' + process.pid + '.' + lnmNonce, 'utf8'), 'orig_wal_bak');
    assert.equal(fs.readFileSync(`${legNoMain}-journal`, 'utf8'), 'orig_live_journal', 'Legacy no-main swapping must preserve unknown-provenance live -journal');

    // 3. P1-6: Failed pack boot with a different appRoot MUST NOT switch live audit-ledger signing-key context
    const appA = path.join(tmpDir, 'app-a'), appB = path.join(tmpDir, 'app-b');
    const ledgerDb = openHubDb(':memory:');
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: appA, db: ledgerDb, env: {} });
    const a1 = callCapabilitySync('audit-ledger:append', { db: ledgerDb, pack_id: 'kernel', actor: 'test', action_kind: 'init', target_ref: 'k1', payload: { ok: 1 } });
    assert.equal(a1.ok, true);
    const brokenRepo = path.join(tmpDir, 'broken-late-pack');
    fs.mkdirSync(brokenRepo, { recursive: true });
    const brokMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    brokMan.modules[brokMan.modules.length - 1].entrypoint = 'src/packs/missing-late/index.mjs';
    fs.writeFileSync(path.join(brokenRepo, 'modules.json'), JSON.stringify(brokMan, null, 2));
    assert.throws(() => bootAllEnabledPacks({ repoRoot: brokenRepo, appRoot: appB, db: ledgerDb, env: {} }), /missing or symlinked/);
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: ledgerDb }).ok, true, 'Failed boot to appB must NOT corrupt established appA audit-ledger verify');
    assert.equal(callCapabilitySync('audit-ledger:append', { db: ledgerDb, pack_id: 'kernel', actor: 'test', action_kind: 'after', target_ref: 'k2', payload: { ok: 2 } }).ok, true);
    ledgerDb.close();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });

    // 4. P1-7 + P3-2: semantic-merge rejects holder.run() and implicit valueOf: f while accepting passive { onRun: (f) }
    const holderTdz = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function f() { return 1; }\nexport const holder = { run: f };\n',
      ours_text: 'export function f() { return option; }\nexport const holder = { run: f };\n',
      theirs_text: 'export function f() { return 1; }\nexport const holder = { run: f };\nexport const option = holder.run();\n',
    });
    assert.equal(holderTdz.clean, false, 'holder.run() transitive call to f reading option must conflict');

    const valueOfTdz = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function f() { return 1; }\nexport const box = { valueOf: f };\n',
      ours_text: 'export function f() { return option; }\nexport const box = { valueOf: f };\n',
      theirs_text: 'export function f() { return 1; }\nexport const box = { valueOf: f };\nexport const option = box + 1;\n',
    });
    assert.equal(valueOfTdz.clean, false, 'Implicit box + 1 invoking valueOf: f must conflict');

    const parenPassive = callCapabilitySync('semantic-merge:three-way', {
      file_path: 'mod.mjs',
      base_text: 'export function f() { return 1; }\n',
      ours_text: 'export function f() { return cfg; }\n',
      theirs_text: 'export function f() { return 1; }\nexport const cfg = { onRun: (f) };\n',
    });
    assert.equal(parenPassive.clean, true, 'Parenthesized passive reference { onRun: (f) } must merge cleanly');

    // 5. P2-4: reconcileModuleStatus rejects hard-link aliases AND derived .reconcile.lock collision before writing
    const recDir = path.join(tmpDir, 'rec-col');
    fs.mkdirSync(recDir, { recursive: true });
    const stFile = path.join(recDir, 'status.json');
    const hlFile = path.join(recDir, 'status-hardlink.json');
    fs.writeFileSync(stFile, '{"keep":1}\n');
    try { fs.linkSync(stFile, hlFile); } catch (hlErr) { void hlErr; }
    if (fs.existsSync(hlFile)) {
      assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: stFile, changelogPath: hlFile, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    }
    const lockAsLog = `${stFile}.reconcile.lock`;
    assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot, statusPath: stFile, changelogPath: lockAsLog, env: {} }), /RECONCILE_DESTINATION_COLLISION/);
    assert.equal(fs.existsSync(lockAsLog), false, 'Colliding lock destination must not be written');

    // 6. P2-5: CLI preserves :memory: without creating a literal file in cwd
    const memApp = path.join(tmpDir, 'cli-mem-app');
    const prevApp2 = process.env.COLLAB_HUB_APP_ROOT, prevDb2 = process.env.COLLAB_HUB_DB_PATH;
    try {
      process.env.COLLAB_HUB_APP_ROOT = memApp;
      process.env.COLLAB_HUB_DB_PATH = ':memory:';
      await runModuleCli(['disable', 'perf-optimizer']);
      assert.equal(fs.existsSync(path.join(process.cwd(), ':memory:')), false);
    } finally {
      if (prevApp2 === undefined) delete process.env.COLLAB_HUB_APP_ROOT; else process.env.COLLAB_HUB_APP_ROOT = prevApp2;
      if (prevDb2 === undefined) delete process.env.COLLAB_HUB_DB_PATH; else process.env.COLLAB_HUB_DB_PATH = prevDb2;
      bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot, db, env: {} });
    }

    // 7. P2-6 + P2-8: Integrated Go scanner ignores comments/raw strings, supports Unicode alias, rejects Φimport; truncated file keeps edges
    const goIntProj = path.join(tmpDir, 'go-c10');
    fs.mkdirSync(path.join(goIntProj, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(goIntProj, 'testing'), { recursive: true });
    fs.writeFileSync(path.join(goIntProj, 'go.mod'), 'module example.com/demo\n\ngo 1.22\n');
    fs.writeFileSync(path.join(goIntProj, 'pkg', 'p.go'), 'package pkg\nfunc Run() {}\n');
    fs.writeFileSync(path.join(goIntProj, 'testing', 't.go'), 'package testing\nfunc Fake() {}\n');
    fs.writeFileSync(path.join(goIntProj, 'main.go'), 'package main\n// import "example.com/demo/testing"\nimport Φ "example.com/demo/pkg"\nvar Φimport = "example.com/demo/testing"\nconst raw = `import "example.com/demo/testing"`\nfunc main() { Φ.Run() }\n');
    scanProjectAssets(db, { projectDir: goIntProj, project: 'go-c10', workspaceRoot: tmpDir, maxFiles: 50 });
    const g10 = listAssets(db, { project: 'go-c10' });
    const g10Main = g10.assets.find((a) => a.ref_path === 'main.go');
    const g10Pkg = g10.assets.find((a) => a.ref_path === 'pkg/p.go');
    const g10Test = g10.assets.find((a) => a.ref_path === 'testing/t.go');
    assert.ok(g10.edges.some((e) => e.from_asset_id === g10Main.asset_id && e.to_asset_id === g10Pkg.asset_id && e.relation === 'depends_on'), 'Unicode alias Φ must resolve pkg/p.go');
    assert.equal(g10.edges.some((e) => e.from_asset_id === g10Main.asset_id && e.to_asset_id === g10Test.asset_id), false, 'Comments, raw strings, and Φimport must yield 0 false Go edges');

    // Truncated (>512 KiB) file must retain existing scanner edges
    fs.writeFileSync(path.join(goIntProj, 'big.mjs'), "import './small.mjs';\nexport const a = 1;\n");
    fs.writeFileSync(path.join(goIntProj, 'small.mjs'), 'export const s = 2;\n');
    scanProjectAssets(db, { projectDir: goIntProj, project: 'go-c10', workspaceRoot: tmpDir, maxFiles: 50 });
    const gBig1 = listAssets(db, { project: 'go-c10' });
    const bigNode = gBig1.assets.find((a) => a.ref_path === 'big.mjs');
    const smallNode = gBig1.assets.find((a) => a.ref_path === 'small.mjs');
    assert.ok(gBig1.edges.some((e) => e.from_asset_id === bigNode.asset_id && e.to_asset_id === smallNode.asset_id));
    fs.writeFileSync(path.join(goIntProj, 'big.mjs'), `${'// '.repeat(200 * 1024)}\nimport './small.mjs';\n`);
    scanProjectAssets(db, { projectDir: goIntProj, project: 'go-c10', workspaceRoot: tmpDir, maxFiles: 50 });
    const gBig2 = listAssets(db, { project: 'go-c10' });
    assert.ok(gBig2.edges.some((e) => e.from_asset_id === bigNode.asset_id && e.to_asset_id === smallNode.asset_id), '512 KiB truncated prefix read must retain existing scanner edges');

    // 8. P2-7: Temporal memory excludes empty [5,5) boundary and does not extend existing [5,8) to day 10
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c10t', src_entity: 'S', rel_type: 'r', dst_entity: 'D1', fact_text: 'd1', valid_at: '2026-01-01T00:00:00.000Z' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c10_empty','c10t','S','r','EMP','emp','emp','observed','2026-01-05T00:00:00.000Z','2026-01-05T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c10_d10','c10t','S','r','D10','d10','d10','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c10t', src_entity: 'S', rel_type: 'r', dst_entity: 'D10', fact_text: 'd10', valid_at: '2026-01-10T00:00:00.000Z' });
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c10t', query: '', as_of: '2026-01-07T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['D1'], 'Empty [5,5) must NOT split day-7 coverage');

    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c10t2', src_entity: 'S', rel_type: 'r', dst_entity: 'D5', fact_text: 'd5', valid_at: '2026-01-05T00:00:00.000Z' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c10_d5_b','c10t2','S','r','D5','d5','d5','observed','2026-01-05T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c10_d10_b','c10t2','S','r','D10','d10','d10','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c10t2', src_entity: 'S', rel_type: 'r', dst_entity: 'D10', fact_text: 'd10', valid_at: '2026-01-10T00:00:00.000Z' });
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c10t2', query: '', as_of: '2026-01-09T00:00:00.000Z' }).results.map((r) => r.dst_entity), [], 'Existing [5,8) must NOT be extended to day 10');

    // 9. P3-1: Glance AND aggregate HUD snapshot agree on historical approvals before creation, while pending, and after decision
    const hudDb = openHubDb(':memory:');
    hudDb.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, summary, payload_sha256, decided_at, expires_at, created_at, updated_at) VALUES ('apr_c10_dec', 'approved', 'high', 'worktree_merge', 'codex', 'decided june 16', 'h5', '2026-06-16T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-16T00:00:00.000Z')`).run();
    for (const [iso, expected] of [['2026-05-30T00:00:00.000Z', 0], ['2026-06-15T00:00:00.000Z', 1], ['2026-06-16T00:00:00.000Z', 0]]) {
      const ts = Date.parse(iso);
      assert.equal(buildGlanceState(hudDb, { nowMs: ts }).attention_queue.length, expected, `Glance mismatch at ${iso}`);
      assert.equal(collectHudSnapshot(hudDb, { now: ts }).graph.pending_approvals, expected, `Aggregate HUD mismatch at ${iso}`);
    }
    hudDb.close();
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Kernel #14: Wave C11 Pass-10 adversarial remediation matrix (durable verified cleanup, Win32 full-hash cutover, case-alias recovery, raw handler staging, JS/JSON merge, named memory URIs, graph & temporal)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c11-'));
  const db = openHubDb(':memory:');
  try {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: tmpDir, db, env: {} });

    // 1. P1-1: Verified cleanup MUST require parent-dir fsync BEFORE retiring inode or deleting any backup
    const p11Dir = path.join(tmpDir, 'p11');
    fs.mkdirSync(p11Dir, { recursive: true });
    const p11DbPath = path.join(p11Dir, 'target.db');
    const p11Init = openHubDb(p11DbPath); p11Init.close();
    const p11Nonce = '112233445566';
    const p11MainBak = `${p11DbPath}.bak.${process.pid}.${p11Nonce}`;
    fs.copyFileSync(p11DbPath, p11MainBak);
    const p11BakBefore = fs.readFileSync(p11MainBak);
    const p11Journal = `${p11DbPath}.restore-journal.${p11Nonce}.json`;
    fs.writeFileSync(p11Journal, JSON.stringify({ ...restoreFixtureIdentities(p11DbPath, p11Nonce, process.pid), nonce: p11Nonce, pid: process.pid, targetExistedInitially: true, phase: 'verified' }));
    const origOpen = fs.openSync;
    const origPlat11 = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      fs.openSync = (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(p11Dir)) throw Object.assign(new Error('injected dir EIO'), { code: 'EIO' });
        return origOpen(p, ...rest);
      };
      const rFail = recoverInterruptedRestore({ target_db_path: p11DbPath, allowed_roots: [tmpDir] });
      assert.equal(rFail.ok, false, 'Verified cleanup must fail closed on parent-dir fsync EIO');
      assert.equal(fs.existsSync(p11MainBak), true, 'Backup must be preserved when verified parent-dir fsync fails');
      assert.equal(Buffer.compare(fs.readFileSync(p11MainBak), p11BakBefore), 0, 'Backup inode must NOT be tombstoned before durable verified fsync');
      assert.equal(fs.existsSync(p11Journal), true);
    } finally {
      fs.openSync = origOpen;
      if (origPlat11) Object.defineProperty(process, 'platform', origPlat11);
    }
    const rPass = recoverInterruptedRestore({ target_db_path: p11DbPath, allowed_roots: [tmpDir] });
    assert.equal(rPass.ok, true, JSON.stringify(rPass));
    assert.equal(fs.existsSync(p11MainBak), false);

    // 2. P1-2: Win32 cutover detects checkpointed concurrent writer even if SQLite change counter stays unchanged
    const p12Dir = path.join(tmpDir, 'p12');
    fs.mkdirSync(p12Dir, { recursive: true });
    const p12Target = path.join(p12Dir, 'live.db');
    const p12Snap = path.join(p12Dir, 'snap.db');
    const d12 = new DatabaseSync(p12Target);
    d12.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, 'v1');");
    d12.exec(`VACUUM INTO '${p12Snap.replaceAll("'", "''")}';`);
    d12.close();
    const origPlatDesc = Object.getOwnPropertyDescriptor(process, 'platform');
    const origRename = fs.renameSync;
    let injectedConcurrentCommit = false;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      fs.renameSync = (from, to) => {
        if (!injectedConcurrentCommit && String(from) === p12Target && String(to).includes('.bak.')) {
          injectedConcurrentCommit = true;
          const writer = new DatabaseSync(p12Target);
          writer.exec("INSERT INTO items VALUES (2, 'concurrent_row2');");
          writer.close();
        }
        return origRename(from, to);
      };
      assert.throws(
        () => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: p12Target, snapshot_path: p12Snap, allowed_roots: [tmpDir] }),
        /TARGET_DB_CONCURRENT_WRITE_DETECTED/,
      );
    } finally {
      fs.renameSync = origRename;
      if (origPlatDesc) Object.defineProperty(process, 'platform', origPlatDesc);
    }
    const verify12 = new DatabaseSync(p12Target, { readOnly: true });
    try {
      assert.equal(verify12.prepare('SELECT COUNT(*) AS c FROM items').get().c, 2, 'Concurrent writer row 2 must survive rolled-back Win32 cutover');
    } finally { verify12.close(); }

    // 3. P1-3: Case-alias journal discovery on case-insensitive directories
    if (isDirectoryCaseInsensitive(tmpDir)) {
      const p13Dir = path.join(tmpDir, 'p13');
      fs.mkdirSync(p13Dir, { recursive: true });
      const origPath = path.join(p13Dir, 'Example.db');
      const upperAlias = path.join(p13Dir, 'EXAMPLE.DB');
      const d13 = openHubDb(origPath); d13.close();
      const n13 = 'abcdef123456';
      fs.copyFileSync(origPath, `${origPath}.bak.${process.pid}.${n13}`);
      fs.writeFileSync(`${origPath}.restore-journal.${n13}.json`, JSON.stringify({ ...restoreFixtureIdentities(origPath, n13, process.pid), nonce: n13, pid: process.pid, targetExistedInitially: true, phase: 'swapping' }));
      assert.throws(() => openHubDb(upperAlias), /DB_RESTORE_RECOVERY_REQUIRED/);
      assert.throws(() => openHubDbReadOnly(upperAlias), /DB_RESTORE_RECOVERY_REQUIRED/);
      const rec13 = recoverInterruptedRestore({ target_db_path: upperAlias, allowed_roots: [tmpDir], after_writers_stopped: 'rollback' });
      assert.equal(rec13.ok, true);
      assert.equal(rec13.recovered, 1);
    }

    // 4. P1-4: Malformed raw handler (42) rejected BEFORE wrapping; live audit-ledger key context preserved
    const appGood = path.join(tmpDir, 'app-good');
    const appBad = path.join(tmpDir, 'app-bad');
    fs.mkdirSync(appGood, { recursive: true });
    fs.mkdirSync(appBad, { recursive: true });
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: appGood, db, env: {} });
    const ledDb = openHubDb(':memory:');
    callCapabilitySync('audit-ledger:append', { db: ledDb, actor: 'test', action: 'c11_live', payload: { ok: 1 } });
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: ledDb }).ok, true);
    const badRepo = path.join(tmpDir, 'bad-pack-repo');
    fs.cpSync(path.join(REPO_ROOT, 'src', 'kernel'), path.join(badRepo, 'src', 'kernel'), { recursive: true });
    fs.mkdirSync(path.join(badRepo, 'src', 'packs', 'audit-ledger'), { recursive: true });
    fs.mkdirSync(path.join(badRepo, 'src', 'packs', 'broken-pack'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'src', 'packs', 'audit-ledger', 'index.mjs'), path.join(badRepo, 'src', 'packs', 'audit-ledger', 'index.mjs'));
    fs.writeFileSync(path.join(badRepo, 'src', 'packs', 'broken-pack', 'index.mjs'), 'export function registerPack({ registerCapability }) { registerCapability("broken:bad", 42); }\n');
    const baseMan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'modules.json'), 'utf8'));
    const alMod = baseMan.modules.find((m) => m.id === 'audit-ledger');
    const badMan = {
      ...baseMan,
      kernel_bridges: {},
      modules: [
        alMod,
        { ...alMod, id: 'broken-pack', name: 'Broken Pack', entrypoint: 'src/packs/broken-pack/index.mjs', capabilities: ['broken:bad'], required_paths: ['src/packs/broken-pack/index.mjs'], table_prefixes: [] },
      ],
    };
    fs.writeFileSync(path.join(badRepo, 'modules.json'), JSON.stringify(badMan, null, 2));
    assert.throws(() => bootAllEnabledPacks({ repoRoot: badRepo, appRoot: appBad, db: ledDb, env: {} }), /handler must be a function/);
    assert.equal(callCapabilitySync('audit-ledger:verify', { db: ledDb }).ok, true, 'Failed pack boot must NOT switch live audit-ledger signing key context');
    ledDb.close();
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: tmpDir, db, env: {} });

    // 5. P1-5 & P3-1: JS semantic merge catches aliased getter, computed access, bitwise coercion, option$, __exp_config; allows !, ===, !==
    const mergeJs = (base, ours, theirs) => callCapabilitySync('semantic-merge:three-way', { base_text: base, ours_text: ours, theirs_text: theirs, file_path: 'mod.mjs' });
    const rAliasGet = mergeJs('export const seed = 1;\n', 'export const seed = 1;\nclass Box { static get prop() { return option; } }\nconst alias = Box;\nexport const option = alias.prop;\n', 'export const seed = 1;\nexport const other = 2;\n');
    assert.equal(rAliasGet.clean, false, 'Aliased static getter TDZ must conflict');
    const rCompProp = mergeJs('export const seed = 1;\n', 'export const seed = 1;\nconst key = { toString() { return option; } };\nconst obj = { a: 1 };\nexport const option = obj[key];\n', 'export const seed = 1;\nexport const other = 2;\n');
    assert.equal(rCompProp.clean, false, 'Computed property key coercion TDZ must conflict');
    const rBitwise = mergeJs('export const seed = 1;\n', 'export const seed = 1;\nconst box = { valueOf() { return option; } };\nexport const option = box | 0;\n', 'export const seed = 1;\nexport const other = 2;\n');
    assert.equal(rBitwise.clean, false, 'Bitwise coercion TDZ must conflict');
    const rDollar = mergeJs('export const seed = 1;\n', 'export const seed = 1;\nfunction read() { return option$; }\nexport const option$ = read();\n', 'export const seed = 1;\nexport const other = 2;\n');
    assert.equal(rDollar.clean, false, '$ identifier TDZ must conflict');
    const rExpPrefix = mergeJs('export const seed = 1;\n', 'export const seed = 1;\nfunction read() { return __exp_config; }\nexport const __exp_config = read();\n', 'export const seed = 1;\nexport const other = 2;\n');
    assert.equal(rExpPrefix.clean, false, '__exp_config identifier must not collide with synthetic export key');
    for (const expr of ['!holder', 'holder === 1', 'holder !== 1']) {
      const rOk = mergeJs(
        'const holder = { valueOf() { return later; } };\nexport const later = 1;\n',
        `const holder = { valueOf() { return later; } };\nexport const check = ${expr};\nexport const later = 1;\n`,
        'const holder = { valueOf() { return later; } };\nexport const later = 1;\nexport const extra = 2;\n',
      );
      assert.equal(rOk.clean, true, `Non-coercing expression "${expr}" should merge cleanly`);
    }

    // 6. P1-6: JSON 3-way merge preserves big integers (9007199254740993) and overflow numbers (1e400) byte-for-byte
    const jBig = callCapabilitySync('semantic-merge:three-way', {
      base_text: '{\n  "big": 9007199254740993,\n  "huge": 1e400,\n  "a": 1,\n  "b": 2\n}\n',
      ours_text: '{\n  "big": 9007199254740993,\n  "huge": 1e400,\n  "a": 10,\n  "b": 2\n}\n',
      theirs_text: '{\n  "big": 9007199254740993,\n  "huge": 1e400,\n  "a": 1,\n  "b": 20\n}\n',
      file_path: 'data.json',
    });
    assert.equal(jBig.clean, true);
    assert.ok(jBig.merged_text.includes('9007199254740993'), 'Big int lexeme must be preserved');
    assert.ok(jBig.merged_text.includes('1e400'), '1e400 lexeme must be preserved (not turned into null)');
    assert.ok(jBig.merged_text.includes('"a": 10') && jBig.merged_text.includes('"b": 20'));

    // 7. P2-1: Legacy main-present rollback refuses deleting unknown live -journal
    const p21Dir = path.join(tmpDir, 'p21');
    fs.mkdirSync(p21Dir, { recursive: true });
    const p21Db = path.join(p21Dir, 'leg.db');
    const d21 = openHubDb(p21Db); d21.close();
    const n21 = 'fedcba654321';
    fs.copyFileSync(p21Db, `${p21Db}.bak.${process.pid}.${n21}`);
    fs.writeFileSync(`${p21Db}-journal`, 'live-rollback-journal-bytes');
    fs.writeFileSync(`${p21Db}.restore-journal.${n21}.json`, JSON.stringify({ nonce: n21, pid: process.pid, targetExistedInitially: true, phase: 'swapping' }));
    const r21 = recoverInterruptedRestore({ target_db_path: p21Db, allowed_roots: [tmpDir] });
    assert.equal(r21.ok, false);
    assert.equal(r21.recovered, 0);
    assert.equal(fs.existsSync(`${p21Db}-journal`), true, 'Unknown live -journal must NOT be deleted on legacy rollback');

    // 8. P2-2: Overwrite canary removes stage on actual stage fsync failure and propagates cleanup warnings
    const p22Dir = path.join(tmpDir, 'p22');
    fs.mkdirSync(p22Dir, { recursive: true });
    const p22Snap = path.join(p22Dir, 'ov.db');
    const src22 = openHubDb(':memory:');
    callCapabilitySync('canary-upgrader:shadow-canary', { source_db: src22, snapshot_path: p22Snap, allowed_roots: [tmpDir] });
    const origOpen22 = fs.openSync;
    const origFsync2 = fs.fsyncSync;
    const stageFds = new Set();
    let stageFsyncInjected = false;
    try {
      fs.openSync = (p, ...rest) => {
        const fd = origOpen22(p, ...rest);
        if (String(p).includes('.stage.')) stageFds.add(fd);
        return fd;
      };
      fs.fsyncSync = (fd) => {
        if (stageFds.has(fd)) { stageFsyncInjected = true; throw Object.assign(new Error('stage ENOSPC'), { code: 'ENOSPC' }); }
        return origFsync2(fd);
      };
      assert.throws(() => callCapabilitySync('canary-upgrader:shadow-canary', { source_db: src22, snapshot_path: p22Snap, overwrite: true, allowed_roots: [tmpDir] }), /stage ENOSPC/);
    } finally { fs.openSync = origOpen22; fs.fsyncSync = origFsync2; }
    assert.equal(stageFsyncInjected, true, 'Stage fsync fault hook must actually fire on the stage descriptor');
    assert.equal(fs.readdirSync(p22Dir).filter((f) => f.includes('.stage.')).length, 0, 'Stage file must be removed when stage fsync fails');
    src22.close();

    // 9. P2-3 & P2-5: Released .restore.lock marker does NOT block openHubDb/openHubDbReadOnly; uppercase SRC rejected on case-insensitive FS
    const p23Db = path.join(tmpDir, 'released-open.db');
    const d23Init = openHubDb(p23Db); d23Init.close();
    fs.writeFileSync(`${p23Db}.restore.lock`, JSON.stringify({ token: 'tok', pid: 0, released: true, ts: 0 }));
    const d23Reopen = openHubDb(p23Db); d23Reopen.close();
    const d23Ro = openHubDbReadOnly(p23Db); assert.ok(d23Ro); d23Ro.close();
    if (isDirectoryCaseInsensitive(REPO_ROOT)) {
      assert.throws(() => reconcileModuleStatus({ repoRoot: REPO_ROOT, appRoot: tmpDir, statusPath: path.join(REPO_ROOT, 'SRC', 'evil.json'), changelogPath: path.join(tmpDir, 'cl.jsonl'), emit: true }), /tracked source directory/i);
    }

    // 10. P2-6: Named memory URIs skip mkdir, get distinct stream keys, skip cwd ownership metadata
    assert.equal(isSqliteMemoryTarget('file:nonexistent_dir_c11/mem?mode=memory'), true);
    assert.equal(isSqliteMemoryTarget('file:mem_c11_a?mode=memory&cache=shared'), true);
    const m1 = openHubDb('file:nonexistent_dir_c11/mem1?mode=memory');
    const m2 = openHubDb('file:nonexistent_dir_c11/mem2?mode=memory');
    try {
      assert.equal(fs.existsSync(path.resolve('nonexistent_dir_c11')), false, 'Named memory URI with directory must NOT call mkdir');
      assert.notEqual(getBusStreamKey(m1), getBusStreamKey(m2), 'Independent private named memory handles must have distinct stream keys');
      assert.equal(m1.prepare("SELECT value FROM hub_meta WHERE key = 'db_canonical_path'").get(), undefined, 'Memory URI must not store cwd db_canonical_path');
    } finally { m1.close(); m2.close(); }

    // 11. P2-7, P2-8, P2-9: Dual-Graph short read retention, unambiguous 320-char long-path migration + shared-prefix safety, detached code-graph edge retention
    const dgProj = path.join(tmpDir, 'dg-c11');
    fs.mkdirSync(dgProj, { recursive: true });
    fs.writeFileSync(path.join(dgProj, 'go.mod'), 'module example.com/c11\n\ngo 1.22\n');
    fs.mkdirSync(path.join(dgProj, 'pkg', 'a'), { recursive: true });
    fs.writeFileSync(path.join(dgProj, 'pkg', 'a', 'a.go'), 'package a\nfunc A() {}\n');
    fs.writeFileSync(path.join(dgProj, 'main.go'), 'package main\nimport "example.com/c11/pkg/a"\nfunc main() { a.A() }\n');
    fs.writeFileSync(path.join(dgProj, 'helper.mjs'), 'export const H = 1;\n');
    fs.writeFileSync(path.join(dgProj, 'app.mjs'), "import { H } from './helper.mjs';\nexport const A = H;\n");
    scanProjectAssets(db, { projectDir: dgProj, project: 'dg-c11', workspaceRoot: tmpDir, maxFiles: 50 });
    const g1 = listAssets(db, { project: 'dg-c11' });
    const appNode = g1.assets.find((a) => a.ref_path === 'app.mjs');
    const mainGoNode = g1.assets.find((a) => a.ref_path === 'main.go');
    assert.ok(g1.edges.some((e) => e.from_asset_id === appNode.asset_id && e.relation === 'depends_on'));
    assert.ok(g1.edges.some((e) => e.from_asset_id === mainGoNode.asset_id && e.relation === 'depends_on'));

    // P2-7: Simulated 3-byte short read on app.mjs ONLY (clean up fd on close) retains its depends_on edge
    const origOpenShort = fs.openSync;
    const origReadSync = fs.readSync;
    const origCloseShort = fs.closeSync;
    const appFdMap = new Map();
    const shortReadPaths = new Set();
    try {
      fs.openSync = (p, ...rest) => {
        const fd = origOpenShort(p, ...rest);
        if (path.basename(String(p)) === 'app.mjs') appFdMap.set(fd, path.basename(String(p)));
        return fd;
      };
      fs.readSync = (fd, buf, off, len, pos) => {
        const name = appFdMap.get(fd);
        if (name && pos === 0) { shortReadPaths.add(name); return origReadSync(fd, buf, off, Math.min(3, len), pos); }
        if (name && pos >= 3) return 0;
        return origReadSync(fd, buf, off, len, pos);
      };
      fs.closeSync = (fd) => { appFdMap.delete(fd); return origCloseShort(fd); };
      scanProjectAssets(db, { projectDir: dgProj, project: 'dg-c11', workspaceRoot: tmpDir, maxFiles: 50 });
    } finally { fs.openSync = origOpenShort; fs.readSync = origReadSync; fs.closeSync = origCloseShort; }
    assert.deepEqual([...shortReadPaths], ['app.mjs'], 'Short-read fault hook must affect ONLY app.mjs');
    const gShort = listAssets(db, { project: 'dg-c11' });
    assert.ok(gShort.edges.some((e) => e.from_asset_id === appNode.asset_id && e.relation === 'depends_on'), 'Short read must mark incomplete and retain prior scanner edges');

    // P2-9: Detaching code-graph retains prior Go depends_on edge
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: tmpDir, db, env: { COLLAB_HUB_DISABLE_MODULES: 'code-graph' } });
    scanProjectAssets(db, { projectDir: dgProj, project: 'dg-c11', workspaceRoot: tmpDir, maxFiles: 50 });
    const gDetached = listAssets(db, { project: 'dg-c11' });
    assert.ok(gDetached.edges.some((e) => e.from_asset_id === mainGoNode.asset_id && e.relation === 'depends_on'), 'Detached code-graph must retain prior Go depends_on edges');
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: tmpDir, db, env: {} });

    // P2-8: Direct upsert preserves distinct 320-char vs 330-char assets; explicit migration preserves asset_id & manual edge
    const longSeg = `${'a'.repeat(100)}/${'b'.repeat(100)}/${'c'.repeat(100)}/${'d'.repeat(30)}`;
    const full348 = `${longSeg}/unique_file.mjs`;
    const legacyTrunc = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'unique_file.mjs', refPath: full348.slice(0, 320) });
    const manualTarget = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'target.mjs', refPath: 'target.mjs' });
    linkAssets(db, { fromAssetId: legacyTrunc.asset_id, toAssetId: manualTarget.asset_id, relation: 'depends_on', meta: { manual: true } });
    const distinctDirect = upsertAsset(db, { project: 'dg-long-direct', kind: 'module', name: 'exact320.mjs', refPath: full348.slice(0, 320) });
    const distinct330 = upsertAsset(db, { project: 'dg-long-direct', kind: 'module', name: 'extra.mjs', refPath: `${full348.slice(0, 320)}_extra.mjs` });
    assert.notEqual(distinct330.asset_id, distinctDirect.asset_id, 'Direct upsertAsset must preserve distinct 320-char vs 330-char identities by default');
    const migrated = upsertAsset(db, { project: 'dg-long', kind: 'module', name: 'unique_file.mjs', refPath: full348, allowTruncatedMigration: true });
    assert.equal(migrated.asset_id, legacyTrunc.asset_id, 'Explicit unambiguous 348-char migration must migrate 320-char legacy row in place preserving asset_id');
    assert.equal(migrated.ref_path, full348);

    // 12. P2-10: Temporal memory preserves uniquely covered [8,10) suffix when surviving [3,8) starts earlier
    callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c11t', query: '' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c11_f1','c11t','S','r','F1','f1','f1','observed','2026-01-03T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-03T00:00:00.000Z',NULL),
      ('c11_f2','c11t','S','r','F2','f2','f2','observed','2026-01-05T00:00:00.000Z',NULL,'2026-01-05T00:00:00.000Z',NULL)`).run();
    callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c11t', src_entity: 'S', rel_type: 'r', dst_entity: 'F3', fact_text: 'f3', valid_at: '2026-01-10T00:00:00.000Z' });
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c11t', query: '', as_of: '2026-01-09T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['F2'], 'Uniquely covered [8,10) suffix must remain queryable on day 9');
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v7.0 Kernel #15: Wave C12 Pass-11 adversarial remediation matrix (atomic no-replace cutover, ambiguous legacy resume, EMFILE verified sync, SQLite URI parity, deep JSON dupes, JS merge, RO memory query_only, replay idempotency)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v7-c12-'));
  const db = openHubDb(':memory:');
  try {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, appRoot: tmpDir, db, env: {} });

    // 1. P1-1: Cutover refuses overwriting a recreated main database (atomic linkSync EEXIST + pre-cutover check)
    const p1Dir = path.join(tmpDir, 'c12-p1');
    fs.mkdirSync(p1Dir, { recursive: true });
    const p1Target = path.join(p1Dir, 'recreated.db');
    const p1Snap = path.join(p1Dir, 'snap.db');
    const sDb = new DatabaseSync(p1Snap); sDb.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('snap');"); sDb.close();
    const origLink = fs.linkSync;
    let recreatedWriter = false;
    try {
      fs.linkSync = (src, dst) => {
        if (!recreatedWriter && String(dst) === p1Target) {
          recreatedWriter = true;
          const w = new DatabaseSync(p1Target); w.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('writer_new');"); w.close();
        }
        return origLink(src, dst);
      };
      assert.throws(() => callCapabilitySync('canary-upgrader:safe-restore', { target_db_path: p1Target, snapshot_path: p1Snap, allowed_roots: [tmpDir] }), /TARGET_DB_CONCURRENT_WRITE_DETECTED/);
    } finally { fs.linkSync = origLink; }
    assert.equal(recreatedWriter, true);
    const chkW = new DatabaseSync(p1Target, { readOnly: true });
    try { assert.equal(chkW.prepare('SELECT v FROM t').get().v, 'writer_new', 'Recreated main must NOT be overwritten by cutover'); } finally { chkW.close(); }

    // 2. P1-2: Legacy rolling_back with BOTH mains present and unknown live -wal refuses mixing original main with replacement WAL
    const p2Dir = path.join(tmpDir, 'c12-p2');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2Target = path.join(p2Dir, 'ambig.db');
    const d2 = openHubDb(p2Target); d2.close();
    const n2 = '123456abcdef';
    fs.copyFileSync(p2Target, `${p2Target}.bak.${process.pid}.${n2}`);
    fs.writeFileSync(`${p2Target}-wal`, 'replacement-wal-bytes');
    fs.writeFileSync(`${p2Target}.restore-journal.${n2}.json`, JSON.stringify({ nonce: n2, pid: process.pid, targetExistedInitially: true, phase: 'rolling_back' }));
    const rAmb = recoverInterruptedRestore({ target_db_path: p2Target, allowed_roots: [tmpDir] });
    assert.equal(rAmb.ok, false);
    assert.equal(rAmb.recovered, 0);
    assert.equal(fs.existsSync(`${p2Target}-wal`), true);

    // 3. P1-3: Verified cleanup fails closed on EMFILE opening parent directory (never swallows operational errors)
    const p3Dir = path.join(tmpDir, 'c12-p3');
    fs.mkdirSync(p3Dir, { recursive: true });
    const p3Db = path.join(p3Dir, 'emfile.db');
    const d3 = openHubDb(p3Db); d3.close();
    const n3 = 'fedcba123456';
    const p3Bak = `${p3Db}.bak.${process.pid}.${n3}`;
    fs.copyFileSync(p3Db, p3Bak);
    fs.writeFileSync(`${p3Db}.restore-journal.${n3}.json`, JSON.stringify({ ...restoreFixtureIdentities(p3Db, n3, process.pid), nonce: n3, pid: process.pid, targetExistedInitially: true, phase: 'verified' }));
    const origOpen3 = fs.openSync;
    const origPlat3 = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      fs.openSync = (p, ...rest) => {
        if (path.resolve(String(p)) === path.resolve(p3Dir)) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
        return origOpen3(p, ...rest);
      };
      const rEmf = recoverInterruptedRestore({ target_db_path: p3Db, allowed_roots: [tmpDir] });
      assert.equal(rEmf.ok, false, 'EMFILE on verified parent-dir sync must block destructive cleanup');
      assert.equal(fs.existsSync(p3Bak), true);
    } finally { fs.openSync = origOpen3; if (origPlat3) Object.defineProperty(process, 'platform', origPlat3); }

    // 4. P1-6, P2-5 & P3-1: Semantic merge JS & deep JSON duplicate keys & passive expressions
    const mergeJs = (b, o, t) => callCapabilitySync('semantic-merge:three-way', { base_text: b, ours_text: o, theirs_text: t, file_path: 'm.mjs' });
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst box = { toString() { return opt; } };\nexport const opt = { [box]() {} };\n', 'export const a = 1;\nexport const b = 2;\n').clean, false, 'Computed method key TDZ must conflict');
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst h = { toString() { return opt; } };\nexport const opt = {}[h];\n', 'export const a = 1;\nexport const b = 2;\n').clean, false, '{}[h] coercion TDZ must conflict');
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst o = { get "p"() { return opt; } };\nconst al = o;\nexport const opt = al.p;\n', 'export const a = 1;\nexport const b = 2;\n').clean, false, 'Quoted getter through alias must conflict');
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nfunction r() { return from; }\nexport const from = r();\n', 'export const a = 1;\nexport const b = 2;\n').clean, false, 'Contextual keyword binding "from" TDZ must conflict');
    assert.equal(mergeJs('const $in = 1;\nexport const later = 2;\n', 'const $in = 1;\nexport const ok = $in;\nexport const later = 2;\n', 'const $in = 1;\nexport const later = 2;\nexport const z = 3;\n').clean, true, 'Passive $in identifier must merge cleanly');
    assert.equal(mergeJs('const h = { get p() { return later; } };\nconst other = { v: 1 };\nexport const later = 2;\n', 'const h = { get p() { return later; } };\nconst other = { v: 1 };\nexport const ok = h === other.v;\nexport const later = 2;\n', 'const h = { get p() { return later; } };\nconst other = { v: 1 };\nexport const later = 2;\nexport const z = 3;\n').clean, true, 'Strict comparison against another object property must merge cleanly');
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nexport const __collabhub_default_export__ = 9;\nexport default 42;\n', 'export const a = 1;\nexport const b = 2;\n').clean, true, 'User binding __collabhub_default_export__ must not collide with syntax validation');
    // P2-5: Top-level and nested duplicate JSON keys rejected terminally (even on fast-forward)
    assert.equal(callCapabilitySync('semantic-merge:three-way', { base_text: '{"a":1,"a":2}', ours_text: '{"a":1,"a":2}', theirs_text: '{"a":1,"a":2}', file_path: 'dup.json' }).clean, false);
    assert.equal(callCapabilitySync('semantic-merge:three-way', { base_text: '{"n":{"k":1,"k":2},"x":1}', ours_text: '{"n":{"k":1,"k":2},"x":2}', theirs_text: '{"n":{"k":1,"k":2},"x":1,"y":3}', file_path: 'dup.json' }).clean, false);

    // 5. P2-6 & P2-7: SQLite URI memory classifier parity & read-only memory handle enforces query_only = ON
    assert.equal(isSqliteMemoryTarget('file:a?mode=%6Demory'), true);
    assert.equal(isSqliteMemoryTarget('file:b?mode=memory&mode=rwc'), false);
    assert.equal(isSqliteMemoryTarget('file:c?mode=rwc&mode=memory'), true);
    assert.equal(isSqliteMemoryTarget('file:d?mode=MEMORY'), false);
    assert.equal(isSqliteMemoryTarget('file:%3Amemory%3A'), true);
    assert.equal(isSqliteMemoryTarget('FILE:e?mode=memory'), false);
    const sharedUri = `file:c12_ro_${Date.now()}?mode=memory&cache=shared`;
    const rwShared = openHubDb(sharedUri);
    const roShared = openHubDbReadOnly(sharedUri);
    try {
      assert.throws(() => roShared.exec('CREATE TABLE evil (id INTEGER);'), /readonly/i, 'Read-only named-memory handle must enforce PRAGMA query_only = ON');
    } finally { roShared.close(); rwShared.close(); }

    // 6. P2-10: Replaying identical bounded A@5 preserves edge ID and [5,8) gap before B@10
    callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c12t', query: '' });
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c12_a5','c12t','S','r','A','a','a','observed','2026-01-05T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c12_b10','c12t','S','r','B','b','b','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    const replayRes = callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c12t', src_entity: 'S', rel_type: 'r', dst_entity: 'A', fact_text: 'a', valid_at: '2026-01-05T00:00:00.000Z' });
    assert.equal(replayRes.edge_id, 'c12_a5', 'Replaying identical bounded A@5 must preserve its original edge_id');
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c12t', query: '', as_of: '2026-01-09T00:00:00.000Z' }).results, [], 'Day 9 must remain empty after replaying bounded A@5');

    // 7. Wave C13 additions: parenthesized receiver (holder).p / (holder)?.p, get"p"(), invalid JSON shortcut rejection, encoded NUL URI rejection, right-anchored journal name, mismatched targetBase rejection, deterministic temporal overlap replay
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst h = { get p() { return opt; } };\nexport const opt = (h).p;\n', 'export const a = 1;\nexport const b = 2;\n').clean, false);
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst h = { get p() { return opt; } };\nexport const opt = (h)?.p;\n', 'export const a = 1;\nexport const b = 2;\n').clean, false);
    assert.equal(mergeJs('export const a = 1;\n', 'export const a = 1;\nconst h = { get"p"() { return opt; } };\nexport const opt = h.p;\n', 'export const a = 1;\nexport const b = 2;\n').clean, false);
    assert.equal(callCapabilitySync('semantic-merge:three-way', { base_text: '{invalid', ours_text: '{"a":1}', theirs_text: '{"a":1}', file_path: 'bad.json' }).clean, false);
    assert.throws(() => isSqliteMemoryTarget('file:a?mode%00x=1&mode=memory'), /INVALID_SQLITE_URI/);
    const pC13Dir = path.join(tmpDir, 'c13-j');
    fs.mkdirSync(pC13Dir, { recursive: true });
    const weirdDb = path.join(pC13Dir, 'foo.restore-journal.x.db');
    const wd = openHubDb(weirdDb); wd.close();
    const nW = 'aabbccddeeff';
    fs.copyFileSync(weirdDb, `${weirdDb}.bak.${process.pid}.${nW}`);
    fs.writeFileSync(`${weirdDb}.restore-journal.${nW}.json`, JSON.stringify({ ...restoreFixtureIdentities(weirdDb, nW, process.pid), nonce: nW, pid: process.pid, targetBase: path.basename(weirdDb), targetExistedInitially: true, originalSidecars: [], phase: 'swapping' }));
    const rwWeird = recoverInterruptedRestore({ target_db_path: weirdDb, allowed_roots: [tmpDir], after_writers_stopped: 'rollback' });
    assert.equal(rwWeird.ok, true);
    assert.equal(rwWeird.recovered, 1);
    const misDb = path.join(pC13Dir, 'hub.db');
    const md = openHubDb(misDb); md.close();
    fs.writeFileSync(`${misDb}.restore-journal.${nW}.json`, JSON.stringify({ nonce: nW, pid: process.pid, targetBase: 'unrelated.db', targetExistedInitially: true, originalSidecars: [], phase: 'swapping' }));
    const rMis = recoverInterruptedRestore({ target_db_path: misDb, allowed_roots: [tmpDir] });
    assert.equal(rMis.ok, false);
    assert.equal(fs.existsSync(misDb), true, 'Mismatched targetBase must NEVER delete hub.db');

    // Deterministic overlap replay: [5,8) + [5,10) before B@10 keeps day 9 = A regardless of insertion order
    db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES
      ('c13_short','c13t','S','r','A','a','a','observed','2026-01-05T00:00:00.000Z','2026-01-08T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c13_long','c13t','S','r','A','a','a','observed','2026-01-05T00:00:00.000Z','2026-01-10T00:00:00.000Z','2026-01-05T00:00:00.000Z',NULL),
      ('c13_b10','c13t','S','r','B','b','b','observed','2026-01-10T00:00:00.000Z',NULL,'2026-01-10T00:00:00.000Z',NULL)`).run();
    const repOv = callCapabilitySync('temporal-memory:upsert-fact', { db, project_scope: 'c13t', src_entity: 'S', rel_type: 'r', dst_entity: 'A', fact_text: 'a', valid_at: '2026-01-05T00:00:00.000Z' });
    assert.equal(repOv.edge_id, 'c13_long');
    assert.deepEqual(callCapabilitySync('temporal-memory:query-rrf', { db, project_scope: 'c13t', query: '', as_of: '2026-01-09T00:00:00.000Z' }).results.map((r) => r.dst_entity), ['A']);
  } finally {
    resetKernelBootState();
    bootAllEnabledPacks({ repoRoot: REPO_ROOT, env: {} });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
