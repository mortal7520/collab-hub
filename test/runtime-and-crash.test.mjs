import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveRuntimeConfig } from '../core/config.mjs';
import { listAgents, openDb, setCooldown } from '../core/db.mjs';
import { runGeminiCliTurn } from '../drivers/cli.mjs';
import { runCodexCloudTurn, runDotsGithubTurn, runJulesCliTurn } from '../drivers/cloud.mjs';
import { runEngineTurn, selectEngine } from '../drivers/index.mjs';
import { getProcessStartTimeAsync, killProcessTree, snapshotWindowsProcessTree } from '../core/proc.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { advanceCiRound, cancelTask, createTask, executeTask, getTask, MAX_CI_ROUNDS, planExecution, runDurableStep } from '../core/runtime.mjs';
import { assertMagpieOAuthClean } from '../core/tools.mjs';
import { runBlindReview } from '../adapters/review.mjs';

test('Law #2: planExecution defaults to 1 engine; collapses overlapping file_sets; parallelizes only disjoint sets with leases', () => {
  const db = openDb(':memory:');
  const pDefault = planExecution(db, { prompt: 'fix bug' });
  assert.equal(pDefault.mode, 'single_agent');
  assert.equal(pDefault.workers.length, 1);

  const pOverlap = planExecution(db, { prompt: 'edit', fileSets: [['src/a.mjs', 'src/b.mjs'], ['src/b.mjs', 'src/c.mjs']] });
  assert.equal(pOverlap.mode, 'single_agent');
  assert.equal(pOverlap.workers.length, 1);

  const pNoLease = planExecution(db, { prompt: 'edit', fileSets: [['src/a.mjs'], ['src/c.mjs']], leasesAvailable: false });
  assert.equal(pNoLease.mode, 'single_agent');

  const pDisjoint = planExecution(db, { prompt: 'edit', fileSets: [['src/a.mjs'], ['src/c.mjs']], leasesAvailable: true });
  assert.equal(pDisjoint.mode, 'parallel_disjoint');
  assert.equal(pDisjoint.workers.length, 2);
  db.close();
});

test('Law #3: CI hard cap at MAX_CI_ROUNDS = 2 always stops in needs_human on round 3', async () => {
  const db = openDb(':memory:');
  const task = createTask(db, { prompt: 'ship feature', member: 'codex', maxCiRounds: 5 });
  assert.equal(task.max_ci_rounds, MAX_CI_ROUNDS);

  const r1 = await advanceCiRound(db, task.id, async () => ({ ok: false, summary: 'lint failed' }));
  assert.equal(r1.task.status, 'ci_failed');

  const r2 = await advanceCiRound(db, task.id, async () => ({ ok: false, summary: 'test failed again' }));
  assert.equal(r2.task.status, 'needs_human');

  let calledRound3 = false;
  const r3 = await advanceCiRound(db, task.id, async () => { calledRound3 = true; return { ok: true }; });
  assert.equal(calledRound3, false, 'CI runner must never execute round 3');
  assert.equal(r3.stopped, true);
  assert.equal(r3.task.status, 'needs_human');
  db.close();
});

