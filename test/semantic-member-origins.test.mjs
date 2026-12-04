import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { semanticThreeWayMerge } from '../src/packs/semantic-merge/index.mjs';

const evaluate = async source => (await import('data:text/javascript,' + encodeURIComponent(source))).opt;
const merge = (base, ours, theirs) => semanticThreeWayMerge({
  base_text: base, ours_text: ours, theirs_text: theirs, file_path: 'fixture.mjs',
});

test('member read origins follow container fields, computed selectors and returned values', async () => {
  const base = 'const holder = { get p() { return 1; } };\nconst other = { v: 1 };\nconst key = "p";\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  assert.equal(await evaluate(ours), 2);
  const hazardous = [
    '{ value: holder || {} }.value.p',
    '({ nested: {value: holder} }).nested.value.p',
    '({ value: [holder] }).value[0]?.[key]',
    '[holder].at(0).p',
    '(false ? other : holder)?.[key]',
    '({ __proto__: holder }).p',
  ];
  for (const expression of hazardous) {
    const theirs = base.replace('opt = 2', 'opt = ' + expression);
    assert.equal(await evaluate(theirs), 1);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, expression);
    assert.equal(result.merged_text, null, expression);
  }
  for (const expression of [
    'holder === other.v', 'holder !== undefined', '!holder',
    '({ value: holder }).value === holder', '({ value: other }).value.v === holder',
  ]) {
    const theirs = base.replace('opt = 2', 'opt = ' + expression);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, true, expression);
    assert.equal(await evaluate(result.merged_text), await evaluate(theirs), expression);
  }
});

test('inline accessors with unprovable field reads request manual resolution', async () => {
  const base = 'function getValue() { return 1; }\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  assert.equal(await evaluate(ours), 2);
  for (const expr of ['{ get p() { return getValue(); } }.p', '({inner: {get p(){ return getValue(); }}}).inner.p']) {
    const theirs = base.replace('opt = 2', 'opt = ' + expr);
    assert.equal(await evaluate(theirs), 1);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, expr);
    assert.equal(result.conflicts[0].reason, 'unresolved_eager_member_receiver');
  }
});

test('Unicode accessor names and binding origins respect ECMAScript identifier boundaries', async () => {
  for (const [holder, prop] of [['holder','ő'], ['𝒜名','𐐀'], ['b\u200dc','o\u030b'], ['℘','a\u200cb']]) {
    const base = `const ${holder} = { get ${prop}() { return 1; } };\nexport const opt = 2;\n`;
    const ours = base.replace('return 1', 'return opt');
    assert.equal(await evaluate(ours),2);
    for (const read of [`(${holder} || {}).${prop}`, `({selected:${holder}}).selected?.["${prop}"]`]) {
      const theirs = base.replace('opt = 2','opt = '+read);
      assert.equal(await evaluate(theirs),1);
      assert.equal(merge(base,ours,theirs).clean,false,read);
    }
  }
});

test('conditional result, predicate effects and computed key coercion have separate origins', async () => {
  const base = 'const holder = { get p() { return 1; } };\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  const checks = [
    [true, '(holder === null ? {p:3} : {p:4}).p', 4],
    [true, '(holder === null ? {x:{p:3}} : {x:{p:4}}).x.p', 4],
    [true, '({p:3,q:4})[holder === null ? "p" : "q"]', 4],
    [true, '({ [holder === null ? "p" : "q"]: 4 }).q', 4],
    [true, '({extra:holder,p:{v:4}}).p.v', 4],
    [false, '({p:holder})["prop"[0]].p', 1],
    [false, '(holder.p ? {p:3} : {p:4}).p', 3],
    [false, '({p:3,q:holder})[holder === null ? "p" : "q"].p', 1],
    [false, '(holder === null ? {x:{p:3}} : {x:holder}).x.p', 1],
  ];
  for (const [clean, value, expected] of checks) {
    const theirs = base.replace('opt = 2', 'opt = ' + value);
    assert.equal(await evaluate(theirs),expected,value);
    const result = merge(base,ours,theirs);
    assert.equal(result.clean,clean,value);
    if (clean) assert.equal(await evaluate(result.merged_text),expected,value);
  }
  const keyBase = 'const key = { toString() { return "p"; } };\nexport const opt = 2;\n';
  const keyOurs = keyBase.replace('return "p"', 'return opt');
  const keyTheirs = keyBase.replace('opt = 2','opt = ({p:3})[key]');
  assert.equal(await evaluate(keyOurs),2);
  assert.equal(await evaluate(keyTheirs),3);
  assert.equal(merge(keyBase,keyOurs,keyTheirs).clean,false);
});

