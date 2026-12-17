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

test('a pinned planner waits for its own capacity after independent evidence arrived',async t=>{
  const {db,enqueue,tick,calls,expire,poll} = lab(t,[JSON.stringify(ask),'evidence',finish]);
  await enqueue();
  await tick();
  await tick();
  setCooldown(db,'codex',300);
  await tick();
  assert.equal((await poll()).continuation.status,'cooldown');
  assert.deepEqual(calls,['codex','agy']);
  expire();
  await tick();
  assert.deepEqual(calls,['codex','agy','codex']);
  assert.equal((await poll()).handoff.delivery,'read_back');
});

test('a duplicate submission reports a changed assignment or sealed output immediately',async t=>{
  for (const fault of ['assignment','seal','timeout']) {
    const {db,enqueue,tick,calls,poll} = lab(t,[JSON.stringify(ask)]);
    await enqueue();
    await tick();
    if(fault==='assignment'){
      db.exec("UPDATE kv SET value_json=json_set(value_json,'$.contract','invalid') WHERE key GLOB 'goal:*'");
      await assert.rejects(enqueue(),{code:'GOAL_INPUT_CHANGED'});
    } else if(fault==='timeout'){
      db.exec("UPDATE tasks SET status='failed',error_code='INCOMPLETE_WEB_ANSWER',result_text=NULL");
      assert.equal((await poll()).handoff.work,'uncertain');
      assert.equal((await poll()).handoff.next,'inspect_original');
    } else {
      db.exec("UPDATE tasks SET result_text='changed'");
      const replay = await enqueue();
      assert.equal(replay.inspection_only,true);
      assert.equal(replay.stop,'GOAL_OUTPUT_CHANGED');
      assert.equal(replay.status,'incomplete');
    }
    await tick();
    assert.equal((await poll()).continuation.status,'blocked');
    assert.deepEqual(calls,['codex']);
  }
});

test('only explicitly checked local team goals can enter the reconciler',async t=>{
  const {db,opts,calls,tick} = lab(t,[]);
  for (const change of [{team:false},{outputCheck:'@auto'},{outputCheck:undefined},{projectDir:'.'},{draft:'draft'}]) {
    await assert.rejects(runGoal(db,{...opts,...change}),{code:'INVALID_GOAL'});
  }
  const run = {team:true,background:true,project_dir:opts.projectDir,execute:true,request_id:'mixed',output_check:'trace'};
  for (const args of [{prompt:'run'},{goal:'run',delegate:'edit',files:['item.txt'],intent:'implement',verify_cmd:'node --version'},
                      {goal:'run',from_team:'prior',evidence:'item'},{goal:'run',prompt:'edit'},{goal:'run',request_id:''}]) {
    const rpc=await handleMcpJsonRpc(db,{id:1,method:'tools/call',params:{name:'collab_run',
      arguments:{...run,...args}}},opts.cfg);
    assert.equal(rpc.result.isError,true);
    assert.equal(JSON.parse(rpc.result.content[0].text).code,'INVALID_GOAL');
  }
  const cli={background:true,team:true,cwd:opts.projectDir,prompt:'check','request-id':'mixed','output-check':'trace'};
  for(const [cmd,change] of [['run',{}],['goal',{cwd:true}],['goal',{'file-sets':'items'}],['goal',{'request-id':''}]]){
    await assert.rejects(runDbCommand(db,cmd,'',{...cli,...change},opts.cfg),{code:'INVALID_GOAL'});
  }
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,0);
  await tick();
  assert.deepEqual(calls,[]);
  assert.equal(db.prepare("SELECT count(*) n FROM kv WHERE key GLOB 'wake:*'").get().n,0);
});

function interruptWrite(db, predicate) {
  let fired=false;
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const entry=prepare(sql);
    if(!sql.includes('kv')) return entry;
    const run=entry.run.bind(entry);
    entry.run=(...args)=>{
      if (predicate(sql,...args)) {
        fired=true;
        db.prepare=prepare;
        throw Object.assign(new Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:5});
      }
      return run(...args);
    };
    return entry;
  };
  return () => assert.equal(fired,true,'expected SQLite write was not reached');
}

test('a failed parent write after task reservation never dispatches that unbound turn',async t=>{
  const {db,enqueue,tick,calls,poll}=lab(t,[]);
  await enqueue();
  const confirm=interruptWrite(db,(sql,key)=>sql.startsWith('INSERT INTO kv') && key.startsWith('goal:'));
  await tick();
  confirm();
  await tick();
  assert.equal((await poll()).continuation.status,'blocked');
  assert.deepEqual(calls,[]);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM steps').get().n,0);
});

test('a busy receipt commit reopens matching bytes even with all models offline',async t=>{
  for(const offline of [false,true]){
    const {db,dir,enqueue,tick,calls,checks,poll}=lab(t,[JSON.stringify(ask),'source',finish]);
    const receipts=()=>db.prepare("SELECT count(*) n FROM kv WHERE key GLOB 'received:goal:*'").get().n;
    await enqueue();
    await tick();
    await tick();
    const confirm=interruptWrite(db,(sql,key)=>sql.startsWith('INSERT INTO kv') && key.startsWith('received:'));
    await tick();
    confirm();
    assert.equal(receipts(),0);
    assert.equal((await poll()).handoff.delivery,'no_receipt');
    const files=readdirSync(dir);
    assert.equal(files.filter(f=>f.startsWith('received-')).length,1);
    if(offline)db.exec('UPDATE agents SET enabled=0');
    await tick();
    assert.equal(receipts(),1);
    assert.equal((await poll()).handoff.delivery,'read_back');
    assert.deepEqual(calls,['codex','agy','codex']);
    assert.deepEqual(checks,['verified text']);
    assert.deepEqual(readdirSync(dir),files);
  }
});