test('Law #4 + P1-8: blind review derives author from DB/branch/git, rejects author spoofing, same family, and ambiguous author/reviewer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v10-rev-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'f.mjs'), 'export const x = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'c1'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['checkout', '-b', 'collab/codex/t_rev1'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'f.mjs'), 'export const x = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'c2'], { cwd: dir, windowsHide: true });
  // Create a second branch authored by claude to test P1-N1 task_id <-> headRef binding!
  execFileSync('git', ['checkout', '-b', 'collab/claude/t_other', 'main'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'f.mjs'), 'export const x = 3;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'c3'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['checkout', 'collab/codex/t_rev1'], { cwd: dir, windowsHide: true });

  const db = openDb(':memory:');
  const authored = createTask(db, { id: 't_rev1', projectDir: dir, prompt: 'update x', member: 'codex', branchName: 'collab/codex/t_rev1' });
  // Untracked main commit cannot bypass server author derivation via caller-declared authorMember!
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, headRef: 'main', authorMember: 'claude', reviewerMember: 'codex', spec: 'x' }), (e) => e.code === 'AUTHOR_UNVERIFIABLE');
  // P1-N1: Borrowing codex's taskId while pointing headRef at claude's branch MUST be rejected!
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, taskId: authored.id, headRef: 'collab/claude/t_other', reviewerMember: 'claude', spec: 'x' }), (e) => e.code === 'AUTHOR_MISMATCH');
  // Caller spoofing authorMember='claude' against codex-owned task/branch MUST be rejected!
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, taskId: authored.id, authorMember: 'claude', reviewerMember: 'codex', spec: 'x' }), (e) => e.code === 'AUTHOR_MISMATCH');
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, headRef: 'collab/codex/t_rev1', authorMember: 'claude', reviewerMember: 'codex', spec: 'x' }), (e) => e.code === 'AUTHOR_MISMATCH');
  const foreign = createTask(db, { projectDir: process.cwd(), prompt: 'different repo', member: 'codex', branchName: 'collab/codex/t_rev1' });
  await assert.rejects(runBlindReview(db, { repoDir: dir, taskId: foreign.id, reviewerMember: 'claude' }), { code: 'AUTHOR_MISMATCH' });
  // Same family and ambiguous reviewer/author families MUST be rejected!
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, taskId: authored.id, reviewerMember: 'codex', spec: 'x' }), (e) => e.code === 'SAME_FAMILY_REVIEW_FORBIDDEN');
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, taskId: authored.id, reviewerMember: 'dsh', spec: 'x' }), (e) => e.code === 'AMBIGUOUS_REVIEWER_FAMILY');
  const dshTask = createTask(db, { id: 't_dsh1', projectDir: dir, prompt: 'dsh edit', member: 'dsh', branchName: 'collab/codex/t_rev1' });
  await assert.rejects(() => runBlindReview(db, { repoDir: dir, taskId: dshTask.id, reviewerMember: 'claude', spec: 'x' }), (e) => e.code === 'AMBIGUOUS_AUTHOR_FAMILY');

  // Server derives author='codex' automatically from taskId/branch with zero caller declaration!
  const packetRes = await runBlindReview(db, { repoDir: dir, taskId: authored.id, reviewerMember: 'claude', spec: 'Update x to 2', execute: false });
  assert.equal(packetRes.ok, true);
  assert.equal(packetRes.author, 'codex');
  assert.equal(packetRes.author_source, 'task_db');
  assert.notEqual(packetRes.author_family, packetRes.reviewer_family);
  assert.equal(packetRes.packet.contains_author_transcript, false);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Law #6: Magpie refuses startup when consumer OAuth pattern exists in config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v10-oauth-'));
  const badCfg = path.join(dir, 'config.json');
  fs.writeFileSync(badCfg, JSON.stringify({ providers: [{ name: 'antigravity-oauth', refresh_token: 'fake' }] }), 'utf8');
  assert.equal(assertMagpieOAuthClean([badCfg]).ok, false);

  const db = openDb(':memory:');
  const magpieAgent = { id: 'magpie', driver: 'magpie-api', config: { magpie_config_paths: [badCfg] } };
  await assert.rejects(() => runEngineTurn(db, magpieAgent, { cwd: dir, prompt: 'test' }), (err) => err.code === 'MAGPIE_OAUTH_FORBIDDEN');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P1-4 CAS state machine + 429 cooldown failover + P1-5 remote task protection', async () => {
  const db = openDb(':memory:');
  const task = createTask(db, { prompt: 'do work', member: 'auto' });
  const calls = [];
  const done = await executeTask(db, task.id, {
    testExecutor: async (agent) => {
      calls.push(agent.id);
      if (agent.id === 'codex') { const e = new Error('HTTP 429 rate limit exceeded'); e.is429 = true; throw e; }
      return { ok: true, text: `completed by ${agent.id}` };
    },
  });
  assert.equal(calls[0], 'codex');
  assert.notEqual(calls[1], 'codex');
  assert.equal(done.status, 'completed');
  // Completed task cannot be re-executed (CAS guard!)
  await assert.rejects(() => executeTask(db, task.id, { testExecutor: async () => ({ ok: true, text: 'dup' }) }), (e) => e.code === 'TASK_ALREADY_TERMINAL');
  assert.throws(() => selectEngine(db, { member: 'codex' }), (e) => e.code === 'ENGINE_UNAVAILABLE');
  setCooldown(db, 'codex', 60, 'test');

  // Cancelled task cannot be overwritten or re-executed
  const t2 = createTask(db, { prompt: 'cancel me', member: 'claude' });
  cancelTask(db, t2.id);
  await assert.rejects(() => executeTask(db, t2.id, { testExecutor: async () => ({ ok: true, text: 'no' }) }), (e) => e.code === 'TASK_ALREADY_TERMINAL');

  // P1-5 & Reconcile Cross-Boot: Remote DSH task + step across hub reboot MUST NOT be orphaned, and resume re-attaches via external_id!
  const tRemote = createTask(db, { prompt: 'remote dsh', member: 'dsh' });
  const past400s = new Date(Date.now() - 400_000).toISOString();
  db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old_crashed', external_id = 'run_123', updated_at = ? WHERE id = ?").run(past400s, tRemote.id);
  db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, attempts, started_at) VALUES ('s_rem', ?, 'exec:implement:r0', 'engine_turn', 'running', 'h', '{}', 1, ?)").run(tRemote.id, past400s);
  const rec = await reconcileOnce(db, { currentBootId: 'boot_new_restarted' });
  assert.equal(rec.orphaned_tasks.includes(tRemote.id), false, 'Cross-boot remote DSH task must NEVER be orphaned');
  assert.equal(rec.orphaned_steps.includes('s_rem'), false, 'Cross-boot remote DSH step must NEVER be orphaned');
  assert.ok(rec.preserved_remote_tasks.some((r) => r.task_id === tRemote.id && r.external_id === 'run_123'));
  assert.equal(getTask(db, tRemote.id).status, 'running');

  // Re-attaching prior-boot remote task passes existing externalId so driver polls instead of re-sending
  let seenExternalId = null;
  const reattached = await executeTask(db, tRemote.id, {
    testExecutor: async (_agent, opts) => {
      seenExternalId = opts.externalId;
      return { ok: true, external_id: opts.externalId, text: 'reattached ok' };
    },
  });
  assert.equal(seenExternalId, 'run_123');
  assert.equal(reattached.status, 'completed');
  db.close();
});

