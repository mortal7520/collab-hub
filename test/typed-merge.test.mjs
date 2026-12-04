import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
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

test('independent default exports collide after type erasure in both branch orders', () => {
  const base = 'export const a: number = 1;\n';
  const left = '\nexport default function alpha(): number { return 1; }\n';
  const right = '\nexport default function beta(): number { return 2; }\n';
  function compile(text) {
    return spawnSync(process.execPath, ['--input-type=module','--check'],{input:stripTypeScriptTypes(text),encoding:'utf8'});
  }
  assert.equal(compile(base+left).status,0);
  assert.equal(compile(base+right).status,0);
  assert.notEqual(compile(base+left+right).status,0);
  for(const [file,a,b] of [
    ['example.ts',left,right],
    ['widget.tsx',left.replace('return 1','return <span/>').replace(': number {',' {'),right.replace('return 2','return <b/>').replace(': number {',' {')],
    ['alias.ts','\nexport { a as default };\n',right],
    ['re-export.ts','\nexport { other as default } from "./source.js";\n',right],
    ['namespace.ts','\nexport * as default from "./source.js";\n',right],
    ['literal-name.ts','\nexport { a as "default" };\n',right],
    ['value.ts','\nexport default 123;\n',right],
    ['named.ts','\nexport { a as shared };\n','\nexport const shared: number = 3;\n'],
  ]) bothOrders(file,base,base+a,base+b,result=>{
    assert.equal(result.clean,false,file);
    assert.equal(result.merged_text,null);
  });
});

test('overload signatures, erased type exports and unaliased star exports leave independent value exports available', () => {
  const base = 'export default function f(x: number): number;\nexport default function f(x: number) { return x; }\n'+
    'export type { Helper as visible } from "./types.js";\nexport const visible: number = 10;\n'+
    'export { visible as other };\nexport * as helpers from "./helpers.js";\n'+
    'export * from "./first.js";\nexport * from "./second.js";\n'+
    'export const left: number = 1;\nexport const right: number = 2;\n';
  const a=base.replace('left: number = 1','left: number = 3'), b=base.replace('right: number = 2','right: number = 4');
  bothOrders('overloads.ts',base,a,b,result=>{
    assert.equal(result.clean,true);
    assert.equal(result.merged_text,a.replace('right: number = 2','right: number = 4'));
    const js=stripTypeScriptTypes(result.merged_text);
    assert.equal(spawnSync(process.execPath,['--input-type=module','--check'],{input:js}).status,0);
  });
});