test('unproved receivers include descriptor getters, factories and numeric accessors', async () => {
  const cases = [
    ['Object.create(null, { ő: { get() { return 1; } } })', '(holder || {}).ő'],
    ['Object.create(null, { p: { get: () => 1 } })', '({ h:holder }).h["p"]'],
    ['{ get .1() { return 1; } }', '(holder ?? {})[.1]'],
    ['{ get 0x10() { return 1; } }', 'holder[16]'],
    ['makeHolder(() => 1)', 'holder.p'],
  ];
  const make = "function makeHolder(callback) { return Object.create(null, { p: { get: callback } }); }\n";
  for (const [initializer, read] of cases) {
    const base = make + 'const holder = ' + initializer + ';\nexport const opt = 2;\n';
    const ours = base.replace(/(return |=> )1\b/, '$1opt');
    const theirs = base.replace('opt = 2', 'opt = ' + read);
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), 1);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, read);
    assert.equal(result.merged_text, null);
  }
});

test('signed numbers and escaped string literals preserve passive conditional and selector results', async () => {
  const base = 'const holder = { get p() { return 1; } };\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  const controls = [
    ['-4', -4], ['-0', -0], ['-.4E+1', -4], ['-0x10', -16],
    ['-9_007_199_254_740_993n', -9007199254740993n],
    [String.raw`"line\n\x41\u{1f642}"`, 'line\nA🙂'], [String.raw`'it\'s'`, "it's"],
  ];
  for (const [literal, expected] of controls) {
    const rhs = '(holder === null ? {p:' + literal + '} : {p:' + literal + '}).p';
    const theirs = base.replace('opt = 2', 'opt = ' + rhs);
    assert.equal(await evaluate(theirs), expected);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, true, rhs);
    assert.equal(await evaluate(result.merged_text), expected);
  }
  const objects = base.replace('export const', 'const fields = {different:holder, safe:{v:-4}};\nexport const');
  const modified = objects.replace('return 1', 'return opt');
  for (const [read, safe] of [[String.raw`fields["\x73afe"].v`, true], [String.raw`fields['dif\u0066erent'].p`, false]]) {
    const theirs = objects.replace('opt = 2', 'opt = ' + read);
    assert.equal(await evaluate(theirs), safe ? -4 : 1);
    const result = merge(objects, modified, theirs);
    assert.equal(result.clean, safe);
    if (safe) assert.equal(await evaluate(result.merged_text), -4);
  }
});

test('reading an ordinary data field does not invoke another method on the receiver', async () => {
  const base = 'const holder = { value: 4, read() { return 1; } };\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  const theirs = base.replace('opt = 2', 'opt = holder.value');
  const result = merge(base, ours, theirs);
  assert.equal(result.clean, true);
  assert.equal(await evaluate(result.merged_text), 4);
});

test('a prior unknown call can install a getter on an existing data object', async () => {
  const object = 'const holder = {};\nconst alias = holder;\n';
  const define = 'const configured = Object.defineProperty(alias, "p", { get() { return 1; } });\n';
  const assign = 'const configured = (alias.__proto__ = {get p() {return 1;}});\n';
  const read = 'export const opt = 2;\n';
  for (const [base, safe] of [[object + define + read, false], [object + assign + read, false], [object + read + define, true]]) {
    const ours = base.replace('return 1', 'return opt');
    const theirs = base.replace('opt = 2', 'opt = holder.p');
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), safe ? undefined : 1);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, safe);
    if (safe) assert.equal(await evaluate(result.merged_text), undefined);
  }
});

