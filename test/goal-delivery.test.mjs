import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {openDb} from '../core/db.mjs';
import {sha256Hex, resolveRuntimeConfig} from '../core/config.mjs';
import {runGoal} from '../core/goal.mjs';
import {parseCheckResult, loadCheck, listChecks} from '../core/delivery.mjs';
import {handleMcpJsonRpc} from '../surface/mcp.mjs';

function lab(t, initialOutput = 'first') {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("UPDATE agents SET status='online'");
  const inputs = [], checks = [];
  const opts = {
    requestId: 'order', projectDir: process.cwd(), prompt: 'Return usable copy', outputCheck: 'house',
    execute: true, member: 'codex', reviewer: 'agy', cfg: resolveRuntimeConfig(),
    testExecutor: async (agent, args) => {
      inputs.push({member: agent.id, prompt: args.prompt, intent: args.intent});
      return {ok:true, text: inputs.length === 1 ? initialOutput : 'fixed'};
    },
    checkProvider: (_, name) => ({name, revision: 'rev1', run: async text => {
      checks.push(text);
      const passed = text === 'fixed';
      return {status:passed ? 'passed' : 'revise', sha256:sha256Hex(text), failed:passed ? [] : [2]};
    }}),
  };
  return {db, opts, inputs, checks};
}

test('checked delivery repairs once across families, learns without copying, inspects without dispatch', async t=>{
  const {db, opts, inputs, checks} = lab(t);
  const r = await runGoal(db, opts);
  assert.equal(r.output, 'fixed');
  assert.equal(r.accepted, false);
  assert.deepEqual(checks, ['first','fixed']);
  const [first,fix] = r.steps.map(s => s.task_id);
  assert.deepEqual(r.graph.issues, [{artifact:first, reason:'revise', rules:[2], resolved_by:fix}]);
  assert.deepEqual(r.graph.artifacts[1].inputs,[first]);
  assert.deepEqual(inputs.map(i=>[i.member,i.intent]), [['codex','review'],['agy','review']]);
  assert.match(inputs[1].prompt, /first/);
  assert.deepEqual((await runGoal(db,opts)).steps, r.steps);
  assert.equal(checks.length, 2);
  await assert.rejects(runGoal(db,{...opts,outputCheck:'other'}), {code:'REQUEST_ID_CONFLICT'});
  const next = await runGoal(db,{...opts,requestId:'new'});
  assert.deepEqual(next.method.focus, [2]);
  assert.equal(next.steps.length, 1);
  assert.doesNotMatch(inputs.at(-1).prompt,/first|fixed/);
  assert.deepEqual((await runGoal(db,{...opts,requestId:'again'})).method.focus, []);
  db.prepare("UPDATE tasks SET result_text='changed' WHERE id=?").run(r.steps[1].task_id);
  assert.equal((await runGoal(db,opts)).ok,false);
});

test('no repeated repair, unknown check is not a content failure, clipped work is not checked',async t=>{
  const {db,opts,checks}=lab(t);
  for (const [text,expected] of [['wrong',2],['x'.repeat(32001),1]]) {
    const r=await runGoal(db,{...opts,requestId:'order-'+expected,testExecutor:async()=>({ok:true,text})});
    assert.equal(r.ok,false);
    assert.equal(r.output,null);
    assert.equal(r.steps.length,expected);
  }
  assert.equal(checks.length,2);
  const r=await runGoal(db,{...opts,checkProvider:()=>({name:'test',revision:'a',run:async()=>({status:'unavailable'})})});
  assert.equal(r.ok,false);
  assert.equal(r.steps.length,1);
});

