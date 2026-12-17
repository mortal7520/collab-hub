import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';

// Only the member replies are simulated. The writer must exit before a new CLI
// and MCP client open the very same file. Never rewrite the KV into a fixture.
const producer = `
  import { openDb } from './core/db.mjs';
  import { runGoal } from './core/goal.mjs';
  import { resolveRuntimeConfig } from './core/config.mjs';
  const cfg=resolveRuntimeConfig(), db=openDb(cfg.dbPath);
  db.exec("UPDATE agents SET status='online'");
  const replies = [
    JSON.stringify({action:'ask',criterion:'check',reason:'why',questions:['first','unasked'],next:0}),
    'first answer',
    JSON.stringify({action:'finish',reason:'done',candidate:'first candidate'})
  ];
  const result=await runGoal(db,{cfg,projectDir:cfg.workspaceRoot,prompt:'question',requestId:'handoff',
    member:'codex',reviewer:'agy',team:true,execute:true,
    testExecutor:async()=>({ok:true,text:replies.shift()})});
  db.close();
  console.log(JSON.stringify(result));
`;

function stored(file) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const kv=db.prepare("SELECT key,value_json FROM kv WHERE key LIKE 'goal:%' OR key LIKE 'received:%' ORDER BY key").all();
    const tasks=db.prepare('SELECT id,result_text FROM tasks ORDER BY rowid').all();
    return {kv,tasks};
  } finally { db.close(); }
}

function checkHandoff(writerRoot, readerRoot, dir) {
  const file=path.join(dir,'data','v10.db');
  const env={...process.env,COLLAB_HUB_APP_ROOT:dir,COLLAB_HUB_DB_PATH:file,COLLAB_HUB_WORKSPACE_ROOT:dir,
    COLLAB_HUB_WORKTREE_DIR:path.join(dir,'trees'),COLLAB_HUB_INTEGRATIONS_PATH:path.join(dir,'options.json')};
  const invoke=(cwd,args,input)=>JSON.parse(execFileSync(process.execPath,args,
    {env,cwd,input,windowsHide:true,encoding:'utf8',timeout:30000}));
  const first=invoke(writerRoot,['--input-type=module','-e',producer]);
  const initial=stored(file);
  const token='2'.repeat(64);
  for (const [args,code] of [
    [['--expect',token],'RECEIPT_MISMATCH'],
    [['--expect',token,'--expect='+token],'INVALID_GOAL'],
    [['--','--expect',token],'INVALID_GOAL'],
    [['goal:other','--expect',token],'INVALID_GOAL']
  ]) {
    const r=spawnSync(process.execPath,['bin/collab-hub.mjs','collect','goal:handoff','--cwd',dir,...args],
      {env,cwd:readerRoot,encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(r.status,1);
    assert.equal(JSON.parse(r.stderr).code,code);
    assert.equal(r.stdout,'');
    assert.deepEqual(stored(file),initial);
  }
  const refusal=spawnSync(process.execPath,['bin/collab-hub.mjs','collect','goal:handoff','--cwd',dir],
    {env,cwd:readerRoot,encoding:'utf8',windowsHide:true,timeout:30000});
  assert.equal(refusal.status,1);
  assert.equal(JSON.parse(refusal.stderr).code,'INVALID_CHECK');
  assert.equal(refusal.stdout,'');
  assert.deepEqual(stored(file),initial);
  assert.equal(fs.readdirSync(path.dirname(file)).some(n=>n.startsWith('received-')),false);
  assert.equal(initial.kv.length,1);
  assert.equal(initial.tasks.length,3);
  const record=JSON.parse(initial.kv[0].value_json);
  assert.equal(record.steps.length,3);
  for(const [i,step] of record.steps.entries()){
    assert.equal(step.task,initial.tasks[i].id);
    assert.equal(step.seal,createHash('sha256').update(initial.tasks[i].result_text).digest('hex'));
  }
  const cli='bin/collab-hub.mjs';
  const query={task_id:'goal:handoff',project_dir:dir,handoff:true,wait_ms:0};
  const after=invoke(readerRoot,[cli,'poll',query.task_id,'--cwd',dir,'--handoff','--wait-ms','0']);
  const other=invoke(readerRoot,[cli,'mcp'],JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name:'collab_poll',arguments:query}})+'\n');
  assert.deepEqual(other.result.structuredContent,after);
  assert.doesNotMatch(JSON.stringify(after),/first answer|first candidate|unasked|why/);
  const {handoff}=after.task;
  assert.equal(handoff.artifact.sha256,createHash('sha256').update(first.output).digest('hex'));
  assert.equal(handoff.next,'verify');
  assert.equal(handoff.open_questions,1);
  assert.equal(handoff.delivery,'no_receipt');
  assert.deepEqual(handoff.evidence,first.graph.artifacts);
  const replay=invoke(readerRoot,[cli,'goal','--team','--cwd',dir,'--request-id','handoff',
    '--member','codex','--reviewer','agy','--prompt','question']);
  assert.equal(replay.inspection_only,true);
  assert.equal(replay.output,'first candidate');
  assert.deepEqual(replay.steps,first.steps);
  assert.equal(replay.explorations.length,1);
  const [ref]=replay.explorations;
  assert.equal(ref.question,'unasked');
  const rpc=invoke(readerRoot,[cli,'mcp'],JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'collab_run',arguments:{project_dir:dir,team:true,from_team:'handoff',
      request_id:ref.request_id,member:'codex',reviewer_member:'agy'}}})+'\n');
  const child=rpc.result.structuredContent;
  assert.equal(child.status,'preview');
  assert.deepEqual(child.source,{from_team:'handoff',...ref});
  assert.deepEqual(stored(file),initial);
  return {tasks:initial.tasks.length,source:ref.plan,request:ref.request_id,
    kvSha256:createHash('sha256').update(initial.kv[0].value_json).digest('hex')};
}

test('a new CLI and MCP read the original sealed team record after writer exit',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'collab-interop-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  checkHandoff(process.cwd(),process.cwd(),dir);
});