test('inherited and factory-backed reads observe earlier descriptor changes', async () => {
  const proto = 'const proto = {};\n';
  const install = 'const configured = Object.defineProperty(proto, "p", {get() {return 1;}});\n';
  const create = 'const holder = Object.create(proto);\n';
  const factory = 'function wrap(input) { return Object.create(input); }\n';
  const cases = [
    [proto + create + install, 'holder.p'],
    [proto + install + create, 'holder.p'],
    [factory + proto + 'const first = wrap(proto);\nconst holder = wrap(first);\n' + install, 'holder?.["p"]'],
    [proto + 'const holder = {__proto__: proto};\n' + install, '({selected:holder}).selected.p'],
    [proto + 'const holder = {};\nconst linked = Object.setPrototypeOf(holder, proto);\n' + install, 'holder.p'],
    [proto + create + 'function marker() {}\n' + install.replace('const configured = ', ''), 'holder.p'],
  ];
  for (const [definitions, read] of cases) {
    const base = definitions + 'export const opt = 2;\n';
    const ours = base.replace('return 1;', 'return opt;');
    const theirs = base.replace('opt = 2', 'opt = ' + read);
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), 1);
    await assert.rejects(evaluate(ours.replace('opt = 2', 'opt = ' + read)), ReferenceError);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, definitions);
    assert.equal(result.merged_text, null);
  }
});

test('cross-branch changes to opaque lookups require review while independent own data remains mergeable', async () => {
  const base = 'const proto = {};\nconst holder = Object.create(proto);\n' +
    'const installed = Object.defineProperty(proto, "p", {get() {return {name:"yes"};}});\n' +
    'const independent = {nested:{name:"yes"}};\nexport const opt = 2;\n';
  const ours = base.replace('return {name:"yes"}', 'return null');
  assert.equal(await evaluate(ours), 2);
  const theirs = base.replace('opt = 2', 'opt = holder.p.name');
  assert.equal(await evaluate(theirs), 'yes');
  await assert.rejects(evaluate(ours.replace('opt = 2', 'opt = holder.p.name')), TypeError);
  const result = merge(base, ours, theirs);
  assert.equal(result.clean, false);
  assert.equal(result.conflicts[0].reason, 'unresolved_eager_member_receiver');
  const safe = base.replace('opt = 2', 'opt = independent.nested.name');
  const accepted = merge(base, ours, safe);
  assert.equal(accepted.clean, true);
  assert.equal(await evaluate(accepted.merged_text), 'yes');
});

test('indirect changes to an earlier getter or key conversion participate in the merge', async () => {
  const prefix = 'function answer() { return {name:"yes"}; }\nconst proto = {};\nconst holder = Object.create(proto);\n';
  const define = 'Object.defineProperty(proto, "p", {get:answer})';
  const setups = [
    'const installed = ' + define + ';\n',
    'const operation = {get install() {return ' + define + ';}};\nconst installed = operation.install;\n',
    'const operation = {toString() {' + define + ';return "p";}};\nconst installed = {}[operation];\n',
  ];
  for (const setup of setups) {
    const base = prefix + setup + 'export const opt = 2;\n';
    const ours = base.replace('return {name:"yes"}', 'return null');
    const theirs = base.replace('opt = 2', 'opt = holder.p.name');
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), 'yes');
    await assert.rejects(evaluate(ours.replace('opt = 2', 'opt = holder.p.name')), TypeError);
    assert.equal(merge(base, ours, theirs).clean, false, setup);
  }
});

test('independent function edits and known own-property reads keep their values', async () => {
  const base = 'function left() {return 1;}\nfunction right() {return 2;}\n' +
    'const local = {nested:{value:4}};\nexport const opt = [left(),right(),local.nested.value];\n';
  const ours = base.replace('return 1', 'return 3');
  const theirs = base.replace('return 2', 'return 5');
  const result = merge(base, ours, theirs);
  assert.equal(result.clean, true);
  assert.deepEqual(await evaluate(result.merged_text), [3,5,4]);
  const simple = 'function left() {return 1;}\nfunction right() {return 2;}\nconst l = left();\nexport const opt = right();\n';
  const separate = merge(simple, simple.replace('return 1','return 3'), simple.replace('return 2','return 5'));
  assert.equal(separate.clean, true);
  assert.equal(await evaluate(separate.merged_text), 5);
});

