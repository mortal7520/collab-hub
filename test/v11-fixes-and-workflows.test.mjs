import { execFileSync, spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRetryAfterSeconds } from '../core/config.mjs';
import { delegate } from '../core/goal.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { openDb, setCooldown } from '../core/db.mjs';
import { requireApproval } from '../core/gates.mjs';
import { importFromLegacyHub } from '../core/import-v7.mjs';
import { getProcessStartTimeAsync, killProcessTree } from '../core/proc.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { createTask, executeTask, getTask } from '../core/runtime.mjs';
import { buildNativeBwrapArgs, buildWindowsSrtExecArgs, buildWslBwrapArgs, pickSrtEnvOverlay, prepareSandboxExecution, validateSandboxPath } from '../core/sandbox.mjs';
import { resumeOrchestratedTask, runDelegatePipeline, runEngineRace, runOrchestratedTask } from '../core/workflow.mjs';
import { applyOsSandboxWrapper, extractCliErrorTail, runGeminiCliTurn } from '../drivers/cli.mjs';
import { probeCloudDriver, runCodexCloudTurn, runJulesCliTurn } from '../drivers/cloud.mjs';
import { runDshBatonTurn, steerDshSession } from '../drivers/dsh.mjs';
import { steerEngine } from '../drivers/index.mjs';
import { runMuseTailnetTurn } from '../drivers/muse.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { createWorktree, removeWorktree, setupGitWeaveRepo } from '../adapters/vcs.mjs';
import { runHostHook } from '../surface/hooks.mjs';
import { createHttpServer } from '../surface/http.mjs';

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
  const demoDir = path.join(os.tmpdir(), 'demo-repo');
  const dshCalls = [];
  const dshRes = await runDshBatonTurn({
    cwd: demoDir,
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
  await steerDshSession({ session_id: 's_dsh_1', project_dir: demoDir }, 'focus on tests', undefined, async (_t, a) => {
    steerArgs = a;
    return { ok: true };
  });
  assert.equal(steerArgs.message, 'focus on tests');
  assert.equal(steerArgs.mode, 'steer');

  const museCalls = [];
  const museRes = await runMuseTailnetTurn({
    cwd: demoDir,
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

test('Delegate distinguishes a completed review from a verdict, a pending turn, or failure', async () => {
  const { dir } = makeGitRepo('ch-reviews-');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-review-wt-'));
  const db = openDb(':memory:');
  try {
    const cfg = { appRoot: root, dataDir: root, worktreeDir: path.join(root, 'wt'), mailUrl: 'http://127.0.0.1:1' };
    const run = (review, reviewerMember = 'claude') => runDelegatePipeline(db, {
      repoDir: dir, member: 'codex', prompt: 'change index', reviewerMember, executeReview: true, cfg,
      testExecutor: async (_agent, opts) => {
        if (opts.intent === 'review') return review;
        fs.writeFileSync(path.join(opts.cwd, 'index.mjs'), 'export const changed = 1;\n');
        return { ok: true, text: 'done' };
      },
    });
    const executed = await run({ ok: true, text: 'REJECT: unresolved findings' });
    assert.equal(executed.ok, true);
    assert.equal(executed.review_status, 'executed');
    assert.equal(executed.merge_status, 'unverified');
    assert.equal(executed.merge_ready, false);
    const pending = await run({ ok: true, pending_remote: true, external_id: 'pending-1', text: 'submitted' });
    assert.equal(pending.ok, false);
    assert.equal(pending.review_status, 'pending');
    assert.equal(pending.review.executed, false);
    assert.equal(pending.merge_ready, false);
    const failed = await run(null, 'codex');
    assert.equal(failed.ok, false);
    assert.equal(failed.implementation_completed, true);
    assert.equal(failed.review_status, 'failed');
    assert.equal(failed.review.error_code, 'SAME_FAMILY_REVIEW_FORBIDDEN');
    assert.equal(failed.merge_ready, false);
    const empty = await run({ ok: true, text: '' });
    assert.equal(empty.review_status, 'failed');
    assert.equal(empty.review.error_code, 'REVIEW_INCOMPLETE');
    const dry = await run({ ok: true, dry_run: true, text: 'only a handoff packet' });
    assert.equal(dry.review_status, 'failed');
    assert.equal(dry.merge_ready, false);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3: real production worktree creation, disjoint parallel batch, CI rounds, delegate, race, and git-setup', async () => {
  const { dir, git } = makeGitRepo('ch-v11-wf-');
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
    assert.equal(del.implementation_completed, true);
    assert.equal(del.review_status, 'prepared');
    assert.equal(del.merge_ready, false);
    assert.equal(del.merge_status, 'blocked');
    assert.equal(del.review.base_sha, git(['rev-parse', 'HEAD']).trim());
    assert.equal(del.review.head_sha, git(['rev-parse', del.task.branch_name]).trim());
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
  const cloud = createTask(db, { prompt: 'long cloud review', member: 'codex-cloud', intent: 'review' });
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
    const srtArgs = buildWindowsSrtExecArgs({
      srtWinPath: path.join(dir, 'srt-win.exe'),
      writeRoots: [dir],
      envOverlay: { TEMP: dir },
      commandArgs: ['node', '-v'],
    });
    assert.equal(srtArgs.args[0], 'exec');
    assert.equal(srtArgs.args.includes('--write-restricted-token'), true);
    assert.equal(srtArgs.args.includes('--write-root'), true);
    assert.equal(srtArgs.args.includes('--env'), true);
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

async function startMockMailServer({ conflictPaths = [] } = {}) {
  const calls = [];
  let activeConflicts = [...conflictPaths];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      calls.push(msg);
      let result = {};
      if (msg.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
      else if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (name === 'file_reservation_paths') {
          const paths = args.paths || [];
          const hits = paths.filter((p) => activeConflicts.includes(p));
          const granted = paths.filter((p) => !activeConflicts.includes(p));
          const payload = { granted, conflicts: hits.map((p) => ({ path: p, holder: 'OtherAgent' })) };
          result = { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        } else {
          result = { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mock_mail_sid' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}`, calls, setConflictPaths: (next) => { activeConflicts = [...next]; } };
}

test('Review fixes #1, #6, #20: HTTP POST /api/runs creates real worktree + CI R1, resume runs persisted CI R2, and malformed cookies never throw', async () => {
  const { dir } = makeGitRepo('ch-v11-http-');
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-http-wt-'));
  const db = openDb(':memory:');
  const cfg = {
    appRoot: wtDir, workspaceRoot: dir, dataDir: wtDir, dbPath: ':memory:', legacyDbPath: '',
    worktreeDir: path.join(wtDir, 'worktrees'), statusDir: path.join(wtDir, 'status'), logDir: path.join(wtDir, 'logs'),
    integrationsPath: '', host: '127.0.0.1', port: 0, mailUrl: 'http://127.0.0.1:59994',
    integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };
  let turnCount = 0;
  const { server } = createHttpServer(db, cfg, {
    startLoop: false,
    testExecutor: async (_agent, opts) => {
      turnCount += 1;
      if (turnCount >= 2) fs.writeFileSync(path.join(opts.cwd, 'fixed.flag'), 'yes', 'utf8');
      return { ok: true, text: `turn ${turnCount}` };
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const waitForStatus = async (taskId, wanted) => {
    for (let i = 0; i < 60; i += 1) {
      const t = getTask(db, taskId);
      if (wanted.includes(t?.status)) return t;
      await new Promise((r) => setTimeout(r, 50));
    }
    return getTask(db, taskId);
  };

  try {
    // Minor #20: malformed cookie must not throw URIError
    const badCookieRes = await fetch(`${base}/api/status`, { headers: { Cookie: 'ch_human_session=%E0%A4%A' } });
    assert.equal(badCookieRes.status, 200);

    // Critical #1: POST /api/runs with execute=true creates real worktree and runs verify_cmd CI Round 1
    const verifyCmd = [process.execPath, '-e', "const fs=require('fs'); process.exit(fs.existsSync('fixed.flag')?0:1)"];
    const r1 = await fetch(`${base}/api/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'http worktree + ci', member: 'codex', intent: 'implement', project_dir: dir, verify_cmd: verifyCmd, execute: true }),
    });
    assert.equal(r1.status, 201);
    const created = await r1.json();
    const afterR1 = await waitForStatus(created.task.id, ['ci_failed', 'completed', 'failed']);
    assert.equal(afterR1.status, 'ci_failed');
    assert.equal(afterR1.ci_round, 1);
    assert.ok(afterR1.worktree_path && fs.existsSync(afterR1.worktree_path), 'HTTP POST /api/runs MUST allocate a real worktree');
    assert.deepEqual(afterR1.constraints.verify_cmd, verifyCmd);

    // Important #6: POST /api/runs/:id/resume restores persisted verify_cmd and executes CI Round 2
    const r2 = await fetch(`${base}/api/runs/${created.task.id}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allow_failover: true }),
    });
    assert.equal(r2.status, 200);
    const afterR2 = await waitForStatus(created.task.id, ['completed', 'needs_human', 'failed']);
    assert.equal(afterR2.status, 'completed');
    assert.equal(afterR2.ci_round, 2);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Review fixes #2, #5, #9, #19: reconciler CAS guard, remote poll step sync/failure, non-stranding errors, and resuming failed tasks', async () => {
  const db = openDb(':memory:');
  try {
    // Critical #2: CAS prevents overwriting a task that completed while isAlive was running
    const raceTask = createTask(db, { prompt: 'cas race', member: 'claude' });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old', owner_pid = 999991, pid = 999992 WHERE id = ?").run(raceTask.id);
    const recCas = await reconcileOnce(db, {
      currentBootId: 'boot_new',
      isAlive: async (pid) => {
        if (pid === 999992) {
          db.prepare("UPDATE tasks SET status = 'completed', pid = NULL WHERE id = ?").run(raceTask.id);
        }
        return pid === 999992;
      },
    });
    assert.equal(recCas.orphaned_tasks.length, 0);
    assert.equal(recCas.killed_survivors.length, 0);
    assert.equal(getTask(db, raceTask.id).status, 'completed');

    // Important #9: synchronous codync and pre-dispatch remote tasks without external_id ARE orphaned (never stuck forever)
    const codyncTask = createTask(db, { prompt: 'codync crash', member: 'codync' });
    const dshPreDispatch = createTask(db, { prompt: 'dsh pre-dispatch crash', member: 'dsh' });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old', external_id = NULL WHERE id IN (?, ?)").run(codyncTask.id, dshPreDispatch.id);
    const recPre = await reconcileOnce(db, { currentBootId: 'boot_new' });
    assert.ok(recPre.orphaned_tasks.includes(codyncTask.id));
    assert.ok(recPre.orphaned_tasks.includes(dshPreDispatch.id));

    // Important #9: pollOneDispatchedTask syncs steps on completion AND transitions terminal remote failures to failed
    const okRemote = createTask(db, { prompt: 'remote ok', member: 'muse', intent: 'research' });
    const failRemote = createTask(db, { prompt: 'remote fail', member: 'muse', intent: 'research' });
    await executeTask(db, okRemote.id, {
      testExecutor: async (_a, opts) => { opts.onExternalRef?.({ external_id: 'm_ok_1' }); return { ok: true, external_id: 'm_ok_1', pending_remote: true, text: 'queued' }; },
    });
    await executeTask(db, failRemote.id, {
      testExecutor: async (_a, opts) => { opts.onExternalRef?.({ external_id: 'm_fail_1' }); return { ok: true, external_id: 'm_fail_1', pending_remote: true, text: 'queued' }; },
    });
    const recPoll = await reconcileOnce(db, {
      pollRemote: true,
      testExecutor: async (_a, opts) => {
        if (opts.externalId === 'm_ok_1') return { ok: true, external_id: 'm_ok_1', pending_remote: false, text: 'remote done' };
        const err = new Error('Muse task failed');
        err.code = 'MUSE_TASK_FAILED';
        throw err;
      },
    });
    assert.equal(recPoll.polled_remote_tasks.length, 2);
    const okAfter = getTask(db, okRemote.id);
    const failAfter = getTask(db, failRemote.id);
    assert.equal(okAfter.status, 'completed');
    assert.equal(okAfter.steps[0].status, 'completed');
    assert.equal(failAfter.status, 'failed');
    assert.equal(failAfter.steps[0].status, 'failed');

    // Minor #19: failed task can be resumed cleanly without TASK_STATE_CONFLICT
    const resumedFailed = await executeTask(db, failRemote.id, {
      testExecutor: async () => ({ ok: true, pending_remote: false, text: 'recovered' }),
    });
    assert.equal(resumedFailed.status, 'completed');

    // Critical #5: selectEngine throw inside executeTask NEVER strands task in running
    const cdTask = createTask(db, { prompt: 'cooldown test', member: 'codex' });
    setCooldown(db, 'codex', 600, 'test cooldown');
    const afterCd = await executeTask(db, cdTask.id, { testExecutor: async () => ({ ok: true, text: 'never' }) });
    assert.equal(afterCd.status, 'needs_human');
    assert.equal(afterCd.error_code, 'ENGINE_UNAVAILABLE');

    // Critical #5: ENOENT verify_cmd NEVER strands task in running
    const badVerify = await runOrchestratedTask(db, {
      prompt: 'bad verify', member: 'claude', intent: 'review', useWorktree: false,
      verifyCmd: 'definitely_nonexistent_collabhub_bin_xyz_999', execute: true,
      testExecutor: async () => ({ ok: true, text: 'ran' }),
    });
    assert.equal(badVerify.task.status, 'ci_failed');
    assert.equal(badVerify.task.ci_round, 1);
  } finally {
    db.close();
  }
});

test('Review fixes #3, #7, #8, #10, #11, #12, #17, #18, #20: sandbox bypasses, mock mail leases, DSH/Jules/steer/race/vcs/review/CLI flags', async () => {
  const { dir } = makeGitRepo('ch-v11-fix-');
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-fix-wt-'));
  const db = openDb(':memory:');
  const mailOk = await startMockMailServer();
  const mailConflict = await startMockMailServer({ conflictPaths: ['src/a.mjs'] });
  const baseCfg = {
    appRoot: wtDir, workspaceRoot: dir, dataDir: wtDir, dbPath: ':memory:', legacyDbPath: '',
    worktreeDir: path.join(wtDir, 'worktrees'), statusDir: path.join(wtDir, 'status'), logDir: path.join(wtDir, 'logs'),
    integrationsPath: '', host: '127.0.0.1', port: 0, mailUrl: mailOk.url,
    integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };

  try {
    // Critical #3: Windows case-insensitive protected prefixes, leading colon ADS, drive-relative, read-secret blocking
    assert.throws(() => validateSandboxPath('.env', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_SECRET_PROTECTED');
    assert.throws(() => validateSandboxPath('data/runtime.json', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_SECRET_PROTECTED');
    if (process.platform === 'win32') {
      assert.throws(() => validateSandboxPath('.CLAUDE/settings.json', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_WRITE_PROTECTED');
      assert.throws(() => validateSandboxPath('.Git/Hooks/pre-commit', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_WRITE_PROTECTED');
      assert.throws(() => validateSandboxPath(':stream', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_PATH_FORBIDDEN');
      assert.throws(() => validateSandboxPath('C:relative.txt', dir, { mode: 'read' }), (e) => e.code === 'SANDBOX_PATH_FORBIDDEN');
    }

    // Critical #3: runGeminiCliTurn uses buildIsolatedEnv (no cross-vendor key leak)
    const prevAnth = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'secret-test-key-must-not-leak';
    try {
      let seenEnv = null;
      await runGeminiCliTurn({
        cwd: dir, prompt: 'review', cfg: baseCfg,
        execRunner: async (_e, _a, opts) => { seenEnv = opts.env; return { code: 0, stdout: '{"response":"ok"}', stderr: '' }; },
      });
      assert.equal(seenEnv.ANTHROPIC_API_KEY, undefined);
      assert.ok(seenEnv.TEMP && seenEnv.TEMP.includes('turn-'));
    } finally {
      if (prevAnth === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnth;
    }

    // Important #7 + Minor #21: real disjoint parallel 2-worktree execution with mock mail server (granted + released)
    const parOk = await runOrchestratedTask(db, {
      prompt: 'disjoint parallel', intent: 'implement', projectDir: dir,
      fileSets: [['src/a.mjs'], ['src/b.mjs']], execute: true, useWorktree: true, cfg: baseCfg,
      testExecutor: async (agent, opts) => ({ ok: true, text: `${agent.id}:${opts.cwd}` }),
    });
    assert.equal(parOk.plan.mode, 'parallel_disjoint');
    assert.equal(parOk.tasks.length, 2);
    assert.ok(parOk.tasks.every((t) => t.status === 'completed' && t.lease_acquired && fs.existsSync(t.worktree_path)));
    assert.notEqual(parOk.tasks[0].worktree_path, parOk.tasks[1].worktree_path);
    const mailToolNames = mailOk.calls.filter((c) => c.method === 'tools/call').map((c) => c.params.name);
    assert.ok(mailToolNames.includes('register_agent'));
    assert.ok(mailToolNames.includes('file_reservation_paths'));
    assert.ok(mailToolNames.includes('release_file_reservations'));

    // Important #7: mail conflict blocks contended worker with MAIL_LEASE_CONFLICT
    const parConf = await runOrchestratedTask(db, {
      prompt: 'conflicted parallel', intent: 'implement', projectDir: dir,
      fileSets: [['src/a.mjs'], ['src/b.mjs']], execute: true, useWorktree: true, cfg: { ...baseCfg, mailUrl: mailConflict.url },
      testExecutor: async () => ({ ok: true, text: 'done' }),
    });
    const blocked = parConf.tasks.find((t) => t.error_code === 'MAIL_LEASE_CONFLICT');
    assert.ok(blocked && blocked.status === 'needs_human', 'Contended file_set worker MUST pause with MAIL_LEASE_CONFLICT');

    // Important #8: DSH wait deadline returns pending_remote: true (dispatched) instead of throwing
    const dshWait = await runDshBatonTurn({
      cwd: dir, prompt: 'long dsh', stepMs: 60, pollDelayMs: 25,
      rpcCaller: async (tool) => (tool === 'dsh_send' ? { run_id: 'r_long', session_id: 's_long' } : { state: 'running' }),
    });
    assert.equal(dshWait.ok, true);
    assert.equal(dshWait.pending_remote, true);
    assert.equal(dshWait.external_id, 'r_long');

    // Important #10: Jules missing externalId stays pending_remote (never matches unrelated FAILED/COMPLETED rows)
    const julesMissing = await runJulesCliTurn({
      cwd: dir, externalId: 'sess_target_99', pollOnly: true,
      execRunner: async () => ({ code: 0, stdout: 'sess_other_1 COMPLETED\nsess_other_2 FAILED\n', stderr: '' }),
    });
    assert.equal(julesMissing.pending_remote, true);

    // Important #11: steerEngine preserves review intent (never escalates to implement)
    const revTask = createTask(db, { prompt: 'audit', member: 'claude', role: 'reviewer', intent: 'review', projectDir: dir });
    db.prepare("UPDATE tasks SET session_id = 'sess_rev_1' WHERE id = ?").run(revTask.id);
    let steeredIntent = null;
    await steerEngine(db, getTask(db, revTask.id), 'check error handling', baseCfg, {
      testExecutor: async (_a, opts) => { steeredIntent = opts.intent; return { ok: true, text: 'ok' }; },
    });
    assert.equal(steeredIntent, 'review');

    // Important #12: runEngineRace tolerates one racer throwing and still cleans up losers
    const raceThrow = await runEngineRace(db, {
      repoDir: dir, prompt: 'race with crash', members: ['codex', 'claude'], cfg: baseCfg,
      testExecutor: async (agent) => {
        if (agent.id === 'codex') throw new Error('codex boom');
        return { ok: true, text: 'claude won' };
      },
    });
    assert.equal(raceThrow.ok, true);
    assert.equal(raceThrow.winner.member, 'claude');
    assert.equal(raceThrow.cleaned_loser_worktrees.length, 1);

    // Dirty deletion stops first. Exercise the separate branch guard with a clean fixture below.
    const dirtyWt = createWorktree(dir, { taskId: 't_dirty_preval', member: 'codex', cfg: baseCfg });
    fs.writeFileSync(path.join(dirtyWt.worktree_path, 'dirty.txt'), 'uncommitted', 'utf8');
    const dirtyAprId = 'legacy_dirty';
    try {
      requireApproval(db, 'delete_dirty_worktree', {
        targetId: dirtyWt.worktree_path, summary: 'dirty',
        payload: { repo_dir: path.resolve(dir), worktree_path: path.resolve(dirtyWt.worktree_path) },
      });
    } catch (e) {
      assert.equal(e.code,'DELIVERY_NOT_AUTHORIZED');
      assert.equal(e.approval_id,undefined);
      db.prepare(`INSERT INTO approvals(id,action,payload_sha256,status,expires_at,created_at)
        SELECT ?, 'delete_dirty_worktree',json_extract(detail_json,'$.payload_sha256'),
        'blocked','2999-01-01','2020-01-01' FROM audit WHERE id=? AND action='delivery.blocked'`)
        .run(dirtyAprId,e.audit_id);
    }
    for (const branchApprovalId of [null, 'apr_nonexistent']) {
      assert.throws(() => removeWorktree(db, { repoDir: dir, worktreePath: dirtyWt.worktree_path,
        branchName: dirtyWt.branch_name, deleteBranch: true, approvalId: dirtyAprId, branchApprovalId }),
      { code: 'APPROVAL_NOT_APPROVED' });
    }
    assert.ok(fs.existsSync(path.join(dirtyWt.worktree_path, 'dirty.txt')));
    const record = db.prepare('SELECT status,consumed_at FROM approvals WHERE id=?').get(dirtyAprId);
    assert.equal(record.status, 'blocked');
    assert.equal(record.consumed_at, null);
    const clean = createWorktree(dir, { taskId: 't_clean_guard', member: 'codex', cfg: baseCfg });
    for (const [branchApprovalId, code] of [[null, 'DELIVERY_NOT_AUTHORIZED'], ['apr_nonexistent', 'APPROVAL_NOT_FOUND'],
      [dirtyAprId, 'APPROVAL_PAYLOAD_MISMATCH']]) {
      assert.throws(() => removeWorktree(db, { repoDir: dir, worktreePath: clean.worktree_path,
        branchName: clean.branch_name, deleteBranch: true, branchApprovalId }), { code });
    }
    assert.ok(fs.existsSync(clean.worktree_path));
    assert.equal(db.prepare("SELECT count(*) n FROM approvals WHERE action LIKE 'delete_%' AND consumed_at IS NOT NULL").get().n, 0);

    // Minor #18: explicit reviewerMember on cooldown is rejected by runBlindReview
    setCooldown(db, 'claude', 600, 'test review cooldown');
    const hostKeys = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CODEX_CI', 'GEMINI_CLI', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'ANTIGRAVITY_AGENT', 'AGY_SESSION_ID'];
    const savedHostEnv = Object.fromEntries(hostKeys.map((k) => [k, process.env[k]]));
    for (const k of hostKeys) delete process.env[k];
    try {
      await assert.rejects(
        () => runBlindReview(db, { repoDir: dir, workingTree: true, authorMember: 'codex', reviewerMember: 'claude', execute: false, cfg: baseCfg }),
        (e) => e.code === 'ENGINE_UNAVAILABLE',
      );
    } finally {
      for (const k of hostKeys) {
        if (savedHostEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedHostEnv[k];
      }
    }

    // Minor #20: CLI boolean flag --remove does not swallow positional repo path
    const cliOut = execFileSync(process.execPath, [path.resolve('bin/collab-hub.mjs'), 'git-setup', '--remove', dir], {
      cwd: path.resolve('.'), encoding: 'utf8', windowsHide: true,
    });
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.action, 'removed');
    assert.equal(parsedCli.repo_dir, path.resolve(dir));
  } finally {
    await new Promise((r) => mailOk.server.close(r));
    await new Promise((r) => mailConflict.server.close(r));
    db.close();
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Pass-2 re-review fixes: native Linux bwrap, Windows srt-win env/write-roots, resume lease+worktree enforcement, partial lease release, and failed finished_at reset', async () => {
  const { dir } = makeGitRepo('ch-v11-p2-');
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-p2-wt-'));
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v11-p2-tmp-'));
  const db = openDb(':memory:');
  const mail = await startMockMailServer({ conflictPaths: ['src/a.mjs'] });
  const cfg = {
    appRoot: wtDir, workspaceRoot: dir, dataDir: wtDir, dbPath: ':memory:', legacyDbPath: '',
    worktreeDir: path.join(wtDir, 'worktrees'), statusDir: path.join(wtDir, 'status'), logDir: path.join(wtDir, 'logs'),
    integrationsPath: '', host: '127.0.0.1', port: 0, mailUrl: mail.url,
    integrations: { nodeExe: process.execPath, cliSessionProviders: {} },
  };

  try {
    // 1. Linux native bwrap spawns 'bwrap' (NEVER 'wsl.exe') and binds scratchDir
    const linuxWrapped = applyOsSandboxWrapper('/usr/bin/node', ['-v'], {
      sandboxProfile: 'strict', cwd: dir, scratchDir, env: { TEMP: scratchDir }, cfg,
      probeResult: { mode: 'os_enforced', preferred_backend: 'bwrap', windows_srt: {}, wsl: { bwrap: true } },
    });
    assert.equal(linuxWrapped.exe, 'bwrap');
    assert.equal(linuxWrapped.args.includes('--unshare-net'), true);
    assert.equal(linuxWrapped.args.includes(path.resolve(scratchDir)), true);
    const nativeDirect = buildNativeBwrapArgs({ workspaceDir: dir, scratchDir, networkDeny: true, commandArgs: ['node', '-v'] });
    assert.equal(nativeDirect.exe, 'bwrap');

    // 2. Windows srt-win forwards safe proxy/CA/config/TEMP vars via --env (excluding API secrets) and includes --write-root + --held-by
    const overlay = pickSrtEnvOverlay({
      HTTP_PROXY: 'http://127.0.0.1:7890', SSL_CERT_FILE: '/ca.pem', CODEX_HOME: '/codex',
      ANTHROPIC_API_KEY: 'sk-ant-secret', OPENAI_API_KEY: 'sk-openai-secret', TEMP: scratchDir,
    });
    assert.equal(overlay.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(overlay.CODEX_HOME, '/codex');
    assert.equal(overlay.ANTHROPIC_API_KEY, undefined);
    assert.equal(overlay.OPENAI_API_KEY, undefined);

    const winWrapped = applyOsSandboxWrapper('node.exe', ['-v'], {
      sandboxProfile: 'strict', cwd: dir, scratchDir,
      env: { HTTP_PROXY: 'http://127.0.0.1:7890', CODEX_HOME: dir, ANTHROPIC_API_KEY: 'secret', TEMP: scratchDir },
      cfg, skipAclGrant: true,
      probeResult: { mode: 'os_enforced', preferred_backend: 'srt-win', windows_srt: { srt_win: path.join(dir, 'srt-win.exe'), sandbox_sid: 'S-1-5-21-1-2-3-1006' } },
    });
    assert.equal(winWrapped.exe, path.join(dir, 'srt-win.exe'));
    assert.equal(winWrapped.args.includes('--write-restricted-token'), true);
    assert.equal(winWrapped.args.includes('--held-by'), true);
    assert.equal(winWrapped.args.includes('--write-root'), true);
    assert.ok(winWrapped.args.some((a) => a === 'HTTP_PROXY=http://127.0.0.1:7890'));
    assert.ok(winWrapped.args.every((a) => !a.includes('ANTHROPIC_API_KEY')));

    // 3. Partial mail-lease conflict still releases granted paths in finally, AND resume enforces Law #2 + allocates worktree!
    const blockedRun = await runOrchestratedTask(db, {
      prompt: 'partial conflict task', member: 'codex', intent: 'implement', projectDir: dir,
      fileSets: [['src/a.mjs', 'src/b.mjs']], execute: true, useWorktree: true, cfg,
      testExecutor: async () => ({ ok: true, text: 'must not run while conflicted' }),
    });
    assert.equal(blockedRun.task.status, 'needs_human');
    assert.equal(blockedRun.task.error_code, 'MAIL_LEASE_CONFLICT');
    assert.equal(blockedRun.task.worktree_path, null);
    assert.ok(mail.calls.some((c) => c.method === 'tools/call' && c.params?.name === 'release_file_reservations'), 'Partially granted lease MUST be released in finally');

    // Resuming while conflict STILL active MUST stay blocked (never run in main project_dir!)
    let ranDuringConflict = false;
    const stillBlocked = await resumeOrchestratedTask(db, blockedRun.task.id, {
      cfg, testExecutor: async () => { ranDuringConflict = true; return { ok: true, text: 'bad' }; },
    });
    assert.equal(ranDuringConflict, false);
    assert.equal(stillBlocked.status, 'needs_human');
    assert.equal(stillBlocked.error_code, 'MAIL_LEASE_CONFLICT');

    // Once conflict clears, resume re-acquires lease, allocates missing worktree, and runs inside worktree!
    mail.setConflictPaths([]);
    let execCwd = null;
    const resumedOk = await resumeOrchestratedTask(db, blockedRun.task.id, {
      cfg, testExecutor: async (_a, opts) => { execCwd = opts.cwd; return { ok: true, text: 'isolated ok' }; },
    });
    assert.equal(resumedOk.status, 'completed');
    assert.ok(resumedOk.worktree_path && fs.existsSync(resumedOk.worktree_path), 'Resumed task MUST allocate missing worktree');
    assert.equal(execCwd, resumedOk.worktree_path);
    assert.notEqual(execCwd, path.resolve(dir));

    // 4. Resuming completed, cancelled, or already-running tasks MUST reject BEFORE touching mail leases or worktrees
    const callsBeforeGuards = mail.calls.length;
    mail.setConflictPaths(['src/a.mjs']);
    await assert.rejects(() => resumeOrchestratedTask(db, resumedOk.id, { cfg }), (e) => e.code === 'TASK_ALREADY_TERMINAL');
    assert.equal(getTask(db, resumedOk.id).status, 'completed', 'Completed task MUST NOT be overwritten by markLeaseBlocked');

    const cancelledTask = createTask(db, { prompt: 'cancelled', member: 'codex', projectDir: dir, fileSets: [['src/a.mjs']], wantWorktree: true });
    db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(cancelledTask.id);
    await assert.rejects(() => resumeOrchestratedTask(db, cancelledTask.id, { cfg }), (e) => e.code === 'TASK_ALREADY_TERMINAL');
    assert.equal(getTask(db, cancelledTask.id).worktree_path, null, 'Cancelled task resume MUST NOT create orphan worktree');

    const runningTask = createTask(db, { prompt: 'running', member: 'codex', projectDir: dir, fileSets: [['src/a.mjs']], wantWorktree: true });
    db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(runningTask.id);
    await assert.rejects(() => resumeOrchestratedTask(db, runningTask.id, { cfg }), (e) => e.code === 'TASK_ALREADY_RUNNING');
    assert.equal(mail.calls.length, callsBeforeGuards, 'Rejected resumes MUST NOT touch mcp-agent-mail leases');

    // 5. Resuming a failed task clears finished_at when the resumed attempt pauses in needs_human
    const failedTask = createTask(db, { prompt: 'failed then paused', member: 'codex', projectDir: dir });
    db.prepare("UPDATE tasks SET status = 'failed', finished_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(failedTask.id);
    setCooldown(db, 'codex', 600, 'pause on resume');
    const pausedAgain = await executeTask(db, failedTask.id, { testExecutor: async () => ({ ok: true, text: 'never' }) });
    assert.equal(pausedAgain.status, 'needs_human');
    assert.equal(pausedAgain.finished_at, null);
  } finally {
    await new Promise((r) => mail.server.close(r));
    db.close();
    fs.rmSync(wtDir, { recursive: true, force: true });
    fs.rmSync(scratchDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dogfood gap fixes: Muse delivered/answered, DSH interrupted, Win trailing-dot/8.3 sandbox, cloud title false-match, and untracked/truncated hooks', async () => {
  const { dir } = makeGitRepo('ch-v11-dogfood-');
  try {
    // G1: Muse delivered -> pending_remote, answered -> done
    const museDelivered = await runMuseTailnetTurn({
      externalId: 't_muse_deliv', pollOnly: true,
      operatorCaller: async () => ({ task_id: 't_muse_deliv', request_id: 'req_1', upstream: { status: 'delivered', reply: null } }),
    });
    assert.equal(museDelivered.pending_remote, true);

    const museAnswered = await runMuseTailnetTurn({
      externalId: 't_muse_ans', pollOnly: true,
      operatorCaller: async () => ({ task_id: 't_muse_ans', request_id: 'req_2', upstream: { status: 'answered', reply: { generation: 1, body: 'Muse audit ok' } } }),
    });
    assert.equal(museAnswered.pending_remote, false);
    assert.equal(museAnswered.text, 'Muse audit ok');

    // G2: DSH interrupted maps cleanly to DSH_RUN_FAILED
    await assert.rejects(
      () => runDshBatonTurn({ externalId: 'hrun_1', pollOnly: true, rpcCaller: async () => ({ state: 'interrupted', error: 'user interrupted' }) }),
      (e) => e.code === 'DSH_RUN_FAILED',
    );

    // G3: Windows trailing-dot and 8.3 short-name write bypasses blocked
    if (process.platform === 'win32') {
      assert.throws(() => validateSandboxPath('.claude./settings.json', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_WRITE_PROTECTED');
      assert.throws(() => validateSandboxPath('CLAUDE~1/settings.json', dir, { mode: 'write' }), (e) => e.code === 'SANDBOX_PATH_FORBIDDEN');
    }

    // G4: Cloud status parsing ignores prompt/title words like "failed" or "ready" when actual status is running
    const codexRunning = await runCodexCloudTurn({
      cwd: dir, externalId: 'task_title_1', pollOnly: true,
      execRunner: async () => ({ code: 0, stdout: 'Title: fix failed tests and get ready\nStatus: running\n', stderr: '' }),
    });
    assert.equal(codexRunning.pending_remote, true);

    const julesRunning = await runJulesCliTurn({
      cwd: dir, externalId: 'sess_title_1', pollOnly: true,
      execRunner: async () => ({ code: 0, stdout: 'sess_title_1   fix failed tests ready   IN_PROGRESS\n', stderr: '' }),
    });
    assert.equal(julesRunning.pending_remote, true);

    const newFile = path.join(dir, 'fresh.mjs');
    fs.writeFileSync(newFile, 'export const v = 1;\n', 'utf8');
    const s1 = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'remind' } });
    assert.equal(s1.output,'');
    fs.writeFileSync(newFile, 'export const v = 2;\n', 'utf8');
    const s2 = await runHostHook('stop', { client: 'claude', cwd: dir, stdinText: '{}', env: { ...process.env, COLLAB_HUB_STOP_GATE: 'remind' } });
    assert.equal(s2.output,'');
    const truncated = '{"prompt":"请用跨模型盲审 review 一下改动 ' + 'x'.repeat(200);
    const routed = await runHostHook('prompt-route', { client: 'claude', cwd: dir, stdinText: truncated, env: { ...process.env, COLLAB_HUB_AUTO_ROUTE: '1' } });
    assert.ok(routed.output.length > 0, 'Truncated oversized JSON stdin MUST still recover prompt intent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeBatchEdit(o,fileSets,mode){
  const name=fileSets[o.prompt.includes('left')?0:1][0];
  const value=name==='index.mjs'&&!o.prompt.includes('SyntaxError')?'broken = ;':'true';
  const body=o.prompt.includes('wrong export')?'export const fixed = true;':'export const ok = '+value+';';
  fs.writeFileSync(path.join(o.cwd,name),body+'\n');
  if(mode==='join'&&name==='one.mjs') fs.writeFileSync(path.join(o.cwd,'shared.mjs'),body);
}

async function batchCase(t, mode) {
  const {dir:repoDir}=makeGitRepo('ch-team-batch-');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ch-batch-wt-'));
  const db=openDb(mode==='join'?path.join(root,'batch.db'):':memory:');
  const mail=await startMockMailServer({conflictPaths:mode==='conflict'?['one.mjs']:[]});
  t.after(async()=>{
    await new Promise(resolve=>mail.server.close(resolve));
    db.close();
    for(const d of [root,repoDir]) fs.rmSync(d,{recursive:true,force:true,maxRetries:3});
  });
  const cfg={appRoot:root,dataDir:root,worktreeDir:path.join(root,'wt'),mailUrl:mail.url};
  const pairCheck=mode==='interaction'||mode==='mutate';
  if(pairCheck){
    fs.writeFileSync(path.join(repoDir,'check.cjs'),
      "const fs=require('node:fs');if(['one.mjs','two.mjs'].every(f=>fs.existsSync(f)))"+
      (mode==='mutate'?"fs.writeFileSync('one.mjs','different');":"process.exit(23);"));
    execFileSync('git',['add','check.cjs'],{cwd:repoDir});
    execFileSync('git',['commit','-qm','check combination'],{cwd:repoDir});
  }
  const fileSets=[[mode==='ci'?'index.mjs':'one.mjs'],['two.mjs']];
  const independent=['left','right'].map(work=>({work,check:'inspect '+work}));
  const grouping = mode==='join'||mode==='repeat';
  if(grouping){
    if(mode==='join') fileSets.push(['shared.mjs']);
    independent[0].groups=mode==='join'?[0,2]:[0];
    independent[1].groups=mode==='join'?[1]:[0];
    independent[0].files=['outside.mjs'];
  }
  const plan=[
    JSON.stringify({action:'ask',questions:['What shares state?'],criterion:'independent',next:0,reason:'scope'}),
    grouping?'the first and last share state':'unrelated work',
    grouping?JSON.stringify({action:'finish',reason:'shared contract',body:'text',independent})+'\n---\ncombined proposal':
    JSON.stringify({action:'finish',candidate:'combined proposal',reason:'known constraints',
      independent:mode==='together'?independent.slice(0,1):independent}),
  ];
  const edits=[], reviews=[];
  let planning, duplicate;
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd:repoDir});
  const opts={team:true,repoDir,prompt:'make two exports',requestId:'batch-'+mode,
    member:'codex',reviewerMember:'claude',verifyCmd:pairCheck?'node check.cjs':mode==='ci'?'node --check index.mjs':'node --version',fileSets,cfg,executeReview:true,
    testExecutor:async(a,o)=>{
      if(plan.length){
        if(!planning) {
          assert.match(o.prompt,/首轮只能选择 ask 或 gap/);
          assert.doesNotMatch(o.prompt,/independent 数组/);
          planning=delegate(db,opts);
        }
        if(plan.length===1) assert.match(o.prompt,/independent 数组/);
        return {ok:true,text:plan.shift()};
      }
      if(o.intent==='implement'){
        if(!duplicate) duplicate=delegate(db,opts);
        edits.push({cwd:o.cwd,prompt:o.prompt,member:a.id});
        writeBatchEdit(o,fileSets,mode);
        return {ok:true,text:'done'};
      }
      reviews.push(o.prompt);
      if(mode==='deny-revision'&&reviews.length===1){
        mail.setConflictPaths(fileSets[0]);
        return {ok:true,text:'BLOCK\nwrong export'};
      }
      return {ok:true,text:(mode==='block'||mode==='repair')&&reviews.length===2?(mode==='block'?'BLOCK':'BLOCK\nwrong export'):'PASS\nverified'};
    }};
  if(mode==='join'){
    opts.files=fileSets.flat();
    delete opts.fileSets;
  }
  const result=await delegate(db,opts);
  assert.equal((await planning).phase,'planning');
  assert.equal((await planning).inspection_only,true);
  assert.equal(result.merge_ready,false);
  assert.deepEqual(execFileSync('git',['rev-parse','HEAD'],{cwd:repoDir}),head);
  assert.equal(execFileSync('git',['status','--porcelain'],{cwd:repoDir}).length,0);
  return {result,db,opts,cfg,edits,reviews,duplicate:await duplicate,mail};
}

test('one team request binds every independent worktree, scopes advice, and requires all verdicts',async t=>{
  const {result:r,db,opts,cfg,edits,reviews,duplicate,mail}=await batchCase(t,'block');
  assert.equal(r.ok,false);
  assert.equal(r.merge_ready,false);
  const progress=await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir},cfg);
  assert.equal(progress.task.status,'partial');
  assert.equal(progress.task.usable,1);
  assert.equal(progress.task.branches[1].candidate,null);
  assert.deepEqual(r.reviews.map(x=>x.recommendation),['PASS','BLOCK']);
  assert.deepEqual(r.reviews.map(x=>x.task_id),r.task_ids);
  assert.equal(r.tasks.length,2);
  assert.notEqual(r.tasks[0].worktree_path,r.tasks[1].worktree_path);
  assert.equal(edits.length,2);
  for(const [i,task] of r.tasks.entries()){
    const edit=edits.find(e=>e.cwd===task.worktree_path);
    assert.equal(edit.member,'codex');
    assert.equal(task.lease_acquired,true);
    assert.equal(task.constraints.verify_cmd,opts.verifyCmd);
    assert.equal(task.ci_round,1);
    assert.match(edit.prompt,i===0?/left/:/right/);
    assert.doesNotMatch(edit.prompt,i===0?/right|two\.mjs/:/left|one\.mjs/);
    assert.doesNotMatch(reviews[i],/combined proposal|inspect left|inspect right/);
    const {task:polled}=await runDbCommand(db,'poll',task.id,{},cfg);
    assert.equal(polled.delegation.reviewed_candidate?.task_id,i===0?task.id:undefined);
  }
  assert.ok(mail.calls.filter(c=>c.params?.name==='release_file_reservations').length>=2);
  assert.deepEqual(duplicate.task_ids,r.task_ids);
  assert.equal(duplicate.inspection_only,true);
  const replay=await delegate(db,opts);
  assert.equal(replay.inspection_only,true);
  assert.deepEqual(replay.task_ids,r.task_ids);
  await assert.rejects(delegate(db,{...opts,fileSets:[...opts.fileSets].reverse()}),{code:'REQUEST_ID_CONFLICT'});
  db.prepare('UPDATE tasks SET batch_id=NULL WHERE id=?').run(r.task_ids[0]);
  await assert.rejects(runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir},cfg),
    {code:'REQUEST_RECEIPT_INVALID'});
  await assert.rejects(delegate(db,opts),{code:'REQUEST_RECEIPT_INVALID'});
  assert.equal(edits.length,2);
});

test('one denied team lease preserves the sibling worktree and its independent review',async t=>{
  const {result:r,db,cfg,edits}=await batchCase(t,'conflict');
  assert.equal(r.ok,false);
  assert.equal(r.tasks[0].error_code,'MAIL_LEASE_CONFLICT');
  assert.equal(edits.length,1);
  assert.equal(r.reviews.length,1);
  assert.equal(r.reviews[0].task_id,r.task_ids[1]);
  const {task}=await runDbCommand(db,'poll',r.task_ids[1],{},cfg);
  assert.equal(task.delegation.reviewed_candidate.task_id,r.task_ids[1]);
});

test('partial independence advice keeps one combined implementation',async t=>{
  const {result:r,edits,reviews}=await batchCase(t,'together');
  assert.equal(r.ok,true);
  assert.equal(r.task.batch_id,null);
  assert.equal(edits.length,1);
  assert.match(edits[0].prompt,/one\.mjs.*two\.mjs/);
  assert.match(edits[0].prompt,/combined proposal/);
  assert.equal(reviews.length,1);
});

test('a substantive objection revises only the affected batch worker and rechecks the full change',async t=>{
  const {result:r,db,cfg,edits,reviews,mail,opts}=await batchCase(t,'repair');
  assert.equal(r.integration.status,'assembled');
  assert.equal(r.integration.code,'MAX_CI_ROUNDS_EXCEEDED');
  const receipt=await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir,'wait-ms':'0'},cfg);
  assert.equal(receipt.task.status,'reviewed');
  assert.equal(receipt.task.accepted,false);
  assert.equal(receipt.task.merge_ready,false);
  assert.equal(receipt.task.usable,2);
  assert.equal(receipt.task.branches[1].candidate.task_id,r.revisions[0].revision.id);
  assert.doesNotMatch(JSON.stringify(receipt),/combined proposal|make two exports|inspect left/);
  const again=await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir,since:receipt.revision},cfg);
  assert.equal(again.unchanged,true);
  assert.equal(r.ok,true);
  assert.equal(r.revisions.length,1);
  const [revision]=r.revisions;
  assert.equal(revision.task.id,r.task_ids[1]);
  assert.deepEqual(r.integration.exhausted,[revision.revision.id]);
  assert.equal(revision.task.ci_round+revision.revision.ci_round,2);
  assert.equal(revision.first_review.recommendation,'BLOCK');
  assert.equal(revision.review.recommendation,'PASS');
  assert.equal(revision.revision.parent_id,r.task_ids[1]);
  assert.equal(revision.revision.max_ci_rounds,1);
  assert.equal(reviews.length,3);
  assert.match(reviews[2],/fixed = true/);
  assert.equal(edits.filter(e=>e.prompt.includes('left')).length,1);
  assert.equal(mail.calls.filter(c=>c.params?.name==='file_reservation_paths').length,3);
  const {task}=await runDbCommand(db,'poll',r.task_ids[1],{},cfg);
  assert.equal(task.delegation.reviewed_candidate.task_id,revision.revision.id);
});

test('a failed local batch check reclaims its lease for one repair without repeating its sibling',async t=>{
  const {result:r,edits,mail}=await batchCase(t,'ci');
  assert.equal(r.integration.status,'assembled');
  assert.equal(r.integration.code,'MAX_CI_ROUNDS_EXCEEDED');
  assert.equal(r.ok,true);
  assert.deepEqual(r.tasks.map(task=>task.ci_round),[2,1]);
  assert.deepEqual(r.integration.exhausted,[r.tasks[0].id]);
  assert.equal(edits.length,3);
  const byTask=r.tasks.map(t=>edits.filter(edit=>edit.cwd===t.worktree_path));
  assert.deepEqual(byTask.map(group=>group.length),[2,1]);
  assert.match(byTask[0].at(-1).prompt,/SyntaxError/);
  assert.equal(mail.calls.filter(c=>c.params?.name==='file_reservation_paths').length,3);
});

test('a denied first revision keeps only the sibling review paired with its preview',async t=>{
  const {result:r,db,opts,edits}=await batchCase(t,'deny-revision');
  assert.equal(r.ok,false);
  assert.equal(r.implementation_completed,false);
  assert.equal(r.revisions[0].revision.error_code,'MAIL_LEASE_CONFLICT');
  assert.equal(r.revisions[0].task.id,r.task_ids[0]);
  assert.equal(edits.length,2);
  assert.deepEqual(r.reviews.map(x=>x.task_id),[r.task_ids[1]]);
  assert.equal(r.weave_previews.length,r.reviews.length);
  assert.ok(r.weave_previews[0]);
  // Recovering from the project's own directory must not give an empty binding authority.
  db.prepare("UPDATE tasks SET project_dir='' WHERE id=?").run(r.task_ids[0]);
  const cwd=process.cwd();
  try {
    process.chdir(opts.repoDir);
    await assert.rejects(delegate(db,opts),{code:'REQUEST_RECEIPT_INVALID'});
  } finally { process.chdir(cwd); }
});

test('evidence joins dependent host groups without also serializing the independent sibling',async t=>{
  const {result:r,edits,duplicate,db,opts,cfg}=await batchCase(t,'join');
  assert.equal(r.integration.status,'passed');
  const poll=async()=> (await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir},cfg)).task;
  const task=await poll();
  assert.deepEqual(task.integration,r.integration);
  assert.equal(task.accepted,false);
  for(const file of ['one.mjs','shared.mjs','two.mjs']){
    const content=execFileSync('git',['show',r.integration.tree+':'+file],{cwd:opts.repoDir,encoding:'utf8'});
    assert.equal(content.trim(),'export const ok = true;');
  }
  db.prepare("UPDATE kv SET value_json=? WHERE key=?").run(JSON.stringify({...r.tasks[1].constraints,verify_cmd:'node --help'}),'constraints:'+r.task_ids[1]);
  assert.equal((await poll()).integration.code,'COMPOSITION_DRIFT');
  assert.equal(r.ok,true);
  assert.equal(edits.length,2);
  assert.deepEqual(r.tasks.map(x=>x.file_set),[[['one.mjs','shared.mjs']],[['two.mjs']]]);
  assert.deepEqual(duplicate.task_ids,r.task_ids);
  for(const edit of edits) assert.doesNotMatch(edit.prompt,/outside/);
  assert.match(edits.find(x=>x.cwd===r.tasks[0].worktree_path).prompt,/shared.mjs/);
  assert.doesNotMatch(edits.find(x=>x.cwd===r.tasks[1].worktree_path).prompt,/shared.mjs/);
});

test('repeated indices are not two assignments even when the count looks right',async t=>{
  const {result:r,edits}=await batchCase(t,'repeat');
  assert.equal(r.task.batch_id,null);
  assert.equal(edits.length,1);
  assert.match(edits[0].prompt,/one.mjs.*two.mjs/);
  assert.doesNotMatch(edits[0].prompt,/outside/);
});

test('a team catches a conflict visible only in the combined files without publishing or rerunning',async t=>{
  const {result:r,db,opts,cfg,edits,reviews}=await batchCase(t,'interaction');
  assert.equal(r.implementation_completed,true);
  assert.deepEqual(r.reviews.map(x=>x.recommendation),['PASS','PASS']);
  assert.equal(r.ok,false);
  assert.equal(r.integration.status,'failed');
  assert.equal(r.integration.code,23);
  assert.match(r.integration.tree,/^[a-f0-9]{40,64}$/);
  assert.equal(r.merge_ready,false);
  const {task}=await runDbCommand(db,'poll','goal:'+opts.requestId,{cwd:opts.repoDir},cfg);
  assert.equal(task.usable,2);
  assert.equal(task.status,'integration_failed');
  const {checkComposition}=await import('../core/candidates.mjs');
  const readAgain=()=>checkComposition(db,r.tasks,opts.repoDir,()=>assert.fail('must not repeat'));
  assert.deepEqual(await readAgain(),r.integration);
  const key='combined:'+r.batch_id;
  const saved=db.prepare('SELECT value_json FROM kv WHERE key=?').get(key);
  const write=db.prepare('UPDATE kv SET value_json=? WHERE key=?');
  write.run(JSON.stringify({binding:JSON.parse(saved.value_json).binding,status:'checking'}),key);
  assert.deepEqual(await readAgain(),{status:'checking'});
  write.run(saved.value_json,key);
  assert.deepEqual(task.integration,r.integration);
  assert.equal((await delegate(db,opts)).inspection_only,true);
  assert.equal(edits.length,2);
  assert.equal(reviews.length,2);
  assert.equal(fs.existsSync(path.join(opts.repoDir,'one.mjs')),false);
  assert.equal(fs.existsSync(path.join(opts.repoDir,'two.mjs')),false);
  assert.equal(execFileSync('git',['status','--porcelain'],{cwd:opts.repoDir,encoding:'utf8'}),'');
});

test('an otherwise successful check cannot pass by mutating its inputs',async t=>{
  const {result:r}=await batchCase(t,'mutate');
  assert.equal(r.ok,false);
  assert.equal(r.integration.status,'failed');
  assert.equal(r.integration.code,'COMPOSITION_CHANGED');
});

function assignmentCli(root,input,extra=[]){
  return spawnSync(process.execPath,['bin/collab-hub.mjs','delegate','--assignment=-',...extra],{
    cwd:new URL('../',import.meta.url),encoding:'utf8',windowsHide:true,timeout:8000,input,
    env:{...process.env,COLLAB_HUB_APP_ROOT:root,COLLAB_HUB_DB_PATH:path.join(root,'batch.db')},
  });
}

test('one flat host assignment reads back the same team through CLI and MCP with no repeat',async t=>{
  const {db,opts,cfg,result,edits,reviews}=await batchCase(t,'join');
  const args={team:true,delegate:opts.prompt,project_dir:opts.repoDir,request_id:opts.requestId,
    intent:'implement',execute:true,member:opts.member,reviewer_member:opts.reviewerMember,
    verify_cmd:opts.verifyCmd,files:opts.files};
  const rpc=async a=>(await handleMcpJsonRpc(db,{jsonrpc:'2.0',id:8,method:'tools/call',
    params:{name:'collab_run',arguments:a}},cfg)).result;
  const before=db.prepare('SELECT count(*) n FROM tasks').get().n;
  const cli=assignmentCli(cfg.appRoot,JSON.stringify(args));
  const receipt=JSON.parse(cli.stdout||cli.stderr);
  assert.equal(receipt.inspection_only,true,cli.stderr);
  assert.deepEqual(receipt.task_ids,result.task_ids);
  assert.deepEqual((await rpc(args)).structuredContent,receipt);
  for(const change of [{file_sets:opts.files.map(f=>[f])},{team:false},{files:[]},{files:[['unsafe']]},
    {verify_cmd:'node --help'},{project_dir:''},{execute:false},{intent:'review'},{goal:'also read'},
    {files:['../escape']},{request_id:'new-invalid',verify_cmd:'node --version > bad'}]){
    assert.equal((await rpc({...args,...change})).isError,true);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,before);
  assert.equal(edits.length,2);
  assert.equal(reviews.length,2);
});

test('host assignment refuses incomplete, oversized or ambiguous input before opening a project',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ch-stdin-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const [input,extra] of [['{'],[' '.repeat(262145)],['{}'],['{}',['--prompt','override']]]){
    const r=assignmentCli(root,input,extra);
    assert.equal(r.status,1);
    assert.equal(JSON.parse(r.stderr).code,'INVALID_DELEGATE');
  }
  assert.deepEqual(fs.readdirSync(root),[]);
});
