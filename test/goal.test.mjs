import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { runGoal } from '../core/goal.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import { resolveRuntimeConfig, sha256Hex } from '../core/config.mjs';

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
  for (const call of calls) assert.match(call[2], /不让用户审核或监工/);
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

test('one brief changes route with evidence, not a caller-written list of work',async t=>{
  const {db,opts}=fixture(t);
  const ask=question=>JSON.stringify({action:'ask',criterion:'可核验',questions:[question,'其他假设'],next:0,reason:'缺依据'});
  const finish=JSON.stringify({action:'finish',candidate:'option',reason:'答复提供了证据'});
  const goal='one objective';
  const preview=await runDbCommand(db,'goal',null,{team:true,prompt:goal,'request-id':'plan'},opts.cfg);
  assert.equal(preview.dynamic,true);
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get().n,0);
  for(const dispute of [true,false]){
    const turns=[];
    const job={...opts,team:true,member:'codex',reviewer:'auto',prompt:goal,requestId:dispute?'unexpected':'enough',
      testExecutor:async(a,o)=>{
        assert.equal(o.intent,'review');
        turns.push(a.family);
        let text;
        if(a.id==='codex'){
          if(!o.prompt.includes('first-reply'))text=ask('设计问题');
          else if(o.prompt.includes('counterexample')&&!o.prompt.includes('new-evidence'))text=ask('算法假设');
          else text=finish;
        }else if(o.prompt.includes('算法假设')){
          assert.doesNotMatch(o.prompt,/first-reply|counterexample/);
          text='new-evidence';
        }else text=dispute?'first-reply counterexample':'first-reply';
        return {ok:true,text};
      }};
    const r=await runGoal(db,job);
    assert.equal(r.status,'candidate');
    assert.equal(r.accepted,false);
    assert.equal(r.output,'option');
    assert.equal(turns.length,dispute?5:3);
    assert.equal(r.graph.branches.length,dispute?2:1);
    const [one,two] = r.graph.branches;
    assert.deepEqual(r.graph.answers[one].input_to,r.steps.filter(s=>s.stage.startsWith('plan-')).slice(1).map(s=>s.task_id));
    if (two) {
      assert.equal(r.graph.answers[two].question,'算法假设');
      assert.equal(r.graph.answers[two].plan,r.steps[2].task_id);
      assert.deepEqual(r.graph.answers[two].input_to,[r.steps[4].task_id]);
    }
    assert.doesNotMatch(JSON.stringify(r.graph.answers),/first-reply|new-evidence|counterexample|one objective/);
    assert.deepEqual(r.graph.artifacts.at(-1).inputs,r.graph.branches);
    for(let i=1;i<turns.length;i+=2)assert.notEqual(turns[i],turns[0]);
    const reply=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collab_run',
      arguments:{team:true,goal,request_id:job.requestId,project_dir:job.projectDir,member:'codex',execute:true}}});
    const replay=JSON.parse(reply.result.content[0].text);
    assert.equal(replay.inspection_only,true);
    assert.deepEqual(replay.decisions,r.decisions);
    assert.deepEqual(replay.graph.answers,r.graph.answers);
    await assert.rejects(runGoal(db,{...job,team:false}),{code:'REQUEST_ID_CONFLICT'});
    db.prepare("UPDATE tasks SET result_text='tampered' WHERE id=?").run(r.graph.branches[0]);
    assert.equal((await runGoal(db,job)).output,null);
    assert.equal(turns.length,dispute?5:3);
  }
});

test('team proposals cannot authorize actions or loop on the same question',async t=>{
  const {db,opts}=fixture(t);
  for(const [id,decision,turns] of [
    ['invalid',{action:'implement',cmd:'no'},1],
    ['missing',{action:'gap',reason:'missing source'},1],
    ['repeat',{action:'ask',criterion:'ok',reason:'why',questions:['what'],next:0},3],
  ]){
    let n=0;
    const job={...opts,requestId:id,team:true,testExecutor:async()=>{
      ++n;
      return {ok:true,text:JSON.stringify(decision)};
    }};
    const r=await runGoal(db,job);
    assert.equal(n,turns);
    assert.equal(r.status,id==='missing'?'capability_gap':'incomplete');
    assert.equal(r.output,null);
    assert.equal(r.accepted,false);
  }
  await assert.rejects(runDbCommand(db,'run',null,{team:true,prompt:'x'},opts.cfg),{code:'INVALID_GOAL'});
});