test('a value stored through a property can later receive an accessor through that alias', async () => {
  const setups = [
    ['const registry = {};\nconst stored = (registry.current = holder);\n', 'registry.current'],
    ['const registry = {nested:{}};\nconst stored = (registry.nested.current = holder);\n', 'registry.nested.current'],
    ['const registry = [];\nconst stored = registry.push(holder);\n', 'registry[0]'],
    ['const registry = {};\nfunction store(x) { registry.current = x; }\nconst stored = store(holder);\n', 'registry.current'],
    ['const registry = {};\nfunction store(x) { registry.current = x; }\nfunction save(x) { store(x); }\nconst stored = save(holder);\n', 'registry.current'],
  ];
  for (const [setup, target] of setups) {
    const base = 'const holder = {p:0};\n' + setup +
      'const installed = Object.defineProperty(' + target + ', "p", {get() {return 1;}});\nexport const opt = 2;\n';
    const ours = base.replace('return 1;', 'return opt;');
    const theirs = base.replace('opt = 2', 'opt = holder.p');
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), 1);
    await assert.rejects(evaluate(ours.replace('opt = 2', 'opt = holder.p')), ReferenceError);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, target);
    assert.equal(result.merged_text, null);
  }
});

test('imports and globals can alias a value passed to a separate operation', () => {
  const store = Buffer.from('export const reg = {}; export function put(x) {reg.current=x;} export function get() {return reg.current;}').toString('base64');
  const dependency = 'import {reg,put,get} from "data:text/javascript;base64,' + store + '";\n';
  for (const [imports, save, load] of [
    [dependency, 'reg.current = holder', 'reg.current'],
    [dependency, 'put(holder)', 'get()'],
    ['', 'globalThis.fixtureValue = holder', 'globalThis.fixtureValue'],
  ]) {
    const base = imports + 'const holder = {p:0};\nconst stored = (' + save + ');\n' +
      'const installed = Object.defineProperty(' + load + ', "p", {get() {return 1;}});\nexport const opt = 2;\n';
    const ours = base.replace('return 1;', 'return opt;');
    const theirs = base.replace('opt = 2', 'opt = holder.p');
    const run = source => spawnSync(process.execPath, ['--input-type=module'], {
      encoding: 'utf8', input: source + '\nconsole.log(opt);',
    });
    for (const [branch, expected] of [[ours, '2'], [theirs, '1']]) {
      const imported = run(branch);
      assert.equal(imported.status, 0, imported.stderr);
      assert.equal(imported.stdout.trim(), expected);
    }
    assert.match(run(ours.replace('opt = 2', 'opt = holder.p')).stderr, /ReferenceError/);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, save);
    assert.equal(result.merged_text, null);
  }
});

test('an unproved eager operation can read a prototype even on a fresh literal', () => {
  // Each module gets its own process and intrinsic prototypes.
  const run = source => spawnSync(process.execPath, ['--input-type=module'], {
    input: source + '\nprocess.stdout.write(String(opt));', encoding: 'utf8',
  });
  for (const [type, rhs, helper = ''] of [
    ['Array', '[].fixtureSetting + 1'], ['Object', '({}).fixtureSetting * 2'],
    ['String', '"local".fixtureSetting * 2'],
    ['Array', 'read([]) + 1', 'function read(x) {return x.fixtureSetting;}\n'],
    ['Array', 'read([]) + 1', 'function read({fixtureSetting}) {return fixtureSetting;}\n'],
    ['Array', 'read([]) + 1', 'function inner(x) {return x.fixtureSetting;}\nfunction read(x) {return inner(x);}\n'],
  ]) {
    const base = helper + 'const installed = Object.defineProperty(' + type + '.prototype, "fixtureSetting", ' +
      '{get() {return 1;}});\nexport const opt = 2;\n';
    const ours = base.replace('return 1;', 'return opt;');
    const theirs = base.replace('opt = 2', 'opt = ' + rhs);
    for (const branch of [ours, theirs]) {
      const imported = run(branch);
      assert.equal(imported.status, 0, imported.stderr);
      assert.equal(imported.stdout, '2');
    }
    const invalid = run(ours.replace('opt = 2', 'opt = ' + rhs));
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /ReferenceError/);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, false, rhs);
    assert.equal(result.merged_text, null);
  }
});

