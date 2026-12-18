import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { openDb, setCooldown } from '../core/db.mjs';
import { getTask } from '../core/runtime.mjs';
import { createHttpServer } from '../surface/http.mjs';

const UI_JS_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../surface/ui.js');
const FORM = { prompt: 'plan-run regression', member: 'codex', intent: 'review', file_sets: [], use_worktree: false, verify_cmd: null, sandbox_profile: null };
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'needs_human']);

async function boot(t) {
  const db = openDb(':memory:');
  let calls = 0;
  const seen = [];
  const { server } = createHttpServer(db, undefined, {
    startLoop: false,
    testExecutor: async (agent, opts) => {
      calls += 1;
      seen.push({ member: agent.id, intent: opts.intent });
      return { ok: true, text: 'OK' };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  const post = async (urlPath, body, headers = {}) => {
    const res = await fetch(base + urlPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'x-collabhub-csrf': '1', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { db, base, post, calls: () => calls, seen };
}

const taskStatus = (db, id) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id)?.status;
const taskCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;

async function settle(db, id) {
  for (let i = 0; i < 400 && !TERMINAL.has(taskStatus(db, id)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return taskStatus(db, id);
}

async function makePlan(post) {
  const res = await post('/api/runs', { ...FORM, execute: false, issue_plan_handle: true });
  assert.equal(res.status, 201);
  assert.equal(typeof res.body.plan_handle, 'string');
  return { handle: res.body.plan_handle, id: res.body.task.id };
}

test('planned start is single-use under concurrent starts and runs exactly once', async (t) => {
  const { db, post, calls } = await boot(t);
  const { handle, id } = await makePlan(post);
  const body = { plan_handle: handle, form: FORM };
  const results = await Promise.all([post(`/api/runs/${id}/start`, body), post(`/api/runs/${id}/start`, body)]);
  const accepted = results.filter((r) => r.status === 202);
  const rejected = results.filter((r) => r.status >= 400 && r.status < 500);
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(accepted[0].body.task_id, id);
  assert.equal(await settle(db, id), 'completed');
  assert.equal(taskCount(db), 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM steps WHERE task_id = ? AND kind = 'engine_turn'").get(id).n, 1);
  assert.equal(calls(), 1);
});

test('rejects changed form, override fields, cancelled plan and missing CSRF without executing', async (t) => {
  const { db, post, calls } = await boot(t);
  const { handle, id } = await makePlan(post);
  const start = (body, headers) => post(`/api/runs/${id}/start`, body, headers);
  assert.equal((await start({ plan_handle: handle, form: { ...FORM, prompt: 'changed' } })).status, 409);
  assert.equal((await start({ plan_handle: handle, form: FORM, dry_run: true })).status, 400);
  assert.equal((await start({ plan_handle: handle, form: { ...FORM, unexpected: true } })).status, 400);
  assert.equal((await start({ plan_handle: handle, form: FORM }, { 'x-collabhub-csrf': '' })).status, 403);
  assert.equal(taskStatus(db, id), 'created');
  const second = await makePlan(post);
  assert.equal((await post(`/api/runs/${second.id}/cancel`, { reason: 'test' })).status, 200);
  assert.equal((await post(`/api/runs/${second.id}/start`, { plan_handle: second.handle, form: FORM })).status, 409);
  assert.equal(calls(), 0);
});

test('direct run still executes without a plan handle', async (t) => {
  const { db, post, calls } = await boot(t);
  const res = await post('/api/runs', { ...FORM, execute: true });
  assert.equal(res.status, 201);
  assert.equal(res.body.plan_handle, undefined);
  assert.equal(await settle(db, res.body.task.id), 'completed');
  assert.equal(calls(), 1);
});

test('cooling planned member never switches or runs and preserves verify_cmd and intent', async (t) => {
  const { db, post, calls, seen } = await boot(t);
  const verifyCmd = `"${process.execPath}" --version`;
  const form = { prompt: 'cooling planned member', member: 'auto', intent: 'review', file_sets: [], use_worktree: false, verify_cmd: verifyCmd, sandbox_profile: null };

  const plan1 = await post('/api/runs', { ...form, execute: false, issue_plan_handle: true });
  assert.equal(plan1.status, 201);
  const id1 = plan1.body.task.id;
  const plannedMember = plan1.body.task.member;
  setCooldown(db, plannedMember, 600, 'rate_limited');

  const start1 = await post(`/api/runs/${id1}/start`, { plan_handle: plan1.body.plan_handle, form });
  assert.equal(start1.status, 202);
  assert.deepEqual(start1.body, { ok: true, accepted: true, task_id: id1 });
  assert.equal(await settle(db, id1), 'needs_human');
  const task1 = getTask(db, id1);
  assert.equal(task1.member, plannedMember);
  assert.equal(task1.error_code, 'ENGINE_UNAVAILABLE');
  assert.equal(task1.constraints.verify_cmd, verifyCmd);
  assert.equal(task1.constraints.intent, 'review');
  assert.equal(calls(), 0);
  assert.equal((await post(`/api/runs/${id1}/start`, { plan_handle: plan1.body.plan_handle, form })).status, 409);

  db.prepare('DELETE FROM cooldowns').run();
  const plan2 = await post('/api/runs', { ...form, execute: false, issue_plan_handle: true });
  assert.equal(plan2.status, 201);
  const id2 = plan2.body.task.id;
  const start2 = await post(`/api/runs/${id2}/start`, { plan_handle: plan2.body.plan_handle, form });
  assert.equal(start2.status, 202);
  assert.deepEqual(start2.body, { ok: true, accepted: true, task_id: id2 });
  assert.equal(await settle(db, id2), 'completed');
  const task2 = getTask(db, id2);
  assert.equal(task2.constraints.verify_cmd, verifyCmd);
  assert.equal(task2.constraints.intent, 'review');
  assert.equal(calls(), 1);
  assert.equal(seen[0].intent, 'review');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM steps WHERE task_id = ? AND kind = 'ci_check' AND status = 'completed'").get(id2).n, 1);
});

function loadUiHarness(onFetch, crypto) {
  const els = new Map();
  const el = (id) => {
    if (!els.has(id)) {
      els.set(id, {
        id, value: '', textContent: '', innerHTML: '', className: '',
        style: {}, dataset: {}, classList: { toggle() {} },
        closest(sel) { return sel === 'button' ? this : null; },
      });
    }
    return els.get(id);
  };
  let clickHandler = null;
  const statusPayload = {
    version: '11.1.0', agents: [], local_surfaces: {},
    tasks: [], cooldowns: [], audit_chain: { ok: true, count: 0 },
  };
  const sandbox = {
    document: {
      getElementById: el,
      addEventListener(type, fn) { if (type === 'click') clickHandler = fn; },
    },
    window: { crypto, prompt: () => null },
    EventSource: class { addEventListener() {} },
    fetch: async (url, opts = {}) => {
      if (url === '/api/status') return { ok: true, status: 200, json: async () => statusPayload };
      return onFetch(url, opts);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.runInNewContext(fs.readFileSync(UI_JS_PATH, 'utf8'), sandbox, { filename: 'surface/ui.js' });
  return { el, click: (id, detail = 1) => clickHandler({ target: el(id), detail }) };
}

test('ui.js guards lost Plan/start/direct responses, blocks fast double-click, and preserves file_sets', async () => {
  const okJson = (data, status = 201) => ({ ok: true, status, json: async () => data });

  // Part A: fresh direct run, fast double-click after completion, raw file_sets, unknown direct delivery
  const directCalls = [];
  let directHandler = () => okJson({ ok: true, task: { id: 't_d1' }, plan: { mode: 'single_agent' } });
  const uiA = loadUiHarness(async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    directCalls.push({ url, body });
    return directHandler(url, body);
  });
  uiA.el('runPrompt').value = 'direct run regression';
  uiA.el('runMember').value = 'codex';
  uiA.el('runIntent').value = 'review';
  uiA.el('runFiles').value = 'a.mjs, b.mjs;c.mjs';
  await uiA.click('btnExec', 1);
  await uiA.click('btnExec', 2);
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].url, '/api/runs');
  assert.equal(directCalls[0].body.execute, true);
  assert.deepEqual(directCalls[0].body.file_sets, [['a.mjs', ' b.mjs'], ['c.mjs']]);
  assert.equal('verify_cmd' in directCalls[0].body, false);
  assert.equal('sandbox_profile' in directCalls[0].body, false);
  await uiA.click('btnExec', 1);
  assert.equal(directCalls.length, 2);
  directHandler = () => Promise.reject(new Error('direct delivery lost'));
  await uiA.click('btnExec', 1);
  await uiA.click('btnExec', 1);
  assert.equal(directCalls.length, 3);

  // Part B: fresh first Plan loss, second Plan loss invalidating old preview, lost start, successful start -> fresh direct Run
  const planCalls = [];
  let planHandler = () => Promise.reject(new Error('first plan lost'));
  const uiB = loadUiHarness(async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (!opts.method && /^\/api\/runs\/t_p[2456]$/.test(url)) return okJson({ok:true,task:null},200);
    planCalls.push({ url, body });
    return planHandler(url, body);
  });
  uiB.el('runPrompt').value = 'plan flow regression';
  uiB.el('runMember').value = 'codex';
  uiB.el('runIntent').value = 'review';

  await uiB.click('btnPlan', 1);
  assert.equal(planCalls.length, 1);
  assert.equal(uiB.el('planPreview').style.display, 'none');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 1);

  planHandler = () => okJson({ ok: true, task: { id: 't_p1' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-p1' });
  await uiB.click('btnPlan', 1);
  assert.equal(uiB.el('planPreview').style.display, 'block');
  assert.equal(uiB.el('planPreview').textContent.includes('tok-p1'), false);
  assert.equal(uiB.el('toast').textContent.includes('tok-p1'), false);

  planHandler = () => Promise.reject(new Error('second plan lost'));
  await uiB.click('btnPlan', 1);
  assert.equal(uiB.el('planPreview').style.display, 'none');
  assert.equal(uiB.el('planPreview').textContent, '');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 3);

  planHandler = () => okJson({ ok: true, task: { id: 't_p2' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-p2' });
  await uiB.click('btnPlan', 1);
  planHandler = () => Promise.reject(new Error('start lost'));
  await uiB.click('btnExec', 1);
  assert.equal(planCalls[4].url, '/api/runs/t_p2/start');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 5);
  assert.match(uiB.el('toast').textContent, /t_p2/);

  planHandler = () => okJson({ ok: true, task: { id: 't_p3' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-p3' });
  await uiB.click('btnPlan', 1);
  planHandler = () => okJson({ ok: true, accepted: true, task_id: 't_p3' }, 202);
  await uiB.click('btnExec', 1);
  assert.equal(planCalls[6].url, '/api/runs/t_p3/start');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 7);
  uiB.el('runPrompt').value = 'different direct prompt';
  planHandler = () => okJson({ ok: true, task: { id: 't_d2' }, plan: { mode: 'single_agent' } });
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 8);
  assert.equal(planCalls[7].url, '/api/runs');
  assert.equal(planCalls[7].body.execute, true);

  // Part C: malformed 2xx replies (Plan missing preview / wrong status, mismatched or unconfirmed start)
  planHandler = () => okJson({ ok: true, task: { id: 't_badplan' }, plan_handle: 'tok-bad' }, 201);
  await uiB.click('btnPlan', 1);
  assert.equal(planCalls.length, 9);
  assert.equal(uiB.el('planPreview').style.display, 'none');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 9);

  planHandler = () => okJson({ ok: true, task: { id: 't_200' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-200' }, 200);
  await uiB.click('btnPlan', 1);
  assert.equal(uiB.el('planPreview').style.display, 'none');
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 10);

  planHandler = () => okJson({ ok: true, task: { id: 't_p4' }, plan: { mode: 'parallel_disjoint' }, plan_handle: 'tok-p4' }, 201);
  await uiB.click('btnPlan', 1);
  assert.equal(uiB.el('planPreview').style.display, 'block');
  planHandler = () => okJson({ ok: true, accepted: true, task_id: 't_other' }, 202);
  await uiB.click('btnExec', 1);
  assert.equal(planCalls[11].url, '/api/runs/t_p4/start');
  assert.match(uiB.el('toast').textContent, /t_p4/);
  uiB.el('runPrompt').value = 'edited after mismatched start';
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 12);

  planHandler = () => okJson({ ok: true, task: { id: 't_p5' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-p5' }, 201);
  await uiB.click('btnPlan', 1);
  planHandler = () => okJson({ ok: true, accepted: true, task_id: 't_p5' }, 200);
  await uiB.click('btnExec', 1);
  assert.equal(planCalls[13].url, '/api/runs/t_p5/start');
  uiB.el('runPrompt').value = 'edited after non-202 start';
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 14);

  planHandler = () => okJson({ ok: true, task: { id: 't_p6' }, plan: { mode: 'single_agent' }, plan_handle: 'tok-p6' }, 201);
  await uiB.click('btnPlan', 1);
  planHandler = () => okJson({ ok: true, accepted: 'yes', task_id: 't_p6' }, 202);
  await uiB.click('btnExec', 1);
  assert.equal(planCalls[15].url, '/api/runs/t_p6/start');
  uiB.el('runPrompt').value = 'edited after truthy start';
  await uiB.click('btnExec', 1);
  assert.equal(planCalls.length, 16);
});

test('lost start responses are reconciled once by exact ID without another run', async () => {
  const uuid='11111111-1111-4111-8111-111111111111';
  for (const plan of [false,true]) {
    const calls=[];
    const ui=loadUiHarness(async(url,opts)=>{
      calls.push(url);
      if (!opts.method) {
        assert.equal(url,plan?'/api/runs/t_seen':'/api/status?request_id=ui-'+uuid);
        return {ok:true,status:200,json:async()=>({ok:true,task:{id:'t_seen',status:'running'}})};
      }
      if (plan && url==='/api/runs') return {ok:true,status:201,json:async()=>({
        ok:true,task:{id:'t_seen'},plan:{mode:'single_agent'},plan_handle:'unused'})};
      if(!plan)assert.equal(JSON.parse(opts.body).request_id,'ui-'+uuid);
      throw Error('lost response');
    }, {randomUUID:()=>uuid});
    ui.el('runPrompt').value='private';
    if(plan)await ui.click('btnPlan');
    await ui.click('btnExec');
    assert.match(ui.el('toast').textContent,/t_seen.*running/);
    await ui.click('btnExec');
    assert.equal(calls.length,plan?3:2);
  }
});

test('direct status lookup returns only the bound task ID and status without dispatch',async t=>{
  const {db,base,post,calls}=await boot(t);
  const request_id='ui-11111111-1111-4111-8111-111111111111';
  const read=async id=>(await fetch(base+'/api/status?request_id='+id)).json();
  assert.equal((await read(request_id)).task,null);
  const res=await post('/api/runs',{...FORM,execute:true,request_id});
  assert.equal(res.status,201);
  const id=res.body.task.id;
  await settle(db,id);
  assert.deepEqual(await read(request_id),{ok:true,task:{id,status:taskStatus(db,id)}});
  assert.equal((await read(request_id+'b')).task,null);
  assert.equal(calls(),1);
});

test('a definite plan refusal stays visible without status lookup or repeated startup',async()=>{
  const calls=[];
  const ui=loadUiHarness(async url=>{
    calls.push(url);
    if(url==='/api/runs')return {ok:true,status:201,json:async()=>({
      ok:true,task:{id:'t_refused'},plan:{mode:'single_agent'},plan_handle:'stale'})};
    return {ok:false,status:409,json:async()=>({ok:false,code:'PLAN_NOT_AVAILABLE',error:'Expired plan'})};
  });
  ui.el('runPrompt').value='private';
  await ui.click('btnPlan');
  for(let i=0;i<2;i++){
    await ui.click('btnExec');
    assert.equal(ui.el('toast').textContent,'Expired plan');
  }
  assert.deepEqual(calls,['/api/runs','/api/runs/t_refused/start']);
});