function checkQuestionLinks(result,mode) {
  const links=result.graph.answers;
  const [plan,a,b]=result.steps;
  assert.equal(links[a.task_id].question,'first question');
  assert.equal(links[a.task_id].usable,mode==='together');
  assert.equal(links[a.task_id].issue,mode==='together'?null:mode);
  assert.deepEqual(links[b.task_id],{
    member:b.member,plan:plan.task_id,question:'second question',usable:true,issue:null,
    input_to:mode==='together'?[result.steps[3].task_id]:[],
  });
  assert.doesNotMatch(JSON.stringify(links),/private-first|independent-second/);
}

test('two independently assigned questions share the same plan but not answers or failure',async t=>{
  const {db,opts}=fixture(t);
  const first=JSON.stringify({action:'ask',criterion:'adequate',reason:'two independent problems',
    questions:['first question','second question'],next:0,also:1});
  for(const mode of ['together','TIMEOUT_STEP','AGY_PERMISSION_DENIED','RATE_LIMITED']){
    db.exec("UPDATE agents SET status='online'; DELETE FROM cooldowns");
    const turns=[];
    const job={...opts,reviewer:'auto',team:true,requestId:mode,testExecutor:async(a,o)=>{
      turns.push({family:a.family,prompt:o.prompt});
      const n=turns.length;
      if(n===2&&mode!=='together')throw Object.assign(Error(mode),{code:mode});
      return {ok:true,text:[first,'private-first','independent-second',
        JSON.stringify({action:'finish',candidate:'collect',reason:'both needed'})][n-1]};
    }};
    const result=await runGoal(db,job);
    const count=mode==='together'?4:mode==='TIMEOUT_STEP'?3:2;
    assert.equal(turns.length,count,mode);
    if(count>=3){
      assert.equal(new Set(turns.slice(0,3).map(x=>x.family)).size,3);
      assert.match(turns[2].prompt,/second question/);
      assert.doesNotMatch(turns[2].prompt,/first question|private-first/);
      assert.deepEqual(result.graph.artifacts[2].inputs,[result.steps[0].task_id]);
      assert.ok(result.graph.branches.includes(result.steps[2].task_id));
      checkQuestionLinks(result,mode);
    }
    if(count===4){
      assert.match(turns[3].prompt,/private-first/);
      assert.match(turns[3].prompt,/independent-second/);
      assert.equal(result.status,'candidate');
    }else assert.equal(result.status,'incomplete');
    const replay=await runGoal(db,job);
    assert.equal(replay.inspection_only,true);
    assert.deepEqual(replay.graph,result.graph);
    assert.equal(turns.length,count);
  }
});

for(const order of ['first','second','late denial']){
  test('overlap independent questions without swapping receipts or restarting work: '+order,async t=>{
    const {db,opts}=fixture(t);
    const a=Promise.withResolvers(), b=Promise.withResolvers(), ready=Promise.withResolvers();
    const calls=[];
    const job={...opts,team:true,reviewer:'auto',testExecutor:async(agent,o)=>{
      calls.push([agent.family,o.prompt]);
      if(calls.length===1) return {ok:true,text:JSON.stringify({action:'ask',reason:'independent',criterion:'both',
        questions:['first question','second question'],next:0,also:1})};
      if(calls.length===2){
        await a.promise;
        if(order==='late denial')throw Object.assign(Error('denied'),{code:'AGY_PERMISSION_DENIED'});
        return {ok:true,text:'first answer'};
      }
      if(calls.length===3){
        ready.resolve();
        await b.promise;
        return {ok:true,text:'second answer'};
      }
      return {ok:true,text:JSON.stringify({action:'finish',candidate:'combined',reason:'enough'})};
    }};
    const pending=runGoal(db,job);
    let timer;
    try {
      await Promise.race([ready.promise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('No concurrent dispatch')),5000);
      })]);
      const during=await runGoal(db,job);
      assert.ok(during.inspection_only);
      assert.deepEqual(during.steps.slice(1).map(s=>s.status),['running','running']);
      assert.equal(new Set(calls.map(c=>c[0])).size,3);
      assert.doesNotMatch(calls[2][1],/first question|first answer/);
      assert.doesNotMatch(calls[1][1],/second question|second answer/);
      const first=order==='first';
      (first?a:b).resolve();
      await new Promise(resolve=>setImmediate(resolve));
      const partial=await runGoal(db,job);
      assert.equal(partial.output,null);
      assert.equal(partial.steps[first?1:2].output,first?'first answer':'second answer');
      assert.equal(partial.steps[first?2:1].status,'running');
      assert.equal(calls.length,3);
    }finally{
      clearTimeout(timer);
      a.resolve(); b.resolve();
    }
    const result=await pending;
    const failed=order==='late denial';
    assert.equal(result.status,failed?'incomplete':'candidate');
    assert.equal(result.output,failed?null:'combined');
    assert.deepEqual(result.steps.slice(1,3).map(s=>s.output),[failed?null:'first answer','second answer']);
    checkQuestionLinks(result,failed?'AGY_PERMISSION_DENIED':'together');
    assert.deepEqual((await runGoal(db,job)).graph,result.graph);
    assert.equal(calls.length,failed?3:4);
  });
}