test('malformed, mismatched, truncated and non-enforced receipts never release output or diagnostics',()=>{
  const sha256=sha256Hex('client-visible');
  const receipt=(failed,extra={})=>JSON.stringify({sha256,failed,...extra});
  const good={code:0,ok:true,stdout:receipt([]),enforcement:'os_enforced:srt-win',stdout_truncated:false};
  assert.equal(parseCheckResult(good,sha256).status,'passed');
  const revise={...good,code:1,ok:false,stdout:receipt([2])};
  assert.equal(parseCheckResult(revise,sha256).status,'revise');
  for (const bad of [{stdout:receipt([],{sha256:'wrong'})},{stdout:'not JSON'}, {signal:'SIGTERM'}, {stdout_truncated:true},
    {enforcement:'none'},{stdout:receipt([2])},{stdout:receipt([],{detail:'private'})},{...revise,stdout:receipt([])},
    {...revise,stdout:receipt([2,2])},{...revise,stdout:receipt([-1])},{...revise,code:9}]) {
    const r=parseCheckResult({...good,...bad,stderr:'private'},sha256);
    assert.deepEqual(r,{status:'unavailable',sha256,failed:[]});
  }
});

test('MCP rejects paths and executable arguments even in checked goal mode',async t=>{
  const {db,opts}=lab(t);
  for (const name of ['../check','UPPER','x.mjs',null,'C:/agent']) {
    assert.throws(()=>loadCheck(opts.cfg,name),{code:'INVALID_CHECK'});
  }
  const r=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'collab_run',arguments:{goal:'a',request_id:'a',project_dir:process.cwd(),output_check:'x',verify_cmd:'node local.mjs',execute:true}}});
  assert.equal(r.result.isError,true);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,0);
});
test('check a supplied artifact before selecting a worker, never autoaccept, never rerun a replay', async t=>{
  // The user already supplied attempt one. The first model invocation is the repair.
  const {db,opts,inputs,checks}=lab(t, 'fixed');
  const job={...opts, draft:'fixed', reviewer:'auto'};
  db.exec("UPDATE agents SET enabled=0");
  const result=await runGoal(db,job);
  assert.equal(result.status,'checks_passed');
  assert.equal(result.accepted,false);
  assert.equal(result.output,'fixed');
  assert.equal((await runGoal(db,job)).inspection_only,true);
  assert.equal(inputs.length,0);
  assert.equal(checks.length,1);
  await assert.rejects(runGoal(db,{...job,draft:'wrong'}),{code:'REQUEST_ID_CONFLICT'});
  db.exec("UPDATE agents SET enabled=1");
  const updated=await runGoal(db,{...job,requestId:'subsequent',draft:'wrong'});
  assert.equal(updated.output,'fixed');
  assert.deepEqual(updated.steps.map(s=>[s.stage,s.check.status]), [['supplied','revise'],['repair','passed']]);
  assert.deepEqual(checks,['fixed','wrong','fixed']);
  assert.equal(inputs.length,1);
  assert.match(inputs[0].prompt,/wrong/);
  assert.doesNotMatch(inputs[0].prompt,/另一位成员的成果/);
  const other=await runGoal(db,{...opts,outputCheck:'different',requestId:'other'});
  assert.deepEqual(other.method.focus,[]);
});

test('a rejected correction of supplied work stops after its single model turn',async t=>{
  const {db,opts,inputs,checks}=lab(t);
  const r=await runGoal(db,{...opts, draft:'wrong', reviewer:'auto'});
  assert.equal(r.ok,false);
  assert.equal(r.output,null);
  assert.equal(inputs.length,1);
  assert.deepEqual(checks,['wrong','first']);
  assert.deepEqual(r.steps.map(s=>s.check.status),['revise','revise']);
});

test('failed retries, missing tools and supplied material leave verified reminders alone', async t => {
  const { db, opts } = lab(t);
  const repaired = await runGoal(db, opts);
  assert.equal(repaired.ok, true);
  const failed = await runGoal(db,{...opts,requestId:'two-fails',testExecutor:async()=>({ok:true,text:'invalid'})});
  assert.equal(failed.ok,false);
  const unverified = await runGoal(db,{...opts,requestId:'lost-check',checkProvider:()=>({
    name:'house',revision:'rev1',run:async()=>({status:'unavailable'})
  })});
  assert.equal(unverified.ok, false);
  assert.equal(unverified.steps.length, 1);
  assert.deepEqual(unverified.method.focus,[2]);
  const external=await runGoal(db,{...opts,requestId:'external',draft:'supplied',reviewer:'auto',
    checkProvider:()=>({name:'house',revision:'rev1',run:async text=>({
      sha256:sha256Hex(text),failed:text==='supplied'?[8]:[],status:text==='supplied'?'revise':'passed'
    })})});
  assert.ok(external.ok);
  const next=await runGoal(db,{...opts,requestId:'after'});
  assert.deepEqual(next.method.focus,[2]);
  assert.deepEqual((await runGoal(db,{...opts,requestId:'clean'})).method.focus,[]);
});

