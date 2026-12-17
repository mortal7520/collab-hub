import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { inspectLocal, receiveLocal } from '../core/delivery.mjs';
import { runGoal } from '../core/goal.mjs';
import { resolveRuntimeConfig, sha256Hex } from '../core/config.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

function trial(t, outcomes, decision = '1\nfits') {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("UPDATE agents SET status='online'");
  const calls = [], checked = [];
  const original = 'answer\n---\n{"action":"ask"}';
  const responses = [
    JSON.stringify({action:'ask',criterion:'evidence',questions:['who?', 'later?'],next:0,reason:'trace'}),
    'witness', '{"action":"finish","reason":"verified","body":"text"}\n---\n' + original,
  ];
  const method = { name:'trace', revision:'1'.repeat(64), description:'trace evidence', rules:['include reference'],
    goal_input:true, run: async (text, goal) => {
      checked.push([text, goal]);
      const status = outcomes.shift();
      return {status, sha256:sha256Hex(text), failed:status === 'revise' ? [1] : []};
    } };
  const spec = method.name + '@' + method.revision;
  const opts = { cfg:resolveRuntimeConfig(), projectDir:process.cwd(), requestId:'trace-team', prompt:'audit changes',
    execute:true, team:true, member:'codex', reviewer:'agy', outputCheck:spec,
    checkProvider:(_, name) => { assert.equal(name, spec); return method; },
    listMethods:() => [method],
    testExecutor:async (agent, job) => {
      calls.push([agent.id, job.intent, job.prompt]);
      if (job.prompt.includes('"methods":')) return {ok:true,text:decision};
      if (responses.length) return {ok:true,text:responses.shift()};
      return {ok:true,text:job.role === 'planner' ? decision : 'corrected'};
    } };
  return { db, opts, method, calls, checked, original };
}

test('one team ID checks only the final body, preserves exploration and supports CLI and MCP inspection', async t => {
  const {db,opts,checked,calls,original} = trial(t,['passed']);
  assert.equal((await runGoal(db,{...opts,execute:false})).output_check,opts.outputCheck);
  assert.equal(calls.length + checked.length,0);
  const [result,parallel] = await Promise.all([runGoal(db,opts),runGoal(db,opts)]);
  assert.equal(parallel.inspection_only,true);
  assert.equal(parallel.output,null);
  assert.equal(result.output,original);
  assert.equal(result.accepted,false);
  assert.equal(result.status,'checks_passed');
  assert.deepEqual(checked,[[original,opts.prompt]]);
  assert.equal(result.delivery.steps[0].check.sha256,result.graph.candidate.sha256);
  assert.equal(result.explorations[0].question,'later?');
  const args = {team:true,member:opts.member,execute:true};
  const cli = await runDbCommand(db,'goal','',{...args,reviewer:opts.reviewer,prompt:opts.prompt,cwd:opts.projectDir,
    'output-check':opts.outputCheck,'request-id':opts.requestId},opts.cfg);
  const reply = await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collab_run',
    arguments:{...args,reviewer_member:opts.reviewer,goal:opts.prompt,project_dir:opts.projectDir,
      output_check:opts.outputCheck,request_id:opts.requestId}}});
  assert.deepEqual(JSON.parse(reply.result.content[0].text),JSON.parse(JSON.stringify(cli)));
  assert.equal(cli.output,original);
  assert.equal(cli.inspection_only,true);
  for (const outputCheck of ['@auto',undefined]) {
    await assert.rejects(runGoal(db,{...opts,outputCheck}),{code:'REQUEST_ID_CONFLICT'});
  }
  assert.equal(calls.length,3);
  assert.equal(checked.length,1);
});

