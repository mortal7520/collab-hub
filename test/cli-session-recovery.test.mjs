import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-session-recovery-'));
process.env.COLLAB_HUB_APP_ROOT=path.join(root,'runtime');
process.env.COLLAB_HUB_WORKSPACE_ROOT=root;
process.env.COLLAB_HUB_POLICY_PATH=path.join(root,'policy.json');
const {openHubDb}=await import('../src/db.mjs');
const {runCliSession}=await import('../src/cli-sessions.mjs');
const {decideApprovalRequest}=await import('../src/approval-gates.mjs');
const {approveAndResumeWithRuntime}=await import('../src/approval-resume.mjs');
const {cancelTask,reconcileTask}=await import('../src/executors.mjs');
const {reconcileStaleTasks}=await import('../src/self-improve.mjs');
after(()=>fs.rmSync(root,{recursive:true,force:true}));

function fixture(t) {
  const db=openHubDb(':memory:');
  t.after(()=>db.close());
  const project_dir=fs.mkdtempSync(path.join(root,'project-'));
  const request={action:'create',provider:'codex',project_dir,request_id:'one',prompt:'test review'};
  const run=(input,deps={})=>runCliSession(db,input,deps);
  const approve=async input=>{
    let id;
    await assert.rejects(run(input,{requireApproval:true}),err=>{
      id=err.approval.approval_id;return err.code==='APPROVAL_REQUIRED';
    });
    decideApprovalRequest(db,{approvalId:id,decision:'approve',decidedBy:'test'});
    return id;
  };
  return {db,request,run,approve,status:id=>db.prepare('SELECT status FROM approval_requests WHERE approval_id=?').get(id).status};
}
const success=async (_config,{onId,sessionId})=>{const id=sessionId??'native-one';onId(id);return {session_id:id,text:'done'};};

test('pre-send failure atomically releases an approval for explicit retry of the same turn',async t=>{
  const {run,request,approve,status}=fixture(t);
  const id=await approve(request);
  const input={...request,approval_id:id};
  const error=Object.assign(new Error('Not installed'),{code:'CLI_NOT_FOUND'});
  await assert.rejects(run(input,{turn:async()=>{assert.equal(status(id),'executing');throw error;}}),{code:'CLI_NOT_FOUND'});
  assert.equal(status(id),'approved');
  assert.equal((await run(input,{turn:success})).session.state,'failed');
  const retry={...input,retry_before_send:true};
  await assert.rejects(run(retry,{turn:success}),{code:'OPERATOR_AUTHORITY_REQUIRED'});
  await assert.rejects(run({...retry,approval_id:'other'},{operator:true,turn:success}),{code:'SESSION_NOT_RETRYABLE'});
  const completed=await run(retry,{operator:true,turn:success});
  assert.equal(completed.session.state,'completed');
  assert.equal(status(id),'consumed');
  await assert.rejects(run(retry,{operator:true,turn:success}),{code:'SESSION_NOT_RETRYABLE'});
});

test('uncertain sends retain their claim until exact local reconciliation; no turn is resent',async t=>{
  const {db,run,request,approve,status}=fixture(t);
  const id=await approve(request);
  let calls=0;
  await assert.rejects(run({...request,approval_id:id},{turn:async(_cfg,{onSpawn})=>{
    calls++;onSpawn({pid:process.pid});throw Object.assign(new Error('ambiguous'),{code:'CLI_SPAWN_FAILED'});
  }}),{code:'CLI_SPAWN_FAILED'});
  assert.equal(status(id),'executing');
  const taskId=db.prepare('SELECT task_id FROM tasks').get().task_id;
  const inspected=await run({...request,action:'get',prompt:undefined});
  assert.equal(inspected.session.task_id,taskId);
  assert.equal(inspected.session.error_message,'ambiguous');
  assert.equal(inspected.session.retryable_before_send,false);
  db.prepare('UPDATE tasks SET error_message=? WHERE task_id=?').run('Bearer ' + 'x'.repeat(25),taskId);
  assert.equal((await run({...request,action:'get'})).session.error_message,'Bearer [REDACTED]');
  db.prepare("UPDATE tasks SET error_message=?,meta_json=json_remove(meta_json,'$.error_summary_safe') WHERE task_id=?")
    .run('Old error with a clipped sk-short',taskId);
  assert.equal((await run({...request,action:'get'})).session.error_message,undefined);
  await assert.rejects(cancelTask(db,taskId,{force:true}),{code:'CLI_SESSION_RECOVERY_REQUIRED'});
  assert.throws(()=>reconcileTask(db,{taskId,state:'completed',resultText:'manual'}),{code:'CLI_SESSION_RECOVERY_REQUIRED'});
  const batch=reconcileStaleTasks(db,{taskIds:[taskId],minAgeMinutes:0,confirmed:true});
  assert.equal(batch.reconciled_count,0);
  const op={...request,action:'reconcile',outcome:'abandon',note:'Checked original worker and provider',provider_stopped:true};
  await assert.rejects(run({...op,operator:true}),{code:'OPERATOR_AUTHORITY_REQUIRED'});
  await assert.rejects(run({...op,request_id:undefined},{operator:true}),{code:'INVALID_REQUEST_ID'});
  await assert.rejects(run({...op,request_id:'unrelated'},{operator:true}),{code:'UNKNOWN_SESSION_REQUEST'});
  await assert.rejects(run({...op,provider_stopped:false},{operator:true}),{code:'RECONCILE_CONFIRMATION_REQUIRED'});
  await assert.rejects(run(op,{operator:true}),{code:'SESSION_PROCESS_ACTIVE'});
  db.prepare("UPDATE tasks SET meta_json=json_set(meta_json,'$.provider_pid',2147483647)").run();
  const reconciled=await run(op,{operator:true});
  assert.equal(reconciled.session.error_code,'SESSION_ABANDONED');
  assert.equal(reconciled.session.error_message,op.note);
  assert.equal(status(id),'consumed');
  assert.equal((await run(op,{operator:true})).ok,true);
  assert.equal((await run(request,{turn:success})).session.state,'failed');
  assert.equal(calls,1);
});

