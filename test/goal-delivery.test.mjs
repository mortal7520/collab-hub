import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../core/db.mjs';
import {sha256Hex, resolveRuntimeConfig} from '../core/config.mjs';
import {runGoal} from '../core/goal.mjs';
import {parseCheckResult, loadCheck} from '../core/delivery.mjs';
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
