import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBlindReview } from '../adapters/review.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { delegate } from '../core/goal.mjs';
import { openDb, kvGet, kvSetLossless } from '../core/db.mjs';
import { runDelegatePipeline } from '../core/workflow.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';

const large = 'changed line\n'.repeat(2500);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '.ch-intake-'));
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, windowsHide: true });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repoDir, 'data.txt'), 'base\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const cfg = { appRoot: root, dataDir: root, worktreeDir: path.join(root, 'wt') };
  return { db, git, repoDir, cfg };
}

function assertIncomplete(result) {
  assert.equal(result.ok, false);
  assert.equal(result.diff_truncated, true);
  assert.equal(result.review_status, 'incomplete');
  assert.equal(result.error_code, 'REVIEW_SCOPE_INCOMPLETE');
  assert.equal(result.executed, false);
  assert.equal(result.packet.diff_truncated, true);
  assert.equal(result.review_text, undefined);
  assert.equal(result.pending_remote, undefined);
  assert.equal(result.external_id, undefined);
}

test('CLI and MCP expose incomplete previews and execution stops before any reviewer call', async (t) => {
  const { db, git, repoDir, cfg } = fixture(t);
  git('checkout', '-q', '-b', 'collab/codex/intake');
  fs.writeFileSync(path.join(repoDir, 'data.txt'), large);
  git('commit', '-am', 'large change');
  const cli = await runDbCommand(db, 'review', null, { repo: repoDir, reviewer: 'claude' }, cfg);
  const mcp = await handleMcpJsonRpc(db, {
    id: 1, method: 'tools/call', params: {
      name: 'collab_review', arguments: { repo_dir: repoDir, reviewer_member: 'claude' },
    },
  }, cfg);
  assertIncomplete(cli);
  assertIncomplete(mcp.result.structuredContent);
  for (const response of [{ ok: true, text: 'PASS' }, { pending_remote: true, external_id: 'remote' }]) {
    const testExecutor = t.mock.fn(async () => response);
    const result = await runBlindReview(db, { repoDir, cfg, reviewerMember: 'claude', execute: true, testExecutor });
    assert.equal(testExecutor.mock.callCount(), 0);
    assertIncomplete(result);
    assert.equal(result.verified_commit_author, true);
    assert.equal(result.author_source, 'collab_branch');
    assert.notEqual(result.author_family, result.reviewer_family);
  }
});

test('working tree preserves host attribution and distinguishes pending, executed and clipped untracked files', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  const prior = process.env.CLAUDECODE;
  process.env.CLAUDECODE = '1';
  t.after(() => {
    if (prior === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prior;
  });
  const opts = { repoDir, cfg, workingTree: true, reviewerMember: 'codex' };
  const run = (turn) => runBlindReview(db, { ...opts, execute: !!turn, testExecutor: async () => turn });
  await assert.rejects(runBlindReview(db, { ...opts, reviewerMember: 'claude' }), { code: 'SAME_FAMILY_REVIEW_FORBIDDEN' });
  const file = path.join(repoDir, 'extra.txt');
  fs.writeFileSync(file, 'small\n');
  const preview = await run();
  assert.equal(preview.review_status, 'prepared');
  assert.equal(preview.diff_truncated, false);
  assert.equal(preview.executed, false);
  const pending = await run({ pending_remote: true, external_id: 'remote' });
  assert.equal(pending.review_status, 'pending');
  assert.equal(pending.diff_truncated, false);
  assert.equal(pending.ok, false);
  assert.equal(pending.external_id, 'remote');
  const done = await run({ ok: true, text: 'REJECT' });
  assert.equal(done.review_status, 'executed');
  assert.equal(done.diff_truncated, false);
  assert.equal(done.ok, true);
  fs.writeFileSync(file, 'x'.repeat(4001));
  assertIncomplete(await run());
  const testExecutor = t.mock.fn(async () => ({ ok: true, text: 'PASS' }));
  const clipped = await runBlindReview(db, { ...opts, execute: true, testExecutor });
  assert.equal(testExecutor.mock.callCount(), 0);
  assertIncomplete(clipped);
  assert.equal(clipped.author_source, 'working_tree_host');
  assert.equal(clipped.verified_commit_author, false);
});