test('a confirmed subscription failure preserves independent work and the next plan sees actual capacity', async t => {
  const { db, opts } = fixture(t);
  const plan = JSON.stringify({action:'ask',criterion:'evidence',reason:'separate issues',
    questions:['backend SQLite','other issue'],next:0,also:1});
  const turns = [];
  const job = {...opts, reviewer:'auto', team:true, requestId:'new-failure', testExecutor:async(a,o)=>{
    turns.push({id:a.id, prompt:o.prompt});
    if (a.id === 'claude') throw Object.assign(new Error("Claude Code can't use your Claude subscription"),{code:'PROVIDER_TURN_FAILED'});
    if (a.id === 'agy') return {ok:true,text:'independent answer'};
    return {ok:true,text:turns.length===3 ? JSON.stringify({action:'finish',candidate:'ready',reason:'sufficient'}) : plan};
  }};
  const failed = await runGoal(db,job);
  assert.deepEqual(turns.map(x=>x.id),['codex','claude','agy']);
  assert.equal(failed.status,'incomplete');
  assert.equal(failed.stop,'PROVIDER_TURN_FAILED');
  assert.deepEqual(failed.graph.branches,[failed.steps[2].task_id]);
  assert.match(turns[2].prompt,/other issue/);
  assert.doesNotMatch(turns[2].prompt,/backend SQLite/);
  const next={...job,requestId:'after-failure'};
  assert.equal((await runGoal(db,{...next,execute:false})).question_capacity,1);
  turns.length=0;
  const ready=await runGoal(db,next);
  assert.equal(ready.status,'candidate');
  assert.deepEqual(turns.map(x=>x.id),['codex','agy','codex']);
  assert.doesNotMatch(turns[0].prompt,/also/);
  assert.match(turns[2].prompt,/"deferred":\["other issue"\]/);
  assert.deepEqual(ready.decisions[0].selected,['backend SQLite']);
  assert.deepEqual((await runGoal(db,next)).decisions,ready.decisions);
  assert.equal(turns.length,3);
});

test('the team can decide again from a surviving answer without hiding an exploratory failure', async t=>{
  for (const optional of [0,1]) {
    const {db,opts}=fixture(t);
    const calls=[];
    const job={...opts,team:true,reviewer:'auto',testExecutor:async(a,o)=>{
      calls.push(o.prompt);
      if(calls.length===1)return {ok:true,text:JSON.stringify({action:'ask',criterion:'cover the requirement',
        questions:['first','second'],next:0,also:1,optional,reason:'compare an alternative'})};
      if(calls.length===optional+2)throw Object.assign(Error('sensitive failure detail'),{code:'TIMEOUT_STEP'});
      if(calls.length<4)return {ok:true,text:'verified finding'};
      return {ok:true,text:JSON.stringify({action:'finish',reason:'main question settled',candidate:'adjusted answer'})};
    }};
    const result=await runGoal(db,job);
    assert.equal(result.status,'candidate');
    assert.equal(result.output,'adjusted answer');
    assert.equal(result.accepted,false);
    const lost=result.steps[1+optional].task_id,kept=result.steps[2-optional].task_id;
    assert.deepEqual(result.graph.branches,[kept]);
    assert.deepEqual(result.graph.artifacts.at(-1).inputs,[kept]);
    assert.equal(result.graph.answers[lost].usable,false);
    assert.deepEqual(result.graph.issues,[{artifact:lost,reason:'TIMEOUT_STEP',optional:true}]);
    assert.match(calls[3],/verified finding/);
    assert.match(calls[3],/TIMEOUT_STEP/);
    assert.doesNotMatch(calls[3],/sensitive failure detail/);
    assert.deepEqual((await runGoal(db,job)).graph,result.graph);
    db.prepare('UPDATE tasks SET remote_active=1 WHERE id=?').run(lost);
    const changed=await runGoal(db,job);
    assert.equal(changed.status,'incomplete');
    assert.equal(changed.output,null);
    assert.equal(calls.length,4);
  }
});