test('possible own keys, changed import bindings and inherited reads preserve preceding effects', () => {
  const dependency = Buffer.from('export function keep(x) {} export function clear(x) {x.p=null;}').toString('base64');
  const fixtures = [
    [
      ['const flag = false;', 'const setter = Object.defineProperty(Object.prototype,"fixtureSetting",{get() {return 1;}});',
       'const holder = {[flag ? "fixtureSetting" : "other"]:4,get spare(){return 8*2;}};'],
      'return 1;', 'return opt;', 'holder.fixtureSetting', '1', 'ReferenceError',
    ],
    [
      ['import {keep as setup} from "data:text/javascript;base64,'+dependency+'";',
       'const holder = {p:{name:"ok"}};', 'const done = setup(holder);'],
      'keep as setup', 'clear as setup', 'holder.p.name', 'ok', 'TypeError',
    ],
    [
      ['const holder = {p:{name:"ok"}};', 'const registry = {};',
       'const set = Object.defineProperty(Object.prototype,"configure",{get() {holder.p=null;}});','const action = registry.skip;'],
      'registry.skip', 'registry.configure', 'holder.p.name', 'ok', 'TypeError',
    ],
  ];
  const run = src => spawnSync(process.execPath,['--input-type=module'],{input:src+'\nconsole.log(opt);',encoding:'utf8'});
  for (const [lines, from, to, rhs, value, error] of fixtures) {
    const base = [...lines, 'export const opt = 2;'].join('\n');
    const ours = base.replace(from,to), theirs = base.replace('opt = 2','opt = '+rhs);
    for (const [source,expected] of [[ours,'2'],[theirs,value]]) {
      const native = run(source);
      assert.equal(native.status,0,native.stderr);
      assert.equal(native.stdout.trim(),expected);
    }
    assert.match(run(ours.replace('opt = 2','opt = '+rhs)).stderr,new RegExp(error));
    const result = merge(base,ours,theirs);
    assert.equal(result.clean,false,from);
    assert.equal(result.merged_text,null);
  }
});

test('a removed setup, a private name in division and an unused import have distinct merge effects', async () => {
  const setup = 'function setup(x) {x.p={name:"ok"};}\nconst holder = {p:null};\n';
  const init = 'const ready = setup(holder);\n', read = 'export const opt = 2;\n';
  const base = setup + init + read;
  const data = 'const holder = {p:{name:"ok"}};\n' + read;
  const nullable = data.replace('{name:"ok"}', 'null');
  const readsName = data.replace('opt = 2','opt = holder.p.name');
  assert.equal(await evaluate(nullable),2);
  assert.equal(await evaluate(readsName),'ok');
  assert.equal(merge(data,nullable,readsName).clean,false);
  for (const replacement of ['', 'const ready = 0;\n']) {
    const ours = base.replace(init,replacement), theirs = base.replace('opt = 2','opt = holder.p.name');
    assert.equal(await evaluate(ours),2);
    assert.equal(await evaluate(theirs),'ok');
    await assert.rejects(evaluate(ours.replace('opt = 2','opt = holder.p.name')),TypeError);
    for (const [left,right] of [[ours,theirs],[theirs,ours]]) assert.equal(merge(base,left,right).clean,false);
  }
  const cls = 'class Div {static #return=12; static run(){return this.#return / 2 / 2;}}\n' + read;
  const ours = cls.replace('/ 2 /','/ opt /'), theirs = cls.replace('opt = 2','opt = Div.run()');
  assert.equal(await evaluate(ours),2);
  assert.equal(await evaluate(theirs),3);
  await assert.rejects(evaluate(ours.replace('opt = 2','opt = Div.run()')),ReferenceError);
  assert.equal(merge(cls,ours,theirs).clean,false);
  const dep = Buffer.from('export const label=1; export function setup(x){x.p={name:"ok"};}').toString('base64');
  const imported = 'import {label as unused, setup} from "data:text/javascript;base64,'+dep+'";\nconst holder={p:null};\n' + init + read;
  const renamed = imported.replace('as unused','as spare'), reader = imported.replace('opt = 2','opt = holder.p.name');
  for (const [left,right] of [[renamed,reader],[reader,renamed]]) {
    const result = merge(imported,left,right);
    assert.equal(result.clean,true);
    assert.equal(await evaluate(result.merged_text),'ok');
  }
});