test('losing a side investigation still requires checking, repairing and rechecking the main result',async t=>{
  const {db,opts,checked}=trial(t,['revise','passed']);
  let calls=0;
  const job={...opts,reviewer:'auto',testExecutor:async(a,o)=>{
    assert.equal(o.intent,'review');
    switch(++calls){
      case 1:return {ok:true,text:JSON.stringify({action:'ask',criterion:'check',
        questions:['backend SQLite','essential'],next:0,also:1,optional:0,reason:'alternative'})};
      case 2:throw Object.assign(Error("Claude Code can't use your Claude subscription"),{code:'PROVIDER_TURN_FAILED'});
      case 3:return {ok:true,text:'required finding'};
      case 4:return {ok:true,text:JSON.stringify({action:'finish',candidate:'draft',reason:'evidence'})};
      case 5:return {ok:true,text:'fixed'};
      default:throw Error('unexpected new turn');
    }
  }};
  const result=await runGoal(db,job);
  assert.equal(result.status,'checks_passed');
  assert.equal(result.output,'fixed');
  assert.equal(result.accepted,false);
  assert.deepEqual(checked.map(([text])=>text),['draft','fixed']);
  assert.equal(result.graph.issues[0].optional,true);
  const summary=await progress(db,job);
  assert.deepEqual(summary.task,{id:'goal:'+job.requestId,status:'checks_passed',active:0,usable:1,
    optional_missing:true,accepted:false});
  const read=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collab_poll',
    arguments:{project_dir:job.projectDir,task_id:summary.task.id,wait_ms:0}}},job.cfg);
  assert.deepEqual(read.result.structuredContent,summary);
  db.prepare('UPDATE tasks SET result_text=? WHERE id=?').run('different',result.graph.branches[0]);
  assert.equal((await progress(db,job)).task.status,'incomplete');
  assert.equal((await runGoal(db,job)).output,null);
  assert.equal(calls,5);
  assert.equal(checked.length,2);
});

test('automatic selection sees no draft, one pinned independent revision retains the original and both checks', async t => {
  const {db,opts,calls,checked,original} = trial(t,['revise','passed']);
  opts.outputCheck = '@auto';
  const result = await runGoal(db,opts);
  assert.equal(result.output,'corrected');
  assert.deepEqual(calls.map(c=>c[0]),['codex','codex','agy','codex','agy']);
  assert.ok(calls.every(c=>c[1]==='review'));
  assert.doesNotMatch(calls[0][2],/witness|answer/);
  assert.match(calls[1][2],/include reference/);
  assert.doesNotMatch(calls[2][2],/include reference/);
  assert.match(calls[3][2],/include reference/);
  assert.ok(calls[4][2].includes(JSON.stringify(original)));
  assert.deepEqual(checked,[[original,opts.prompt],['corrected',opts.prompt]]);
  const [first,edit] = result.delivery.steps;
  assert.equal(first.output,original);
  assert.equal(result.delivery.graph.issues[0].resolved_by,edit.task_id);
  db.prepare("UPDATE tasks SET result_text='changed' WHERE id=?").run(edit.task_id);
  assert.equal((await runGoal(db,opts)).output,null);
  assert.equal(calls.length,5);
});

test('no applicable method stops before planning and another reader cannot spend a turn', async t=>{
  const {db,opts,calls,checked} = trial(t,[],'0\nwrong tool');
  opts.outputCheck='@auto';
  assert.equal((await runGoal(db,{...opts,execute:false})).status,'preview');
  const first=await runGoal(db,opts);
  assert.equal(first.status,'capability_gap');
  assert.equal(first.selection.reason,'wrong tool');
  assert.deepEqual(first.steps,[]);
  assert.equal((await progress(db,opts)).task.status,'capability_gap');
  assert.equal((await runGoal(db,opts)).selection.task_id,first.selection.task_id);
  assert.equal(calls.length,1);
  assert.equal(checked.length,0);
});

function progress(db,opts,flags={}) {
  return runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.projectDir,'wait-ms':'0',...flags},opts.cfg);
}

