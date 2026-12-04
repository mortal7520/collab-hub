import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  project: { type: 'string', default: '.' },
  baseline: { type: 'string' },
  target: { type: 'string', default: 'bin/collab-hub.mjs' },
  samples: { type: 'string', default: '60' },
} });
const samples = Number(values.samples);
if (!Number.isInteger(samples) || samples < 5 || samples > 1000) throw new Error('Choose 5 to 1000 samples');
const projectDir = realpathSync.native(values.project);
const scratch = mkdtempSync(path.join(tmpdir(), 'collabhub-graph-bench-'));
const file = path.join(scratch, 'graph.db');
process.env.COLLAB_HUB_APP_ROOT = scratch;
process.env.COLLAB_HUB_WORKSPACE = projectDir;

function summary(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const quantile = q => sorted[Math.ceil(sorted.length * q) - 1];
  return { p50_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

try {
  const { openHubDb, openHubDbReadOnly } = await import('../src/db.mjs');
  const candidate = await import('../src/dual-graph.mjs');
  const baseline = values.baseline
    ? await import(pathToFileURL(path.resolve(values.baseline, 'src/dual-graph.mjs'))) : null;
  const project = 'benchmark';
  const writer = openHubDb(file);
  let inventory;
  try {
    const { scanned_files } = candidate.scanProjectAssets(writer, { project, projectDir, workspaceRoot: projectDir, extraRoots: [], maxFiles: 1000 });
    const nodes = writer.prepare('SELECT count(*) AS n FROM asset_nodes').get().n;
    const edges = writer.prepare('SELECT count(*) AS n FROM asset_edges').get().n;
    inventory = { scanned_files, nodes, edges };
  } finally {
    writer.close();
  }
  const warm = openHubDbReadOnly(file);
  const previous = openHubDbReadOnly(file);
  const cases = {};
  try {
    for (const [name, query] of [
      ['blast', (api, db) => api.computeBlastRadius(db, { project, targetAssets: [values.target] })],
      ['health', (api, db) => api.analyzeArchitectureHealth(db, { project })],
    ]) {
      const expected = query(baseline || candidate, previous);
      if (name === 'blast' && !expected.targets.length) throw new Error('The scan did not find the specified target');
      assert.deepEqual(query(candidate, warm), expected);
      const times = { cold: [], warm: [], ...(baseline ? { baseline: [] } : {}) };
      for (let round = 0; round < samples + 5; round++) {
        const fresh = openHubDbReadOnly(file);
        try {
          const calls = [['cold', candidate, fresh], ['warm', candidate, warm]];
          if (baseline) calls.push(['baseline', baseline, previous]);
          if (round % 2) calls.reverse();
          for (const [label, api, db] of calls) {
            const start = performance.now();
            const actual = query(api, db);
            const elapsed = performance.now() - start;
            assert.deepEqual(actual, expected);
            if (round >= 5) times[label].push(elapsed);
          }
        } finally { fresh.close(); }
      }
      cases[name] = Object.fromEntries(Object.entries(times).map(([label, times]) => [label, summary(times)]));
    }
  } finally { previous.close(); warm.close(); }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, ...inventory, target: values.target, samples, cases }, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