test('a proved own data field stays independent of changes to a sibling accessor', async () => {
  for (const declaration of [
    '{p:4, get other() {return 1;}}', '{get "other"() {return 1;}, p:4}',
    '{get ["other"]() {return 1;}, p:4}', '{get .1() {return 1;}, p:4}',
    '{p:4, get other() {return 1 * 2;}}',
    '{p:4, get other() {return /[}]/.test("}") ? 1 : 0;}}',
    '{p:4, get other() {return /[{]/.test("{") ? 1 : 0;}}',
    '{p:4, get other() {return /* note */ /[{]/.test("{") ? 1 : 0;}}',
  ]) {
    const base = 'const holder = ' + declaration + ';\nexport const opt = 2;\n';
    const ours = base.replace(/(return |\? )1\b/, (_, prefix) => prefix + '7');
    assert.notEqual(ours, base);
    const theirs = base.replace('opt = 2','opt = (holder === null ? {p:3} : holder).p');
    assert.equal(await evaluate(ours), 2);
    assert.equal(await evaluate(theirs), 4);
    const result = merge(base, ours, theirs);
    assert.equal(result.clean, true, declaration);
    assert.equal(await evaluate(result.merged_text), 4);
  }
});

test('regular expressions and property keys cannot hide or introduce binding references', async () => {
  const base = 'function getValue(){return 1;}\nfunction read(){return /\'/.test("x") ? 0 : getValue();}\nexport const opt = 2;\n';
  const ours = base.replace('return 1', 'return opt');
  const theirs = base.replace('opt = 2', 'opt = read()');
  for (const [left, right] of [[ours, theirs], [theirs, ours]]) assert.equal(merge(base, left, right).clean, false);
  const declarations = 'const spare = 0;\nconst rx = /[{]/;\nconst a = 1;\n';
  assert.equal(merge(declarations, declarations.replace('const a', 'export const a'), declarations + 'export {spare as a};\n').clean, false);
  for (const expression of ['/marker/.test("marker")', '({marker: true}).marker']) {
    const start = 'const marker = 1;\nexport const opt = false;\n';
    const answer = merge(start, start.slice(start.indexOf('export')), start.replace('false', expression));
    assert.equal(answer.clean, true);
    assert.equal(await evaluate(answer.merged_text), true);
  }
});

test('changes to imported receivers and newly introduced call targets require review', async () => {
  const dep = Buffer.from('export const good = {p:{name:"ok"}}, bad = {p:null};').toString('base64');
  const base = 'import {good as holder} from "data:text/javascript;base64,' + dep + '";\nexport const opt = 2;\n';
  const scenarios = [[base, base.replace('good as', 'bad as'), base.replace('opt = 2', 'opt = holder.p.name')]];
  for (const call of ['format("hi")', '(format)("hi")', 'format?.("hi")']) {
    const start = 'export const opt = 2;\n';
    scenarios.push([start, 'const format = "text";\n' + start, start.replace('opt = 2', 'opt = typeof format === "undefined" ? "" : ' + call)]);
  }
  for (const [start, left, right] of scenarios) {
    await evaluate(left);
    await evaluate(right);
    for (const [a, b] of [[left, right], [right, left]]) {
      const result = merge(start, a, b);
      assert.equal(result.clean, false);
      assert.equal(result.merged_text, null);
    }
  }
});

test('async regex, nested caller edits and imported receivers preserve eager dependencies', async () => {
  const check = async (base, ours, theirs, broken) => {
    await evaluate(ours);
    await evaluate(theirs);
    await assert.rejects(evaluate(broken));
    for (const [left, right] of [[ours, theirs], [theirs, ours]]) assert.equal(merge(base, left, right).clean, false);
  };
  const base = "function getValue(){return 1;}\nasync function read(){return await /'/.test('x') ? 0 : getValue() || 'fallback';}\nexport const opt = 2;";
  const left = base.replace('return 1', 'return opt');
  await check(base, left, base.replace('opt = 2', 'opt = await read()'), left.replace('opt = 2', 'opt = await read()'));
  const caller = 'function read(){return "";}\nfunction outer(){return read();}\nexport const opt = outer();';
  const added = 'const format = "text";\n' + caller;
  const edited = caller.replace('return ""', 'return typeof format === "undefined" ? "" : format("hi")');
  await check(caller, added, edited, 'const format = "text";\n' + edited);
  const src = Buffer.from('export const good = {p:{name:"ok"}}, bad = {p:null};').toString('base64');
  const imported = 'import {good as holder} from "data:text/javascript;base64,' + src + '";\n' + caller;
  const replaced = imported.replace('good as', 'bad as');
  await check(imported, replaced, imported.replace('return ""', 'return holder.p.name'), replaced.replace('return ""', 'return holder.p.name'));
});