test('delegate blocks incomplete pinned branches before review dispatch', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  for (const executeReview of [false, true]) {
    const reviewer = t.mock.fn(async () => ({ ok: true, text: 'PASS' }));
    const result = await runDelegatePipeline(db, {
      repoDir, cfg, member: 'codex', reviewerMember: 'claude', prompt: 'update data', executeReview,
      testExecutor: async (_agent, { intent, cwd }) => {
        if (intent === 'review') return reviewer();
        fs.writeFileSync(path.join(cwd, 'data.txt'), large);
        return { ok: true, text: 'updated' };
      },
    });
    assert.equal(result.implementation_completed, true);
    assert.equal(result.ok, false);
    assert.equal(result.review_status, 'incomplete');
    assert.equal(result.merge_ready, false);
    assert.equal(result.merge_status, 'blocked');
    assert.equal(result.review.status, 'incomplete');
    assert.equal(result.review.author_source, 'task_db');
    assert.equal(reviewer.mock.callCount(), 0);
    assertIncomplete(result.review);
  }
});

test('delegate keeps implementation prompts private and passes only explicit review specs', async (t) => {
  const { db, repoDir, cfg } = fixture(t);
  const prompt = 'AUTHOR_ONLY update data';
  for (const spec of [undefined, 'Confirm the new data value']) {
    let implementation;
    let review;
    const result = await runDelegatePipeline(db, {
      repoDir, cfg, member: 'codex', reviewerMember: 'claude', prompt, spec, executeReview: true,
      testExecutor: async (_agent, opts) => {
        if (opts.intent === 'review') review = opts.prompt;
        else {
          implementation = opts.prompt;
          fs.writeFileSync(path.join(opts.cwd, 'data.txt'), 'updated\n');
        }
        return { ok: true, text: 'done' };
      },
    });
    assert.equal(result.review_status, 'executed');
    assert.equal(implementation, prompt);
    assert.doesNotMatch(review, /AUTHOR_ONLY/);
    assert.ok(review.includes(spec || '(no spec provided)'));
  }
});

