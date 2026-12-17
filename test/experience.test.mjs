import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { compareMethods } from '../core/experience.mjs';

const context = 'a'.repeat(64);
const good = { passed: true, rework: 0, interventions: 0 };
const first = { context, input: 'b'.repeat(64), baseline: good, alternative: good, pairs: [[10,9],[9,8],[11,10]] };
const next = { ...first, input: 'c'.repeat(64) };
const advise = (...history) => compareMethods({ context, applicable: true, history });

test('one matched win buys a trial, a second distinct input earns a preference', () => {
  assert.equal(advise().advice, 'baseline');
  assert.equal(advise(first).advice, 'trial');
  assert.equal(advise(first, first).advice, 'trial');
  assert.equal(advise(first, next).advice, 'prefer');
  const other = { ...first, context: 'd'.repeat(64) };
  assert.equal(advise(other, next).advice, 'trial');
  assert.equal(advise(first, other).reason, 'changed');
  assert.equal(compareMethods({ context, applicable: false, history: [first, next] }).reason, 'inapplicable');
});

test('a failed run, a lost advantage or extra work immediately retires the preference', () => {
  for (const extra of [{rework:1}, {interventions:1}, {passed:false}]) {
    const bad = { ...next, alternative: { ...good, ...extra } };
    if (extra.passed === false) bad.pairs = [];
    assert.equal(advise(first, bad).advice, 'baseline');
    assert.equal(advise(bad, first).advice, 'trial');
  }
  const badBase = { ...next, baseline: { ...good, passed: false }, pairs: [] };
  assert.equal(advise(first, badBase).advice,'neither');
  for (const pairs of [
    [[0,0],[0,0],[0,0]], [[100,99],[100,99],[100,99]],
    [[100,10],[100,11],[100,101]], [[0,200],[0,1],[0,0]],
  ]) assert.equal(advise(first,{...next,pairs}).reason, 'inconclusive');
  const wins = Array.from({length:7}, () => [101,90]);
  const pairs = [...wins, [98,120], [98,120]];
  assert.equal(advise(first,{...next,pairs}).advice, 'prefer');
  pairs[6] = [100,120];
  assert.equal(advise(first,{...next,pairs}).advice, 'baseline');
});

test('reject malformed reports instead of inferring quality, identity or cost', () => {
  for (const change of [
    {input:'x'}, {baseline:{passed:true}}, {alternative:{...good,rework:-1}}, {context:null}, {extra:true},
    {pairs:[[10,9],[10,9]]}, {pairs:[[1,1],[1,1],[1,Infinity]]}, {pairs:[[1,1,1]]}, {pairs:Array(33).fill([2,1])},
  ]) assert.throws(() => advise({...first,...change}),{code:'INVALID_COMPARISON'});
  for (const pairs of [[], [[9,8],[9,9]]]) {
    const incomplete = { ...first, alternative:{...good,rework:1}, pairs };
    assert.throws(() => advise(incomplete), { code:'INVALID_COMPARISON' });
  }
  assert.equal(advise({ ...first, alternative:{...good,passed:false}, pairs:[[11,6]] }).reason, 'quality');
  assert.throws(() => advise(first,first,first),{code:'INVALID_COMPARISON'});
});

test('the offline comparison command returns only advice without opening the workspace or a database', () => {
  const root = join(tmpdir(),randomUUID());
  const report = JSON.stringify({context, applicable:true, history:[first,next]});
  function cli(input, ...args) {
    const env = {...process.env, COLLAB_HUB_APP_ROOT:root, COLLAB_HUB_DB_PATH:join(root,'x.db')};
    return spawnSync(process.execPath, ['bin/collab-hub.mjs','compare',...args], { input, encoding:'utf8', env });
  }
  const ok = cli(report);
  assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), {advice:'prefer',reason:'replicated'});
  for (const [data,...args] of [[report,'--execute'],[report,'--'],[report.slice(0,-2)],
    [report+report],[report+' '.repeat(262144)],['{"team":true,"delegate":"x"}'],[Buffer.from([255])]]) {
    const r = cli(data,...args);
    assert.equal(r.status,1);
    assert.equal(r.stdout,'');
    assert.equal(JSON.parse(r.stderr).code,'INVALID_COMPARISON');
  }
  assert.equal(existsSync(root),false);
});
