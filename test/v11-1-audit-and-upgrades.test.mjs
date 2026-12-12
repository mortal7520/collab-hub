import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../core/db.mjs';
import { applyOsSandboxWrapper, buildWslBwrapArgs, canWindowsSrtAccessPath } from '../core/sandbox.mjs';
import { getToolPath, probeLocalSurfaces, setToolSlotEnabled, verifyTools } from '../core/tools.mjs';
import { resumeOrchestratedTask, runDelegatePipeline, runSandboxedCommand } from '../core/workflow.mjs';
import { probeMagpieGateway, runCodyncTurn, runMagpieTurn } from '../drivers/cloud.mjs';
import { inferTaskDomain, probeEngines, runEngineTurn, selectEngine } from '../drivers/index.mjs';
import { buildBlindReviewPacket } from '../adapters/diff.mjs';
import { acquireMailFileLease } from '../adapters/mail.mjs';
import { commitWorktreeChanges, createWorktree } from '../adapters/vcs.mjs';
import { classifyPromptIntent, runHostHook } from '../surface/hooks.mjs';
import { createHttpServer } from '../surface/http.mjs';

function makeTempGitRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@collabhub.local']);
  git(['config', 'user.name', 'Test']);
  return { dir, git };
}

test('D1 + C6 + I13: Antigravity 0-indexed PreInvocation, Stop marker isolation & uppercase CLI hook', async () => {
  const start = await runHostHook('session-start', { client: 'antigravity', cfg: { appRoot: os.tmpdir(), dbPath: '' } });
  const startObj = JSON.parse(start.output);
  assert.ok(Array.isArray(startObj.injectSteps) && startObj.injectSteps[0]?.systemMessage?.systemMessage);

  // invocationNum is 0-indexed in Antigravity: 0 injects once, >=1 returns {}
  const pre0 = await runHostHook('pre-invocation', {
    client: 'antigravity',
    stdinText: JSON.stringify({ invocationNum: 0, lastUserInput: '请帮我做一次代码审查' }),
  });
  assert.match(JSON.parse(pre0.output).injectSteps[0].systemMessage.systemMessage, /CollabHub Auto-Route/);

  const pre1 = await runHostHook('pre-invocation', {
    client: 'antigravity',
    stdinText: JSON.stringify({ invocationNum: 1, lastUserInput: '请帮我做一次代码审查' }),
  });
  assert.equal(pre1.output, '{}');

  const trunc1 = await runHostHook('pre-invocation', {
    client: 'antigravity',
    stdinText: '{"invocationNum":2,"lastUserInput":"请帮我做一次代码审查',
  });
  assert.equal(trunc1.output, '{}');

  assert.equal((await runHostHook('post-tool', { client: 'antigravity' })).output, '{}');

  const { dir, git } = makeTempGitRepo('ch-agy-stop-');
  try {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
    git(['add', 'index.mjs']);
    git(['commit', '-m', 'init']);
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 2;\n', 'utf8');

    // remind mode on Antigravity returns allow AND must NOT poison dedup marker for block mode
    const remind = await runHostHook('stop', {
      client: 'antigravity', cwd: os.tmpdir(),
      stdinText: JSON.stringify({ continuationActive: false, terminationReason: 'NO_TOOL_CALL', workspacePaths: [dir] }),
      env: { COLLAB_HUB_STOP_GATE: 'remind' },
    });
    assert.deepEqual(JSON.parse(remind.output), { decision: 'allow' });

    const blocked = await runHostHook('stop', {
      client: 'antigravity', cwd: os.tmpdir(),
      stdinText: JSON.stringify({ continuationActive: false, terminationReason: 'NO_TOOL_CALL', workspacePaths: [dir] }),
      env: { COLLAB_HUB_STOP_GATE: 'block' },
    });
    assert.equal(JSON.parse(blocked.output).decision, 'continue');

    const cont = await runHostHook('stop', {
      client: 'antigravity', cwd: dir,
      stdinText: JSON.stringify({ continuationActive: true, terminationReason: 'NO_TOOL_CALL', cwd: dir }),
      env: { COLLAB_HUB_STOP_GATE: 'block' },
    });
    assert.deepEqual(JSON.parse(cont.output), { decision: 'allow' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(classifyPromptIntent('把这个任务交给 agy').target_member, 'agy');
  assert.equal(classifyPromptIntent('delegate to magpie').target_member, 'magpie');

  // Verify uppercase CLI event name `Pre-Invocation` reads stdin properly
  const cliOut = execFileSync(process.execPath, [path.resolve('bin', 'collab-hub.mjs'), 'hook', 'Pre-Invocation', '--client', 'antigravity'], {
    input: JSON.stringify({ invocationNum: 0, lastUserInput: '请帮我做一次代码审查' }),
    encoding: 'utf8', timeout: 4000, windowsHide: true,
  });
  assert.match(JSON.parse(cliOut).injectSteps[0].systemMessage.systemMessage, /CollabHub Auto-Route/);
});

test('D5 + D6 + C4: strict sandbox fails closed on cloud CLIs/unknown profiles/unshare and strips secrets in sandbox-exec', async () => {
  const bwrap = buildWslBwrapArgs({
    distro: 'Ubuntu-24.04', user: 'mortal', bwrapPath: '/home/mortal/.local/bin/bwrap',
    workspaceDir: 'D:\\workspace\\demo', networkDeny: true, commandArgs: ['/bin/echo', 'ok'],
  });
  assert.equal(bwrap.exe, 'wsl.exe');
  assert.ok(bwrap.args.includes('/home/mortal/.local/bin/bwrap'));

  if (process.platform === 'win32') {
    assert.equal(canWindowsSrtAccessPath(path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd')), false);
  }

  const fakeSrtProbe = {
    mode: 'os_enforced', preferred_backend: 'srt-win',
    windows_srt: { os_enforced: true, srt_win: 'D:\\Apps\\CollabHub\\bin\\srt-win.exe', sandbox_sid: 'S-1-5-21-1-2-3-1006' },
    wsl: { bwrap: false },
  };
  // Unknown profile throws INVALID_SANDBOX_PROFILE (never silently weakens to implement)
  assert.throws(
    () => applyOsSandboxWrapper('node', ['-v'], { sandboxProfile: 'strcit', cwd: os.tmpdir(), scratchDir: os.tmpdir(), env: process.env, probeResult: fakeSrtProbe }),
    (err) => err.code === 'INVALID_SANDBOX_PROFILE',
  );
  // strict MUST refuse silent downgrade for cloud CLIs
  assert.throws(
    () => applyOsSandboxWrapper('claude', ['--print'], {
      sandboxProfile: 'strict', cwd: os.tmpdir(), scratchDir: os.tmpdir(), env: process.env,
      probeResult: fakeSrtProbe, skipAclGrant: true, isCloudCli: true, hasNativeSandbox: true,
    }),
    (err) => err.code === 'SANDBOX_OS_UNAVAILABLE',
  );
  // Non-strict review reports native_cli_sandbox for claude, process_only for gemini
  const claudeRev = applyOsSandboxWrapper('claude', ['--print'], {
    sandboxProfile: 'review', cwd: os.tmpdir(), scratchDir: os.tmpdir(), env: process.env,
    probeResult: fakeSrtProbe, skipAclGrant: true, isCloudCli: true, hasNativeSandbox: true,
  });
  assert.equal(claudeRev.enforcement, 'native_cli_sandbox');
  const geminiRev = applyOsSandboxWrapper('gemini', ['-p'], {
    sandboxProfile: 'review', cwd: os.tmpdir(), scratchDir: os.tmpdir(), env: process.env,
    probeResult: fakeSrtProbe, skipAclGrant: true, isCloudCli: true, hasNativeSandbox: false,
  });
  assert.equal(geminiRev.enforcement, 'process_only');

  // Unwrapped Windows .cmd shim inside USERPROFILE is still caught via sourcePaths and isCloudCli routes to native_cli_sandbox
  const claudeImpl = applyOsSandboxWrapper('C:\\Windows\\system32\\cmd.exe', ['/c', 'claude.cmd'], {
    sandboxProfile: 'implement', cwd: 'D:\\workspace', scratchDir: 'D:\\Apps\\CollabHub\\data\\turn-tmp\\t1',
    env: process.env, probeResult: fakeSrtProbe, skipAclGrant: true, isCloudCli: true, hasNativeSandbox: true,
    sourcePaths: [path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd')],
  });
  assert.equal(claudeImpl.enforcement, 'native_cli_sandbox');
  if (process.platform === 'win32') {
    assert.throws(
      () => applyOsSandboxWrapper(process.execPath, ['cli.js'], {
        sandboxProfile: 'strict', cwd: 'D:\\workspace', scratchDir: 'D:\\Apps\\CollabHub\\data\\turn-tmp\\t1',
        env: process.env, probeResult: fakeSrtProbe, skipAclGrant: false, isCloudCli: false,
        sourcePaths: [path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'tool.cmd')],
      }),
      (err) => err.code === 'SANDBOX_PATH_INACCESSIBLE',
    );
  }

  // runSandboxedCommand strips API keys from untrusted command env
  const prevKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-should-never-leak-into-sandbox';
  try {
    const out = await runSandboxedCommand({
      cwd: os.tmpdir(),
      sandboxProfile: 'implement',
      commandArgs: [process.execPath, '-e', 'process.stdout.write(process.env.OPENAI_API_KEY ? "LEAKED" : "CLEAN")'],
    });
    assert.equal(out.ok, true);
    assert.equal(out.stdout.trim(), 'CLEAN');
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
});

test('D8 + C2: commitWorktreeChanges unstages pre-staged secrets/protected paths, handles spaces, disables gpgsign, and refuses main', () => {
  const { dir, git } = makeTempGitRepo('ch-wt-snap-');
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wt-snap-base-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
    git(['add', 'app.mjs']);
    git(['commit', '-m', 'init']);

    assert.equal(commitWorktreeChanges(dir, { taskId: 't_main', member: 'claude' }).reason, 'non_collab_branch');

    const wt = createWorktree(dir, { taskId: 't_snap1', member: 'claude', baseRef: 'main', cfg: { worktreeDir: wtBase } });
    // Enable bogus gpgsign to confirm -c commit.gpgsign=false prevents crashes
    execFileSync('git', ['config', 'commit.gpgsign', 'true'], { cwd: wt.worktree_path, windowsHide: true });
    fs.writeFileSync(path.join(wt.worktree_path, 'file with space.mjs'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktree_path, '.env'), 'SECRET=123\n', 'utf8');
    fs.mkdirSync(path.join(wt.worktree_path, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktree_path, '.claude', 'settings.json'), '{}', 'utf8');
    // Simulate a rogue agent pre-staging .env and .claude/settings.json!
    execFileSync('git', ['add', '-f', '.env', '.claude/settings.json'], { cwd: wt.worktree_path, windowsHide: true });

    const snap = commitWorktreeChanges(wt.worktree_path, { taskId: 't_snap1', member: 'claude', summary: 'safe commit' });
    assert.equal(snap.committed, true);
    assert.deepEqual(snap.files, ['file with space.mjs']);
    assert.ok(snap.skipped_secrets.includes('.env'));
    assert.ok(snap.skipped_protected.includes('.claude/settings.json'));

    const committedFiles = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: wt.worktree_path, encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
    assert.deepEqual(committedFiles, ['file with space.mjs']);
  } finally {
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D4 + I12: Codync role routing handles explicit botName, role_bots, and auto consistently', async () => {
  const fakeExec = async (_exe, args) => ({ code: 0, stdout: JSON.stringify({ reply: args[2], replyId: 'r_1' }), stderr: '' });
  assert.equal((await runCodyncTurn({ cwd: os.tmpdir(), prompt: 'p', role: 'reviewer', botName: 'auto', execRunner: fakeExec })).bot, 'Reviewer');
  assert.equal((await runCodyncTurn({ cwd: os.tmpdir(), prompt: 'p', role: 'researcher', defaultBot: 'auto', execRunner: fakeExec })).bot, 'Researcher');
  // Explicit botName must override role_bots
  assert.equal((await runCodyncTurn({ cwd: os.tmpdir(), prompt: 'p', role: 'reviewer', botName: 'CustomBot', roleBots: { reviewer: 'Reviewer' }, execRunner: fakeExec })).bot, 'CustomBot');
});

test('D10 + C5 + D11: Magpie SSRF guard, HTTP 401->needs_auth, MAGPIE_API_KEY runtime header, and CLIENT_UNSUPPORTED persistence', async () => {
  // SSRF check rejects non-loopback
  const ssrf = await probeMagpieGateway('https://evil.example.com:8317', null, { MAGPIE_API_KEY: 'secret' });
  assert.equal(ssrf.status, 'offline');
  assert.match(ssrf.detail, /loopback/i);

  const srv = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer valid-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing API key' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/models'
      ? { data: [] }
      : { choices: [{ message: { content: 'MAGPIE_AUTH_OK' } }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const unauth = await probeMagpieGateway(`http://127.0.0.1:${port}`, null, {});
    assert.equal(unauth.status, 'needs_auth');
    const authed = await probeMagpieGateway(`http://127.0.0.1:${port}`, null, { MAGPIE_API_KEY: 'valid-key' });
    assert.equal(authed.status, 'online');
    const turn = await runMagpieTurn({ config: { base_url: `http://127.0.0.1:${port}` } }, { prompt: 'hi', env: { MAGPIE_API_KEY: 'valid-key' } });
    assert.equal(turn.text, 'MAGPIE_AUTH_OK');
  } finally {
    srv.close();
  }

  const db = openDb(':memory:');
  db.prepare("UPDATE agents SET status = 'online' WHERE id = 'gemini'").run();
  const gemini = db.prepare("SELECT * FROM agents WHERE id = 'gemini'").get();
  await assert.rejects(
    () => runEngineTurn(db, { ...gemini, config: {} }, {
      cwd: os.tmpdir(), prompt: 'hi',
      testExecutor: async () => { const e = new Error('no longer supported'); e.code = 'CLIENT_UNSUPPORTED'; throw e; },
    }),
    (err) => err.code === 'CLIENT_UNSUPPORTED',
  );
  assert.equal(db.prepare("SELECT status FROM agents WHERE id = 'gemini'").get().status, 'needs_auth');
  db.close();
});

test('D13: Working-tree blind review runs real sem diff when sem binary is installed', (t) => {
  if (!getToolPath('sem')) { t.skip('sem binary not installed'); return; }
  const { dir, git } = makeTempGitRepo('ch-sem-wt-');
  try {
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    git(['add', 'calc.mjs']);
    git(['commit', '-m', 'init']);
    fs.writeFileSync(path.join(dir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\nexport function div(a, b) { return a / b; }\n', 'utf8');
    const pkt = buildBlindReviewPacket({ repoDir: dir, workingTree: true, spec: 'Add div' });
    assert.equal(pkt.sem.ok, true);
    assert.equal(pkt.sem.range, 'WORKING_TREE');
    assert.match(JSON.stringify(pkt.sem.diff), /\bdiv\b/, 'sem diff must include newly added div function');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T1 + I7 + I8: Domain scoring, local-fs preference, and real Round-2 cross-family escalation', async () => {
  const db = openDb(':memory:');
  db.prepare("UPDATE agents SET status = 'online'").run();
  // Broad word "design" must not hijack backend security prompt to UI!
  assert.equal(inferTaskDomain('Design a SQLite mutex security sandbox'), 'backend');
  assert.equal(inferTaskDomain('优化前端 CSS 界面审美和视觉动效'), 'ui');
  assert.equal(selectEngine(db, { member: 'auto', intent: 'implement', prompt: 'Design a SQLite mutex security sandbox' }).agent.id, 'codex');
  assert.equal(selectEngine(db, { member: 'auto', intent: 'implement', prompt: '优化前端 CSS 界面审美和视觉动效' }).agent.id, 'claude');

  // Local implement task must NOT pick remote cloud muse ahead of codex when claude is offline
  db.prepare("UPDATE agents SET status = 'offline', fail_streak = 5 WHERE id = 'claude'").run();
  const localDoc = selectEngine(db, { member: 'auto', intent: 'implement', prompt: 'Update README documentation prose' });
  assert.notEqual(localDoc.agent.id, 'muse');
  db.prepare("UPDATE agents SET status = 'online', fail_streak = 0 WHERE id = 'claude'").run();

  // Real Round-1 -> Round-2 CI failure triggers cross-family escalation recommendation
  const { dir, git } = makeTempGitRepo('ch-esc-');
  const wtBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-esc-wt-'));
  try {
    fs.writeFileSync(path.join(dir, 'x.mjs'), 'export const a = 1;\n', 'utf8');
    git(['add', 'x.mjs']);
    git(['commit', '-m', 'init']);
    const cfg = { worktreeDir: wtBase, mailUrl: 'http://127.0.0.1:1', appRoot: wtBase, dataDir: wtBase, statusDir: wtBase };
    const r1 = await runDelegatePipeline(db, {
      repoDir: dir, prompt: 'fix x', member: 'claude',
      verifyCmd: `${process.execPath} -e "process.exit(1)"`,
      cfg, testExecutor: async () => ({ ok: true, text: 'r1' }),
    });
    assert.equal(r1.task.status, 'ci_failed');
    assert.equal(r1.task.ci_round, 1);

    const r2 = await resumeOrchestratedTask(db, r1.task.id, {
      cfg, testExecutor: async () => ({ ok: true, text: 'r2' }),
    });
    assert.equal(r2.status, 'needs_human');
    assert.equal(r2.ci_round, 2);
    assert.equal(r2.escalation?.recommended, true);
    assert.notEqual(r2.escalation?.target_family, 'anthropic');
  } finally {
    db.close();
    fs.rmSync(wtBase, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T2 + T3 + I11 + C1: Atomic tool overlay detaches surfaces too, and /api/usage/live returns honest aggregates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-overlay-'));
  const cfg = { appRoot: tmpDir, dataDir: path.join(tmpDir, 'data'), statusDir: path.join(tmpDir, 'status'), worktreeDir: path.join(tmpDir, 'wt'), mailUrl: 'http://127.0.0.1:1', port: 0, host: '127.0.0.1' };
  const db = openDb(':memory:');
  try {
    const dis = setToolSlotEnabled('codync', false, cfg);
    assert.equal(dis.changed, true);
    assert.equal(dis.generation, 1);
    // No-op disable does not bump generation
    assert.equal(setToolSlotEnabled('codync', false, cfg).generation, 1);
    assert.equal(probeLocalSurfaces(cfg).oss_plugins.codync, 'detached');
    const rep = verifyTools({ cfg, writeStatus: true });
    assert.equal(rep.observed_generation, 1);
    assert.equal(rep.tools.find((t) => t.name === 'codync')?.status, 'detached');

    const { server } = createHttpServer(db, cfg, { startLoop: false });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/usage/live`);
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(typeof body.totals.tasks_total, 'number');
      assert.equal('mcp_calls_total' in body.totals, false);
    } finally {
      server.close();
    }
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('D7 + M17: Mail lease hanging on file_reservation_paths sets uncertain_timeout=true (and NOT on initialize timeout)', async () => {
  let reqCount = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      reqCount += 1;
      const msg = JSON.parse(body || '{}');
      if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') {
        return; // Intentionally hang on reservation call to prove uncertain_timeout=true!
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sid_1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const out = await acquireMailFileLease({ mailUrl: `http://127.0.0.1:${port}` }, { projectDir: os.tmpdir(), paths: ['a.mjs'], agentName: 'T1', timeoutMs: 120 });
    assert.equal(out.ok, false);
    assert.equal(out.uncertain_timeout, true);
    assert.ok(reqCount >= 4);

    // Timeout during initialize (before file_reservation_paths) must NOT flag uncertain_timeout
    const hangInit = http.createServer(() => { /* hang immediately on initialize */ });
    await new Promise((r) => hangInit.listen(0, '127.0.0.1', r));
    try {
      const initOut = await acquireMailFileLease({ mailUrl: `http://127.0.0.1:${hangInit.address().port}` }, { projectDir: os.tmpdir(), paths: ['a.mjs'], agentName: 'T2', timeoutMs: 100 });
      assert.equal(initOut.ok, false);
      assert.equal(initOut.uncertain_timeout, false);
    } finally {
      hangInit.close();
    }
  } finally {
    srv.close();
  }
});

test('I9: probeEngines isolates individual probe throws and completes bounded-concurrency pass', async () => {
  const db = openDb(':memory:');
  try {
    let active = 0;
    let peak = 0;
    const res = await probeEngines(db, { appRoot: os.tmpdir(), dataDir: os.tmpdir(), statusDir: os.tmpdir(), integrations: {} }, {
      concurrency: 2,
      probeFn: async (a) => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (a.id === 'jules') throw new Error('boom_jules_probe');
        return { status: 'online', available: true, detail: 'ok' };
      },
    });
    assert.equal(res.length, 11);
    assert.ok(peak <= 2, `peak concurrency ${peak} exceeded bound 2`);
    const jules = res.find((r) => r.id === 'jules');
    assert.equal(jules.status, 'offline');
    assert.match(jules.detail, /boom_jules_probe/);
    assert.equal(res.filter((r) => r.status === 'online').length, 10);

    // T-05: Gemini CLIENT_UNSUPPORTED needs_auth persists across subsequent probeEngines passes
    db.prepare("UPDATE agents SET status = 'needs_auth', last_error = 'client is no longer supported' WHERE id = 'gemini'").run();
    const prevKey = process.env.GEMINI_API_KEY;
    const prevG = process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    try {
      const next = await probeEngines(db, { appRoot: os.tmpdir(), dataDir: os.tmpdir(), statusDir: os.tmpdir(), integrations: {} }, {
        concurrency: 2,
        probeFn: async () => ({ status: 'online', available: true, detail: 'mock' }),
      });
      assert.equal(next.find((r) => r.id === 'gemini').status, 'needs_auth');
    } finally {
      if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
      if (prevG !== undefined) process.env.GOOGLE_API_KEY = prevG;
    }
  } finally {
    db.close();
  }
});