test('one implementation crosses CLI and MCP, including disconnect during independent review',async t=>{
  const {db,cfg,repoDir,git}=fixture(t);
  const base=git('rev-parse','HEAD').toString().trim();
  const args={delegate:'author private',project_dir:repoDir,request_id:'once',intent:'implement',
    member:'codex',reviewer_member:'claude',execute:true,verify_cmd:'node --check validate.js'};
  const rpc=async (name,values)=>{
    const res=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:values}});
    return JSON.parse(res.result.content[0].text);
  };
  for(const bad of [{prompt:'mix'},{intent:'review'},{execute:false},{goal:'read'},{resume_task_id:'old'},{dry_run:true}]){
    assert.equal((await rpc('collab_run',{...args,...bad})).code,'INVALID_DELEGATE');
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks").get().n,0);
  const turns=[];
  let first,duplicate;
  const result=await runDelegatePipeline(db,{
    cfg,repoDir,prompt:args.delegate,member:'codex',reviewerMember:'claude',requestId:'once',
    verifyCmd:args.verify_cmd,executeReview:true,testExecutor:async(a,o)=>{
      turns.push([a.id,o.intent]);
      if(o.intent==='implement'){
        fs.writeFileSync(path.join(o.cwd,'validate.js'),'const n = 1;\n');
        return {ok:true,text:'worker reply'};
      }
      assert.doesNotMatch(o.prompt,/author private|worker reply/);
      duplicate=await rpc('collab_run',args);
      first=await rpc('collab_poll',{task_id:duplicate.task_id,wait_ms:0});
      return {ok:true,text:'BLOCK\nmissing constraint'};
    },
  });
  assert.deepEqual(turns,[['codex','implement'],['claude','review']]);
  assert.equal(result.ok,false);
  assert.equal(result.task.ci_round,1);
  assert.equal(result.task.base_ref,base);
  assert.equal(duplicate.inspection_only,true);
  assert.equal(first.task.delegation.review_status,'in_progress');
  const read=await runDbCommand(db,'poll',result.task.id,{'wait-ms':'0',since:first.revision},cfg);
  assert.notEqual(read.revision,first.revision);
  const receipt=read.task.delegation;
  assert.equal(receipt.review_text,'BLOCK\nmissing constraint');
  assert.equal(receipt.merge_ready,false);
  assert.equal(receipt.recommendation,'BLOCK');
  assert.equal(receipt.base_sha,base);
  assert.equal(receipt.head_sha,result.worktree_commit.sha);
  assert.equal(receipt.contains_author_transcript,false);
  assert.equal(receipt.diff_truncated,false);
  assert.equal(receipt.packet,undefined);
  const flags={repo:repoDir,prompt:args.delegate,member:'codex',reviewer:'claude',verify:args.verify_cmd,
    'execute-review':true,'request-id':'once'};
  assert.deepEqual(await runDbCommand(db,'delegate',null,flags,cfg),duplicate);
  for(const change of [{spec:'other'},{reviewer:'agy'},{verify:'node --version'}]){
    await assert.rejects(runDbCommand(db,'delegate',null,{...flags,...change},cfg),{code:'REQUEST_ID_CONFLICT'});
  }
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,1);
  assert.equal(git('rev-parse','HEAD').toString().trim(),base);
});

test('no diff, changed base and failed verification stop before review',async t=>{
  const {db,cfg,repoDir,git}=fixture(t);
  for(const id of ['empty','drift','broken']){
    const result=await runDelegatePipeline(db,{cfg,repoDir,prompt:'edit',requestId:id,member:'codex',
      reviewerMember:'claude',verifyCmd:id==='broken'?'node --check missing.js':'node --version',
      executeReview:true,testExecutor:async (_a,o)=>{
        assert.equal(o.intent,'implement');
        if(id==='drift'){
          fs.writeFileSync(path.join(o.cwd,'data.txt'),'revision\n');
          git('commit','--allow-empty','-m','base moved');
        }
        return {ok:true,text:'ok'};
      }});
    const {task}=await runDbCommand(db,'poll',result.task.id,{},cfg);
    assert.equal(result.ok,false);
    if(id==='broken'){
      assert.equal(task.status,'ci_failed');
      assert.equal(task.delegation.review_status,'not_started');
    }else{
      assert.equal(task.delegation.review_status,'failed');
      assert.equal(task.delegation.error_code,id==='empty'?'REVIEW_EMPTY_DIFF':'REVIEW_REF_CHANGED');
    }
  }
});