test('discover only explicit pinned descriptions, without dispatch, imports or unrelated status', async t=>{
  const appRoot=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-'));
  const dir=path.join(appRoot,'local','goal-checks');
  fs.mkdirSync(dir,{recursive:true});
  const cfg={...resolveRuntimeConfig(),appRoot};
  const db=openDb(':memory:');
  const description='Check recorded durations';
  const rules=['Unique entries','Sum the durations'];
  const header='// @collab-check '+JSON.stringify({description,rules});
  const install=(name,first,pinned=true)=>{
    const key='COLLAB_HUB_CHECK_'+name.toUpperCase().replaceAll('-','_')+'_SHA256';
    const old=process.env[key];
    const bytes=first+'\r\nthrow Error("do not publish private code");\n';
    fs.writeFileSync(path.join(dir,name+'.mjs'),bytes);
    const revision=sha256Hex(bytes);
    if(pinned) process.env[key]=revision;
    t.after(()=>{if(old===undefined) delete process.env[key];else process.env[key]=old;});
    return revision;
  };
  t.after(()=>{db.close();fs.rmSync(appRoot,{recursive:true,force:true});});
  const name='day-book';
  const revision=install(name,header);
  install('unpublished','// ordinary host checker');
  install('untrusted',header,false);
  install('too-big',header+'\n'+'a'.repeat(256*1024));
  install('malformed','// @collab-check {"description":"oops","rules":[]}');
  install('mismatch',header);
  fs.appendFileSync(path.join(dir,'mismatch.mjs'),'changed');
  install('surplus','// @collab-check {"description":"x","rules":["one"],"extra":true}');
  install('spoof','// @collab-check {"description":"x","rules":["one"],"goal_input":true}');
  install('multiline','// @collab-check '+JSON.stringify({description:'A\nB',rules}));
  install('oversize','// @collab-check '+JSON.stringify({description:'长'.repeat(500),rules}));
  const result=await handleMcpJsonRpc(db,{id:7,method:'tools/call',params:{name:'collab_status',
    arguments:{checks_only:true}}},cfg);
  assert.deepEqual(JSON.parse(result.result.content[0].text),{output_checks:[{name,revision,description,rules}]});
  assert.equal(loadCheck(cfg,'unpublished').name,'unpublished');
  assert.equal(loadCheck(cfg,name+'@'+revision).name,name);
  assert.throws(()=>loadCheck(cfg,name+'@bad'),{code:'INVALID_CHECK'});
  assert.throws(()=>loadCheck(cfg,name+'@'+'a'.repeat(64)),{code:'CHECK_REVISION_CHANGED'});
  assert.throws(()=>loadCheck(cfg,'mismatch'),{code:'CHECK_NOT_PINNED'});
  const reading=install('source',header.replace('@collab-check ', '@collab-check-with-goal '));
  const trusted=loadCheck(cfg,'source@'+reading);
  assert.equal(trusted.goal_input,true);
  assert.equal(listChecks(cfg).find(c=>c.name==='source').goal_input,true);
  assert.equal(loadCheck(cfg,'spoof').goal_input,undefined);
  for(const goal of [undefined,null,' ',42,'\ud800','a'.repeat(32000)]) {
    await assert.rejects(trusted.run('data',goal),{code:'INVALID_CHECK_GOAL'});
  }
  const names=Array.from({length:17},(_,i)=>'item-'+String(i).padStart(2,'0'));
  for (const key of names.slice().reverse()) install(key,header);
  assert.deepEqual(listChecks(cfg).map(c=>c.name),[name,...names.slice(0,15)]);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,0);
});

