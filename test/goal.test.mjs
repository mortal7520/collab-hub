import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { runGoal } from '../core/goal.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import { resolveRuntimeConfig } from '../core/config.mjs';

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("UPDATE agents SET status='online'");
  const calls = [];
  const opts = {
    cfg: resolveRuntimeConfig(), projectDir: process.cwd(), requestId: 'check', prompt: 'Choose a workflow',
    execute: true, member: 'codex', reviewer: 'agy',
    testExecutor: async (a, o) => {
      calls.push([a.id, o.intent, o.prompt]);
      return { ok: true, text: ['choice-A', 'objection-B', 'changed-C'][calls.length - 1] };
    },
  };
  return { db, calls, opts };
}

test('goal runs independent proposals and returns an unapproved candidate, replay inspects only', async t => {
  const { db, calls, opts } = fixture(t);
  const [a, b] = await Promise.all([runGoal(db, opts), runGoal(db, opts)]);
  assert.equal(b.inspection_only, true);
  assert.equal(a.status, 'candidate');
  assert.equal(a.accepted, false);
  assert.equal(a.steps[2].output, 'changed-C');
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [['codex','review'], ['agy','review'], ['codex','review']]);
  assert.doesNotMatch(calls[1][2], /choice-A/);
  assert.match(calls[2][2], /choice-A/);
  assert.match(calls[2][2], /objection-B/);
  const replay = await runGoal(db, opts);
  assert.equal(replay.inspection_only, true);
  assert.deepEqual(replay.steps, a.steps);
  await assert.rejects(runGoal(db, { ...opts, prompt: 'Different objective' }), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(calls.length, 3);
});

test('goal preview chooses distinct local families without creating tasks or crossing channels', async t => {
  const { db, opts } = fixture(t);
  const preview = await runDbCommand(db, 'goal', null, { prompt: opts.prompt, 'request-id': 'p' }, opts.cfg);
  assert.equal(preview.status, 'preview');
  assert.notEqual(preview.stages[0].family, preview.stages[1].family);
  for (const reviewer of ['codex','muse','dsh']) {
    await assert.rejects(runGoal(db, { ...opts, reviewer }));
  }
  db.exec("UPDATE agents SET status='degraded' WHERE id='agy'");
  await assert.rejects(runGoal(db, opts));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 0);
});

test('MCP goal is explicit, shares receipts and cannot be mixed with executable arguments', async t => {
  const { db, opts, calls } = fixture(t);
  const args = { goal: opts.prompt, member: opts.member, reviewer_member: opts.reviewer, project_dir: opts.projectDir, request_id: opts.requestId };
  const call = async extra => {
    const r = await handleMcpJsonRpc(db, { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'collab_run', arguments: { ...args, ...extra } } });
    return JSON.parse(r.result.content[0].text);
  };
  assert.equal((await call({})).status, 'preview');
  for (const option of ['prompt','verify_cmd','approval_id','resume_task_id','intent','dry_run']) {
    assert.equal((await call({ [option]: 'x' })).code, 'INVALID_GOAL');
  }
  await runGoal(db, opts);
  const r = await call({ execute: true });
  assert.equal(r.inspection_only, true);
  assert.equal(calls.length, 3);
  assert.equal(r.steps[2].output, 'changed-C');
});

test('failed or empty work cannot trigger later stages or a replay dispatch', async t => {
  const { db, opts } = fixture(t);
  let count = 0;
  for (const id of ['empty','fail']) {
    const job = { ...opts, requestId: id, testExecutor: async () => {
      ++count;
      if (id === 'fail') throw Object.assign(new Error('refused'), {code: 'AGY_PERMISSION_DENIED'});
      return { ok: true, text: '  ' };
    }};
    const r = await runGoal(db, job);
    assert.equal(r.ok, false);
    assert.equal(r.steps.length, 1);
    assert.equal((await runGoal(db, job)).inspection_only, true);
  }
  assert.equal(count, 2);
});

test('ordinary goals never hand off or deliver an ambiguous prefix, even on inspection', async t => {
  const { db, opts } = fixture(t);
  const tail = '唯一异议：不能上线';
  for (const [stage, length] of [[1,32009],[2,32009],[3,32009],[2,32000],[2,31999]]) {
    const calls = [];
    const text = 'A'.repeat(length - tail.length) + tail;
    const job = { ...opts, requestId: [stage,length].join('-'), testExecutor: async (_, o) => {
      calls.push(o.prompt);
      return { ok: true, text: calls.length === stage ? text : 'ok' };
    }};
    const result = await runGoal(db, job);
    const complete = length < 32000;
    assert.equal(result.status, complete ? 'candidate' : 'incomplete');
    assert.equal(result.accepted, false);
    const receipt = result.steps[stage - 1];
    assert.equal(receipt.output, complete ? text : null);
    assert.equal(receipt.error_code, complete ? null : 'INCOMPLETE_GOAL_OUTPUT');
    if (complete) assert.ok(calls[2].includes(tail));
    const repeat = await runGoal(db, job);
    assert.equal(repeat.inspection_only, true);
    assert.deepEqual(repeat.steps, result.steps);
    assert.equal(calls.length, complete ? 3 : stage);
  }
});