test('one team request turns evidence into isolated work and a fresh blind review',async t=>{
  const {db,cfg,repoDir}=fixture(t);
  cfg.mailUrl='http://127.0.0.1:1';
  const opts={cfg,repoDir,team:true,requestId:'team-chain',prompt:'edit data',
    fileSets:[['data.txt']],verifyCmd:'node --version',member:'codex',reviewerMember:'claude',executeReview:true};
  const actions=[];
  const replies=[
    JSON.stringify({action:'ask',criterion:'valid data',questions:['identify the constraint','can this scale?'],next:0,reason:'inspect'}),
    'independent constraint',
    JSON.stringify({action:'finish',candidate:'keep the key',reason:'constraint'}),
    'done',
    'PASS\nverified',
  ];
  let duplicate;
  const prompts=[];
  opts.testExecutor=async (a,o)=>{
    const idx=actions.length;
    actions.push(o.intent);
    prompts.push(o.prompt);
    if(idx===0)duplicate=await delegate(db,opts);
    if(idx<3) {
      const id='goal:'+opts.requestId;
      const cli=await runDbCommand(db,'poll',id,{cwd:repoDir,'wait-ms':'0'},cfg);
      const mcp=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:2,method:'tools/call',
        params:{name:'collab_poll',arguments:{task_id:id,project_dir:repoDir,wait_ms:0}}},cfg);
      assert.deepEqual(mcp.result.structuredContent.task,cli.task);
      assert.equal(cli.task.active,1);
      assert.equal(cli.task.steps.length,idx+1);
      assert.equal(cli.task.plan_id,duplicate.plan_id);
      assert.equal(cli.task.steps[idx].status,'running');
      assert.doesNotMatch(JSON.stringify(cli),/data|identify|independent constraint/);
    }
    if(o.intent==='implement')fs.writeFileSync(path.join(o.cwd,'data.txt'),'changed\n');
    return {ok:true,text:replies[idx]};
  };
  const result=await delegate(db,opts);
  assert.deepEqual(actions,['review','review','review','implement','review']);
  assert.equal(duplicate.phase,'planning');
  assert.equal(duplicate.inspection_only,true);
  assert.match(prompts[2],/independent constraint/);
  assert.match(prompts[3],/keep the key/);
  assert.doesNotMatch(prompts[4],/keep the key|independent constraint/);
  const inspect={name:'collab_poll',arguments:{task_id:'goal:'+opts.requestId,project_dir:repoDir}};
  const current=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:3,method:'tools/call',params:inspect});
  const progress=current.result.structuredContent.task;
  assert.equal(progress.status,'reviewed');
  assert.equal(progress.steps.length,3);
  assert.equal(progress.branches[0].candidate.head_sha,result.review.head_sha);
  assert.equal(progress.accepted,false);
  assert.equal(actions.length,5);
  assert.equal(result.review.team.turns.length,3);
  assert.equal(result.review.team.graph.branches.length,1);
  assert.equal(result.review.recommendation,'PASS');
  assert.equal(result.merge_ready,false);
  assert.equal(result.task.ci_round,1);
  assert.equal(fs.readFileSync(path.join(repoDir,'data.txt'),'utf8'),'base\n');
  const args={project_dir:repoDir,delegate:opts.prompt,intent:'implement',request_id:opts.requestId,team:true,
    execute:true,member:opts.member,reviewer_member:opts.reviewerMember,verify_cmd:opts.verifyCmd,file_sets:opts.fileSets};
  const rpc=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collab_run',arguments:args}});
  assert.deepEqual(JSON.parse(rpc.result.content[0].text),{inspection_only:true,replayed:true,task_id:result.task.id});
  const receipt=await runDbCommand(db,'poll',result.task.id,{},cfg);
  assert.deepEqual(receipt.task.delegation.team,result.review.team);
  const team=receipt.task.delegation.team;
  assert.deepEqual(team.open_questions,[{question:'can this scale?',plan:team.turns[0].task_id}]);
  assert.doesNotMatch(prompts[3],/can this scale/);
  const id=result.task.id;
  const key='delegate:'+id;
  const original=kvGet(db,key);
  const version={task_id:id,base_sha:original.base_sha,head_sha:original.head_sha};
  await pollCandidate(db,cfg,id,version);
  const handoff=async()=>(await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:repoDir,handoff:true},cfg)).task;
  assert.equal((await handoff()).handoff.artifact.status,'reviewed');
  kvSetLossless(db,key,{...original,review_status:'failed',error_code:'AGY_PERMISSION_DENIED',recommendation:undefined});
  const unreviewed=await handoff();
  const query={task_id:'goal:'+opts.requestId,project_dir:repoDir,handoff:true};
  const received=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:4,method:'tools/call',
    params:{name:'collab_poll',arguments:query}},cfg);
  assert.deepEqual(received.result.structuredContent.task,unreviewed);
  assert.equal(unreviewed.accepted,false);
  await assert.rejects(runDbCommand(db,'collect',query.task_id,{cwd:repoDir},cfg),{code:'GOAL_NOT_READY'});
  assert.equal(unreviewed.usable,0);
  assert.equal(unreviewed.merge_ready,false);
  assert.equal(unreviewed.branches[0].candidate,null);
  assert.equal(unreviewed.handoff.next,'resolve_review');
  assert.equal(unreviewed.handoff.artifact.status,'checked');
  assert.deepEqual(unreviewed.handoff.artifact.versions,[{snapshot:version,review_error:'AGY_PERMISSION_DENIED'}]);
  assert.equal(unreviewed.handoff.evidence.length,3);
  kvSetLossless(db,key,{...original,pending_remote:true});
  assert.equal((await handoff()).handoff.work,'uncertain');
  assert.equal((await handoff()).handoff.next,'inspect_original');
  await assert.rejects(runDbCommand(db,'collect','goal:'+opts.requestId,{cwd:repoDir},cfg),{code:'GOAL_NOT_READY'});
  for(const change of [
    {reviewer_family:'invented'}, {author_family:'fake'}, {reviewer:undefined}, {reviewer:original.author},
    {diff_truncated:true}, {verified_commit_author:false}, {contains_author_transcript:true},
    {review_status:'in_progress'}, {recommendation:'BLOCK'}, {revision_task_id:null}
  ]){
    kvSetLossless(db,key,{...original,...change});
    await pollCandidate(db,cfg,id,null);
  }
  kvSetLossless(db,key,original);
  for (const status of ['failed','running']) {
    db.prepare("UPDATE steps SET status=? WHERE task_id=? AND step_key='snapshot:r1'").run(status,id);
    await pollCandidate(db,cfg,id,null);
    assert.equal((await handoff()).handoff.artifact.status,'incomplete');
  }
  await assert.rejects(delegate(db,{...opts,team:false}),{code:'REQUEST_ID_CONFLICT'});
  assert.equal(actions.length,5);
});

