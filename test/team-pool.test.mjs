import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, listAgents } from '../core/db.mjs';
import { runGoal } from '../core/goal.mjs';
import { resolveRuntimeConfig } from '../core/config.mjs';
import { resumeOrchestratedTask } from '../core/workflow.mjs';
import { executeTask } from '../core/runtime.mjs';
import { runEngineTurn } from '../drivers/index.mjs';

function setup(t) {
  const db=openDb(':memory:');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'team-pool-'));
  t.after(()=>{ db.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const bridge=path.join(dir,'cli.mjs');
  const pool={projectDir:dir,bridge,reviewers:['gemini-ego','muse-ego']};
  const cfg=resolveRuntimeConfig();
  cfg.integrations.publicTeam=pool;
  db.exec("UPDATE agents SET status=CASE WHEN id='codex' THEN 'online' ELSE 'offline' END");
  for (const [site,family] of [['gemini','google'],['muse','muse']]){
    const c={managed_by:'ego-web-bridge',site,command:process.execPath,args:[bridge,'run','--site',site,'--cwd','{{cwd}}']};
    db.prepare(`INSERT INTO agents(id,name,driver,family,roles_json,capabilities_json,status,config_json)
      VALUES (?,?,'generic-cli',?,'["reviewer","planner"]','["web_browser","review"]','online',?)`)
      .run(site+'-ego',site,family,JSON.stringify(c));
  }
  const job={team:true,projectDir:dir,requestId:'public-1',cfg,prompt:'Compare methods'};
  return {db,pool,job,bridge};
}

test('the host limits public answerers to one directory and exact installed routes', async t=>{
  const {db,job,pool}=setup(t);
  const capacity=async opts=>(await runGoal(db,{...job,...opts})).question_capacity;
  assert.equal(await capacity({}),2);
  assert.equal(await capacity({projectDir:path.join(job.projectDir,'private')}),0);
  assert.equal(await capacity({groupCount:1}),0);
  await assert.rejects(runGoal(db,{...job,member:'gemini-ego'}),{code:'ENGINE_UNAVAILABLE'});
  await assert.rejects(runGoal(db,{...job,reviewer:'agy'}),{code:'ENGINE_UNAVAILABLE'});
  assert.equal(await capacity({reviewer:'gemini-ego'}),1);
  db.exec("UPDATE agents SET status='needs_auth' WHERE id='muse-ego'");
  assert.equal(await capacity({}),1);
  const agent=listAgents(db).find(a=>a.id==='gemini-ego');
  const bind={id:agent.id,driver:agent.driver,family:agent.family,pool};
  const cfg={...job.cfg,teamAnswer:bind};
  const opts={cfg,role:'reviewer',intent:'review',trackKey:'t_fake',testExecutor:()=>assert.fail('route changed')};
  await assert.rejects(runEngineTurn(db,agent,{...opts,intent:'implement'}),{code:'TEAM_ROUTE_CHANGED'});
  agent.config.args.push('--upload','private');
  await assert.rejects(runEngineTurn(db,agent,opts),{code:'TEAM_ROUTE_CHANGED'});
  db.prepare('UPDATE agents SET config_json=? WHERE id=?').run(JSON.stringify(agent.config),agent.id);
  assert.equal(await capacity({}),0);
  pool.reviewers=[];
  assert.equal(await capacity({}),0);
});

test('the planner alone sees both independent answers and cannot restart a browser task',async t=>{
  const {db,job}=setup(t);
  const calls=[];
  const result=await runGoal(db,{...job,execute:true,testExecutor:async (agent,o)=>{
    calls.push([agent.id,o.prompt]);
    if(calls.length===1)return {ok:true,text:JSON.stringify({action:'ask',criterion:'contrast',reason:'two',
      questions:['first solution','other approach'],next:0,also:1})};
    if(agent.id==='codex')return {ok:true,text:JSON.stringify({action:'finish',candidate:'choice',reason:'both answers'})};
    return {ok:true,text:'private-'+agent.id};
  }});
  assert.equal(result.output,'choice');
  assert.deepEqual(calls.map(a=>a[0]),['codex','gemini-ego','muse-ego','codex']);
  assert.doesNotMatch(calls[1][1],/other approach|private-/);
  assert.doesNotMatch(calls[2][1],/first solution|private-/);
  assert.match(calls[3][1],/private-gemini-ego/);
  assert.match(calls[3][1],/private-muse-ego/);
  assert.equal((await runGoal(db,{...job,execute:true})).inspection_only,true);
  const task=result.steps[1].task_id;
  db.prepare("UPDATE tasks SET status='failed', error_code='TIMEOUT_STEP' WHERE id=?").run(task);
  const preview=()=>runGoal(db,{...job,requestId:'fresh-question'});
  assert.equal((await preview()).question_capacity,1);
  await assert.rejects(resumeOrchestratedTask(db,task,{cfg:job.cfg}),{code:'WEB_ANSWER_INSPECTION_ONLY'});
  db.prepare("UPDATE tasks SET finished_at=? WHERE id=?").run(new Date(Date.now()-3700000).toISOString(),task);
  assert.equal((await preview()).question_capacity,2);
  db.prepare("UPDATE tasks SET status='created' WHERE id=?").run(task);
  const cfg={...job.cfg,teamAnswer:{id:'gemini-ego',task:'another',dir:job.projectDir,prompt:calls[1][1]}};
  await assert.rejects(executeTask(db,task,{cfg,testExecutor:()=>assert.fail('re-entry')}),{code:'WEB_ANSWER_INSPECTION_ONLY'});
});

test('generic web transport needs the correct task, site and full reply terminator',async t=>{
  const {job,pool,bridge,db}=setup(t);
  fs.writeFileSync(bridge,`
    let input='';
    for await(const b of process.stdin)input+=b;
    const arg=k=>process.argv[process.argv.indexOf(k)+1];
    const mode=input.split('\\n')[0];
    const task=arg('--task-id');
    const result={ok:true,status:'completed',site:arg('--site'),task_id:task,reply:'answer\\n[[end-'+task+']]'};
    if(mode==='partial')result.reply='not finished';
    if(mode==='wrong')result.task_id='other';
    if(mode==='site')result.site='muse';
    if(mode==='duplicate')result.deduplicated=true;
    if(mode==='limit')result.code=429;
    if(mode==='contradiction')result.code='TIMEOUT';
    if(mode==='badexit')process.exitCode=2;
    if(mode==='foreign'){result.status='timeout';result.task_id='other';}
    if(mode==='spaces')result.reply+='  ';
    if(mode==='inline')result.reply=result.reply.replace('\\n','');
    if(arg('--timeout')!==(mode==='short'?'21':result.site==='muse'?'120':'25'))process.exit(1);
    console.log(JSON.stringify(result));
  `);
  const a=listAgents(db).find(a=>a.id==='gemini-ego');
  const binding=(member,task,prompt)=>({...job.cfg,teamAnswer:{
    id:member.id,driver:member.driver,family:member.family,pool,task,prompt,dir:job.projectDir,
  }});
  const ask=(prompt,extra)=>runEngineTurn(db,a,{cfg:binding(a,'t_one',prompt),intent:'review',role:'reviewer',trackKey:'t_one',cwd:job.projectDir,prompt,...extra});
  assert.equal((await ask('ok')).text,'answer');
  assert.equal((await ask('short',{totalMs:56000})).text,'answer');
  const muse=listAgents(db).find(m=>m.id==='muse-ego');
  const bound=binding(muse,'t_two','ok');
  const result=await runEngineTurn(db,muse,{cfg:bound,intent:'review',role:'reviewer',trackKey:'t_two',cwd:job.projectDir,prompt:'ok'});
  assert.equal(result.text,'answer');
  await assert.rejects(ask('ok',{stepMs:50000}),{code:'WEB_BUDGET_TOO_SHORT'});
  assert.equal((await ask('spaces')).text,'answer');
  await assert.rejects(ask('ok',{trackKey:'t_other'}),{code:'TEAM_ROUTE_CHANGED'});
  await assert.rejects(ask('ok',{prompt:'other'}),{code:'TEAM_ROUTE_CHANGED'});
  await assert.rejects(ask('ok',{cwd:os.tmpdir()}),{code:'TEAM_ROUTE_CHANGED'});
  for(const mode of ['partial','wrong','site','duplicate','inline'])await assert.rejects(ask(mode),{code:'INCOMPLETE_WEB_ANSWER'});
  await assert.rejects(ask('contradiction'),/Bridge timeout/);
  await assert.rejects(ask('badexit'),/Bridge exit 2/);
  await assert.rejects(ask('foreign'),/mismatched task or site.*Unattributed timeout/);
  await assert.rejects(ask('limit'),{code:'RATE_LIMITED'});
});
