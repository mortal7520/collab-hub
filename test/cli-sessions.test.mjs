import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {test,after} from 'node:test';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'collabhub-session-test-'));
process.env.COLLAB_HUB_APP_ROOT=path.join(root,'runtime');
process.env.COLLAB_HUB_WORKSPACE_ROOT=root;
const {openHubDb}=await import('../src/db.mjs');
const {runCliSession}=await import('../src/cli-sessions.mjs');
const {runProviderTurn,cliRegistry}=await import('../src/cli-session-drivers.mjs');
const {approveAndResumeWithRuntime}=await import('../src/approval-resume.mjs');
const {decideApprovalRequest,saveExecutionBrake}=await import('../src/approval-gates.mjs');
after(()=>fs.rmSync(root,{recursive:true,force:true}));

function fixture(t) {
  const project=fs.mkdtempSync(path.join(root,'project-'));
  const db=openHubDb(':memory:');t.after(()=>db.close());
  const start={action:'create',project_dir:project,provider:'codex',prompt:'first turn',request_id:'r-one'};
  const sid='f8193a15-e226-4d82-a922-5fc82f303118';
  let calls=0;
  const deps={turn:async(_cfg,{onId,sessionId})=>{calls++;onId(sessionId??sid);return {session_id:sid,text:'done'};}};
  return {db,project,start,sid,deps,count:()=>calls,run:(x,y)=>runCliSession(db,x,y??deps)};
}

test('create/resume records native IDs, lists one conversation, and replays exact requests once',async t=>{
  const {run,project,start,sid,count}=fixture(t);
  const first=await run(start);
  assert.equal(first.session.session_id,sid);assert.equal(first.result,'done');
  assert.deepEqual(await run(start),first);
  await assert.rejects(run({...start,prompt:'different'}),{code:'SESSION_REQUEST_CONFLICT'});
  const resume={...start,action:'resume',session_id:sid,request_id:'r-two',prompt:'next turn'};
  const resumed=await run(resume);
  assert.equal(resumed.session.session_id,sid);
  assert.notEqual(resumed.session.task_id,first.session.task_id);
  const listed=(await run({action:'list',project_dir:project})).sessions;
  assert.equal(listed.length,1);
  assert.equal(listed[0].task_id,resumed.session.task_id);
  assert.equal((await run({...resume,action:'get'})).request_id,'r-two');
  const inspected=await run({...start,action:'get',prompt:undefined});
  assert.equal(inspected.result,'done');
  assert.equal(inspected.session.task_id,first.session.task_id);
  const other=fs.mkdtempSync(path.join(root,'other-'));
  await assert.rejects(run({...resume,request_id:'other',project_dir:other}),{code:'UNKNOWN_SESSION'});
  await assert.rejects(run({...resume,runtime:'wsl'}),{code:'UNKNOWN_SESSION'});
  assert.equal(count(),2);
});

test('approval binds the exact prompt, intent and provider and survives runtime resume',async t=>{
  const {db,start,deps,count}=fixture(t);
  const guarded={...deps,requireApproval:true};
  let approval;
  await assert.rejects(runCliSession(db,start,guarded),err=>{approval=err.approval;return err.code==='APPROVAL_REQUIRED';});
  assert.equal(count(),0);
  decideApprovalRequest(db,{approvalId:approval.approval_id,decision:'approve',decidedBy:'test'});
  await assert.rejects(runCliSession(db,{...start,prompt:'changed',approval_id:approval.approval_id},guarded));
  await approveAndResumeWithRuntime(db,{approvalId:approval.approval_id,allowAlreadyApproved:true},{cliSessions:guarded});
  assert.equal(count(),1);
  assert.equal(db.prepare('SELECT status FROM approval_requests WHERE approval_id=?').get(approval.approval_id).status,'consumed');
});

test('scope denial, fleet pause and unsupported implement stop before provider launch',async t=>{
  const {run,start,count,db}=fixture(t);
  await assert.rejects(run({...start,intent:'implement'}),{code:'LINKED_WORKTREE_REQUIRED'});
  await assert.rejects(run({...start,intent:'implement',provider:'agy'}),{code:'IMPLEMENT_UNSUPPORTED'});
  db.prepare("INSERT OR REPLACE INTO v6_governance_state(key,value_json,updated_at) VALUES ('global_pause',?,?)").run('{"paused":true}',new Date().toISOString());
  await assert.rejects(run(start),{code:'FLEET_PAUSED'});
  db.prepare("DELETE FROM v6_governance_state WHERE key='global_pause'").run();
  saveExecutionBrake(db,{name:'test deny',kind:'scope_deny',scopeProject:'*',targetPattern:'codex',effect:'deny',actionTypes:['task_dispatch']});
  await assert.rejects(run(start));assert.equal(count(),0);
});