test('one project-scoped ID follows selection, planning, checks and repair without returning content',async t=>{
  const {db,opts,calls,checked}=trial(t,['revise','passed']);
  opts.outputCheck='@auto';
  const run=opts.testExecutor;
  const observations=[];
  opts.testExecutor=async (...args)=>{
    observations.push((await progress(db,opts)).task);
    return run(...args);
  };
  await runGoal(db,opts);
  const id='goal:'+opts.requestId;
  const expected=(active,usable,status='incomplete')=>({id,status,active,usable,accepted:false});
  assert.deepEqual(observations,[expected(1,0),expected(1,0),expected(1,0),expected(1,1),expected(1,1)]);
  const {task,revision}=await progress(db,opts);
  assert.deepEqual(task,expected(0,1,'checks_passed'));
  // Every component must see the same committed snapshot. No reader owns
  // the caller's transaction, and no planning history is read twice.
  const prepare=db.prepare;
  const reads=[];
  db.prepare=function(sql){
    assert.equal(this.isTransaction,true);
    const statement=prepare.call(this,sql);
    if(!/\bFROM kv\b/i.test(sql)) return statement;
    return {get(key){ reads.push(key); return statement.get(key); }};
  };
  db.exec('PRAGMA query_only=ON');
  try {
    assert.deepEqual((await progress(db,opts)).task,task);
    assert.equal(db.isTransaction,false);
    const once=reads.splice(0);
    const records=once.filter(k=>k.startsWith('goal:'));
    assert.equal(records.length,2); // Team and the final check.
    assert.notEqual(records[0],records[1]);
    db.exec('BEGIN');
    assert.deepEqual((await progress(db,opts)).task,task);
    assert.equal(db.isTransaction,true);
    assert.deepEqual(reads,once);
    db.exec('ROLLBACK');
  } finally { db.prepare=prepare; db.exec('PRAGMA query_only=OFF'); }
  const rpc=async args=>(await handleMcpJsonRpc(db,{id:1,method:'tools/call',params:{name:'collab_poll',arguments:args}},opts.cfg)).result;
  const args={task_id:id,project_dir:opts.projectDir,wait_ms:0};
  assert.deepEqual((await rpc(args)).structuredContent,{task,revision});
  const report=await progress(db,opts,{handoff:true});
  const {handoff}=report.task;
  assert.notEqual(report.revision,revision);
  assert.deepEqual((await rpc({...args,handoff:true})).structuredContent,report);
  assert.deepEqual((await rpc({...args,handoff:true,since:report.revision})).structuredContent,
    {task_id:id,revision:report.revision,unchanged:true,status:'checks_passed'});
  assert.equal((await rpc({...args,handoff:'true'})).isError,true);
  assert.equal((await rpc({handoff:true})).isError,true);
  assert.equal(handoff.artifact.sha256,sha256Hex('corrected'));
  assert.equal(handoff.artifact.task_id,handoff.verification.at(-1).id);
  assert.equal(handoff.next,'collect');
  assert.equal(handoff.delivery,'no_receipt');
  assert.doesNotMatch(JSON.stringify(report),/corrected|witness|who\?|evidence\"\s*,|fits|later\?/);
  assert.deepEqual((await rpc({...args,since:revision})).structuredContent,
    {task_id:id,revision,unchanged:true,status:'checks_passed'});
  for(const bad of [{task_id:id},{...args,project_dir:'.'},{...args,project_dir:opts.projectDir+'/elsewhere'},
    {request_id:opts.requestId},{project_dir:opts.projectDir}]){
    assert.equal((await rpc(bad)).isError,true);
  }
  await assert.rejects(runDbCommand(db,'poll','',{'request-id':opts.requestId},opts.cfg),{code:'REQUEST_ID_UNSUPPORTED'});
  await assert.rejects(runDbCommand(db,'poll','',{cwd:opts.projectDir},opts.cfg),{code:'INVALID_GOAL'});
  db.exec("UPDATE tasks SET result_text='private tampering' WHERE title LIKE '%/answer-0'");
  const changed=await progress(db,opts,{since:revision});
  assert.deepEqual(changed.task,expected(0,0));
  const corrupt=(await progress(db,opts,{handoff:true})).task.handoff;
  assert.equal(corrupt.artifact,null);
  assert.equal(corrupt.next,'inspect_original');
  assert.equal(corrupt.evidence.at(-1).valid,false);
  assert.notEqual(changed.revision,revision);
  assert.equal(calls.length,5);
  assert.equal(checked.length,2);
});

test('a changed selection during planning prevents the next question and all certification',async t=>{
  const {db,opts,calls,checked}=trial(t,['passed']);
  const run=opts.testExecutor;
  opts.outputCheck='@auto';
  opts.testExecutor=async (...args)=>{
    const result=await run(...args);
    if(calls.length===2) db.exec("UPDATE tasks SET result_text='1' WHERE title LIKE '%/select'");
    return result;
  };
  assert.equal((await runGoal(db,opts)).status,'incomplete');
  assert.equal((await runGoal(db,opts)).output,null);
  assert.equal(calls.length,2);
  assert.equal(checked.length,0);
});

test('generated team repairs teach only rule numbers to the next planner until a clean pass',async t=>{
  const {db,opts}=trial(t,['revise','passed']);
  assert.equal((await runGoal(db,opts)).output,'corrected');
  for(const id of ['next','clean']){
    const run=trial(t,['passed']);
    const r=await runGoal(db,{...run.opts,requestId:id});
    assert.equal(r.status,'checks_passed');
    assert.equal(run.calls[0][2].includes('需要返工的检查编号为 1'),id==='next');
    assert.doesNotMatch(run.calls[0][2],/corrected|witness/);
    assert.doesNotMatch(run.calls[1][2],/需要返工/);
  }
});

for (const status of ['unavailable','revise']) {
  test('no unverified output or retries on ' + status, async t => {
    const {db,opts,calls,checked} = trial(t,[status,status]);
    const result = await runGoal(db,opts);
    assert.equal(result.status,'incomplete');
    assert.equal(result.output,null);
    assert.equal((await runGoal(db,opts)).ok,false);
    assert.equal(checked.length,status==='revise'?2:1);
    assert.equal(calls.length,2+checked.length);
  });
}

test('historical paths keep the same key and a broken read leaves no transaction', async t=>{
  const {db,opts,calls}=trial(t,['passed']);
  const relative='./sub/..';
  await runGoal(db,{...opts,projectDir:relative});
  const dir=path.resolve(relative);
  const oldScope=process.platform==='win32'?dir.toLowerCase():dir;
  const key='goal:'+sha256Hex(JSON.stringify([oldScope,opts.requestId]));
  assert.ok(db.prepare('SELECT 1 FROM kv WHERE key=?').get(key));
  assert.equal((await progress(db,opts)).task.status,'checks_passed');
  db.prepare("UPDATE kv SET value_json=json_set(value_json,'$.fingerprint','changed') WHERE key<>? AND key LIKE 'goal:%'").run(key);
  await assert.rejects(progress(db,opts),{code:'REQUEST_ID_CONFLICT'});
  assert.equal(db.isTransaction,false);
  assert.equal(calls.length,3);
});

test('a lost engine must not annotate an invalidated source or an unrelated check', async t=>{
  for(const change of ['source','child']){
    const {db,opts,method,calls}=trial(t,[]);
    method.run=()=>{
      if(change==='source') db.exec("UPDATE tasks SET result_text='replaced' WHERE title LIKE '%/answer-%'");
      else db.exec("UPDATE kv SET value_json=json_set(value_json,'$.fingerprint','changed') WHERE json_extract(value_json,'$.check.name')='trace'");
      throw Object.assign(new Error('offline'),{code:'ENGINE_UNAVAILABLE'});
    };
    const result=await runGoal(db,opts);
    assert.equal(result.stop,'GOAL_INPUT_CHANGED');
    assert.equal(result.output,null);
    assert.equal(db.prepare("SELECT count(*) n FROM kv WHERE json_extract(value_json,'$.stop') IS NOT NULL").get().n,0);
    assert.equal(calls.length,3);
    assert.equal(db.isTransaction,false);
  }
});

test('a changed source during evaluation blocks repair and invalidates inspection', async t => {
  const {db,opts,method,calls} = trial(t,['revise']);
  const run = method.run;
  method.run = (...args) => {
    db.exec("UPDATE tasks SET result_text='changed' WHERE title LIKE '%/answer-%'");
    return run(...args);
  };
  const r = await runGoal(db,opts);
  assert.equal(r.stop,'GOAL_INPUT_CHANGED');
  assert.equal((await runGoal(db,opts)).output,null);
  assert.equal(calls.length,3);
});

test('empty catalog, missing receipt and a changed reviewer cannot silently generate or dispatch again',async t=>{
  const {db,opts,calls,checked,method} = trial(t,['revise']);
  const empty = {...opts,requestId:'empty',outputCheck:'@auto',listMethods:()=>[]};
  assert.equal((await runGoal(db,empty)).status,'capability_gap');
  assert.equal((await runGoal(db,empty)).inspection_only,true);
  assert.equal(calls.length,0);
  const run = method.run;
  method.run = (...args) => {
    db.exec("UPDATE agents SET status='offline' WHERE id='agy'");
    return run(...args);
  };
  const r = await runGoal(db,opts);
  assert.equal(r.output,null);
  assert.ok(['NO_AVAILABLE_ENGINE','ENGINE_UNAVAILABLE'].includes(r.delivery.stop));
  db.exec("DELETE FROM kv WHERE json_extract(value_json,'$.check.name')='trace'");
  assert.equal((await runGoal(db,opts)).stop,'MISSING_CHECK_RECEIPT');
  assert.equal(calls.length,3);
  assert.equal(checked.length,1);
});

test('local collection is exclusive, checks the receiving bytes, and never exports the prompt', async t=>{
  const {db,opts,calls,checked}=trial(t,['revise','passed']);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ch-receive-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  opts.cfg.dataDir=dir;
  const result=await runGoal(db,opts);
  const id='goal:'+opts.requestId;
  const collect=(extra={})=>runDbCommand(db,'collect',id,{cwd:opts.projectDir,...extra},opts.cfg);
  const detail=async()=>{
    const cli=await progress(db,opts,{handoff:true});
    const rpc=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'collab_poll',arguments:{task_id:id,project_dir:opts.projectDir,handoff:true,wait_ms:0}}},opts.cfg);
    assert.deepEqual(rpc.result.structuredContent,cli);
    assert.equal(cli.task.accepted,false);
    assert.doesNotMatch(JSON.stringify([cli,rpc.result]),/ch-receive-|audit changes|witness|corrected|trace evidence/);
    for(const key of ['draft','text','output','file','prompt'])assert.equal(Object.hasOwn(cli.task.handoff,key),false);
    return cli.task.handoff;
  };
  await assert.rejects(collect({cwd:dir}),{code:'GOAL_NOT_READY'});
  for (const bad of [{cwd:undefined},{cwd:true},{'output-check':true},{'output-check':''}]) {
    await assert.rejects(collect(bad),{code:'INVALID_GOAL'});
  }
  await assert.rejects(runDbCommand(db,'collect','goal:',{cwd:opts.projectDir},opts.cfg),{code:'INVALID_GOAL'});
  await assert.rejects(collect({file:'unsafe'}),{code:'INVALID_GOAL'});
  await assert.rejects(collect({'output-check':'other'}),{code:'CHECK_REVISION_CHANGED'});
  const setRemote=x=>db.prepare('UPDATE tasks SET remote_active=? WHERE id=?').run(x,result.steps[1].task_id);
  setRemote(1);
  assert.equal((await detail()).artifact,null);
  assert.equal((await detail()).next,'inspect_original');
  await assert.rejects(collect(),{code:'GOAL_NOT_READY'});
  setRemote(0);
  assert.deepEqual(fs.readdirSync(dir),[]);
  const changed=collect();
  setRemote(1);
  await assert.rejects(changed,{code:'GOAL_INPUT_CHANGED'});
  setRemote(0);
  assert.deepEqual(fs.readdirSync(dir),[]);
  assert.equal((await detail()).next,'collect');
  const changes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const pending=changes();
  for(const expect of [true,0,'','0'.repeat(63),'G'.repeat(64),['a'.repeat(64)]]){
    await assert.rejects(collect({expect}),{code:'INVALID_GOAL'});
  }
  await assert.rejects(collect({expect:'0'.repeat(64)}),{code:'RECEIPT_MISMATCH'});
  assert.equal(changes(),pending);
  assert.deepEqual(fs.readdirSync(dir),[]);
  const copies=await Promise.all([collect(),collect()]);
  assert.deepEqual(copies.map(c=>c.replayed).sort(),[false,true]);
  const [{file,sha256}]=copies;
  assert.equal(path.dirname(file),dir);
  assert.deepEqual(copies[1],{...copies[0],replayed:!copies[0].replayed});
  assert.deepEqual(fs.readdirSync(dir),[path.basename(file)]);
  assert.equal(fs.readFileSync(file,'utf8'),result.output);
  assert.equal(sha256,sha256Hex(result.output));
  const read=await detail();
  assert.equal(read.delivery,'read_back');
  assert.equal(read.next,'done');
  assert.equal(read.verified_by,opts.outputCheck);
  const expect=read.receipt_id;
  assert.match(expect,/^[a-f0-9]{64}$/);
  assert.notEqual(expect,sha256);
  const published=changes();
  for(const receipt of [expect,expect.toUpperCase()]){
    assert.deepEqual(await collect({expect:receipt}),{...copies[0],replayed:true});
  }
  await assert.rejects(collect({expect:sha256}),{code:'RECEIPT_MISMATCH'});
  await assert.rejects(collect({cwd:dir,expect}),{code:'RECEIPT_MISMATCH'});
  assert.equal(changes(),published);
  const row=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'received:goal:%'").get();
  const update=db.prepare('UPDATE kv SET value_json=? WHERE key=?');
  const previous=JSON.parse(row.value_json);
  assert.equal(expect,previous.seal);
  for(const change of [{version:'v1'},{version:'f'.repeat(64)},{check:'x@1'},{check:'other@'+'5'.repeat(64)}]){
    const altered={...previous,...change};
    altered.seal=sha256Hex(JSON.stringify([altered.version,altered.check]));
    update.run(JSON.stringify(altered),row.key);
    const changed=await detail();
    assert.equal(changed.delivery,'unconfirmed');
    assert.equal(changed.receipt_id,undefined);
    await assert.rejects(collect({expect:altered.seal}),{code:'RECEIPT_MISMATCH'});
    await assert.rejects(collect(),{code:'GOAL_NOT_READY'});
  }
  update.run(row.value_json,row.key);
  assert.equal((await detail()).delivery,'read_back');
  fs.writeFileSync(file,'keep this local change');
  await assert.rejects(collect({expect}),{code:'RECEIPT_MISMATCH'});
  assert.equal((await detail()).delivery,'unconfirmed');
  await assert.rejects(collect(),{code:'GOAL_NOT_READY'});
  assert.equal(fs.readFileSync(file,'utf8'),'keep this local change');
  fs.unlinkSync(file);
  await assert.rejects(collect({expect}),{code:'RECEIPT_MISMATCH'});
  assert.equal((await detail()).delivery,'unconfirmed');
  await assert.rejects(collect(),{code:'GOAL_NOT_READY'});
  assert.equal(fs.existsSync(file),false);
  assert.equal(checked.length,2);
  assert.equal(calls.length,4);
});