test('no optional fallback on a required answer, malformed choice, denial, quota or unknown delivery',async t=>{
  for(const [optional,code] of [[0,'TIMEOUT_STEP'],['1','TIMEOUT_STEP'],[1,'AGY_PERMISSION_DENIED'],
    [1,'RATE_LIMITED'],[1,'PENDING_REMOTE'],[1,'TIMEOUT_TOTAL']]){
    const {db,opts}=fixture(t);
    let calls=0;
    const job={...opts,team:true,reviewer:'auto',testExecutor:async()=>{
      if(++calls===1)return {ok:true,text:JSON.stringify({action:'ask',criterion:'verify',
        questions:['main','other'],next:0,also:1,optional,reason:'independent'})};
      if(calls===2)return {ok:true,text:'first'};
      if(code==='PENDING_REMOTE')return {ok:true,pending_remote:true,external_id:'job123'};
      throw Object.assign(Error(code),{code});
    }};
    const state=await runGoal(db,job);
    assert.equal(state.status,'incomplete');
    assert.equal(state.output,null);
    assert.equal(state.graph.issues[0].optional,undefined);
    assert.equal(calls,3);
  }
});

test('one available reviewer always gets the required question first',async t=>{
  const {db,opts}=fixture(t);
  const prompts=[];
  const job={...opts,team:true,testExecutor:async(a,o)=>{
    prompts.push(o.prompt);
    return {ok:true,text:[JSON.stringify({action:'ask',reason:'two',questions:['bonus','required'],
      criterion:'fit',next:0,also:1,optional:0}),'success',JSON.stringify({action:'gap',reason:'need more'})][prompts.length-1]};
  }};
  const state=await runGoal(db,job);
  assert.match(prompts[1],/"question":"required"/);
  assert.doesNotMatch(prompts[1],/bonus/);
  assert.deepEqual(state.decisions[0].deferred,['bonus']);
  assert.equal(state.status,'capability_gap');
  const row=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'goal:%'").get();
  const legacy=JSON.parse(row.value_json);
  delete legacy.steps[0].allowsOptional;
  db.prepare('UPDATE kv SET value_json=? WHERE key=?').run(JSON.stringify(legacy),row.key);
  assert.equal((await runGoal(db,job)).decisions[0].question,'bonus');
  assert.equal(prompts.length,3);
});

test('carry unasked questions with their earliest origin without spending another turn',async t=>{
  const {db,opts}=fixture(t);
  const ask=questions=>JSON.stringify({action:'ask',criterion:'inspect',questions,next:0,reason:'explore'});
  const replies=[ask(['first','second',' third ','second']),'answer A',
    ask([' second ','third','fourth','first']),'answer B',
    JSON.stringify({action:'finish',candidate:'done',reason:'enough'})];
  const prompts=[];
  const job={...opts,team:true,testExecutor:async(a,o)=>{
    prompts.push(o.prompt);
    return {ok:true,text:replies.shift()};
  }};
  const result=await runGoal(db,job);
  const [first,,second]=result.steps;
  const expected=[{question:'third',plan:first.task_id},{question:'fourth',plan:second.task_id}];
  assert.equal(result.status,'candidate');
  assert.deepEqual(result.open_questions,expected);
  assert.deepEqual(JSON.parse(prompts[4].split('\n').at(-1)).open_questions,expected);
  assert.doesNotMatch(prompts[3],/first|third|fourth/);
  assert.deepEqual((await runGoal(db,job)).open_questions,expected);
  assert.equal(prompts.length,5);
});