test('Gate #6 + P1-6: prior-boot surviving child is killed on restart, marked orphaned, and resumed with step replay', async () => {
  const db = openDb(':memory:');
  const task = createTask(db, { prompt: 'long work', member: 'codex' });

  let step1Runs = 0;
  await runDurableStep(db, task.id, 'step1', 'prep', { a: 1 }, async () => { step1Runs += 1; return { prepared: true }; });

  // Spawn real child + grandchild tree simulating a child that survived a hub crash from an older boot_id
  const child = spawn(process.execPath, ['-e', 'const { spawn } = require("child_process"); spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" }); setTimeout(()=>{}, 60000);'], {
    stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32',
  });
  await new Promise((r) => setTimeout(r, 350));
  const pid = child.pid;
  const startTime = (await getProcessStartTimeAsync(pid)) || new Date().toISOString();
  db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old_crashed', pid = ?, pid_start_time = ? WHERE id = ?").run(pid, startTime, task.id);
  db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, pid, pid_start_time, attempts, started_at) VALUES ('s_run', ?, 'step2', 'exec', 'running', 'h', '{}', ?, ?, 1, ?)").run(task.id, pid, startTime, new Date().toISOString());

  // Reconciler on NEW boot (dead/absent owner_pid) detects stale boot_id, kills surviving tree, and marks orphaned!
  db.prepare('UPDATE tasks SET owner_pid = NULL, owner_pid_start_time = NULL WHERE id = ?').run(task.id);
  const rec = await reconcileOnce(db, { currentBootId: 'boot_new_restarted' });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(rec.killed_survivors.some((k) => k.pid === pid), 'reconciler must terminate surviving child from crashed prior boot');
  assert.ok(rec.orphaned_tasks.includes(task.id));
  assert.equal(snapshotWindowsProcessTree([pid]).length, 0, 'Windows process tree must have 0 leaked processes');
  assert.equal(getTask(db, task.id).status, 'orphaned');

  // Resume orphaned task via production executeTask and verify step1 replays without re-running!
  const replay = await runDurableStep(db, task.id, 'step1', 'prep', { a: 1 }, async () => { step1Runs += 1; return { prepared: true }; });
  assert.equal(replay.replayed, true);
  assert.equal(step1Runs, 1);
  const resumed = await executeTask(db, task.id, { testExecutor: async () => ({ ok: true, text: 'resumed ok' }) });
  assert.equal(resumed.status, 'completed');
  killProcessTree(child);
  db.close();
});