test('one-shot review approval binds the lifecycle and retains only a receipt after execution',async t=>{
  const {run,db,start,sid,deps,count}=fixture(t);
  const input={...start,ephemeral:true,prompt:'fresh reviewer evidence'};
  const guarded={...deps,requireApproval:true,turn:async(cfg,ctx)=>{
    assert.equal(ctx.ephemeral,true);
    assert.equal(ctx.sessionId,undefined);
    return deps.turn(cfg,ctx);
  }};
  let approval;
  await assert.rejects(run(input,guarded),err=>{approval=err.approval;return err.code==='APPROVAL_REQUIRED';});
  decideApprovalRequest(db,{approvalId:approval.approval_id,decision:'approve',decidedBy:'fixture operator'});
  await assert.rejects(run({...start,prompt:input.prompt,approval_id:approval.approval_id},guarded),{code:'APPROVAL_PAYLOAD_MISMATCH'});
  assert.equal(approval.resume_payload,null);
  const executed=await run({...input,approval_id:approval.approval_id},guarded);
  assert.equal(executed.result,'done');
  const replay=await run(input,guarded);
  assert.equal(Object.hasOwn(replay,'result'),false);
  assert.equal(replay.session.ephemeral,true);
  assert.equal(replay.session.resumable,false);
  assert.equal(replay.session.role,'reviewer');
  const queried=await run({action:'get',provider:start.provider,project_dir:start.project_dir,session_id:sid});
  assert.deepEqual(queried.session,replay.session);
  assert.equal(Object.hasOwn(queried,'result'),false);
  const row=db.prepare('SELECT role,prompt,result_text FROM tasks WHERE session_id=?').get(sid);
  assert.deepEqual({...row},{role:'reviewer',prompt:'',result_text:null});
  await assert.rejects(run({...start,prompt:input.prompt}),{code:'SESSION_REQUEST_CONFLICT'});
  await assert.rejects(run({...start,action:'resume',request_id:'new-turn',session_id:sid}),{code:'EPHEMERAL_SESSION'});
  assert.equal(count(),1);
});

test('fresh review rejects cursors, unsupported providers, write intents, and denied reviewers before dispatch',async t=>{
  const {run,db,start,count}=fixture(t);
  const fresh={...start,ephemeral:true};
  for(const invalid of [{action:'resume'},{intent:'implement'},{role:'implementer'},{session_id:'s'},{resumeCursor:'s'},{cursor:'s'},{ephemeral:'true'}]) {
    await assert.rejects(run({...fresh,...invalid}),{code:'INVALID_EPHEMERAL_SESSION'});
  }
  await assert.rejects(run({...fresh,provider:'agy'}),{code:'EPHEMERAL_UNSUPPORTED'});
  saveExecutionBrake(db,{name:'restricted reviewer',kind:'scope_deny',scopeProject:'*',targetPattern:'reviewer',effect:'deny',actionTypes:['task_dispatch']});
  await assert.rejects(run(fresh),{code:'SCOPE_DENIED'});
  await assert.rejects(run({...start,role:'reviewer'}),{code:'SCOPE_DENIED'});
  assert.equal(count(),0);
});

test('one-shot providers receive their native non-persistence flag and no resume cursor',async()=>{
  const script=path.join(root,'nonpersistent-provider.mjs');
  fs.writeFileSync(script,`
    const args=process.argv.slice(2),isCodex=args.includes('exec'),id='fixture-only';
    for await (const ignored of process.stdin) {}
    if (!args.includes(isCodex?'--ephemeral':'--no-session-persistence') || args.includes('resume') || args.includes('--resume')) process.exit(3);
    const events=isCodex?[{type:'thread.started',thread_id:id},{type:'turn.completed'}]:
      [{type:'result',subtype:'success',session_id:id,is_error:false,result:''}];
    for(const event of events) console.log(JSON.stringify(event));
  `);
  for(const protocol of ['claude','codex']) {
    const result=await runProviderTurn({protocol,command:protocol},{runtime:'native',dir:{path:root},ephemeral:true,prompt:'review',onId:()=>{}},
      ()=>({exe:process.execPath,prefix:[script],cwd:root}));
    assert.equal(result.session_id,'fixture-only');
  }
});

