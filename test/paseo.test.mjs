import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { connection } from '../extensions/paseo/server/provider.mjs';
import { prepare, progress, memberText } from '../extensions/paseo/server/team.mjs';
const cwd=realpathSync(process.cwd());
const caps={versions:[1],capabilities:['session.persistence','prompt.message','prompt.command']};
const message=(text,id='message')=>({delivery:'auto',clientMessageId:id,input:{type:'message',content:[{type:'text',text}]}});
async function fixture(call, member, persistence) {
  const conn=connection(caps,()=>({call,close(){}}),member);
  const events=[];
  conn.onEvent(e=>events.push(e));
  const send=(type,extra={})=>conn.send({type,sessionId:'session',requestId:'1',...extra});
  await send('session.open',{config:{cwd},persistence});
  return {conn,events,send,async prompt(text,id) {
    await send('session.prompt',{prompt:message(text,id)});
    await new Promise(resolve=>setImmediate(resolve));
  }};
}

test('Paseo goal has stable project-scoped IDs and preview does not execute',async()=>{
  const memory={nativeSessionId:'one'};
  const task=prepare(message('目标'),cwd,memory).request;
  assert.deepEqual(prepare(message('目标'),cwd,memory).request,task);
  assert.equal(task.project_dir,cwd);
  assert.equal(task.team,true);
  assert.equal(task.execute,true);
  assert.notEqual(prepare(message('目标','two'),cwd,memory).request.request_id,task.request_id);
  assert.equal(prepare(message('/plan 目标'),cwd,memory).request.execute,false);
  assert.throws(()=>prepare(message('/publish x'),cwd,memory));
  assert.throws(()=>prepare({...message('x'),delivery:'steer'},cwd,memory));
  assert.match(progress({active:1,status:'incomplete'}),/正在处理/);
});

test('Paseo restores IDs without drafts and explores only issued references',async()=>{
  const calls=[];
  const s=await fixture(async(name,args)=>{
    calls.push([name,args]);
    return {status:'candidate',output:'private result',explorations:[{request_id:'explore.one',question:'why'}]};
  });
  await s.prompt('secret');
  const saved=s.events.filter(e=>e.type==='session.persistence').at(-1).persistence;
  assert.doesNotMatch(JSON.stringify(saved),/private result|secret/);
  await s.conn.close();
  const b=await fixture(async(name,args)=>{calls.push([name,args]);return {task:{status:'candidate',id:args.task_id}};},undefined,saved);
  await b.prompt('/progress');
  assert.equal(calls[1][0],'collab_poll');
  assert.equal(calls[1][1].task_id,'goal:'+calls[0][1].request_id);
  const explore=prepare(message('/explore 1'),cwd,saved.data);
  assert.equal(explore.request.from_team,calls[0][1].request_id);
  assert.equal(explore.request.request_id,'explore.one');
  assert.throws(()=>prepare(message('/explore 3'),cwd,saved.data));
  await assert.rejects(fixture(()=>{},'dsh',saved));
  await assert.rejects(fixture(()=>{},undefined,{version:1,data:{cwd:'another',nativeSessionId:'x'}}));
});

test('Paseo pinned channels never retry, substitute or report empty results as success',async()=>{
  for (const member of ['dsh','muse','muse-ego','gemini-ego']) {
    let count=0;
    const s=await fixture(async(name,args)=>{
      count++;
      assert.equal(name,'collab_run');
      assert.equal(args.member,member);
      assert.equal(args.allow_failover,false);
      assert.equal(args.intent,'review');
      return {task:{id:'one',member,status:'completed',result_text:''}};
    },member);
    await s.prompt('ping');
    assert.equal(count,1);
    assert.equal(s.events.at(-1).state,'failed');
  }
  const task={member:'muse',id:'one',status:'completed',result_text:'{"task_id":"one","status":"completed","result":"OK"}'};
  assert.match(memberText(task),/\n\nOK$/);
});

test('Paseo interruption detaches the view without cancelling or re-sending work',async()=>{
  let resolve;
  const pending=new Promise(r=>{resolve=r;});
  const s=await fixture(()=>pending);
  await s.prompt('hello');
  await s.send('session.interrupt');
  resolve({status:'candidate',output:'late'});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(s.events.filter(e=>e.type==='session.turn').map(e=>e.state),['started','canceled']);
  assert.equal(s.events.some(e=>e.item?.text==='late'),false);
  await s.conn.close();
});

test('Paseo command without arguments and pending member readback never dispatch again',async()=>{
  const q=prepare({clientMessageId:'id',input:{type:'command',name:'status'}},cwd,{});
  assert.equal(q.display,'/status');
  let resolve;
  const pending=new Promise(r=>{resolve=r;});
  const calls=[];
  const s=await fixture(async(name)=>{
    calls.push(name);
    if (name==='collab_status') return {counts:{active:1,uncertain:0}};
    return pending;
  },'dsh');
  await s.prompt('hello');
  await s.send('session.interrupt');
  await s.prompt('/progress','new');
  assert.match(s.events.filter(e=>e.item).at(-1).item.text,/执行中 1/);
  assert.deepEqual(calls,['collab_run','collab_status']);
  resolve({task:{id:'test',member:'dsh',status:'completed',result_text:'late'}});
  await new Promise(r=>setImmediate(r));
  assert.equal(s.events.filter(e=>e.type==='session.persistence').at(-1).persistence.data.task,'test');
  await s.conn.close();
});