test('MCP goal-only fields cannot fall through into an implementation or resume', async t => {
  const { db } = fixture(t);
  for (const extra of [{draft:'copy'}, {output_check:'@auto'}, {reviewer_member:'agy'}, {draft:'copy',output_check:'@auto'}]) {
    for (const base of [{prompt:'校对'}, {resume_task_id:'absent'}]) {
      const r = await handleMcpJsonRpc(db, { jsonrpc:'2.0', id:1, method:'tools/call',
        params:{name:'collab_run',arguments:{...base,...extra,execute:false}} });
      assert.equal(JSON.parse(r.result.content[0].text).code, 'INVALID_GOAL');
    }
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM tasks').get().n, 0);
});

test('only unstarted auto roles move, while the original objection reaches the final maker intact', async t => {
  const {db, opts} = fixture(t);
  const job = {...opts, member:'auto', reviewer:'auto'};
  for (const loss of ['challenge','synthesize']) {
    db.exec("UPDATE agents SET status='online'");
    const requestId = 'reroute-' + loss;
    const plan = await runGoal(db, {...job, requestId, execute:false});
    const proposed = plan.stages.find(s => s.stage === loss).member;
    const calls = [];
    const result = await runGoal(db, {...job, requestId, testExecutor: async (agent, args) => {
      calls.push(agent.id);
      if (calls.length === (loss === 'challenge' ? 1 : 2)) {
        db.prepare("UPDATE agents SET status='offline' WHERE id=?").run(proposed);
      }
      if (calls.length === 2) assert.doesNotMatch(args.prompt, /draft-a/);
      if (calls.length === 3) {
        assert.match(args.prompt, /draft-a/);
        assert.match(args.prompt, /objection-b/);
      }
      return {ok:true, text:['draft-a','objection-b','revised-c'][calls.length - 1]};
    }});
    assert.equal(result.status,'candidate');
    assert.equal(result.accepted,false);
    assert.equal(calls.length,3);
    assert.notEqual(result.steps.find(s => s.stage === loss).member,proposed);
    assert.notEqual(result.steps[0].family,result.steps[1].family);
    assert.notEqual(result.steps[1].family,result.steps[2].family);
    assert.equal((await runGoal(db,{...job,requestId})).inspection_only,true);
  }
});

test('reserve explicit challenger, preserve pins and do not redispatch failed turns', async t => {
  const {db,opts} = fixture(t);
  const plan = await runGoal(db,{...opts,member:'auto',reviewer:'codex',execute:false});
  assert.equal(plan.stages[1].member,'codex');
  assert.notEqual(plan.stages[0].family,plan.stages[1].family);
  for(const mode of ['pin','limit','tamper']){
    db.exec("UPDATE agents SET status='online'");
    let count = 0;
    const job = {...opts,requestId:mode,testExecutor:async()=>{
      count++;
      if(mode==='pin') db.exec("UPDATE agents SET status='offline' WHERE id='agy'");
      if(mode==='limit') throw Object.assign(Error('HTTP 429'),{code:'RATE_LIMITED'});
      if(mode==='tamper' && count===2) db.exec("UPDATE tasks SET result_text='altered' WHERE title='goal/tamper/produce'");
      return {ok:true,text:'original'};
    }};
    if(mode==='pin') await assert.rejects(runGoal(db,job),{code:'ENGINE_UNAVAILABLE'});
    else assert.equal((await runGoal(db,job)).status,'incomplete');
    const replay=await runGoal(db,job);
    assert.equal(replay.inspection_only,true);
    assert.equal(replay.status,'incomplete');
    assert.equal(count,mode==='tamper'?2:1);
    if(mode==='tamper')assert.equal(replay.steps[0].error_code,'GOAL_OUTPUT_CHANGED');
    db.exec('DELETE FROM cooldowns');
  }
});

test('legacy goals remain inspectable without retroactively certifying new unsealed results', async t=>{
  const {db,opts,calls}=fixture(t);
  const initial=await runGoal(db,opts);
  const {key,value_json}=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'goal:%'").get();
  const data=JSON.parse(value_json);
  data.steps[1].seal = null;
  const save=()=>db.prepare('UPDATE kv SET value_json=? WHERE key=?').run(JSON.stringify(data),key);
  save();
  const pending = await runGoal(db,opts);
  assert.equal(pending.ok,false);
  assert.equal(pending.steps[1].error_code,'UNSEALED_GOAL_OUTPUT');
  for(const step of data.steps) delete step.seal;
  save();
  assert.equal((await runGoal(db,opts)).ok,false);
  delete data.sealed;
  save();
  const legacy=await runGoal(db,opts);
  assert.deepEqual(legacy.steps,initial.steps);
  assert.equal(legacy.inspection_only,true);
  assert.equal(calls.length,3);
});

test('preserve an independent alternative even after a sibling and the dependent result become unusable', async t => {
  const {db, opts} = fixture(t);
  let turns = 0;
  const job = {...opts, testExecutor: async () => ({
    ok:true, text:++turns === 1 ? 'first version' : 'other approach',
  })};
  const result = await runGoal(db,job);
  const [a,b,c] = result.steps.map(s=>s.task_id);
  assert.deepEqual(result.graph.branches,[a,b]);
  assert.deepEqual(result.graph.artifacts.map(i=>i.inputs),[['goal'],['goal'],[a,b]]);
  assert.deepEqual(result.graph.artifacts[2].same_as,[b]);
  assert.doesNotMatch(JSON.stringify(result.graph), /other approach|first version/);
  assert.equal(result.accepted,false);
  db.prepare('UPDATE tasks SET result_text=? WHERE id=?').run('edited',a);
  const replay = await runGoal(db,job);
  assert.equal(replay.status,'incomplete');
  assert.deepEqual(replay.steps.map(s=>s.output),[null,'other approach',null]);
  assert.deepEqual(replay.graph.branches,[b]);
  assert.deepEqual(replay.graph.issues,[
    {artifact:a,reason:'GOAL_OUTPUT_CHANGED'},{artifact:c,reason:'GOAL_INPUT_CHANGED'},
  ]);
  assert.equal(turns,3);
});
