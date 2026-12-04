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

test('typed readers protect eager mutations, mutable aliases and occurrence order', async () => {
  const fixtures = [
    ['const source="ok";\nlet alias=source;\nexport function read(): string { return ""; }\n','return "";','return alias.toUpperCase();','="ok"','=42'],
    ['const source="ok";\nlet box={v:source}, other=3;\nlet {v: alias}=box;\nexport function read(): string { return ""; }\n','return "";','return alias.toUpperCase();','="ok"','=42'],
    ['const items=["ok"];\nfunction prep(){void items;}\nprep();\nexport function read(): string { return ""; }\n','void items','items.pop()','return "";','return items[0].toUpperCase();'],
    ['const items:string[]=[];\nitems.pop();\nitems.push("ok");\nexport function read(): string { return ""; }\n',
      'items.pop();\nitems.push("ok");','items.push("ok");\nitems.pop();','return "";','return items[0].toUpperCase();'],
  ];
  async function run(source) {
    const module=await import('data:text/javascript,'+encodeURIComponent(stripTypeScriptTypes(source)));
    return module.read();
  }
  for(const [base,fromA,toA,fromB,toB] of fixtures) {
    const a=base.replace(fromA,toA), b=base.replace(fromB,toB);
    await run(a); await run(b);
    await assert.rejects(run(a.replace(fromB,toB)),TypeError);
    bothOrders('reader.ts',base,a,b,result=>{assert.equal(result.clean,false);assert.equal(result.merged_text,null);});
  }
});

test('preserve compiler context for JSX factories, ambient modules, reference directives and export assignments',()=>{
  for(const factory of ['React','h']){
    const base='export {};\n';
    bothOrders('init.tsx',base,base+'export const view=<div/>;\n',base+'const '+factory+'=0;\n',
      result=>assert.equal(result.clean,false));
  }
  for (const [file,base,a,b] of [
    ['directive.ts','','/// <reference path="./ambient.d.ts" />\nexport type A=Ambient;\n','export const b=2;\n'],
    ['ambient.d.ts','','interface Widget {name:string}\n','export {};\n'],
    ['augment.d.ts','','declare module "virtual" {interface Thing{}}\n','import type { T } from "./types";\n'],
    ['assignment.cts','type T=0;\n','export = 1;\n','export const other=3;\n'],
    ['aliases.ts','type T=0;\nconst a=1;\n','export {a as "shared"};\n','export const shared=3;\n'],
  ]) bothOrders(file,base,base+a,base+b,result=>{assert.equal(result.clean,false,file);assert.equal(result.merged_text,null);});
});

test('type specifiers, TS decorators and newline-terminated append use the typed parser in every path',()=>{
  for(const preamble of [
    'import { type T } from "./types";','export type { T } from "./types";',
    'declare const sealed:any;\n@sealed class C {}','declare const d:any;\nclass C { m(@d x:number){} }',
    'declare const sealed:any;\nexport @sealed class C {}',
  ]){
    const base=preamble+'\nconst a=0;\nconst b=0;\n';
    const left=base.replace('a=0','a=1'),right=base.replace('b=0','b=2');
    bothOrders('fixture.ts',base,left,right,result=>assert.equal(result.merged_text,left.replace('b=0','b=2')));
  }
  const base='export type T=0;\n';
  bothOrders('fixture.ts',base,base+'export const a=1;\n',base+'export const b=2;\n',result=>{
    assert.equal(result.clean,true);assert.match(result.merged_text,/const a=1/);assert.match(result.merged_text,/const b=2/);
  });
  const bad='export const x: = ;';
  bothOrders('fixture.ts','','',bad,result=>assert.equal(result.clean,false));
  bothOrders('fixture.ts','',bad,bad,result=>assert.equal(result.clean,false));
});
