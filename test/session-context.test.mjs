import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test,after} from 'node:test';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'collab-context-'));
process.env.COLLAB_HUB_APP_ROOT=path.join(root,'runtime');
process.env.COLLAB_HUB_WORKSPACE_ROOT=root;
const {openHubDb}=await import('../src/db.mjs');
const {runCliSession}=await import('../src/cli-sessions.mjs');
const {decideApprovalRequest}=await import('../src/approval-gates.mjs');
const {MAX_PROMPT_BYTES}=await import('../src/config.mjs');
after(()=>fs.rmSync(root,{recursive:true,force:true}));
const sid='58f49d2f-8e52-47b2-9b0d-d92732003438';
const stable='  逐字节  \r\nline two\u0301\n', dynamic='current: résumé\r\n';
const initial={stable,dynamic};
function fixture(t) {
  const db=openHubDb(':memory:'); t.after(()=>db.close());
  const calls=[];
  const deps={turn:async(_cfg,{prompt,onId})=>{calls.push(prompt);onId(sid);return {session_id:sid,text:'done'};}};
  const run=(request, driver=deps)=>runCliSession(db,{provider:'codex',project_dir:root,prompt:'task',...request},driver);
  const start={action:'create',request_id:'initial',turn_context:initial};
  const resume=(requestId,context)=>({action:'resume',session_id:sid,request_id:requestId,turn_context:context});
  return {db,calls,deps,run,start,resume};
}

test('byte-stable user sections, replaces, clears, raw turns and explicit reanchoring',async t=>{
  const {run,start,resume,calls}=fixture(t);
  const anchor=await run(start);
  const receipt=anchor.session.turn_context;
  assert.equal(receipt.mode,'anchor');
  assert.equal(receipt.sent_bytes,Buffer.byteLength(calls[0]));
  assert.equal(receipt.stable_sha256,createHash('sha256').update(stable).digest('hex'));
  const stablePrefix=calls[0].slice(0,calls[0].indexOf('\n\nCurrent task context'));
  assert.ok(stablePrefix.endsWith(stable));assert.ok(calls[0].includes(dynamic));
  const changed={...initial,dynamic:'新上下文'};
  assert.equal((await run(resume('changed',changed))).session.turn_context.mode,'update');
  assert.ok(calls[1].includes(changed.dynamic));assert.ok(!calls[1].includes(stable));
  const clear={...initial,dynamic:''};
  assert.equal((await run(resume('clear',clear))).session.turn_context.mode,'clear');
  assert.match(calls[2],/context cleared/);
  assert.equal((await run(resume('same',clear))).session.turn_context.mode,'unchanged');assert.equal(calls[3],'task');
  assert.equal((await run(resume('force',{...changed,reanchor:true}))).session.turn_context.mode,'anchor');
  assert.ok(calls[4].startsWith(stablePrefix+'\n\n'));
  assert.deepEqual(await run(start),anchor);assert.equal(calls.length,5);
  await assert.rejects(run({...start,turn_context:{stable:stable.trim(),dynamic}}),{code:'SESSION_REQUEST_CONFLICT'});
  const raw=await run(resume('raw'));assert.equal(raw.session.turn_context,undefined);assert.equal(calls[5],'task');
  assert.equal((await run(resume('after-raw',initial))).session.turn_context.mode,'anchor');
  assert.equal((await run(resume('empty',{stable:'',dynamic:''}))).session.turn_context.mode,'anchor');
  assert.match(calls.at(-1),/Standing user instructions cleared\n\nCurrent task context cleared/);
});

test('approval sees the full payload and binds it to the exact previous turn without storing sections',async t=>{
  const {run,db,deps,calls,start,resume}=fixture(t);
  const guarded={...deps,requireApproval:true};
  const authorize=async inpt=>{
    let approval;
    await assert.rejects(run(inpt,guarded),e=>{approval=e.approval;return e.code==='APPROVAL_REQUIRED';});
    assert.equal(approval.resume_payload,null);
    decideApprovalRequest(db,{approvalId:approval.approval_id,decision:'approve',decidedBy:'fixture'});
    return approval.approval_id;
  };
  const approved=await authorize(start);
  await assert.rejects(run({...start,approval_id:approved,turn_context:{...initial,dynamic:'edited'}},guarded),{code:'APPROVAL_PAYLOAD_MISMATCH'});
  await run({...start,approval_id:approved},guarded);
  const next=resume('pending',initial);
  const stale=await authorize(next);
  await run(resume('intervening',initial));
  await assert.rejects(run({...next,approval_id:stale},guarded),{code:'APPROVAL_PAYLOAD_MISMATCH'});
  const retry=await authorize(next);
  await run({...next,approval_id:retry},guarded);
  for(const table of ['approval_requests','tasks','events']){
    const rows=JSON.stringify(db.prepare('SELECT * FROM '+table).all());
    assert.ok(!rows.includes('逐字节'));assert.ok(!rows.includes('résumé'));
  }
  assert.deepEqual(calls.slice(1),['task','task']);
});

test('concurrent turns, failed before-send replay, and independent fresh reviews',async t=>{
  const {run,db,deps,calls,start,resume}=fixture(t);
  await run(start);
  let release;
  const inFlight=resume('pending',{stable,dynamic:'pending context'});
  const hold={turn:async(...args)=>{await new Promise(resolve=>{release=resolve;});return deps.turn(...args);}};
  const original=run(inFlight,hold);
  assert.equal((await run(inFlight)).session.state,'running');
  await assert.rejects(run(resume('other',initial)),{code:'SESSION_BUSY'});
  release();await original;
  const attempt=resume('fails',initial);
  await assert.rejects(run(attempt,{turn:async()=>{throw Object.assign(new Error('missing'),{code:'CLI_NOT_FOUND'});}}),{code:'CLI_NOT_FOUND'});
  assert.equal((await run({...attempt,retry_before_send:true},{...deps,operator:true})).session.turn_context.mode,'update');
  assert.equal(calls.length,3);
  await assert.rejects(run({...start,ephemeral:true}),{code:'INVALID_TURN_CONTEXT'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,3);
});

test('malformed, oversize or unsupported structured input fails before dispatch',async t=>{
  const {run,start,calls}=fixture(t);
  for(const value of [null,[],{},'text',{stable:'x'},{...initial,reanchor:1},{...initial,roles:[]},{stable:'\ud800',dynamic:''},
     {stable:'x'.repeat(MAX_PROMPT_BYTES),dynamic:''}]){
    await assert.rejects(run({...start,turn_context:value}),{code:'INVALID_TURN_CONTEXT'});
  }
  await assert.rejects(run({...start,action:'list'}),{code:'INVALID_TURN_CONTEXT'});
  assert.equal(calls.length,0);
});
