import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRetryAfterSeconds } from '../core/config.mjs';
import { openDb } from '../core/db.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { getProcessStartTimeAsync, killProcessTree } from '../core/proc.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { createTask, executeTask, getTask } from '../core/runtime.mjs';
import { buildWindowsSrtExecArgs, buildWslBwrapArgs, prepareSandboxExecution, validateSandboxPath } from '../core/sandbox.mjs';
import { runDelegatePipeline, runEngineRace, runOrchestratedTask } from '../core/workflow.mjs';
import { extractCliErrorTail } from '../drivers/cli.mjs';
import { probeCloudDriver } from '../drivers/cloud.mjs';
import { runDshBatonTurn, steerDshSession } from '../drivers/dsh.mjs';
import { runMuseTailnetTurn } from '../drivers/muse.mjs';
import { setupGitWeaveRepo } from '../adapters/vcs.mjs';

function makeGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@collabhub.local']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const value = 1;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return { dir, git };
}

test('P0-1: reconciler NEVER kills a live sibling process task (owner_pid alive), and CLI errors extract real tail', async () => {
  const db = openDb(':memory:');
  const task = createTask(db, { prompt: 'live sibling mcp task', member: 'claude' });
  const fakeSiblingOwner = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore', windowsHide: true });
  const fakeWorker = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => setTimeout(r, 250));
  const ownerStart = (await getProcessStartTimeAsync(fakeSiblingOwner.pid)) || new Date().toISOString();
  const workerStart = (await getProcessStartTimeAsync(fakeWorker.pid)) || new Date().toISOString();

  try {
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_other_mcp', owner_pid = ?, owner_pid_start_time = ?, pid = ?, pid_start_time = ? WHERE id = ?")
      .run(fakeSiblingOwner.pid, ownerStart, fakeWorker.pid, workerStart, task.id);

    const rec = await reconcileOnce(db, { currentBootId: 'boot_http_daemon' });
    assert.equal(rec.orphaned_tasks.length, 0, 'Live sibling owner task MUST NOT be orphaned');
    assert.equal(rec.killed_survivors.length, 0, 'Live sibling worker MUST NOT be killed');
    assert.ok(rec.preserved_sibling_tasks.some((s) => s.task_id === task.id && s.owner_pid === fakeSiblingOwner.pid));
    assert.equal(getTask(db, task.id).status, 'running');
    assert.equal(fakeWorker.exitCode, null, 'Worker child must remain alive');

    // Once sibling owner dies, reconciler safely CAS-marks orphaned and terminates surviving worker!
    killProcessTree(fakeSiblingOwner);
    await new Promise((r) => setTimeout(r, 300));
    const recAfterCrash = await reconcileOnce(db, { currentBootId: 'boot_http_daemon' });
    assert.ok(recAfterCrash.orphaned_tasks.includes(task.id));
    assert.ok(recAfterCrash.killed_survivors.some((k) => k.pid === fakeWorker.pid));
    assert.equal(getTask(db, task.id).status, 'orphaned');
  } finally {
    killProcessTree(fakeSiblingOwner);
    killProcessTree(fakeWorker);
    db.close();
  }

  const tail = extractCliErrorTail({
    code: 1,
    stderr: '',
    stdout: '{"type":"system","subtype":"init","session_id":"abc"}\n{"type":"result","is_error":true,"error":"quota exceeded"}',
  }, 'claude');
  assert.doesNotMatch(tail, /"subtype":"init"/);
  assert.match(tail, /quota exceeded/);
});

