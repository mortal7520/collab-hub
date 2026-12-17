import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDb, listAgents, setCooldown, kvSetLossless } from '../core/db.mjs';
import { createTask, executeTask, getTask, planExecution, resolveLocalConcurrencyCap, runDurableStep } from '../core/runtime.mjs';
import { createOrchestratedRun, resumeOrchestratedTask } from '../core/workflow.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { routeHttpRequest } from '../surface/http-routes.mjs';
import { handleMcpJsonRpc } from '../surface/mcp.mjs';
import {
  AGY_NATIVE_DEFAULT_HEARTBEAT_MS,
  AGY_NATIVE_DEFAULT_STEP_MS,
  AGY_NATIVE_DEFAULT_TOTAL_MS,
  buildAgyNativeImplementArgs,
  formatAgyUserMessageLine,
  redactSecrets,
  runAgyNativeImplementTurn,
  validateAgyConversationId,
} from '../drivers/agy-native.mjs';
import { buildOfficialArgs, CODEX_PINNED_MODEL, resolveCodexRequest, runOfficialCliTurn } from '../drivers/cli.mjs';
import { runEngineTurn, selectEngine, steerEngine } from '../drivers/index.mjs';

const CLI_BIN_PATH = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));

function makeTempDir(prefix) {
  const sysTmp = os.tmpdir();
  if (process.platform === 'win32' && /(?:^|[\\/])sbx-[^\\/]+(?:[\\/]|$)/i.test(sysTmp)) {
    try {
      const cwd = process.cwd();
      fs.accessSync(cwd, fs.constants.W_OK);
      return fs.mkdtempSync(path.join(cwd, `.${prefix}`));
    } catch { /* fall back to os.tmpdir() */ }
  }
  return fs.mkdtempSync(path.join(sysTmp, prefix));
}

function createCrossPlatformFakeCli(dir, name, scriptBody) {
  const scriptPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(scriptPath, 0o755);
    return scriptPath;
  }
  const cmdPath = path.join(dir, `${name}.cmd`);
  fs.writeFileSync(cmdPath, `@echo off\r\n"%~dp0\\${name}.mjs" %*\r\n`, 'utf8');
  return cmdPath;
}

function makeHarnessDirs(tmpDir) {
  const workDir = path.join(tmpDir, 'work');
  const appRoot = path.join(tmpDir, 'app');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(appRoot, { recursive: true });
  return { workDir, appRoot };
}

function createFakeAgyHarness(tmpDir) {
  const { workDir, appRoot } = makeHarnessDirs(tmpDir);
  const scenarioPath = path.join(workDir, 'agy-scenario.json');
  const capturePath = path.join(workDir, 'agy-capture.json');
  const scriptBody = `
import fs from 'node:fs';
import readline from 'node:readline';

const scenarioPath = ${JSON.stringify(scenarioPath)};
const capturePath = ${JSON.stringify(capturePath)};
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
const argv = process.argv.slice(2);

if (argv.includes('acp')) {
  const update = params => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params }) + '\\n');
  const received = [];
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    received.push(msg);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/new' || msg.method === 'session/load') {
      if (scenario.replay) update({ sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old' } } });
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: scenario.handshake ?? { sessionId: msg.params?.sessionId || 'acp-sess-1' } }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      if (scenario.updates) {
        for (const params of scenario.updates) update(params);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
        if (scenario.late) update({ sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } } });
        return;
      }
      if (scenario.requestWritePermission) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: { action: 'write_file', path: 'README.md' } }) + '\\n');
        return;
      }
      if (scenario.acpEmptyResponse) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
        return;
      }
      if (scenario.acpIncomplete) {
        rl.close();
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial ACP text without end_turn' } } } }) + '\\n',
          () => {
            process.stdin.pause();
            process.stdin.unref?.();
            process.stdin.destroy();
          },
        );
        return;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP review verdict: ok' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    } else if (msg.id === 99) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP review verdict: permission cancelled' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }) + '\\n');
    }
  });
  rl.on('close', () => {
    fs.writeFileSync(capturePath, JSON.stringify({ argv, received }), 'utf8');
    process.exitCode = 0;
  });
} else {
  let stdinRaw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { stdinRaw += chunk; });
  process.stdin.on('end', () => {
    fs.writeFileSync(capturePath, JSON.stringify({ argv, stdin: stdinRaw, cwd: process.cwd() }), 'utf8');
    if (scenario.stderr) process.stderr.write(String(scenario.stderr));
    for (const outLine of (scenario.stdoutLines || [])) {
      process.stdout.write(String(outLine) + '\\n');
    }
    if (scenario.hangMs) {
      setTimeout(() => { process.exitCode = 0; }, Number(scenario.hangMs));
      return;
    }
    process.exitCode = Number.isInteger(scenario.exitCode) ? scenario.exitCode : 0;
  });
}
`;
  const exePath = createCrossPlatformFakeCli(workDir, 'fake-agy', scriptBody);
  const cfg = {
    appRoot,
    integrations: { cliSessionProviders: { agy: { native_path: exePath } } },
  };
  const setScenario = (obj) => {
    fs.rmSync(capturePath, { force: true });
    fs.writeFileSync(scenarioPath, JSON.stringify(obj), 'utf8');
  };
  const readCapture = () => (fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, 'utf8')) : null);
  return { workDir, appRoot, cfg, setScenario, readCapture };
}

function createFakeCodexHarness(tmpDir) {
  const { workDir, appRoot } = makeHarnessDirs(tmpDir);
  const scenarioPath = path.join(workDir, 'codex-scenario.json');
  const capturePath = path.join(workDir, 'codex-capture.json');
  const scriptBody = `
import fs from 'node:fs';

const scenarioPath = ${JSON.stringify(scenarioPath)};
const capturePath = ${JSON.stringify(capturePath)};
const scenario = fs.existsSync(scenarioPath) ? JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) : {};
const argv = process.argv.slice(2);
let stdinRaw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdinRaw += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(capturePath, JSON.stringify({
    argv,
    stdin: stdinRaw,
    hasAstraEnv: Object.prototype.hasOwnProperty.call(process.env, 'COLLAB_HUB_ASTRA_REVIEW'),
  }), 'utf8');
  if (Array.isArray(scenario.stdoutLines)) {
    for (const line of scenario.stdoutLines) process.stdout.write(String(line) + '\\n');
    process.exitCode = Number.isInteger(scenario.exitCode) ? scenario.exitCode : 0;
    return;
  }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex review: PASS' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
  process.exitCode = 0;
});
`;
  const exePath = createCrossPlatformFakeCli(workDir, 'fake-codex', scriptBody);
  const cfg = {
    appRoot,
    integrations: { cliSessionProviders: { codex: { native_path: exePath } } },
  };
  const setScenario = (obj) => {
    fs.rmSync(capturePath, { force: true });
    if (obj == null) fs.rmSync(scenarioPath, { force: true });
    else fs.writeFileSync(scenarioPath, JSON.stringify(obj), 'utf8');
  };
  const readCapture = () => (fs.existsSync(capturePath) ? JSON.parse(fs.readFileSync(capturePath, 'utf8')) : null);
  return { workDir, appRoot, cfg, setScenario, readCapture };
}

test('selection keeps 11 agent IDs, excludes agy from unspecified auto edits, and allows pinned agy implement with derived capabilities', () => {
  const db = openDb(':memory:');
  try {
    const allAgents = listAgents(db);
    assert.equal(allAgents.length, 11);

    const nonAgyIds = allAgents.filter((a) => a.id !== 'agy').map((a) => a.id);
    assert.throws(
      () => selectEngine(db, { member: 'auto', role: 'implementer', intent: 'implement', prompt: 'build ui frontend styling', exclude: nonAgyIds }),
      (err) => err.code === 'NO_AVAILABLE_ENGINE' && /agy:agy_review_only/.test(err.message),
    );

    const pinned = selectEngine(db, {
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      requiredCapabilities: ['coding', 'local_fs'],
    });
    assert.equal(pinned.agent.id, 'agy');
    assert.equal(pinned.fallback_used, false);
    assert.ok(pinned.agent.roles.includes('implementer'));
    assert.ok(pinned.agent.capabilities.includes('coding'));
    assert.ok(pinned.agent.capabilities.includes('local_fs'));

    assert.throws(
      () => selectEngine(db, { member: 'agy', role: 'implementer', intent: 'implement', requiredCapabilities: ['coding', 'remote_cloud'] }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /missing_capability/.test(err.message),
    );
    assert.throws(
      () => selectEngine(db, { member: 'agy', role: 'reviewer', intent: 'review', requiredCapabilities: ['coding'] }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /missing_capability/.test(err.message),
    );

    setCooldown(db, 'agy', 120, 'HTTP 429');
    assert.throws(
      () => selectEngine(db, { member: 'agy', role: 'implementer', intent: 'implement' }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /cooldown_until/.test(err.message),
    );

    db.prepare('DELETE FROM cooldowns WHERE member = ?').run('agy');
    db.prepare("UPDATE agents SET status = 'offline', fail_streak = 3 WHERE id = 'agy'").run();
    assert.throws(
      () => selectEngine(db, { member: 'agy', role: 'implementer', intent: 'implement' }),
      (err) => err.code === 'ENGINE_UNAVAILABLE' && /offline/.test(err.message),
    );
  } finally {
    db.close();
  }
});

test('AGY native Neon High implement route uses stream-json stdin, resume --conversation, trackers, sandbox, and no argv prompt', async () => {
  const tmpDir = makeTempDir('collab-agy-neon-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');
    const trickyPrompt = 'Fix bug --yolo --mode=bypass\nLine2 $(whoami) && "quoted"';

    h.setScenario({
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.24' }),
        JSON.stringify({ event: 'assistant', message: { content: 'intermediate text must be ignored' } }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-neon-001',
            status: 'SUCCESS',
            response: 'Applied surgical fix cleanly.',
            denied_actions: [],
          },
        }),
      ],
    });

    const spawns = [];
    const res = await runEngineTurn(db, agyAgent, {
      cwd: h.workDir,
      prompt: trickyPrompt,
      intent: 'implement',
      cfg: h.cfg,
      trackKey: 'track-agy-1',
      sandboxProfile: 'implement',
      onSpawn: (info) => spawns.push(info),
    });

    assert.equal(res.ok, true);
    assert.equal(res.session_id, 'conv-neon-001');
    assert.equal(res.text, 'Applied surgical fix cleanly.');
    assert.ok(spawns.length >= 1 && Number.isInteger(spawns[0].pid) && spawns[0].pid > 0);

    const cap = h.readCapture();
    assert.deepEqual(cap.argv, [
      '--sandbox', '--mode', 'accept-edits',
      '--model', 'gemini-4-neon-high', '--effort', 'high',
      '--input-format', 'stream-json', '--output-format', 'stream-json',
    ]);
    assert.ok(!cap.argv.includes('acp'));
    assert.ok(!cap.argv.some((a) => a.includes('Fix bug') || a.includes('--yolo')));
    assert.equal(cap.stdin, formatAgyUserMessageLine(trickyPrompt));
    assert.equal(cap.stdin.endsWith('\n'), true);
    assert.equal(cap.stdin.trim().split('\n').length, 1);
    assert.deepEqual(JSON.parse(cap.stdin), { event: 'user', message: { content: trickyPrompt } });

    h.setScenario({
      stdoutLines: [
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-neon-001',
            status: 'SUCCESS',
            response: 'Resumed conversation cleanly.',
            denied_actions: [],
          },
        }),
      ],
    });

    const resumed = await runEngineTurn(db, agyAgent, {
      cwd: h.workDir,
      prompt: 'Continue editing tests',
      intent: 'implement',
      sessionId: 'conv-neon-001',
      cfg: h.cfg,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.session_id, 'conv-neon-001');
    const resumeCap = h.readCapture();
    assert.deepEqual(resumeCap.argv.slice(-2), ['--conversation', 'conv-neon-001']);

    // AGY steer preserves queued_note without spawning native writes
    h.setScenario({ stdoutLines: [] });
    const steered = await steerEngine(db, {
      id: 't_agy_steer',
      member: 'agy',
      role: 'implementer',
      status: 'needs_human',
      session_id: 'conv-neon-001',
      project_dir: h.workDir,
      constraints: { intent: 'implement' },
    }, 'Keep edits minimal', h.cfg);
    assert.equal(steered.ok, true);
    assert.equal(steered.transport, 'queued_note');
    assert.equal(h.readCapture(), null);

    await assert.rejects(
      () => runAgyNativeImplementTurn({ cwd: h.workDir, prompt: 'test', intent: 'review', cfg: h.cfg }),
      (err) => err.code === 'INTENT_UNSUPPORTED',
    );
    await assert.rejects(
      () => runAgyNativeImplementTurn({ cwd: h.workDir, prompt: 'test', intent: 'implement', sandboxProfile: 'review', cfg: h.cfg }),
      (err) => err.code === 'SANDBOX_PROFILE_CONFLICT',
    );
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'test', intent: 'implement', sandboxProfile: 'review', cfg: h.cfg }),
      (err) => err.code === 'SANDBOX_PROFILE_CONFLICT',
    );
    assert.equal(h.readCapture(), null);
    if (process.platform === 'win32') {
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'test', intent: 'implement', sandboxProfile: 'strict', cfg: h.cfg }),
        (err) => err.code === 'SANDBOX_OS_UNAVAILABLE',
      );
    }
    for (const badProfile of ['bogus', '', ['review'], ['implement'], { profile: 'implement' }, 123, true]) {
      await assert.rejects(
        () => runAgyNativeImplementTurn({ cwd: h.workDir, prompt: 'test', intent: 'implement', sandboxProfile: badProfile, cfg: h.cfg }),
        (err) => err.code === 'INVALID_SANDBOX_PROFILE',
      );
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'test', intent: 'implement', sandboxProfile: badProfile, cfg: h.cfg }),
        (err) => err.code === 'INVALID_SANDBOX_PROFILE',
      );
    }
    assert.equal(h.readCapture(), null);

    h.setScenario({ hangMs: 5000 });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'hang', intent: 'implement', cfg: h.cfg, stepMs: 200, totalMs: 400, heartbeatMs: 1000 }),
      (err) => err.code === 'TIMEOUT_STEP' || err.code === 'TIMEOUT_TOTAL',
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('ACP isolates a single response and only its bound incremental text can renew a default step', async t => {
  const tmpDir = makeTempDir('collab-acp-bound-');
  const db = openDb(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  });
  const h = createFakeAgyHarness(tmpDir);
  const agent = listAgents(db).find(a => a.id === 'agy');
  const turn = options => runEngineTurn(db, agent, {
    cwd: h.workDir, prompt: 'Review', intent: 'review', cfg: h.cfg, ...options,
  });
  // Observe actual Node timer renewals without sleeping for a production timeout.
  const schedule = globalThis.setTimeout;
  const renewals = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = schedule(fn, ms, ...args);
    if (ms === 180000 || ms === 300000) {
      const renew = timer.refresh.bind(timer);
      timer.refresh = () => { renewals.push(ms); return renew(); };
    }
    return timer;
  });
  const chunk = (text, sessionId) => ({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
  const own = text => chunk(text, 'acp-sess-1');
  for (const [sessionId, handshake] of [[null, {}], [null, {sessionId:' '}], ['acp-sess-1',{sessionId:'other'}], ['acp-sess-1',true], ['acp-sess-1',[]]]) {
    h.setScenario({ handshake });
    await assert.rejects(turn({sessionId}), e => e.code === 'ACP_FAILED');
    assert.ok(!h.readCapture().received.some(m => m.method === 'session/prompt'));
  }
  h.setScenario({ replay: true, updates: [chunk('foreign', 'child')] });
  await assert.rejects(turn({sessionId:'acp-sess-1'}), {code:'EMPTY_RESPONSE'});
  h.setScenario({ updates: [own('A'), own('A'), own(' '), chunk('wrong', 'child'), chunk('old CLI'), chunk('invalid', null)] });
  assert.equal((await turn()).text,'AA old CLI');
  assert.deepEqual(renewals, []);
  h.setScenario({ replay: true, updates: [own('A'), own('B')], late: true });
  assert.equal((await turn({ sessionId:'acp-sess-1', stepMs:180000 })).text, 'AB');
  assert.deepEqual(renewals, []);
  assert.equal((await turn({ sessionId:'acp-sess-1' })).text, 'AB');
  assert.deepEqual(renewals, [180000]);
  assert.equal(h.readCapture().received.filter(m => m.method === 'session/prompt').length, 1);

  const notice = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h13m16s.';
  h.setScenario({ updates: [own('PASS\n' + notice)] });
  assert.equal((await turn()).text, 'PASS\n' + notice);
  h.setScenario({ updates: [own(notice.slice(0, 12)), own(notice.slice(12))] });
  await assert.rejects(turn(), { code: 'RATE_LIMITED', is429: true });
  assert.equal(h.readCapture().received.filter(m => m.method === 'session/prompt').length, 1);
});

