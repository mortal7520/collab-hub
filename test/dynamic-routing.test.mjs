import test from 'node:test';
import assert from 'node:assert/strict';
import { kvSetLossless, openDb, setCooldown } from '../core/db.mjs';
import { createTask, executeTask, planExecution } from '../core/runtime.mjs';
import { createOrchestratedRun } from '../core/workflow.mjs';
import { selectEngine } from '../drivers/index.mjs';

function fixture(t) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("UPDATE agents SET status='online'");
  return db;
}

function history(db, member, { status = 'completed', role = 'implementer', ci = 0, age = 10000, code = null, detail = null, prompt = '' } = {}) {
  const ts = new Date(Date.now() - age).toISOString();
  db.prepare(`INSERT INTO tasks(id,title,member,role,status,ci_round,error_code,error_message,created_at,updated_at,prompt)
    VALUES(lower(hex(randomblob(8))), 'private', ?,?,?,?,?,?,?,?,?)`).run(member, role, status, ci, code, detail, ts, ts, prompt);
}

test('auto enforces role, health, exclusions, cooldown and channel opt-in', (t) => {
  const db = fixture(t);
  assert.throws(() => selectEngine(db, { role: 'unknown' }), { code: 'NO_AVAILABLE_ENGINE' });
  db.exec("UPDATE agents SET status='offline' WHERE id='codex'; UPDATE agents SET status='needs_auth' WHERE id='claude'");
  setCooldown(db, 'gemini', 90);
  assert.equal(selectEngine(db).agent.id, 'dsh');
  assert.throws(() => selectEngine(db, { exclude: ['dsh'] }), { code: 'NO_AVAILABLE_ENGINE' });
  db.exec("UPDATE agents SET enabled=0 WHERE id='dsh'");
  assert.throws(() => selectEngine(db), { code: 'NO_AVAILABLE_ENGINE' });
  assert.equal(selectEngine(db, { requiredCapabilities: ['remote_cloud'] }).agent.id, 'codex-cloud');
  db.exec("UPDATE agents SET enabled=(id='magpie')");
  const review = { role: 'reviewer', intent: 'review' };
  assert.throws(() => selectEngine(db, review), { code: 'NO_AVAILABLE_ENGINE' });
  assert.equal(selectEngine(db, { ...review, requiredCapabilities: ['api_key_pool'] }).agent.id, 'magpie');
});

test('local_command is derived only on writable Codex, never persisted', (t) => {
  const db = fixture(t);
  const opts = { requiredCapabilities: ['local_command'] };
  assert.equal(selectEngine(db, opts).agent.id, 'codex');
  assert.equal(selectEngine(db, { ...opts, role: 'tester' }).agent.id, 'codex');
  for (const extra of [{ intent: 'review' }, { role: 'planner' }, { member: 'agy' }, { member: 'claude' }, { exclude: ['codex'] }]) {
    assert.throws(() => selectEngine(db, { ...opts, ...extra }), /local_command|missing_capability|No eligible/);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM agents WHERE capabilities_json LIKE '%local_command%'").get().n, 0);
  assert.ok(selectEngine(db, { member: 'agy' }).agent.roles.includes('implementer'));
});

test('online subscription failure is redacted, explicit pin and newer success recover', (t) => {
  const db = fixture(t);
  history(db, 'codex', { status: 'failed', code: 'CLI_EXIT_FAILED', detail: 'subscription expired PRIVATE_TOKEN' });
  const plan = planExecution(db);
  assert.equal(plan.workers[0].member, 'claude');
  assert.match(JSON.stringify(plan), /recent_access_failure/);
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_TOKEN/);
  assert.equal(selectEngine(db, { member: 'codex' }).agent.id, 'codex');
  history(db, 'codex', { age: 100 });
  assert.equal(selectEngine(db).agent.id, 'codex');
});

test('expired login failure and unrelated CI messages do not block', (t) => {
  const db = fixture(t);
  history(db, 'codex', { status: 'failed', code: 'LOGIN_FAILED', age: 86400000 });
  history(db, 'codex', { status: 'needs_human', ci: 2, code: 'CI_FAILED', detail: 'login failed' });
  assert.equal(selectEngine(db).agent.id, 'codex');
});

const claudeFailure = {
  status: 'failed', code: 'PROVIDER_TURN_FAILED',
  detail: "Claude Code can't use your Claude subscription, usually because a payment is past due",
};