test('team planning gap stops before implementation and survives reconnect',async t=>{
  const {db,cfg,repoDir}=fixture(t);
  const actions=[];
  const opts={cfg,repoDir,team:true,requestId:'missing-brief',prompt:'edit data',fileSets:[['data.txt']],
    verifyCmd:'node --version',executeReview:true,testExecutor:async(a,o)=>{
      actions.push(o.intent);
      return {ok:true,text:JSON.stringify({action:'gap',reason:'missing input'})};
    }};
  await assert.rejects(delegate(db,{...opts,fileSets:[]}),{code:'INVALID_DELEGATE'});
  const result=await delegate(db,opts);
  assert.equal(result.team.status,'capability_gap');
  assert.equal(result.phase,'stopped');
  const replay=await delegate(db,opts);
  assert.equal(replay.inspection_only,true);
  assert.equal(replay.team.decisions[0].reason,'missing input');
  const poll=cwd=>runDbCommand(db,'poll','goal:'+opts.requestId,{cwd},cfg);
  const stopped=(await poll(repoDir)).task;
  assert.equal(stopped.active,0);
  assert.equal(stopped.plan_id,replay.team.request_id);
  assert.equal(stopped.steps[0].task_id,replay.team.turns[0].task_id);
  assert.equal((await poll(path.dirname(repoDir))).task,null);
  assert.doesNotMatch(JSON.stringify(stopped),/edit data|missing input/);
  const {key}=db.prepare("SELECT key FROM kv WHERE key LIKE 'goal:%'").get();
  const plan=kvGet(db,key);
  plan.steps[0].stage='answer-3';
  kvSetLossless(db,key,plan);
  await assert.rejects(poll(repoDir),{code:'REQUEST_RECEIPT_INVALID'});
  assert.deepEqual(actions,['review']);
  assert.equal(db.prepare('select count(*) n from tasks').get().n,1);
});