test('a linked worktree write needs approval and a main checkout never qualifies',async t=>{
  const {run,start,db,deps,project}=fixture(t);
  const work=project+'-linked';
  const git=(...args)=>execFileSync('git',['-C',project,...args],{stdio:'ignore'});
  git('init','--quiet');git('-c','user.name=fixture','-c','user.email=test@localhost','commit','--allow-empty','-m','init');
  git('worktree','add','--detach',work,'HEAD');
  const input={...start,intent:'implement',project_dir:work};
  await assert.rejects(run({...input,project_dir:project}),{code:'LINKED_WORKTREE_REQUIRED'});
  let id;
  await assert.rejects(run(input),err=>{id=err.approval.approval_id;return err.code==='APPROVAL_REQUIRED';});
  decideApprovalRequest(db,{approvalId:id,decision:'approve',decidedBy:'test'});
  const res=await run({...input,approval_id:id},{...deps,turn:async(cfg,ctx)=>{
    assert.equal(ctx.intent,'implement');fs.writeFileSync(path.join(ctx.dir.path,'marker'),'ok');return deps.turn(cfg,ctx);
  }});
  assert.equal(res.session.intent,'implement');assert.equal(fs.existsSync(path.join(project,'marker')),false);
  assert.equal(fs.readFileSync(path.join(work,'marker'),'utf8'),'ok');
});

test('pending, concurrent and ambiguous turns do not spawn twice',async t=>{
  const {run,start,sid,deps}=fixture(t);
  await run(start);
  let release;
  const paused=new Promise(resolve=>{release=resolve;});
  const request={...start,action:'resume',session_id:sid,request_id:'two'};
  const running=run(request,{...deps,turn:async()=>{await paused;throw Object.assign(new Error('timed out'),{code:'CLI_TIMEOUT'});}});
  assert.equal((await run(request)).session.state,'running');
  await assert.rejects(run({...request,request_id:'three'}),{code:'SESSION_BUSY'});
  release();await assert.rejects(running,{code:'CLI_TIMEOUT'});
  assert.equal((await run(request)).session.state,'uncertain');
  await assert.rejects(run({...request,request_id:'three'}),{code:'SESSION_BUSY'});
});

test('native protocols take the prompt over stdin and report conversation identity',async()=>{
  const sid='session-protocol-123';
  const script=path.join(root,'provider.mjs');
  fs.writeFileSync(script,`import readline from 'node:readline';
const args=process.argv.slice(2),send=v=>console.log(JSON.stringify(v)),id='${sid}';
if(args.includes('acp')){
  const io=readline.createInterface({input:process.stdin});io.on('line',line=>{
    const m=JSON.parse(line);
    if(m.method==='initialize') send({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
    if(m.method==='session/load') send({id:m.id,result:{}});
    if(m.method==='session/new') send({id:m.id,result:{sessionId:id}});
    if(m.method==='session/prompt') {
      send({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:m.params.prompt[0].text}}}});
      send({id:m.id,result:{stopReason:'end_turn'}});
    }
  });
}else{
 let text='';for await(const chunk of process.stdin) text+=chunk;
 if(args.includes('--json')){send({type:'thread.started',thread_id:id});send({type:'item.completed',item:{type:'agent_message',text}});send({type:'turn.completed'});}
 else {send({type:'system',subtype:'init',session_id:id});send({type:'result',subtype:'success',session_id:id,result:text});}
}`);
  for(const protocol of ['acp','claude','codex']) for(const sessionId of [undefined,sid]) {
    const ids=[],prompt='literal $(test) with a newline\nsecond line';
    const res=await runProviderTurn({protocol,command:protocol},{runtime:'native',dir:{path:root,wsl:root},sessionId,prompt,onId:id=>ids.push(id)},
      ()=>({exe:process.execPath,prefix:[script],cwd:root}));
    assert.deepEqual(ids,[sid]);assert.deepEqual(res,{session_id:sid,text:prompt});
  }
});

test('only the host integration file can extend the registry',()=>{
  const file=path.join(root,'integrations.json');
  fs.writeFileSync(file,JSON.stringify({cliSessionProviders:{custom:{protocol:'acp',command:'custom-agent',native_path:process.execPath}}}));
  assert.equal(cliRegistry(file).get('custom').command,'custom-agent');
  fs.writeFileSync(file,JSON.stringify({cliSessionProviders:{custom:{protocol:'shell',command:'anything'}}}));
  assert.throws(()=>cliRegistry(file),{code:'INVALID_CLI_REGISTRY'});
});