test('online Claude stays blocked after ten hours until a later successful turn', (t) => {
  const db = fixture(t);
  const pick = () => selectEngine(db, { exclude: ['codex'] }).agent.id;
  for (const hours of [11, 10]) history(db, 'claude', { ...claudeFailure, age: hours * 3600000 });
  for (let i = 0; i < 13; i++) history(db, 'claude', { status: 'failed', code: 'COMMAND_FAILED' });
  history(db, 'claude');
  db.prepare("UPDATE tasks SET finished_at=? WHERE status='completed'")
    .run(new Date(Date.now() - 12 * 3600000).toISOString());
  assert.equal(pick(), 'gemini');
  history(db, 'claude', { age: 100 });
  assert.equal(pick(), 'claude');
});

test('edited old failures, expired login, command output and quoted billing text do not block', (t) => {
  const db = fixture(t);
  history(db, 'claude', claudeFailure);
  db.prepare('UPDATE tasks SET finished_at=?').run(new Date(Date.now() - 25 * 3600000).toISOString());
  history(db, 'claude', { status: 'failed', code: 'LOGIN_FAILED', age: 2 * 3600000 });
  history(db, 'claude', { ...claudeFailure, code: 'COMMAND_FAILED' });
  history(db, 'claude', { ...claudeFailure, detail: 'Example: ' + claudeFailure.detail });
  assert.equal(selectEngine(db, { exclude: ['codex'] }).agent.id, 'claude');
});

test('ci_failed counts, ordinary completions and stale CI results do not', (t) => {
  const db = fixture(t);
  const adjustment = () => selectEngine(db).routing.ci_adjustment;
  for (let i = 0; i < 4; i++) history(db, 'codex');
  assert.equal(adjustment(), 0);
  for (let i = 0; i < 4; i++) history(db, 'codex', { ci: 1, status: 'ci_failed', code: 'CI_FAILED' });
  assert.equal(adjustment(), 6);
  const old = new Date(Date.now() - 8 * 86400000).toISOString();
  db.prepare('UPDATE tasks SET finished_at=?').run(old);
  assert.equal(adjustment(), 0);
  for (let i = 0; i < 4; i++) history(db, 'codex', { ci: 1 });
  assert.equal(adjustment(), -6);
  db.prepare('UPDATE tasks SET finished_at=?').run(old);
  assert.equal(adjustment(), 0);
});

test('only repeated recent comparable CI affects priority, preserving domain choices', (t) => {
  const db = fixture(t);
  for (let i = 0; i < 6; i++) {
    history(db, 'claude');
    history(db, 'claude', { ci: 1, role: 'tester' });
    history(db, 'claude', { ci: 1, age: 30 * 86400000 });
  }
  for (let i = 0; i < 4; i++) {
    assert.equal(selectEngine(db).agent.id, 'codex');
    history(db, 'codex', { ci: 2, status: 'needs_human', code: 'CI_FAILED' });
    history(db, 'claude', { ci: 1 });
  }
  assert.equal(selectEngine(db).agent.id, 'claude');
  assert.equal(selectEngine(db, { prompt: 'backend SQLite' }).agent.id, 'codex');
  assert.equal(selectEngine(db, { prompt: 'WSL bash' }).agent.id, 'dsh');
  assert.equal(selectEngine(db, { prompt: 'frontend CSS' }).agent.id, 'claude');
});

const backend = { prompt: 'backend SQLite' };
const backendPass = { ci: 1, prompt: 'backend SQLite PRIVATE_HISTORY' };
const backendMiss = { ...backendPass, status: 'ci_failed', code: 'CI_FAILED' };

test('matched backend CI overrides domain order only for eligible automatic choices', (t) => {
  const db = fixture(t);
  for (let i = 0; i < 4; i++) history(db, 'claude', backendPass);
  history(db, 'codex', backendMiss);
  assert.equal(selectEngine(db, backend).agent.id, 'codex');
  for (let i = 0; i < 3; i++) history(db, 'codex', backendMiss);
  const result = selectEngine(db, backend);
  assert.equal(result.agent.id, 'claude');
  assert.deepEqual(result.routing.domain_override, { reason: 'matched_ci', from: 'codex', to: 'claude' });
  assert.doesNotMatch(JSON.stringify(result.routing), /PRIVATE_HISTORY|SQLite/);
  assert.equal(selectEngine(db, { ...backend, member: 'codex' }).agent.id, 'codex');
  assert.equal(selectEngine(db, { ...backend, preferredMember: 'codex' }).agent.id, 'codex');
  history(db, 'claude', { ...claudeFailure, age: 100 });
  assert.equal(selectEngine(db, backend).agent.id, 'codex');
});

test('a listed winner can pass a neutral runner-up, an unlisted winner cannot', (t) => {
  const db = fixture(t);
  for (let i = 0; i < 4; i++) {
    history(db, 'codex', backendMiss);
    history(db, 'gemini', backendPass);
    history(db, 'dsh', backendPass);
  }
  history(db, 'codex', backendPass);
  history(db, 'dsh', backendMiss);
  assert.equal(selectEngine(db, backend).agent.id, 'dsh');
  setCooldown(db, 'dsh', 90);
  assert.equal(selectEngine(db, backend).agent.id, 'codex');
});