async function pollCandidate(db,cfg,id,expected) {
  db.exec('PRAGMA query_only=ON');
  try {
    const cli=await runDbCommand(db,'poll',id,{},cfg);
    const mcp=await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'collab_poll',arguments:{task_id:id}}},cfg);
    for(const result of [cli,mcp.result.structuredContent]){
      assert.deepEqual(result.task.delegation.reviewed_candidate,expected);
      assert.equal(result.task.delegation.merge_ready,false);
    }
  } finally { db.exec('PRAGMA query_only=OFF'); }
}

function revisionJob(cfg,repoDir,id) {
  cfg.mailUrl='http://127.0.0.1:1';
  return {cfg,repoDir,team:true,requestId:id,prompt:'change data',fileSets:[['data.txt']],verifyCmd:'node --version',
    member:'codex',reviewerMember:'claude',executeReview:true};
}

test('team takes a concrete objection into a separate revision, reviews the entire result, and stops after two checks',async t=>{
  const {db,cfg,repoDir,git}=fixture(t);
  const base=git('rev-parse','HEAD').toString().trim();
  const opts=revisionJob(cfg,repoDir,'revise-once');
  const calls=[];
  opts.testExecutor=async(a,o)=>{
    calls.push({member:a.id,...o});
    const n=calls.length;
    if(o.intent==='implement')fs.writeFileSync(path.join(o.cwd,'data.txt'),n===4?'first-only\n':'corrected\n');
    return {ok:true,text:[
      JSON.stringify({action:'ask',criterion:'consistency',questions:['which field?'],next:0,reason:'ambiguity'}),
      'use the old key',JSON.stringify({action:'finish',candidate:'keep key',reason:'consistency'}),
      'initial edit','BLOCK\nkey was lost','revised edit','PASS\nkey restored',
    ][n-1]};
  };
  const result=await delegate(db,opts);
  assert.equal(result.revision_error,undefined);
  assert.equal(result.ok,true,JSON.stringify(result.review));
  assert.equal(result.merge_ready,false);
  const {task,revision,review,first_review:first}=result;
  assert.equal(task.ci_round+revision.ci_round,2);
  assert.equal(revision.max_ci_rounds,1);
  assert.equal(revision.parent_id,task.id);
  assert.equal(revision.member,task.member);
  assert.equal(revision.constraints.pinned,true);
  assert.notEqual(task.worktree_path,revision.worktree_path);
  assert.equal(git('rev-parse',review.head_sha+'^').toString().trim(),first.head_sha);
  assert.equal(review.base_sha,base);
  assert.equal(git('rev-parse','HEAD').toString().trim(),base);
  assert.match(calls[5].prompt,/key was lost/);
  assert.doesNotMatch(calls[6].prompt,/key was lost|first-only/);
  assert.match(calls[6].prompt,/-base/);
  assert.match(calls[6].prompt,/\+corrected/);
  const {task:{delegation:r}}=await runDbCommand(db,'poll',task.id,{},cfg);
  assert.equal(r.recommendation,'BLOCK');
  assert.equal(r.revision.review.recommendation,'PASS');
  assert.equal(r.revision.review.head_sha,review.head_sha);
  // Even a previous PASS must not become the candidate while a replacement is pending.
  const key='delegate:'+task.id;
  kvSetLossless(db,key,{...kvGet(db,key),recommendation:'PASS',review_text:'PASS'});
  const pointer={task_id:revision.id,base_sha:base,head_sha:review.head_sha};
  await pollCandidate(db,cfg,task.id,pointer);
  await pollCandidate(db,cfg,revision.id,pointer);
  const nextKey='delegate:'+revision.id;
  const next=kvGet(db,nextKey);
  for (const change of [{recommendation:'BLOCK'},{pending_remote:true},{previous:null},
    {revision_task_id:'nested'}, {head_sha:first.head_sha}, {task_id:task.id}]) {
    kvSetLossless(db,nextKey,{...next,...change});
    await pollCandidate(db,cfg,task.id,null);
    await pollCandidate(db,cfg,revision.id,null);
  }
  kvSetLossless(db,nextKey,next);
  assert.equal((await delegate(db,opts)).task_id,task.id);
  assert.equal(calls.length,7);
  await assert.rejects(runDbCommand(db,'resume',revision.id,{},cfg),{code:'REVISION_INSPECTION_ONLY'});
});