test('another client can explore a sealed open question without replaying a parent or exposing other turns', async t => {
  const { db, opts } = fixture(t);
  const ask = questions => JSON.stringify({action:'ask',criterion:'check origin',reason:'why',questions,next:0});
  const finish = candidate => JSON.stringify({action:'finish',candidate,reason:'done'});
  const replies = [ask(['answered','unresolved','sibling']), 'prior answer', finish('prior draft'),
    ask(['a new angle']), 'fresh answer', finish('new approach')];
  const turns=[];
  const testExecutor=async(a,o)=>{turns.push([a.id,o.intent,o.prompt]);return {ok:true,text:replies.shift()};};
  const parent={...opts,team:true,testExecutor};
  const r=await runGoal(db,parent);
  const [ref,other]=r.explorations;
  assert.equal(ref.plan,r.steps[0].task_id);
  assert.equal(ref.question,'unresolved');
  assert.notEqual(ref.request_id,other.request_id);
  const flags={team:true,'from-team':opts.requestId,'request-id':ref.request_id,cwd:opts.projectDir,
    member:'codex',reviewer:'agy'};
  const preview=await runDbCommand(db,'goal','',flags,opts.cfg);
  assert.equal(preview.status,'preview');
  assert.deepEqual(preview.source,{from_team:opts.requestId,...ref});
  const viaMcp=async extra=>{
    const args={team:true,from_team:opts.requestId,request_id:ref.request_id,project_dir:opts.projectDir,
      member:'codex',reviewer_member:'agy',...extra};
    const res=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'collab_run',arguments:args}});
    return JSON.parse(res.result.content[0].text);
  };
  assert.deepEqual(await viaMcp({}),preview);
  for(const key of ['goal','prompt','intent','delegate','verify_cmd','draft','output_check','approval_id','resume_task_id']){
    assert.equal((await viaMcp({[key]:'extra',execute:true})).code,'INVALID_GOAL',key);
    await assert.rejects(runDbCommand(db,'goal','',{...flags,[key]:'extra',execute:true},opts.cfg),{code:'INVALID_GOAL'});
  }
  for(const cmd of ['delegate','run']) await assert.rejects(runDbCommand(db,cmd,'',flags,opts.cfg),{code:'INVALID_GOAL'});
  const branch={...parent,prompt:undefined,fromTeam:opts.requestId,requestId:ref.request_id};
  for(const change of [{projectDir:opts.projectDir+'/other'},{requestId:'substitute'},{fromTeam:'missing'}]){
    await assert.rejects(runGoal(db,{...branch,...change}),{code:'INVALID_EXPLORATION'});
  }
  assert.equal(turns.length,3);
  const [child,duplicate]=await Promise.all([runGoal(db,branch),runGoal(db,branch)]);
  assert.equal(duplicate.inspection_only,true);
  assert.deepEqual(child.source,preview.source);
  assert.equal(child.output,'new approach');
  assert.equal(child.accepted,false);
  assert.equal(turns.length,6);
  for(const [,intent,prompt] of turns.slice(3)){
    assert.equal(intent,'review');
    assert.match(prompt,/unresolved/);
    assert.match(prompt,/check origin/);
    assert.doesNotMatch(prompt,/prior answer|prior draft|sibling|Choose a workflow/);
  }
  const read=await viaMcp({execute:true});
  assert.equal(read.inspection_only,true);
  assert.deepEqual(read.steps,child.steps);
  assert.equal((await runGoal(db,parent)).output,'prior draft');
  await assert.rejects(runGoal(db,{...branch,reviewer:'auto'}),{code:'REQUEST_ID_CONFLICT'});
  db.prepare('UPDATE tasks SET result_text=? WHERE id=?').run('replaced',r.steps[1].task_id);
  assert.equal((await viaMcp({execute:true})).code,'INVALID_EXPLORATION');
  assert.deepEqual((await runGoal(db,parent)).explorations,[]);
  assert.equal(turns.length,6);
});