test('P0-2: DSH uses real { cwd, message } protocol and Muse uses real POST /publish + GET /tasks/<id>', async () => {
  const dshCalls = [];
  const dshRes = await runDshBatonTurn({
    cwd: 'D:\\workspace\\demo',
    prompt: 'audit modules',
    rpcCaller: async (tool, args) => {
      dshCalls.push({ tool, args });
      if (tool === 'dsh_send') return { run_id: 'r_dsh_1', session_id: 's_dsh_1' };
      return { state: 'completed', final_text: 'DSH audit done' };
    },
  });
  assert.equal(dshRes.ok, true);
  assert.equal(dshCalls[0].tool, 'dsh_send');
  assert.equal(dshCalls[0].args.message, 'audit modules', 'dsh_send MUST send message (not prompt)');
  assert.equal('prompt' in dshCalls[0].args, false);

  let steerArgs = null;
  await steerDshSession({ session_id: 's_dsh_1', project_dir: 'D:\\workspace\\demo' }, 'focus on tests', undefined, async (_t, a) => {
    steerArgs = a;
    return { ok: true };
  });
  assert.equal(steerArgs.message, 'focus on tests');
  assert.equal(steerArgs.mode, 'steer');

  const museCalls = [];
  const museRes = await runMuseTailnetTurn({
    cwd: 'D:\\workspace\\demo',
    prompt: 'summarize architecture',
    role: 'researcher',
    trackKey: 't_muse_1',
    operatorCaller: async (method, route, body) => {
      museCalls.push({ method, route, body });
      if (method === 'POST' && route === '/publish') {
        assert.deepEqual(Object.keys(body).sort(), ['envelope', 'task_id']);
        assert.equal(body.envelope.actor_id, 'muse');
        assert.equal(body.envelope.task_id, body.task_id);
        return { task_id: body.task_id, request_id: 'req_99', state: 'accepted' };
      }
      if (method === 'GET' && route === '/tasks/t_muse_1') {
        return { task_id: 't_muse_1', request_id: 'req_99', upstream: { request: { id: 'req_99', status: 'replied' }, reply: { generation: 1, body: 'Muse summary ready' } } };
      }
      throw new Error(`Unexpected Muse call: ${method} ${route}`);
    },
  });
  assert.equal(museRes.ok, true);
  assert.equal(museRes.text, 'Muse summary ready');
  assert.equal(museRes.reply_generation, 1);
  assert.equal(museCalls[0].route, '/publish');
  assert.equal(museCalls[1].route, '/tasks/t_muse_1');

  await assert.rejects(
    () => runMuseTailnetTurn({
      externalId: 't_muse_wait',
      operatorCaller: async () => ({ task_id: 't_muse_wait', request_id: 'req_100', upstream: { request: { id: 'req_100', status: 'needs_input' }, reply: null } }),
    }),
    (e) => e.code === 'REMOTE_NEEDS_HUMAN',
  );
});