test('carry the selected rule meanings into both generation and correction, never into replay',async t=>{
  const {db,opts,inputs}=lab(t);
  const original=opts.checkProvider;
  const job={...opts,checkProvider:(...args)=>({...original(...args),description:'Ledger checks',rules:['Valid rows','Valid sum']})};
  const r=await runGoal(db,job);
  assert.equal(r.output,'fixed');
  assert.equal(inputs.length,2);
  for(const input of inputs){
    assert.match(input.prompt,/Ledger checks/);
    assert.match(input.prompt,/\[2,"Valid sum"\]/);
  }
  const stored=await runGoal(db,{...job,checkProvider:()=>assert.fail('unexpected re-resolution')});
  assert.equal(stored.inspection_only,true);
  assert.equal(inputs.length,2);
});

function automatic(t, choice='1\nThe ledger supports these checks.') {
  const {db,opts,inputs,checks}=lab(t);
  const catalog=[{name:'ledger',revision:'b'.repeat(64),description:'Work report',rules:['Keep IDs','Check totals']}];
  const calls=[],loaded=[];
  const task={...opts,outputCheck:'@auto',listMethods:()=>catalog,
    testExecutor:async(agent,args)=>{
      calls.push({member:agent.id,prompt:args.prompt});
      return calls.length===1?{ok:true,text:choice}:opts.testExecutor(agent,args);
    },
    checkProvider:(cfg,name)=>{
      loaded.push(name);
      return {...opts.checkProvider(cfg,name),...catalog[0]};
    }};
  return {db,task,calls,inputs,checks,loaded};
}

test('automatic goals bind a published revision and keep the selector out of repair and replay',async t=>{
  const {db,task,calls,checks,loaded}=automatic(t,'1\nUNTRUSTED-REASON');
  const preview=await runGoal(db,{...task,execute:false});
  assert.equal(preview.stages[0].stage,'select');
  assert.equal(calls.length,0);
  const r=await runGoal(db,task);
  assert.equal(r.status,'checks_passed');
  assert.equal(r.accepted,false);
  assert.equal(r.output,'fixed');
  assert.ok(r.selection.task_id);
  assert.equal(r.selection.member,'codex');
  assert.deepEqual(loaded,['ledger@'+'b'.repeat(64)]);
  assert.deepEqual(calls.map(s=>s.member),['codex','codex','agy']);
  assert.deepEqual(checks,['first','fixed']);
  assert.ok(calls.slice(1).every(c=>!c.prompt.includes('UNTRUSTED-REASON')));
  assert.deepEqual(r.steps.map(s=>s.stage),['produce','repair']);
  const inspect={...task,listMethods:()=>assert.fail('unexpected discovery'),checkProvider:()=>assert.fail('unexpected recheck')};
  const replay=await runGoal(db,inspect);
  assert.equal(replay.inspection_only,true);
  assert.equal(replay.output,'fixed');
  assert.equal(replay.selection.task_id,r.selection.task_id);
  await assert.rejects(runGoal(db,{...task,outputCheck:'ledger'}),{code:'REQUEST_ID_CONFLICT'});
  db.prepare("UPDATE tasks SET result_text='0' WHERE id=?").run(r.selection.task_id);
  assert.equal((await runGoal(db,inspect)).ok,false);
  assert.equal(calls.length,3);
});

test('automatic method selection keeps the supplied draft out of routing and skips unnecessary creation',async t=>{
  const {db,task,calls,checks}=automatic(t);
  const result=await runGoal(db,{...task,draft:'fixed',reviewer:'auto'});
  assert.equal(result.output,'fixed');
  assert.equal(result.accepted,false);
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0].prompt,/fixed/);
  assert.deepEqual(checks,['fixed']);
});

