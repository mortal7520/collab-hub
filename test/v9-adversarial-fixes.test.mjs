/**
 * CollabHub v9.0 — Adversarial Regression Matrix for Wave 1–4 Fixes & Cache Invalidation
 *
 * Covers every P0/P1/P2 cache-invalidation, concurrency, authorizer, and security boundary
 * introduced during the v9 first-principles overhaul.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadPolicy, resolveProjectDir } from '../src/config.mjs';
import { getTableEpochKey, openHubDb } from '../src/db.mjs';
import { analyzeArchitectureHealth, computeBlastRadius, rankAssetsPageRank, scanProjectAssets, upsertAsset } from '../src/dual-graph.mjs';
import { detectPackImportViolations } from '../src/kernel/pack-imports.mjs';
import { runInTx } from '../src/kernel/util.mjs';
import { auditDeliverableQuality } from '../src/quality-gate.mjs';
import { semanticThreeWayMerge } from '../src/packs/semantic-merge/index.mjs';
import { ensureTemporalMemorySchema, queryTemporalFactsRrf, upsertTemporalFact } from '../src/packs/temporal-memory/index.mjs';
import { computeAgentTelemetry } from '../src/telemetry.mjs';

function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('v9 temporal-memory inverted index invalidates immediately on upsert, raw DML, DDL, tx, and setAuthorizer', () => {
  const tmp = makeTmp('ch-v9-tm-');
  const db = openHubDb(path.join(tmp.dir, 'tm.db'));
  try {
    ensureTemporalMemorySchema(db);
    upsertTemporalFact({ db, project_scope: 'alpha', src_entity: 'api', rel_type: 'uses', dst_entity: 'sqlite', fact_text: 'primary cache engine', trust_tier: 'verified' });
    const r1 = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(r1.results.length, 1);
    assert.equal(r1.results[0].dst_entity, 'sqlite');

    // Warm hit returns identical data
    const r2 = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.deepEqual(r2.results.map((r) => r.edge_id), r1.results.map((r) => r.edge_id));

    // Upsert invalidates immediately
    upsertTemporalFact({ db, project_scope: 'alpha', src_entity: 'worker', rel_type: 'uses', dst_entity: 'wal', fact_text: 'primary cache batcher', trust_tier: 'verified' });
    const r3 = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(r3.results.length, 2);

    // Raw SQL DELETE invalidates immediately
    db.prepare('DELETE FROM p_temporal_edges WHERE dst_entity = ?').run('wal');
    const r4 = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(r4.results.length, 1);
    assert.equal(r4.results[0].dst_entity, 'sqlite');

    // Active transaction bypasses inverted index so uncommitted writes are visible
    db.exec('BEGIN;');
    db.prepare("INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES ('tx_1', 'alpha', 'tx', 'uses', 'mem', 'primary cache tx', 'primary cache tx', 'observed', '2026-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z', NULL)").run();
    const rTx = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(rTx.results.length, 2);
    db.exec('ROLLBACK;');
    const rAfterRb = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(rAfterRb.results.length, 1);

    // Authorizer bypasses in-memory cache so SQLite DENY is enforced
    let authCalls = 0;
    db.setAuthorizer((action, tbl) => {
      authCalls += 1;
      if (tbl === 'p_temporal_edges') return 1; // SQLITE_DENY
      return 0;
    });
    try {
      assert.throws(() => queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 }));
      assert.ok(authCalls > 0);
    } finally {
      db.setAuthorizer(null);
    }

    // DROP TABLE invalidates SCHEMA_READY_EPOCH so ensureTemporalMemorySchema recreates cleanly
    db.exec('DROP TABLE p_temporal_edges;');
    const rRecreated = queryTemporalFactsRrf({ db, project_scope: 'alpha', query: 'primary cache', limit: 5 });
    assert.equal(rRecreated.results.length, 0);
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v9 Dual-Graph per-table dirty epochs: unrelated writes keep cache warm, asset writes & triggers invalidate immediately', () => {
  const tmp = makeTmp('ch-v9-dg-');
  const db = openHubDb(path.join(tmp.dir, 'dg.db'));
  try {
    const proj = path.join(tmp.dir, 'proj');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'a.mjs'), "import { b } from './b.mjs';\nexport const a = () => b();\n");
    fs.writeFileSync(path.join(proj, 'src', 'b.mjs'), 'export const b = () => 42;\n');

    scanProjectAssets(db, { projectDir: proj, project: 'p1', workspaceRoot: tmp.dir });
    const r1 = rankAssetsPageRank(db, { project: 'p1', limit: 10 });
    assert.ok(r1.assets.length >= 2);

    // Unrelated write to hub_meta must keep exact result
    db.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('unrelated_k', '1', '2026-01-01')").run();
    const r2 = rankAssetsPageRank(db, { project: 'p1', limit: 10 });
    assert.deepEqual(r2.assets.map((a) => a.asset_id), r1.assets.map((a) => a.asset_id));

    // Direct asset write must immediately invalidate PageRank and Blast Radius
    upsertAsset(db, { project: 'p1', kind: 'module', name: 'c.mjs', refPath: 'src/c.mjs' });
    const r3 = rankAssetsPageRank(db, { project: 'p1', limit: 10 });
    assert.ok(r3.assets.some((a) => a.ref_path === 'src/c.mjs'));
    const br = computeBlastRadius(db, { project: 'p1', targetAssets: ['src/b.mjs'], maxDepth: 2 });
    assert.ok(br.direct_dependents.some((a) => a.ref_path === 'src/a.mjs'));

    // Custom trigger falls back to total_changes()
    db.exec('CREATE TRIGGER tr_test_noop AFTER INSERT ON hub_meta BEGIN SELECT 1; END;');
    assert.equal(db.__hasCustomTriggers, true);

    // Telemetry cache must invalidate immediately on tasks INSERT (not just Dual-Graph tables!)
    const dbT = openHubDb(path.join(tmp.dir, 'tel.db'));
    try {
      const now = new Date().toISOString();
      dbT.prepare("INSERT INTO tasks (task_id, member, role, channel, title, prompt, project_dir, state, created_at, updated_at) VALUES ('t1', 'codex', 'implementer', 'cli', 'T1', 'p', ?, 'completed', ?, ?)").run(proj, now, now);
      assert.equal(computeAgentTelemetry(dbT, { days: 30 }).total_tasks, 1);
      dbT.prepare("INSERT INTO tasks (task_id, member, role, channel, title, prompt, project_dir, state, created_at, updated_at) VALUES ('t2', 'codex', 'implementer', 'cli', 'T2', 'p', ?, 'completed', ?, ?)").run(proj, now, now);
      assert.equal(computeAgentTelemetry(dbT, { days: 30 }).total_tasks, 2);
    } finally { dbT.close(); }
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('v9 settled-stat caches invalidate immediately on synchronous file edits (loadPolicy, arch-health, pack-imports, semantic-merge)', () => {
  const tmp = makeTmp('ch-v9-fs-');
  try {
    // 1. loadPolicy immediate invalidation on write
    const polFile = path.join(tmp.dir, 'policy.json');
    fs.writeFileSync(polFile, JSON.stringify({ approvalPolicy: { mode: 'manual_compat' } }));
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(polFile, past, past);
    assert.equal(loadPolicy(polFile).approvalPolicy.mode, 'manual_compat');
    fs.writeFileSync(polFile, JSON.stringify({ approvalPolicy: { mode: 'strict_manual' } }));
    assert.equal(loadPolicy(polFile).approvalPolicy.mode, 'strict_manual');

    // 2. analyzeArchitectureHealth immediate invalidation on sync write
    const proj = path.join(tmp.dir, 'app');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    const aFile = path.join(proj, 'src', 'a.mjs');
    const bFile = path.join(proj, 'src', 'b.mjs');
    fs.writeFileSync(aFile, "import { b } from './b.mjs';\nexport const a = () => b();\n");
    fs.writeFileSync(bFile, 'export const b = () => 1;\n');
    const a1 = analyzeArchitectureHealth(null, { projectDir: proj, workspaceRoot: tmp.dir, persistScan: false });
    assert.equal(a1.circular_count, 0);
    // Introduce cycle synchronously in same tick
    fs.writeFileSync(bFile, "import { a } from './a.mjs';\nexport const b = () => a();\n");
    const a2 = analyzeArchitectureHealth(null, { projectDir: proj, workspaceRoot: tmp.dir, persistScan: false });
    assert.equal(a2.circular_count, 1);

    // 3. detectPackImportViolations LRU invalidates on changed content
    const packsRoot = path.join(tmp.dir, 'src', 'packs');
    const fakePackFile = path.join(packsRoot, 'demo', 'index.mjs');
    assert.deepEqual(detectPackImportViolations(fakePackFile, "import fs from 'node:fs';\n", packsRoot, 'demo'), []);
    assert.deepEqual(detectPackImportViolations(fakePackFile, "import x from '../other/index.mjs';\n", packsRoot, 'demo'), ['other']);
    assert.deepEqual(detectPackImportViolations(fakePackFile, "import lodash from 'lodash';\n", packsRoot, 'demo'), ['external-dep:lodash']);

    // 4. semanticThreeWayMerge LRU distinguishes mutated inputs and never shares mutable objects
    const base = 'export function f(x) { return x + 1; }\nexport function g(x) { return x + 2; }\n';
    const ours = base.replace('x + 1', 'x + 10');
    const theirs = base.replace('x + 2', 'x + 20');
    const m1 = semanticThreeWayMerge({ file_path: 'a.mjs', base_text: base, ours_text: ours, theirs_text: theirs });
    const m2 = semanticThreeWayMerge({ file_path: 'a.mjs', base_text: base, ours_text: ours, theirs_text: theirs });
    assert.equal(m1.clean, true);
    assert.ok(m1.merged_text.includes('x + 10') && m1.merged_text.includes('x + 20'));
    assert.equal(m2.merged_text, m1.merged_text);
    const mConflict = semanticThreeWayMerge({ file_path: 'a.mjs', base_text: base, ours_text: ours, theirs_text: base.replace('x + 1', 'x + 99') });
    assert.equal(mConflict.clean, false);

    // 5. resolveProjectDir still rejects escapes
    assert.throws(() => resolveProjectDir(path.join(tmp.dir, '..', 'outside'), { workspaceRoot: tmp.dir }));

    // 6. Codex adversarial review regressions (P1-1, P2-1..P2-7)
    // P2-4: ECMAScript Unicode whitespace (U+2003) in bare import detection
    assert.deepEqual(detectPackImportViolations(fakePackFile, "import\u2003'../other/index.mjs';\n", packsRoot, 'demo'), ['other']);
    // P2-5: Distinct lone UTF-16 surrogates must not collide in semanticThreeWayMerge cache
    const s1 = semanticThreeWayMerge({ file_path: 'u.json', base_text: '{"a":"x"}', ours_text: '{"a":"\uD800"}', theirs_text: '{"a":"x"}' });
    const s2 = semanticThreeWayMerge({ file_path: 'u.json', base_text: '{"a":"x"}', ours_text: '{"a":"\uD801"}', theirs_text: '{"a":"x"}' });
    assert.notEqual(s1.merged_text, s2.merged_text);
    // P2-7: Explicit files list with only directory/oversized entries must report skipped_files & coverage_complete=false
    fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
    const qDirOnly = auditDeliverableQuality(null, { projectDir: proj, workspaceRoot: tmp.dir, files: ['sub'] });
    assert.equal(qDirOnly.coverage_complete, false);
    assert.equal(qDirOnly.skipped_files, 1);
    assert.ok(qDirOnly.warning);
  } finally {
    tmp.cleanup();
  }
});

test('v9 Codex review DB regressions: disallowNested tx, prepared/pre-existing triggers, rollback epoch, setReturnArrays isolation', () => {
  const tmp = makeTmp('ch-v9-codex-db-');
  const dbPath = path.join(tmp.dir, 'c.db');
  const db = openHubDb(dbPath);
  try {
    assert.equal(Boolean(db.__hasCustomTriggers), false, 'clean DB with built-in triggers only must NOT set __hasCustomTriggers');
    // P1-1: disallowNested rejects outer transaction
    db.exec('BEGIN;');
    assert.throws(() => runInTx(db, () => 1, 'IMMEDIATE', { disallowNested: true }), { code: 'TX_ALREADY_ACTIVE' });
    // P2-2: getTableEpochKey returns null inside transaction and advances on ROLLBACK
    assert.equal(getTableEpochKey(db, ['tasks']), null);
    const kBefore = (db.exec('ROLLBACK;'), getTableEpochKey(db, ['tasks']));
    db.exec('BEGIN;');
    db.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('rb', '1', '2026-01-01')").run();
    db.exec('ROLLBACK;');
    assert.notEqual(getTableEpochKey(db, ['tasks']), kBefore);

    // P2-6: setReturnArrays on one prepared statement must not leak to subsequent prepare() callers
    db.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('k_arr', 'v_arr', '2026-01-01')").run();
    const q = 'SELECT value FROM hub_meta WHERE key = ?';
    const stArr = db.prepare(q);
    stArr.setReturnArrays(true);
    assert.deepEqual(stArr.get('k_arr'), ['v_arr']);
    assert.deepEqual({ ...db.prepare(q).get('k_arr') }, { value: 'v_arr' });

    // P2-1: prepared CREATE TRIGGER sets __hasCustomTriggers and persists across reopen
    db.prepare('CREATE TRIGGER tr_prep_custom AFTER INSERT ON hub_meta BEGIN SELECT 1; END;').run();
    assert.equal(db.__hasCustomTriggers, true);
  } finally { db.close(); }

  const db2 = openHubDb(dbPath);
  try {
    assert.equal(db2.__hasCustomTriggers, true, 'pre-existing custom trigger must be detected on reopen');
  } finally {
    db2.close();
    tmp.cleanup();
  }
});
