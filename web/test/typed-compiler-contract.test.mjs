import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import ts from 'typescript';
import { semanticThreeWayMerge } from '../../src/packs/semantic-merge/index.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'collabhub-typed-contract-'));
after(() => rmSync(root, {recursive:true, force:true}));
const options = {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS, types:[],
  experimentalDecorators:true, jsx:ts.JsxEmit.React, moduleDetection:ts.ModuleDetectionKind.Legacy, lib:['lib.es2022.d.ts']};

function checkCompiler(file, text) {
  const source = path.join(root,file);
  writeFileSync(source,text);
  const program = ts.createProgram([source],options);
  return ts.getPreEmitDiagnostics(program).map(diagnostic => diagnostic.code);
}

function checkBoth(file, base, left, right, expected) {
  for (const [ours,theirs] of [[left,right],[right,left]]) {
    const result = semanticThreeWayMerge({file_path:file,base_text:base,ours_text:ours,theirs_text:theirs});
    assert.equal(result.clean, expected !== null, JSON.stringify(result.conflicts));
    assert.equal(result.merged_text, expected);
  }
}

test('namespace, enum, overload and decorator declaration checks agree with the TypeScript compiler', () => {
  for (const [text, diagnostic] of [
    ['namespace C { export const x=1 } class C {} export { C };',2434],
    ['export namespace N { export default 2; }',1319],
    ['export enum E {A=1} export enum E {A=2}',2300],
    ['export namespace E {export const x=1} export enum E {A=1}',null],
    ['export namespace C {export interface T {}} export class C {}',null],
    ['export function f(x:number):number; export function f(x:number){return x;}',null],
    ['declare const d:any; export @d class C { m(@d x:number){} }',null],
  ]) {
    const errors=checkCompiler('declarations.ts',text);
    if (diagnostic === null) assert.deepEqual(errors,[],text);
    else assert.ok(errors.includes(diagnostic),text+' '+errors);
    const expected=diagnostic === null ? text : null;
    checkBoth('declarations.ts','',text,text,expected);
    checkBoth('declarations.ts','','',text,expected);
  }
});

test('export assignment conflicts with a type export and switching reference directives changes available types',()=>{
  writeFileSync(path.join(root,'a.d.ts'),'interface A {}');
  writeFileSync(path.join(root,'b.d.ts'),'interface B {}');
  const ref='/// <reference path="./a.d.ts" />\n"use strict";\nexport const n=1;\n';
  for(const [file,base,left,right,joined,errorCode] of [
    ['references.ts',ref,ref.replace('a.d.ts','b.d.ts'),ref+'export type T=A;\n',ref.replace('a.d.ts','b.d.ts')+'export type T=A;\n',2304],
    ['assignment.cts','type Base=0;\n','type Base=0;\nexport = 1;\n','type Base=0;\nexport type T=1;\n','type Base=0;\nexport = 1;\nexport type T=1;\n',2309],
  ]) {
    assert.deepEqual(checkCompiler(file,left),[]);
    assert.deepEqual(checkCompiler(file,right),[]);
    assert.ok(checkCompiler(file,joined).includes(errorCode));
    checkBoth(file,base,left,right,null);
  }
});

test('internal ambient import aliases retain their original global declaration scope',()=>{
  const file='ambient.d.ts';
  const base='declare namespace N {interface D {}}\nimport D = N.D;\n';
  const left=base+'interface Added {x:D}\n', right=base+'export {};\n';
  assert.deepEqual(checkCompiler(file,left),[]);
  assert.deepEqual(checkCompiler(file,right),[]);
  const moduleScope=text=>ts.isExternalModule(ts.createSourceFile(file,text,ts.ScriptTarget.Latest));
  assert.equal(moduleScope(left),false);
  assert.equal(moduleScope(right),true);
  checkBoth(file,base,left,right,null);
});

test('assigned aliases and custom JSX factories cannot combine state changes with new readers',async()=>{
  const deferred='export function read():string {return "";}\n';
  const fixture='/** @jsx h */\nconst items=["ok"];\nfunction h(...args:any[]):any {void items;}\nconst view=<div/>;\n'+deferred;
  for (const [base,fromA,toA,toRead] of [
    ['const source="ok";\nlet alias;\nalias=source;\n'+deferred,'source="ok"','source=42','alias.toUpperCase()'],
    ['const source="ok";\nlet alias;\n({v:alias}={v:source});\n'+deferred,'source="ok"','source=42','alias.toUpperCase()'],
    [fixture,'void items','items.pop()','items[0].toUpperCase()'],
    [fixture.replace('void items;', 'if(false) return <i/>; void items;'),'void items','items.pop()','items[0].toUpperCase()'],
  ]) {
    const left=base.replace(fromA,toA), right=base.replace('return "";','return '+toRead+';');
    const file=base.includes('@jsx')?'factory.tsx':'alias.ts';
    async function read(source) {
      const {outputText}=ts.transpileModule(source,{fileName:file,compilerOptions:{...options,module:ts.ModuleKind.ESNext}});
      return (await import('data:text/javascript,'+encodeURIComponent(outputText))).read();
    }
    assert.equal(await read(left),'');
    assert.equal(await read(right),'OK');
    await assert.rejects(read(right.replace(fromA,toA)),TypeError);
    checkBoth(file,base,left,right,null);
  }
});

test('independent interleaved edits retain unchanged statements and exact JSX component bytes',()=>{
  const base=['function A(){return <i>A</i>;}','function B(){return <i>B</i>;}','const k=0;',
    'function C(){return <i>C</i>;}','function D(){return <i>D</i>;}',''].join('\r\n');
  const first=text=>text.replace('>A<','>New A<').replace('>C<','>New C<');
  const second=text=>text.replace('>B<','>New B<').replace('>D<','>New D<');
  checkBoth('components.tsx',base,first(base),second(base),first(second(base)));
});
