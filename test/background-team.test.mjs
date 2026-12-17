import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, setCooldown } from '../core/db.mjs';
import { resolveRuntimeConfig, sha256Hex } from '../core/config.mjs';
import { runGoal } from '../core/goal.mjs';
import { advanceBackground } from '../core/wake.mjs';
import { pollTask } from '../core/task-poll.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

const ask = {action:'ask',criterion:'source',reason:'compare',questions:['origin?','counterexample?'],next:0};
const finish = JSON.stringify({action:'finish',reason:'verified',candidate:'verified text'});

function lab(t, replies, reviewer='agy') {
  const dir = mkdtempSync(path.join(os.tmpdir(),'team-'));
  const db = openDb(':memory:');
  t.after(() => { db.close(); rmSync(dir,{recursive:true,force:true}); });
  db.exec("UPDATE agents SET status='online', enabled=(id IN ('codex','agy','claude'))");
  const cfg = {...resolveRuntimeConfig(),dataDir:dir,workspaceRoot:dir,integrations:{}};
  const calls = [], checks = [];
  const method = {name:'trace',revision:'a'.repeat(64),description:'origin',rules:['include source'],
    run:async text => {
      assert.equal(db.isTransaction,false);
      checks.push(text);
      return {status:'passed',sha256:sha256Hex(text),failed:[]};
    }};
  const opts = {team:true,background:true,projectDir:dir,requestId:'bg-test',prompt:'private brief',
    member:'codex',reviewer,execute:true,outputCheck:'trace',checkProvider:()=>method,cfg,
    testExecutor:async (agent,job)=>{
      assert.equal(job.intent,'review');
      assert.equal(db.isTransaction,false);
      calls.push(agent.id);
      const text = replies.shift();
      assert.ok(text);
      return {ok:true,text:typeof text === 'function' ? await text() : text};
    }};
  const poll = async () => (await pollTask(db,'goal:bg-test',{project_dir:dir,handoff:true},cfg)).task;
  const tick = () => advanceBackground(db,cfg,opts);
  const enqueue = () => runGoal(db,opts);
  const expire = () => db.exec("DELETE FROM cooldowns; UPDATE kv SET value_json=json_remove(value_json,'$.until') WHERE key GLOB 'wake:goal:*'");
  return {db,dir,opts,calls,checks,method,poll,tick,enqueue,expire};
}

test('one queued goal survives competing owners, a pre-dispatch limit and a duplicate submit',async t=>{
  const {db,dir,opts,calls,checks,poll,tick,enqueue,expire} = lab(t,[
    JSON.stringify({...ask,also:1}),'independent','second',finish],'auto');
  assert.equal((await runGoal(db,{...opts,execute:false})).background,true);
  await tick();
  assert.equal((await poll()),null);
  assert.equal((await enqueue()).status,'queued');
  assert.equal((await enqueue()).replayed,true);
  assert.equal(calls.length,0);
  await Promise.all([tick(),tick()]);
  assert.deepEqual(calls,['codex']);
  const plan = (await poll()).handoff.evidence[0];
  setCooldown(db,'agy',300);
  await tick();
  assert.deepEqual(calls,['codex','claude']);
  await tick();
  const wait = await poll();
  assert.equal(wait.handoff.next,'wait');
  assert.equal(wait.continuation.status,'cooldown');
  await tick();
  assert.deepEqual(await poll(),wait);
  expire();
  await tick();
  await tick();
  const done = await poll();
  assert.deepEqual(done.handoff.evidence[0],plan);
  assert.equal(done.handoff.delivery,'read_back');
  assert.equal(done.accepted,false);
  assert.equal(done.continuation,undefined);
  await enqueue();
  await tick();
  assert.deepEqual(calls,['codex','claude','agy','codex']);
  assert.deepEqual(checks,['verified text']);
  const files = readdirSync(dir).filter(f=>f.startsWith('received-'));
  assert.equal(files.length,1);
  assert.equal(readFileSync(path.join(dir,files[0]),'utf8'),'verified text');
  assert.ok(!JSON.stringify(done).includes(opts.prompt));
});

test('pinned workers wait without substitution and a missing input yields one persistent brief',async t=>{
  const {db,calls,poll,tick,enqueue,expire} = lab(t,[JSON.stringify(ask),'evidence',
    JSON.stringify({action:'gap',reason:'missing data'})]);
  await enqueue();
  await tick();
  setCooldown(db,'agy',300);
  await tick();
  assert.equal((await poll()).continuation.status,'cooldown');
  assert.deepEqual(calls,['codex']);
  expire();
  await tick();
  await tick();
  const blocked = (await poll()).continuation;
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.notice.reason,'capability_gap');
  assert.equal(blocked.notice.decision,'supply_input');
  const changes = () => db.prepare("SELECT total_changes() n").get().n;
  const n = changes();
  await tick();
  assert.deepEqual((await poll()).continuation,blocked);
  assert.equal(changes(),n);
  assert.deepEqual(calls,['codex','agy','codex']);
});

test('late owner cannot seal a reply and a successor never reissues it',async t=>{
  const {db,calls,poll,tick,enqueue} = lab(t,[async ()=>{
    await tick();
    assert.deepEqual(calls,['codex']);
    db.exec("UPDATE kv SET value_json=json_set(value_json,'$.generation',88) WHERE key GLOB 'wake:goal:*'");
    return JSON.stringify(ask);
  }]);
  await enqueue();
  await tick();
  assert.equal((await poll()).handoff.evidence[0].valid,false);
  await tick();
  assert.equal((await poll()).continuation.status,'blocked');
  assert.deepEqual(calls,['codex']);
});

test('unknown delivery and altered inputs do not schedule any further work',async t=>{
  for (const fault of ['remote','check','store','prompt']) {
    const {db,calls,method,opts,poll,tick,enqueue} = lab(t,[JSON.stringify(ask)]);
    await enqueue();
    await tick();
    if (fault==='remote') db.exec("UPDATE tasks SET remote_active=1");
    if (fault==='check') method.revision='b'.repeat(64);
    if (fault==='store') opts.cfg.dataDir=path.join(opts.projectDir,'other');
    if (fault==='prompt') db.exec("UPDATE kv SET value_json=json_set(value_json,'$.input.prompt','different') WHERE key GLOB 'wake:goal:*'");
    await tick();
    await tick();
    assert.deepEqual(calls,['codex'],fault);
    assert.equal((await poll()).continuation.notice.reason,fault==='remote'?'INSPECT_ORIGINAL':'GOAL_INPUT_CHANGED');
  }
});

test('only explicitly checked local team goals can enter the reconciler',async t=>{
  const {db,opts,calls,tick} = lab(t,[]);
  for (const change of [{team:false},{outputCheck:'@auto'},{outputCheck:undefined},{projectDir:'.'},{draft:'draft'}]) {
    await assert.rejects(runGoal(db,{...opts,...change}),{code:'INVALID_GOAL'});
  }
  for (const args of [{prompt:'run'},{goal:'run',delegate:true},{goal:'run',prompt:'edit'}]) {
    const rpc=await handleMcpJsonRpc(db,{id:1,method:'tools/call',params:{name:'collab_run',
      arguments:{...args,team:true,background:true,project_dir:opts.projectDir,execute:true}}},opts.cfg);
    assert.ok(rpc.error || rpc.result?.isError);
  }
  await assert.rejects(runDbCommand(db,'run','',{background:true,prompt:'edit'},opts.cfg),{code:'INVALID_GOAL'});
  await tick();
  assert.deepEqual(calls,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM kv WHERE key GLOB 'wake:*'").get().n,0);
});