test('reconciliation refuses a live running coordinator or a foreign host; late completions cannot overwrite it',async t=>{
  const {db,run,request}=fixture(t);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const pending=run(request,{turn:async(cfg,turn)=>{await gate;return success(cfg,turn);}});
  const op={...request,action:'reconcile',outcome:'abandon',note:'Execution stopped',provider_stopped:true};
  await assert.rejects(run(op,{operator:true}),{code:'SESSION_PROCESS_ACTIVE'});
  db.prepare("UPDATE tasks SET meta_json=json_set(meta_json,'$.coordinator_pid',2147483647,'$.owner_host','fixture-foreign')").run();
  await assert.rejects(run(op,{operator:true}),{code:'SESSION_HOST_MISMATCH'});
  db.prepare("UPDATE tasks SET meta_json=json_set(meta_json,'$.owner_host',?)").run(os.hostname());
  assert.equal((await run(op,{operator:true})).session.state,'failed');
  release();
  await assert.rejects(pending);
  assert.equal((await run({...request,action:'get'})).session.error_code,'SESSION_ABANDONED');
});

test('pending ephemeral approvals contain no packet or resumable snapshot, including after restart',async t=>{
  const {request}=fixture(t);
  const file=path.join(request.project_dir,'pending.db');
  let db=openHubDb(file);
  t.after(()=>db.close());
  const run=(input,deps)=>runCliSession(db,input,deps);
  const input={...request,ephemeral:true,prompt:'unique private review packet'};
  let id;
  await assert.rejects(run(input,{requireApproval:true}),err=>{id=err.approval.approval_id;return err.code==='APPROVAL_REQUIRED';});
  db.close();
  db=openHubDb(file);
  const row=db.prepare('SELECT * FROM approval_requests WHERE approval_id=?').get(id);
  assert.equal(row.resume_payload_json,null);
  assert.ok(!JSON.stringify(row).includes(input.prompt));
  await assert.rejects(approveAndResumeWithRuntime(db,{approvalId:id}),{code:'APPROVAL_NO_RESUME_PAYLOAD'});
  assert.equal((await run({...input,approval_id:id},{turn:success})).result,'done');
  assert.equal(db.prepare('SELECT prompt FROM tasks').get().prompt,'');
});

test('role and native profile follow provider protocol, including aliases and restricted Claude roots',async t=>{
  const {run,request,db}=fixture(t);
  const oldGemini=process.env.GEMINI_HOME;
  t.after(()=>{if(oldGemini===undefined)delete process.env.GEMINI_HOME;else process.env.GEMINI_HOME=oldGemini;});
  const registry=new Map([['alias',{command:'agy',protocol:'acp'}],['coder',{command:'claude',protocol:'claude'}]]);
  const deps={registry,turn:success};
  const acp={...request,provider:'alias'};
  const first=await run(acp,deps);
  assert.equal(first.session.role,'reviewer');
  await assert.rejects(run({...acp,role:'implementer'},deps),{code:'INVALID_SESSION_ROLE'});
  process.env.GEMINI_HOME=path.join(root,'other-profile');
  await assert.rejects(run({...acp,action:'resume',session_id:first.session.session_id,request_id:'two'},deps),{code:'SESSION_PROVIDER_CHANGED'});
  const claude={...request,provider:'coder'};
  await run(claude,deps);
  const allowed=fs.mkdtempSync(path.join(root,'allowed-'));
  fs.writeFileSync(process.env.COLLAB_HUB_POLICY_PATH,JSON.stringify({claudeCliAllowedRoots:[allowed]}));
  t.after(()=>fs.rmSync(process.env.COLLAB_HUB_POLICY_PATH,{force:true}));
  await assert.rejects(run({...claude,action:'get'},deps),/allowed roots/);
  const visible=await run({action:'list',project_dir:request.project_dir},deps);
  assert.deepEqual(visible.sessions.map(row=>row.provider),['alias']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,2);
});