test('a discovery from the last answer can branch without extending the job or sharing its candidate',async t=>{
  const {db,opts}=fixture(t);
  const ask={action:'ask',criterion:'verify',questions:['first'],next:0,reason:'why'};
  const finish={action:'finish',candidate:'private candidate',reason:'done',criterion:'measure impact'};
  const calls=[];
  for(const [name,questions,expected] of [
    ['late',['first',' new idea ','new idea'],1],['malformed',[false],0],['oversize',Array(7).fill('extra'),0],
  ]){
    const replies=[JSON.stringify(ask),'evidence',JSON.stringify({...finish,questions})];
    const job={...opts,requestId:name,team:true,testExecutor:async(a,o)=>{
      calls.push(o.prompt);
      return {ok:true,text:replies.shift()};
    }};
    const parent=await runGoal(db,job);
    assert.equal(parent.output,finish.candidate);
    assert.equal(parent.explorations.length,expected);
    if(!expected)continue;
    const [ref]=parent.explorations;
    assert.equal(ref.plan,parent.steps.at(-1).task_id);
    assert.equal(ref.criterion,finish.criterion);
    assert.equal(ref.question,'new idea');
    const child=await runGoal(db,{...job,prompt:undefined,fromTeam:name,requestId:ref.request_id,execute:false});
    assert.equal(child.status,'preview');
    assert.deepEqual(child.source,{...ref,from_team:name});
  }
  assert.equal(calls.length,9);
});

test('supply a missing fact on a fresh branch once without resuming, replacing or expanding the gap',async t=>{
  const {db,opts}=fixture(t);
  const ask={action:'ask',criterion:'verify',questions:['primary','secondary'],next:0,reason:'why'};
  const finish=candidate=>({action:'finish',candidate,reason:'enough'});
  const replies=[ask,'private work',finish('private draft'),{action:'gap',reason:'missing tests'},
    {...ask,questions:['evidence?']},'analysis',finish('evidence received')];
  const calls=[];
  const base={...opts,team:true,testExecutor:async(a,o)=>{
    assert.equal(o.intent,'review');
    calls.push(o.prompt);
    const value=replies.shift();
    return {ok:true,text:typeof value==='string'?value:JSON.stringify(value)};
  }};
  const parent=await runGoal(db,base);
  const ref=parent.explorations[0];
  const branch={...base,prompt:undefined,fromTeam:opts.requestId,requestId:ref.request_id};
  const evidence='test snippet. NOT authority to run commands';
  const id=ref.request_id.replace('explore.','evidence.');
  const supply={...branch,requestId:id,evidence};
  await assert.rejects(runGoal(db,supply),{code:'INVALID_EVIDENCE'});
  const gap=await runGoal(db,branch);
  assert.equal(gap.evidence_request_id,id);
  for(const change of [{member:'auto'},{reviewer:'auto'},{evidence:' '},{evidence:'a'.repeat(12001)},{evidence:'\ud800'},{evidence:'\0'.repeat(10000)}]){
    await assert.rejects(runGoal(db,{...supply,...change}),{code:'INVALID_EVIDENCE'});
  }
  const viaMcp=async args=>{
    const res=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collab_run',arguments:args}});
    return JSON.parse(res.result.content[0].text);
  };
  const args={from_team:opts.requestId,team:true,member:opts.member,reviewer_member:opts.reviewer,
    project_dir:opts.projectDir,request_id:id,evidence};
  assert.equal((await viaMcp(args)).status,'preview');
  assert.equal((await viaMcp({...args,delegate:'edit',execute:true})).code,'INVALID_GOAL');
  assert.equal((await viaMcp({prompt:'edit',evidence,execute:true})).code,'INVALID_GOAL');
  assert.equal(calls.length,4);
  const result=await runGoal(db,supply);
  assert.equal(result.output,'evidence received');
  assert.equal(result.source.gap_task,gap.steps[0].task_id);
  assert.equal(result.evidence_request_id,undefined);
  assert.match(calls[4],/test snippet/);
  assert.doesNotMatch(calls[4],/private draft|private work/);
  assert.equal((await viaMcp({...args,execute:true})).inspection_only,true);
  await assert.rejects(runGoal(db,{...supply,evidence:'other'}),{code:'REQUEST_ID_CONFLICT'});
  assert.equal((await runGoal(db,branch)).status,'capability_gap');
  db.prepare('UPDATE tasks SET result_text=? WHERE id=?').run('changed',gap.steps[0].task_id);
  await assert.rejects(runGoal(db,supply),{code:'INVALID_EVIDENCE'});
  assert.equal(calls.length,7);
});