test('source ranges preserve literal bytes, local parameters and optional keyword properties', async () => {
  const label = 'first\nconst threshold = 1;\nlast';
  const base = 'export const opt = `' + label + '`;\nconst a = 0;\nconst b = 0;';
  for (const [x,y] of [['a','b'],['b','a']]) {
    const result = merge(base, base.replace(x+' = 0', x+' = 1'), base.replace(y+' = 0', y+' = 2'));
    assert.equal(result.clean, true);
    assert.equal(await evaluate(result.merged_text), label);
  }
  const shadow = 'const marker = 1;\nexport const opt = 2;';
  const shadowResult = merge(shadow, shadow.slice(shadow.indexOf('export')), shadow.replace('opt = 2','opt = ((marker) => marker)(3)'));
  assert.equal(shadowResult.clean, true);
  assert.equal(await evaluate(shadowResult.merged_text), 3);
  const division = 'const config = {default: 12};\nexport const opt = config?.default / 2 / 2;\nconst a = 0;\nconst b = 0;';
  const result = merge(division, division.replace('a = 0','a = 1'), division.replace('b = 0','b = 1'));
  assert.equal(result.clean, true);
  assert.equal(await evaluate(result.merged_text), 3);
});

test('overlapping statement edits retain multiplicity or request review', () => {
  const base = 'export let opt = true;\nopt = !opt;\n';
  const before = base.replace('opt = !opt;', 'opt = false;\nopt = !opt;');
  const after = base + 'opt = !opt;\n';
  for (const [a,b] of [[before,after],[after,before]]) assert.equal(merge(base,a,b).clean, false);
});

test('indirect sibling calls cannot combine incompatible parameter assumptions', async () => {
  const base = 'function make(){return 42;}\nfunction use(x){return 0;}\nfunction outer(){return use(make());}\nexport const opt=outer();';
  const producer = base.replace('return 42', 'return null');
  const consumer = base.replace('return 0', 'return x.toString()');
  assert.equal(await evaluate(producer), 0);
  assert.equal(await evaluate(consumer), '42');
  for (const [a,b] of [[producer,consumer],[consumer,producer]]) assert.equal(merge(base,a,b).clean,false);
  const prefix = 'export default function(){return 1;}\n';
  for (const [a,b] of [[producer,consumer],[consumer,producer]]) {
    assert.equal(merge(prefix + base, prefix + a, prefix + b).clean, false);
  }
});

test('source ranges keep function line endings and leading documentation', async () => {
  for (const eol of ['\r\n', '\n']) {
    const base = 'export const opt=1;' + eol;
    const left = eol + 'const x=2;' + eol, right = eol + 'const y=3;' + eol;
    for (const [first,second] of [[left,right],[right,left]]) {
      const result = merge(base,base + first,base + second);
      assert.equal(result.clean,true);
      assert.equal(result.merged_text,base + first + second);
    }
  }
  const base = '// Example\r\nconst a = 1;\r\n/** documentation */\r\nfunction read(){\r\n  return 3;\r\n}\r\nexport const opt = read.toString();\r\n';
  const result = merge(base,base.replace('a = 1','a = 2'),base.replace('documentation','other documentation'));
  assert.equal(result.clean,true);
  assert.equal(await evaluate(result.merged_text), await evaluate(base));
  assert.ok(result.merged_text.includes('/** other documentation */'));
  const calls = 'const k=1;\n/** read */\nfunction read(){return k;}\nexport const opt=read();';
  const value = calls.replace('k=1', 'k=2'), docs = calls.replace('/** read */', '/** current value */');
  for (const [left,right] of [[value,docs],[docs,value]]) {
    const combined = merge(calls,left,right);
    assert.equal(combined.clean,true);
    assert.equal(await evaluate(combined.merged_text),2);
  }
});

test('one-sided edits to imports preserve evaluation order and file headers', () => {
  const base = '/* license */\nimport {\n value\n} from "./second.mjs";\nconst a = 1;\nexport const opt=value;';
  const edited = base.replace('a = 1','a = 2');
  const prefix = base.replace('import {', 'import "./first.mjs";\nimport {');
  for (const [a,b] of [[edited,prefix],[prefix,edited]]) {
    const result = merge(base,a,b);
    assert.equal(result.clean,true);
    assert.ok(result.merged_text.startsWith('/* license */'));
    assert.ok(result.merged_text.indexOf('first.mjs') < result.merged_text.indexOf('second.mjs'));
  }
});
