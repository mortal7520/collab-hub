import assert from 'node:assert/strict';
import test from 'node:test';
import { semanticThreeWayMerge } from '../src/packs/semantic-merge/index.mjs';

function bothOrders(file, base, left, right, check) {
  for (const [ours, theirs] of [[left, right], [right, left]]) {
    check(semanticThreeWayMerge({ file_path: file, base_text: base, ours_text: ours, theirs_text: theirs }));
  }
}

test('typed component edits retain template bytes, CRLF, docs and both JSX attributes', () => {
  const base = [
    '// SPDX-License-Identifier: MIT',
    'const text = `a',
    'const fake: number = 1;',
    'z`;',
    '/** Header */',
    'export function Header(x: string) { return <header>{x}</header>; }',
    'export function Footer(x: string) { return <footer>{x}</footer>; }',
    '',
  ].join('\r\n');
  const left = base.replace('<header>', '<header className="one">');
  const right = base.replace('<footer>', '<footer className="two">');
  bothOrders('view.tsx', base, left, right, result => {
    assert.equal(result.clean, true);
    assert.equal(result.merged_text, left.replace('<footer>', '<footer className="two">'));
  });
});

test('type-only alias changes compose with a value edit and protect references to the original name', () => {
  const base = 'import type { Foo as Local } from "./types.ts";\nexport const n: number = 1;\n';
  const renamed = base.replace('as Local', 'as Other');
  bothOrders('count.ts', base, renamed, base.replace('= 1', '= Math.abs(-2)'), result => {
    assert.equal(result.clean, true);
    assert.equal(result.merged_text, renamed.replace('= 1', '= Math.abs(-2)'));
  });
  bothOrders('count.ts', base, renamed, base.replace(': number', ': Local'), result => {
    assert.equal(result.clean, false);
    assert.equal(result.merged_text, null);
  });
});

test('parallel edits on a typed initialization path require manual resolution', () => {
  const base = 'function get(): number { return 1; }\nexport const opt: number = 2;\n';
  bothOrders('init.ts', base, base.replace('return 1', 'return opt'), base.replace('= 2', '= get()'), result => {
    assert.equal(result.clean, false);
    assert.equal(result.merged_text, null);
  });
});
