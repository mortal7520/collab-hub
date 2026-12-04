import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeArchitectureHealth } from '../src/dual-graph.mjs';

test('architecture hotspots respect declaration boundaries, regexes and nested template literals', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-hotspot-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'sample.mjs'), [
    'export function one() { return 1; }',
    'const next = x => x ? x : 0;',
    'const format = (',
    '  { value = Number(1) } = {},',
    ') => {',
    '  /* if ((( }} && || ?',
    '     function fake() { */',
    '  const r = /[}]{2}if\\?\\//g;',
    '  if (value) /[{}]/.test(value);',
    '  const out = `fake if { &&',
    '    ${value ? `nested ${value}` : "}"}`;',
    '  return r.test(out);',
    '};',
    'function tail({ a } = {}) {',
    '  return a?.n ?? 3;',
    '}',
    'const concise = x => (',
    '  x > 0 ? x : -x',
    ');',
  ].join('\n'));
  const result = analyzeArchitectureHealth(null, {
    projectDir: dir, workspaceRoot: dir, persistScan: false, maxFunctionLines: 1,
  });
  const rows = result.hotspots.sort((a,b) => a.start_line - b.start_line);
  assert.deepEqual(rows.map(({name,start_line,lines,cyclomatic}) =>
    [name,start_line,lines,cyclomatic]), [
    ['one', 1, 1, 1], ['next', 2, 1, 2], ['format', 3, 11, 3],
    ['tail', 14, 3, 1], ['concise', 17, 3, 2],
  ]);
});