test('Task 2: seeds all 10 engines, preserves cloud remote tasks across reboot, and enforces Dots Tier-2 gate', async () => {
  const db = openDb(':memory:');
  const ids = listAgents(db).map((a) => a.id).sort();
  assert.deepEqual(ids, ['agy', 'claude', 'codex', 'codex-cloud', 'codync', 'dots', 'dsh', 'gemini', 'jules', 'magpie', 'muse']);
  const byId = new Map(listAgents(db).map((a) => [a.id, a]));
  assert.equal(byId.get('gemini').family, 'google');
  assert.equal(byId.get('jules').family, 'google');
  assert.equal(byId.get('codex-cloud').family, 'openai');
  assert.equal(byId.get('dots').family, 'openai');

  // Reconciler preserves codex-cloud, jules, and dots across reboot
  const past = new Date(Date.now() - 400_000).toISOString();
  for (const [idx, m] of ['codex-cloud', 'jules', 'dots'].entries()) {
    const t = createTask(db, { prompt: `cloud ${m}`, member: m });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old', external_id = ?, updated_at = ? WHERE id = ?")
      .run(`ext_${idx}`, past, t.id);
  }
  const rec = await reconcileOnce(db, { currentBootId: 'boot_new' });
  assert.equal(rec.orphaned_tasks.length, 0);
  assert.equal(rec.preserved_remote_tasks.length, 3);

  // Dots GitHub write MUST enforce Tier-2 external_send approval when dryRun=false
  let ghCalled = false;
  await assert.rejects(
    () => runDotsGithubTurn(db, { cwd: os.tmpdir(), prompt: 'investigate issue', repoName: 'mortal7520/collab-hub', dryRun: false, execRunner: async () => { ghCalled = true; return { code: 0, stdout: '', stderr: '' }; } }),
    (err) => err.code === 'DELIVERY_NOT_AUTHORIZED' && !err.approval_id && err.audit_id > 0,
  );
  assert.equal(ghCalled, false);
  const dry = await runDotsGithubTurn(db, { cwd: os.tmpdir(), prompt: 'investigate issue', repoName: 'mortal7520/collab-hub', dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.match(dry.text, /mortal7520\/collab-hub/);

  // Codex Cloud requires envId on fresh submit and parses task ID cleanly
  await assert.rejects(
    () => runCodexCloudTurn({ cwd: os.tmpdir(), prompt: 'run tests', envId: '', execRunner: async () => ({ code: 0, stdout: '', stderr: '' }) }),
    (err) => err.code === 'CODEX_CLOUD_ENV_REQUIRED',
  );
  let capturedRef = null;
  const cc = await runCodexCloudTurn({
    cwd: os.tmpdir(), prompt: 'fix tests', envId: 'env_123',
    onExternalRef: (r) => { capturedRef = r; },
    execRunner: async () => ({ code: 0, stdout: 'Submitted task task_cloud_99\nstatus: queued\n', stderr: '' }),
  });
  assert.equal(cc.ok, true);
  assert.equal(cc.external_id, 'task_cloud_99');
  assert.equal(capturedRef?.external_id, 'task_cloud_99');

  // Gemini CLI & Jules CLI turn parsing via injectable execRunner
  const gem = await runGeminiCliTurn({
    cwd: os.tmpdir(), prompt: 'review code', intent: 'review',
    execRunner: async () => ({ code: 0, stdout: JSON.stringify({ session_id: 'gem_s1', response: 'looks good' }), stderr: '' }),
  });
  assert.equal(gem.ok, true);
  assert.equal(gem.session_id, 'gem_s1');
  assert.equal(gem.text, 'looks good');

  const jul = await runJulesCliTurn({
    cwd: os.tmpdir(), prompt: 'add unit tests', repoName: 'mortal7520/collab-hub',
    execRunner: async () => ({ code: 0, stdout: 'Session created: https://jules.google.com/session/jul_42\n', stderr: '' }),
  });
  assert.equal(jul.ok, true);
  assert.equal(jul.external_id, 'jul_42');
  db.close();
});

test('Final Fix #1-#5: safe stdin/flags, dispatched cloud lifecycle + resume re-attach, Dots unauthorized delivery is terminal, and codexCloudEnvId config', async () => {
  // #1 & #4: Gemini passes multi-line/metachar prompt via stdin (never argv) and uses --resume (not --session-file)
  let gemCall = null;
  const nastyPrompt = '- bullet 1\n& calc.exe | echo %PATH% > evil';
  await runGeminiCliTurn({
    cwd: os.tmpdir(), prompt: nastyPrompt, intent: 'review', sessionId: 'gem_s1',
    execRunner: async (exe, args, opts) => { gemCall = { exe, args, opts }; return { code: 0, stdout: '{"response":"ok"}', stderr: '' }; },
  });
  assert.equal(gemCall.args.some((a) => a.includes('calc.exe')), false, 'prompt must never be passed in argv');
  assert.equal(gemCall.opts.stdinText, nastyPrompt);
  assert.equal(gemCall.args.includes('--resume'), true);
  assert.equal(gemCall.args.includes('--session-file'), false);

  // #1: Codex Cloud puts -- before prompt so leading '-' is never parsed as a flag
  let ccCall = null;
  await runCodexCloudTurn({
    cwd: os.tmpdir(), prompt: '- fix leading dash', envId: 'env_1',
    execRunner: async (exe, args) => { ccCall = { exe, args }; return { code: 0, stdout: 'task_abc123', stderr: '' }; },
  });
  const dashIdx = ccCall.args.indexOf('--');
  assert.ok(dashIdx >= 0 && ccCall.args[dashIdx + 1] === '- fix leading dash', 'codex cloud exec must place -- before prompt');

  // #2: Cloud task enters dispatched (not completed), survives reboot reconciler, and resumes via externalId re-attach
  const db = openDb(':memory:');
  const cloudTask = createTask(db, { prompt: 'cloud review', member: 'codex-cloud', intent: 'review' });
  let submitCount = 0;
  let pollCount = 0;
  const mockCloudExec = async (_agent, opts) => {
    if (!opts.externalId) {
      submitCount += 1;
      opts.onExternalRef?.({ external_id: 'task_cld_77' });
      return { ok: true, external_id: 'task_cld_77', pending_remote: true, text: 'queued' };
    }
    pollCount += 1;
    return { ok: true, external_id: opts.externalId, reattached: true, pending_remote: false, text: 'cloud diff ready' };
  };
  const dispatched = await executeTask(db, cloudTask.id, { testExecutor: mockCloudExec });
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dispatched.external_id, 'task_cld_77');
  assert.equal(submitCount, 1);

  const rec = await reconcileOnce(db, { currentBootId: 'boot_after_restart' });
  assert.equal(rec.orphaned_tasks.length, 0);
  assert.ok(rec.preserved_remote_tasks.some((r) => r.task_id === cloudTask.id));

  const finished = await executeTask(db, cloudTask.id, { testExecutor: mockCloudExec });
  assert.equal(finished.status, 'completed');
  assert.equal(submitCount, 1, 'resume MUST NOT re-submit cloud task');
  assert.equal(pollCount, 1, 'resume MUST poll via externalId');

  // Untrusted task text and a prior blocked record cannot grant an issue send.
  const dotsTask = createTask(db, { prompt: 'investigate regression', member: 'dots' });
  const blocked = await executeTask(db, dotsTask.id, {
    testExecutor: async (_agent, opts) => runDotsGithubTurn(db, {
      cwd: os.tmpdir(), prompt: opts.prompt, repoName: 'mortal7520/collab-hub',
      approvalId: opts.approvalId, dryRun: opts.dryRun,
      execRunner: async () => ({ code: 0, stdout: 'https://github.com/mortal7520/collab-hub/issues/99\n', stderr: '' }),
    }),
  });
  assert.equal(blocked.status, 'failed');
  assert.equal(blocked.error_code, 'DELIVERY_NOT_AUTHORIZED');
  assert.equal(Number(blocked.remote_active), 0);
  assert.equal(db.prepare("SELECT count(*) n FROM approvals WHERE action='external_send'").get().n,0);
  const row = {id:'legacy_external'};
  db.prepare(`INSERT INTO approvals(id,action,payload_sha256,status,expires_at,created_at)
    VALUES (?,'external_send','old','blocked','2999-01-01','2020-01-01')`).run(row.id);
  await assert.rejects(runDotsGithubTurn(db, { cwd: os.tmpdir(), prompt: 'new target', repoName: 'mortal7520/collab-hub',
    approvalId: row.id, execRunner: () => assert.fail('No external call') }), /Scope changed|Historical records/);

  // #5: resolveRuntimeConfig loads codexCloudEnvId from integrations.json
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-cfg-'));
  fs.mkdirSync(path.join(tmpCfg, 'data'), { recursive: true });
  fs.writeFileSync(path.join(tmpCfg, 'data', 'integrations.json'), JSON.stringify({ codexCloudEnvId: 'env_from_file' }), 'utf8');
  const loadedCfg = resolveRuntimeConfig({ ...process.env, COLLAB_HUB_APP_ROOT: tmpCfg, COLLAB_HUB_CODEX_CLOUD_ENV: '' });
  assert.equal(loadedCfg.integrations.codexCloudEnvId, 'env_from_file');
  fs.rmSync(tmpCfg, { recursive: true, force: true });
  db.close();
});

test('Final Fix #7: workingTree blocks host-env author spoofing, excludes remote_cloud auto-reviewers, and includes untracked files (excluding secrets)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-wt-fix7-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'brand-new.mjs'), 'export const fresh = 42;\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_TOKEN=supersecret\n', 'utf8');

  const db = openDb(':memory:');
  const prevClaude = process.env.CLAUDECODE;
  process.env.CLAUDECODE = '1';
  try {
    await assert.rejects(
      () => runBlindReview(db, { repoDir: dir, workingTree: true, authorMember: 'codex', reviewerMember: 'claude', spec: 'check' }),
      (e) => e.code === 'AUTHOR_MISMATCH',
    );
    const res = await runBlindReview(db, { repoDir: dir, workingTree: true, spec: 'new file', execute: false });
    assert.equal(res.ok, true);
    assert.equal(res.author, 'claude');
    assert.equal(res.author_source, 'working_tree_host');
    assert.match(res.packet.prompt, /export const fresh = 42;/);
    assert.doesNotMatch(res.packet.prompt, /supersecret/);
    const revAgent = listAgents(db).find((a) => a.id === res.reviewer);
    assert.equal(revAgent.capabilities.includes('remote_cloud'), false, 'auto reviewer must never pick remote_cloud');

    db.prepare("UPDATE agents SET enabled = 0 WHERE id IN ('codex', 'gemini', 'agy')").run();
    await assert.rejects(
      () => runBlindReview(db, { repoDir: dir, workingTree: true, spec: 'new file', execute: false }),
      (e) => e.code === 'NO_AVAILABLE_ENGINE',
    );
  } finally {
    if (prevClaude === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prevClaude;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Task 3: workingTree blind review works ad-hoc cross-family while preserving strict tracked-task verification', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-v101-wt-rev-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir, windowsHide: true });
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  // Make uncommitted working-tree change on normal main branch
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const v = 2;\nexport const extra = true;\n', 'utf8');

  const db = openDb(':memory:');
  const hostKeys = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CODEX_CI', 'GEMINI_CLI', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH', 'ANTIGRAVITY_AGENT', 'AGY_SESSION_ID'];
  const savedEnv = Object.fromEntries(hostKeys.map((k) => [k, process.env[k]]));
  for (const k of hostKeys) delete process.env[k];
  try {
    // Strict committed review STILL rejects untracked main branch!
    await assert.rejects(() => runBlindReview(db, { repoDir: dir, workingTree: false, authorMember: 'claude', spec: 'update v' }), (e) => e.code === 'AUTHOR_UNVERIFIABLE');
    // Combining workingTree with taskId MUST be rejected so tracked verification can never be bypassed!
    const bound = createTask(db, { id: 't_bound', prompt: 'x', member: 'codex', branchName: 'main' });
    await assert.rejects(() => runBlindReview(db, { repoDir: dir, workingTree: true, taskId: bound.id, authorMember: 'claude', spec: 'x' }), (e) => e.code === 'INVALID_REVIEW_MODE');
    // Same-family and ambiguous-family MUST still be rejected in workingTree mode!
    await assert.rejects(() => runBlindReview(db, { repoDir: dir, workingTree: true, authorMember: 'claude', reviewerMember: 'claude', spec: 'x' }), (e) => e.code === 'SAME_FAMILY_REVIEW_FORBIDDEN');
    await assert.rejects(() => runBlindReview(db, { repoDir: dir, workingTree: true, authorMember: 'dsh', spec: 'x' }), (e) => e.code === 'AMBIGUOUS_AUTHOR_FAMILY');

    // Ad-hoc working-tree cross-family review succeeds transparently!
    const res = await runBlindReview(db, { repoDir: dir, workingTree: true, authorMember: 'claude', spec: 'Add extra flag', execute: false });
    assert.equal(res.ok, true);
    assert.equal(res.author, 'claude');
    assert.equal(res.author_source, 'working_tree_declared');
    assert.equal(res.verified_commit_author, false);
    assert.notEqual(res.reviewer_family, 'anthropic');
    assert.match(res.packet.prompt, /export const extra = true;/);
    assert.equal(res.packet.contains_author_transcript, false);
  } finally {
    for (const k of hostKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Reconciliation leaves historical approvals read-only and task execution never forwards them', async () => {
  const db = openDb(':memory:');
  try {
    db.prepare("INSERT INTO approvals(id,action,payload_sha256,status,expires_at,created_at) VALUES ('historical','external_send','old','approved','2000-01-01','1999-01-01')").run();
    const before = db.prepare('SELECT * FROM approvals').all();
    assert.equal((await reconcileOnce(db)).expired_approvals, 0);
    const task = createTask(db, { prompt: 'local check', member: 'codex' });
    let forwarded;
    const done = await executeTask(db, task.id, {
      approvalId: 'historical', testExecutor: async (_, options) => {
        forwarded = Object.hasOwn(options, 'approvalId');
        return { ok: true, text: 'local' };
      },
    });
    assert.equal(done.status, 'completed');
    assert.equal(forwarded, false);
    assert.deepEqual(db.prepare('SELECT * FROM approvals').all(), before);
  } finally { db.close(); }
});