test('a missing implementer stops the plan and leaves an inspectable explanation',async t=>{
  const {db,cfg,repoDir}=fixture(t);
  const job=revisionJob(cfg,repoDir,'no-worker');
  job.member='disabled-worker';
  await assert.rejects(delegate(db,job),{code:'AGENT_NOT_FOUND'});
  const replay=await delegate(db,job);
  assert.equal(replay.phase,'stopped');
  assert.equal(replay.error_code,'AGENT_NOT_FOUND');
  assert.equal(db.prepare('select count(*) n from tasks').get().n,0);
});

test('a team whose first implementation spent both checks keeps the objection without a third attempt', async t => {
  const {db,cfg,repoDir}=fixture(t);
  cfg.workspaceRoot=repoDir;
  const opts=revisionJob(cfg,undefined,'exhausted');
  opts.fileSets=[['edit.js']];
  opts.verifyCmd='node --check edit.js';
  const turns=[
    JSON.stringify({action:'ask',criterion:'valid code',questions:['which field?'],next:0,reason:'ambiguity'}),
    'use the old key',JSON.stringify({action:'finish',candidate:'keep key',reason:'consistency'}),
    'initial edit','syntax fixed','BLOCK\nkey was lost',
  ];
  let edits=0;
  opts.testExecutor=async(a,o)=>{
    if(o.intent==='implement' && edits===1)assert.match(o.prompt,/verification failed with SyntaxError/);
    if(o.intent==='implement')fs.writeFileSync(path.join(o.cwd,'edit.js'),++edits===1?'const =':'const other=1;');
    return {ok:true,text:turns.shift()};
  };
  const result=await delegate(db,opts);
  assert.equal(result.task.ci_round,2);
  assert.equal(result.ok,false);
  assert.equal(result.review.recommendation,'BLOCK');
  assert.equal(result.revision_error,undefined);
  assert.equal(result.review.revision_stop,'MAX_CI_ROUNDS_EXCEEDED');
  const {task}=await runDbCommand(db,'poll',result.task.id,{},cfg);
  assert.equal(task.delegation.revision_stop,result.review.revision_stop);
  assert.equal(task.delegation.revision_task_id,undefined);
  assert.equal((await delegate(db,opts)).task_id,task.id);
  assert.equal(edits,2);
  assert.equal(turns.length,0);
});

test('a failing check without an in-scope edit keeps its original failure before a second claim', async t => {
  const { db, cfg, repoDir, git } = fixture(t);
  fs.writeFileSync(path.join(repoDir, 'broken.js'), 'const =');
  git('add', 'broken.js');
  git('commit', '-m', 'pre-existing error');
  for (const mode of ['untouched', 'outside']) {
    const job = revisionJob(cfg, repoDir, mode);
    job.verifyCmd = 'node --check broken.js';
    const turns = [
      JSON.stringify({action:'ask',criterion:'preserve',questions:['key?'],next:0,reason:'inspect'}),
      'use old key', JSON.stringify({action:'finish',candidate:'keep key',reason:'preserve'}), 'done',
    ];
    job.testExecutor = async (a,o) => {
      if (o.intent === 'implement' && mode === 'outside') fs.writeFileSync(path.join(o.cwd,'other.js'),'0');
      return { ok:true, text:turns.shift() };
    };
    const { task } = await delegate(db, job);
    assert.equal(task.status, 'ci_failed');
    assert.equal(task.error_code, 'CI_FAILED');
    assert.equal(task.exec_gen, 1);
    assert.equal(task.ci_round, 1);
    assert.equal((await delegate(db, job)).task_id, task.id);
  }
});