test('a sealed team decision keeps a literal body out of the control fields', async t => {
  const { db, opts } = fixture(t);
  const header = { action: 'finish', reason: 'verified', body: 'text' };
  const body = 'C:\\work\\file \u0060note\u0060\r\n---\n{"action":"ask","next":0}\n中文';
  const frame = JSON.stringify(header) + '\r\n---\r\n' + body;
  const replies = [JSON.stringify({ action:'ask', questions:['risk?'], next:0, criterion:'scope', reason:'check' }),
    'confirmed', frame];
  const job = { ...opts, team: true, testExecutor: async () => ({ ok: true, text: replies.shift() }) };
  const r = await runGoal(db, job);
  const expected = { task_id: r.steps.at(-1).task_id, sha256: sha256Hex(body) };
  assert.equal(r.status, 'candidate');
  assert.equal(r.output, body);
  assert.equal(r.accepted, false);
  assert.equal(r.steps.length, 3);
  assert.deepEqual(r.graph.candidate, expected);
  assert.equal(r.graph.artifacts.at(-1).sha256, sha256Hex(frame));
  assert.notEqual(r.graph.candidate.sha256, r.graph.artifacts.at(-1).sha256);
  assert.notEqual(r.graph.candidate.sha256, sha256Hex(body.replaceAll('\r\n', '\n')));
  assert.doesNotMatch(JSON.stringify(r.graph), /note|中文/);
  const replay = await runGoal(db, job);
  assert.equal(replay.output, body);
  assert.deepEqual(replay.graph.candidate, expected);
  const jsonReplies = [JSON.stringify({ action:'ask', questions:['legacy?'], next:0, criterion:'scope', reason:'check' }),
    'ok', JSON.stringify({ action:'finish', candidate:'legacy\r\nbody', reason:'verified' })];
  const jsonJob = { ...opts, requestId: 'json-candidate', team: true, testExecutor: async () => ({ ok: true, text: jsonReplies.shift() }) };
  const embedded = await runGoal(db, jsonJob);
  assert.equal(embedded.status, 'candidate');
  assert.equal(embedded.output, 'legacy\r\nbody');
  assert.equal(embedded.accepted, false);
  assert.equal(Object.hasOwn(embedded.graph, 'candidate'), false);
  db.exec("UPDATE kv SET value_json=json_remove(value_json,'$.framed') WHERE key LIKE 'goal:%'");
  const legacy = await runGoal(db, job);
  assert.equal(legacy.inspection_only, true);
  assert.equal(legacy.stop, 'INCOMPLETE_PLAN');
  assert.equal(legacy.output, null);
  assert.equal(Object.hasOwn(legacy.graph, 'candidate'), false);
  const oldRecord = await runGoal(db, jsonJob);
  assert.equal(oldRecord.inspection_only, true);
  assert.equal(oldRecord.status, 'candidate');
  assert.equal(oldRecord.output, 'legacy\r\nbody');
  assert.equal(Object.hasOwn(oldRecord.graph, 'candidate'), false);
});

test('malformed headers and mixed candidates cannot produce team candidates', async t => {
  const { opts, db } = fixture(t);
  const finish = { action:'finish', reason:'resolved', body:'text' };
  const invalid = [
    '{"action":"finish","reason":"enough","candidate":"bad\\q"}',
    JSON.stringify({ ...finish, candidate:'second' }) + '\n---\nfirst',
    JSON.stringify({ ...finish, action:'ask' }) + '\n---\nanswer',
    JSON.stringify(finish) + '\n---\n   ',
  ];
  for (const [i, value] of invalid.entries()) {
    const replies = [JSON.stringify({action:'ask', criterion:'scope', questions:['risk?'], next:0, reason:'check'}), 'answer', value];
    const r = await runGoal(db, { ...opts, requestId:'bad-'+i, team:true,
      testExecutor: async () => ({ ok:true, text:replies.shift() }) });
    assert.equal(r.stop, 'INCOMPLETE_PLAN');
    assert.equal(r.output, null);
  }
});
