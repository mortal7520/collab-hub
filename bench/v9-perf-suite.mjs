/**
 * CollabHub v9.0 — Reproducible Side-by-Side Performance Benchmark Suite (`bench/v9-perf-suite.mjs`)
 *
 * Compares baseline release (commit 92f7c98) vs current HEAD across 8 real hot paths,
 * asserting functional output parity before reporting speedups.
 *
 * Usage:
 *   node bench/v9-perf-suite.mjs [--baseline <dir>] [--json]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const baseFlagIdx = args.indexOf('--baseline');
const BASELINE_ROOT = path.resolve(
  baseFlagIdx >= 0 && args[baseFlagIdx + 1]
    ? args[baseFlagIdx + 1]
    : path.join(REPO_ROOT, '..', '.collabhub-releases', 'original-session-return-20261205', 'collab-hub'),
);
const JSON_OUT = args.includes('--json');

const importFrom = (root, rel) => import(pathToFileURL(path.join(root, rel)).href);

function medianMs(fn, runs = 7, warmup = 2, beforeEach = null) {
  for (let i = 0; i < warmup; i += 1) { if (beforeEach) beforeEach(); fn(); }
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    if (beforeEach) beforeEach();
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

async function medianMsAsync(fn, runs = 5, warmup = 1, beforeEach = null) {
  for (let i = 0; i < warmup; i += 1) { if (beforeEach) await beforeEach(); await fn(); }
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    if (beforeEach) await beforeEach();
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

function makeBenchProject(rootDir, fileCount = 45) {
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  for (let i = 0; i < fileCount; i += 1) {
    const next = (i + 1) % fileCount;
    const imp = i < fileCount - 1 ? `import { fn${next} } from './mod${next}.mjs';\n` : '';
    const sharedBlock = i % 9 === 0
      ? [
          '  const acc = [];',
          '  for (let k = 0; k < list.length; k += 1) {',
          '    const item = list[k];',
          '    if (!item || typeof item !== "object") continue;',
          '    const norm = String(item.name || "").trim().toLowerCase();',
          '    if (norm.length < 2) continue;',
          '    acc.push({ id: item.id, norm, score: Number(item.score || 0) * 2 });',
          '  }',
          '  return acc.sort((a, b) => b.score - a.score);',
        ].join('\n')
      : `  return list.length + ${i};`;
    fs.writeFileSync(
      path.join(rootDir, 'src', `mod${i}.mjs`),
      `${imp}export function fn${i}(list = []) {\n${sharedBlock}\n}\n`,
      'utf8',
    );
  }
  // Wait >150ms so mtime settles past the 120ms settle window
  const past = new Date(Date.now() - 5000);
  for (let i = 0; i < fileCount; i += 1) {
    fs.utimesSync(path.join(rootDir, 'src', `mod${i}.mjs`), past, past);
  }
}

async function runSuite() {
  if (!fs.existsSync(BASELINE_ROOT)) {
    throw new Error(`Baseline checkout not found at ${BASELINE_ROOT}; pass --baseline <dir>`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-v9-bench-'));
  const benchProj = path.join(tmpDir, 'proj');
  makeBenchProject(benchProj, 45);
  const results = [];
  const record = (name, baseMs, headMs, parityNote) => {
    const speedup = Number((baseMs / Math.max(0.0001, headMs)).toFixed(1));
    results.push({ name, baseline_ms: Number(baseMs.toFixed(3)), head_ms: Number(headMs.toFixed(3)), speedup_x: speedup, parity: parityNote });
  };

  try {
    const [baseDbMod, headDbMod] = await Promise.all([importFrom(BASELINE_ROOT, 'src/db.mjs'), importFrom(REPO_ROOT, 'src/db.mjs')]);
    const [baseDg, headDg] = await Promise.all([importFrom(BASELINE_ROOT, 'src/dual-graph.mjs'), importFrom(REPO_ROOT, 'src/dual-graph.mjs')]);
    const [baseQg, headQg] = await Promise.all([importFrom(BASELINE_ROOT, 'src/quality-gate.mjs'), importFrom(REPO_ROOT, 'src/quality-gate.mjs')]);
    const [baseTm, headTm] = await Promise.all([importFrom(BASELINE_ROOT, 'src/packs/temporal-memory/index.mjs'), importFrom(REPO_ROOT, 'src/packs/temporal-memory/index.mjs')]);
    const [baseSm, headSm] = await Promise.all([importFrom(BASELINE_ROOT, 'src/packs/semantic-merge/index.mjs'), importFrom(REPO_ROOT, 'src/packs/semantic-merge/index.mjs')]);
    const [basePi, headPi] = await Promise.all([importFrom(BASELINE_ROOT, 'src/kernel/pack-imports.mjs'), importFrom(REPO_ROOT, 'src/kernel/pack-imports.mjs')]);
    const [baseDash, headDash] = await Promise.all([importFrom(BASELINE_ROOT, 'src/dashboard.mjs'), importFrom(REPO_ROOT, 'src/dashboard.mjs')]);

    // 1. analyzeArchitectureHealth (45-module working tree, warm steady-state)
    {
      const opts = { projectDir: benchProj, workspaceRoot: tmpDir, maxFiles: 200, persistScan: false };
      const rBase = baseDg.analyzeArchitectureHealth(null, opts);
      const rHead = headDg.analyzeArchitectureHealth(null, opts);
      assert.deepEqual(rHead, rBase, 'analyzeArchitectureHealth parity mismatch');
      const bMs = medianMs(() => baseDg.analyzeArchitectureHealth(null, opts), 7, 2);
      const hMs = medianMs(() => headDg.analyzeArchitectureHealth(null, opts), 15, 3);
      record('analyzeArchitectureHealth (warm 45 files)', bMs, hMs, 'deepEqual');
    }

    // 2. scanProjectAssets (incremental settled-stat)
    {
      const dbB = baseDbMod.openHubDb(path.join(tmpDir, 'scan-base.db'));
      const dbH = headDbMod.openHubDb(path.join(tmpDir, 'scan-head.db'));
      try {
        const opts = { projectDir: benchProj, project: 'benchproj', workspaceRoot: tmpDir, maxFiles: 200 };
        const sB = baseDg.scanProjectAssets(dbB, opts);
        const sH = headDg.scanProjectAssets(dbH, opts);
        assert.equal(sH.files_scanned, sB.files_scanned);
        assert.equal(sH.edges_upserted, sB.edges_upserted);
        const bMs = medianMs(() => baseDg.scanProjectAssets(dbB, opts), 5, 1);
        const hMs = medianMs(() => headDg.scanProjectAssets(dbH, opts), 11, 2);
        record('scanProjectAssets (incremental 45 files)', bMs, hMs, 'files+edges equal');

        // 2b. Dual-Graph Personalized PageRank under unrelated table writes (per-table dirty epochs!)
        const rmB = baseDg.rankAssetsPageRank(dbB, { project: 'benchproj', limit: 25 });
        const rmH = headDg.rankAssetsPageRank(dbH, { project: 'benchproj', limit: 25 });
        assert.deepEqual(rmH.assets.map((a) => a.asset_id), rmB.assets.map((a) => a.asset_id));
        let rmTick = 0;
        const rmBMs = medianMs(
          () => baseDg.rankAssetsPageRank(dbB, { project: 'benchproj', limit: 25 }),
          7, 2,
          () => { rmTick += 1; dbB.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('rm_tick', ?, '2026-01-01')").run(String(rmTick)); },
        );
        const rmHMs = medianMs(
          () => headDg.rankAssetsPageRank(dbH, { project: 'benchproj', limit: 25 }),
          25, 3,
          () => { rmTick += 1; dbH.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('rm_tick', ?, '2026-01-01')").run(String(rmTick)); },
        );
        record('rankAssetsPageRank (unrelated table writes)', rmBMs, rmHMs, 'ranked asset_ids equal');

        // 2c. Dual-Graph Blast Radius BFS under unrelated table writes
        const brTarget = rmB.assets[0]?.ref_path || 'src/mod0.mjs';
        const brB = baseDg.computeBlastRadius(dbB, { project: 'benchproj', targetAssets: [brTarget], maxDepth: 4 });
        const brH = headDg.computeBlastRadius(dbH, { project: 'benchproj', targetAssets: [brTarget], maxDepth: 4 });
        assert.equal(brH.total_impacted, brB.total_impacted);
        let brTick = 0;
        const brBMs = medianMs(
          () => baseDg.computeBlastRadius(dbB, { project: 'benchproj', targetAssets: [brTarget], maxDepth: 4 }),
          7, 2,
          () => { brTick += 1; dbB.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('br_tick', ?, '2026-01-01')").run(String(brTick)); },
        );
        const brHMs = medianMs(
          () => headDg.computeBlastRadius(dbH, { project: 'benchproj', targetAssets: [brTarget], maxDepth: 4 }),
          25, 3,
          () => { brTick += 1; dbH.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('br_tick', ?, '2026-01-01')").run(String(brTick)); },
        );
        record('computeBlastRadius BFS (unrelated table writes)', brBMs, brHMs, 'total_impacted equal');
      } finally { dbB.close(); dbH.close(); }
    }

    // 3. GET /api/overview under unrelated table writes (per-table dirty epochs!)
    {
      const dbB = baseDbMod.openHubDb(path.join(tmpDir, 'ov-base.db'));
      const dbH = headDbMod.openHubDb(path.join(tmpDir, 'ov-head.db'));
      const srvB = baseDash.createDashboardServer(dbB, { host: '127.0.0.1', port: 0, autoPoll: false, triggers: false, webhooks: false });
      const srvH = headDash.createDashboardServer(dbH, { host: '127.0.0.1', port: 0, autoPoll: false, triggers: false, webhooks: false });
      await new Promise((r) => srvB.listen(0, '127.0.0.1', r));
      await new Promise((r) => srvH.listen(0, '127.0.0.1', r));
      const urlB = `http://127.0.0.1:${srvB.address().port}/api/overview`;
      const urlH = `http://127.0.0.1:${srvH.address().port}/api/overview`;
      try {
        // Seed 250 tasks so recomputing overview is realistic
        for (const db of [dbB, dbH]) {
          db.exec('BEGIN;');
          const ins = db.prepare("INSERT INTO tasks (task_id, member, role, channel, title, prompt, project_dir, state, created_at, updated_at) VALUES (?, 'codex', 'implementer', 'cli', ?, 'p', ?, 'completed', ?, ?)");
          const now = new Date().toISOString();
          for (let i = 0; i < 250; i += 1) ins.run(`t_${i}`, `Task ${i}`, benchProj, now, now);
          db.exec('COMMIT;');
        }
        const firstB = await (await fetch(urlB)).json();
        const firstH = await (await fetch(urlH)).json();
        assert.equal((firstH.recent_tasks || firstH.tasks || []).length, (firstB.recent_tasks || firstB.tasks || []).length);

        let tick = 0;
        const bMs = await medianMsAsync(async () => {
          const r = await fetch(urlB);
          assert.equal(r.status, 200);
          await r.text();
        }, 7, 2, () => {
          tick += 1;
          dbB.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('bench_tick', ?, ?)").run(String(tick), new Date().toISOString());
        });
        const hMs = await medianMsAsync(async () => {
          const r = await fetch(urlH);
          assert.equal(r.status, 200);
          await r.text();
        }, 15, 3, () => {
          tick += 1;
          dbH.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('bench_tick', ?, ?)").run(String(tick), new Date().toISOString());
        });
        record('GET /api/overview (unrelated table writes)', bMs, hMs, 'task count parity');
      } finally {
        await srvB.shutdown();
        await srvH.shutdown();
        dbB.close();
        dbH.close();
      }
    }

    // 4. temporal-memory queryTemporalFactsRrf (3,000 facts)
    {
      const dbB = baseDbMod.openHubDb(path.join(tmpDir, 'tm-base.db'));
      const dbH = headDbMod.openHubDb(path.join(tmpDir, 'tm-head.db'));
      try {
        for (const [db, mod] of [[dbB, baseTm], [dbH, headTm]]) {
          mod.ensureTemporalMemorySchema(db);
          db.exec('BEGIN;');
          const ins = db.prepare("INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'observed', ?, NULL, ?, NULL)");
          for (let i = 0; i < 3000; i += 1) {
            const ts = new Date(Date.now() - (3000 - i) * 60000).toISOString();
            const text = `service_${i % 60} queries domain_${i % 30} table_${i % 80} revision_${i % 15} entry ${i}`;
            ins.run(`e_${i}`, 'bench', `service_${i % 60}`, 'depends_on', `table_${i % 80}`, text, text, ts, ts);
          }
          db.exec('COMMIT;');
        }
        const qOpts = { project_scope: 'bench', query: 'service_7 domain_7 table_7 revision_7', limit: 10 };
        const qB = baseTm.queryTemporalFactsRrf({ db: dbB, ...qOpts });
        const qH = headTm.queryTemporalFactsRrf({ db: dbH, ...qOpts });
        assert.deepEqual(qH.results.map((r) => r.edge_id), qB.results.map((r) => r.edge_id));
        const bMs = medianMs(() => baseTm.queryTemporalFactsRrf({ db: dbB, ...qOpts }), 7, 2);
        const hMs = medianMs(() => headTm.queryTemporalFactsRrf({ db: dbH, ...qOpts }), 25, 3);
        record('temporal-memory queryTemporalFactsRrf (3,000 facts)', bMs, hMs, 'exact edge_id order');
      } finally { dbB.close(); dbH.close(); }
    }

    // 5. db.prepare() statement cache hot loop (500 queries)
    {
      const dbB = baseDbMod.openHubDb(':memory:');
      const dbH = headDbMod.openHubDb(':memory:');
      try {
        const sql = 'SELECT value FROM hub_meta WHERE key = ?';
        dbB.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('k', 'v', '2026-01-01')").run();
        dbH.prepare("INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES ('k', 'v', '2026-01-01')").run();
        assert.deepEqual(dbH.prepare(sql).get('k'), dbB.prepare(sql).get('k'));
        const bMs = medianMs(() => { for (let i = 0; i < 500; i += 1) dbB.prepare(sql).get('k'); }, 7, 2);
        const hMs = medianMs(() => { for (let i = 0; i < 500; i += 1) dbH.prepare(sql).get('k'); }, 15, 3);
        record('db.prepare() hot loop (500x)', bMs, hMs, 'deepEqual');
      } finally { dbB.close(); dbH.close(); }
    }

    // 6. quality-gate auditDeliverableQuality (warm 45 files)
    {
      const opts = { projectDir: benchProj, workspaceRoot: tmpDir, strict: true, recordReceipt: false };
      const qB = baseQg.auditDeliverableQuality(null, opts);
      const qH = headQg.auditDeliverableQuality(null, opts);
      assert.equal(qH.score, qB.score);
      assert.equal(qH.findings.length, qB.findings.length);
      const bMs = medianMs(() => baseQg.auditDeliverableQuality(null, opts), 7, 2);
      const hMs = medianMs(() => headQg.auditDeliverableQuality(null, opts), 15, 3);
      record('quality-gate auditDeliverableQuality (warm 45 files)', bMs, hMs, 'score+findings equal');
    }

    // 7. semanticThreeWayMerge (clean 60-fn ESM AST entity-3way merge)
    {
      const baseText = Array.from({ length: 60 }, (_, i) => `export function item${i}(x) { return x + ${i}; }`).join('\n') + '\n';
      const oursText = baseText.replace('return x + 5;', 'return x + 55;');
      const theirsText = baseText.replace('return x + 40;', 'return x + 400;');
      const mOpts = { file_path: 'sample.mjs', base_text: baseText, ours_text: oursText, theirs_text: theirsText };
      const mB = baseSm.semanticThreeWayMerge(mOpts);
      const mH = headSm.semanticThreeWayMerge(mOpts);
      assert.equal(mH.clean, true);
      assert.equal(mH.clean, mB.clean);
      assert.equal(mH.merged_text, mB.merged_text);
      const bMs = medianMs(() => baseSm.semanticThreeWayMerge(mOpts), 7, 2);
      const hMs = medianMs(() => headSm.semanticThreeWayMerge(mOpts), 25, 3);
      record('semanticThreeWayMerge (60-fn ESM entity-3way)', bMs, hMs, 'clean+merged_text equal');
    }

    // 8. pack-imports fast lexer
    {
      const samplePackFile = path.join(REPO_ROOT, 'src', 'packs', 'semantic-merge', 'index.mjs');
      const packsRoot = path.join(REPO_ROOT, 'src', 'packs');
      const bigSrc = fs.readFileSync(samplePackFile, 'utf8');
      const pB = basePi.detectPackImportViolations(samplePackFile, bigSrc, packsRoot, 'semantic-merge');
      const pH = headPi.detectPackImportViolations(samplePackFile, bigSrc, packsRoot, 'semantic-merge');
      assert.deepEqual(pH, pB, 'pack-imports parity mismatch');
      const bMs = medianMs(() => basePi.detectPackImportViolations(samplePackFile, bigSrc, packsRoot, 'semantic-merge'), 11, 2);
      const hMs = medianMs(() => headPi.detectPackImportViolations(samplePackFile, bigSrc, packsRoot, 'semantic-merge'), 25, 3);
      record('pack-imports detectPackImportViolations (semantic-merge)', bMs, hMs, 'deepEqual');
    }

    if (JSON_OUT) {
      console.log(JSON.stringify({ baseline: BASELINE_ROOT, head: REPO_ROOT, benchmarks: results }, null, 2));
    } else {
      console.log('\nCollabHub v9.0 Side-by-Side Performance Suite (Baseline 92f7c98 vs HEAD)');
      console.log('='.repeat(94));
      console.log(`${'Benchmark'.padEnd(52)} | ${'Base(ms)'.padStart(9)} | ${'Head(ms)'.padStart(9)} | ${'Speedup'.padStart(9)} | Parity`);
      console.log('-'.repeat(94));
      for (const r of results) {
        console.log(`${r.name.padEnd(52)} | ${String(r.baseline_ms).padStart(9)} | ${String(r.head_ms).padStart(9)} | ${(r.speedup_x + 'x').padStart(9)} | ${r.parity}`);
      }
      console.log('='.repeat(94));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => { console.error(err); process.exitCode = 1; });
