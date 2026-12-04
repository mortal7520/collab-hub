import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openHubDb } from '../src/db.mjs';
import { analyzeArchitectureHealth } from '../src/dual-graph.mjs';

test('directory reports reflect edits and removals while index-only reports retain the stored graph', (t) => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-architecture-'));
  const db = openHubDb(':memory:');
  t.after(() => { db.close(); fs.rmSync(workspaceRoot, { recursive: true, force: true }); });
  const projectDir = path.join(workspaceRoot, 'sample');
  fs.mkdirSync(projectDir);
  const a = path.join(projectDir, 'a.mjs');
  const b = path.join(projectDir, 'b.mjs');
  fs.writeFileSync(a, "import './b.mjs';\n");
  fs.writeFileSync(b, "import './a.mjs';\n");
  const opts = { project: 'sample', projectDir, workspaceRoot };
  const initial = analyzeArchitectureHealth(db, opts);
  assert.equal(initial.dependency_graph_source, 'working_tree');
  assert.deepEqual(initial.circular_dependencies[0].files, ['a.mjs', 'b.mjs']);
  assert.equal(analyzeArchitectureHealth(db, { ...opts, maxFiles: 2 }).dependency_graph_truncated, false);
  const limited = analyzeArchitectureHealth(db, { ...opts, maxFiles: 1 });
  assert.equal(limited.scanned_files, 1);
  assert.equal(limited.dependency_graph_truncated, true);

  fs.writeFileSync(b, 'export const value = 1;\n');
  assert.equal(analyzeArchitectureHealth(db, opts).circular_count, 0);
  const indexed = analyzeArchitectureHealth(db, { project: 'sample' });
  assert.equal(indexed.dependency_graph_source, 'asset_index');
  assert.equal(indexed.circular_count, 1);

  fs.unlinkSync(b);
  fs.writeFileSync(a, "import './a.mjs';\n");
  const self = analyzeArchitectureHealth(db, { ...opts, persistScan: false });
  assert.equal(self.scanned_files, 1);
  assert.deepEqual(self.circular_dependencies, [{ files: ['a.mjs'], length: 1 }]);

  fs.unlinkSync(a);
  const empty = analyzeArchitectureHealth(db, opts);
  assert.equal(empty.scanned_files, 0);
  assert.equal(empty.circular_count, 0);
});