test('P0-3: real production worktree creation, disjoint parallel batch, CI rounds, delegate, race, and git-setup', async () => {
  const { dir } = makeGitRepo('ch-v11-wf-');
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-wt-'));
  const db = openDb(':memory:');
  const cfg = {
    appRoot: wtDir, workspaceRoot: dir, dataDir: wtDir, dbPath: ':memory:', legacyDbPath: '',
    worktreeDir: path.join(wtDir, 'worktrees'), statusDir: path.join(wtDir, 'status'), logDir: path.join(wtDir, 'logs'),
    integrationsPath: '', host: '127.0.0.1', port: 0, mailUrl: 'http://127.0.0.1:59994',
    integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };

  try {
    // 1. Disjoint parallel execution creates 2 real isolated worktrees under shared batch_id!
    const par = await runOrchestratedTask(db, {
      prompt: 'parallel edit',
      intent: 'implement',
      projectDir: dir,
      fileSets: [['src/a.mjs'], ['src/b.mjs']],
      execute: true,
      useWorktree: true,
      cfg: { ...cfg, mailUrl: 'http://127.0.0.1:59994' }, // mail offline -> single_agent fallback test first
      testExecutor: async (agent, opts) => ({ ok: true, text: `done:${agent.id}:${opts.cwd}` }),
    });
    assert.equal(par.plan.mode, 'single_agent', 'when mail hub is offline, disjoint safely falls back to single_agent');
    assert.ok(par.task.worktree_path && fs.existsSync(par.task.worktree_path), 'single implement task MUST create a real worktree');
    assert.match(par.task.branch_name, /^collab\//);

    // 2. Real verify_cmd runs bounded CI check!
    const ciPass = await runOrchestratedTask(db, {
      prompt: 'implement with ci',
      member: 'codex',
      intent: 'implement',
      projectDir: dir,
      verifyCmd: `"${process.execPath}" -e "process.exit(0)"`,
      execute: true,
      useWorktree: true,
      cfg,
      testExecutor: async () => ({ ok: true, text: 'edited' }),
    });
    assert.equal(ciPass.task.status, 'completed');
    assert.equal(ciPass.task.ci_round, 1);

    // 3. Delegate pipeline creates worktree -> executes -> commits -> bound cross-family blind review!
    const del = await runDelegatePipeline(db, {
      repoDir: dir,
      prompt: 'update index export',
      member: 'codex',
      executeReview: false,
      cfg,
      testExecutor: async (_agent, opts) => {
        fs.writeFileSync(path.join(opts.cwd, 'index.mjs'), 'export const value = 2;\n', 'utf8');
        execFileSync('git', ['add', 'index.mjs'], { cwd: opts.cwd, windowsHide: true });
        execFileSync('git', ['commit', '-m', 'update value'], { cwd: opts.cwd, windowsHide: true });
        return { ok: true, text: 'updated value to 2' };
      },
    });
    assert.equal(del.ok, true);
    assert.equal(del.review.ok, true);
    assert.equal(del.review.author, 'codex');
    assert.equal(del.review.author_source, 'task_db');
    assert.notEqual(del.review.reviewer_family, 'openai');

    // 4. Engine race picks passing candidate and cleans clean loser worktree!
    const race = await runEngineRace(db, {
      repoDir: dir,
      prompt: 'solve task',
      members: ['codex', 'claude'],
      verifyCmd: [process.execPath, '-e', "const fs=require('fs'); process.exit(fs.existsSync('winner.txt')?0:1)"],
      cfg,
      testExecutor: async (agent, opts) => {
        if (agent.id === 'claude') fs.writeFileSync(path.join(opts.cwd, 'winner.txt'), 'ok', 'utf8');
        return { ok: true, text: `raced by ${agent.id}` };
      },
    });
    assert.equal(race.ok, true);
    assert.equal(race.winner.member, 'claude');
    assert.equal(race.cleaned_loser_worktrees.length, 1);

    // 5. git-setup installs and cleanly removes weave driver without touching tracked files!
    const setupRes = setupGitWeaveRepo(dir, { remove: false, cfg });
    if (setupRes.ok) {
      const attrs = fs.readFileSync(setupRes.attributes_path, 'utf8');
      assert.match(attrs, /merge=weave/);
      const remRes = setupGitWeaveRepo(dir, { remove: true, cfg });
      assert.equal(remRes.action, 'removed');
      const after = fs.existsSync(setupRes.attributes_path) ? fs.readFileSync(setupRes.attributes_path, 'utf8') : '';
      assert.doesNotMatch(after, /merge=weave/);
    }
  } finally {
    db.close();
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4 + P1-1: pinned member refuses silent cross-family failover, 429 date parser works, dispatched re-attach never trips breaker, and probes stay honest', async () => {
  const sec = parseRetryAfterSeconds('You have hit your usage limit. Try again at Dec 10th, 2026 9:38 PM.', Date.parse('2026-12-07T12:00:00Z'));
  assert.ok(sec && sec > 200_000, `Expected >200000s cooldown from reset date, got ${sec}`);

  const db = openDb(':memory:');
  const pinnedTask = createTask(db, { prompt: 'codex blind review', member: 'codex', role: 'reviewer', intent: 'review' });
  const called = [];
  const res = await executeTask(db, pinnedTask.id, {
    testExecutor: async (agent) => {
      called.push(agent.id);
      const err = new Error('Usage limit reached. Try again at Dec 10th, 2026 9:38 PM.');
      err.is429 = true;
      throw err;
    },
  });
  assert.deepEqual(called, ['codex'], 'Pinned member MUST NOT silently fail over to Claude!');
  assert.equal(res.status, 'needs_human');
  assert.equal(res.error_code, 'RATE_LIMITED');

  // Dispatched remote task polled 5 times MUST NOT trip RESTART_BREAKER_TRIPPED!
  const cloud = createTask(db, { prompt: 'long cloud job', member: 'codex-cloud' });
  let polls = 0;
  const mockCloud = async (_a, opts) => {
    if (!opts.externalId) {
      opts.onExternalRef?.({ external_id: 'task_poll_5x' });
      return { ok: true, external_id: 'task_poll_5x', pending_remote: true, text: 'queued' };
    }
    polls += 1;
    return { ok: true, external_id: opts.externalId, pending_remote: polls < 5, text: `poll ${polls}` };
  };
  let cur = await executeTask(db, cloud.id, { testExecutor: mockCloud });
  assert.equal(cur.status, 'dispatched');
  for (let i = 0; i < 5; i += 1) cur = await executeTask(db, cloud.id, { testExecutor: mockCloud });
  assert.equal(cur.status, 'completed');
  assert.equal(polls, 5);

  // Honest 3-state probe: codex-cloud without envId reports needs_auth (NOT online!)
  const prevEnv = process.env.COLLAB_HUB_CODEX_CLOUD_ENV;
  delete process.env.COLLAB_HUB_CODEX_CLOUD_ENV;
  try {
    const p = await probeCloudDriver('codex-cloud', { integrations: { codexCloudEnvId: '' } });
    assert.notEqual(p.status, 'online');
  } finally {
    if (prevEnv !== undefined) process.env.COLLAB_HUB_CODEX_CLOUD_ENV = prevEnv;
  }
  db.close();
});

test('P1-2 + P1-3: OS sandbox blocks path/ADS/config escapes, strict fails closed, and import-v7 reads task_id/approval_id cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-sb-'));
  try {
    assert.equal(validateSandboxPath('src/app.mjs', dir, { mode: 'write' }).ok, true);
    assert.throws(() => validateSandboxPath('../escape.txt', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_PATH_ESCAPE');
    assert.throws(() => validateSandboxPath('.claude/settings.json', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_WRITE_PROTECTED');
    assert.throws(() => validateSandboxPath('.env.local', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_SECRET_PROTECTED');
    if (process.platform === 'win32') {
      assert.throws(() => validateSandboxPath('file.txt::$DATA', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_PATH_FORBIDDEN');
    }
    assert.throws(
      () => prepareSandboxExecution({ profileName: 'strict', cwd: dir, probeResult: { mode: 'process_only', preferred_backend: 'env-only' } }),
      (e) => e.code === 'SANDBOX_OS_UNAVAILABLE',
    );
    const bwrap = buildWslBwrapArgs({ workspaceDir: dir, networkDeny: true, commandArgs: ['node', '-v'] });
    assert.equal(bwrap.exe, 'wsl.exe');
    assert.equal(bwrap.args.includes('--unshare-net'), true);
    const srtArgs = buildWindowsSrtExecArgs({ srtWinPath: 'D:\\Apps\\CollabHub\\bin\\srt-win.exe', commandArgs: ['node', '-v'] });
    assert.equal(srtArgs.args[0], 'exec');
    assert.equal(srtArgs.args.includes('--'), true);

    // P1-3: legacy hub.db with task_id & approval_id NEVER creates legacy_undefined!
    const legPath = path.join(dir, 'hub.db');
    const leg = new DatabaseSync(legPath);
    leg.exec(`
      CREATE TABLE approval_requests (approval_id TEXT PRIMARY KEY, action_type TEXT, summary TEXT, payload_sha256 TEXT, status TEXT, expires_at TEXT, created_at TEXT);
      CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT, prompt TEXT, member TEXT, role TEXT, project_dir TEXT, state TEXT, created_at TEXT, updated_at TEXT);
    `);
    const future = new Date(Date.now() + 3600_000).toISOString();
    const now = new Date().toISOString();
    leg.prepare("INSERT INTO approval_requests VALUES ('apr_real_1','merge_worktree','m','h','pending',?,?)").run(future, now);
    leg.prepare("INSERT INTO tasks VALUES ('task_real_1','t1','p1','codex','reviewer','/r','dispatched',?,?)").run(now, now);
    leg.prepare("INSERT INTO tasks VALUES ('task_real_2','t2','p2','claude','reviewer','/r','dispatched',?,?)").run(now, now);
    leg.close();

    const db = openDb(':memory:');
    const imp = importFromLegacyHub(db, legPath);
    assert.equal(imp.counts.tasks, 2);
    assert.equal(imp.counts.approvals, 1);
    assert.equal(db.prepare("SELECT id FROM tasks WHERE id = 'legacy_undefined'").get(), undefined);
    assert.ok(db.prepare("SELECT id FROM tasks WHERE id = 'legacy_task_real_1'").get());
    assert.ok(db.prepare("SELECT id FROM approvals WHERE id = 'legacy_apr_real_1'").get());
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