test('a missing author receipt never produces a handoff or a file', async t=>{
  const {db,opts}=trial(t,['passed']);
  await runGoal(db,opts);
  db.exec("UPDATE kv SET value_json=json_remove(value_json,'$.steps[2].task') WHERE json_extract(value_json,'$.team')=1");
  await assert.rejects(progress(db,opts,{handoff:true}),{code:'REQUEST_RECEIPT_INVALID'});
  await assert.rejects(runDbCommand(db,'collect','goal:'+opts.requestId,{cwd:opts.projectDir},opts.cfg),
    {code:'REQUEST_RECEIPT_INVALID'});
});

test('a failed commit can reuse exactly verified bytes without publishing a partial receipt', async t=>{
  const {db,opts,checked,calls}=trial(t,['passed']);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ch-prepared-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  opts.cfg.dataDir=dir;
  const result=await runGoal(db,opts);
  const collect=()=>runDbCommand(db,'collect','goal:'+opts.requestId,{cwd:opts.projectDir},opts.cfg);
  db.exec("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON kv WHEN new.key LIKE 'received:%' BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  await assert.rejects(collect(),/injected failure/);
  assert.equal((await progress(db,opts,{handoff:true})).task.handoff.delivery,'no_receipt');
  assert.equal(fs.readdirSync(dir).length,1); // Private bytes, no committed pointer.
  const initial=fs.statSync(path.join(dir,fs.readdirSync(dir)[0]),{bigint:true}).ino;
  db.exec('DROP TRIGGER fail_save');
  const exec=db.exec.bind(db);
  db.exec=sql=>{
    if(sql==='COMMIT') throw new Error('interrupted commit');
    return exec(sql);
  };
  try { await assert.rejects(collect(),/interrupted commit/); }
  finally { db.exec=exec; }
  assert.equal((await progress(db,opts,{handoff:true})).task.handoff.delivery,'no_receipt');
  const [privateCopy]=fs.readdirSync(dir);
  const inode=fs.statSync(path.join(dir,privateCopy),{bigint:true}).ino;
  assert.equal(inode,initial);
  const orphan=path.join(dir,privateCopy);
  fs.writeFileSync(orphan,'local change during recovery');
  await assert.rejects(collect(),{code:'LOCAL_RECEIPT_UNCONFIRMED'});
  assert.equal(fs.readFileSync(orphan,'utf8'),'local change during recovery');
  assert.equal((await progress(db,opts,{handoff:true})).task.handoff.delivery,'no_receipt');
  fs.writeFileSync(orphan,result.output);
  const received=await collect();
  assert.equal(received.delivery,'read_back');
  assert.equal(received.replayed,false);
  assert.equal(fs.statSync(received.file,{bigint:true}).ino,inode);
  assert.equal(fs.readFileSync(received.file,'utf8'),result.output);
  assert.deepEqual(fs.readdirSync(dir),[path.basename(received.file)]);
  assert.equal(checked.length,1);
  assert.equal(calls.length,3);
});

test('a stale unpublished version cannot occupy the next version or expose a corrupt draft', async t=>{
  const db=openDb(':memory:');
  t.after(()=>db.close());
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ch-version-'));
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const key='goal:'+sha256Hex('same-project-and-request');
  let body='stale', invalid=true;
  const read=()=>{
    if (db.isTransaction) body='current';
    const receipt=db.prepare('SELECT value_json FROM kv WHERE key=?').get('received:'+key);
    const handoff={next:'collect',check:{name:'trace',revision:'1'.repeat(64)},
      artifact:{sha256:sha256Hex(invalid?'other':body)}};
    return {task:{id:'goal:versions',handoff},key,output:body,version:sha256Hex(key+body),receipt};
  };
  const collect=()=>receiveLocal(db,{dataDir},read);
  await assert.rejects(collect(),{code:'LOCAL_RECEIPT_UNCONFIRMED'});
  assert.deepEqual(fs.readdirSync(dataDir),[]);
  invalid=false;
  await assert.rejects(collect(),{code:'GOAL_INPUT_CHANGED'});
  assert.equal(read().receipt,undefined);
  const [stale]=fs.readdirSync(dataDir);
  const result=await collect();
  assert.equal(result.replayed,false);
  assert.equal(fs.readFileSync(result.file,'utf8'),'current');
  assert.equal(fs.readFileSync(path.join(dataDir,stale),'utf8'),'stale');
  assert.equal((await collect()).replayed,true);
});

test('missing version or damaged legacy receipt degrades to inspection without accessing a file',()=>{
  for (const [key,version,raw] of [['goal:'+sha256Hex('k'),undefined,'{"layout":2}'],['goal:?',sha256Hex('v'),'{']]) {
    const handoff={artifact:null};
    inspectLocal({}, {task:{handoff},key,version,receipt:{value_json:raw}});
    assert.deepEqual(handoff,{artifact:null,delivery:'unconfirmed',next:'inspect_original'});
  }
});