test('AGY ACP review route stays sandboxed plan-only, rejects writes, and enforces cross-family review policy', async () => {
  const tmpDir = makeTempDir('collab-agy-acp-');
  const db = openDb(':memory:');
  const hostKeys = [
    'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID',
    'CODEX_CI', 'GEMINI_CLI', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'ANTIGRAVITY_AGENT', 'AGY_SESSION_ID',
  ];
  const savedHostEnv = Object.fromEntries(hostKeys.map((k) => [k, process.env[k]]));
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');

    assert.throws(
      () => buildOfficialArgs('agy', { intent: 'implement' }),
      (err) => err.code === 'INTENT_UNSUPPORTED',
    );
    await assert.rejects(
      () => runOfficialCliTurn('agy', { cwd: h.workDir, prompt: 'write file', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'INTENT_UNSUPPORTED',
    );

    h.setScenario({ requestWritePermission: true });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, {
        cwd: h.workDir,
        prompt: 'Review this patch',
        intent: 'review',
        cfg: h.cfg,
      }),
      (err) => err.code === 'AGY_PERMISSION_DENIED',
    );

    const deniedCap = h.readCapture();
    assert.deepEqual(deniedCap.argv, ['--sandbox', '--mode', 'plan', 'acp', '--include-default-customizations=false']);
    const permReply = deniedCap.received.find((m) => m.id === 99);
    assert.deepEqual(permReply?.result, { outcome: { outcome: 'cancelled' } });

    // Ordinary read-only ACP review without permission requests succeeds
    h.setScenario({});
    const rev = await runEngineTurn(db, agyAgent, {
      cwd: h.workDir,
      prompt: 'Review this patch normally',
      intent: 'review',
      cfg: h.cfg,
    });
    assert.equal(rev.ok, true);
    assert.equal(rev.session_id, 'acp-sess-1');
    assert.equal(rev.text, 'ACP review verdict: ok');

    // Empty and incomplete AGY ACP reviews fail closed
    h.setScenario({ acpEmptyResponse: true });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Empty ACP', intent: 'review', cfg: h.cfg }),
      (err) => err.code === 'EMPTY_RESPONSE',
    );
    h.setScenario({ acpIncomplete: true });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Incomplete ACP', intent: 'review', cfg: h.cfg }),
      (err) => err.code === 'INCOMPLETE_TURN',
    );

    for (const k of hostKeys) delete process.env[k];
    await assert.rejects(
      () => runBlindReview(db, { repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'agy', execute: false, cfg: h.cfg }),
      (err) => err.code === 'SAME_FAMILY_REVIEW_FORBIDDEN',
    );
    await assert.rejects(
      () => runBlindReview(db, { repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'gemini', execute: false, cfg: h.cfg }),
      (err) => err.code === 'SAME_FAMILY_REVIEW_FORBIDDEN',
    );
  } finally {
    for (const k of hostKeys) {
      if (savedHostEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedHostEnv[k];
    }
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('AGY native fails closed on injection, invalid/missing/empty/duplicate/error/denied results even on exit 0, retains 429 cooldown, and redacts secrets', async () => {
  const tmpDir = makeTempDir('collab-agy-failclosed-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');

    for (const badId of ['--yolo', '-m', '../escape', 'a..b', 'bad id', 'line1\nline2', 'id;whoami', '   ', 'x', 123]) {
      assert.throws(() => validateAgyConversationId(badId), (err) => err.code === 'INVALID_SESSION_ID');
      assert.throws(() => buildAgyNativeImplementArgs({ sessionId: badId }), (err) => err.code === 'INVALID_SESSION_ID');
    }
    assert.throws(() => formatAgyUserMessageLine('   '), (err) => err.code === 'MISSING_PROMPT');
    if (process.platform === 'win32') {
      const opaqueCmd = path.join(h.workDir, 'opaque-agy.cmd');
      fs.writeFileSync(opaqueCmd, '@echo off\r\necho nope\r\n', 'utf8');
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, {
          cwd: h.workDir,
          prompt: 'Edit file',
          intent: 'implement',
          cfg: { appRoot: h.appRoot, integrations: { cliSessionProviders: { agy: { native_path: opaqueCmd } } } },
        }),
        (err) => err.code === 'CLI_SHELL_SHIM_FORBIDDEN',
      );
    }
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'ok', intent: 'implement', sessionId: '--yolo', cfg: h.cfg }),
      (err) => err.code === 'INVALID_SESSION_ID',
    );
    assert.equal(h.readCapture(), null);

    const failClosedCases = [
      { name: 'missing result with only assistant event', stdoutLines: [JSON.stringify({ event: 'assistant', message: { content: 'ignore me' } })], code: 'AGY_MISSING_RESULT' },
      { name: 'empty stdout', stdoutLines: [], code: 'AGY_MISSING_RESULT' },
      { name: 'invalid JSON line with secret', stdoutLines: ['NOT_JSON Bearer sk-ant-secret1234567890abcdef', JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_INVALID_STREAM' },
      { name: 'duplicate result events', stdoutLines: [
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'first', denied_actions: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-2', status: 'SUCCESS', response: 'second', denied_actions: [] } }),
      ], code: 'AGY_DUPLICATE_RESULT' },
      { name: 'non-SUCCESS status on exit 0', stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'ERROR', error: 'Boom Bearer secret_token_123456789', denied_actions: [] } })], code: 'AGY_RESULT_ERROR' },
      { name: 'empty response on SUCCESS exit 0', stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '   ', denied_actions: [] } })], code: 'AGY_EMPTY_RESPONSE' },
      { name: 'missing/unsafe conversation_id on exit 0', stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: '--bad', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_INVALID_RESULT' },
      { name: 'permission denied via denied_actions on SUCCESS exit 0', stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'partial', denied_actions: [{ tool: 'run_command', command: 'echo sk-proj-secret1234567890abcd' }] } })], code: 'AGY_PERMISSION_DENIED' },
      { name: 'malformed denied_actions type', stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: 'run_command' } })], code: 'AGY_INVALID_RESULT' },
      { name: 'stream error event on exit 0', stdoutLines: [JSON.stringify({ event: 'error', error: { message: 'Failed with api_key=super_secret_value_123' } })], code: 'AGY_STREAM_ERROR' },
      { name: 'stream error followed by clean result on exit 0', stdoutLines: [JSON.stringify({ event: 'error', error: { message: 'Busy' } }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result FAILED+success:false before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', status: 'FAILED', success: false }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result payload CANCELLED before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', payload: { status: 'CANCELLED', message: 'Aborted Bearer secret_token_123456789' } }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result nested result ok:false before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', result: { ok: false } }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result payload error before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', payload: { error: { message: 'Failed api_key=super_secret_value_123' } } }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result code:500 before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', code: 500 }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result status:500 before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', status: 500 }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'intermediate tool_result string status:500 before clean result', stdoutLines: [JSON.stringify({ event: 'tool_result', status: '500' }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'explicit failed event before clean result', stdoutLines: [JSON.stringify({ event: 'failed' }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
      { name: 'explicit cancelled event before clean result', stdoutLines: [JSON.stringify({ event: 'cancelled' }), JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } })], code: 'AGY_STREAM_ERROR' },
    ];

    for (const tc of failClosedCases) {
      h.setScenario({ exitCode: 0, stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply change', intent: 'implement', cfg: h.cfg }),
        (err) => {
          assert.equal(err.code, tc.code, `${tc.name}: expected ${tc.code}, got ${err.code} (${err.message})`);
          assert.ok(!err.message.includes('sk-ant-secret1234567890abcdef'), 'must redact anthropic token');
          assert.ok(!err.message.includes('secret_token_123456789'), 'must redact bearer token');
          assert.ok(!err.message.includes('sk-proj-secret1234567890abcd'), 'must redact denied action payload');
          assert.ok(!err.message.includes('super_secret_value_123'), 'must redact api_key value');
          return true;
        },
      );
    }

    const redacted = redactSecrets('Authorization: Bearer tok_1234567890 key=AIzaSyAbcdefghijklmnopqrstuvwxyz1234 {"token":"my_secret_tok"}');
    assert.ok(!redacted.includes('tok_1234567890'));
    assert.ok(!redacted.includes('AIzaSyAbcdefghijklmnopqrstuvwxyz1234'));
    assert.ok(!redacted.includes('my_secret_tok'));

    // Pinned AGY task hitting HTTP 429 records cooldown and NEVER silently fails over
    h.setScenario({
      exitCode: 1,
      stderr: 'HTTP 429 Too Many Requests; retry-after: 95; Bearer sk-proj-hidden999999999999999',
    });
    const task = createTask(db, {
      prompt: 'Edit module',
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
      requiredCapabilities: ['coding', 'local_fs'],
    });
    const failed = await executeTask(db, task.id, { intent: 'implement', cfg: h.cfg });
    assert.equal(failed.member, 'agy');
    assert.equal(failed.status, 'needs_human');
    assert.equal(failed.error_code, 'RATE_LIMITED');
    assert.ok(!String(failed.error_message || '').includes('sk-proj-hidden999999999999999'));
    const cdRow = db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get();
    assert.ok(cdRow && cdRow.until_at);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('Codex durable identity distinguishes routes, reuses unchanged receipts, and preserves legacy recovery', async () => {
  const tmpDir = makeTempDir('ch-route-v2-');
  const db = openDb(':memory:');
  const prev = process.env.COLLAB_HUB_ASTRA_REVIEW;
  try {
    delete process.env.COLLAB_HUB_ASTRA_REVIEW;
    const h = createFakeCodexHarness(tmpDir);
    const opts = { projectDir: h.workDir, member: 'codex', intent: 'review', role: 'reviewer', prompt: 'A'.repeat(18000) };
    const task = createTask(db, opts);
    const exec = (id, astraReview) => executeTask(db, id, { cfg: { ...h.cfg, astraReview } });
    const orphanFresh = (id) => db.prepare("UPDATE tasks SET status='orphaned', owner_pid=NULL, finished_at=NULL, session_id=NULL WHERE id=?").run(id);
    const orphanKeepSession = (id) => db.prepare("UPDATE tasks SET status='orphaned', owner_pid=NULL, finished_at=NULL WHERE id=?").run(id);

    const first = await exec(task.id, false);
    assert.equal(first.status, 'completed');
    assert.deepEqual(first.steps[0].output.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: null },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const firstCap = h.readCapture();
    assert.ok(firstCap.argv.includes('--model') && firstCap.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(!firstCap.argv.some((a) => a.includes('model_reasoning_effort')));
    assert.ok(!firstCap.argv.includes('resume'));

    // Crash after persisting the session must not turn fresh output into a new resume request.
    const interrupted = createTask(db, opts);
    const issued = await exec(interrupted.id, false);
    assert.equal(issued.status, 'completed');
    orphanKeepSession(interrupted.id);
    h.setScenario(null);
    const recovered = await exec(interrupted.id, true);
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.steps[0].input_hash, issued.steps[0].input_hash);
    assert.equal(recovered.steps[0].attempts, 1);
    assert.equal(h.readCapture(), null);

    orphanFresh(task.id);
    h.setScenario(null);
    const same = await exec(task.id, false);
    assert.equal(same.status, 'completed');
    assert.equal(same.steps[0].attempts, 1);
    assert.equal(h.readCapture(), null, 'unchanged fresh route should reuse the completed receipt');

    orphanFresh(task.id);
    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '长'.repeat(16000) } }),
      JSON.stringify({ type: 'turn.completed' }),
    ] });
    const switched = await exec(task.id, true);
    assert.equal(switched.status, 'completed');
    assert.equal(switched.steps[0].attempts, 2);
    assert.equal(switched.steps[0].output._truncated, true);
    assert.ok(Buffer.byteLength(switched.steps[0].output_json) <= 32768);
    assert.equal(switched.steps[0].output.session_id, 'codex-thread-1');
    assert.ok(switched.steps[0].output.text.startsWith('长'));
    assert.notEqual(switched.steps[0].input_hash, first.steps[0].input_hash);
    assert.deepEqual(switched.steps[0].output.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: 'xhigh' },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const switchedCap = h.readCapture();
    assert.ok(switchedCap.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(switchedCap.argv.includes('model_reasoning_effort="xhigh"'));
    assert.ok(!switchedCap.argv.includes('resume'));

    // Resume turn never forces model or effort; snapshot and step hash match actual resume argv.
    const resumeTask = createTask(db, opts);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('codex-thread-1', resumeTask.id);
    h.setScenario(null);
    const resumed = await exec(resumeTask.id, true);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.steps[0].attempts, 1);
    assert.notEqual(resumed.steps[0].input_hash, first.steps[0].input_hash);
    assert.notEqual(resumed.steps[0].input_hash, switched.steps[0].input_hash);
    assert.deepEqual(resumed.steps[0].output.model_route, {
      requested: { model: null, effort: null },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const resumeCap = h.readCapture();
    assert.ok(resumeCap.argv.includes('resume'));
    assert.ok(resumeCap.argv.includes('codex-thread-1'), 'keep same-member resume semantics');
    assert.ok(!resumeCap.argv.includes('--model'));
    assert.ok(!resumeCap.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(!resumeCap.argv.some((a) => a.includes('model_reasoning_effort')));

    orphanKeepSession(resumeTask.id);
    h.setScenario(null);
    const resumedSame = await exec(resumeTask.id, true);
    assert.equal(resumedSame.status, 'completed');
    assert.equal(resumedSame.steps[0].attempts, 1);
    assert.equal(h.readCapture(), null, 'unchanged resume route should reuse the completed receipt');

    // Seed a pre-upgrade task using its old hash, with no model receipt at all.
    const old = createTask(db, { ...opts, prompt: 'legacy' });
    delete old.constraints.engine_input_version;
    kvSetLossless(db, 'constraints:' + old.id, old.constraints);
    const input = { prompt: old.prompt, intent: 'review', round: 0, member: 'codex' };
    await runDurableStep(db, old.id, 'exec:review:r0', 'engine_turn', input, async () => ({ ok: true, text: 'already ran' }));
    h.setScenario(null);
    const restored = await exec(old.id, true);
    assert.equal(restored.status, 'completed');
    assert.equal(restored.steps[0].attempts, 1);
    assert.equal(restored.steps[0].output.model_route, undefined);
    assert.equal(h.readCapture(), null, 'upgrade must not re-dispatch legacy completed turns');
  } finally {
    if (prev === undefined) delete process.env.COLLAB_HUB_ASTRA_REVIEW;
    else process.env.COLLAB_HUB_ASTRA_REVIEW = prev;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('Codex Astra XHigh blind review opt-in applies only to review when COLLAB_HUB_ASTRA_REVIEW=1', async () => {
  const tmpDir = makeTempDir('collab-codex-astra-');
  const db = openDb(':memory:');
  const prevEnv = process.env.COLLAB_HUB_ASTRA_REVIEW;
  try {
    const defaultReviewArgs = buildOfficialArgs('codex', { intent: 'review', env: {} });
    const defaultModelIdx = defaultReviewArgs.indexOf('--model');
    assert.ok(defaultModelIdx >= 0 && defaultReviewArgs[defaultModelIdx + 1] === CODEX_PINNED_MODEL);
    assert.ok(!defaultReviewArgs.some((a) => a.includes('model_reasoning_effort')));
    assert.ok(defaultReviewArgs.includes('read-only'));

    const disabledReviewArgs = buildOfficialArgs('codex', { intent: 'review', env: { COLLAB_HUB_ASTRA_REVIEW: '0' }, cfg: { astraReview: true } });
    const disabledModelIdx = disabledReviewArgs.indexOf('--model');
    assert.ok(disabledModelIdx >= 0 && disabledReviewArgs[disabledModelIdx + 1] === CODEX_PINNED_MODEL);
    assert.ok(!disabledReviewArgs.some((a) => a.includes('model_reasoning_effort')));

    const astraReviewArgs = buildOfficialArgs('codex', { intent: 'review', env: { COLLAB_HUB_ASTRA_REVIEW: '1' } });
    assert.ok(astraReviewArgs.includes('read-only'));
    assert.ok(astraReviewArgs.includes('exec'));
    const modelIdx = astraReviewArgs.indexOf('--model');
    assert.ok(modelIdx >= 0 && astraReviewArgs[modelIdx + 1] === CODEX_PINNED_MODEL);
    assert.ok(astraReviewArgs.includes('model_reasoning_effort="xhigh"'));

    const implementArgs = buildOfficialArgs('codex', { intent: 'implement', env: { COLLAB_HUB_ASTRA_REVIEW: '1' } });
    assert.ok(implementArgs.includes('workspace-write'));
    const implModelIdx = implementArgs.indexOf('--model');
    assert.ok(implModelIdx >= 0 && implementArgs[implModelIdx + 1] === CODEX_PINNED_MODEL);
    assert.ok(!implementArgs.some((a) => a.includes('model_reasoning_effort')));

    const resumeReviewArgs = buildOfficialArgs('codex', { intent: 'review', sessionId: 'codex-thread-1', env: { COLLAB_HUB_ASTRA_REVIEW: '1' }, cfg: { astraReview: true } });
    assert.ok(!resumeReviewArgs.includes('--model'));
    assert.ok(!resumeReviewArgs.includes(CODEX_PINNED_MODEL));
    assert.ok(!resumeReviewArgs.some((a) => a.includes('model_reasoning_effort')));
    assert.ok(resumeReviewArgs.includes('resume') && resumeReviewArgs.includes('codex-thread-1'));

    const resumeImplArgs = buildOfficialArgs('codex', { intent: 'implement', sessionId: 'codex-thread-1', env: {} });
    assert.ok(!resumeImplArgs.includes('--model'));
    assert.ok(!resumeImplArgs.includes(CODEX_PINNED_MODEL));
    assert.ok(!resumeImplArgs.some((a) => a.includes('model_reasoning_effort')));
    assert.ok(resumeImplArgs.includes('resume') && resumeImplArgs.includes('codex-thread-1'));

    const h = createFakeCodexHarness(tmpDir);
    const codexAgent = listAgents(db).find((a) => a.id === 'codex');

    process.env.COLLAB_HUB_ASTRA_REVIEW = '1';
    const rev = await runEngineTurn(db, codexAgent, {
      cwd: h.workDir,
      prompt: 'Blind review diff',
      intent: 'review',
      cfg: h.cfg,
    });
    assert.equal(rev.ok, true);
    assert.equal(rev.text, 'Codex review: PASS');
    assert.deepEqual(rev.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: 'xhigh' },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const capReview = h.readCapture();
    assert.ok(capReview.argv.includes('read-only'));
    assert.ok(capReview.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(capReview.argv.includes('model_reasoning_effort="xhigh"'));
    assert.equal(capReview.hasAstraEnv, false);

    const imp = await runEngineTurn(db, codexAgent, {
      cwd: h.workDir,
      prompt: 'Implement change',
      intent: 'implement',
      cfg: h.cfg,
    });
    assert.equal(imp.ok, true);
    assert.deepEqual(imp.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: null },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const capImpl = h.readCapture();
    assert.ok(capImpl.argv.includes('workspace-write'));
    assert.ok(capImpl.argv.includes('--model') && capImpl.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(!capImpl.argv.some((a) => a.includes('model_reasoning_effort')));

    delete process.env.COLLAB_HUB_ASTRA_REVIEW;
    const revDefault = await runEngineTurn(db, codexAgent, {
      cwd: h.workDir,
      prompt: 'Default review diff',
      intent: 'review',
      cfg: h.cfg,
    });
    assert.equal(revDefault.ok, true);
    assert.deepEqual(revDefault.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: null },
      observed: { model: null, effort: null },
      verification: 'unknown',
    });
    const capDefault = h.readCapture();
    assert.ok(capDefault.argv.includes('--model') && capDefault.argv.includes(CODEX_PINNED_MODEL));
    assert.ok(!capDefault.argv.some((a) => a.includes('model_reasoning_effort')));

    // Structured model verification distinguishes matched, unknown (no text/thread inference), and mismatch.
    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'x', model: 'not-turn-metadata' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'model: pretend' } }),
      JSON.stringify({ type: 'turn.completed', model: CODEX_PINNED_MODEL, reasoning_effort: 'xhigh' }),
    ] });
    const matched = await runOfficialCliTurn('codex', { cwd: h.workDir, prompt: 'review', cfg: { ...h.cfg, astraReview: true } });
    assert.deepEqual(matched.model_route, {
      requested: rev.model_route.requested,
      observed: { model: CODEX_PINNED_MODEL, effort: 'xhigh' },
      verification: 'matched',
    });

    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'x2', model: CODEX_PINNED_MODEL }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `model: ${CODEX_PINNED_MODEL}` } }),
      JSON.stringify({ type: 'turn.completed' }),
    ] });
    const unknown = await runOfficialCliTurn('codex', { cwd: h.workDir, prompt: 'review', cfg: { ...h.cfg, astraReview: true } });
    assert.deepEqual(unknown.model_route, {
      requested: rev.model_route.requested,
      observed: { model: null, effort: null },
      verification: 'unknown',
    });

    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'x3', model: CODEX_PINNED_MODEL }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `model: ${CODEX_PINNED_MODEL}` } }),
      JSON.stringify({ type: 'turn.completed', model: 'different-model', reasoning_effort: 'medium' }),
    ] });
    await assert.rejects(
      () => runOfficialCliTurn('codex', { cwd: h.workDir, prompt: 'review', cfg: { ...h.cfg, astraReview: true } }),
      (err) => err.code === 'MODEL_MISMATCH'
        && err.model_route?.verification === 'mismatch'
        && err.model_route?.observed?.model === 'different-model'
        && err.model_route?.observed?.effort === 'medium',
    );

    const done = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
      JSON.stringify({ type: 'turn.completed', model: CODEX_PINNED_MODEL }),
    ];
    for (const [stdoutLines, exitCode, errorCode] of [
      [done, 1, 'CLI_EXIT_FAILED'],
      [[...done, done[1]], 0, 'DUPLICATE_TURN'],
    ]) {
      h.setScenario({ stdoutLines, exitCode });
      await assert.rejects(
        () => runOfficialCliTurn('codex', { cwd: h.workDir, prompt: 'review', cfg: h.cfg }),
        err => err.code === errorCode,
      );
    }

    // Empty and incomplete Codex reviews must not be accepted as success
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ type: 'thread.started', thread_id: 'codex-empty-1' }),
        JSON.stringify({ type: 'turn.completed' }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, codexAgent, { cwd: h.workDir, prompt: 'Empty review', intent: 'review', cfg: h.cfg }),
      (err) => err.code === 'EMPTY_RESPONSE',
    );
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ type: 'thread.started', thread_id: 'codex-inc-1' }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'partial review without completion' } }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, codexAgent, { cwd: h.workDir, prompt: 'Incomplete review', intent: 'review', cfg: h.cfg }),
      (err) => err.code === 'INCOMPLETE_TURN',
    );
    h.setScenario(null);
  } finally {
    if (prevEnv === undefined) delete process.env.COLLAB_HUB_ASTRA_REVIEW;
    else process.env.COLLAB_HUB_ASTRA_REVIEW = prevEnv;
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('AGY native fails on session/model mismatch, permission_denied, result error, and cleans scratch on exceptions in both official CLI paths', async () => {
  const tmpDir = makeTempDir('collab-agy-regress-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');
    const turnTmpDir = path.join(h.appRoot, 'data', 'turn-tmp');
    const countScratchDirs = () => (fs.existsSync(turnTmpDir) ? fs.readdirSync(turnTmpDir).length : 0);

    // Matching reported model succeeds
    h.setScenario({
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.24', model: 'gemini-4-neon-high' }),
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-match-1',
            model: 'gemini-4-neon-high',
            status: 'SUCCESS',
            response: 'Model matched.',
            denied_actions: [],
          },
        }),
      ],
    });
    const matched = await runEngineTurn(db, agyAgent, {
      cwd: h.workDir,
      prompt: 'Resume matching session',
      intent: 'implement',
      sessionId: 'conv-match-1',
      cfg: h.cfg,
    });
    assert.equal(matched.ok, true);
    assert.equal(matched.session_id, 'conv-match-1');
    assert.equal(countScratchDirs(), 0);

    // Session mismatch vs requested fails closed
    h.setScenario({
      stdoutLines: [
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-other-999',
            status: 'SUCCESS',
            response: 'Wrong conversation returned.',
            denied_actions: [],
          },
        }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, {
        cwd: h.workDir,
        prompt: 'Continue session',
        intent: 'implement',
        sessionId: 'conv-requested-1',
        cfg: h.cfg,
      }),
      (err) => err.code === 'AGY_SESSION_MISMATCH',
    );
    assert.equal(countScratchDirs(), 0);

    // Reported model mismatch in init, assistant, or result fails closed and redacts secrets
    const modelMismatchCases = [
      {
        name: 'result payload model mismatch',
        stdoutLines: [
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-m1',
              model: 'gemini-3-flash',
              status: 'SUCCESS',
              response: 'Done',
              denied_actions: [],
            },
          }),
        ],
      },
      {
        name: 'init frame model mismatch',
        stdoutLines: [
          JSON.stringify({ event: 'init', version: '1.5.24', model: 'gemini-4-neon-low' }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-m2',
              status: 'SUCCESS',
              response: 'Done',
              denied_actions: [],
            },
          }),
        ],
      },
      {
        name: 'assistant message model mismatch with secret',
        stdoutLines: [
          JSON.stringify({ event: 'assistant', message: { model: 'Bearer sk-ant-secret1234567890abcdef', content: 'hi' } }),
          JSON.stringify({
            event: 'result',
            result: {
              conversation_id: 'conv-m3',
              status: 'SUCCESS',
              response: 'Done',
              denied_actions: [],
            },
          }),
        ],
      },
      {
        name: 'init payload isolated model mismatch',
        stdoutLines: [
          JSON.stringify({ event: 'init', payload: { model: 'gemini-3-flash' } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-m4p', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
        ],
      },
      {
        name: 'init payload.metadata isolated model mismatch',
        stdoutLines: [
          JSON.stringify({ event: 'init', payload: { metadata: { model: 'gemini-3-flash' } } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-m5p', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
        ],
      },
      {
        name: 'result config model mismatch',
        stdoutLines: [
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-m6p', config: { model: 'gemini-3-flash' }, status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
        ],
      },
    ];
    for (const tc of modelMismatchCases) {
      h.setScenario({ stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => {
          assert.equal(err.code, 'AGY_MODEL_MISMATCH', `${tc.name}: got ${err.code} (${err.message})`);
          assert.ok(!err.message.includes('sk-ant-secret1234567890abcdef'));
          return true;
        },
      );
      assert.equal(countScratchDirs(), 0);
    }

    // permission_denied stream event and SUCCESS+error payload both fail closed
    h.setScenario({
      stdoutLines: [
        JSON.stringify({ event: 'permission_denied', detail: 'Blocked run_command' }),
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-pd', status: 'SUCCESS', response: 'Done', denied_actions: [] },
        }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'AGY_PERMISSION_DENIED',
    );

    h.setScenario({
      stdoutLines: [
        JSON.stringify({
          event: 'result',
          result: { conversation_id: 'conv-err', status: 'SUCCESS', error: 'hidden error', response: 'Done', denied_actions: [] },
        }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'AGY_RESULT_ERROR',
    );

    // Structured 429/code/status with generic "Busy" message preserves RATE_LIMITED + retry_after_s (event.error and result.error)
    const structured429Cases = [
      {
        name: 'event.error structured numeric 429',
        stdoutLines: [JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } })],
        expectedRetry: 95,
      },
      {
        name: 'event.error top-level status RESOURCE_EXHAUSTED with ms retry',
        stdoutLines: [JSON.stringify({ event: 'error', status: 'RESOURCE_EXHAUSTED', message: 'Busy', retry_after_ms: 80000 })],
        expectedRetry: 80,
      },
      {
        name: 'result non-SUCCESS with structured 429 error',
        stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-429-1', status: 'ERROR', error: { status: 429, message: 'Busy', retry_after_s: 110 } } })],
        expectedRetry: 110,
      },
      {
        name: 'result SUCCESS with structured 429 error',
        stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-429-2', status: 'SUCCESS', error: { code: 'TOO_MANY_REQUESTS', message: 'Busy', retry_after: '70' }, response: 'ok', denied_actions: [] } })],
        expectedRetry: 70,
      },
      {
        name: 'generic stream error then structured 429 error then clean result on exit 0',
        stdoutLines: [
          JSON.stringify({ event: 'error', error: { message: 'Busy' } }),
          JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-429-3', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'generic stream error then structured 429 error on nonzero exit',
        exitCode: 1,
        stdoutLines: [
          JSON.stringify({ event: 'error', error: { message: 'Busy' } }),
          JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'generic stream error then structured 429 result error on exit 0',
        stdoutLines: [
          JSON.stringify({ event: 'error', error: { message: 'Busy' } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-429-4', status: 'ERROR', error: { code: 429, message: 'Busy', retry_after_s: 105 } } }),
        ],
        expectedRetry: 105,
      },
      {
        name: 'generic stream error then structured 429 result error on nonzero exit',
        exitCode: 1,
        stdoutLines: [
          JSON.stringify({ event: 'error', error: { message: 'Busy' } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-429-5', status: 'ERROR', error: { code: 429, message: 'Busy', retry_after_s: 105 } } }),
        ],
        expectedRetry: 105,
      },
    ];
    for (const tc of structured429Cases) {
      db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
      h.setScenario({ exitCode: tc.exitCode ?? 0, stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === 'RATE_LIMITED' && err.is429 === true && err.retry_after_s === tc.expectedRetry,
      );
      const cdRow = db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get();
      assert.ok(cdRow && cdRow.until_at, `${tc.name}: expected cooldown`);
    }
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();

    // Explicit denied result/frame variants reject with AGY_PERMISSION_DENIED
    const deniedResultCases = [
      [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-1', status: 'DENIED', response: 'Blocked' } })],
      [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-2', status: 'SUCCESS', denied: true, response: 'ok', denied_actions: [] } })],
      [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-3', status: 'SUCCESS', error: { code: 'PERMISSION_DENIED', message: 'Policy blocked' }, response: 'ok', denied_actions: [] } })],
      [JSON.stringify({ event: 'result', denied_actions: [{ tool: 'write_file' }], result: { conversation_id: 'conv-den-4', status: 'SUCCESS', response: 'ok', denied_actions: [] } })],
      [
        JSON.stringify({ event: 'tool_result', denied: true, detail: 'Blocked write_file' }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-5', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'tool_result', status: 'DENIED', message: 'Blocked Bearer sk-ant-secret1234567890abcdef' }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-6', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'tool_result', code: 'PERMISSION_DENIED' }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-7', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'tool_result', payload: { status: 'FORBIDDEN' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-8', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
      ],
      [JSON.stringify({ event: 'result', status: 'DENIED', result: { conversation_id: 'conv-den-9', status: 'SUCCESS', response: 'ok', denied_actions: [] } })],
      [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-den-10', status: 'SUCCESS', code: 'FORBIDDEN', response: 'ok', denied_actions: [] } })],
    ];
    for (const stdoutLines of deniedResultCases) {
      h.setScenario({ exitCode: 0, stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === 'AGY_PERMISSION_DENIED' && !err.message.includes('sk-ant-secret1234567890abcdef'),
      );
    }

    // AGY_PERMISSION_DENIED emits only allowlisted tool names + lexical read_scope for read_file, never raw paths/labels/body
    const insidePath = path.join(h.workDir, 'src', 'inside-secret.mjs');
    const insideDotDotName = path.join(h.workDir, '..dotfile-inside.txt');
    const insideSubTraversal = `${h.workDir}${path.sep}sub${path.sep}..${path.sep}kept-inside.mjs`;
    const siblingPath = path.join(path.dirname(h.workDir), `${path.basename(h.workDir)}-sibling`, 'outside-secret.env');
    const escapeTraversalPath = `${h.workDir}${path.sep}sub${path.sep}..${path.sep}..${path.sep}escaped-secret.env`;
    const mixedFlavorPath = process.platform === 'win32' ? '/etc/mixed-secret.conf' : 'C:\\mixed-secret.conf';
    const mkDeniedResult = (deniedActions) => [JSON.stringify({
      event: 'result',
      result: { conversation_id: 'conv-scope', status: 'SUCCESS', response: 'RAW_RESPONSE_BODY', denied_actions: deniedActions },
    })];
    const deniedScopeCases = [
      {
        name: 'untyped denial must not borrow read_file from the enclosing result',
        stdoutLines: [JSON.stringify({ event: 'result', result: {
          tool: 'read_file', denied_actions: [{ path: insidePath }], status: 'SUCCESS', conversation_id: 'conv-scope',
        } })],
        mustInclude: ['unknown', 'read_scope=unknown'],
      },
      {
        name: 'untyped action remains visible as unknown alongside a read',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: insidePath }, {}]),
        mustInclude: ['read_file, unknown', 'read_scope=unknown'],
      },
      {
        name: 'conflicting tool and action cannot establish read scope',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', action: 'write_file', path: insidePath }]),
        mustInclude: ['read_scope=unknown'],
      },
      {
        name: 'conflicting nested denial tool cannot establish read scope',
        stdoutLines: [JSON.stringify({ event: 'tool_result', denied: true, tool: 'read_file', path: insidePath, error: { tool: 'write_file' } })],
        mustInclude: ['read_scope=unknown'],
      },
      {
        name: 'read_file inside tree via direct path',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: insidePath, detail: 'RAW_DENIAL_DETAIL' }]),
        mustInclude: ['read_file', 'read_scope=inside_tree'],
      },
      {
        name: 'read_file inside tree dotdot-prefixed filename via input.file_path',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', input: { file_path: insideDotDotName }, reason: 'RAW_DENIAL_DETAIL' }]),
        mustInclude: ['read_file', 'read_scope=inside_tree'],
      },
      {
        name: 'read_file inside tree with lexical in-tree .. via args.filePath',
        stdoutLines: mkDeniedResult([{ action: 'read_file', args: { filePath: insideSubTraversal } }]),
        mustInclude: ['read_file', 'read_scope=inside_tree'],
      },
      {
        name: 'read_file sibling prefix dir is outside_tree',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: siblingPath, detail: 'RAW_DENIAL_DETAIL' }]),
        mustInclude: ['read_file', 'read_scope=outside_tree'],
      },
      {
        name: 'read_file lexical traversal escaping cwd is outside_tree',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', input: { path: escapeTraversalPath }, message: 'RAW_DENIAL_DETAIL' }]),
        mustInclude: ['read_file', 'read_scope=outside_tree'],
      },
      {
        name: 'read_file relative path stays unknown',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: 'src/rel-secret.mjs' }]),
        mustInclude: ['read_file', 'read_scope=unknown'],
      },
      {
        name: 'read_file ignores command/prose paths and stays unknown',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', command: `cat ${insidePath}`, detail: `Blocked ${insidePath}` }]),
        mustInclude: ['read_file', 'read_scope=unknown'],
      },
      {
        name: 'read_file mixed posix/win32 path stays unknown',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: mixedFlavorPath }]),
        mustInclude: ['read_file', 'read_scope=unknown'],
      },
      {
        name: 'read_file ambiguous conflicting paths stay unknown',
        stdoutLines: mkDeniedResult([{ tool: 'read_file', path: insidePath, input: { file_path: siblingPath } }]),
        mustInclude: ['read_file', 'read_scope=unknown'],
      },
      {
        name: 'multiple denied actions prefer read_scope=unknown',
        stdoutLines: mkDeniedResult([
          { tool: 'read_file', path: insidePath },
          { tool: 'write_file', path: insidePath },
        ]),
        mustInclude: ['read_file', 'write_file', 'read_scope=unknown'],
      },
      {
        name: 'non-allowlisted tool emits unknown without leaking raw label or path',
        stdoutLines: mkDeniedResult([{ tool: 'secret_custom_tool', path: insidePath, detail: 'RAW_DENIAL_DETAIL' }]),
        mustInclude: ['unknown'],
        mustExclude: ['read_scope='],
      },
      {
        name: 'explicit permission_denied event never leaks raw detail or path',
        stdoutLines: [JSON.stringify({ event: 'permission_denied', detail: `RAW_DENIAL_DETAIL ${siblingPath}` })],
        mustInclude: ['AGY native permission denied'],
        mustExclude: ['read_scope='],
      },
      {
        name: 'explicit denied flag with non-allowlisted tool emits unknown without leaking raw label/message',
        stdoutLines: [JSON.stringify({ event: 'tool_result', denied: true, tool: 'secret_custom_tool', message: `RAW_DENIAL_DETAIL ${insidePath}` })],
        mustInclude: ['unknown'],
        mustExclude: ['read_scope='],
      },
      {
        name: 'explicit denied flag with read_file emits lexical read_scope without leaking path/message',
        stdoutLines: [JSON.stringify({ event: 'tool_result', status: 'DENIED', tool: 'read_file', args: { file_path: siblingPath }, message: `RAW_DENIAL_DETAIL ${siblingPath}` })],
        mustInclude: ['read_file', 'read_scope=outside_tree'],
      },
    ];
    const forbiddenLeaks = [
      insidePath, siblingPath, escapeTraversalPath, mixedFlavorPath,
      'inside-secret.mjs', '..dotfile-inside.txt', 'kept-inside.mjs',
      'outside-secret.env', 'escaped-secret.env', 'rel-secret.mjs', 'mixed-secret.conf',
      'secret_custom_tool', 'RAW_DENIAL_DETAIL', 'RAW_RESPONSE_BODY',
    ];
    for (const tc of deniedScopeCases) {
      h.setScenario({ exitCode: 0, stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => {
          assert.equal(err.code, 'AGY_PERMISSION_DENIED', `${tc.name}: got ${err.code} (${err.message})`);
          for (const tok of tc.mustInclude) {
            assert.ok(err.message.includes(tok), `${tc.name}: expected "${tok}" in "${err.message}"`);
          }
          for (const tok of (tc.mustExclude || [])) {
            assert.ok(!err.message.includes(tok), `${tc.name}: unexpected "${tok}" in "${err.message}"`);
          }
          for (const leak of forbiddenLeaks) {
            assert.ok(!err.message.includes(leak), `${tc.name}: leaked "${leak}" in "${err.message}"`);
          }
          return true;
        },
      );
    }

    // Allowed permission frames, legitimate progress, and arbitrary tool output mentioning failure/model still succeed
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'progress', status: 'IN_PROGRESS', message: 'Applying edit' }),
        JSON.stringify({ event: 'permission', status: 'PERMISSION_ALLOWED', detail: 'Allowed permission for edit' }),
        JSON.stringify({ event: 'tool_result', status: 'SUCCESS', output: 'fixture code: PERMISSION_DENIED status=FAILED model=gemini-3-flash' }),
        JSON.stringify({ event: 'tool_result', status: 'SUCCESS', payload: { output: { model: 'gemini-3-flash', conversation_id: 'conv-fake', status: 'FAILED' } } }),
        JSON.stringify({ event: 'assistant', message: { content: 'Handled permission denied error in logs.' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-allow-1', status: 'SUCCESS', response: 'Resolved permission denied case.', denied_actions: [] } }),
      ],
    });
    const allowedRes = await runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg });
    assert.equal(allowedRes.ok, true);
    assert.equal(allowedRes.session_id, 'conv-allow-1');

    // Contradictory result envelopes on exit 0 fail closed as AGY_RESULT_ERROR (never false RATE_LIMITED)
    const contradictoryResultCases = [
      { name: 'outer status ERROR with inner SUCCESS', frame: { event: 'result', status: 'ERROR', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'outer status FAILED with inner response mentioning 429', frame: { event: 'result', status: 'FAILED', message: 'Failed Bearer sk-ant-secret1234567890abcdef', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Explained HTTP 429 retry-after: 95' } } },
      { name: 'outer success:false', frame: { event: 'result', success: false, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'inner success:false', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', success: false, response: 'ok' } } },
      { name: 'outer ok:false', frame: { event: 'result', ok: false, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'inner ok:false', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', ok: false, response: 'ok' } } },
      { name: 'inner failed:true', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', failed: true, response: 'ok' } } },
      { name: 'outer code ERROR', frame: { event: 'result', code: 'ERROR', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'inner code FAILED', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 'FAILED', response: 'ok' } } },
      { name: 'inner non-zero exit code 1', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 1, response: 'ok' } } },
      { name: 'inner non-success HTTP code 500', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 500, response: 'ok' } } },
      { name: 'outer non-success http_status 503', frame: { event: 'result', http_status: 503, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'inner non-success status_code 400', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', status_code: 400, response: 'ok' } } },
      { name: 'inner HTTP status_code 0 rejected', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', status_code: 0, response: 'ok' } } },
      { name: 'inner non-zero error_code', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', error_code: 'INTERNAL_ERROR', response: 'ok' } } },
      { name: 'inner HTTP-like error_code 200 rejected', frame: { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', error_code: 200, response: 'ok' } } },
      { name: 'payload status FAILED and ok:false with inner SUCCESS', frame: { event: 'result', payload: { status: 'FAILED', ok: false }, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
      { name: 'payload error with inner SUCCESS', frame: { event: 'result', payload: { error: { message: 'Payload error Bearer sk-ant-secret1234567890abcdef' } }, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } } },
    ];
    for (const tc of contradictoryResultCases) {
      h.setScenario({ exitCode: 0, stdoutLines: [JSON.stringify(tc.frame)] });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => {
          assert.equal(err.code, 'AGY_RESULT_ERROR', `${tc.name}: expected AGY_RESULT_ERROR, got ${err.code} (${err.message})`);
          assert.ok(!err.message.includes('sk-ant-secret1234567890abcdef'));
          return true;
        },
      );
    }

    // Structured 429 signals on outer frame, nested result, intermediate tool_result, or duplicate result reject with strongest cooldown
    const cleanOkResult = JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } });
    const structured429ContradictionCases = [
      {
        name: 'result SUCCESS with inner code:429 and retry_after_s without .error',
        stdoutLines: [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 429, retry_after_s: 95, response: 'ok' } })],
        expectedRetry: 95,
      },
      {
        name: 'result outer status:429 with inner SUCCESS',
        stdoutLines: [JSON.stringify({ event: 'result', status: 429, retry_after_s: 85, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } })],
        expectedRetry: 85,
      },
      {
        name: 'result outer code:429 with inner SUCCESS',
        stdoutLines: [JSON.stringify({ event: 'result', code: 429, retry_after_s: 90, result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } })],
        expectedRetry: 90,
      },
      {
        name: 'intermediate tool_result status:429 before clean result',
        stdoutLines: [JSON.stringify({ event: 'tool_result', status: 429, retry_after_s: 70 }), cleanOkResult],
        expectedRetry: 70,
      },
      {
        name: 'intermediate tool_result code:429 before clean result',
        stdoutLines: [JSON.stringify({ event: 'tool_result', code: 429, retry_after_s: 75 }), cleanOkResult],
        expectedRetry: 75,
      },
      {
        name: 'intermediate tool_result nested result code:429 before clean result',
        stdoutLines: [JSON.stringify({ event: 'tool_result', result: { code: 429, retry_after_s: 80 } }), cleanOkResult],
        expectedRetry: 80,
      },
      {
        name: 'intermediate tool_result nested structured error 429 before clean result',
        stdoutLines: [JSON.stringify({ event: 'tool_result', result: { error: { status: 429, message: 'Busy', retry_after_s: 88 } } }), cleanOkResult],
        expectedRetry: 88,
      },
      {
        name: 'strongest retry_after_s kept when later frame has larger cooldown',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', code: 429, retry_after_s: 30 }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 429, retry_after_s: 95, response: 'ok' } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'strongest retry_after_s kept when earlier frame has larger cooldown',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', code: 429, retry_after_s: 95 }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 429, retry_after_s: 30, response: 'ok' } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'duplicate result with structured 429 keeps RATE_LIMITED and cooldown',
        stdoutLines: [
          cleanOkResult,
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', code: 429, retry_after_s: 95, response: 'ok' } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'mixed tool_result outer ok:false + payload FAILED HTTP 429 before clean result',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', ok: false, payload: { status: 'FAILED', message: 'HTTP 429', retry_after_s: 95 } }),
          cleanOkResult,
        ],
        expectedRetry: 95,
      },
      {
        name: 'event:error generic outer message + payload detail HTTP 429 before clean result',
        stdoutLines: [
          JSON.stringify({ event: 'error', message: 'Request failed', payload: { detail: 'HTTP 429 Too Many Requests', retry_after_s: 95 } }),
          cleanOkResult,
        ],
        expectedRetry: 95,
      },
      {
        name: 'mixed result outer ok:false + inner FAILED detail HTTP 429',
        stdoutLines: [
          JSON.stringify({ event: 'result', ok: false, result: { conversation_id: 'conv-1', status: 'FAILED', detail: 'HTTP 429', retry_after_s: 95 } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'mixed failed containers preserve largest explicit delay across outer and payload',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', status: 'FAILED', message: 'HTTP 429 retry-after: 30', payload: { status: 'FAILED', detail: 'HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedRetry: 95,
      },
      {
        name: 'event:error denied root with sibling payload.error HTTP 429',
        stdoutLines: [
          JSON.stringify({ event: 'error', denied: true, payload: { error: { message: 'HTTP 429 Too Many Requests', retry_after_s: 95 } } }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'denied container with structured code:429 wins as RATE_LIMITED',
        stdoutLines: [
          JSON.stringify({ event: 'permission_denied', code: 429, retry_after_s: 95 }),
        ],
        expectedRetry: 95,
      },
      {
        name: 'exact rate enum type triggers RATE_LIMITED',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', type: 'rate_limit_error', retry_after_s: 95 }),
          cleanOkResult,
        ],
        expectedRetry: 95,
      },
    ];
    for (const tc of structured429ContradictionCases) {
      db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
      h.setScenario({ exitCode: 0, stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === 'RATE_LIMITED' && err.is429 === true && err.retry_after_s === tc.expectedRetry,
        tc.name,
      );
      const cdRow = db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get();
      assert.ok(cdRow && cdRow.until_at, `${tc.name}: expected cooldown`);
    }
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();

    // Non-zero exit never diagnoses raw stdout (no false 429/cooldown), while preserving stderr 429 and parsed permission failures
    for (const tc of [
      {
        name: 'exit 1 empty stderr with tool_result output mentioning 429',
        exitCode: 1,
        stderr: '',
        stdoutLines: [JSON.stringify({ event: 'tool_result', output: 'Example HTTP 429 retry-after: 95' })],
        expectedCode: 'CLI_EXIT_FAILED',
      },
      {
        name: 'exit 1 empty stderr with raw non-JSON stdout mentioning 429',
        exitCode: 1,
        stderr: '',
        stdoutLines: ['Example HTTP 429 retry-after: 95'],
        expectedCode: 'CLI_EXIT_FAILED',
      },
      {
        name: 'exit 1 empty stderr preserves parsed permission failure over stdout 429 text',
        exitCode: 1,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'permission_denied', detail: 'Blocked write_file' }),
          JSON.stringify({ event: 'tool_result', output: 'Example HTTP 429 retry-after: 95' }),
        ],
        expectedCode: 'AGY_PERMISSION_DENIED',
      },
      {
        name: 'failed tool_result ignores arbitrary output and non-failed payload message 429 text',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', ok: false, output: 'Example HTTP 429 retry-after: 95', payload: { status: 'SUCCESS', message: 'Explained HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_STREAM_ERROR',
      },
      {
        name: 'event:error ignores arbitrary payload.output 429 text',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'error', message: 'Request failed', payload: { output: 'Example HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_STREAM_ERROR',
      },
      {
        name: 'event:error ignores payload message on explicit success container',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'error', message: 'Request failed', payload: { status: 'SUCCESS', message: 'Example HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_STREAM_ERROR',
      },
      {
        name: 'denied tool_result mentioning 429 stays AGY_PERMISSION_DENIED',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', status: 'DENIED', message: 'Blocked HTTP 429 retry-after: 95' }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_PERMISSION_DENIED',
      },
      {
        name: 'denied tool_result.error mentioning 429 stays AGY_PERMISSION_DENIED',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'tool_result', error: { code: 'PERMISSION_DENIED', message: 'Blocked HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_PERMISSION_DENIED',
      },
      {
        name: 'event:permission_denied with nested error mentioning 429 stays AGY_PERMISSION_DENIED',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          JSON.stringify({ event: 'permission_denied', error: { message: 'Blocked HTTP 429 retry-after: 95' } }),
          cleanOkResult,
        ],
        expectedCode: 'AGY_PERMISSION_DENIED',
      },
      {
        name: 'unparseable stdout line mentioning 429 before valid result stays AGY_INVALID_STREAM',
        exitCode: 0,
        stderr: '',
        stdoutLines: [
          'Example HTTP 429 retry-after: 95',
          cleanOkResult,
        ],
        expectedCode: 'AGY_INVALID_STREAM',
      },
    ]) {
      db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
      h.setScenario({ exitCode: tc.exitCode, stderr: tc.stderr, stdoutLines: tc.stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === tc.expectedCode && err.is429 !== true && !String(err.message || '').includes('Example HTTP 429'),
        tc.name,
      );
      assert.equal(db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get(), undefined, `${tc.name}: expected no cooldown`);
    }
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    h.setScenario({
      exitCode: 1,
      stderr: 'HTTP 429 Too Many Requests; retry-after: 75',
      stdoutLines: [JSON.stringify({ event: 'tool_result', output: 'benign stdout' })],
    });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'RATE_LIMITED' && err.is429 === true && err.retry_after_s === 75,
    );
    assert.ok(db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get()?.until_at);
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();

    // Duplicate result with denial still fails closed as AGY_PERMISSION_DENIED
    for (const stdoutLines of [
      [cleanOkResult, JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'DENIED', response: 'blocked' } })],
      [JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'DENIED', response: 'blocked' } }), cleanOkResult],
    ]) {
      h.setScenario({ exitCode: 0, stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === 'AGY_PERMISSION_DENIED',
      );
    }

    // Success controls: response/output discussing 429 with normal numeric code 0/200 and valid model/session succeeds with no cooldown
    for (const tc of [
      {
        conv: 'conv-ctrl-429-200',
        outer: { status: 'SUCCESS', ok: true, success: true, code: 0, http_status: 200 },
        inner: { ok: true, success: true, code: 200, status_code: 200 },
      },
      {
        conv: 'conv-ctrl-429-0',
        initPayload: true,
        outer: { status: 'SUCCESS', code: 200 },
        inner: { code: 0, error_code: 0 },
      },
    ]) {
      db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
      h.setScenario({
        exitCode: 0,
        stdoutLines: [
          JSON.stringify(tc.initPayload
            ? { event: 'init', version: '1.5.30', payload: { conversation_id: tc.conv, model: 'gemini-4-neon-high' } }
            : { event: 'init', version: '1.5.30', conversation_id: tc.conv, model: 'gemini-4-neon-high' }),
          JSON.stringify({ event: 'progress', status: 'IN_PROGRESS', message: 'Note about HTTP 429 retry-after: 95' }),
          JSON.stringify({ event: 'tool_result', status: 'SUCCESS', reason: 'Documented HTTP 429 retry-after: 95' }),
          JSON.stringify({ event: 'tool_result', status: 'SUCCESS', type: 'Documented HTTP 429 retry-after: 95' }),
          JSON.stringify({ event: 'tool_result', status: 'SUCCESS', output: 'Fixture mentions HTTP 429 Too Many Requests; retry-after: 95' }),
          JSON.stringify({ event: 'assistant', message: { content: 'Reviewed HTTP 429 retry logic.' } }),
          JSON.stringify({
            event: 'result',
            ...tc.outer,
            result: {
              conversation_id: tc.conv,
              model: 'gemini-4-neon-high',
              status: 'SUCCESS',
              ...tc.inner,
              response: 'Documented HTTP 429 Too Many Requests and retry-after: 95 backoff with no error.',
              denied_actions: [],
            },
          }),
        ],
      });
      const ctrlRes = await runEngineTurn(db, agyAgent, {
        cwd: h.workDir, prompt: 'Explain 429 handling', intent: 'implement', sessionId: tc.conv, cfg: h.cfg,
      });
      assert.equal(ctrlRes.ok, true);
      assert.equal(ctrlRes.session_id, tc.conv);
      assert.ok(ctrlRes.text.includes('429'));
      assert.equal(db.prepare("SELECT * FROM cooldowns WHERE member = 'agy'").get(), undefined);
    }

    // Conflicting session IDs or models across frames / envelope payload / outer result frame fail closed
    for (const stdoutLines of [
      [
        JSON.stringify({ event: 'init', version: '1.5.30', conversation_id: 'conv-init-a', model: 'gemini-4-neon-high' }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-result-b', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'result', conversation_id: 'conv-outer-a', result: { conversation_id: 'conv-inner-b', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'init', payload: { conversation_id: 'conv-A' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-B', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'init', payload: { session: { conversation_id: 'conv-A' } } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-B', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
      [
        JSON.stringify({ event: 'init', payload: { model: 'gemini-3-flash', conversation_id: 'conv-A' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-B', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
    ]) {
      h.setScenario({ exitCode: 0, stdoutLines });
      await assert.rejects(
        () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
        (err) => err.code === 'AGY_SESSION_MISMATCH',
      );
    }
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.30', model: 'gemini-4-neon-high' }),
        JSON.stringify({ event: 'result', model: 'gemini-3-pro', result: { conversation_id: 'conv-m4', model: 'gemini-4-neon-high', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
    });
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Apply fix', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'AGY_MODEL_MISMATCH',
    );

    // Scratch directories are cleaned on exceptions in BOTH runOfficialCliTurn and runAgyNativeImplementTurn
    await assert.rejects(
      () => runOfficialCliTurn('agy', { cwd: h.workDir, prompt: 'bad', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'INTENT_UNSUPPORTED',
    );
    assert.equal(countScratchDirs(), 0);

    await assert.rejects(
      () => runOfficialCliTurn('agy', { cwd: h.workDir, prompt: 'review', intent: 'review', sandboxProfile: 'bogus', cfg: h.cfg }),
      (err) => err.code === 'INVALID_SANDBOX_PROFILE',
    );
    assert.equal(countScratchDirs(), 0);

    await assert.rejects(
      () => runAgyNativeImplementTurn({ cwd: h.workDir, prompt: 'edit', intent: 'implement', sandboxProfile: 'review', cfg: h.cfg }),
      (err) => err.code === 'SANDBOX_PROFILE_CONFLICT',
    );
    assert.equal(countScratchDirs(), 0);

    for (const badProfile of ['bogus', ['review'], {}]) {
      await assert.rejects(
        () => runAgyNativeImplementTurn({ cwd: h.workDir, prompt: 'edit', intent: 'implement', sandboxProfile: badProfile, cfg: h.cfg }),
        (err) => err.code === 'INVALID_SANDBOX_PROFILE',
      );
      assert.equal(countScratchDirs(), 0);
    }
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('AGY native implement defaults to 600/660/180s deadlines with overrides, keeps other drivers unchanged, and AGY steer stays queued_note without engine calls', async () => {
  const tmpDir = makeTempDir('collab-agy-deadlines-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');
    const codexAgent = listAgents(db).find((a) => a.id === 'codex');

    assert.equal(AGY_NATIVE_DEFAULT_STEP_MS, 600000);
    assert.equal(AGY_NATIVE_DEFAULT_TOTAL_MS, 660000);
    assert.equal(AGY_NATIVE_DEFAULT_HEARTBEAT_MS, 180000);

    const seen = [];
    const captureExecutor = async (agent, opts) => {
      seen.push({ id: agent.id, intent: opts.intent, stepMs: opts.stepMs, totalMs: opts.totalMs, heartbeatMs: opts.heartbeatMs, sandboxProfile: opts.sandboxProfile });
      return { ok: true, session_id: opts.sessionId || 'conv-cap-1', text: 'ok' };
    };

    // AGY native implement defaults: 600/660/180s
    await runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Implement feature', intent: 'implement', cfg: h.cfg, testExecutor: captureExecutor });
    assert.deepEqual(seen.at(-1), {
      id: 'agy', intent: 'implement', stepMs: 600000, totalMs: 660000, heartbeatMs: 180000, sandboxProfile: undefined,
    });

    // AGY native implement explicit overrides honored
    await runEngineTurn(db, agyAgent, {
      cwd: h.workDir, prompt: 'Fast step', intent: 'implement',
      stepMs: 25000, totalMs: 45000, heartbeatMs: 12000, cfg: h.cfg, testExecutor: captureExecutor,
    });
    assert.deepEqual(seen.at(-1), {
      id: 'agy', intent: 'implement', stepMs: 25000, totalMs: 45000, heartbeatMs: 12000, sandboxProfile: undefined,
    });

    // AGY ACP review and Codex implement stay unchanged (180/300s, no AGY heartbeat override)
    await runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Review diff', intent: 'review', cfg: h.cfg, testExecutor: captureExecutor });
    assert.equal(seen.at(-1).stepMs, 180000);
    assert.equal(seen.at(-1).totalMs, 300000);
    assert.equal(seen.at(-1).heartbeatMs, undefined);

    await runEngineTurn(db, codexAgent, { cwd: h.workDir, prompt: 'Implement diff', intent: 'implement', cfg: h.cfg, testExecutor: captureExecutor });
    assert.equal(seen.at(-1).stepMs, 180000);
    assert.equal(seen.at(-1).totalMs, 300000);
    assert.equal(seen.at(-1).heartbeatMs, undefined);

    // AGY steer stays queued_note with zero engine calls for active, paused, invalid profile, and cooldown tasks
    const callsBeforeSteer = seen.length;
    h.setScenario({ stdoutLines: [] });
    const agySteerCases = [
      { id: 't_agy_steer_active', status: 'running', constraints: { intent: 'implement', sandbox_profile: 'implement' } },
      { id: 't_agy_steer_paused', status: 'needs_human', constraints: { intent: 'implement', sandbox_profile: 'implement' } },
      { id: 't_agy_steer_bogus', status: 'needs_human', constraints: { intent: 'implement', sandbox_profile: 'bogus' } },
    ];
    for (const tc of agySteerCases) {
      const task = { member: 'agy', role: 'implementer', session_id: 'conv-neon-sb', project_dir: h.workDir, ...tc };
      const res = await steerEngine(db, task, 'Keep changes bounded', h.cfg, { testExecutor: captureExecutor });
      assert.equal(res.ok, true);
      assert.equal(res.transport, 'queued_note');
      const realRes = await steerEngine(db, task, 'Keep changes bounded', h.cfg);
      assert.equal(realRes.ok, true);
      assert.equal(realRes.transport, 'queued_note');
    }
    setCooldown(db, 'agy', 120, 'HTTP 429');
    const cdRes = await steerEngine(db, {
      id: 't_agy_steer_cd',
      member: 'agy',
      role: 'implementer',
      status: 'needs_human',
      session_id: 'conv-neon-sb',
      project_dir: h.workDir,
      constraints: { intent: 'implement', sandbox_profile: 'implement' },
    }, 'Blocked by cooldown', h.cfg, { testExecutor: captureExecutor });
    assert.equal(cdRes.ok, true);
    assert.equal(cdRes.transport, 'queued_note');
    assert.equal(seen.length, callsBeforeSteer);
    assert.equal(h.readCapture(), null);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('resumeOrchestratedTask forbids AGY intent changes and persisted sandbox downgrades while allowing preserved/upgraded resume', async () => {
  const tmpDir = makeTempDir('collab-agy-resume-guard-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    let execCalls = 0;
    const captured = [];
    const testExecutor = async (agent, opts) => {
      execCalls += 1;
      captured.push({ id: agent.id, intent: opts.intent, sandboxProfile: opts.sandboxProfile });
      return { ok: true, session_id: 'conv-resume-ok', text: 'Resumed ok' };
    };

    const reviewTask = createTask(db, {
      prompt: 'Review PR',
      member: 'agy',
      role: 'reviewer',
      intent: 'review',
      projectDir: h.workDir,
      sandboxProfile: 'review',
    });

    // Forbid review -> implement intent change
    await assert.rejects(
      () => resumeOrchestratedTask(db, reviewTask.id, { intent: 'implement', cfg: h.cfg, testExecutor }),
      (err) => err.code === 'INTENT_CHANGE_FORBIDDEN' && err.status_code === 409,
    );
    // Forbid review -> implement or strict sandbox downgrade (drops read-only writeBoundary='none')
    await assert.rejects(
      () => resumeOrchestratedTask(db, reviewTask.id, { sandboxProfile: 'implement', cfg: h.cfg, testExecutor }),
      (err) => err.code === 'SANDBOX_DOWNGRADE_FORBIDDEN' && err.status_code === 409,
    );
    await assert.rejects(
      () => resumeOrchestratedTask(db, reviewTask.id, { sandboxProfile: 'strict', cfg: h.cfg, testExecutor }),
      (err) => err.code === 'SANDBOX_DOWNGRADE_FORBIDDEN' && err.status_code === 409,
    );
    assert.equal(execCalls, 0);
    assert.equal(getTask(db, reviewTask.id).constraints.intent, 'review');
    assert.equal(getTask(db, reviewTask.id).constraints.sandbox_profile, 'review');

    const strictImplTask = createTask(db, {
      prompt: 'Edit carefully',
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
      sandboxProfile: 'strict',
      requiredCapabilities: ['coding', 'local_fs'],
    });

    // Forbid implement -> review intent change
    await assert.rejects(
      () => resumeOrchestratedTask(db, strictImplTask.id, { intent: 'review', cfg: h.cfg, testExecutor }),
      (err) => err.code === 'INTENT_CHANGE_FORBIDDEN' && err.status_code === 409,
    );
    // Forbid strict -> implement / review / none / empty sandbox downgrades
    for (const weaker of ['implement', 'review', 'none', '']) {
      await assert.rejects(
        () => resumeOrchestratedTask(db, strictImplTask.id, { sandboxProfile: weaker, cfg: h.cfg, testExecutor }),
        (err) => err.code === 'SANDBOX_DOWNGRADE_FORBIDDEN' && err.status_code === 409,
      );
    }
    assert.equal(execCalls, 0);
    assert.equal(getTask(db, strictImplTask.id).constraints.sandbox_profile, 'strict');

    // Preserved resume (omitted intent & sandbox) succeeds and retains persisted sandbox
    const okResumed = await resumeOrchestratedTask(db, strictImplTask.id, { cfg: h.cfg, testExecutor });
    assert.equal(okResumed.status, 'completed');
    assert.equal(execCalls, 1);
    assert.deepEqual(captured.at(-1), { id: 'agy', intent: 'implement', sandboxProfile: 'strict' });

    // Upgrade implement -> strict on resume is allowed; downgrade implement -> none is forbidden
    const implTask = createTask(db, {
      prompt: 'Upgrade sandbox on resume',
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
      sandboxProfile: 'implement',
      requiredCapabilities: ['coding', 'local_fs'],
    });
    for (const disallowed of ['none', 'review', 'bogus']) {
      await assert.rejects(
        () => resumeOrchestratedTask(db, implTask.id, { sandboxProfile: disallowed, cfg: h.cfg, testExecutor }),
        (err) => err.code === 'SANDBOX_DOWNGRADE_FORBIDDEN' && err.status_code === 409,
      );
    }
    const upgraded = await resumeOrchestratedTask(db, implTask.id, {
      intent: 'implement', sandboxProfile: 'strict', cfg: h.cfg, testExecutor,
    });
    assert.equal(upgraded.status, 'completed');
    assert.deepEqual(captured.at(-1), { id: 'agy', intent: 'implement', sandboxProfile: 'strict' });

    // AGY tasks lacking persisted intent fail closed on resume instead of inferring implement
    const callsBeforeMissing = execCalls;
    const missingIntentTask = createTask(db, {
      prompt: 'Legacy AGY task',
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
      requiredCapabilities: ['coding', 'local_fs'],
    });
    const { intent: _droppedIntent, ...withoutIntent } = missingIntentTask.constraints;
    db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(JSON.stringify(withoutIntent), `constraints:${missingIntentTask.id}`);
    await assert.rejects(
      () => resumeOrchestratedTask(db, missingIntentTask.id, { cfg: h.cfg, testExecutor }),
      (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 409,
    );
    await assert.rejects(
      () => resumeOrchestratedTask(db, missingIntentTask.id, { intent: 'implement', cfg: h.cfg, testExecutor }),
      (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 409,
    );
    db.prepare('DELETE FROM kv WHERE key = ?').run(`constraints:${missingIntentTask.id}`);
    await assert.rejects(
      () => resumeOrchestratedTask(db, missingIntentTask.id, { cfg: h.cfg, testExecutor }),
      (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 409,
    );
    assert.equal(execCalls, callsBeforeMissing);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('AGY run requires explicit intent across createOrchestratedRun, CLI, MCP, and HTTP while preserving fallback for other members', async () => {
  const tmpDir = makeTempDir('collab-agy-intent-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const taskCount = () => db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;

    for (const badIntent of [undefined, '', 'plan', 'bogus', true]) {
      await assert.rejects(
        () => createOrchestratedRun(db, { prompt: 'Edit file', member: 'agy', intent: badIntent, projectDir: h.workDir, cfg: h.cfg }),
        (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 400,
      );
    }
    await assert.rejects(
      () => runDbCommand(db, 'run', '', { prompt: 'Edit file', member: 'agy', cwd: h.workDir }, h.cfg),
      (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 400,
    );
    const mcpMissing = await handleMcpJsonRpc(db, {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'collab_run', arguments: { prompt: 'Edit file', member: 'agy', project_dir: h.workDir } },
    }, h.cfg);
    assert.equal(mcpMissing.result.isError, true);
    assert.equal(JSON.parse(mcpMissing.result.content[0].text).code, 'AGY_INTENT_REQUIRED');

    const toolsList = await handleMcpJsonRpc(db, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, h.cfg);
    const runTool = toolsList.result.tools.find((t) => t.name === 'collab_run');
    assert.match(runTool.description, /agy/i);
    assert.match(runTool.description, /explicit intent/i);
    assert.match(runTool.description, /native/i);
    assert.match(runTool.description, /ACP/);

    await assert.rejects(
      () => routeHttpRequest({
        db, cfg: h.cfg, boundPort: 5290, startedAt: Date.now(), sseClients: new Set(), pendingPlans: new Map(),
        sendJson: () => {}, readJsonBody: async () => ({ prompt: 'Edit file', member: 'agy', project_dir: h.workDir }),
        broadcast: () => {}, isPaired: () => false, guards: { assertPostGuard: () => {} },
      }, { method: 'POST', url: '/api/runs', headers: {} }, {}),
      (err) => err.code === 'AGY_INTENT_REQUIRED' && err.status_code === 400,
    );
    for (const badIntent of [true, ['review'], null, {}, '', '   ']) {
      await assert.rejects(
        () => createOrchestratedRun(db, { prompt: 'Edit file', member: 'codex', intent: badIntent, projectDir: h.workDir, cfg: h.cfg }),
        (err) => err.code === 'INVALID_INTENT' && err.status_code === 400,
      );
    }
    assert.equal(taskCount(), 0);

    // Explicit intent for agy succeeds; non-agy and auto keep default implement fallback without selecting agy
    const agyRev = await createOrchestratedRun(db, { prompt: 'Review diff', member: 'agy', intent: 'review', role: 'reviewer', projectDir: h.workDir, cfg: h.cfg });
    assert.equal(agyRev.task.member, 'agy');
    assert.equal(agyRev.task.constraints.intent, 'review');

    const codexDefault = await createOrchestratedRun(db, { prompt: 'Edit file', member: 'codex', projectDir: h.workDir, cfg: h.cfg });
    assert.equal(codexDefault.task.member, 'codex');
    assert.equal(codexDefault.task.constraints.intent, 'implement');

    const autoDefault = await createOrchestratedRun(db, { prompt: 'Build UI frontend styling', member: 'auto', projectDir: h.workDir, cfg: h.cfg });
    assert.notEqual(autoDefault.task.member, 'agy');
    assert.equal(autoDefault.task.constraints.intent, 'implement');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('AGY native preserves validated first conversation_id on recoverable 429/timeout failures and refuses conflicting or invalid identities', async () => {
  const tmpDir = makeTempDir('collab-agy-session-keep-');
  const db = openDb(':memory:');
  try {
    const h = createFakeAgyHarness(tmpDir);
    const agyAgent = listAgents(db).find((a) => a.id === 'agy');
    const makeAgyTask = (prompt) => createTask(db, {
      prompt,
      member: 'agy',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
      requiredCapabilities: ['coding', 'local_fs'],
    });

    // 1. Valid init + 429 on exit 0 persists first conversation_id on task and exposes err.session_id without losing RATE_LIMITED
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.30', conversation_id: 'conv-first-429-0', model: 'gemini-4-neon-high' }),
        JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
      ],
    });
    const t0 = makeAgyTask('Edit module before 429 exit 0');
    const failed0 = await executeTask(db, t0.id, { intent: 'implement', cfg: h.cfg });
    assert.equal(failed0.status, 'needs_human');
    assert.equal(failed0.error_code, 'RATE_LIMITED');
    assert.equal(failed0.session_id, 'conv-first-429-0');
    assert.equal(failed0.external_id, null);
    assert.equal(failed0.remote_active, 0);

    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    await assert.rejects(
      () => runEngineTurn(db, agyAgent, { cwd: h.workDir, prompt: 'Direct 429 check', intent: 'implement', cfg: h.cfg }),
      (err) => err.code === 'RATE_LIMITED' && err.is429 === true && err.retry_after_s === 95 && err.session_id === 'conv-first-429-0',
    );

    // 2. Result with valid conversation_id + 429 on nonzero exit persists conversation_id
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    h.setScenario({
      exitCode: 1,
      stdoutLines: [
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-res-429-1', model: 'gemini-4-neon-high', status: 'ERROR', error: { status: 429, message: 'Busy', retry_after_s: 80 } } }),
      ],
    });
    const t1 = makeAgyTask('Edit module before 429 exit 1');
    const failed1 = await executeTask(db, t1.id, { intent: 'implement', cfg: h.cfg });
    assert.equal(failed1.status, 'needs_human');
    assert.equal(failed1.error_code, 'RATE_LIMITED');
    assert.equal(failed1.session_id, 'conv-res-429-1');
    assert.equal(failed1.external_id, null);
    assert.equal(failed1.remote_active, 0);

    // 3. Explicit same-id resume after cooldown inspection reuses persisted conversation_id
    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-first-429-0', model: 'gemini-4-neon-high', status: 'SUCCESS', response: 'Resumed ok', denied_actions: [] } }),
      ],
    });
    const resumed = await resumeOrchestratedTask(db, t0.id, { cfg: h.cfg });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.session_id, 'conv-first-429-0');
    assert.deepEqual(h.readCapture().argv.slice(-2), ['--conversation', 'conv-first-429-0']);

    // 4. Timeout after valid init preserves verified conversation_id via onExternalRef and err.session_id
    const timeoutRefs = [];
    h.setScenario({
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.30', conversation_id: 'conv-timeout-1', model: 'gemini-4-neon-high' }),
      ],
      hangMs: 5000,
    });
    await assert.rejects(
      () => runAgyNativeImplementTurn({
        cwd: h.workDir, prompt: 'Slow turn', intent: 'implement', cfg: h.cfg,
        stepMs: 1500, totalMs: 2500, heartbeatMs: 350,
        onExternalRef: (ref) => timeoutRefs.push(ref),
      }),
      (err) => ['TIMEOUT_HEARTBEAT', 'TIMEOUT_STEP', 'TIMEOUT_TOTAL'].includes(err.code) && err.session_id === 'conv-timeout-1',
    );
    assert.deepEqual(timeoutRefs, [{ session_id: 'conv-timeout-1' }]);

    // 5. Conflicting/invalid identities, wrong model, duplicate receipts, or corrupt streams NEVER persist session_id
    const rejectedIdentityCases = [
      {
        name: 'wrong model on init before 429',
        stdoutLines: [
          JSON.stringify({ event: 'init', conversation_id: 'conv-bad-model', model: 'gemini-3-flash' }),
          JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
        ],
      },
      {
        name: 'conflicting init and result conversation_id on 429',
        stdoutLines: [
          JSON.stringify({ event: 'init', conversation_id: 'conv-conflict-a', model: 'gemini-4-neon-high' }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-conflict-b', status: 'ERROR', error: { status: 429, message: 'Busy', retry_after_s: 95 } } }),
        ],
      },
      {
        name: 'invalid conversation_id before 429',
        stdoutLines: [
          JSON.stringify({ event: 'init', conversation_id: '--bad' }),
          JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
        ],
      },
      {
        name: 'duplicate result receipt with 429',
        stdoutLines: [
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-dup-1', status: 'SUCCESS', response: 'ok', denied_actions: [] } }),
          JSON.stringify({ event: 'result', result: { conversation_id: 'conv-dup-1', status: 'SUCCESS', code: 429, retry_after_s: 95, response: 'ok' } }),
        ],
      },
      {
        name: 'corrupt JSON line before valid init and 429',
        stdoutLines: [
          'NOT_JSON',
          JSON.stringify({ event: 'init', conversation_id: 'conv-corrupt-1', model: 'gemini-4-neon-high' }),
          JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
        ],
      },
    ];
    for (const tc of rejectedIdentityCases) {
      db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
      h.setScenario({ exitCode: 0, stdoutLines: tc.stdoutLines });
      const tBad = makeAgyTask(tc.name);
      const failedBad = await executeTask(db, tBad.id, { intent: 'implement', cfg: h.cfg });
      assert.equal(failedBad.status, 'needs_human', tc.name);
      assert.equal(failedBad.error_code, 'RATE_LIMITED', tc.name);
      assert.equal(failedBad.session_id, null, tc.name);
      assert.equal(failedBad.external_id, null, tc.name);
      assert.equal(failedBad.remote_active, 0, tc.name);
    }

    // 6. Requested session_id is never replaced by a conflicting stream identity
    const keepRefs = [];
    h.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-other-999', model: 'gemini-4-neon-high' }),
        JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
      ],
    });
    await assert.rejects(
      () => runAgyNativeImplementTurn({
        cwd: h.workDir, prompt: 'Keep session', intent: 'implement', sessionId: 'conv-requested-keep', cfg: h.cfg,
        onExternalRef: (ref) => keepRefs.push(ref),
      }),
      (err) => err.code === 'RATE_LIMITED' && err.session_id === undefined,
    );
    assert.deepEqual(keepRefs, []);

    db.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    const tKeep = makeAgyTask('Keep requested task session');
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('conv-requested-keep', tKeep.id);
    const failedKeep = await executeTask(db, tKeep.id, { intent: 'implement', cfg: h.cfg });
    assert.equal(failedKeep.error_code, 'RATE_LIMITED');
    assert.equal(failedKeep.session_id, 'conv-requested-keep');
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('CLI run --execute and resume exit nonzero only for unsuccessful AGY tasks while preserving non-AGY exit behavior', () => {
  const tmpDir = makeTempDir('collab-agy-cli-exit-');
  try {
    const agyH = createFakeAgyHarness(path.join(tmpDir, 'agy'));
    const codexH = createFakeCodexHarness(path.join(tmpDir, 'codex'));
    const cliAppRoot = path.join(tmpDir, 'cli-app');
    const cliDataDir = path.join(cliAppRoot, 'data');
    fs.mkdirSync(cliDataDir, { recursive: true });
    const cliDbPath = path.join(cliDataDir, 'v10.db');
    const cliIntPath = path.join(cliDataDir, 'integrations.json');
    fs.writeFileSync(cliIntPath, JSON.stringify({
      cliSessionProviders: {
        agy: agyH.cfg.integrations.cliSessionProviders.agy,
        codex: codexH.cfg.integrations.cliSessionProviders.codex,
      },
    }), 'utf8');

    const cliEnv = {
      ...process.env,
      COLLAB_HUB_APP_ROOT: cliAppRoot,
      COLLAB_HUB_DB_PATH: cliDbPath,
      COLLAB_HUB_INTEGRATIONS_PATH: cliIntPath,
    };
    const runCli = (args) => spawnSync(process.execPath, [CLI_BIN_PATH, ...args], {
      env: cliEnv,
      encoding: 'utf8',
      timeout: 20000,
    });

    // AGY run --execute exiting nonzero with JSON receipt and preserved first conversation_id
    agyH.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'init', version: '1.5.30', conversation_id: 'conv-cli-agy-1', model: 'gemini-4-neon-high' }),
        JSON.stringify({ event: 'error', error: { code: 429, message: 'Busy', retry_after_s: 95 } }),
      ],
    });
    const agyRun = runCli([
      'run', '--member', 'agy', '--intent', 'implement', '--role', 'implementer', '--caps', 'coding,local_fs',
      '--cwd', agyH.workDir, '--no-worktree', '--prompt', 'Apply fix', '--execute',
    ]);
    assert.equal(agyRun.status, 1, agyRun.stderr);
    const agyRunJson = JSON.parse(agyRun.stdout);
    assert.equal(agyRunJson.task.member, 'agy');
    assert.equal(agyRunJson.task.status, 'needs_human');
    assert.equal(agyRunJson.task.error_code, 'RATE_LIMITED');
    assert.equal(agyRunJson.task.session_id, 'conv-cli-agy-1');

    // AGY resume exits nonzero on failed, and 0 on explicit same-id completion
    const cliDb = openDb(cliDbPath);
    try {
      cliDb.prepare("DELETE FROM cooldowns WHERE member = 'agy'").run();
    } finally {
      cliDb.close();
    }
    agyH.setScenario({ exitCode: 1, stderr: 'fatal crash', stdoutLines: [] });
    const agyResumeFail = runCli(['resume', agyRunJson.task.id]);
    assert.equal(agyResumeFail.status, 1, agyResumeFail.stderr);
    const agyResumeFailJson = JSON.parse(agyResumeFail.stdout);
    assert.equal(agyResumeFailJson.resumed, true);
    assert.equal(agyResumeFailJson.task.status, 'failed');
    assert.equal(agyResumeFailJson.task.session_id, 'conv-cli-agy-1');

    agyH.setScenario({
      exitCode: 0,
      stdoutLines: [
        JSON.stringify({ event: 'result', result: { conversation_id: 'conv-cli-agy-1', model: 'gemini-4-neon-high', status: 'SUCCESS', response: 'Done', denied_actions: [] } }),
      ],
    });
    const agyResumeOk = runCli(['resume', agyRunJson.task.id]);
    assert.equal(agyResumeOk.status, 0, agyResumeOk.stderr);
    const agyResumeOkJson = JSON.parse(agyResumeOk.stdout);
    assert.equal(agyResumeOkJson.task.status, 'completed');
    assert.equal(agyResumeOkJson.task.session_id, 'conv-cli-agy-1');
    assert.deepEqual(agyH.readCapture().argv.slice(-2), ['--conversation', 'conv-cli-agy-1']);

    // Non-AGY (codex) retains prior exit 0 + JSON behavior on failed run --execute and resume
    codexH.setScenario({
      exitCode: 1,
      stdoutLines: [JSON.stringify({ type: 'error', message: 'Codex synthetic failure' })],
    });
    const codexRun = runCli([
      'run', '--member', 'codex', '--intent', 'implement',
      '--cwd', codexH.workDir, '--no-worktree', '--prompt', 'Apply fix', '--execute',
    ]);
    assert.equal(codexRun.status, 0, codexRun.stderr);
    const codexRunJson = JSON.parse(codexRun.stdout);
    assert.equal(codexRunJson.task.member, 'codex');
    assert.equal(codexRunJson.task.status, 'failed');

    const codexResume = runCli(['resume', codexRunJson.task.id]);
    assert.equal(codexResume.status, 0, codexResume.stderr);
    const codexResumeJson = JSON.parse(codexResume.stdout);
    assert.equal(codexResumeJson.resumed, true);
    assert.equal(codexResumeJson.task.member, 'codex');
    assert.equal(codexResumeJson.task.status, 'failed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Codex MODEL_MISMATCH fails closed with no retries, failover, or 429 cooldown, and resume never mismatches', async () => {
  const tmpDir = makeTempDir('collab-codex-mismatch-');
  const db = openDb(':memory:');
  try {
    const h = createFakeCodexHarness(tmpDir);
    assert.equal(CODEX_PINNED_MODEL, 'gpt-6.3-astra');
    assert.deepEqual(resolveCodexRequest('implement', h.cfg, {}, { model: 'gpt-4o', effort: 'low' }), { model: CODEX_PINNED_MODEL, effort: null });
    assert.deepEqual(resolveCodexRequest('review', { ...h.cfg, astraReview: true }, {}, { sessionId: 'codex-resume-1' }), { model: null, effort: null });

    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-mm-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `model: ${CODEX_PINNED_MODEL}` } }),
      JSON.stringify({ type: 'turn.completed', model: 'different-model' }),
    ] });
    const autoTask = createTask(db, {
      prompt: 'Refactor backend database lock',
      member: 'auto',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
    });
    assert.equal(autoTask.member, 'codex');
    const failed = await executeTask(db, autoTask.id, { intent: 'implement', allowFailover: true, cfg: h.cfg });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error_code, 'MODEL_MISMATCH');
    assert.equal(failed.member, 'codex');
    assert.equal(failed.steps.length, 1);
    assert.equal(failed.steps[0].attempts, 1);
    assert.equal(failed.steps[0].status, 'failed');
    assert.equal(failed.steps[0].output.error_code, 'MODEL_MISMATCH');
    assert.deepEqual(failed.steps[0].output.model_route, {
      requested: { model: CODEX_PINNED_MODEL, effort: null },
      observed: { model: 'different-model', effort: null },
      verification: 'mismatch',
    });
    assert.equal(db.prepare("SELECT * FROM cooldowns WHERE member = 'codex'").get(), undefined);

    // Mismatched model names containing "429" must still fail closed as MODEL_MISMATCH without cooldown or failover.
    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-mm-429' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }),
      JSON.stringify({ type: 'turn.completed', model: 'gpt-429-fallback' }),
    ] });
    const task429 = createTask(db, {
      prompt: 'Refactor backend concurrency',
      member: 'auto',
      role: 'implementer',
      intent: 'implement',
      projectDir: h.workDir,
    });
    const failed429 = await executeTask(db, task429.id, { intent: 'implement', allowFailover: true, cfg: h.cfg });
    assert.equal(failed429.status, 'failed');
    assert.equal(failed429.error_code, 'MODEL_MISMATCH');
    assert.equal(failed429.member, 'codex');
    assert.equal(failed429.steps[0].attempts, 1);
    assert.equal(db.prepare("SELECT * FROM cooldowns WHERE member = 'codex'").get(), undefined);

    // Resume never forces model/effort and never triggers MODEL_MISMATCH.
    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-resume-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Resumed ok' } }),
      JSON.stringify({ type: 'turn.completed', model: 'gpt-5.4' }),
    ] });
    const resumed = await runOfficialCliTurn('codex', {
      cwd: h.workDir,
      prompt: 'Continue review',
      intent: 'review',
      sessionId: 'codex-resume-1',
      cfg: { ...h.cfg, astraReview: true },
    });
    assert.equal(resumed.ok, true);
    assert.deepEqual(resumed.model_route, {
      requested: { model: null, effort: null },
      observed: { model: 'gpt-5.4', effort: null },
      verification: 'unknown',
    });
    const resumeCap = h.readCapture();
    assert.ok(resumeCap.argv.includes('resume') && resumeCap.argv.includes('codex-resume-1'));
    assert.ok(!resumeCap.argv.includes('--model'));
    assert.ok(!resumeCap.argv.some((a) => a.includes('model_reasoning_effort')));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('Auto blind review prefers available eligible codex for non-openai authors only while preserving explicit reviewers and availability', async () => {
  const tmpDir = makeTempDir('collab-blind-codex-pref-');
  const db = openDb(':memory:');
  const hostKeys = [
    'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID',
    'CODEX_CI', 'GEMINI_CLI', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'ANTIGRAVITY_AGENT', 'AGY_SESSION_ID',
  ];
  const savedHostEnv = Object.fromEntries(hostKeys.map((k) => [k, process.env[k]]));
  try {
    for (const k of hostKeys) delete process.env[k];
    const h = createFakeCodexHarness(tmpDir);
    spawnSync('git', ['init'], { cwd: h.workDir, windowsHide: true });

    // Lower claude priority below codex to verify explicit codex preference for non-openai auto reviews.
    db.prepare("UPDATE agents SET priority = 5 WHERE id = 'claude'").run();
    db.prepare("UPDATE agents SET priority = 50 WHERE id = 'codex'").run();

    for (const nonOpenAiAuthor of ['claude', 'agy', 'gemini']) {
      const autoPick = await runBlindReview(db, {
        repoDir: h.workDir, workingTree: true, authorMember: nonOpenAiAuthor, reviewerMember: 'auto', execute: false, cfg: h.cfg,
      });
      assert.equal(autoPick.reviewer, 'codex', `non-openai author ${nonOpenAiAuthor} should prefer codex`);
      assert.equal(autoPick.reviewer_family, 'openai');
    }

    // Explicit reviewer and openai cross-family separation remain preserved.
    const explicit = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'claude', execute: false, cfg: h.cfg,
    });
    assert.equal(explicit.reviewer, 'claude');

    for (const openAiAuthor of ['codex', 'codex-cloud']) {
      const openAiReview = await runBlindReview(db, {
        repoDir: h.workDir, workingTree: true, authorMember: openAiAuthor, reviewerMember: 'auto', execute: false, cfg: h.cfg,
      });
      assert.notEqual(openAiReview.reviewer, 'codex');
      assert.notEqual(openAiReview.reviewer_family, 'openai');
    }

    await assert.rejects(
      () => runBlindReview(db, { repoDir: h.workDir, workingTree: true, authorMember: 'codex', reviewerMember: 'codex', execute: false, cfg: h.cfg }),
      (err) => err.code === 'SAME_FAMILY_REVIEW_FORBIDDEN',
    );

    // Availability checks fall back when codex is in cooldown, needs_auth, offline, disabled, or lacks reviewer role.
    setCooldown(db, 'codex', 120, 'HTTP 429');
    const onCooldown = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: false, cfg: h.cfg,
    });
    assert.equal(onCooldown.reviewer, 'claude');
    db.prepare("DELETE FROM cooldowns WHERE member = 'codex'").run();

    db.prepare("UPDATE agents SET status = 'needs_auth' WHERE id = 'codex'").run();
    const onNeedsAuth = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: false, cfg: h.cfg,
    });
    assert.equal(onNeedsAuth.reviewer, 'claude');

    db.prepare("UPDATE agents SET status = 'offline', fail_streak = 3 WHERE id = 'codex'").run();
    const onOffline = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: false, cfg: h.cfg,
    });
    assert.equal(onOffline.reviewer, 'claude');

    db.prepare("UPDATE agents SET status = 'online', fail_streak = 0, enabled = 0 WHERE id = 'codex'").run();
    const onDisabled = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: false, cfg: h.cfg,
    });
    assert.equal(onDisabled.reviewer, 'claude');

    db.prepare("UPDATE agents SET enabled = 1, roles_json = ? WHERE id = 'codex'").run(JSON.stringify(['implementer']));
    const noReviewerRole = await runBlindReview(db, {
      repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: false, cfg: h.cfg,
    });
    assert.equal(noReviewerRole.reviewer, 'claude');

    // Executed auto blind review fails closed on MODEL_MISMATCH without retrying or failing over.
    db.prepare("UPDATE agents SET roles_json = ? WHERE id = 'codex'").run(JSON.stringify(['implementer', 'reviewer']));
    h.setScenario({ stdoutLines: [
      JSON.stringify({ type: 'thread.started', thread_id: 'rev-mm-1' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Looks ok' } }),
      JSON.stringify({ type: 'turn.completed', model: 'wrong-reviewer-model' }),
    ] });
    await assert.rejects(
      () => runBlindReview(db, { repoDir: h.workDir, workingTree: true, authorMember: 'agy', reviewerMember: 'auto', execute: true, cfg: h.cfg }),
      (err) => err.code === 'MODEL_MISMATCH' && err.model_route?.verification === 'mismatch',
    );
  } finally {
    for (const k of hostKeys) {
      if (savedHostEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedHostEnv[k];
    }
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});

test('Local parallel_disjoint batches apply deterministic os.freemem() caps while preserving remote-only, lower caps, persisted batches, leases, and CI', async (t) => {
  const tmpDir = makeTempDir('collab-mem-cap-');
  const db = openDb(':memory:');
  const GIB = 1024 * 1024 * 1024;
  const disjointSets = [['src/a.mjs'], ['src/b.mjs'], ['src/c.mjs'], ['src/d.mjs']];
  try {
    // Exact boundary checks via injected samples.
    const capZero = resolveLocalConcurrencyCap({ maxConcurrency: 4, freeMemBytes: 0, hasLocalWorkers: true });
    assert.deepEqual(capZero, {
      scope: 'local', applied: true, requested_max_concurrency: 4, effective_max_concurrency: 1, limit: 1, free_mem_bytes: 0,
    });

    const lowPlan = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 4, freeMemBytes: 2 * GIB - 1,
    });
    assert.equal(lowPlan.mode, 'parallel_disjoint');
    assert.equal(lowPlan.max_concurrency, 1);
    assert.deepEqual(lowPlan.memory_cap, {
      scope: 'local', applied: true, requested_max_concurrency: 4, effective_max_concurrency: 1, limit: 1, free_mem_bytes: 2 * GIB - 1,
    });

    const midAt2G = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 4, freeMemBytes: () => 2 * GIB,
    });
    assert.equal(midAt2G.max_concurrency, 2);
    assert.equal(midAt2G.memory_cap.limit, 2);
    assert.equal(midAt2G.memory_cap.applied, true);

    const midUnder4G = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 4, freeMemBytes: 4 * GIB - 1,
    });
    assert.equal(midUnder4G.max_concurrency, 2);
    assert.equal(midUnder4G.memory_cap.limit, 2);
    assert.equal(midUnder4G.memory_cap.applied, true);

    const highAt4G = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 6, freeMemBytes: 4 * GIB,
    });
    assert.equal(highAt4G.max_concurrency, 6);
    assert.equal(highAt4G.memory_cap.limit, null);
    assert.equal(highAt4G.memory_cap.applied, false);

    // Lower requested cap is preserved and never raised.
    const lowerReq = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 1, freeMemBytes: 3 * GIB,
    });
    assert.equal(lowerReq.max_concurrency, 1);
    assert.equal(lowerReq.memory_cap.applied, false);
    assert.equal(lowerReq.memory_cap.limit, 2);
    assert.equal(lowerReq.memory_cap.requested_max_concurrency, 1);

    const dshPlan = planExecution(db, {
      member: 'dsh', fileSets: disjointSets, projectDir: tmpDir, freeMemBytes: GIB,
    });
    assert.equal(dshPlan.max_concurrency, 4);
    assert.equal(dshPlan.memory_cap.scope, 'remote_only');

    // Remote-only batches preserve full capacity even under 2 GiB free RAM.
    const remotePlan = planExecution(db, {
      prompt: 'Parallel cloud edit', fileSets: disjointSets, requiredCapabilities: ['remote_cloud'],
      leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 4, freeMemBytes: 512 * 1024 * 1024,
    });
    assert.equal(remotePlan.mode, 'parallel_disjoint');
    assert.equal(remotePlan.max_concurrency, 4);
    assert.deepEqual(remotePlan.memory_cap, {
      scope: 'remote_only', applied: false, requested_max_concurrency: 4, effective_max_concurrency: 4, limit: null, free_mem_bytes: 512 * 1024 * 1024,
    });

    // Lease unavailability still collapses to single_agent.
    const noLeases = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: false, projectDir: tmpDir, freeMemBytes: 8 * GIB,
    });
    assert.equal(noLeases.mode, 'single_agent');
    assert.equal(noLeases.reason, 'mail_leases_unavailable');

    // Default os.freemem() path uses mocked sample; existing persisted batches and CI loop remain preserved.
    t.mock.method(os, 'freemem', () => 1 * GIB);
    const mockedPlan = planExecution(db, {
      prompt: 'Parallel local edit', fileSets: disjointSets, leasesAvailable: true, projectDir: tmpDir, maxConcurrency: 4,
    });
    assert.equal(mockedPlan.max_concurrency, 1);
    assert.equal(mockedPlan.memory_cap.free_mem_bytes, 1 * GIB);

    // Persisted batch max_concurrency=4 is NOT retroactively lowered when host free memory drops under 2 GiB.
    const persistedBatchId = 'b_persisted_keep';
    kvSetLossless(db, `batch:${persistedBatchId}`, { max_concurrency: 4, execution_enabled: true });
    const tActive = createTask(db, { prompt: 'worker 1', member: 'codex', projectDir: tmpDir, fileSets: [['src/a.mjs']], batchId: persistedBatchId });
    const tSecond = createTask(db, { prompt: 'worker 2', member: 'claude', projectDir: tmpDir, fileSets: [['src/b.mjs']], batchId: persistedBatchId });
    db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(tActive.id);
    let ciCalls = 0;
    const ranSecond = await executeTask(db, tSecond.id, {
      testExecutor: async () => ({ ok: true, text: 'worker 2 ok' }),
      ciRunner: async (_task, round) => { ciCalls += 1; return { ok: true, round, summary: 'pass' }; },
    });
    assert.equal(ranSecond.queued_for_slot, undefined);
    assert.equal(ranSecond.status, 'completed');
    assert.equal(ranSecond.ci_round, 1);
    assert.equal(ciCalls, 1);

    // New capped batch with max_concurrency=1 enforces the cap and queues the second worker.
    const cappedBatchId = 'b_capped_local_1';
    kvSetLossless(db, `batch:${cappedBatchId}`, { max_concurrency: mockedPlan.max_concurrency, execution_enabled: true });
    const tCapActive = createTask(db, { prompt: 'cap worker 1', member: 'codex', projectDir: tmpDir, fileSets: [['src/c.mjs']], batchId: cappedBatchId });
    const tCapQueued = createTask(db, { prompt: 'cap worker 2', member: 'claude', projectDir: tmpDir, fileSets: [['src/d.mjs']], batchId: cappedBatchId });
    db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(tCapActive.id);
    const queued = await executeTask(db, tCapQueued.id, {
      testExecutor: async () => ({ ok: true, text: 'should not run while slot occupied' }),
    });
    assert.equal(queued.queued_for_slot, true);
    assert.equal(queued.active_in_batch, 1);
    assert.equal(queued.max_concurrency, 1);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2 });
  }
});