test('absence of a suitable method returns a gap, never a fabricated verification',async t=>{
  const {db,task,calls,checks,loaded}=automatic(t,'0\nNeed audience evidence.');
  const empty=await runGoal(db,{...task,listMethods:()=>[]});
  assert.equal(empty.status,'capability_gap');
  assert.equal((await runGoal(db,task)).inspection_only,true);
  assert.equal(calls.length,0);
  const reply=await runGoal(db,{...task,requestId:'other'});
  assert.equal(reply.status,'capability_gap');
  assert.match(reply.selection.reason,/audience/);
  assert.equal(reply.accepted,false);
  assert.equal(reply.output,null);
  assert.equal(calls.length,1);
  assert.deepEqual(checks,[]);
  assert.deepEqual(loaded,[]);
});

test('malformed, clipped or out of range routing cannot invoke a checker or another member',async t=>{
  for (const text of ['unknown','1','2\nother','01\nambiguous','1\na\n2\nb','1\n'+'x'.repeat(32000)]){
    const {db,task,calls,loaded}=automatic(t,text);
    assert.equal((await runGoal(db,task)).status,'incomplete');
    assert.equal((await runGoal(db,task)).inspection_only,true);
    assert.deepEqual(loaded,[]);
    assert.equal(calls.length,1);
  }
});