test('both sides need recent backend CI for the same role', (t) => {
  for (const mismatch of [{ prompt: 'frontend CSS' }, { age: 8 * 86400000 }, { role: 'tester' }]) {
    for (const side of ['codex', 'claude']) {
      const db = fixture(t);
      for (let i = 0; i < 4; i++) {
        history(db, 'codex', side === 'codex' ? { ...backendMiss, ...mismatch } : backendMiss);
        history(db, 'claude', side === 'claude' ? { ...backendPass, ...mismatch } : backendPass);
      }
      const result = selectEngine(db, backend);
      assert.equal(result.agent.id, 'codex');
      if (side === 'codex') assert.equal(result.routing.ci_adjustment, 0);
    }
  }
});

test('parallel plans carry per-worker evidence and preserve eligible assignments', (t) => {
  const db = fixture(t);
  const plan = planExecution(db, { fileSets: [['a.js'], ['b.js']] });
  assert.equal(plan.mode, 'parallel_disjoint');
  assert.deepEqual(plan.workers.map(w => w.member), ['codex', 'claude']);
  for (const w of plan.workers) {
    assert.equal(w.routing.mode, 'auto');
    assert.equal(createTask(db, { member: w.member, pinned: false }).member, w.member);
  }
});

test('orchestration rechecks auto before launch and after 429', async (t) => {
  const db = fixture(t);
  const { task, plan } = await createOrchestratedRun(db, { prompt: 'SQLite', cfg: { workspaceRoot: process.cwd() }, useWorktree: false });
  assert.equal(task.member, plan.workers[0].member);
  history(db, task.member, { status: 'failed', code: 'LOGIN_FAILED' });
  const calls = [];
  const done = await executeTask(db, task.id, { cfg: {}, testExecutor: async (agent) => {
    calls.push(agent.id);
    if (calls.length === 1) throw Object.assign(new Error('429'), { is429: true });
    return { ok: true, text: 'ok' };
  } });
  assert.deepEqual(calls, ['claude', 'dsh']);
  assert.equal(done.status, 'completed');
  assert.equal(done.member, 'dsh');
});

test('recent probe failure survives online status until a successful turn', (t) => {
  const db = fixture(t);
  db.prepare("UPDATE agents SET last_probe_at=?, last_error='authentication failed' WHERE id='codex'")
    .run(new Date(Date.now() - 5000).toISOString());
  assert.equal(createTask(db, { member: 'codex', pinned: false }).member, 'claude');
  history(db, 'codex', { age: 100 });
  assert.equal(selectEngine(db).agent.id, 'codex');
});

test('stale command declarations cannot promote another driver or read-only turn', (t) => {
  const db = fixture(t);
  db.exec("UPDATE agents SET capabilities_json=json_insert(capabilities_json, '$[#]', 'local_command')");
  const opts = { requiredCapabilities: ['local_command'] };
  assert.throws(() => selectEngine(db, { ...opts, intent: 'review' }), { code: 'NO_AVAILABLE_ENGINE' });
  assert.throws(() => selectEngine(db, { ...opts, member: 'claude' }), { code: 'ENGINE_UNAVAILABLE' });
  assert.throws(() => selectEngine(db, { ...opts, member: 'agy' }), /local_command/);
});

test('pinned 429 pauses without switching provider', async (t) => {
  const db = fixture(t);
  const task = createTask(db, { member: 'codex' });
  const calls = [];
  const done = await executeTask(db, task.id, { cfg: {}, testExecutor: async (agent) => {
    calls.push(agent.id);
    throw Object.assign(new Error('429'), { is429: true });
  } });
  assert.deepEqual(calls, ['codex']);
  assert.equal(done.error_code, 'RATE_LIMITED');
  assert.equal(selectEngine(db).agent.id, 'claude');
});

test('auto native edits require explicit intent, both caps and reachable transport', async t => {
  const db = fixture(t);
  db.exec("UPDATE agents SET enabled=(id='agy')");
  const req = { prompt: 'edit', requiredCapabilities: ['coding','local_fs'], useWorktree: false };
  await assert.rejects(createOrchestratedRun(db, req), { code: 'NO_AVAILABLE_ENGINE' });
  const explicit = { ...req, intent: 'implement' };
  for (const caps of [['coding'], [...req.requiredCapabilities, 'local_command']]) {
    assert.throws(() => selectEngine(db, { ...explicit, requiredCapabilities: caps }), /agy/);
  }
  const { task, plan } = await createOrchestratedRun(db, explicit);
  assert.equal(task.member, 'agy');
  assert.equal(task.constraints.pinned, false);
  assert.equal(task.constraints.allowAutoAgy, true);
  assert.equal(plan.capability_note.local_command, 'not_guaranteed');
  db.exec("UPDATE agents SET status='offline'");
  assert.throws(() => selectEngine(db, explicit), /agy/);
});