test('a correction can wait for a pinned reviewer and complete with just one repair',async t=>{
  const {db,enqueue,tick,calls,method,poll,expire}=lab(t,[JSON.stringify(ask),'source',finish,'corrected']);
  const checks=[];
  method.run=async text=>{
    checks.push(text);
    if (checks.length===1){
      setCooldown(db,'agy',120);
      return {sha256:sha256Hex(text),status:'revise',failed:[1]};
    }
    return {sha256:sha256Hex(text),status:'passed',failed:[]};
  };
  await enqueue();
  for(let i=0;i<3;i++)await tick();
  assert.equal((await poll()).continuation.status,'cooldown');
  expire();
  await tick();
  const result=await poll();
  assert.equal(result.handoff.delivery,'read_back');
  assert.equal(result.handoff.artifact.sha256,sha256Hex('corrected'));
  assert.deepEqual(checks,['verified text','corrected']);
  assert.deepEqual(calls,['codex','agy','codex','agy']);
});

test('resubmission stays read-only after queue retirement, including after a host change',async t=>{
  for(const done of [true,false]){
    const replies=done?[JSON.stringify(ask),'evidence',finish]:[JSON.stringify({action:'gap',reason:'need sources'})];
    const {db,opts,calls,checks,method,enqueue,tick,poll}=lab(t,replies);
    await enqueue();
    for(let i=0;i<(done?3:1);i++) await tick();
    assert.equal(replies.length,0);
    const original=await poll();
    const before=db.prepare('SELECT total_changes() n').get().n;
    const repeat=await enqueue();
    assert.equal(repeat.inspection_only,true);
    assert.equal(repeat.status,original.status);
    assert.equal(repeat.output,undefined);
    method.revision='c'.repeat(64);
    await assert.rejects(enqueue(),{code:'GOAL_INPUT_CHANGED'});
    method.revision='a'.repeat(64);
    opts.cfg.integrations.publicTeam={projectDir:opts.projectDir,reviewers:['agy']};
    await assert.rejects(enqueue(),{code:'GOAL_INPUT_CHANGED'});
    assert.deepEqual(await poll(),original);
    assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
    assert.equal(calls.length,done?3:1);
    assert.equal(checks.length,done?1:0);
  }
});

test('a sealed turn still running under its original ID is observed without any dispatch',async t=>{
  const {db,enqueue,tick,calls,poll} = lab(t,[JSON.stringify(ask),'evidence',finish]);
  await enqueue();
  await tick();
  // The original receipt can be temporarily in flight. A new claim may
  // only follow that receipt. It cannot resend the prompt or change the pin.
  db.exec("UPDATE tasks SET status='running' WHERE member='codex'");
  await tick();
  assert.equal((await poll()).handoff.next,'wait');
  assert.equal((await poll()).continuation.status,'queued');
  assert.deepEqual(calls,['codex']);
  db.exec("UPDATE tasks SET status='completed' WHERE member='codex'");
  await tick();
  await tick();
  assert.equal((await poll()).handoff.delivery,'read_back');
  assert.deepEqual(calls,['codex','agy','codex']);
});

test('a withdrawn receipt after a busy retirement leaves one notice, without republishing',async t=>{
  const {db,dir,calls,checks,enqueue,tick,poll}=lab(t,[JSON.stringify(ask),'source',finish]);
  await enqueue();
  await tick();
  await tick();
  const confirm=interruptWrite(db,(sql,key)=>sql.startsWith('DELETE FROM kv') && key.startsWith('wake:goal:'));
  await tick();
  confirm();
  const saved=await poll();
  assert.equal(saved.handoff.delivery,'read_back');
  const file=readdirSync(dir).find(f=>f.startsWith('received-'));
  assert.ok(file);
  rmSync(path.join(dir,file));
  await tick();
  const missing=await poll();
  assert.equal(missing.handoff.delivery,'unconfirmed');
  assert.equal(missing.continuation.status,'blocked');
  assert.equal(missing.continuation.notice.reason,'GOAL_NOT_READY');
  assert.equal(missing.continuation.notice.completed,saved.handoff.evidence.length);
  await tick();
  assert.deepEqual(await poll(),missing);
  assert.deepEqual(calls,['codex','agy','codex']);
  assert.deepEqual(checks,['verified text']);
  assert.equal(readdirSync(dir).filter(f=>f.startsWith('received-')).length,0);
});

test('a live remote step still supports a decision wait until its receipt changes',async t=>{
  const {db,dir,opts,calls,enqueue,tick}=lab(t,[JSON.stringify(ask)]);
  await enqueue();
  await tick();
  // Foreground records had no wake ticket. Exercise the same active receipt.
  db.exec("DELETE FROM kv WHERE key GLOB 'wake:goal:*'; UPDATE tasks SET status='dispatched',remote_active=1,external_id='in-flight'");
  const read=wait_ms=>pollTask(db,'goal:bg-test',{project_dir:dir,handoff:true,wait_ms},opts.cfg);
  const first=await read(0);
  assert.equal(first.task.active,1);
  assert.equal(first.task.handoff.next,'inspect_original');
  const response=read(800);
  db.exec("UPDATE tasks SET status='completed',remote_active=0");
  const end=await response;
  assert.equal(end.task.active,0);
  assert.notEqual(end.revision,first.revision);
  assert.deepEqual(calls,['codex']);
});