test('selector in flight and stale method receipts are inspection-only, not dispatch triggers',async t=>{
  const {db,task,calls,checks}=automatic(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const opts={...task,testExecutor:async (...args)=>{
    entered.resolve();
    await release.promise;
    return task.testExecutor(...args);
  },checkProvider:()=>{throw Object.assign(new Error('changed'),{code:'CHECK_REVISION_CHANGED'});}};
  const first=runGoal(db,opts);
  await entered.promise;
  try{
    const pending=await runGoal(db,opts);
    assert.equal(pending.inspection_only,true);
    assert.notEqual(pending.ok,true);
    assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
  } finally { release.resolve(); }
  await assert.rejects(first,{code:'CHECK_REVISION_CHANGED'});
  const stale=await runGoal(db,task);
  assert.equal(stale.inspection_only,true);
  assert.equal(stale.ok,false);
  assert.deepEqual(checks,[]);
  assert.equal(calls.length,1);
});

test('automatic planning and production use independent eligibility and respect delivery integrity',async t=>{
  const {db,task,calls}=automatic(t);
  db.exec(`UPDATE agents SET enabled=id IN ('agy','codex'),
    roles_json=CASE id WHEN 'codex' THEN '["planner"]' ELSE '["reviewer"]' END`);
  const job={...task,member:'auto',reviewer:'auto',testExecutor:async (a,o)=>{
    if(a.id==='codex')return task.testExecutor(a,o);
    assert.equal(a.id,'agy');
    assert.doesNotMatch(o.prompt,/The ledger supports/);
    return {ok:true,text:'fixed'};
  }};
  const r=await runGoal(db,job);
  assert.equal(r.selection.member,'codex');
  assert.equal(r.steps[0].member,'agy');
  assert.equal(r.output,'fixed');
  assert.equal(calls.length,1);
});

test('losing the selection after draft evaluation prevents dispatch of the repair',async t=>{
  const {db,task,calls}=automatic(t);
  const checkProvider=(cfg,name)=>({...task.checkProvider(cfg,name),run:async text=>{
    db.exec("UPDATE tasks SET result_text='changed' WHERE status='completed'");
    return {status:'revise',sha256:sha256Hex(text),failed:[1]};
  }});
  const r=await runGoal(db,{...task,reviewer:'auto',draft:'wrong',checkProvider});
  assert.equal(r.ok,false);
  assert.equal(r.status,'incomplete');
  assert.equal(calls.length,1);
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
});

test('a selected check without a selector task cannot certify a replay',async t=>{
  const {db,task,calls}=automatic(t);
  const result=await runGoal(db,task);
  assert.equal(result.ok,true);
  const row=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'goal:%'").get();
  const prior=JSON.parse(row.value_json);
  prior.selection.task=null;
  db.prepare('UPDATE kv SET value_json=? WHERE key=?').run(JSON.stringify(prior),row.key);
  const replay=await runGoal(db,task);
  assert.equal(replay.status,'incomplete');
  assert.equal(replay.output,null);
  assert.equal(replay.inspection_only,true);
  assert.equal(calls.length,3);
});

test('only methods opting in see this goal, consistently through production, draft and repair',async t=>{
  for(const wantsGoal of [false,true]){
    const {db,task,inputs}=automatic(t);
    const seen=[];
    const prompt='Reconcile records\n[{"id":"甲"}]';
    const job={...task,prompt,checkProvider:(cfg,spec)=>{
      const check=task.checkProvider(cfg,spec);
      return {...check,...(wantsGoal?{goal_input:true}:{}),run:(text,...extra)=>{
        seen.push(extra);
        return check.run(text);
      }};
    }};
    const result=await runGoal(db,job);
    assert.equal(result.output,'fixed');
    assert.equal(inputs.length,2);
    assert.equal((await runGoal(db,job)).inspection_only,true);
    await assert.rejects(runGoal(db,{...job,prompt:prompt+'!'}),{code:'REQUEST_ID_CONFLICT'});
    const draft=await runGoal(db,{...job,requestId:'draft',reviewer:'auto',outputCheck:'ledger',draft:'fixed'});
    assert.equal(draft.output,'fixed');
    assert.equal(inputs.length,2);
    assert.deepEqual(seen,Array(3).fill(wantsGoal?[prompt]:[]));
  }
});

test('incompatible goals cannot open a source-aware check or cause work for it',async t=>{
  const {db,task,calls}=automatic(t);
  const method={...task.listMethods()[0],goal_input:true};
  for(const prompt of ['x'.repeat(32000),'x\udc00']){
    const job={...task,prompt,listMethods:()=>[method],checkProvider:()=>method};
    await assert.rejects(runGoal(db,{...job,outputCheck:'ledger'}),{code:'INVALID_CHECK_GOAL'});
    const preview=await runGoal(db,{...job,execute:false});
    assert.deepEqual(preview.stages,[]);
    assert.equal(calls.length,0);
  }
});

test('a repair cannot outlive the checked source and cannot restart on inspection', async t=>{
  const {db,opts,inputs,checks} = lab(t);
  const result = await runGoal(db,opts);
  db.prepare('UPDATE tasks SET result_text=? WHERE id=?').run('changed',result.steps[0].task_id);
  const replay = await runGoal(db,opts);
  assert.deepEqual(replay.graph.issues.map(i=>i.reason),['GOAL_OUTPUT_CHANGED','GOAL_INPUT_CHANGED']);
  assert.equal(replay.output,null);
  assert.equal(replay.steps[1].output,null);
  assert.equal(inputs.length,2);
  assert.equal(checks.length,2);
});

test('a changed supplied check breaks the repair link while a separate task error stays visible', async t=>{
  const {db,opts,inputs,checks}=lab(t,'fixed');
  const job={...opts, draft:'wrong', reviewer:'auto'};
  const result=await runGoal(db,job);
  const id=result.steps[1].task_id;
  assert.deepEqual(result.graph.issues,[{artifact:'supplied',reason:'revise',rules:[2],resolved_by:id}]);
  const {key,value_json}=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'goal:%'").get();
  const data=JSON.parse(value_json);
  data.draft.sha256=sha256Hex('different');
  db.prepare('UPDATE kv SET value_json=? WHERE key=?').run(JSON.stringify(data),key);
  const stale=await runGoal(db,job);
  assert.deepEqual(stale.graph.issues.map(i=>i.reason),['CHECK_OUTPUT_CHANGED','GOAL_INPUT_CHANGED']);
  assert.equal(stale.output,null);
  db.prepare("UPDATE tasks SET error_code='PERMISSION_DENIED' WHERE id=?").run(id);
  const denied=await runGoal(db,job);
  assert.equal(denied.steps[1].error_code,'PERMISSION_DENIED');
  assert.equal(denied.output,null);
  assert.equal(inputs.length,1);
  assert.equal(checks.length,2);
});