test('three recent provider failures override probe until success', async t => {
  const db = fixture(t);
  const { agentAvailability } = await import('../core/receipt-summary.mjs');
  const view = () => agentAvailability(db).find(a => a.id === 'claude');
  for (let i = 0; i < 3; i++) history(db, 'claude', { status:'failed', code:'PROVIDER_TURN_FAILED' });
  assert.equal(view().status, 'degraded');
  assert.equal(view().transport_status, 'online');
  assert.equal(view().execution_ready, false);
  history(db, 'claude', { age: 100 });
  assert.equal(view().status, 'online');
});

test('Muse reports WSL UTF16 timeout without echoing private text', async () => {
  const { museFailure } = await import('../drivers/muse.mjs');
  const stdout = Buffer.from('private Wsl/Service/WSAETIMEDOUT', 'utf16le').toString();
  assert.equal(museFailure({ stdout, stderr: 'private' }), 'Wsl/Service/WSAETIMEDOUT');
});

test('Muse CLI returns a failed receipt and exit 1 without a configured relay', async t => {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { fileURLToPath } = await import('node:url');
  const root = fs.mkdtempSync(path.join(tmpdir(), 'muse-offline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run', '--execute', '--member', 'muse',
    '--intent', 'review', '--role', 'researcher', '--no-worktree', '--cwd', root,
    '--prompt', 'fixture', '--request-id', 'offline-muse'], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, COLLAB_HUB_MUSE_CLIENT: '', COLLAB_HUB_MUSE_SOCKET: '',
      COLLAB_HUB_APP_ROOT: root, COLLAB_HUB_INTEGRATIONS_PATH: path.join(root, 'absent'),
      COLLAB_HUB_DB_PATH: path.join(root, 'fixture.db') },
  });
  assert.equal(result.status, 1);
  const { task } = JSON.parse(result.stdout);
  assert.equal(task.status, 'failed');
  assert.equal(task.error_code, 'MUSE_UNCONFIGURED');
  assert.equal(task.external_id, null);
  assert.equal(task.remote_active, 0);
});

test('four team corrections change the next assignment once each, with no credit for a child or a verdict alone', t => {
  const db = fixture(t);
  const save = (id, data) => kvSetLossless(db, 'delegate:' + id, data);
  const reviewed = { executed:true, review_status:'executed', diff_truncated:false, verified_commit_author:true,
    author:'codex', author_family:'openai', reviewer_family:'anthropic', contains_author_transcript:false };
  const pairs = [];
  for (let i=0; i<4; i++) {
    history(db,'claude',backendPass);
    history(db,'codex',backendPass);
    const id = db.prepare('SELECT id FROM tasks ORDER BY rowid DESC LIMIT 1').get().id;
    history(db,'codex',backendPass);
    const child = db.prepare('SELECT id FROM tasks ORDER BY rowid DESC LIMIT 1').get().id;
    db.prepare('UPDATE tasks SET parent_id=? WHERE id=?').run(id,child);
    const head = 'a'.repeat(40), base = 'b'.repeat(40);
    save(id,{...reviewed, team:{base_sha:base}, task_id:id, base_sha:base, head_sha:head,
      recommendation:'BLOCK', revision_task_id:child, review_text:'BLOCK\nPRIVATE_HISTORY'});
    const previous={task_id:id,head_sha:head,base_sha:base};
    save(child,{previous,review_status:'in_progress'});
    pairs.push([child,{...reviewed,previous,task_id:child,head_sha:'c'.repeat(40),base_sha:base,recommendation:'PASS'}]);
  }
  assert.equal(selectEngine(db,backend).routing.ci_adjustment,0);
  for (const [child,receipt] of pairs) {
    assert.equal(selectEngine(db,backend).agent.id,'codex');
    save(child,receipt);
  }
  const next=selectEngine(db,backend);
  assert.equal(next.agent.id,'claude');
  assert.equal(next.routing.domain_override.reworked,4);
  assert.doesNotMatch(JSON.stringify(next.routing),/PRIVATE_HISTORY|SQLite/);
  assert.equal(selectEngine(db,{...backend,member:'codex'}).agent.id,'codex');
  const [id,report]=pairs[0];
  save(id,{...report,previous:{...report.previous,head_sha:'d'.repeat(40)}});
  assert.equal(selectEngine(db,backend).agent.id,'codex');
  db.prepare('DELETE FROM kv WHERE key=?').run('delegate:' + id);
  assert.equal(selectEngine(db,backend).routing.ci_adjustment,0);
});
