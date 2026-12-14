import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { checkWriteHubFactLock, runFallowCheck } from '../adapters/diff.mjs';
import { acquireMailFileLease, releaseMailFileLease } from '../adapters/mail.mjs';
import { runDbCommand } from '../bin/cli-commands.mjs';
import { commitWorktreeChanges } from '../adapters/vcs.mjs';
import { DEFAULT_CODYNC_ROLE_BOTS, kvGet, listAgents, openDb, setCooldown } from '../core/db.mjs';
import { decideApproval, expireStaleApprovals, requireApproval } from '../core/gates.mjs';
import { runProcess } from '../core/proc.mjs';
import { reconcileOnce } from '../core/reconcile.mjs';
import { attachTaskWorktree, cancelTask, createTask, executeTask, getTask, listTasks, planExecution, steerTask } from '../core/runtime.mjs';
import { validateSandboxPath } from '../core/sandbox.mjs';
import { isToolEnabled, probeUltraBurnAsync, setToolSlotEnabled, verifyTools } from '../core/tools.mjs';
import {
  createOrchestratedRun, executeOrchestratedRun, finalizeDispatchedRemoteTask,
  releasePersistedTaskMailLease, renewPersistedTaskMailLease, resumeOrchestratedTask,
  runDelegatePipeline, runOrchestratedTask,
} from '../core/workflow.mjs';
import { probeCloudDriver, runCodyncTurn, runMagpieTurn } from '../drivers/cloud.mjs';
import { probeDshDriver, runDshBatonTurn } from '../drivers/dsh.mjs';
import { probeMuseDriver } from '../drivers/muse.mjs';
import { findLayerBoundaryViolations } from '../scripts/check-budget.mjs';
import { createHttpServer } from '../surface/http.mjs';

function makeTempGitRepo(prefix = 'ch-astra-fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'export const b = 2;\n');
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'], { cwd: dir, windowsHide: true, stdio: 'pipe' });
  return dir;
}

function makeTempCfg(rootDir, extra = {}) {
  const cfg = {
    appRoot: rootDir,
    workspaceRoot: rootDir,
    dataDir: path.join(rootDir, 'data'),
    dbPath: ':memory:',
    legacyDbPath: '',
    worktreeDir: path.join(rootDir, 'worktrees'),
    statusDir: path.join(rootDir, 'data', 'status'),
    logDir: path.join(rootDir, 'logs'),
    integrationsPath: path.join(rootDir, 'data', 'integrations.json'),
    host: '127.0.0.1',
    port: 0,
    mailUrl: 'http://127.0.0.1:1',
    integrations: {},
    ...extra,
  };
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(cfg.worktreeDir, { recursive: true });
  fs.mkdirSync(cfg.statusDir, { recursive: true });
  return cfg;
}

async function startMockMailServer({ grantAll = true, emptyGrant = false, failAcquire = false, failRelease = false } = {}) {
  const calls = [];
  const state = { grantAll, emptyGrant, failAcquire, failRelease };
  const server = http.createServer((req, res) => {
    // Synchronous validation of 1600 paths can exceed loopback keep-alive; close connections to prevent ECONNRESET from hiding lease assertions.
    res.setHeader("Connection", "close");
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      calls.push(msg);
      let result = {};
      if (msg.method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
      } else if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (name === 'file_reservation_paths') {
          if (state.failAcquire) {
            result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'acquire_failed' }) }] };
          } else {
            const paths = args.paths || [];
            const granted = state.emptyGrant ? [] : (state.grantAll ? paths : paths.slice(0, 1));
            const payload = { granted, conflicts: [] };
            result = { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
          }
        } else if (name === 'release_file_reservations' && state.failRelease) {
          result = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'release_failed' }) }] };
        } else {
          result = { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'mock_mail_sid' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, calls, state };
}

test('H-01 + H-08 + N-01 + N-02: Shared remote poll runs persisted/overridden verify_cmd + snapshot, non-shared cloud blocks stale local CI, stale poll ABA is blocked, and step CAS fires post-read', async () => {
  const repo = makeTempGitRepo('ch-h01-repo-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-h01-app-'));
  const cfg = makeTempCfg(tmp, { workspaceRoot: repo });
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('dsh', 'muse', 'codex', 'claude', 'codex-cloud')").run();
    const created = await createOrchestratedRun(db, {
      prompt: 'remote verify test',
      member: 'dsh',
      projectDir: repo,
      verifyCmd: 'node -e "process.exit(0)"',
      useWorktree: true,
      cfg,
    });
    const dispatched = await executeOrchestratedRun(db, created, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_job_1' });
        return { ok: true, external_id: 'dsh_job_1', pending_remote: true, text: 'waiting' };
      },
    });
    assert.equal(dispatched.task.status, 'dispatched');
    const wtPath = dispatched.task.worktree_path;
    fs.writeFileSync(path.join(wtPath, 'src', 'a.mjs'), 'export const a = 42;\n');

    const rec = await reconcileOnce(db, {
      pollRemote: true,
      cfg,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_job_1', pending_remote: false, text: 'remote finished' }),
    });
    assert.equal(rec.polled_remote_tasks.length, 1);
    assert.equal(rec.polled_remote_tasks[0].status, 'completed');
    const after = getTask(db, dispatched.task.id);
    assert.equal(after.status, 'completed');
    assert.equal(after.ci_round, 1, 'persisted verify_cmd must execute on shared-workspace remote poll completion');
    const execStep = after.steps.find((s) => s.kind === 'engine_turn');
    assert.equal(execStep.status, 'completed');
    assert.equal(execStep.output.pending_remote, false, 'step output_json must reflect final remote result');
    assert.equal(execStep.output.text, 'remote finished');
    const snapStep = after.steps.find((s) => s.kind === 'snapshot');
    assert.equal(snapStep?.output?.committed, true, 'worktree snapshot must run on remote poll completion');

    // H-01b: Resume-time verifyCmd override is persisted BEFORE pending_remote dispatch so reconciler enforces it
    const noVerifyRun = await createOrchestratedRun(db, {
      prompt: 'override verify on resume', member: 'dsh', projectDir: repo, useWorktree: false, cfg,
    });
    const rDisp = await resumeOrchestratedTask(db, noVerifyRun.task.id, {
      verifyCmd: 'node -e "process.exit(1)"',
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_override_verify' });
        return { ok: true, external_id: 'dsh_override_verify', pending_remote: true, text: 'queued' };
      },
    });
    assert.equal(rDisp.status, 'dispatched');
    const recOv = await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_override_verify', pending_remote: false, text: 'done' }),
    });
    assert.equal(recOv.polled_remote_tasks[0].status, 'ci_failed');
    const afterOv = getTask(db, noVerifyRun.task.id);
    assert.equal(afterOv.status, 'ci_failed', 'persisted resume verifyCmd override MUST fail CI in reconciler');
    assert.equal(afterOv.ci_round, 1);

    // H-01c: >32 KiB constraints persist losslessly; corrupted constraints refuse resume
    const bigVerify = ['node', '-e', `/* ${'x'.repeat(35000)} */ process.exit(0)`];
    const bigConstTask = createTask(db, { prompt: 'big constraints', member: 'codex', projectDir: repo, verifyCmd: bigVerify, pinned: true });
    assert.equal(getTask(db, bigConstTask.id).constraints.pinned, true);
    assert.equal(getTask(db, bigConstTask.id).constraints.verify_cmd[2].length, bigVerify[2].length);
    db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(JSON.stringify({ _truncated: true }), `constraints:${bigConstTask.id}`);
    assert.equal(getTask(db, bigConstTask.id).constraints_corrupt, true);
    await assert.rejects(
      () => resumeOrchestratedTask(db, bigConstTask.id, { cfg, testExecutor: async () => ({ ok: true, text: 'x' }) }),
      (e) => e.code === 'CORRUPT_CONSTRAINTS',
    );

    // H-01d: Concurrent resume loser (TASK_STATE_CONFLICT) MUST NOT pollute winner's persisted constraints
    const raceConstTask = createTask(db, { prompt: 'concurrent constraints', member: 'dsh', projectDir: repo });
    let releaseWinner;
    const winnerGate = new Promise((r) => { releaseWinner = r; });
    const pWin = resumeOrchestratedTask(db, raceConstTask.id, {
      intent: 'implement', sandboxProfile: 'strict', verifyCmd: 'node -e "/* win */ process.exit(0)"', cfg,
      testExecutor: async (_a, opts) => {
        await winnerGate;
        opts.onExternalRef?.({ external_id: 'dsh_win_1' });
        return { ok: true, external_id: 'dsh_win_1', pending_remote: true, text: 'winner dispatched' };
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    await assert.rejects(
      () => resumeOrchestratedTask(db, raceConstTask.id, {
        intent: 'review', sandboxProfile: 'relaxed', verifyCmd: 'node -e "/* lose */ process.exit(1)"', cfg,
        testExecutor: async () => ({ ok: true, text: 'loser' }),
      }),
      (e) => e.code === 'TASK_ALREADY_RUNNING' || e.code === 'TASK_STATE_CONFLICT',
    );
    releaseWinner();
    const wonRes = await pWin;
    assert.equal(wonRes.status, 'dispatched');
    assert.equal(wonRes.constraints.intent, 'implement', 'losing resume must NOT overwrite winner intent');
    assert.equal(wonRes.constraints.sandbox_profile, 'strict', 'losing resume must NOT overwrite winner sandbox');
    assert.match(wonRes.constraints.verify_cmd, /win/);
    cancelTask(db, raceConstTask.id, 'cleanup_race_const');

    // N-02: Non-shared cloud driver (codex-cloud) MUST NOT complete on un-applied remote changes (BOTH with AND without worktree/CI!)
    const cloudNoWt = await createOrchestratedRun(db, {
      prompt: 'cloud implement no wt no ci', member: 'codex-cloud', projectDir: repo, useWorktree: false, cfg,
    });
    let noWtFetched = false;
    const cloudNoWtRes = await executeOrchestratedRun(db, cloudNoWt, {
      cfg,
      testExecutor: async (_a, opts) => {
        if (opts.pollOnly === false && opts.externalId) {
          noWtFetched = true;
          return { ok: true, external_id: opts.externalId, pending_remote: false, diff_available: true, changes_applied_locally: false, text: '--- DIFF ---\n+ok' };
        }
        return { ok: true, external_id: 'task_cld_nowt', pending_remote: false, diff_available: false, workspace_shared: false, changes_applied_locally: false, text: 'status: completed' };
      },
    });
    assert.equal(cloudNoWtRes.task.status, 'needs_human', 'non-shared cloud implement without worktree/CI must STILL require local apply');
    assert.equal(cloudNoWtRes.task.error_code, 'REMOTE_CHANGES_NOT_APPLIED');
    assert.equal(noWtFetched, true, 'codex-cloud must trigger remote_fetch even without worktree/CI');

    const cloudCreated = await createOrchestratedRun(db, {
      prompt: 'cloud implement', member: 'codex-cloud', projectDir: repo,
      verifyCmd: 'node -e "process.exit(0)"', useWorktree: true, cfg,
    });
    const cloudDisp = await executeOrchestratedRun(db, cloudCreated, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'task_cld_n02' });
        return { ok: true, external_id: 'task_cld_n02', pending_remote: true, text: 'queued' };
      },
    });
    assert.equal(cloudDisp.task.status, 'dispatched');
    const cloudCalls = [];
    const recCloud = await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async (_a, opts) => {
        cloudCalls.push({ pollOnly: Boolean(opts.pollOnly), externalId: opts.externalId });
        if (opts.pollOnly) {
          return { ok: true, external_id: 'task_cld_n02', pending_remote: false, diff_available: false, workspace_shared: false, changes_applied_locally: false, text: 'status: completed' };
        }
        return { ok: true, external_id: 'task_cld_n02', pending_remote: false, diff_available: true, workspace_shared: false, changes_applied_locally: false, text: 'status: completed\n--- DIFF ---\n+export const cloud = 1;' };
      },
    });
    assert.equal(recCloud.polled_remote_tasks[0].status, 'needs_human');
    const cloudAfter = getTask(db, cloudDisp.task.id);
    assert.equal(cloudAfter.status, 'needs_human');
    assert.equal(cloudAfter.error_code, 'REMOTE_CHANGES_NOT_APPLIED');
    assert.equal(cloudAfter.ci_round, 0, 'local CI MUST NOT pass on stale unchanged local code');
    assert.ok(cloudCalls.some((c) => c.pollOnly === false), 'must fetch remote diff artifact when pollOnly skipped diff');
    assert.match(cloudAfter.result_text, /--- DIFF ---/);

    // N-01: Stale remote poll returning REMOTE_NEEDS_HUMAN MUST NOT overwrite a newer dispatch generation (ABA race)
    const abaTask = createTask(db, { prompt: 'aba poll race', member: 'dsh', projectDir: repo });
    await executeTask(db, abaTask.id, {
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_aba_1' });
        return { ok: true, external_id: 'dsh_aba_1', pending_remote: true, text: 'attempt 1' };
      },
    });
    const recAba = await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async () => {
        // While stale poll for attempt 1 is in flight, attempt 1 pauses and attempt 2 is freshly dispatched
        db.prepare("UPDATE tasks SET status = 'needs_human', exec_gen = exec_gen + 1 WHERE id = ?").run(abaTask.id);
        await executeTask(db, abaTask.id, {
          testExecutor: async (_a, opts) => {
            opts.onExternalRef?.({ external_id: 'dsh_aba_2' });
            return { ok: true, external_id: 'dsh_aba_2', pending_remote: true, text: 'attempt 2' };
          },
        });
        const err = new Error('stale attempt 1 needs human');
        err.code = 'REMOTE_NEEDS_HUMAN';
        throw err;
      },
    });
    assert.equal(recAba.polled_remote_tasks.length, 0, 'stale poll ABA must NOT report failure for newer dispatch');
    const abaAfter = getTask(db, abaTask.id);
    assert.equal(abaAfter.status, 'dispatched');
    assert.equal(abaAfter.external_id, 'dsh_aba_2');
    assert.equal(abaAfter.steps[0].status, 'dispatched');
    cancelTask(db, abaTask.id, 'cleanup_after_aba_test');

    // N-01b: Step CAS mismatch (attempts changed while exec_gen & external_id unchanged) MUST abort task mutation on both success and failure
    const stepCasTask = createTask(db, { prompt: 'step cas strict', member: 'dsh', projectDir: repo });
    await executeTask(db, stepCasTask.id, {
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_scas_1' });
        return { ok: true, external_id: 'dsh_scas_1', pending_remote: true, text: 'att 1' };
      },
    });
    const beforeScas = getTask(db, stepCasTask.id);
    const stepRow0 = beforeScas.steps[0];
    db.prepare('UPDATE steps SET attempts = 2 WHERE id = ?').run(stepRow0.id);
    const staleSuccess = await finalizeDispatchedRemoteTask(db, stepCasTask.id, { ok: true, external_id: 'dsh_scas_1', pending_remote: false, text: 'stale ok' }, {
      cfg, expectedExecGen: beforeScas.exec_gen, expectedExternalId: 'dsh_scas_1',
      expectedStepId: stepRow0.id, expectedStepAttempts: 1,
    });
    assert.equal(staleSuccess.claimed, false, 'step CAS mismatch must reject task finalization');
    assert.equal(getTask(db, stepCasTask.id).status, 'dispatched', 'task must remain dispatched when step CAS fails');

    // N-01d: Changing ONLY steps.exec_gen OR deleting active step MUST ALSO abort both finalize and failure transitions
    db.prepare('UPDATE steps SET attempts = 1, exec_gen = 999 WHERE id = ?').run(stepRow0.id);
    const wrongGenFin = await finalizeDispatchedRemoteTask(db, stepCasTask.id, { ok: true, external_id: 'dsh_scas_1', pending_remote: false, text: 'wrong gen' }, {
      cfg, expectedExecGen: beforeScas.exec_gen, expectedExternalId: 'dsh_scas_1',
      expectedStepId: stepRow0.id, expectedStepAttempts: 1,
    });
    assert.equal(wrongGenFin.claimed, false, 'steps.exec_gen mismatch must reject task finalization');
    const wrongGenPoll = await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async () => { const e = new Error('fail'); e.code = 'REMOTE_NEEDS_HUMAN'; throw e; },
    });
    assert.equal(wrongGenPoll.polled_remote_tasks.length, 0, 'wrong-gen step must not be polled/failed');
    assert.equal(getTask(db, stepCasTask.id).status, 'dispatched');
    db.prepare('DELETE FROM steps WHERE id = ?').run(stepRow0.id);
    const missingStepFin = await finalizeDispatchedRemoteTask(db, stepCasTask.id, { ok: true, external_id: 'dsh_scas_1', pending_remote: false, text: 'missing step' }, { cfg });
    assert.equal(missingStepFin.claimed, false, 'missing active step must reject finalization');
    assert.equal(getTask(db, stepCasTask.id).status, 'dispatched');
    cancelTask(db, stepCasTask.id, 'cleanup_step_cas');

    // N-01c: implement -> review -> implement supersedes old dispatched step and binds poll to exact active exec_gen step
    const multiIntent = createTask(db, { prompt: 'multi intent steps', member: 'dsh', projectDir: repo });
    await executeTask(db, multiIntent.id, {
      intent: 'implement',
      testExecutor: async (_a, opts) => { opts.onExternalRef?.({ external_id: 'dsh_mi_1' }); return { ok: true, external_id: 'dsh_mi_1', pending_remote: true, text: 'impl 1' }; },
    });
    await executeTask(db, multiIntent.id, {
      intent: 'review',
      testExecutor: async () => ({ ok: true, external_id: 'dsh_mi_1', pending_remote: true, text: 'rev 1' }),
    });
    await executeTask(db, multiIntent.id, {
      intent: 'implement',
      testExecutor: async () => ({ ok: true, external_id: 'dsh_mi_1', pending_remote: true, text: 'impl 2' }),
    });
    const miMid = getTask(db, multiIntent.id);
    const activeMiSteps = miMid.steps.filter((s) => s.status === 'dispatched');
    assert.equal(activeMiSteps.length, 1, 'only the active exec_gen dispatched step should remain dispatched');
    assert.equal(activeMiSteps[0].step_key, 'exec:implement:r0');
    assert.equal(activeMiSteps[0].exec_gen, miMid.exec_gen);
    cancelTask(db, multiIntent.id, 'cleanup_multi_intent');

    // N-01e: Partial unique index prevents duplicate same-gen dispatched steps; even if bypassed, BOTH finalize & failure abort unconditionally; wrong expectedStepId with omitted attempts also aborts
    const dupTask = createTask(db, { prompt: 'dup step guard', member: 'dsh', projectDir: repo });
    await executeTask(db, dupTask.id, {
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_dup_1' });
        return { ok: true, external_id: 'dsh_dup_1', pending_remote: true, text: 'gen 1' };
      },
    });
    const dupSnap = getTask(db, dupTask.id);
    // Wrong expectedStepId with omitted expectedStepAttempts MUST abort (never silently fall back!)
    const wrongIdOnly = await finalizeDispatchedRemoteTask(db, dupTask.id, { ok: true, external_id: 'dsh_dup_1', pending_remote: false, text: 'bad id' }, {
      cfg, expectedExecGen: dupSnap.exec_gen, expectedExternalId: 'dsh_dup_1', expectedStepId: 'stp_wrong_id',
    });
    assert.equal(wrongIdOnly.claimed, false, 'wrong expectedStepId with omitted attempts must reject');
    assert.equal(getTask(db, dupTask.id).status, 'dispatched');
    // Partial unique index enforces uniqueness at DB level
    assert.throws(() => {
      db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, exec_gen, attempts) VALUES ('stp_dup_idx', ?, 'exec:dup:r0', 'engine_turn', 'dispatched', 'h', '{}', ?, 1)")
        .run(dupTask.id, dupSnap.exec_gen);
    }, /UNIQUE/i, 'idx_steps_one_dispatched_per_gen must reject duplicate same-gen dispatched step');
    // Even if index is dropped in a separate DB and 2nd same-gen dispatched step appears mid-poll, commit tx MUST abort on both success & terminal failure
    const dupDb = openDb(':memory:');
    try {
      const tDup = createTask(dupDb, { prompt: 'mid-poll dup', member: 'dsh', projectDir: repo });
      await executeTask(dupDb, tDup.id, {
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_dup_mid' });
          return { ok: true, external_id: 'dsh_dup_mid', pending_remote: true, text: 'gen 1' };
        },
      });
      dupDb.exec('DROP INDEX idx_steps_one_dispatched_per_gen');
      const midSnap = getTask(dupDb, tDup.id);
      const midStep = midSnap.steps[0];
      const injectDup = () => dupDb.prepare("INSERT OR IGNORE INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, exec_gen, attempts) VALUES ('stp_mid_dup', ?, 'exec:mid:r0', 'engine_turn', 'dispatched', 'h', '{}', ?, 1)")
        .run(tDup.id, midSnap.exec_gen);
      const pollOkMid = await reconcileOnce(dupDb, {
        pollRemote: true, cfg,
        testExecutor: async () => { injectDup(); return { ok: true, external_id: 'dsh_dup_mid', pending_remote: false, text: 'ok' }; },
      });
      assert.equal(pollOkMid.polled_remote_tasks.length, 0, 'success commit must abort when 2nd same-gen dispatched step appeared mid-poll');
      assert.equal(getTask(dupDb, tDup.id).status, 'dispatched');
      dupDb.prepare("DELETE FROM steps WHERE id = 'stp_mid_dup'").run();
      const pollFailMid = await reconcileOnce(dupDb, {
        pollRemote: true, cfg,
        testExecutor: async () => { injectDup(); const e = new Error('dead'); e.code = 'DSH_RUN_FAILED'; throw e; },
      });
      assert.equal(pollFailMid.polled_remote_tasks.length, 0, 'failure commit must abort when 2nd same-gen dispatched step appeared mid-poll');
      assert.equal(getTask(dupDb, tDup.id).status, 'dispatched');
      const directFinMid = await finalizeDispatchedRemoteTask(dupDb, tDup.id, { ok: true, external_id: 'dsh_dup_mid', pending_remote: false, text: 'ok' }, {
        cfg, expectedExecGen: midSnap.exec_gen, expectedExternalId: 'dsh_dup_mid',
        expectedStepId: midStep.id, expectedStepAttempts: midStep.attempts,
      });
      assert.equal(directFinMid.claimed, false, 'direct finalize must also reject when 2 active dispatched steps exist');
    } finally {
      dupDb.close();
    }
    cancelTask(db, dupTask.id, 'cleanup_dup_step');

    // H-08 cancel race during remote poll: cancelled task must NOT be reported as completed
    const cancelRaceTask = createTask(db, { prompt: 'cancel race', member: 'dsh', projectDir: repo });
    await executeTask(db, cancelRaceTask.id, {
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_cancel_race' });
        return { ok: true, external_id: 'dsh_cancel_race', pending_remote: true, text: 'queued' };
      },
    });
    const recCancel = await reconcileOnce(db, {
      pollRemote: true,
      cfg,
      testExecutor: async () => {
        cancelTask(db, cancelRaceTask.id, 'cancelled_mid_poll');
        return { ok: true, external_id: 'dsh_cancel_race', pending_remote: false, text: 'late finish' };
      },
    });
    assert.equal(recCancel.polled_remote_tasks.length, 0, 'cancelled task must not be reported as completed');
    const cancelled = getTask(db, cancelRaceTask.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.steps[0].status, 'cancelled', 'dispatched step must also transition to cancelled');

    // H-08 step orphan CAS: distinct task owner_pid (alive) vs step owner_pid (dead) ensures mutation happens STRICTLY AFTER runningSteps query
    const stepRace = createTask(db, { prompt: 'step cas race', member: 'codex', projectDir: repo });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old', owner_pid = 111110, pid = NULL WHERE id = ?").run(stepRace.id);
    db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, pid, owner_pid, owner_pid_start_time, attempts, started_at) VALUES ('stp_cas_1', ?, 'exec:implement:r0', 'engine_turn', 'running', 'h', '{}', NULL, 111111, 't1', 1, '2020-01-01T00:00:00Z')").run(stepRace.id);
    let mutatedDuringStepProbe = false;
    const recCas = await reconcileOnce(db, {
      currentBootId: 'boot_new',
      isAlive: async (pid) => {
        if (pid === 111110) return true; // task sibling alive -> task loop skips without touching step
        if (pid === 111111) {
          mutatedDuringStepProbe = true;
          db.prepare("UPDATE steps SET owner_pid = 222222, owner_pid_start_time = 't2', attempts = 2 WHERE id = 'stp_cas_1'").run();
          return false;
        }
        return true;
      },
    });
    assert.equal(mutatedDuringStepProbe, true, 'mutation must occur during step isAlive probe (post runningSteps read)');
    assert.ok(!recCas.orphaned_steps.includes('stp_cas_1'), 'reclaimed step must not be orphaned by stale CAS');
    const stpRow = db.prepare("SELECT status, owner_pid, attempts FROM steps WHERE id = 'stp_cas_1'").get();
    assert.equal(stpRow.status, 'running');
    assert.equal(stpRow.owner_pid, 222222);
    assert.equal(stpRow.attempts, 2);
  } finally {
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H-02: Resuming after 2 failed CI rounds halts immediately (sequential AND interleaved TOCTOU race) with 0 third engine invocation', async () => {
  const repo = makeTempGitRepo('ch-h02-repo-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-h02-app-'));
  const cfg = makeTempCfg(tmp, { workspaceRoot: repo });
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('codex', 'claude', 'dsh')").run();
    let engineCalls = 0;
    const exec = async () => { engineCalls += 1; return { ok: true, text: `run-${engineCalls}` }; };
    const created = await createOrchestratedRun(db, {
      prompt: 'ci cap test', member: 'codex', projectDir: repo,
      verifyCmd: 'node -e "process.exit(1)"', useWorktree: false, cfg,
    });
    const r1 = await executeOrchestratedRun(db, created, { cfg, testExecutor: exec });
    assert.equal(r1.task.status, 'ci_failed');
    assert.equal(r1.task.ci_round, 1);
    assert.equal(engineCalls, 1);

    // Interleaved TOCTOU race: Process A enters assertTaskResumableLive at ci_round=1 while Process B completes round 2
    let releaseA;
    const gateA = new Promise((resolve) => { releaseA = resolve; });
    const raceTask = createTask(db, { prompt: 'toctou race', member: 'dsh', projectDir: repo, verifyCmd: 'node -e "process.exit(1)"' });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old', owner_pid = 888881, owner_pid_start_time = 't0', external_id = 'ext_1', remote_active = 1, ci_round = 1 WHERE id = ?").run(raceTask.id);
    let raceEngineCalls = 1;
    let enteredIsAliveA = false;
    const procA = executeTask(db, raceTask.id, {
      intent: 'review',
      cfg,
      isAlive: async () => {
        enteredIsAliveA = true;
        await gateA;
        return false;
      },
      testExecutor: async () => { raceEngineCalls += 1; return { ok: true, text: 'should never run 3rd turn' }; },
      ciRunner: async () => ({ ok: false }),
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(enteredIsAliveA, true);
    // Process B completes round 2 and leaves task at ci_round=2, needs_human while Process A is paused
    db.prepare("UPDATE tasks SET status = 'needs_human', ci_round = 2, exec_gen = exec_gen + 1, error_code = 'CI_FAILED' WHERE id = ?").run(raceTask.id);
    raceEngineCalls = 2;
    releaseA();
    const resA = await procA;
    assert.equal(resA.status, 'needs_human');
    assert.equal(resA.error_code, 'MAX_CI_ROUNDS_EXCEEDED');
    assert.equal(raceEngineCalls, 2, 'interleaved Process A MUST NOT invoke a 3rd engine turn');

    // Sequential round 2 -> round 3 cap check
    const r2 = await resumeOrchestratedTask(db, r1.task.id, { cfg, testExecutor: exec });
    assert.equal(r2.status, 'needs_human');
    assert.equal(r2.ci_round, 2);
    assert.equal(engineCalls, 2);

    const r3 = await resumeOrchestratedTask(db, r1.task.id, { cfg, testExecutor: exec });
    assert.equal(r3.status, 'needs_human');
    assert.equal(r3.error_code, 'MAX_CI_ROUNDS_EXCEEDED');
    assert.equal(r3.ci_cap_reached, true);
    assert.equal(engineCalls, 2, '3rd resume MUST NOT invoke engine again');

    // Direct executeTask must also enforce the cap before calling engine
    const r4 = await executeTask(db, r1.task.id, { cfg, testExecutor: exec, ciRunner: async () => ({ ok: false }) });
    assert.equal(r4.status, 'needs_human');
    assert.equal(engineCalls, 2, 'direct executeTask MUST NOT invoke engine past CI cap');
  } finally {
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H-03 + H-04 + H-05: Parallel plans keep explicit pinned member, never drop >4 file_sets, normalize paths, and scope worker prompts', async () => {
  const repo = makeTempGitRepo('ch-h03-repo-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-h03-app-'));
  const mail = await startMockMailServer();
  const cfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: mail.url });
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('codex', 'claude', 'dsh', 'codync')").run();

    // H-05 normalized overlap detection: core/./runtime.mjs === core/runtime.mjs
    const overlapPlan = planExecution(db, {
      prompt: 'overlap check',
      fileSets: [['core/./runtime.mjs'], ['core/runtime.mjs']],
      leasesAvailable: true,
    });
    assert.equal(overlapPlan.mode, 'single_agent');
    assert.equal(overlapPlan.reason, 'overlapping_file_sets_collapsed_to_single_agent');

    // H-03 explicit member pinned across parallel workers + H-04 all 5 file_sets preserved
    const fiveSets = [['src/f1.mjs'], ['src/f2.mjs'], ['src/f3.mjs'], ['src/f4.mjs'], ['src/f5.mjs']];
    const created = await createOrchestratedRun(db, {
      prompt: 'Edit assigned file',
      member: 'claude',
      projectDir: repo,
      fileSets: fiveSets,
      useWorktree: false,
      cfg,
    });
    assert.equal(created.plan.mode, 'parallel_disjoint');
    assert.equal(created.tasks.length, 5, 'must NOT silently drop 5th file_set');
    assert.ok(created.tasks.every((t) => t.member === 'claude'), 'explicit member=claude must stay pinned on every parallel worker');
    assert.ok(created.tasks.every((t) => t.constraints.pinned === true));

    const seenScopes = [];
    const executed = await executeOrchestratedRun(db, created, {
      cfg,
      testExecutor: async (agent, opts) => {
        seenScopes.push({ member: agent.id, assignedFiles: opts.assignedFiles, prompt: opts.prompt });
        return { ok: true, text: 'done' };
      },
    });
    assert.equal(executed.tasks.length, 5);
    assert.ok(executed.tasks.every((t) => t.status === 'completed'));
    const distinctAssigned = new Set(seenScopes.map((s) => JSON.stringify(s.assignedFiles)));
    assert.equal(distinctAssigned.size, 5, 'each parallel worker must receive its own distinct assignedFiles');
    assert.ok(seenScopes.every((s) => s.prompt.includes('[Assigned File Scope') && s.prompt.includes(s.assignedFiles[0])));

    // N-05a: Parallel remote dispatched tasks occupy concurrency slots (cap=4 leaves tasks 5..6 queued in created)
    const sixSets = [['src/g1.mjs'], ['src/g2.mjs'], ['src/g3.mjs'], ['src/g4.mjs'], ['src/g5.mjs'], ['src/g6.mjs']];
    const remoteBatch = await createOrchestratedRun(db, {
      prompt: 'Remote parallel cap', member: 'dsh', projectDir: repo, fileSets: sixSets, useWorktree: false, cfg,
    });
    let remIdx = 0;
    const remExec = await executeOrchestratedRun(db, remoteBatch, {
      cfg,
      testExecutor: async (_a, opts) => {
        remIdx += 1;
        const ext = `dsh_slot_${remIdx}`;
        opts.onExternalRef?.({ external_id: ext });
        return { ok: true, external_id: ext, pending_remote: true, text: 'dispatched' };
      },
    });
    assert.equal(remExec.tasks.length, 6);
    assert.equal(remExec.tasks.filter((t) => t.status === 'dispatched').length, 4, 'dispatched remote tasks must respect max_concurrency=4');
    assert.equal(remExec.tasks.filter((t) => t.status === 'created' && t.queued_for_slot).length, 2, 'remaining 2 tasks stay queued');

    // N-05b: Directly resuming queued task #5 while 4 remain dispatched MUST still stay queued (NEVER 5 concurrent!)
    const task5 = remExec.tasks[4];
    const blocked5 = await resumeOrchestratedTask(db, task5.id, {
      cfg,
      testExecutor: async () => ({ ok: true, external_id: 'should_not_dispatch', pending_remote: true, text: 'nope' }),
    });
    assert.equal(blocked5.status, 'created', 'resuming queued batch task while at max_concurrency=4 must keep it queued');
    assert.equal(blocked5.queued_for_slot, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE batch_id = ? AND status = 'dispatched'").get(remoteBatch.batch_id).n, 4);

    // N-05c: Completing worker #1 frees a slot and automatically dispatches queued task #5!
    const worker1 = remExec.tasks[0];
    await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async (_a, opts) => {
        if (opts.externalId === worker1.external_id) {
          return { ok: true, external_id: opts.externalId, pending_remote: false, text: 'worker 1 finished' };
        }
        if (!opts.externalId) {
          opts.onExternalRef?.({ external_id: 'dsh_slot_backfill_5' });
          return { ok: true, external_id: 'dsh_slot_backfill_5', pending_remote: true, text: 'backfilled' };
        }
        return { ok: true, external_id: opts.externalId, pending_remote: true, text: 'still running' };
      },
    });
    assert.equal(getTask(db, worker1.id).status, 'completed');
    assert.equal(getTask(db, task5.id).status, 'dispatched', 'freeing a batch slot must auto-dispatch queued task #5');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE batch_id = ? AND status = 'dispatched'").get(remoteBatch.batch_id).n, 4);

    // P4-01: Pure plan-only batch (`execute: false`) MUST NEVER be auto-executed by reconciler backfill!
    const planOnlyBatch = await createOrchestratedRun(db, {
      prompt: 'Plan only do not run', member: 'dsh', projectDir: repo,
      fileSets: [['src/p1.mjs'], ['src/p2.mjs']], useWorktree: false, cfg,
    });
    let planOnlyCalls = 0;
    await reconcileOnce(db, {
      pollRemote: false, dispatchQueued: true, cfg,
      testExecutor: async () => { planOnlyCalls += 1; return { ok: true, text: 'MUST NOT RUN' }; },
    });
    assert.equal(planOnlyCalls, 0, 'reconciler MUST NOT execute plan-only (execution_enabled=false) batch');
    assert.ok(planOnlyBatch.tasks.every((t) => getTask(db, t.id).status === 'created'));

    // P4-03: Parallel batch with 19 KiB verifyCmd succeeds (batch metadata does NOT duplicate verify_cmd into 16 KiB KV)
    const bigParallel = await createOrchestratedRun(db, {
      prompt: 'big verify parallel', member: 'claude', projectDir: repo,
      fileSets: [['src/bp1.mjs'], ['src/bp2.mjs']],
      verifyCmd: ['node', '-e', `/* ${'v'.repeat(19000)} */ process.exit(0)`],
      useWorktree: false, cfg,
    });
    assert.equal(bigParallel.tasks.length, 2);

    // N-05e: Active remote_active RATE_LIMITED task counts toward max_concurrency=4 (never 5 active remote tasks!)
    for (const rt of remoteBatch.tasks) cancelTask(db, rt.id, 'cleanup_n05');
    const rateCapBatch = await createOrchestratedRun(db, {
      prompt: 'Rate cap concurrency', member: 'dsh', projectDir: repo, fileSets: sixSets, useWorktree: false, cfg,
    });
    let rcIdx = 0;
    const rcExec = await executeOrchestratedRun(db, rateCapBatch, {
      cfg,
      testExecutor: async (_a, opts) => {
        rcIdx += 1;
        const ext = `dsh_rc_${rcIdx}`;
        opts.onExternalRef?.({ external_id: ext });
        if (rcIdx === 1) {
          const e = new Error('429 after send');
          e.is429 = true;
          throw e;
        }
        return { ok: true, external_id: ext, pending_remote: true, text: 'dispatched' };
      },
    });
    const activeRc = rcExec.tasks.filter((t) => t.status === 'dispatched' || Number(t.remote_active || 0) === 1).length;
    assert.ok(activeRc <= 4, `expected <=4 active remote tasks (incl. remote_active 429), got ${activeRc}`);
    for (const rt of rateCapBatch.tasks) cancelTask(db, rt.id, 'cleanup_rc');
    db.prepare("DELETE FROM cooldowns WHERE member = 'dsh'").run();

    // N-05f: Freeing 2 slots simultaneously in a 6-task batch with failing verify_cmd MUST execute workers 5 & 6 ONCE each (zero recursive double execution!)
    const dblSlotBatch = await createOrchestratedRun(db, {
      prompt: 'Two free slots no double backfill', member: 'dsh', projectDir: repo, fileSets: sixSets,
      verifyCmd: 'node -e "process.exit(9)"', useWorktree: false, cfg,
    });
    let dsIdx = 0;
    const dsExec = await executeOrchestratedRun(db, dblSlotBatch, {
      cfg,
      testExecutor: async (_a, opts) => {
        dsIdx += 1;
        const ext = `dsh_dbl_${dsIdx}`;
        opts.onExternalRef?.({ external_id: ext });
        return { ok: true, external_id: ext, pending_remote: true, text: 'dispatched' };
      },
    });
    assert.equal(dsExec.tasks.filter((t) => t.status === 'dispatched').length, 4);
    // Simultaneously complete tasks 1 & 2 to open 2 slots at once
    cancelTask(db, dsExec.tasks[0].id, 'free_slot_1');
    cancelTask(db, dsExec.tasks[1].id, 'free_slot_2');
    const backfillOrder = [];
    await reconcileOnce(db, {
      pollRemote: false, dispatchQueued: true, cfg,
      testExecutor: async (_a, opts) => {
        backfillOrder.push(opts.trackKey);
        return { ok: true, text: 'ran once' };
      },
    });
    assert.deepEqual(backfillOrder, [dsExec.tasks[4].id, dsExec.tasks[5].id], 'each queued task must execute strictly ONCE when 2 slots free simultaneously');
    assert.equal(getTask(db, dsExec.tasks[4].id).status, 'ci_failed');
    assert.equal(getTask(db, dsExec.tasks[4].id).ci_round, 1);
    assert.equal(getTask(db, dsExec.tasks[5].id).status, 'ci_failed');
    assert.equal(getTask(db, dsExec.tasks[5].id).ci_round, 1);
    for (const rt of dblSlotBatch.tasks) cancelTask(db, rt.id, 'cleanup_dbl');

    // N-05g: Two concurrent reconcileOnce dispatchers racing for 1 freed batch slot MUST NOT self-conflict on mail lease or leak leases!
    const heldPaths = new Map();
    let exclusiveAcquires = 0;
    let exclusiveReleases = 0;
    let gateFirstAcqResolve;
    const gateFirstAcq = new Promise((r) => { gateFirstAcqResolve = r; });
    const exclSrv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', async () => {
        const msg = JSON.parse(b || '{}');
        let payload = { ok: true };
        if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') {
          exclusiveAcquires += 1;
          const reqPaths = msg.params.arguments.paths || [];
          const agent = msg.params.arguments.agent_name;
          const conflicts = reqPaths.filter((p) => heldPaths.has(p) && heldPaths.get(p) !== agent);
          if (conflicts.length) {
            payload = { granted: [], conflicts };
          } else {
            for (const p of reqPaths) heldPaths.set(p, agent);
            if (exclusiveAcquires === 5) await gateFirstAcq;
            payload = { granted: reqPaths, conflicts: [] };
          }
        } else if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations') {
          exclusiveReleases += 1;
          const agent = msg.params.arguments.agent_name;
          for (const p of (msg.params.arguments.paths || [])) {
            if (heldPaths.get(p) === agent) heldPaths.delete(p);
          }
          payload = { ok: true };
        }
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'excl_sid' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => exclSrv.listen(0, '127.0.0.1', r));
    try {
      const exclCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${exclSrv.address().port}` });
      const fiveRaceSets = [['src/r1.mjs'], ['src/r2.mjs'], ['src/r3.mjs'], ['src/r4.mjs'], ['src/r5.mjs']];
      const raceBatch = await createOrchestratedRun(db, {
        prompt: 'Concurrent backfill race', member: 'dsh', projectDir: repo, fileSets: fiveRaceSets, useWorktree: false, cfg: exclCfg,
      });
      let rbIdx = 0;
      const rbExec = await executeOrchestratedRun(db, raceBatch, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          rbIdx += 1;
          const ext = `dsh_rb_${rbIdx}`;
          opts.onExternalRef?.({ external_id: ext });
          return { ok: true, external_id: ext, pending_remote: true, text: 'dispatched' };
        },
      });
      assert.equal(rbExec.tasks.filter((t) => t.status === 'dispatched').length, 4);
      // Free slot #1 cleanly
      cancelTask(db, rbExec.tasks[0].id, 'free_race_slot');
      const acqBefore = exclusiveAcquires;
      const relBefore = exclusiveReleases;
      let task5Runs = 0;
      const p1 = reconcileOnce(db, {
        pollRemote: false, dispatchQueued: true, cfg: exclCfg,
        testExecutor: async () => { task5Runs += 1; return { ok: true, text: 'task5 ran once' }; },
      });
      const p2 = reconcileOnce(db, {
        pollRemote: false, dispatchQueued: true, cfg: exclCfg,
        testExecutor: async () => { task5Runs += 1; return { ok: true, text: 'task5 ran once' }; },
      });
      await new Promise((r) => setTimeout(r, 40));
      gateFirstAcqResolve();
      await Promise.all([p1, p2]);
      const t5After = getTask(db, rbExec.tasks[4].id);
      assert.equal(t5After.status, 'completed', 'concurrent backfill must complete task #5 cleanly without MAIL_LEASE_CONFLICT');
      assert.equal(task5Runs, 1, 'task #5 engine must run strictly once');
      assert.equal(exclusiveAcquires - acqBefore, 1, 'only the SQLite claim winner may acquire a mail lease');
      assert.ok(exclusiveReleases - relBefore >= 1, 'completed task #5 lease must be released');
      assert.equal(heldPaths.has('src/r5.mjs'), false, 'zero leaked lease on src/r5.mjs');
      for (const rt of raceBatch.tasks) cancelTask(db, rt.id, 'cleanup_race_batch');
    } finally {
      exclSrv.close();
    }

    // N-05d: Worker init exception (e.g. createWorktree failing on workers 1..4) isolates failures and STILL runs workers 5..6
    const failBatch = await createOrchestratedRun(db, {
      prompt: 'Init error isolation', member: 'claude', projectDir: repo, fileSets: sixSets, useWorktree: true, cfg,
    });
    // Pre-create conflicting git branches for the first 4 tasks so createWorktree throws on workers 1..4
    for (let i = 0; i < 4; i += 1) {
      execFileSync('git', ['branch', `collab/claude/${failBatch.tasks[i].id}`], { cwd: repo, windowsHide: true, stdio: 'pipe' });
    }
    const isoExec = await executeOrchestratedRun(db, failBatch, {
      cfg,
      testExecutor: async () => ({ ok: true, text: 'worker survived' }),
    });
    assert.equal(isoExec.tasks.length, 6);
    assert.equal(isoExec.tasks.slice(0, 4).every((t) => t.status === 'failed'), true, 'failing workers must persist failed status');
    assert.equal(isoExec.tasks.slice(4).every((t) => t.status === 'completed'), true, 'workers 5..6 must still run and complete');
  } finally {
    mail.server.close();
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H-06 + H-11: Mail lease rejects empty grant, persists while remote task is dispatched, and file_set_json never silently truncates', async () => {
  const repo = makeTempGitRepo('ch-h06-repo-');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-h06-app-'));
  const emptyMail = await startMockMailServer({ emptyGrant: true });
  const goodMail = await startMockMailServer({ grantAll: true });
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('dsh', 'codex')").run();
    const emptyCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: emptyMail.url });
    const badLease = await acquireMailFileLease(emptyCfg, { projectDir: repo, paths: ['src/a.mjs'], agentName: 'Tester' });
    assert.equal(badLease.ok, false, 'empty granted:[] must NOT be accepted as ok:true');
    assert.equal(badLease.reason, 'incomplete_grant');

    // H-06: remote task returning pending_remote=true MUST retain lease until completion
    const cfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: goodMail.url });
    const created = await createOrchestratedRun(db, {
      prompt: 'long remote job', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']], useWorktree: false, cfg,
    });
    const dispatched = await executeOrchestratedRun(db, created, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_remote_1' });
        return { ok: true, external_id: 'dsh_remote_1', pending_remote: true, text: 'running remotely' };
      },
    });
    assert.equal(dispatched.task.status, 'dispatched');
    const releasesBeforeDone = goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length;
    assert.equal(releasesBeforeDone, 0, 'mail lease must NOT be released while remote task is still dispatched');

    // Completing via reconciler must release the persisted lease
    await reconcileOnce(db, {
      pollRemote: true,
      cfg,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_remote_1', pending_remote: false, text: 'remote complete' }),
    });
    const releasesAfterDone = goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length;
    assert.equal(releasesAfterDone, 1, 'persisted mail lease must release upon remote completion');

    // H-06b: 1,600 file paths (~61 KiB) + lease renewal + release failure retry + cross-round lease isolation + dispatched resume failure preserves lease
    const many1600 = Array.from({ length: 1600 }, (_, i) => `src/deep/module_${String(i).padStart(4, '0')}.mjs`);
    const bigRemote = await createOrchestratedRun(db, {
      prompt: '1600 files remote', member: 'dsh', projectDir: repo, fileSets: [many1600], useWorktree: false, cfg,
    });
    const bigDisp = await executeOrchestratedRun(db, bigRemote, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_1600' });
        return { ok: true, external_id: 'dsh_1600', pending_remote: true, text: 'running' };
      },
    });
    assert.equal(bigDisp.task.status, 'dispatched');
    const leaseRec1 = kvGet(db, `mail_lease:${bigDisp.task.id}`, null);
    assert.ok(leaseRec1?.lease_id, 'lease record must carry unique lease_id and not truncate paths');
    assert.equal(leaseRec1.paths, undefined, 'paths must be derived losslessly from task.file_set, not duplicated in KV');

    // Resuming dispatched task when mail re-acquire fails MUST preserve status=dispatched and original lease
    goodMail.state.failAcquire = true;
    const failedReacq = await resumeOrchestratedTask(db, bigDisp.task.id, { cfg });
    goodMail.state.failAcquire = false;
    assert.equal(failedReacq.status, 'dispatched', 'dispatched task must stay dispatched when lease re-acquire fails');
    assert.equal(failedReacq.lease_preserved, true);
    assert.equal(kvGet(db, `mail_lease:${bigDisp.task.id}`, null)?.lease_id, leaseRec1.lease_id);

    // Renewal past half TTL
    db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
      JSON.stringify({ ...leaseRec1, renewed_at: new Date(Date.now() - 1000 * 1000).toISOString() }),
      `mail_lease:${bigDisp.task.id}`,
    );
    const acqBeforeRenew = goodMail.calls.filter((c) => c.params?.name === 'file_reservation_paths').length;
    await reconcileOnce(db, { pollRemote: false, cfg });
    const acqAfterRenew = goodMail.calls.filter((c) => c.params?.name === 'file_reservation_paths').length;
    assert.equal(acqAfterRenew, acqBeforeRenew + 1, 'reconciler must renew long-running dispatched lease past half TTL');

    // Delayed release with stale lease_id MUST NOT delete current lease
    const staleRel = await releasePersistedTaskMailLease(db, bigDisp.task.id, cfg, { expectedLeaseId: 'stale_old_gen' });
    assert.equal(staleRel.released, false);
    assert.equal(staleRel.reason, 'lease_generation_mismatch');
    assert.equal(kvGet(db, `mail_lease:${bigDisp.task.id}`, null)?.lease_id, leaseRec1.lease_id);

    // Failed release on completion retains kv record for reconciler retry, then clears on recovery
    goodMail.state.failRelease = true;
    await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_1600', pending_remote: false, text: 'done 1600' }),
    });
    assert.ok(kvGet(db, `mail_lease:${bigDisp.task.id}`, null), 'failed release MUST retain persisted lease for retry');
    goodMail.state.failRelease = false;
    await reconcileOnce(db, { pollRemote: false, cfg });
    assert.equal(kvGet(db, `mail_lease:${bigDisp.task.id}`, null), null, 'reconciler retry must clear lease once mail server succeeds');
    const lastRelCall = goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').at(-1);
    assert.equal(lastRelCall.params.arguments.paths.length, 1600, 'all 1,600 paths must be released losslessly');

    // H-06c: Non-terminal release failure (ci_failed) marks pending_release so reconciler retries and clears it
    const ciRelRun = await createOrchestratedRun(db, {
      prompt: 'ci fail lease retry', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']],
      verifyCmd: 'node -e "process.exit(1)"', useWorktree: false, cfg,
    });
    const ciRelDisp = await executeOrchestratedRun(db, ciRelRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_cirel_1' });
        return { ok: true, external_id: 'dsh_cirel_1', pending_remote: true, text: 'running' };
      },
    });
    goodMail.state.failRelease = true;
    await reconcileOnce(db, {
      pollRemote: true, cfg,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_cirel_1', pending_remote: false, text: 'done' }),
    });
    assert.equal(getTask(db, ciRelDisp.task.id).status, 'ci_failed');
    assert.equal(kvGet(db, `mail_lease:${ciRelDisp.task.id}`, null)?.pending_release, true, 'non-terminal release failure must set pending_release=true');
    goodMail.state.failRelease = false;
    await reconcileOnce(db, { pollRemote: false, cfg });
    assert.equal(kvGet(db, `mail_lease:${ciRelDisp.task.id}`, null), null, 'reconciler must retry pending_release on ci_failed task');

    // H-06d: Resuming dispatched task with oversized constraints throws BEFORE touching/deleting lease
    const ovDispRun = await createOrchestratedRun(db, {
      prompt: 'oversized resume lease', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const ovDisp = await executeOrchestratedRun(db, ovDispRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_ov_1' });
        return { ok: true, external_id: 'dsh_ov_1', pending_remote: true, text: 'running' };
      },
    });
    const leaseBeforeOv = kvGet(db, `mail_lease:${ovDisp.task.id}`, null);
    await assert.rejects(
      () => resumeOrchestratedTask(db, ovDisp.task.id, { verifyCmd: ['node', '-e', 'x'.repeat(270000)], cfg }),
      (e) => e.code === 'CONSTRAINTS_TOO_LARGE',
    );
    assert.equal(getTask(db, ovDisp.task.id).status, 'dispatched');
    assert.equal(kvGet(db, `mail_lease:${ovDisp.task.id}`, null)?.lease_id, leaseBeforeOv.lease_id, 'dispatched lease MUST NOT be deleted on CONSTRAINTS_TOO_LARGE');

    // H-06e: Remote task hitting 429 AFTER onExternalRef MUST keep its file lease while remote external_id is active
    const rateLeaseRun = await createOrchestratedRun(db, {
      prompt: '429 keeps lease', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const rateLeaseRes = await executeOrchestratedRun(db, rateLeaseRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_rate_lease_1' });
        const err = new Error('429 after send');
        err.is429 = true;
        throw err;
      },
    });
    assert.equal(rateLeaseRes.task.status, 'needs_human');
    assert.equal(rateLeaseRes.task.error_code, 'RATE_LIMITED');
    assert.equal(rateLeaseRes.task.external_id, 'dsh_rate_lease_1');
    assert.equal(Number(rateLeaseRes.task.remote_active), 1, 'remote_active must persist independently of error_code');
    assert.ok(kvGet(db, `mail_lease:${rateLeaseRes.task.id}`, null)?.lease_id, 'active remote job hitting 429 MUST retain its file lease');

    // H-06f: Resuming remote_active task during 429 cooldown (triggers ENGINE_UNAVAILABLE) MUST STILL preserve remote_active and mail lease!
    setCooldown(db, 'dsh', 600, 'test_rate_limit');
    const relBeforeCooldownResume = goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length;
    const cooldownRes = await resumeOrchestratedTask(db, rateLeaseRes.task.id, {
      cfg,
      testExecutor: async () => ({ ok: true, text: 'should not run during cooldown' }),
    });
    assert.equal(cooldownRes.error_code, 'ENGINE_UNAVAILABLE');
    assert.equal(Number(cooldownRes.remote_active), 1, 'ENGINE_UNAVAILABLE during cooldown MUST NOT clear remote_active');
    assert.ok(kvGet(db, `mail_lease:${rateLeaseRes.task.id}`, null)?.lease_id, 'mail lease MUST NOT be released on cooldown ENGINE_UNAVAILABLE');
    assert.equal(goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length, relBeforeCooldownResume);
    db.prepare("DELETE FROM cooldowns WHERE member = 'dsh'").run();

    // H-06g: BATON_TIMEOUT after onExternalRef (status='failed', remote_active=1) MUST keep lease even across reconcileOnce sweep!
    const batonTimeoutRun = await createOrchestratedRun(db, {
      prompt: 'baton timeout lease', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const batonTimeoutRes = await executeOrchestratedRun(db, batonTimeoutRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_baton_to_1' });
        const err = new Error('dsh_wait timed out');
        err.code = 'BATON_TIMEOUT';
        throw err;
      },
    });
    assert.equal(batonTimeoutRes.task.status, 'failed');
    assert.equal(Number(batonTimeoutRes.task.remote_active), 1);
    const btLeaseBefore = kvGet(db, `mail_lease:${batonTimeoutRes.task.id}`, null);
    assert.ok(btLeaseBefore?.lease_id, 'BATON_TIMEOUT must retain persisted lease');
    const relBeforeBtSweep = goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length;
    await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg });
    assert.equal(kvGet(db, `mail_lease:${batonTimeoutRes.task.id}`, null)?.lease_id, btLeaseBefore.lease_id, 'reconcileOnce MUST NOT release lease of remote_active=1 failed BATON_TIMEOUT task');
    assert.equal(goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations').length, relBeforeBtSweep);
    cancelTask(db, batonTimeoutRes.task.id, 'cleanup_bt');

    // H-06h: REMOTE_NEEDS_HUMAN (both direct turn AND polled dispatched) MUST keep remote_active=1, lease, and batch concurrency slot!
    const nhDirectRun = await createOrchestratedRun(db, {
      prompt: 'needs human direct', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const nhDirectRes = await executeOrchestratedRun(db, nhDirectRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_nh_direct_1' });
        const err = new Error('remote awaits approval');
        err.code = 'REMOTE_NEEDS_HUMAN';
        throw err;
      },
    });
    assert.equal(nhDirectRes.task.status, 'needs_human');
    assert.equal(Number(nhDirectRes.task.remote_active), 1, 'direct REMOTE_NEEDS_HUMAN must keep remote_active=1');
    assert.ok(kvGet(db, `mail_lease:${nhDirectRes.task.id}`, null)?.lease_id, 'direct REMOTE_NEEDS_HUMAN must keep file lease');
    cancelTask(db, nhDirectRes.task.id, 'cleanup_nh_direct');

    const nhPollRun = await createOrchestratedRun(db, {
      prompt: 'needs human poll', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const nhPollDisp = await executeOrchestratedRun(db, nhPollRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_nh_poll_1' });
        return { ok: true, external_id: 'dsh_nh_poll_1', pending_remote: true, text: 'dispatched' };
      },
    });
    const nhLeaseBefore = kvGet(db, `mail_lease:${nhPollDisp.task.id}`, null);
    await reconcileOnce(db, {
      pollRemote: true, dispatchQueued: false, cfg,
      testExecutor: async () => { const e = new Error('needs input'); e.code = 'REMOTE_NEEDS_HUMAN'; throw e; },
    });
    const nhAfterPoll = getTask(db, nhPollDisp.task.id);
    assert.equal(nhAfterPoll.status, 'needs_human');
    assert.equal(Number(nhAfterPoll.remote_active), 1, 'polled REMOTE_NEEDS_HUMAN must keep remote_active=1');
    assert.equal(kvGet(db, `mail_lease:${nhPollDisp.task.id}`, null)?.lease_id, nhLeaseBefore.lease_id, 'polled REMOTE_NEEDS_HUMAN must keep lease');
    assert.equal(
      goodMail.calls.filter((c) => c.params?.name === 'release_file_reservations' && c.params?.arguments?.agent_name === nhLeaseBefore.agentName).length,
      0,
      'polled REMOTE_NEEDS_HUMAN must NOT release its own file lease',
    );
    cancelTask(db, nhPollDisp.task.id, 'cleanup_nh_poll');

    // H-06i: Legacy pre-v11.1 DB migration backfills remote_active=1 for existing dispatched rows with external_id
    const legacyDbPath = path.join(tmp, 'legacy-v10.db');
    const rawLegacy = new DatabaseSync(legacyDbPath);
    rawLegacy.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', prompt TEXT NOT NULL DEFAULT '',
        member TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'implementer', project_dir TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'created', parent_id TEXT, batch_id TEXT, worktree_path TEXT,
        branch_name TEXT, base_ref TEXT, file_set_json TEXT NOT NULL DEFAULT '[]', external_id TEXT,
        session_id TEXT, ci_round INTEGER NOT NULL DEFAULT 0, max_ci_rounds INTEGER NOT NULL DEFAULT 2,
        pid INTEGER, pid_start_time TEXT, result_text TEXT, error_code TEXT, error_message TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE steps (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, step_key TEXT NOT NULL, kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', input_hash TEXT NOT NULL DEFAULT '', output_json TEXT NOT NULL DEFAULT '{}',
        pid INTEGER, pid_start_time TEXT, attempts INTEGER NOT NULL DEFAULT 0, started_at TEXT, finished_at TEXT,
        UNIQUE(task_id, step_key)
      );
      INSERT INTO tasks (id, title, prompt, member, status, external_id, created_at, updated_at)
      VALUES ('t_legacy_disp', 'legacy', 'p', 'dsh', 'dispatched', 'dsh_legacy_1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO steps (id, task_id, step_key, kind, status, attempts)
      VALUES ('stp_leg_1', 't_legacy_disp', 'exec:implement:r0', 'engine_turn', 'dispatched', 1),
             ('stp_leg_2', 't_legacy_disp', 'exec:review:r0', 'engine_turn', 'dispatched', 1);
    `);
    rawLegacy.close();
    const migratedDb = openDb(legacyDbPath);
    try {
      const migRow = migratedDb.prepare('SELECT remote_active FROM tasks WHERE id = ?').get('t_legacy_disp');
      assert.equal(Number(migRow.remote_active), 1, 'migrating legacy DB must backfill remote_active=1 for dispatched rows');
      const dispSteps = migratedDb.prepare("SELECT id FROM steps WHERE task_id = 't_legacy_disp' AND status = 'dispatched'").all();
      assert.equal(dispSteps.length, 1, 'migration must deduplicate legacy duplicate dispatched steps before creating unique index');
    } finally {
      migratedDb.close();
    }

    // H-06j: Crash window between onExternalRef and dsh_wait return MUST ALREADY have mail_lease persisted so reconciler renews after 1,900s!
    const midCrashRun = await createOrchestratedRun(db, {
      prompt: 'crash after onExternalRef', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    let hitMidExternalRef;
    const midExternalRefReached = new Promise((r) => { hitMidExternalRef = r; });
    let resumeMidWait;
    const midWaitGate = new Promise((r) => { resumeMidWait = r; });
    const midExecPromise = executeOrchestratedRun(db, midCrashRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_crash_mid_1' });
        hitMidExternalRef();
        await midWaitGate;
        return { ok: true, external_id: 'dsh_crash_mid_1', pending_remote: true, text: 'dispatched' };
      },
    });
    await midExternalRefReached;
    // Right here, process has persisted external_id + remote_active=1 while dsh_wait is still pending!
    const midTaskLive = getTask(db, midCrashRun.task.id);
    assert.equal(midTaskLive.status, 'running');
    assert.equal(Number(midTaskLive.remote_active), 1);
    assert.equal(midTaskLive.external_id, 'dsh_crash_mid_1');
    const midLease = kvGet(db, `mail_lease:${midCrashRun.task.id}`, null);
    assert.ok(midLease?.lease_id, 'mail_lease MUST already be persisted BEFORE remote engine returns (crash-safe H-06)');
    // Backdate renewed_at by 1,900s and verify reconciler renews the lease even while task is still status='running', remote_active=1!
    db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
      JSON.stringify({ ...midLease, renewed_at: new Date(Date.now() - 1900 * 1000).toISOString() }),
      `mail_lease:${midCrashRun.task.id}`,
    );
    const acqBeforeMidRenew = goodMail.calls.filter((c) => c.params?.name === 'file_reservation_paths').length;
    await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, currentBootId: 'boot_after_crash', cfg });
    assert.equal(
      goodMail.calls.filter((c) => c.params?.name === 'file_reservation_paths').length,
      acqBeforeMidRenew + 1,
      'reconciler MUST renew pre-persisted lease after simulated crash between onExternalRef and dsh_wait return',
    );
    resumeMidWait();
    await midExecPromise;
    cancelTask(db, midCrashRun.task.id, 'cleanup_mid_crash');

    // H7-01: Cross-boot takeover abort (restorePrior) MUST restore boot_id, owner_pid, owner_pid_start_time, and remote_active so retry in same process succeeds!
    const h701Run = await createOrchestratedRun(db, {
      prompt: 'h701 rollback owner', member: 'dsh', projectDir: repo, fileSets: [['src/b.mjs']], useWorktree: false, cfg,
    });
    const h701Disp = await executeOrchestratedRun(db, h701Run, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_h701_1' });
        return { ok: true, external_id: 'dsh_h701_1', pending_remote: true, text: 'dispatched' };
      },
    });
    // Simulate dead prior-boot process that crashed while status='running', remote_active=1
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_dead_h701', owner_pid = 999881, owner_pid_start_time = '2026-01-01T00:00:00Z', remote_active = 1 WHERE id = ?")
      .run(h701Disp.task.id);
    goodMail.state.failAcquire = true;
    const h701Abort = await resumeOrchestratedTask(db, h701Disp.task.id, { cfg, isAlive: async () => false });
    goodMail.state.failAcquire = false;
    assert.equal(h701Abort.lease_acquired, false);
    assert.equal(h701Abort.status, 'running');
    assert.equal(h701Abort.boot_id, 'boot_dead_h701', 'H7-01: restorePrior must restore prior boot_id');
    assert.equal(h701Abort.owner_pid, 999881, 'H7-01: restorePrior must restore prior owner_pid');
    assert.equal(Number(h701Abort.remote_active), 1);
    // Once Mail recovers, retrying in the SAME process MUST succeed (never permanently locked by TASK_ALREADY_RUNNING!)
    const h701Retry = await resumeOrchestratedTask(db, h701Disp.task.id, {
      cfg,
      isAlive: async () => false,
      testExecutor: async () => ({ ok: true, external_id: 'dsh_h701_1', pending_remote: false, text: 'recovered ok' }),
    });
    assert.equal(h701Retry.status, 'completed', 'H7-01: retry after Mail recovery must succeed cleanly');
    cancelTask(db, h701Disp.task.id, 'cleanup_h701');

    // H7-02: Local CI crash after remote completion (status='running', remote_active=0, engine_turn='completed', ci:r1='running') MUST orphan & resume cleanly!
    const h702Held = new Map();
    const h702Srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const msg = JSON.parse(b || '{}');
        let payload = { ok: true };
        if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') {
          const ps = msg.params.arguments.paths || [];
          const ag = msg.params.arguments.agent_name;
          const conflicts = ps.filter((p) => h702Held.has(p) && h702Held.get(p) !== ag);
          const granted = ps.filter((p) => !conflicts.includes(p));
          for (const p of granted) h702Held.set(p, ag);
          payload = { granted, conflicts };
        } else if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations') {
          const ag = msg.params.arguments.agent_name;
          for (const p of (msg.params.arguments.paths || [])) {
            if (h702Held.get(p) === ag) h702Held.delete(p);
          }
          payload = { ok: true };
        }
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'h702_sid' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => h702Srv.listen(0, '127.0.0.1', r));
    try {
      const exclCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${h702Srv.address().port}` });
      const h702Run = await createOrchestratedRun(db, {
        prompt: 'h702 local ci crash', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']],
        verifyCmd: 'node -e "process.exit(0)"', useWorktree: false, cfg: exclCfg,
      });
      const h702Disp = await executeOrchestratedRun(db, h702Run, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_h702_ref' });
          return { ok: true, external_id: 'dsh_h702_ref', pending_remote: true, text: 'dispatched' };
        },
      });
      // Simulate post-remote completion entering local CI, then owner crashing mid-CI
      db.prepare("UPDATE tasks SET status = 'running', remote_active = 0, boot_id = 'boot_dead_ci', owner_pid = 999882, exec_gen = 2 WHERE id = ?")
        .run(h702Disp.task.id);
      db.prepare("UPDATE steps SET status = 'completed', output_json = ? WHERE task_id = ? AND status = 'dispatched'")
        .run(JSON.stringify({ ok: true, external_id: 'dsh_h702_ref', pending_remote: false, text: 'remote done' }), h702Disp.task.id);
      db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, owner_pid, exec_gen, attempts, started_at) VALUES ('stp_h702_ci', ?, 'ci:r1', 'ci_check', 'running', 'h', '{}', 999882, 2, 1, '2026-01-01T00:00:00Z')")
        .run(h702Disp.task.id);
      const recH702 = await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, isAlive: async () => false, cfg: exclCfg });
      assert.ok(recH702.orphaned_tasks.includes(h702Disp.task.id), 'H7-02: dead local CI after remote completion MUST be orphaned');
      assert.ok(recH702.orphaned_steps.includes('stp_h702_ci'), 'H7-02: dead ci:r1 step MUST be orphaned');
      assert.equal(h702Held.has('src/a.mjs'), false, 'H7-02: leftover lease must be released on orphan');
      const resH702 = await resumeOrchestratedTask(db, h702Disp.task.id, {
        cfg: exclCfg,
        testExecutor: async () => ({ ok: true, external_id: 'dsh_h702_ref', pending_remote: false, text: 'replayed' }),
      });
      assert.equal(resH702.status, 'completed', 'H7-02: resume after local CI crash must complete cleanly');
      assert.equal(Number(resH702.remote_active), 0, 'H7-02: remote_active must stay 0');

      // H7-02b: Switching intent (implement dispatched gen 1 -> review completed gen 2) supersedes stale dispatched step AND orphans crashed local post-CI task!
      const h702bRun = await createOrchestratedRun(db, {
        prompt: 'h702b cross intent crash', member: 'dsh', intent: 'implement', projectDir: repo, fileSets: [['src/a.mjs']],
        verifyCmd: 'node -e "process.exit(0)"', useWorktree: false, cfg: exclCfg,
      });
      const h702bDisp = await executeOrchestratedRun(db, h702bRun, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_h702b_ref' });
          return { ok: true, external_id: 'dsh_h702b_ref', pending_remote: true, text: 'gen 1 dispatched' };
        },
      });
      const h702bRev = await resumeOrchestratedTask(db, h702bDisp.task.id, {
        cfg: exclCfg,
        intent: 'review',
        testExecutor: async () => ({ ok: true, external_id: 'dsh_h702b_ref', pending_remote: false, text: 'gen 2 review done' }),
      });
      assert.equal(h702bRev.status, 'completed');
      // Verify gen-1 dispatched step was superseded when gen-2 review completed
      assert.equal(h702bRev.steps.filter((s) => s.status === 'dispatched').length, 0, 'H7-02b: old-gen dispatched step must be superseded on new-gen completion');
      // Even if a legacy DB still had the stale gen-1 dispatched step while gen-2 completed CI and crashed before final task UPDATE, reconciler MUST orphan it!
      db.prepare("UPDATE tasks SET status = 'running', remote_active = 0, boot_id = 'boot_dead_h702b', owner_pid = 999883, finished_at = NULL WHERE id = ?")
        .run(h702bDisp.task.id);
      db.prepare("UPDATE steps SET status = 'dispatched' WHERE task_id = ? AND step_key = 'exec:implement:r0'").run(h702bDisp.task.id);
      const recH702b = await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, isAlive: async () => false, cfg: exclCfg });
      assert.ok(recH702b.orphaned_tasks.includes(h702bDisp.task.id), 'H7-02b: stale gen-1 dispatched step must NOT prevent orphaning dead gen-2 local task');
      assert.equal(recH702b.preserved_remote_tasks.some((r) => r.task_id === h702bDisp.task.id), false);
      cancelTask(db, h702bDisp.task.id, 'cleanup_h702b');

      // H7-02-A: Non-pending engine_turn completion atomically clears remote_active=0 in same tx; legacy inconsistent running+remote_active=1+completedCurrent orphans cleanly!
      const h702aRun = await createOrchestratedRun(db, {
        prompt: 'h702a atomic clear', member: 'dsh', intent: 'implement', projectDir: repo, fileSets: [['src/a.mjs']], useWorktree: false, cfg: exclCfg,
      });
      const h702aDisp = await executeOrchestratedRun(db, h702aRun, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_h702a_ref' });
          return { ok: true, external_id: 'dsh_h702a_ref', pending_remote: true, text: 'dispatched' };
        },
      });
      // Legacy inconsistent state: status='running', exec_gen=2, remote_active=1 while gen-2 review step already completed
      db.prepare("UPDATE tasks SET status = 'running', exec_gen = 2, remote_active = 1, boot_id = 'boot_dead_h702a', owner_pid = 999884 WHERE id = ?")
        .run(h702aDisp.task.id);
      db.prepare("UPDATE steps SET status = 'superseded' WHERE task_id = ? AND step_key = 'exec:implement:r0'").run(h702aDisp.task.id);
      db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, exec_gen, attempts, started_at, finished_at) VALUES ('stp_h702a_rev', ?, 'exec:review:r0', 'engine_turn', 'completed', 'h', '{}', 2, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:01Z')")
        .run(h702aDisp.task.id);
      const recH702a = await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, isAlive: async () => false, cfg: exclCfg });
      assert.ok(recH702a.orphaned_tasks.includes(h702aDisp.task.id), 'H7-02-A: completedCurrent must override stale remote_active=1 and orphan dead task');
      assert.equal(Number(getTask(db, h702aDisp.task.id).remote_active), 0, 'H7-02-A: orphaning must clear stale remote_active=0');
      assert.equal(h702Held.has('src/a.mjs'), false, 'H7-02-A: lease must be released upon orphaning');
      cancelTask(db, h702aDisp.task.id, 'cleanup_h702a');

      // H7-02-B: Cross-intent switch back (review completed gen 1 -> implement dispatched gen 2 -> review gen 3) MUST NOT replay gen-1 cache!
      const h702cTask = createTask(db, { prompt: 'h702b cross-intent cache guard', member: 'dsh', intent: 'review', projectDir: repo, fileSets: [['src/a.mjs']] });
      const gen1Rev = await resumeOrchestratedTask(db, h702cTask.id, {
        cfg: exclCfg,
        testExecutor: async () => ({ ok: true, text: 'stale gen1 review' }),
      });
      assert.equal(gen1Rev.status, 'completed');
      // Simulate crash before final task update -> orphaned with completed exec:review:r0
      db.prepare("UPDATE tasks SET status = 'orphaned', finished_at = NULL WHERE id = ?").run(h702cTask.id);
      // Gen 2 switches to implement and dispatches active remote job
      const gen2Impl = await resumeOrchestratedTask(db, h702cTask.id, {
        cfg: exclCfg,
        intent: 'implement',
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_h702b_live' });
          return { ok: true, external_id: 'dsh_h702b_live', pending_remote: true, text: 'still running remotely' };
        },
      });
      assert.equal(gen2Impl.status, 'dispatched');
      assert.equal(Number(gen2Impl.remote_active), 1);
      // Gen 3 switches BACK to review -> MUST poll live remote external_id, NEVER replay stale gen1 review cache!
      let gen3PollCalls = 0;
      const gen3Back = await resumeOrchestratedTask(db, h702cTask.id, {
        cfg: exclCfg,
        intent: 'review',
        testExecutor: async (_a, opts) => {
          gen3PollCalls += 1;
          assert.equal(opts.externalId, 'dsh_h702b_live');
          return { ok: true, external_id: 'dsh_h702b_live', pending_remote: true, text: 'still pending' };
        },
      });
      assert.equal(gen3PollCalls, 1, 'H7-02-B: switching back to prior intent while remote_active=1 MUST poll live remote job');
      assert.equal(gen3Back.status, 'dispatched');
      assert.equal(Number(gen3Back.remote_active), 1);
      assert.equal(h702Held.has('src/a.mjs'), true, 'H7-02-B: active remote lease must remain held');
      cancelTask(db, h702cTask.id, 'cleanup_h702c');
      await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: exclCfg });

      // Pass-10 High-1: Stale gen-1 running ci_check MUST NOT override gen-2 active remote_active=1!
      const p10h1Run = await createOrchestratedRun(db, {
        prompt: 'p10 high 1 stale ci gen', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']], useWorktree: false, cfg: exclCfg,
      });
      const p10h1Disp = await executeOrchestratedRun(db, p10h1Run, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_p10h1_g2' });
          return { ok: true, external_id: 'dsh_p10h1_g2', pending_remote: true, text: 'gen 2 live' };
        },
      });
      db.prepare("UPDATE tasks SET status = 'running', exec_gen = 2, remote_active = 1, boot_id = 'boot_dead_p10h1', owner_pid = 999885 WHERE id = ?")
        .run(p10h1Disp.task.id);
      db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, owner_pid, exec_gen, attempts, started_at) VALUES ('stp_p10h1_old_ci', ?, 'ci:r1', 'ci_check', 'running', 'h', '{}', 999880, 1, 1, '2026-01-01T00:00:00Z')")
        .run(p10h1Disp.task.id);
      const recP10h1 = await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, isAlive: async () => false, cfg: exclCfg });
      assert.equal(recP10h1.orphaned_tasks.includes(p10h1Disp.task.id), false, 'High-1: stale gen-1 ci_check must NOT orphan gen-2 remote_active=1 task');
      assert.equal(getTask(db, p10h1Disp.task.id).status, 'running');
      assert.equal(Number(getTask(db, p10h1Disp.task.id).remote_active), 1);
      assert.equal(h702Held.size, 2, 'High-1: active gen-2 lease must remain held');
      assert.ok(recP10h1.orphaned_steps.includes('stp_p10h1_old_ci'), 'High-1: dead stale gen-1 ci_check step itself should be orphaned');
      cancelTask(db, p10h1Disp.task.id, 'cleanup_p10h1');
      await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: exclCfg });

      // Pass-10 High-2: Reconciler awaiting isAlive() MUST abort orphan UPDATE if external_id + remote_active=1 were set mid-probe!
      const p10h2Run = await createOrchestratedRun(db, {
        prompt: 'p10 high 2 reconcile race', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']], useWorktree: false, cfg: exclCfg,
      });
      let setRefMidProbe;
      const midProbeReached = new Promise((r) => { setRefMidProbe = r; });
      let releaseMidProbe;
      const midProbeGate = new Promise((r) => { releaseMidProbe = r; });
      let capturedExtCb = null;
      const p10h2Exec = executeOrchestratedRun(db, p10h2Run, {
        cfg: exclCfg,
        testExecutor: async (_a, opts) => {
          capturedExtCb = opts.onExternalRef;
          setRefMidProbe();
          await midProbeGate;
          return { ok: true, external_id: 'dsh_p10h2_race', pending_remote: true, text: 'dispatched' };
        },
      });
      await midProbeReached;
      // Backdate owner/pid so reconciler enters isAlive() while external_id is still NULL
      db.prepare("UPDATE tasks SET pid = 999886, pid_start_time = 't0', owner_pid = 999886, boot_id = 'boot_old_p10h2' WHERE id = ?")
        .run(p10h2Run.task.id);
      const recP10h2 = await reconcileOnce(db, {
        pollRemote: false,
        dispatchQueued: false,
        cfg: exclCfg,
        isAlive: async () => {
          // Simulate concurrent onExternalRef landing BEFORE isAlive returns dead!
          db.prepare("UPDATE tasks SET boot_id = ?, owner_pid = ? WHERE id = ?").run(getTask(db, p10h2Run.task.id).boot_id, getTask(db, p10h2Run.task.id).owner_pid, p10h2Run.task.id);
          db.prepare("UPDATE tasks SET external_id = 'dsh_p10h2_race', remote_active = 1 WHERE id = ?").run(p10h2Run.task.id);
          return false;
        },
      });
      assert.equal(recP10h2.orphaned_tasks.includes(p10h2Run.task.id), false, 'High-2: reconciler must abort orphan when remote_active=1/external_id appeared during isAlive()');
      assert.equal(getTask(db, p10h2Run.task.id).status, 'running');
      assert.equal(Number(getTask(db, p10h2Run.task.id).remote_active), 1);
      assert.equal(h702Held.size, 2, 'High-2: lease must NOT be released when orphan aborted');
      assert.ok(capturedExtCb);
      releaseMidProbe();
      await p10h2Exec;
      cancelTask(db, p10h2Run.task.id, 'cleanup_p10h2');
      await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: exclCfg });

      // Pass-10 High-3: Non-shared codex-cloud implement task switched to review MUST STILL block in REMOTE_CHANGES_NOT_APPLIED (both direct & reconciler)!
      db.prepare("UPDATE agents SET status = 'online' WHERE id = 'codex-cloud'").run();
      for (const mode of ['direct', 'reconciler']) {
        const cldTask = createTask(db, {
          prompt: `p10 high 3 ${mode}`, member: 'codex-cloud', intent: 'implement', projectDir: repo,
          verifyCmd: 'node -e "process.exit(0)"',
        });
        const cldDisp = await resumeOrchestratedTask(db, cldTask.id, {
          cfg: exclCfg,
          testExecutor: async (_a, opts) => {
            opts.onExternalRef?.({ external_id: `cld_p10_${mode}` });
            return { ok: true, external_id: `cld_p10_${mode}`, pending_remote: true, text: 'cloud queued' };
          },
        });
        assert.equal(cldDisp.status, 'dispatched');
        if (mode === 'direct') {
          const revDone = await resumeOrchestratedTask(db, cldTask.id, {
            cfg: exclCfg,
            intent: 'review',
            testExecutor: async () => ({ ok: true, external_id: `cld_p10_${mode}`, pending_remote: false, changes_applied_locally: false, text: 'remote diff ready' }),
          });
          assert.equal(revDone.status, 'needs_human', 'High-3 direct: switching implement->review must NOT complete unapplied cloud changes');
          assert.equal(revDone.error_code, 'REMOTE_CHANGES_NOT_APPLIED');
          assert.equal(revDone.ci_round, 0);
        } else {
          // Switch intent to review while still pending, then let reconciler finalize remote completion
          await resumeOrchestratedTask(db, cldTask.id, {
            cfg: exclCfg,
            intent: 'review',
            testExecutor: async () => ({ ok: true, external_id: `cld_p10_${mode}`, pending_remote: true, text: 'still pending' }),
          });
          await reconcileOnce(db, {
            pollRemote: true, dispatchQueued: false, cfg: exclCfg,
            testExecutor: async () => ({ ok: true, external_id: `cld_p10_${mode}`, pending_remote: false, changes_applied_locally: false, text: 'remote diff ready' }),
          });
          const afterRec = getTask(db, cldTask.id);
          assert.equal(afterRec.status, 'needs_human', 'High-3 reconciler: switching implement->review must NOT complete unapplied cloud changes');
          assert.equal(afterRec.error_code, 'REMOTE_CHANGES_NOT_APPLIED');
          assert.equal(afterRec.ci_round, 0);
        }
        cancelTask(db, cldTask.id, `cleanup_p10h3_${mode}`);
      }

      // P11-H01: Switching an implement remote task (DSH or cloud with changes_applied_locally=true) to review MUST STILL enforce worktree snapshot across direct, reconciler, and snapshot-retry paths!
      for (const spec of [
        { member: 'dsh', mode: 'direct', applied: false },
        { member: 'dsh', mode: 'reconciler', applied: false },
        { member: 'codex-cloud', mode: 'direct', applied: true },
      ]) {
        const missingWt = path.join(tmp, `missing-wt-p11h01-${spec.member}-${spec.mode}`);
        const snapTask = createTask(db, {
          prompt: `p11h01 ${spec.member} ${spec.mode}`, member: spec.member, intent: 'implement', projectDir: repo,
        });
        db.prepare('UPDATE tasks SET worktree_path = ?, branch_name = ? WHERE id = ?')
          .run(missingWt, `collab/${spec.member}/p11h01_${spec.mode}`, snapTask.id);
        const extRef = `p11h01_${spec.member}_${spec.mode}`;
        const disp = await resumeOrchestratedTask(db, snapTask.id, {
          cfg: exclCfg,
          testExecutor: async (_a, opts) => {
            opts.onExternalRef?.({ external_id: extRef });
            return { ok: true, external_id: extRef, pending_remote: true, text: 'dispatched' };
          },
        });
        assert.equal(disp.status, 'dispatched');
        if (spec.mode === 'direct') {
          const fin = await resumeOrchestratedTask(db, snapTask.id, {
            cfg: exclCfg,
            intent: 'review',
            testExecutor: async () => ({ ok: true, external_id: extRef, pending_remote: false, changes_applied_locally: spec.applied, text: 'done' }),
          });
          assert.equal(fin.status, 'needs_human', `P11-H01 (${spec.member}/${spec.mode}): must enforce worktree snapshot even after switching to review`);
          assert.equal(fin.error_code, 'SNAPSHOT_FAILED');
        } else {
          await resumeOrchestratedTask(db, snapTask.id, {
            cfg: exclCfg,
            intent: 'review',
            testExecutor: async () => ({ ok: true, external_id: extRef, pending_remote: true, text: 'still running' }),
          });
          await reconcileOnce(db, {
            pollRemote: true, dispatchQueued: false, cfg: exclCfg,
            testExecutor: async () => ({ ok: true, external_id: extRef, pending_remote: false, changes_applied_locally: spec.applied, text: 'done' }),
          });
          const afterRec = getTask(db, snapTask.id);
          assert.equal(afterRec.status, 'needs_human', `P11-H01 (${spec.member}/${spec.mode}): reconciler must enforce worktree snapshot after switching to review`);
          assert.equal(afterRec.error_code, 'SNAPSHOT_FAILED');
        }
        const snapSteps = db.prepare("SELECT COUNT(*) AS c FROM steps WHERE task_id = ? AND kind = 'snapshot'").get(snapTask.id).c;
        assert.equal(snapSteps, 1, `P11-H01 (${spec.member}/${spec.mode}): snapshot step must actually run`);
        // Snapshot retry with default intent OR explicit 'review' MUST STILL attempt snapshot (never skip to completed!)
        const retryDefault = await resumeOrchestratedTask(db, snapTask.id, { cfg: exclCfg });
        assert.equal(retryDefault.status, 'needs_human', `P11-H01 (${spec.member}/${spec.mode}): snapshot retry must not skip snapshot`);
        assert.equal(retryDefault.error_code, 'SNAPSHOT_FAILED');
        const retryReview = await resumeOrchestratedTask(db, snapTask.id, { cfg: exclCfg, intent: 'review' });
        assert.equal(retryReview.status, 'needs_human', `P11-H01 (${spec.member}/${spec.mode}): snapshot retry with review must not skip snapshot`);
        assert.equal(retryReview.error_code, 'SNAPSHOT_FAILED');
        cancelTask(db, snapTask.id, `cleanup_p11h01_${spec.member}_${spec.mode}`);
      }

      // M7-01: Unreleased prior-round ci_failed lease MUST NOT self-conflict on immediate resume OR leak on crash!
      const m701Run = await createOrchestratedRun(db, {
        prompt: 'm701 ci_failed lease', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']],
        verifyCmd: 'node -e "process.exit(1)"', useWorktree: false, cfg: exclCfg,
      });
      const m701R1 = await executeOrchestratedRun(db, m701Run, {
        cfg: exclCfg,
        testExecutor: async () => ({ ok: true, text: 'r1' }),
      });
      assert.equal(m701R1.task.status, 'ci_failed');
      // Simulate Round 1 lease still held in Mail & KV without pending_release (e.g. crashed/paused before finally)
      h702Held.set('src/a.mjs', 'CollabHub-stale-r1');
      db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
        `mail_lease:${m701R1.task.id}`,
        JSON.stringify({ lease_id: 'l_m701_r1', projectDir: repo, agentName: 'CollabHub-stale-r1', ttl_seconds: 1800, acquired_at: new Date().toISOString(), renewed_at: new Date().toISOString() }),
        new Date().toISOString(),
      );
      let m701R2Runs = 0;
      const m701R2 = await resumeOrchestratedTask(db, m701R1.task.id, {
        cfg: exclCfg,
        verifyCmd: 'node -e "process.exit(0)"',
        testExecutor: async () => { m701R2Runs += 1; return { ok: true, text: 'r2 ok' }; },
      });
      assert.equal(m701R2Runs, 1, 'M7-01: Round 2 must release prior unreleased lease and run cleanly');
      assert.equal(m701R2.status, 'completed');
      assert.equal(h702Held.has('src/a.mjs'), false);
      // Also verify reconciler releases a leftover non-remote-active ci_failed lease without pending_release
      const m701Crash = createTask(db, { prompt: 'm701 crash ci_failed', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
      db.prepare("UPDATE tasks SET status = 'ci_failed', remote_active = 0 WHERE id = ?").run(m701Crash.id);
      h702Held.set('src/a.mjs', 'CollabHub-crashed-ci');
      db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
        `mail_lease:${m701Crash.id}`,
        JSON.stringify({ lease_id: 'l_m701_crash', projectDir: repo, agentName: 'CollabHub-crashed-ci', ttl_seconds: 1800, acquired_at: new Date().toISOString(), renewed_at: new Date().toISOString() }),
        new Date().toISOString(),
      );
      await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: exclCfg });
      assert.equal(h702Held.has('src/a.mjs'), false, 'M7-01: reconciler must release orphaned ci_failed lease');
      assert.equal(kvGet(db, `mail_lease:${m701Crash.id}`, null), null);

      // M7-01b: When releasing prior-round lease fails, resume MUST abort cleanly, preserve pending_release, NOT self-conflict, and refund restart breaker!
      const failRelMail = await startMockMailServer({ grantAll: true });
      try {
        const failRelCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: failRelMail.url });
        const m701bRun = await createOrchestratedRun(db, {
          prompt: 'm701b release fails', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']],
          verifyCmd: 'node -e "process.exit(1)"', useWorktree: false, cfg: failRelCfg,
        });
        failRelMail.state.failRelease = true;
        let m701bExecs = 0;
        const m701bR1 = await executeOrchestratedRun(db, m701bRun, {
          cfg: failRelCfg,
          testExecutor: async () => { m701bExecs += 1; return { ok: true, text: 'r1' }; },
        });
        assert.equal(m701bR1.task.status, 'ci_failed');
        assert.equal(m701bExecs, 1);
        // Two consecutive resumes while Mail release RPC is down must NOT enter MAIL_LEASE_CONFLICT or burn breaker!
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const rAbort = await resumeOrchestratedTask(db, m701bR1.task.id, {
            cfg: failRelCfg,
            verifyCmd: 'node -e "process.exit(0)"',
            testExecutor: async () => { m701bExecs += 1; return { ok: true, text: 'should not run' }; },
          });
          assert.equal(rAbort.status, 'ci_failed', 'M7-01b: failed prior lease release must keep ci_failed');
          assert.equal(rAbort.lease_release_pending, true);
          assert.equal(m701bExecs, 1);
        }
        // Mail recovers -> reconciler clears pending_release -> Round 2 runs cleanly (NO RESTART_BREAKER_TRIPPED!)
        failRelMail.state.failRelease = false;
        await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: failRelCfg });
        const m701bR2 = await resumeOrchestratedTask(db, m701bR1.task.id, {
          cfg: failRelCfg,
          verifyCmd: 'node -e "process.exit(0)"',
          testExecutor: async () => { m701bExecs += 1; return { ok: true, text: 'r2 ok' }; },
        });
        assert.equal(m701bR2.status, 'completed', 'M7-01b: Round 2 must succeed after Mail recovers without tripping breaker');
        assert.equal(m701bExecs, 2);
      } finally {
        failRelMail.server.close();
      }

      // M7-01c: Multi-event SSE (notifications/message + matching id result.isError=true) & HTTP 200 empty body MUST be treated as release failure!
      let sseRelMode = 'sse_iserror';
      const sseSrv = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          const msg = JSON.parse(b || '{}');
          if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations') {
            if (sseRelMode === 'empty200') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sse_sid' });
              res.end('');
              return;
            }
            if (sseRelMode === 'missing_id_json') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sse_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', result: { ok: true } }));
              return;
            }
            if (sseRelMode === 'null_id_sse') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'sse_sid' });
              res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: null, result: { ok: true } })}\n\n`);
              return;
            }
            if (sseRelMode === 'wrong_then_missing_id_sse') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'sse_sid' });
              res.end(
                `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 'wrong_id', result: { ok: true } })}\n\n`
                + `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', result: { ok: true } })}\n\n`,
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'sse_sid' });
            res.end(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } })}\n\n`
              + `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'release denied' }] } })}\n\n`,
            );
            return;
          }
          const payload = msg.params?.name === 'file_reservation_paths'
            ? { granted: msg.params.arguments.paths, conflicts: [] }
            : { ok: true };
          const result = msg.method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
            : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sse_sid' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      });
      await new Promise((r) => sseSrv.listen(0, '127.0.0.1', r));
      try {
        const sseCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${sseSrv.address().port}` });
        const sseRun = await createOrchestratedRun(db, {
          prompt: 'm701c sse release fail', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']],
          verifyCmd: 'node -e "process.exit(1)"', useWorktree: false, cfg: sseCfg,
        });
        const sseR1 = await executeOrchestratedRun(db, sseRun, { cfg: sseCfg, testExecutor: async () => ({ ok: true, text: 'r1' }) });
        assert.equal(sseR1.task.status, 'ci_failed');
        assert.equal(kvGet(db, `mail_lease:${sseR1.task.id}`, null)?.pending_release, true, 'M7-01c: multi-event SSE isError=true must set pending_release=true');
        const sseRes1 = await resumeOrchestratedTask(db, sseR1.task.id, { cfg: sseCfg, verifyCmd: 'node -e "process.exit(0)"', testExecutor: async () => ({ ok: true, text: 'no' }) });
        assert.equal(sseRes1.status, 'ci_failed');
        assert.equal(sseRes1.lease_release_pending, true);
        sseRelMode = 'empty200';
        const sseRes2 = await resumeOrchestratedTask(db, sseR1.task.id, { cfg: sseCfg, verifyCmd: 'node -e "process.exit(0)"', testExecutor: async () => ({ ok: true, text: 'no' }) });
        assert.equal(sseRes2.status, 'ci_failed', 'M7-01c: HTTP 200 empty body must be treated as release failure');
        assert.equal(sseRes2.lease_release_pending, true);
        for (const badMode of ['missing_id_json', 'null_id_sse', 'wrong_then_missing_id_sse']) {
          sseRelMode = badMode;
          const rBad = await resumeOrchestratedTask(db, sseR1.task.id, { cfg: sseCfg, verifyCmd: 'node -e "process.exit(0)"', testExecutor: async () => ({ ok: true, text: 'no' }) });
          assert.equal(rBad.status, 'ci_failed', `M7-01d (${badMode}): uncorrelatable JSON-RPC response must NOT be treated as release success`);
          assert.equal(rBad.lease_release_pending, true);
          assert.equal(kvGet(db, `mail_lease:${sseR1.task.id}`, null)?.pending_release, true);
        }
        cancelTask(db, sseR1.task.id, 'cleanup_sse');
      } finally {
        sseSrv.close();
      }

      // P11-M01: Uncorrelatable acquire responses after server grants reservation MUST flag uncertain_grant=true, compensate-release (or persist pending_release), and allow immediate retry!
      const p11Held = new Map();
      let p11AcqMode = 'ok';
      let p11RelMode = 'ok';
      let p11RelCalls = 0;
      const p11MailSrv = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          const msg = JSON.parse(b || '{}');
          const toolName = msg.method === 'tools/call' ? msg.params?.name : null;
          if (toolName === 'file_reservation_paths') {
            const owner = msg.params.arguments.agent_name;
            const paths = msg.params.arguments.paths || [];
            const granted = [];
            const conflicts = [];
            for (const p of paths) {
              const cur = p11Held.get(p);
              if (cur && cur !== owner) conflicts.push({ path: p, holder: cur });
              else { p11Held.set(p, owner); granted.push(p); }
            }
            const payload = { granted, conflicts };
            const result = { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
            if (p11AcqMode === 'missing_id_json') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', result }));
              return;
            }
            if (p11AcqMode === 'null_id_json') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: null, result }));
              return;
            }
            if (p11AcqMode === 'wrong_id_json') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: 'wrong_req_id', result }));
              return;
            }
            if (p11AcqMode === 'empty200') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end('');
              return;
            }
            if (p11AcqMode === 'sse_missing_id') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'p11_sid' });
              res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', result })}\n\n`);
              return;
            }
            if (p11AcqMode === 'matched_result_null') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null }));
              return;
            }
            if (p11AcqMode === 'matched_conflicts_only') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { conflicts: [] } } }));
              return;
            }
            if (p11AcqMode === 'matched_granted_null') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { granted: null, conflicts: [] } } }));
              return;
            }
            if (p11AcqMode === 'http503_matched_empty_result') {
              res.writeHead(503, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
              return;
            }
            if (p11AcqMode === 'both_result_null_and_error') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null, error: { code: -32602, message: 'Invalid params' } }));
              return;
            }
            if (p11AcqMode === 'http503_string_error') {
              res.writeHead(503, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: 'upstream timeout' }));
              return;
            }
            if (p11AcqMode === 'empty_error_obj') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: {} }));
              return;
            }
            if (p11AcqMode === 'http503_error_missing_code') {
              res.writeHead(503, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { message: 'upstream timeout' } }));
              return;
            }
            if (p11AcqMode === 'http409_result_null_and_error' || p11AcqMode === 'http429_result_null_and_error') {
              const code = p11AcqMode === 'http409_result_null_and_error' ? 409 : 429;
              res.writeHead(code, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null, error: { code: -32602, message: 'Invalid params' } }));
              return;
            }
            if (p11AcqMode === 'contradict_text_grant_then_conflict') {
              const deny = { granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify(payload) }, { type: 'text', text: JSON.stringify(deny) }] },
              }));
              return;
            }
            if (p11AcqMode === 'contradict_struct_grant_text_conflict') {
              const deny = { granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(deny) }] },
              }));
              return;
            }
            if (p11AcqMode === 'contradict_text_deny_then_grant') {
              const deny = { granted: [], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify(deny) }, { type: 'text', text: JSON.stringify(payload) }] },
              }));
              return;
            }
            if (p11AcqMode === 'contradict_struct_deny_text_grant') {
              const deny = { granted: [], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { structuredContent: deny, content: [{ type: 'text', text: JSON.stringify(payload) }] },
              }));
              return;
            }
            if (p11AcqMode === 'sse_lf_err_plus_cr_grant') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'p11_sid' });
              res.end(
                `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'denied' } })}\n\n`
                + `event: message\rdata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\r\r`,
              );
              return;
            }
            if (p11AcqMode === 'redirect_303_dead' || p11AcqMode === 'redirect_307_dead') {
              const code = p11AcqMode === 'redirect_303_dead' ? 303 : 307;
              res.writeHead(code, { Location: 'http://127.0.0.1:1/dead-mcp', 'mcp-session-id': 'p11_sid' });
              res.end('');
              return;
            }
            if (p11AcqMode === 'redirect_303_rpc_error' || p11AcqMode === 'redirect_307_rpc_error') {
              const code = p11AcqMode === 'redirect_303_rpc_error' ? 303 : 307;
              res.writeHead(code, { Location: 'http://127.0.0.1:1/dead-mcp', 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'denied' } }));
              return;
            }
            if (p11AcqMode === 'split_joined_hides_conflict') {
              const deny = { granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  structuredContent: payload,
                  content: [
                    { type: 'text', text: '{"detail":' },
                    { type: 'text', text: JSON.stringify(deny) },
                    { type: 'text', text: '}' },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'exclusive_false_grant') {
              const exclTrue = { granted: paths.map((p) => ({ path_pattern: p, exclusive: true })), conflicts: [] };
              const exclFalse = { granted: paths.map((p) => ({ path_pattern: p, exclusive: false })), conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { structuredContent: exclTrue, content: [{ type: 'text', text: JSON.stringify(exclFalse) }] },
              }));
              return;
            }
            if (p11AcqMode === 'non_string_path_pattern') {
              const badPat = { granted: paths.map((p) => ({ path_pattern: [p], exclusive: true })), conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { structuredContent: badPat, content: [{ type: 'text', text: JSON.stringify(badPat) }] },
              }));
              return;
            }
            if (p11AcqMode === 'iserror_with_inconsistent_granted') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  isError: true,
                  structuredContent: { granted: [], conflicts: [] },
                  content: [{ type: 'text', text: '{"granted":null}' }],
                },
              }));
              return;
            }
            if (p11AcqMode === 'sse_bare_json') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
              return;
            }
            if (p11AcqMode === 'split_nested_detail_grant') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: '{"detail":' },
                    { type: 'text', text: JSON.stringify(payload) },
                    { type: 'text', text: '}' },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'grant_missing_path_field') {
              const bad = { granted: [{ exclusive: true }], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'grant_whitespace_path') {
              const bad = { granted: [{ path_pattern: '  ' }], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'grant_valid_plus_empty_obj') {
              const bad = { granted: [...paths, {}], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'invalid_mcp_null_with_conflict') {
              const deny = { granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  structuredContent: deny,
                  content: [{ type: 'text', text: JSON.stringify(payload) }, null],
                },
              }));
              return;
            }
            if (p11AcqMode === 'dup_ct_sse_plus_problem_json') {
              res.setHeader('Content-Type', ['text/event-stream', 'application/problem+json']);
              res.setHeader('mcp-session-id', 'p11_sid');
              res.writeHead(200);
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
              return;
            }
            if (p11AcqMode === 'bogus_plus_json_ct') {
              res.writeHead(200, { 'Content-Type': 'bogus+json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
              return;
            }
            if (p11AcqMode === 'split_key_nested_detail_grant') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: '{"de' },
                    { type: 'text', text: 'tail":' },
                    { type: 'text', text: JSON.stringify(payload) },
                    { type: 'text', text: '}' },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'grant_norm_whitespace_path' || p11AcqMode === 'grant_norm_dotdot_whitespace') {
              const badExtra = p11AcqMode === 'grant_norm_whitespace_path' ? { path: './  /' } : 'src/../  /';
              const bad = { granted: [...paths, badExtra], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'invalid_mcp_split_conflict_null') {
              const cStr = JSON.stringify({ conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              const mid = Math.floor(cStr.length / 2);
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: cStr.slice(0, mid) },
                    { type: 'text', text: cStr.slice(mid) },
                    null,
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'non_array_content_conflict') {
              const cStr = JSON.stringify({ conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: cStr } }));
              return;
            }
            if (p11AcqMode === 'ct_space_before_eq' || p11AcqMode === 'ct_space_after_eq' || p11AcqMode === 'ct_space_both_eq') {
              const badCt = p11AcqMode === 'ct_space_before_eq'
                ? 'application/json; charset =utf-8'
                : p11AcqMode === 'ct_space_after_eq'
                  ? 'application/json; charset= utf-8'
                  : 'application/json; charset = utf-8';
              res.writeHead(200, { 'Content-Type': badCt, 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
              return;
            }
            if (p11AcqMode === 'split_inner_deny_with_struct') {
              const denyStr = JSON.stringify({ granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  structuredContent: payload,
                  content: [
                    { type: 'text', text: '{"detail":' },
                    { type: 'text', text: denyStr.slice(0, 4) },
                    { type: 'text', text: denyStr.slice(4) },
                    { type: 'text', text: '}' },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'split_inner_grant_no_struct') {
              const grantStr = JSON.stringify(payload);
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: '{"detail":' },
                    { type: 'text', text: grantStr.slice(0, 4) },
                    { type: 'text', text: grantStr.slice(4) },
                    { type: 'text', text: '}' },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'grant_leading_ws_seg' || p11AcqMode === 'grant_trailing_ws_seg' || p11AcqMode === 'grant_dotdot_leading_ws_seg') {
              const extra = p11AcqMode === 'grant_leading_ws_seg'
                ? './  /x.mjs'
                : p11AcqMode === 'grant_trailing_ws_seg'
                  ? 'src/  /'
                  : 'src/../  /x.mjs';
              const bad = { granted: [...paths, extra], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'missing_type_split_conflict') {
              const cStr = JSON.stringify({ conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: cStr.slice(0, 5) },
                    { text: cStr.slice(5) },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'deep_10k_nested_deny') {
              const denyStr = JSON.stringify({ granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              const deepText = '{"detail":' + '['.repeat(10000) + denyStr + ']'.repeat(10000) + '}';
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { structuredContent: payload, content: [{ type: 'text', text: deepText }] },
              }));
              return;
            }
            if (p11AcqMode === 'grant_collapsed_ws_dotdot' || p11AcqMode === 'grant_relative_drive_colon') {
              const bad = p11AcqMode === 'grant_collapsed_ws_dotdot'
                ? { granted: ['src/  /../a.mjs'], conflicts: [] }
                : { granted: [...paths, './D:/a.mjs'], conflicts: [] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(bad) }] } }));
              return;
            }
            if (p11AcqMode === 'prose_prefix_missing_type_split_conflict') {
              const cStr = JSON.stringify({ conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: 'Reservation result:' },
                    { type: 'text', text: cStr.slice(0, 5) },
                    { text: cStr.slice(5) },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'split_formfeed_grant' || p11AcqMode === 'split_nbsp_grant') {
              const ws = p11AcqMode === 'split_formfeed_grant' ? '\f' : '\u00A0';
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: {
                  content: [
                    { type: 'text', text: '{"granted":' },
                    { type: 'text', text: ws },
                    { type: 'text', text: `${JSON.stringify(paths)},"conflicts":[]}` },
                  ],
                },
              }));
              return;
            }
            if (p11AcqMode === 'top_granted_nested_conflict' || p11AcqMode === 'top_granted_10k_nested_deny' || p11AcqMode === 'top_granted_16385_empty_arrays') {
              // P22 (M03): Construct deep JSON by bracket repetition (Node 22/24/26 safe; avoids V8 <13.8 JSON.stringify stack overflow)
              const leafDenyJson = JSON.stringify({ granted: [], conflicts: paths.map((p) => ({ path: p, holder: 'Other' })) });
              const detailJson = p11AcqMode === 'top_granted_nested_conflict'
                ? leafDenyJson
                : p11AcqMode === 'top_granted_10k_nested_deny'
                  ? `${'['.repeat(10000)}${leafDenyJson}${']'.repeat(10000)}`
                  : `${'['.repeat(16385)}[]${']'.repeat(16385)}`;
              const grantedItemsJson = paths.map((p) => `{"path":${JSON.stringify(p)},"exclusive":true,"detail":${detailJson}}`).join(',');
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
              res.end(`{"jsonrpc":"2.0","id":${JSON.stringify(msg.id)},"result":{"content":[],"granted":[${grantedItemsJson}],"conflicts":[]}}`);
              return;
            }
            if (p11AcqMode === 'bom2_json_grant' || p11AcqMode === 'bom3_json_grant'
              || p11AcqMode === 'bom2_sse_grant' || p11AcqMode === 'bom3_sse_grant') {
              const bomCount = p11AcqMode.startsWith('bom2_') ? 2 : 3;
              const bomBuf = Buffer.concat(Array.from({ length: bomCount }, () => Buffer.from([0xef, 0xbb, 0xbf])));
              const wire = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
              if (p11AcqMode.includes('_sse_')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'p11_sid' });
                res.end(Buffer.concat([bomBuf, Buffer.from(`event: message\ndata: ${wire}\n\n`, 'utf8')]));
              } else {
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
                res.end(Buffer.concat([bomBuf, Buffer.from(wire, 'utf8')]));
              }
              return;
            }
            if (p11AcqMode === 'outer_json_formfeed_grant' || p11AcqMode === 'outer_json_nbsp_grant'
              || p11AcqMode === 'outer_sse_formfeed_grant' || p11AcqMode === 'outer_sse_nbsp_grant') {
              const ws = p11AcqMode.includes('formfeed') ? '\f' : '\u00A0';
              const bodyStr = `${ws}${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}${ws}`;
              if (p11AcqMode.includes('_sse_')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'p11_sid' });
                res.end(`event: message\ndata: ${bodyStr}\n\n`);
              } else {
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
                res.end(bodyStr);
              }
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
            return;
          }
          if (toolName === 'release_file_reservations') {
            p11RelCalls += 1;
            const badReleaseBodies = {
              fail: '',
              structured_ok_false: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { ok: false, error: 'release failed' } } }),
              text_ok_false: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"ok":false,"error":"release denied"}' }] } }),
              primitive_result: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: 'ok' }),
              top_released_false: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [], released: false } }),
              top_success_false: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { success: false } }),
              top_status_failed: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { status: 'failed' } }),
              empty_result_obj: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }),
              content_null_item: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [null] } }),
              content_non_string_text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: false }] } }),
              resource_missing_body_plus_ok_text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'resource', resource: { uri: 'file:///scope' } }, { type: 'text', text: '{"released":1}' }] } }),
              resource_text_false_plus_ok_text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'resource', resource: { uri: 'file:///scope', text: false } }, { type: 'text', text: '{"released":1}' }] } }),
              image_with_bogus_text_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'image', data: 'AA==', mimeType: 'image/png', text: '{"ok":true}' }] } }),
              structured_only_missing_content: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { ok: true } } }),
              unsupported_audio_plus_ok_text: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'audio', data: 'AA==', mimeType: 'audio/wav' }, { type: 'text', text: '{"released":1}' }] } }),
              sse_ok_plus_cr_conflict: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\n\nevent: message\rdata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'conflict' } })}\r\r`,
              sse_unterminated_ok: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\n`,
              sse_bare_json_release: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } }),
              release_single_array_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '[{"released":1}]' }] } }),
              release_split_array_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '[' }, { type: 'text', text: '{"released":1}' }, { type: 'text', text: ']' }] } }),
              release_split_literal_array_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '[t' }, { type: 'text', text: 'rue,' }, { type: 'text', text: '{"released":1}' }, { type: 'text', text: ']' }] } }),
              release_split_fail_plus_empty_with_struct: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { released: 1 }, content: [{ type: 'text', text: '{"ok":' }, { type: 'text', text: 'false}' }, { type: 'text', text: '{}' }] } }),
              release_split_formfeed_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":' }, { type: 'text', text: '\f' }, { type: 'text', text: '1}' }] } }),
              release_split_nbsp_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":' }, { type: 'text', text: '\u00A0' }, { type: 'text', text: '1}' }] } }),
              outer_json_formfeed_release: `\f${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\f`,
              outer_json_nbsp_release: `\u00A0${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\u00A0`,
              sse_outer_formfeed_release: `event: message\ndata: \f${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\f\n\n`,
              sse_outer_nbsp_release: `event: message\ndata: \u00A0${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\u00A0\n\n`,
              bom2_json_release: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } }), 'utf8')]),
              sse_bom2_release: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\n\n`, 'utf8')]),
              sse_bom3_release: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } })}\n\n`, 'utf8')]),
              dup_ct_release_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } }),
              bogus_ct_release_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } }),
              ct_eq_space_release_ok: JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '{"released":1}' }] } }),
            };
            if (Object.hasOwn(badReleaseBodies, p11RelMode)) {
              if (p11RelMode === 'dup_ct_release_ok') {
                res.setHeader('Content-Type', ['text/event-stream', 'application/problem+json']);
                res.setHeader('mcp-session-id', 'p11_sid');
                res.writeHead(200);
                res.end(badReleaseBodies[p11RelMode]);
                return;
              }
              const ct = p11RelMode === 'bogus_ct_release_ok'
                ? 'bogus+json'
                : p11RelMode === 'ct_eq_space_release_ok'
                  ? 'application/json; charset = utf-8'
                  : (p11RelMode.startsWith('sse_') ? 'text/event-stream' : 'application/json');
              res.writeHead(200, { 'Content-Type': ct, 'mcp-session-id': 'p11_sid' });
              res.end(badReleaseBodies[p11RelMode]);
              return;
            }
            const owner = msg.params.arguments.agent_name;
            let releasedCount = 0;
            for (const p of (msg.params.arguments.paths || [])) {
              if (p11Held.get(p) === owner) { p11Held.delete(p); releasedCount += 1; }
            }
            const okBody = p11RelMode === 'ok_count_zero'
              ? { content: [{ type: 'text', text: JSON.stringify({ released: 0 }) }] }
              : p11RelMode === 'ok_real_mail_shape'
                ? { content: [{ type: 'text', text: JSON.stringify({ released: releasedCount, released_ids: [43] }) }] }
                : p11RelMode === 'ok_split_tab'
                  ? { content: [{ type: 'text', text: '{"released":' }, { type: 'text', text: '\t' }, { type: 'text', text: `${releasedCount}}` }] }
                  : { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } };
            const okCt = p11RelMode === 'ok_quoted_semicolon_ct'
              ? 'application/problem+json; note="a;b"'
              : p11RelMode === 'ok_empty_param_ct'
                ? 'application/json;'
                : (p11RelMode === 'ok_outer_sse_tab' || p11RelMode === 'ok_bom1_sse')
                  ? 'text/event-stream'
                  : 'application/json';
            res.writeHead(200, { 'Content-Type': okCt, 'mcp-session-id': 'p11_sid' });
            const wireJson = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: okBody });
            if (p11RelMode === 'ok_outer_json_tab') {
              res.end(`\t${wireJson}\t`);
            } else if (p11RelMode === 'ok_outer_sse_tab') {
              res.end(`event: message\ndata: \t${wireJson}\t\n\n`);
            } else if (p11RelMode === 'ok_bom1_json') {
              res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(wireJson, 'utf8')]));
            } else if (p11RelMode === 'ok_bom1_sse') {
              res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`event: message\ndata: ${wireJson}\n\n`, 'utf8')]));
            } else {
              res.end(wireJson);
            }
            return;
          }
          const result = msg.method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
            : { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } };
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'p11_sid' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      });
      await new Promise((r) => p11MailSrv.listen(0, '127.0.0.1', r));
      try {
        const p11Cfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${p11MailSrv.address().port}` });
        for (const badMode of [
          'missing_id_json', 'null_id_json', 'wrong_id_json', 'empty200', 'sse_missing_id',
          'matched_result_null', 'matched_conflicts_only', 'matched_granted_null', 'http503_matched_empty_result',
          'both_result_null_and_error', 'http503_string_error', 'empty_error_obj', 'http503_error_missing_code',
          'http409_result_null_and_error', 'http429_result_null_and_error',
          'contradict_text_grant_then_conflict', 'contradict_struct_grant_text_conflict',
          'contradict_text_deny_then_grant', 'contradict_struct_deny_text_grant',
          'sse_lf_err_plus_cr_grant', 'redirect_303_dead', 'redirect_307_dead',
          'redirect_303_rpc_error', 'redirect_307_rpc_error',
          'split_joined_hides_conflict', 'exclusive_false_grant', 'non_string_path_pattern',
          'iserror_with_inconsistent_granted', 'sse_bare_json',
          'split_nested_detail_grant', 'grant_missing_path_field', 'grant_whitespace_path',
          'grant_valid_plus_empty_obj', 'invalid_mcp_null_with_conflict',
          'dup_ct_sse_plus_problem_json', 'bogus_plus_json_ct',
          'split_key_nested_detail_grant', 'grant_norm_whitespace_path', 'grant_norm_dotdot_whitespace',
          'invalid_mcp_split_conflict_null', 'non_array_content_conflict',
          'ct_space_before_eq', 'ct_space_after_eq', 'ct_space_both_eq',
          'split_inner_deny_with_struct', 'split_inner_grant_no_struct',
          'grant_leading_ws_seg', 'grant_trailing_ws_seg', 'grant_dotdot_leading_ws_seg',
          'missing_type_split_conflict',
          'deep_10k_nested_deny', 'grant_collapsed_ws_dotdot', 'grant_relative_drive_colon',
          'prose_prefix_missing_type_split_conflict', 'split_formfeed_grant', 'split_nbsp_grant',
          'top_granted_nested_conflict', 'top_granted_10k_nested_deny', 'top_granted_16385_empty_arrays',
          'outer_json_formfeed_grant', 'outer_json_nbsp_grant', 'outer_sse_formfeed_grant', 'outer_sse_nbsp_grant',
          'bom2_json_grant', 'bom3_json_grant', 'bom2_sse_grant', 'bom3_sse_grant',
        ]) {
          p11AcqMode = badMode;
          p11RelMode = 'ok';
          p11RelCalls = 0;
          let engCalls = 0;
          const run1 = await runOrchestratedTask(db, {
            prompt: `p11m01 ${badMode}`, member: 'claude', projectDir: repo,
            fileSets: [['src/a.mjs'], ['src/b.mjs']], useWorktree: false, execute: true, cfg: p11Cfg,
            testExecutor: async () => { engCalls += 1; return { ok: true, text: 'ok' }; },
          });
          assert.equal(engCalls, 0, `P11-M01 (${badMode}): must not launch engines on uncorrelatable acquire`);
          assert.equal(p11RelCalls, 2, `P11-M01 (${badMode}): must compensate-release both uncertain grants`);
          assert.equal(p11Held.size, 0, `P11-M01 (${badMode}): zero residual leases may remain`);
          // Immediate retry once Mail recovers must succeed cleanly with zero MAIL_LEASE_CONFLICT
          p11AcqMode = 'ok';
          for (const t of run1.tasks) {
            const retried = await resumeOrchestratedTask(db, t.id, {
              cfg: p11Cfg,
              testExecutor: async () => { engCalls += 1; return { ok: true, text: 'retry ok' }; },
            });
            assert.equal(retried.status, 'completed', `P11-M01 (${badMode}): retry after recovery must succeed`);
          }
          assert.equal(engCalls, 2);
          assert.equal(p11Held.size, 0);
        }
        // When compensation release ALSO fails (empty200, explicit structured/text/top-level failure, empty {}, invalid content items, primitive result),
        // pending_release MUST be persisted, MUST NOT be deleted by reconcileOnce on repeat invalid release, and MUST clear on valid recovery (including released:0 & real mail shape)!
        // P16-H02 + P17-H01/H02/H03: Single-task first run AND single-task normal resume MUST block contradictory/malformed/invalid-MCP-conflict lease payloads unconditionally (0 engine runs + compensate-release)!
        for (const singleBadMode of [
          'contradict_struct_deny_text_grant', 'split_nested_detail_grant',
          'split_key_nested_detail_grant', 'split_inner_deny_with_struct', 'split_inner_grant_no_struct',
          'grant_missing_path_field', 'grant_whitespace_path',
          'grant_valid_plus_empty_obj', 'grant_norm_whitespace_path', 'grant_norm_dotdot_whitespace',
          'grant_leading_ws_seg', 'grant_trailing_ws_seg', 'grant_dotdot_leading_ws_seg',
          'invalid_mcp_null_with_conflict', 'invalid_mcp_split_conflict_null', 'non_array_content_conflict',
          'missing_type_split_conflict',
          'deep_10k_nested_deny', 'grant_collapsed_ws_dotdot', 'grant_relative_drive_colon',
          'prose_prefix_missing_type_split_conflict', 'split_formfeed_grant', 'split_nbsp_grant',
          'top_granted_nested_conflict', 'top_granted_10k_nested_deny', 'top_granted_16385_empty_arrays',
          'outer_json_formfeed_grant', 'outer_json_nbsp_grant', 'outer_sse_formfeed_grant', 'outer_sse_nbsp_grant',
          'bom2_json_grant', 'bom3_json_grant', 'bom2_sse_grant', 'bom3_sse_grant',
        ]) {
          p11AcqMode = singleBadMode;
          p11RelMode = 'ok';
          p11RelCalls = 0;
          let singleEngCalls = 0;
          const singleRun = await runOrchestratedTask(db, {
            prompt: `p16h02 single run ${singleBadMode}`, member: 'claude', projectDir: repo,
            fileSets: [['src/a.mjs']], useWorktree: false, execute: true, cfg: p11Cfg,
            testExecutor: async () => { singleEngCalls += 1; return { ok: true, text: 'no' }; },
          });
          assert.equal(singleEngCalls, 0, `P17 (${singleBadMode}): single-task first run must NOT invoke engine`);
          assert.equal(singleRun.task.status, 'needs_human');
          assert.equal(singleRun.task.error_code, 'MAIL_LEASE_CONFLICT');
          assert.equal(p11RelCalls, 1);
          assert.equal(p11Held.size, 0);

          const singleResumeTask = createTask(db, { prompt: `p16h02 single resume ${singleBadMode}`, member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
          p11RelCalls = 0;
          const singleResumed = await resumeOrchestratedTask(db, singleResumeTask.id, {
            cfg: p11Cfg,
            testExecutor: async () => { singleEngCalls += 1; return { ok: true, text: 'no' }; },
          });
          assert.equal(singleEngCalls, 0, `P17 (${singleBadMode}): single-task normal resume must NOT invoke engine`);
          assert.equal(singleResumed.status, 'needs_human');
          assert.equal(singleResumed.error_code, 'MAIL_LEASE_CONFLICT');
          assert.equal(p11RelCalls, 1);
          assert.equal(p11Held.size, 0);
          cancelTask(db, singleRun.task.id, `cleanup_p17_1_${singleBadMode}`);
          cancelTask(db, singleResumeTask.id, `cleanup_p17_2_${singleBadMode}`);
        }

        // P19-H02 + P20-H02 + P21-H02: Unified file_sets & sandbox path validation across entry, createTask, planExecution, resume, renew, and pending_release!
        p11AcqMode = 'ok';
        p11RelMode = 'ok';
        assert.throws(() => validateSandboxPath('src/  ', repo, { mode: 'write' }), (e) => e?.code === 'SANDBOX_PATH_INVALID');
        assert.throws(() => validateSandboxPath(' src/a.mjs', repo, { mode: 'read' }), (e) => e?.code === 'SANDBOX_PATH_INVALID');
        for (const badPaths of [['src/a.mjs', 'src/  /a.mjs'], ['src/a.mjs', 'src/  /../a.mjs'], ['src/a.mjs', './D:/a.mjs']]) {
          const badReqLease = await acquireMailFileLease(p11Cfg, { projectDir: repo, paths: badPaths, agentName: 'P20BadReq' });
          assert.equal(badReqLease.ok, false);
          assert.equal(badReqLease.reason, 'invalid_lease_path');
        }
        let badReqEng = 0;
        for (const badFileSets of [
          'src/a.mjs', null, {}, [[]], [['src/a.mjs'], []], ['src/a.mjs'],
          [['   ']], [['src/a.mjs', '   '], ['src/b.mjs']], [['src/a.mjs', '']], [['src/a.mjs', null]],
          [['src/a.mjs', 'src/  /a.mjs']], [['src/a.mjs', 'src/  /../a.mjs']], [['src/  ']],
        ]) {
          await assert.rejects(
            () => runOrchestratedTask(db, {
              prompt: 'p21h02 invalid fileSets', member: 'claude', projectDir: repo,
              fileSets: badFileSets, useWorktree: false, execute: true, cfg: p11Cfg,
              testExecutor: async () => { badReqEng += 1; return { ok: true, text: 'no' }; },
            }),
            (err) => err?.code === 'INVALID_FILE_SET' || err?.code === 'SANDBOX_PATH_INVALID',
            `P21-H02: workflow entry must reject ${JSON.stringify(badFileSets)}`,
          );
          assert.throws(
            () => createTask(db, { prompt: 'p21h02 createTask bad', member: 'claude', projectDir: repo, fileSets: badFileSets }),
            (err) => err?.code === 'INVALID_FILE_SET' || err?.code === 'SANDBOX_PATH_INVALID',
          );
          assert.throws(
            () => planExecution(db, { prompt: 'p21h02 plan bad', projectDir: repo, fileSets: badFileSets }),
            (err) => err?.code === 'INVALID_FILE_SET' || err?.code === 'SANDBOX_PATH_INVALID',
          );
        }
        assert.equal(badReqEng, 0);
        // Persisted DB corruption (blank/whitespace, empty group [[]], empty batch [], trailing empty group, flat string array, whitespace/null entry) MUST mark corrupt & block resume/executeTask (0 executor calls)!
        for (const { json: badJson, batchId } of [
          { json: '', batchId: null },
          { json: '   ', batchId: null },
          { json: '\n\t', batchId: null },
          { json: '\u00A0', batchId: null },
          { json: '[[]]', batchId: 'b_p21_empty_grp' },
          { json: '[]', batchId: 'b_p21_empty_arr' },
          { json: '[[]]', batchId: null },
          { json: '[["src/a.mjs"],[]]', batchId: null },
          { json: '["src/a.mjs"]', batchId: null },
          { json: '[["src/a.mjs","   "]]', batchId: null },
          { json: '[["src/a.mjs",""]]', batchId: null },
          { json: '[["src/a.mjs",null]]', batchId: null },
        ]) {
          const badResumeTask = createTask(db, { prompt: `p21h02 corrupt ${badJson}`, member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']], ...(batchId ? { batchId } : {}) });
          db.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run(badJson, badResumeTask.id);
          assert.equal(getTask(db, badResumeTask.id).file_set_corrupt, true, `P22-H01: getTask must flag ${JSON.stringify(badJson)} corrupt`);
          assert.equal(listTasks(db, { limit: 20 }).find((x) => x.id === badResumeTask.id)?.file_set_corrupt, true, `P22-H01: listTasks must flag ${JSON.stringify(badJson)} corrupt`);
          await assert.rejects(
            () => resumeOrchestratedTask(db, badResumeTask.id, {
              cfg: p11Cfg,
              testExecutor: async () => { badReqEng += 1; return { ok: true, text: 'no' }; },
            }),
            (err) => err?.code === 'CORRUPT_FILE_SET',
            `P21-H02: resume must reject persisted ${badJson} (batchId=${batchId})`,
          );
          await assert.rejects(
            () => executeTask(db, badResumeTask.id, {
              cfg: p11Cfg,
              testExecutor: async () => { badReqEng += 1; return { ok: true, text: 'no' }; },
            }),
            (err) => err?.code === 'CORRUPT_FILE_SET',
          );
          cancelTask(db, badResumeTask.id, 'cleanup_p21h02_corrupt');
        }
        assert.equal(badReqEng, 0, 'P21-H02: corrupted persisted file_set must NEVER invoke executor');

        // P22-M01: CLI runDbCommand MUST NOT trim padded/trailing-whitespace paths or drop empty groups
        for (const badCliFs of ['src/  ', ' src/a.mjs', 'src/a.mjs ', ';', 'src/a.mjs;', '']) {
          await assert.rejects(
            () => runDbCommand(db, 'run', '', { prompt: 'p22m01 cli fs', cwd: repo, 'file-sets': badCliFs }, p11Cfg),
            (err) => err?.code === 'INVALID_FILE_SET' || err?.code === 'SANDBOX_PATH_INVALID',
            `P22-M01: CLI must reject --file-sets ${JSON.stringify(badCliFs)}`,
          );
        }

        // P22-H02: Snapshot consistency across pre-claim mutation, in-flight acquire mutation, and in-flight renew mutation
        {
          // (a) Pre-claim mutation: A/B parallel batch has Task 1 mutated from A -> B before executeOrchestratedRun
          const snapDb = openDb(':memory:');
          try {
            snapDb.prepare("UPDATE agents SET status = 'online' WHERE id IN ('claude', 'dsh')").run();
            const createdAB = await createOrchestratedRun(snapDb, {
              prompt: 'p22h02 pre-claim mutate', member: 'claude', projectDir: repo,
              fileSets: [['src/a.mjs'], ['src/b.mjs']], useWorktree: false, cfg: p11Cfg,
            });
            snapDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', createdAB.tasks[0].id);
            const execScopes = [];
            const execAB = await executeOrchestratedRun(snapDb, createdAB, {
              cfg: p11Cfg,
              testExecutor: async (_a, opts) => { execScopes.push(opts.assignedFiles); return { ok: true, text: 'ok' }; },
            });
            assert.equal(execAB.tasks[0].state_conflict, true, 'P22-H02(a): mutated pre-claim task must hit TASK_STATE_CONFLICT');
            assert.equal(execAB.tasks[0].status, 'needs_human', 'P23-H01: mutated task must be quarantined to needs_human');
            assert.equal(execAB.tasks[0].error_code, 'CORRUPT_FILE_SET');
            assert.equal(execScopes.length, 1, 'P22-H02(a): only unmutated Task 2 may execute');
            assert.deepEqual(execScopes[0], ['src/b.mjs']);
            // P23-H01: Subsequent reconcileOnce with dispatchQueued MUST NOT auto-execute the quarantined Task 1!
            await reconcileOnce(snapDb, {
              pollRemote: false,
              dispatchQueued: true,
              cfg: p11Cfg,
              testExecutor: async (_a, opts) => { execScopes.push(opts.assignedFiles); return { ok: true, text: 'bad' }; },
            });
            assert.equal(execScopes.length, 1, 'P23-H01: dispatchQueued must NOT re-execute quarantined task');
            assert.equal(getTask(snapDb, createdAB.tasks[0].id).status, 'needs_human');
          } finally {
            snapDb.close();
          }

          // P23-H02: Async microtask window before runDurableStep executor launch + 429 cross-engine failover + snapshot omitting fileSetJson
          {
            const p23h2Db = openDb(':memory:');
            try {
              p23h2Db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('codex', 'claude')").run();
              // (i) Two-microtask mutation after beforeEngine returns (inside runDurableStep getSelfIdentityAsync window)
              const tWin = createTask(p23h2Db, { prompt: 'p23h02 microtask window', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
              let winCalls = 0;
              const winOut = await executeTask(p23h2Db, tWin.id, {
                cfg: p11Cfg,
                beforeEngine: async () => {
                  Promise.resolve().then(() => Promise.resolve().then(() => {
                    p23h2Db.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[[]]', tWin.id);
                  }));
                  return { abort: false };
                },
                testExecutor: async () => { winCalls += 1; return { ok: true, text: 'must not run' }; },
              });
              assert.equal(winCalls, 0, 'P23-H02(A): microtask file_set mutation before executor launch must block execution');
              assert.equal(winOut.status, 'failed');
              assert.equal(winOut.error_code, 'FILE_SET_CHANGED');

              // (ii) 429 failover: 1st engine mutates file_set_json to [[]] and returns 429 -> 2nd engine MUST NOT run!
              const tFail = createTask(p23h2Db, { prompt: 'p23h02 429 failover mutate', member: 'auto', projectDir: repo, fileSets: [['src/a.mjs']] });
              let failCalls = 0;
              const failOut = await executeTask(p23h2Db, tFail.id, {
                cfg: p11Cfg,
                allowFailover: true,
                testExecutor: async () => {
                  failCalls += 1;
                  p23h2Db.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[[]]', tFail.id);
                  const err = new Error('429 rate limited');
                  err.is429 = true;
                  throw err;
                },
              });
              assert.equal(failCalls, 1, 'P23-H02(B): 2nd failover engine must NEVER execute after file_set mutation');
              assert.equal(failOut.status, 'failed');
              assert.equal(failOut.error_code, 'FILE_SET_CHANGED');

              // (iii) Caller passing expectedSnapshot WITHOUT fileSetJson must still reject A -> B mutation
              const tOmit = createTask(p23h2Db, { prompt: 'p23h02 omit fileSetJson', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
              p23h2Db.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', tOmit.id);
              await assert.rejects(
                () => executeTask(p23h2Db, tOmit.id, {
                  cfg: p11Cfg,
                  expectedSnapshot: { status: tOmit.status, ciRound: tOmit.ci_round, execGen: tOmit.exec_gen },
                  testExecutor: async () => ({ ok: true, text: 'no' }),
                }),
                (err) => err?.code === 'CORRUPT_FILE_SET' || err?.code === 'TASK_STATE_CONFLICT',
              );
            } finally {
              p23h2Db.close();
            }
          }

          // (b) & (c) In-flight mutation during acquire RPC AND during renew RPC (+ P23-H03 compensation retry preserving original paths!)
          let inflightAction = null;
          let inflightFailRelease = false;
          const inflightHeld = new Map();
          let inflightRelPaths = [];
          let inflightAcqCalls = 0;
          const inflightSrv = http.createServer((req, res) => {
            // 2047-path validation can outlive HTTP keepalive, and unexpected ECONNRESET hides the intended mock 503.
            res.setHeader("Connection", "close");
            let b = '';
            req.on('data', (c) => { b += c; });
            req.on('end', () => {
              const msg = JSON.parse(b || '{}');
              const tn = msg.params?.name;
              if (tn === 'file_reservation_paths') {
                inflightAcqCalls += 1;
                const ps = msg.params.arguments.paths || [];
                for (const p of ps) inflightHeld.set(p, msg.params.arguments.agent_name);
                if (typeof inflightAction === 'function') {
                  const fn = inflightAction;
                  inflightAction = null;
                  fn();
                }
                const payload = { granted: ps.map((p) => ({ path_pattern: p, exclusive: true })), conflicts: [] };
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'inf_sid' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload } }));
                return;
              }
              if (tn === 'release_file_reservations') {
                const ps = msg.params.arguments.paths || [];
                inflightRelPaths.push(...ps);
                if (inflightFailRelease) {
                  res.writeHead(503, { 'Content-Type': 'application/json', 'mcp-session-id': 'inf_sid' });
                  res.end('');
                  return;
                }
                let count = 0;
                for (const p of ps) if (inflightHeld.get(p) === msg.params.arguments.agent_name) { inflightHeld.delete(p); count += 1; }
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'inf_sid' });
                res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ released: count }) }] } }));
                return;
              }
              const r = msg.method === 'initialize'
                ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
                : { content: [{ type: 'text', text: '{"ok":true}' }] };
              res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'inf_sid' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: r }));
            });
          });
          await new Promise((r) => inflightSrv.listen(0, '127.0.0.1', r));
          const infDb = openDb(':memory:');
          try {
            infDb.prepare("UPDATE agents SET status = 'online' WHERE id IN ('claude', 'dsh')").run();
            const infCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${inflightSrv.address().port}` });
            // (b) Mutate to [[]] during acquire RPC -> 0 executor calls, task fails with FILE_SET_CHANGED, original 'src/a.mjs' compensated!
            const createdInf = await createOrchestratedRun(infDb, {
              prompt: 'p22h02 inflight acq', member: 'claude', projectDir: repo,
              fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
            });
            inflightAction = () => {
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[[]]', createdInf.task.id);
            };
            let infEng = 0;
            const resInf = await executeOrchestratedRun(infDb, createdInf, {
              cfg: infCfg,
              testExecutor: async () => { infEng += 1; return { ok: true, text: 'no' }; },
            });
            assert.equal(infEng, 0, 'P22-H02(b): in-flight file_set mutation must block executor');
            assert.equal(resInf.task.status, 'failed');
            assert.equal(resInf.task.error_code, 'FILE_SET_CHANGED');
            assert.equal(inflightHeld.size, 0, 'P22-H02(b): original lease must be compensated');
            assert.deepEqual(inflightRelPaths, ['src/a.mjs']);

            // (c) Mutate to [[]] during renew RPC -> renewed=false, renewed_at unchanged, original 'src/a.mjs' compensated!
            const renTask = createTask(infDb, { prompt: 'p22h02 inflight renew', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
            const oldTs = new Date(Date.now() - 1200_000).toISOString();
            infDb.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_inf_ren', remote_active = 1 WHERE id = ?").run(renTask.id);
            infDb.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
              `mail_lease:${renTask.id}`,
              JSON.stringify({ lease_id: 'l_inf_ren', projectDir: repo, agentName: 'CollabHub-inf-ren', ttl_seconds: 1800, acquired_at: oldTs, renewed_at: oldTs }),
              oldTs,
            );
            inflightRelPaths = [];
            inflightAction = () => {
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[[]]', renTask.id);
            };
            const renRes = await renewPersistedTaskMailLease(infDb, renTask.id, infCfg, { force: true });
            assert.equal(renRes.renewed, false, 'P22-H02(c): in-flight renew mutation must not confirm renewal');
            assert.equal(renRes.compensated, true);
            assert.equal(renRes.reason, 'file_set_changed_during_renewal');
            assert.equal(inflightHeld.size, 0, 'P22-H02(c): renewed lease must be compensated on original path');
            assert.deepEqual(inflightRelPaths, ['src/a.mjs']);
            assert.equal(kvGet(infDb, `mail_lease:${renTask.id}`, null), null);

            // P23-H03 (i): Acquire A -> DB mutates A -> B mid-flight -> 1st compensation release(A) FAILS -> reconcileOnce MUST retry release(A) (NOT B!) & zero residual lease!
            const p23Acq = await createOrchestratedRun(infDb, {
              prompt: 'p23h03 acq retry A', member: 'claude', projectDir: repo,
              fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
            });
            inflightRelPaths = [];
            inflightFailRelease = true;
            inflightAction = () => {
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p23Acq.task.id);
            };
            const p23AcqRes = await executeOrchestratedRun(infDb, p23Acq, {
              cfg: infCfg,
              testExecutor: async () => ({ ok: true, text: 'no' }),
            });
            assert.equal(p23AcqRes.task.error_code, 'FILE_SET_CHANGED');
            assert.equal(inflightHeld.has('src/a.mjs'), true, 'P23-H03(i): A remains held while 1st compensation fails');
            assert.equal(kvGet(infDb, `mail_lease:${p23Acq.task.id}`, null)?.pending_release, true);
            inflightFailRelease = false;
            inflightRelPaths = [];
            await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
            assert.deepEqual(inflightRelPaths, ['src/a.mjs'], 'P23-H03(i): reconcile retry MUST release original A, never mutated B');
            assert.equal(inflightHeld.size, 0);
            assert.equal(kvGet(infDb, `mail_lease:${p23Acq.task.id}`, null), null);

            // P23-H03 (ii): Renew A -> DB mutates A -> B mid-flight -> 1st compensation release(A) FAILS -> renewed_at preserved & reconcileOnce releases A!
            const p23RenTask = createTask(infDb, { prompt: 'p23h03 ren retry A', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
            infDb.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_p23_ren', remote_active = 1 WHERE id = ?").run(p23RenTask.id);
            infDb.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
              `mail_lease:${p23RenTask.id}`,
              JSON.stringify({ lease_id: 'l_p23_ren_a', projectDir: repo, agentName: 'CollabHub-p23-ren', ttl_seconds: 1800, acquired_at: oldTs, renewed_at: oldTs }),
              oldTs,
            );
            inflightFailRelease = true;
            inflightRelPaths = [];
            inflightAction = () => {
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p23RenTask.id);
            };
            const p23RenRes = await renewPersistedTaskMailLease(infDb, p23RenTask.id, infCfg, { force: true });
            assert.equal(p23RenRes.renewed, false);
            assert.equal(kvGet(infDb, `mail_lease:${p23RenTask.id}`, null)?.renewed_at, oldTs, 'P23-H03(ii): failed compensation must preserve old renewed_at');
            assert.equal(kvGet(infDb, `mail_lease:${p23RenTask.id}`, null)?.pending_release, true);
            inflightFailRelease = false;
            inflightRelPaths = [];
            await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
            assert.deepEqual(inflightRelPaths, ['src/a.mjs'], 'P23-H03(ii): reconcile retry MUST release original A');
            assert.equal(inflightHeld.size, 0);
            assert.equal(kvGet(infDb, `mail_lease:${p23RenTask.id}`, null), null);
            cancelTask(infDb, p23RenTask.id, 'cleanup_p23h03_ii');

            // P23-H03 (iii): Active persisted lease on A -> DB mutates A -> B BEFORE renew starts -> renew refuses (0 RPCs), cancel+reconcile releases original A!
            const p23PreRun = await createOrchestratedRun(infDb, {
              prompt: 'p23h03 pre-renew mutate', member: 'dsh', projectDir: repo,
              fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
            });
            const p23PreDisp = await executeOrchestratedRun(infDb, p23PreRun, {
              cfg: infCfg,
              testExecutor: async (_a, opts) => {
                opts.onExternalRef?.({ external_id: 'dsh_p23_pre' });
                return { ok: true, external_id: 'dsh_p23_pre', pending_remote: true, text: 'running' };
              },
            });
            assert.equal(p23PreDisp.task.status, 'dispatched');
            const preRec = kvGet(infDb, `mail_lease:${p23PreDisp.task.id}`, null);
            infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p23PreDisp.task.id);
            inflightAcqCalls = 0;
            const preRenOut = await renewPersistedTaskMailLease(infDb, p23PreDisp.task.id, infCfg, { force: true });
            assert.equal(preRenOut.renewed, false, 'P23-H03(iii): renew MUST refuse after A -> B mutation');
            assert.equal(inflightAcqCalls, 0, 'P23-H03(iii): must send 0 acquire RPCs for mutated B');
            assert.equal(kvGet(infDb, `mail_lease:${p23PreDisp.task.id}`, null)?.renewed_at, preRec.renewed_at);
            cancelTask(infDb, p23PreDisp.task.id, 'cleanup_p23h03_iii');
            inflightRelPaths = [];
            await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
            assert.deepEqual(inflightRelPaths, ['src/a.mjs'], 'P23-H03(iii): cancel+reconcile MUST release original A via immutable binding');
            assert.equal(inflightHeld.size, 0);

            // P23-M01 (A): Remote completion with corrupted file_set_json ('   ') MUST preserve remote output in needs_human, run 0 CI, and release original A!
            const p23RemRun = await createOrchestratedRun(infDb, {
              prompt: 'p23m01 remote corrupt', member: 'dsh', projectDir: repo,
              fileSets: [['src/a.mjs']], verifyCmd: 'node -e "process.exit(0)"', useWorktree: false, cfg: infCfg,
            });
            const p23RemDisp = await executeOrchestratedRun(infDb, p23RemRun, {
              cfg: infCfg,
              testExecutor: async (_a, opts) => {
                opts.onExternalRef?.({ external_id: 'dsh_p23_m01' });
                return { ok: true, external_id: 'dsh_p23_m01', pending_remote: true, text: 'waiting' };
              },
            });
            infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('   ', p23RemDisp.task.id);
            inflightRelPaths = [];
            await reconcileOnce(infDb, {
              pollRemote: true, dispatchQueued: false, cfg: infCfg,
              testExecutor: async () => ({ ok: true, external_id: 'dsh_p23_m01', pending_remote: false, text: 'remote_done_preserved' }),
            });
            const p23RemAfter = getTask(infDb, p23RemDisp.task.id);
            assert.equal(p23RemAfter.status, 'needs_human', 'P23-M01(A): corrupt remote task must NOT complete');
            assert.equal(p23RemAfter.error_code, 'CORRUPT_FILE_SET');
            assert.equal(Number(p23RemAfter.ci_round), 0, 'P23-M01(A): corrupt remote task must run 0 CI rounds');
            assert.equal(p23RemAfter.result_text, 'remote_done_preserved', 'P23-M01(A): remote output must be preserved');
            assert.deepEqual(inflightRelPaths, ['src/a.mjs']);
            assert.equal(inflightHeld.size, 0);
            cancelTask(infDb, p23RemDisp.task.id, 'cleanup_p23m01_a');

            // P23-M01 (B): Snapshot retry MUST check file_set_corrupt inside claimSnap TX (no exec_gen bump, no 2nd snapshot attempt)
            const p23SnapTask2 = createTask(infDb, { prompt: 'p23m01 snap fin corrupt', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
            infDb.prepare("UPDATE tasks SET status = 'finalizing', boot_id = 'boot_old', owner_pid = 999991, worktree_path = ?, exec_gen = 1 WHERE id = ?")
              .run(path.join(tmp, 'missing-wt-p23m01-2'), p23SnapTask2.id);
            await assert.rejects(
              () => resumeOrchestratedTask(infDb, p23SnapTask2.id, {
                cfg: infCfg,
                isAlive: async () => {
                  infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('   ', p23SnapTask2.id);
                  return false;
                },
              }),
              (err) => err?.code === 'CORRUPT_FILE_SET',
            );
            assert.equal(Number(getTask(infDb, p23SnapTask2.id).exec_gen), 1, 'P23-M01(B): exec_gen must NOT bump on corrupt snapshot retry');
            assert.equal(infDb.prepare("SELECT COUNT(*) AS n FROM steps WHERE task_id = ? AND kind = 'snapshot'").get(p23SnapTask2.id).n, 0);

            // P24-H01: Remote dispatch receipt MUST NOT drop external_id or trigger duplicate send when file_set drifts mid-dispatch!
            {
              const p24H1Run = await createOrchestratedRun(infDb, {
                prompt: 'p24h01 remote drift', member: 'dsh', projectDir: repo,
                fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
              });
              let sendCalls = 0;
              let pollCalls = 0;
              const p24H1Disp = await executeOrchestratedRun(infDb, p24H1Run, {
                cfg: infCfg,
                testExecutor: async (_a, opts) => {
                  if (!opts.externalId) {
                    sendCalls += 1;
                    // Drift A -> B BEFORE onExternalRef receipt arrives
                    infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p24H1Run.task.id);
                    opts.onExternalRef?.({ external_id: 'dsh_p24_h1_job1' });
                    return { ok: true, external_id: 'dsh_p24_h1_job1', pending_remote: true, text: 'running_remote' };
                  }
                  pollCalls += 1;
                  return { ok: true, external_id: opts.externalId, pending_remote: false, text: 'finished_job1' };
                },
              });
              assert.equal(sendCalls, 1);
              assert.equal(p24H1Disp.task.status, 'dispatched', 'P24-H01: accepted remote job must stay pollable dispatched');
              assert.equal(p24H1Disp.task.external_id, 'dsh_p24_h1_job1', 'P24-H01: external_id must NEVER be dropped on drift');
              assert.equal(Number(p24H1Disp.task.remote_active), 1);
              assert.equal(inflightHeld.has('src/a.mjs'), true, 'P24-H01: original lease A must stay held while remote is active');
              // Restoring A & resuming MUST poll existing job1 (sendCalls remains 1, NEVER 2!)
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/a.mjs"]]', p24H1Run.task.id);
              const p24H1Resumed = await resumeOrchestratedTask(infDb, p24H1Run.task.id, {
                cfg: infCfg,
                testExecutor: async (_a, opts) => {
                  if (!opts.externalId) { sendCalls += 1; return { ok: true, external_id: 'dup_job2', pending_remote: true, text: 'dup' }; }
                  pollCalls += 1;
                  return { ok: true, external_id: opts.externalId, pending_remote: false, text: 'finished_job1' };
                },
              });
              assert.equal(sendCalls, 1, 'P24-H01: restore+resume MUST NOT trigger duplicate remote send');
              assert.equal(pollCalls, 1);
              assert.equal(p24H1Resumed.status, 'completed');
              assert.equal(inflightHeld.size, 0);

              // Also verify post-onExternalRef drift -> reconciler polls & quarantines to needs_human while releasing A
              const p24H1b = await createOrchestratedRun(infDb, {
                prompt: 'p24h01b post-ref drift', member: 'dsh', projectDir: repo,
                fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
              });
              const p24H1bDisp = await executeOrchestratedRun(infDb, p24H1b, {
                cfg: infCfg,
                testExecutor: async (_a, opts) => {
                  opts.onExternalRef?.({ external_id: 'dsh_p24_h1b' });
                  infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p24H1b.task.id);
                  return { ok: true, external_id: 'dsh_p24_h1b', pending_remote: true, text: 'running' };
                },
              });
              assert.equal(p24H1bDisp.task.status, 'dispatched');
              let bPolls = 0;
              inflightRelPaths = [];
              await reconcileOnce(infDb, {
                pollRemote: true, dispatchQueued: false, cfg: infCfg,
                testExecutor: async (_a, opts) => {
                  bPolls += 1;
                  return { ok: true, external_id: opts.externalId, pending_remote: false, text: 'done_b' };
                },
              });
              assert.equal(bPolls, 1, 'P24-H01(b): reconciler must poll drifted dispatched job');
              assert.equal(getTask(infDb, p24H1b.task.id).status, 'needs_human');
              assert.equal(getTask(infDb, p24H1b.task.id).error_code, 'CORRUPT_FILE_SET');
              assert.deepEqual(inflightRelPaths, ['src/a.mjs']);
              assert.equal(inflightHeld.size, 0);
            }

            // P24-H02: Quarantined CORRUPT_FILE_SET task with session_id MUST refuse steerTask (0 engine calls)!
            {
              const p24H2 = createTask(infDb, { prompt: 'p24h02 steer corrupt', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
              infDb.prepare("UPDATE tasks SET status = 'ci_failed', session_id = 'sid_p24_h2', ci_round = 1 WHERE id = ?").run(p24H2.id);
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p24H2.id);
              await assert.rejects(() => resumeOrchestratedTask(infDb, p24H2.id, { cfg: infCfg }), (e) => e?.code === 'CORRUPT_FILE_SET');
              assert.equal(getTask(infDb, p24H2.id).status, 'needs_human');
              let steerCalls = 0;
              await assert.rejects(
                () => steerTask(infDb, p24H2.id, 'continue editing', infCfg, {
                  testExecutor: async () => { steerCalls += 1; return { ok: true, text: 'bad' }; },
                }),
                (e) => e?.code === 'CORRUPT_FILE_SET',
              );
              assert.equal(steerCalls, 0, 'P24-H02: steerTask on quarantined task must invoke 0 engine calls');
              cancelTask(infDb, p24H2.id, 'cleanup_p24h02');
            }

            // P24-M01: constraintPatch MUST NOT overwrite/clear file_set_sha256; stripped/empty digest MUST mark file_set_corrupt!
            {
              const p24M1 = createTask(infDb, { prompt: 'p24m01 digest immutability', member: 'claude', projectDir: repo, fileSets: [['src/a.mjs']] });
              await assert.rejects(
                () => executeTask(infDb, p24M1.id, {
                  cfg: infCfg,
                  constraintPatch: { file_set_sha256: null },
                  testExecutor: async () => ({ ok: true, text: 'no' }),
                }),
                (e) => e?.code === 'IMMUTABLE_CONSTRAINT_FIELD',
              );
              const origConst = kvGet(infDb, `constraints:${p24M1.id}`, null);
              infDb.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(JSON.stringify({ ...origConst, file_set_sha256: '' }), `constraints:${p24M1.id}`);
              assert.equal(getTask(infDb, p24M1.id).file_set_corrupt, true, 'P24-M01: empty digest must mark corrupt');
              assert.equal(listTasks(infDb, { limit: 20 }).find((x) => x.id === p24M1.id)?.file_set_corrupt, true);
              const stripped = { ...origConst };
              delete stripped.file_set_sha256;
              infDb.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(JSON.stringify(stripped), `constraints:${p24M1.id}`);
              assert.equal(getTask(infDb, p24M1.id).file_set_corrupt, true, 'P24-M01: missing digest must mark corrupt');
              cancelTask(infDb, p24M1.id, 'cleanup_p24m01');
            }

            // P24-M02: Near-256KiB valid file_set_json (2048 paths) MUST fit lease path binding & survive HTTP 503 compensation retry!
            {
              const pad = 'a'.repeat(112);
              const paths2048 = Array.from({ length: 2047 }, (_, i) => `src/${pad}_${String(i).padStart(4, '0')}.mjs`);
              const rawLen = Buffer.byteLength(JSON.stringify([paths2048]), 'utf8');
              assert.ok(rawLen > 262000 && rawLen <= 262144, `Expected near-256KiB file_set_json, got ${rawLen}`);
              const bigRun = await createOrchestratedRun(infDb, {
                prompt: 'p24m02 near 256k lease', member: 'claude', projectDir: repo,
                fileSets: [paths2048], useWorktree: false, cfg: infCfg,
              });
              inflightFailRelease = true;
              inflightRelPaths = [];
              const bigRes = await executeOrchestratedRun(infDb, bigRun, {
                cfg: infCfg,
                testExecutor: async () => ({ ok: true, text: 'done_2048' }),
              });
              assert.equal(bigRes.task.status, 'completed', 'P24-M02: near-256KiB task must complete without KV_PAYLOAD_TOO_LARGE');
              const bigLeaseRec = kvGet(infDb, `mail_lease:${bigRun.task.id}`, null);
              assert.equal(bigLeaseRec?.pending_release, true, 'P24-M02: failed compensation release must persist pending_release');
              assert.ok(kvGet(infDb, `mail_lease_paths:${bigLeaseRec.lease_id}`, null)?.paths?.length === 2047, 'P24-M02: immutable binding must hold all 2047 paths');
              assert.equal(inflightHeld.size, 2047);
              inflightFailRelease = false;
              inflightRelPaths = [];
              await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
              assert.equal(inflightHeld.size, 0, 'P24-M02: reconciler must release all 2048 paths');
              assert.equal(kvGet(infDb, `mail_lease:${bigRun.task.id}`, null), null);
              assert.equal(kvGet(infDb, `mail_lease_paths:${bigLeaseRec.lease_id}`, null), null);
            }

            // P24-M03: Conflicting pathsOverride MUST NOT bypass immutable lease binding A!
            {
              const p24M3 = await createOrchestratedRun(infDb, {
                prompt: 'p24m03 override precedence', member: 'dsh', projectDir: repo,
                fileSets: [['src/a.mjs']], useWorktree: false, cfg: infCfg,
              });
              const p24M3Disp = await executeOrchestratedRun(infDb, p24M3, {
                cfg: infCfg,
                testExecutor: async (_a, opts) => {
                  opts.onExternalRef?.({ external_id: 'dsh_p24_m3' });
                  return { ok: true, external_id: 'dsh_p24_m3', pending_remote: true, text: 'running' };
                },
              });
              const m3Lease = kvGet(infDb, `mail_lease:${p24M3Disp.task.id}`, null);
              cancelTask(infDb, p24M3Disp.task.id, 'cancel_p24m03');
              inflightRelPaths = [];
              const badOv = await releasePersistedTaskMailLease(infDb, p24M3Disp.task.id, infCfg, {
                expectedLeaseId: m3Lease.lease_id,
                pathsOverride: ['src/b.mjs'],
              });
              assert.equal(badOv.ok, false, 'P24-M03: conflicting pathsOverride must be rejected');
              assert.equal(badOv.reason, 'lease_path_override_mismatch');
              assert.equal(inflightRelPaths.length, 0, 'P24-M03: must send 0 wrong-path release RPCs');
              assert.ok(kvGet(infDb, `mail_lease:${p24M3Disp.task.id}`, null), 'P24-M03: lease KV must remain intact');
              assert.ok(kvGet(infDb, `mail_lease_paths:${m3Lease.lease_id}`, null), 'P24-M03: binding must remain intact');
              await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
              assert.deepEqual(inflightRelPaths, ['src/a.mjs']);
              assert.equal(inflightHeld.size, 0);
            }

            // P24-M04: Successful renewal of legacy unbound lease MUST backfill mail_lease_paths:<leaseId> atomically!
            {
              const p24M4 = createTask(infDb, { prompt: 'p24m04 legacy renew backfill', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
              infDb.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_p24_m4', remote_active = 1 WHERE id = ?").run(p24M4.id);
              infDb.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
                `mail_lease:${p24M4.id}`,
                JSON.stringify({ lease_id: 'l_p24_m4_legacy', projectDir: repo, agentName: 'CollabHub-p24-m4', ttl_seconds: 1800, acquired_at: oldTs, renewed_at: oldTs }),
                oldTs,
              );
              assert.equal(kvGet(infDb, 'mail_lease_paths:l_p24_m4_legacy', null), null);
              const m4Ren = await renewPersistedTaskMailLease(infDb, p24M4.id, infCfg, { force: true });
              assert.equal(m4Ren.renewed, true);
              assert.deepEqual(kvGet(infDb, 'mail_lease_paths:l_p24_m4_legacy', null)?.paths, ['src/a.mjs'], 'P24-M04: successful renew must backfill immutable binding');
              infDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/b.mjs"]]', p24M4.id);
              cancelTask(infDb, p24M4.id, 'cancel_p24m04');
              inflightRelPaths = [];
              await reconcileOnce(infDb, { pollRemote: false, dispatchQueued: false, cfg: infCfg });
              assert.deepEqual(inflightRelPaths, ['src/a.mjs'], 'P24-M04: cancel+reconcile must release original A via backfilled binding');
              assert.equal(inflightHeld.size, 0);
              assert.equal(kvGet(infDb, `mail_lease:${p24M4.id}`, null), null);
              assert.equal(kvGet(infDb, 'mail_lease_paths:l_p24_m4_legacy', null), null);
            }
          } finally {
            infDb.close();
            inflightSrv.close();
          }
        }

        // P22-M02: Explicit raw-byte BOM matrix (0..4 BOMs) across JSON and SSE acquire + release
        {
          let bomMode = { count: 0, sse: false };
          const bomSrv = http.createServer((req, res) => {
            let b = '';
            req.on('data', (c) => { b += c; });
            req.on('end', () => {
              const msg = JSON.parse(b || '{}');
              const tn = msg.params?.name;
              const isTool = tn === 'file_reservation_paths' || tn === 'release_file_reservations';
              const resObj = tn === 'file_reservation_paths'
                ? { content: [{ type: 'text', text: JSON.stringify({ granted: [{ path_pattern: 'src/a.mjs', exclusive: true }], conflicts: [] }) }] }
                : tn === 'release_file_reservations'
                  ? { content: [{ type: 'text', text: '{"released":1}' }] }
                  : (msg.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } } : { content: [{ type: 'text', text: '{"ok":true}' }] });
              const wire = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: resObj });
              if (!isTool) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'bom_sid' });
                res.end(wire);
                return;
              }
              const boms = Buffer.concat(Array.from({ length: bomMode.count }, () => Buffer.from([0xef, 0xbb, 0xbf])));
              if (bomMode.sse) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': 'bom_sid' });
                res.end(Buffer.concat([boms, Buffer.from(`event: message\ndata: ${wire}\n\n`, 'utf8')]));
              } else {
                res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'bom_sid' });
                res.end(Buffer.concat([boms, Buffer.from(wire, 'utf8')]));
              }
            });
          });
          await new Promise((r) => bomSrv.listen(0, '127.0.0.1', r));
          try {
            const bomCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${bomSrv.address().port}` });
            for (const sse of [false, true]) {
              for (const count of [0, 1, 2, 3, 4]) {
                bomMode = { count, sse };
                const expectOk = count <= 1;
                const acq = await acquireMailFileLease(bomCfg, { projectDir: repo, paths: ['src/a.mjs'], agentName: `Bom_${sse}_${count}` });
                assert.equal(acq.ok, expectOk, `P22-M02: acquire bom=${count} sse=${sse} expected ok=${expectOk}`);
                const rel = await releaseMailFileLease(bomCfg, { projectDir: repo, paths: ['src/a.mjs'], agentName: `Bom_${sse}_${count}` });
                assert.equal(rel.ok, expectOk, `P22-M02: release bom=${count} sse=${sse} expected ok=${expectOk}`);
              }
            }
          } finally {
            bomSrv.close();
          }
        }

        // P21-H02 renew: corrupted persisted file_set ([["src/a.mjs",""]] or null) MUST NOT renew subset or refresh renewed_at!
        for (const badRenewJson of ['[["src/a.mjs",""]]', '[["src/a.mjs",null]]', '[[]]', '["src/a.mjs"]']) {
          const badRenTask = createTask(db, { prompt: `p21h02 bad renew ${badRenewJson}`, member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
          const oldRenewedAt = new Date(Date.now() - 1200_000).toISOString();
          db.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_p21_badren', remote_active = 1, file_set_json = ? WHERE id = ?").run(badRenewJson, badRenTask.id);
          db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            `mail_lease:${badRenTask.id}`,
            JSON.stringify({ lease_id: 'l_p21_badren', projectDir: repo, agentName: 'CollabHub-p21-badren', ttl_seconds: 1800, acquired_at: oldRenewedAt, renewed_at: oldRenewedAt }),
            oldRenewedAt,
          );
          const renOut = await renewPersistedTaskMailLease(db, badRenTask.id, p11Cfg, { force: true });
          assert.equal(renOut.renewed, false, `P21-H02: renew must reject ${badRenewJson}`);
          assert.equal(renOut.ok, false);
          assert.equal(kvGet(db, `mail_lease:${badRenTask.id}`, null)?.renewed_at, oldRenewedAt, 'P21-H02: invalid renew must NOT refresh renewed_at');
          db.prepare('DELETE FROM kv WHERE key = ?').run(`mail_lease:${badRenTask.id}`);
          cancelTask(db, badRenTask.id, 'cleanup_p21h02_ren');
        }

        // P21-H02 pending_release: when persisted file_set becomes [[]] or truncated object, reconciler MUST send 0 release RPCs AND retain BOTH mail_lease & mail_lease_orphan KV records!
        for (const badPendingJson of ['[[]]', JSON.stringify({ _truncated: true, preview: '[' })]) {
          const pendDb = openDb(':memory:');
          try {
            pendDb.prepare("UPDATE agents SET status = 'online' WHERE id IN ('dsh', 'claude')").run();
            const pendTask = createTask(pendDb, { prompt: `p21h02 pending ${badPendingJson}`, member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
            p11Held.set('src/a.mjs', 'CollabHub-p21-pend');
            pendDb.prepare("UPDATE tasks SET status = 'completed', remote_active = 0, file_set_json = ? WHERE id = ?").run(badPendingJson, pendTask.id);
            const tsNow = new Date().toISOString();
            pendDb.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
              `mail_lease:${pendTask.id}`,
              JSON.stringify({ lease_id: 'l_p21_pend', projectDir: repo, agentName: 'CollabHub-p21-pend', ttl_seconds: 1800, acquired_at: tsNow, renewed_at: tsNow, pending_release: true }),
              tsNow,
            );
            pendDb.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
              `mail_lease_orphan:${pendTask.id}:l_p21_orph`,
              JSON.stringify({ lease_id: 'l_p21_orph', projectDir: repo, agentName: 'CollabHub-p21-pend', ttl_seconds: 1800, acquired_at: tsNow, renewed_at: tsNow, pending_release: true }),
              tsNow,
            );
            p11RelCalls = 0;
            await reconcileOnce(pendDb, { pollRemote: false, dispatchQueued: false, cfg: p11Cfg });
            assert.equal(p11RelCalls, 0, `P21-H02: unrecoverable ${badPendingJson} must not send blind release`);
            const kept = kvGet(pendDb, `mail_lease:${pendTask.id}`, null);
            assert.ok(kept, `P21-H02: unrecoverable ${badPendingJson} must NOT delete pending_release KV`);
            assert.equal(kept.pending_release, true);
            const keptOrph = kvGet(pendDb, `mail_lease_orphan:${pendTask.id}:l_p21_orph`, null);
            assert.ok(keptOrph, `P21-H02: unrecoverable ${badPendingJson} must NOT delete orphan pending_release KV`);
            assert.equal(keptOrph.pending_release, true);
            // Restoring valid file_set_json allows reconciler to confirm release and delete both KVs
            pendDb.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run('[["src/a.mjs"]]', pendTask.id);
            await reconcileOnce(pendDb, { pollRemote: false, dispatchQueued: false, cfg: p11Cfg });
            assert.equal(p11RelCalls, 2);
            assert.equal(kvGet(pendDb, `mail_lease:${pendTask.id}`, null), null);
            assert.equal(kvGet(pendDb, `mail_lease_orphan:${pendTask.id}:l_p21_orph`, null), null);
            assert.equal(p11Held.size, 0);
          } finally {
            pendDb.close();
          }
        }

        for (const failRelMode of [
          'fail', 'structured_ok_false', 'text_ok_false', 'primitive_result',
          'top_released_false', 'top_success_false', 'top_status_failed',
          'empty_result_obj', 'content_null_item', 'content_non_string_text',
          'resource_missing_body_plus_ok_text', 'resource_text_false_plus_ok_text',
          'image_with_bogus_text_ok', 'structured_only_missing_content', 'unsupported_audio_plus_ok_text',
          'sse_ok_plus_cr_conflict', 'sse_unterminated_ok', 'sse_bare_json_release',
          'release_single_array_ok', 'release_split_array_ok', 'release_split_literal_array_ok',
          'release_split_fail_plus_empty_with_struct', 'release_split_formfeed_ok', 'release_split_nbsp_ok',
          'outer_json_formfeed_release', 'outer_json_nbsp_release', 'sse_outer_formfeed_release', 'sse_outer_nbsp_release',
          'bom2_json_release', 'sse_bom2_release', 'sse_bom3_release',
          'dup_ct_release_ok', 'bogus_ct_release_ok', 'ct_eq_space_release_ok',
        ]) {
          p11AcqMode = 'matched_result_null';
          p11RelMode = failRelMode;
          const failCompRun = await runOrchestratedTask(db, {
            prompt: `p11m01 comp release ${failRelMode}`, member: 'claude', projectDir: repo,
            fileSets: [['src/a.mjs'], ['src/b.mjs']], useWorktree: false, execute: true, cfg: p11Cfg,
            testExecutor: async () => ({ ok: true, text: 'no' }),
          });
          assert.equal(p11Held.size, 2, `P13-M02 (${failRelMode}): server leases remain held while release fails`);
          for (const t of failCompRun.tasks) {
            assert.equal(kvGet(db, `mail_lease:${t.id}`, null)?.pending_release, true, `P13-M02 (${failRelMode}): failed compensation release must persist pending_release=true`);
          }
          // Reconcile while release is STILL returning this invalid shape MUST retain pending_release=true!
          await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: p11Cfg });
          assert.equal(p11Held.size, 2, `P13-M02 (${failRelMode}): reconcileOnce must NOT drop lease on invalid release payload`);
          for (const t of failCompRun.tasks) {
            assert.equal(kvGet(db, `mail_lease:${t.id}`, null)?.pending_release, true, `P13-M02 (${failRelMode}): reconcileOnce must preserve pending_release=true`);
          }
          p11AcqMode = 'ok';
          p11RelMode = failRelMode === 'empty_result_obj'
            ? 'ok_real_mail_shape'
            : failRelMode === 'top_released_false'
              ? 'ok_count_zero'
              : failRelMode === 'dup_ct_release_ok'
                ? 'ok_quoted_semicolon_ct'
                : failRelMode === 'ct_eq_space_release_ok'
                  ? 'ok_empty_param_ct'
                  : failRelMode === 'release_split_formfeed_ok'
                    ? 'ok_split_tab'
                    : failRelMode === 'outer_json_formfeed_release'
                      ? 'ok_outer_json_tab'
                      : failRelMode === 'sse_outer_formfeed_release'
                        ? 'ok_outer_sse_tab'
                        : failRelMode === 'bom2_json_release'
                          ? 'ok_bom1_json'
                          : failRelMode === 'sse_bom2_release'
                            ? 'ok_bom1_sse'
                            : 'ok';
          await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: p11Cfg });
          if (p11RelMode === 'ok_count_zero') {
            p11Held.clear();
          }
          assert.equal(p11Held.size, 0, `P13-M02 (${failRelMode}): reconcileOnce must clear persisted pending_release after recovery`);
          for (const t of failCompRun.tasks) {
            assert.equal(kvGet(db, `mail_lease:${t.id}`, null), null, `P13-M02 (${failRelMode}): valid recovery must delete pending_release KV`);
            p11RelMode = 'ok_real_mail_shape';
            const ret = await resumeOrchestratedTask(db, t.id, { cfg: p11Cfg, testExecutor: async () => ({ ok: true, text: 'recovered' }) });
            assert.equal(ret.status, 'completed', `P13-M02 (${failRelMode}): retry after reconcile recovery must complete`);
          }
        }

        // Late renewal getting uncertain_grant=true (empty200, matched_result_null, malformed RPC errors incl. HTTP 409/429): completed task MUST compensate-release!
        for (const lateMode of [
          'empty200', 'matched_result_null', 'both_result_null_and_error', 'http503_string_error',
          'http409_result_null_and_error', 'http429_result_null_and_error',
          'sse_lf_err_plus_cr_grant', 'redirect_303_dead', 'redirect_307_dead',
          'redirect_303_rpc_error', 'redirect_307_rpc_error',
          'contradict_text_grant_then_conflict', 'contradict_struct_grant_text_conflict',
          'contradict_text_deny_then_grant', 'contradict_struct_deny_text_grant',
          'split_joined_hides_conflict', 'exclusive_false_grant', 'non_string_path_pattern',
          'iserror_with_inconsistent_granted', 'sse_bare_json',
          'split_nested_detail_grant', 'split_key_nested_detail_grant',
          'split_inner_deny_with_struct', 'split_inner_grant_no_struct',
          'grant_missing_path_field', 'grant_whitespace_path', 'grant_valid_plus_empty_obj',
          'grant_norm_whitespace_path', 'grant_norm_dotdot_whitespace',
          'grant_leading_ws_seg', 'grant_trailing_ws_seg', 'grant_dotdot_leading_ws_seg',
          'invalid_mcp_null_with_conflict', 'invalid_mcp_split_conflict_null', 'non_array_content_conflict',
          'missing_type_split_conflict',
          'deep_10k_nested_deny', 'grant_collapsed_ws_dotdot', 'grant_relative_drive_colon',
          'prose_prefix_missing_type_split_conflict', 'split_formfeed_grant', 'split_nbsp_grant',
          'top_granted_nested_conflict', 'top_granted_10k_nested_deny', 'top_granted_16385_empty_arrays',
          'outer_json_formfeed_grant', 'outer_json_nbsp_grant', 'outer_sse_formfeed_grant', 'outer_sse_nbsp_grant',
          'bom2_json_grant', 'bom3_json_grant', 'bom2_sse_grant', 'bom3_sse_grant',
          'dup_ct_sse_plus_problem_json', 'bogus_plus_json_ct',
          'ct_space_before_eq', 'ct_space_after_eq', 'ct_space_both_eq',
        ]) {
          const p11RenDone = createTask(db, { prompt: `p11m01 late renew done ${lateMode}`, member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
          db.prepare("UPDATE tasks SET status = 'completed', remote_active = 0 WHERE id = ?").run(p11RenDone.id);
          db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
            `mail_lease:${p11RenDone.id}`,
            JSON.stringify({ lease_id: `l_p11_done_${lateMode}`, projectDir: repo, agentName: `CollabHub-p11-done-${lateMode}`, ttl_seconds: 1800, acquired_at: new Date(Date.now() - 1200_000).toISOString(), renewed_at: new Date(Date.now() - 1200_000).toISOString() }),
            new Date().toISOString(),
          );
          p11AcqMode = lateMode;
          p11RelMode = 'ok';
          p11RelCalls = 0;
          const renDoneOut = await renewPersistedTaskMailLease(db, p11RenDone.id, p11Cfg, { force: true });
          assert.equal(renDoneOut.compensated, true, `P12-M01 (${lateMode}): late uncertain_grant renewal on completed task must compensate-release`);
          assert.equal(p11RelCalls, 1);
          assert.equal(p11Held.size, 0);
        }

        const p11RenActive = createTask(db, { prompt: 'p11m01 active renew', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']] });
        db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'REMOTE_NEEDS_HUMAN', external_id = 'dsh_p11_act', remote_active = 1 WHERE id = ?").run(p11RenActive.id);
        p11Held.set('src/a.mjs', 'CollabHub-p11-act');
        db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          `mail_lease:${p11RenActive.id}`,
          JSON.stringify({ lease_id: 'l_p11_act', projectDir: repo, agentName: 'CollabHub-p11-act', ttl_seconds: 1800, acquired_at: new Date(Date.now() - 1200_000).toISOString(), renewed_at: new Date(Date.now() - 1200_000).toISOString() }),
          new Date().toISOString(),
        );
        p11RelCalls = 0;
        const renActOut = await renewPersistedTaskMailLease(db, p11RenActive.id, p11Cfg, { force: true });
        assert.equal(renActOut.preserved_for_active_phase, true, 'P11-M01: uncertain_grant renewal on active REMOTE_NEEDS_HUMAN must preserve existing lease');
        assert.equal(p11RelCalls, 0);
        assert.equal(p11Held.get('src/a.mjs'), 'CollabHub-p11-act');
        cancelTask(db, p11RenActive.id, 'cleanup_p11m01_act');
      } finally {
        p11MailSrv.close();
      }

      // M7-03: Active dispatched task with NO prior persisted lease gets partial grant -> MUST compensate-release granted path!
      const m703Task = createTask(db, { prompt: 'm703 partial grant', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']] });
      db.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_m703', remote_active = 1, exec_gen = 1 WHERE id = ?").run(m703Task.id);
      h702Held.set('src/b.mjs', 'OtherOwner-B');
      const m703Res = await resumeOrchestratedTask(db, m703Task.id, { cfg: exclCfg });
      assert.equal(m703Res.status, 'dispatched');
      assert.equal(m703Res.lease_acquired, false);
      assert.equal(m703Res.lease_preserved, false);
      assert.equal(h702Held.has('src/a.mjs'), false, 'M7-03: partial grant on newly generated agentName MUST be released');
      assert.equal(h702Held.get('src/b.mjs'), 'OtherOwner-B');
      h702Held.delete('src/b.mjs');
      cancelTask(db, m703Task.id, 'cleanup_m703');

      // M7-03b: Active remote task with NO prior lease gets FULL grant, then KV persist fails -> MUST compensate-release newly acquired lease!
      const m703bTask = createTask(db, { prompt: 'm703b persist fail', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']] });
      db.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_m703b', remote_active = 1, exec_gen = 1 WHERE id = ?").run(m703bTask.id);
      db.exec(`CREATE TEMP TRIGGER trg_block_m703b_kv BEFORE INSERT ON kv WHEN NEW.key = 'mail_lease:${m703bTask.id}' BEGIN SELECT RAISE(ABORT, 'simulated kv failure'); END;`);
      try {
        const m703bRes = await resumeOrchestratedTask(db, m703bTask.id, { cfg: exclCfg });
        assert.equal(m703bRes.status, 'failed');
        assert.equal(Number(m703bRes.remote_active), 1);
        assert.equal(h702Held.size, 0, 'M7-03b: full grant whose KV persistence failed MUST be released in finally');
        assert.equal(kvGet(db, `mail_lease:${m703bTask.id}`, null), null);
      } finally {
        db.exec('DROP TRIGGER IF EXISTS trg_block_m703b_kv');
        cancelTask(db, m703bTask.id, 'cleanup_m703b');
      }
    } finally {
      h702Srv.close();
    }

    // M7-02: Late renewal RPC resolving AFTER task completed & released lease MUST compensate-release on Mail server!
    const m702Held = new Map();
    let hitLateRenew;
    const lateRenewReached = new Promise((r) => { hitLateRenew = r; });
    let releaseLateRenew;
    const lateRenewGate = new Promise((r) => { releaseLateRenew = r; });
    let m702AcqCalls = 0;
    const m702Srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', async () => {
        const msg = JSON.parse(b || '{}');
        let payload = { ok: true };
        if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') {
          m702AcqCalls += 1;
          if (m702AcqCalls === 2) {
            hitLateRenew();
            await lateRenewGate;
          }
          const ps = msg.params.arguments.paths || [];
          const ag = msg.params.arguments.agent_name;
          for (const p of ps) m702Held.set(p, ag);
          payload = { granted: ps, conflicts: [] };
        } else if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations') {
          const ag = msg.params.arguments.agent_name;
          for (const p of (msg.params.arguments.paths || [])) {
            if (m702Held.get(p) === ag) m702Held.delete(p);
          }
          payload = { ok: true };
        }
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'm702_sid' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => m702Srv.listen(0, '127.0.0.1', r));
    try {
      const m702Cfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${m702Srv.address().port}` });
      const m702Run = await createOrchestratedRun(db, {
        prompt: 'm702 late renew', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']], useWorktree: false, cfg: m702Cfg,
      });
      const m702Disp = await executeOrchestratedRun(db, m702Run, {
        cfg: m702Cfg,
        testExecutor: async (_a, opts) => {
          opts.onExternalRef?.({ external_id: 'dsh_m702_1' });
          return { ok: true, external_id: 'dsh_m702_1', pending_remote: true, text: 'dispatched' };
        },
      });
      const m702Lease = kvGet(db, `mail_lease:${m702Disp.task.id}`, null);
      db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
        JSON.stringify({ ...m702Lease, renewed_at: new Date(Date.now() - 1900 * 1000).toISOString() }),
        `mail_lease:${m702Disp.task.id}`,
      );
      const renewPromise = reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: m702Cfg });
      await lateRenewReached;
      // Concurrently complete remote task and release its lease
      const finM702 = await finalizeDispatchedRemoteTask(db, m702Disp.task.id, { ok: true, external_id: 'dsh_m702_1', pending_remote: false, text: 'done' }, { cfg: m702Cfg });
      assert.equal(finM702.task.status, 'completed');
      assert.equal(kvGet(db, `mail_lease:${m702Disp.task.id}`, null), null);
      releaseLateRenew();
      await renewPromise;
      assert.equal(m702Held.size, 0, 'M7-02: late renewal RPC completing after task completion MUST compensate-release on Mail server');
      assert.equal(kvGet(db, `mail_lease:${m702Disp.task.id}`, null), null);

      // M7-02b + M7-02c: Late renewal during running local CI preserves lease; late partial/rotated renewal after completion compensates & retries via mail_lease_orphan!
      let hitCiBody;
      const ciBodyReached = new Promise((r) => { hitCiBody = r; });
      let releaseCiBody;
      const ciBodyGate = new Promise((r) => { releaseCiBody = r; });
      let lateMode = 'ok';
      let lateFailRel = false;
      let lateHit;
      let lateHitPromise = new Promise((r) => { lateHit = r; });
      let lateGo;
      let lateGoPromise = new Promise((r) => { lateGo = r; });
      const lateHeld = new Map();
      const lateSrv = http.createServer((req, res) => {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', async () => {
          const msg = JSON.parse(b || '{}');
          let payload = { ok: true };
          if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') {
            const ps = msg.params.arguments.paths || [];
            const ag = msg.params.arguments.agent_name;
            if (lateMode !== 'normal') {
              lateHit();
              await lateGoPromise;
            }
            if (lateMode === 'partial') {
              lateHeld.set(ps[0], ag);
              payload = { granted: [ps[0]], conflicts: ps.slice(1) };
            } else {
              for (const p of ps) lateHeld.set(p, ag);
              payload = { granted: ps, conflicts: [] };
            }
          } else if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations') {
            if (lateFailRel) {
              res.writeHead(500);
              res.end('fail');
              return;
            }
            const ag = msg.params.arguments.agent_name;
            for (const p of (msg.params.arguments.paths || [])) {
              if (lateHeld.get(p) === ag) lateHeld.delete(p);
            }
            payload = { ok: true };
          }
          const result = msg.method === 'initialize'
            ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
            : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
          res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'late_sid' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        });
      });
      await new Promise((r) => lateSrv.listen(0, '127.0.0.1', r));
      try {
        const lateCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${lateSrv.address().port}` });
        lateMode = 'normal';
        const ciTaskRun = await createOrchestratedRun(db, {
          prompt: 'm702b ci holds lease', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']], useWorktree: false, cfg: lateCfg,
        });
        const ciTaskDisp = await executeOrchestratedRun(db, ciTaskRun, {
          cfg: lateCfg,
          testExecutor: async (_a, opts) => {
            opts.onExternalRef?.({ external_id: 'dsh_late_ci' });
            return { ok: true, external_id: 'dsh_late_ci', pending_remote: true, text: 'dispatched' };
          },
        });
        const lRec = kvGet(db, `mail_lease:${ciTaskDisp.task.id}`, null);
        db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
          JSON.stringify({ ...lRec, renewed_at: new Date(Date.now() - 1900 * 1000).toISOString() }),
          `mail_lease:${ciTaskDisp.task.id}`,
        );
        lateMode = 'ok';
        const renewCiP = reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: lateCfg });
        await lateHitPromise;
        // Remote finishes and enters local CI (running, remote_active=0)
        const finCiP = finalizeDispatchedRemoteTask(db, ciTaskDisp.task.id, { ok: true, external_id: 'dsh_late_ci', pending_remote: false, text: 'done' }, {
          cfg: lateCfg,
          ciRunner: async () => { hitCiBody(); await ciBodyGate; return { ok: true, code: 0 }; },
        });
        await ciBodyReached;
        // Release paused renewal while local CI is actively running -> lease MUST stay held!
        lateGo();
        await renewCiP;
        assert.equal(lateHeld.size, 2, 'M7-02b: late renewal MUST NOT release lease while local CI is still running');
        assert.ok(kvGet(db, `mail_lease:${ciTaskDisp.task.id}`, null), 'M7-02b: lease KV must remain while local CI is running');
        releaseCiBody();
        await finCiP;
        assert.equal(lateHeld.size, 0, 'M7-02b: lease must release normally after local CI finishes');

        // M7-02c: Late partial-grant renewal after task completed MUST compensate-release granted path, and rotated-gen release failure persists under mail_lease_orphan!
        lateMode = 'normal';
        const pTaskRun = await createOrchestratedRun(db, {
          prompt: 'm702c partial late renew', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']], useWorktree: false, cfg: lateCfg,
        });
        const pTaskDisp = await executeOrchestratedRun(db, pTaskRun, {
          cfg: lateCfg,
          testExecutor: async (_a, opts) => {
            opts.onExternalRef?.({ external_id: 'dsh_late_part' });
            return { ok: true, external_id: 'dsh_late_part', pending_remote: true, text: 'dispatched' };
          },
        });
        const pRec = kvGet(db, `mail_lease:${pTaskDisp.task.id}`, null);
        db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
          JSON.stringify({ ...pRec, renewed_at: new Date(Date.now() - 1900 * 1000).toISOString() }),
          `mail_lease:${pTaskDisp.task.id}`,
        );
        lateHitPromise = new Promise((r) => { lateHit = r; });
        lateGoPromise = new Promise((r) => { lateGo = r; });
        lateMode = 'partial';
        const partRenewP = reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: lateCfg });
        await lateHitPromise;
        await finalizeDispatchedRemoteTask(db, pTaskDisp.task.id, { ok: true, external_id: 'dsh_late_part', pending_remote: false, text: 'done' }, { cfg: lateCfg });
        // Simulate newer lease existing in KV while compensation release fails -> must save under mail_lease_orphan without clobbering newer KV!
        db.prepare('INSERT OR REPLACE INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)').run(
          `mail_lease:${pTaskDisp.task.id}`,
          JSON.stringify({ lease_id: 'new_gen_lease', projectDir: repo, agentName: 'NewGenAgent', ttl_seconds: 1800, acquired_at: new Date().toISOString(), renewed_at: new Date().toISOString() }),
          new Date().toISOString(),
        );
        lateFailRel = true;
        lateGo();
        await partRenewP;
        assert.equal(kvGet(db, `mail_lease:${pTaskDisp.task.id}`, null)?.lease_id, 'new_gen_lease', 'M7-02c: stale compensation must NOT clobber newer lease_id');
        assert.ok(kvGet(db, `mail_lease_orphan:${pTaskDisp.task.id}:${pRec.lease_id}`, null), 'M7-02c: failed stale compensation must persist under mail_lease_orphan');
        // Once Mail release recovers, reconciler clears the orphan key and releases the partial grant!
        lateFailRel = false;
        db.prepare('DELETE FROM kv WHERE key = ?').run(`mail_lease:${pTaskDisp.task.id}`);
        await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: lateCfg });
        assert.equal(lateHeld.size, 0, 'M7-02c: reconciler must retry and release mail_lease_orphan partial grant');
        assert.equal(kvGet(db, `mail_lease_orphan:${pTaskDisp.task.id}:${pRec.lease_id}`, null), null);

        // M7-02d: Active remote tasks in needs_human (REMOTE_NEEDS_HUMAN) or failed (BATON_TIMEOUT) hitting partial renewal MUST NOT be prematurely released!
        for (const [label, errCode, expectedStatus] of [['needs_human', 'REMOTE_NEEDS_HUMAN', 'needs_human'], ['baton_timeout', 'BATON_TIMEOUT', 'failed']]) {
          lateMode = 'normal';
          const actRun = await createOrchestratedRun(db, {
            prompt: `m702d ${label}`, member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs', 'src/b.mjs']], useWorktree: false, cfg: lateCfg,
          });
          const actRes = await executeOrchestratedRun(db, actRun, {
            cfg: lateCfg,
            testExecutor: async (_a, opts) => {
              opts.onExternalRef?.({ external_id: `dsh_m702d_${label}` });
              const e = new Error(label);
              e.code = errCode;
              throw e;
            },
          });
          assert.equal(actRes.task.status, expectedStatus);
          assert.equal(Number(actRes.task.remote_active), 1);
          assert.equal(lateHeld.size, 2);
          const aRec = kvGet(db, `mail_lease:${actRes.task.id}`, null);
          db.prepare('UPDATE kv SET value_json = ? WHERE key = ?').run(
            JSON.stringify({ ...aRec, renewed_at: new Date(Date.now() - 1900 * 1000).toISOString() }),
            `mail_lease:${actRes.task.id}`,
          );
          lateHitPromise = new Promise((r) => { lateHit = r; });
          lateGoPromise = new Promise((r) => { lateGo = r; });
          lateMode = 'partial';
          const actRenewP = reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: lateCfg });
          await lateHitPromise;
          lateGo();
          await actRenewP;
          assert.equal(lateHeld.size, 2, `M7-02d: partial renewal on active remote ${label} MUST NOT release its paths`);
          assert.equal(kvGet(db, `mail_lease:${actRes.task.id}`, null)?.lease_id, aRec.lease_id, `M7-02d: lease KV must remain intact for active remote ${label}`);
          cancelTask(db, actRes.task.id, `cleanup_m702d_${label}`);
          await reconcileOnce(db, { pollRemote: false, dispatchQueued: false, cfg: lateCfg });
          assert.equal(lateHeld.size, 0);
        }
      } finally {
        lateGo?.();
        releaseCiBody?.();
        lateSrv.close();
      }
    } finally {
      releaseLateRenew?.();
      m702Srv.close();
    }

    // attachTaskWorktree MUST refuse attaching worktree metadata to a cancelled task
    const cancelledWtTask = createTask(db, { prompt: 'cancelled wt fence', member: 'claude', projectDir: repo });
    cancelTask(db, cancelledWtTask.id, 'cancelled_before_wt');
    assert.throws(
      () => attachTaskWorktree(db, cancelledWtTask.id, { worktreePath: '/tmp/wt', branchName: 'collab/claude/x', baseRef: 'main' }),
      (e) => e.code === 'TASK_OWNERSHIP_LOST',
    );
    assert.equal(getTask(db, cancelledWtTask.id).worktree_path, null);

    // H-01e: Claim-First serializes concurrent resume across slow lease acquisition (zero dual-lease race!), AND stale snapshot across async isAlive rejects with TASK_STATE_CONFLICT
    const staleResRun = await createOrchestratedRun(db, {
      prompt: 'stale lease resume', member: 'dsh', projectDir: repo, fileSets: [['src/a.mjs']], useWorktree: false, cfg,
    });
    const staleDisp = await executeOrchestratedRun(db, staleResRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        opts.onExternalRef?.({ external_id: 'dsh_stale_1' });
        return { ok: true, external_id: 'dsh_stale_1', pending_remote: true, text: 'gen 1' };
      },
    });
    let releaseSlowMail;
    const slowMailGate = new Promise((r) => { releaseSlowMail = r; });
    const slowSrv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', async () => {
        const msg = JSON.parse(b || '{}');
        if (msg.method === 'tools/call' && msg.params?.name === 'file_reservation_paths') await slowMailGate;
        const payload = msg.params?.name === 'file_reservation_paths'
          ? { granted: msg.params.arguments.paths, conflicts: [] }
          : { ok: true };
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'slow_sid' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));
    try {
      const slowCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${slowSrv.address().port}` });
      const reqA = resumeOrchestratedTask(db, staleDisp.task.id, {
        cfg: slowCfg,
        testExecutor: async () => ({ ok: true, external_id: 'dsh_stale_1', pending_remote: true, text: 'A claimed first' }),
      });
      await new Promise((r) => setTimeout(r, 40));
      // Claim-First: Request A already owns the task in SQLite BEFORE awaiting mail lease, so concurrent Request B immediately gets TASK_ALREADY_RUNNING!
      await assert.rejects(
        () => resumeOrchestratedTask(db, staleDisp.task.id, {
          cfg,
          verifyCmd: 'node -e "process.exit(1)"',
          testExecutor: async () => ({ ok: true, external_id: 'dsh_stale_1', pending_remote: true, text: 'B must not run' }),
        }),
        (e) => e.code === 'TASK_ALREADY_RUNNING',
      );
      releaseSlowMail();
      const doneA = await reqA;
      assert.equal(doneA.status, 'dispatched');

      // Pre-claim stale snapshot test: Request C paused in async isAlive while Request D bumps exec_gen + installs failing verify_cmd -> Request C gets TASK_STATE_CONFLICT
      db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_old_stale', owner_pid = 999998 WHERE id = ?").run(staleDisp.task.id);
      let releaseProbeC;
      const probeCGate = new Promise((r) => { releaseProbeC = r; });
      const reqC = resumeOrchestratedTask(db, staleDisp.task.id, {
        cfg,
        isAlive: async () => { await probeCGate; return false; },
        testExecutor: async () => ({ ok: true, external_id: 'dsh_stale_1', pending_remote: false, text: 'C must not run' }),
      });
      await new Promise((r) => setTimeout(r, 20));
      const reqD = await resumeOrchestratedTask(db, staleDisp.task.id, {
        cfg,
        isAlive: async () => false,
        verifyCmd: 'node -e "process.exit(1)"',
        testExecutor: async () => ({ ok: true, external_id: 'dsh_stale_1', pending_remote: true, text: 'D won' }),
      });
      assert.equal(reqD.status, 'dispatched');
      assert.equal(reqD.constraints.verify_cmd, 'node -e "process.exit(1)"');
      releaseProbeC();
      await assert.rejects(() => reqC, (e) => e.code === 'TASK_STATE_CONFLICT');
      assert.equal(getTask(db, staleDisp.task.id).status, 'dispatched');
    } finally {
      slowSrv.close();
    }

    cancelTask(db, staleDisp.task.id, 'cleanup_stale');
    cancelTask(db, ovDisp.task.id, 'cleanup_ov');
    cancelTask(db, rateLeaseRes.task.id, 'cleanup_rate');

    // H-01f (deterministic 4-worker barrier): Initial parallel worker pool MUST NOT clobber/bypass verify_cmd persisted by a manual resume of queued Task #5!
    const fiveSets = [['src/w1.mjs'], ['src/w2.mjs'], ['src/w3.mjs'], ['src/w4.mjs'], ['src/w5.mjs']];
    let releaseFirstWorkerMail;
    const firstWorkerReleaseGate = new Promise((r) => { releaseFirstWorkerMail = r; });
    let hitFirstRelease;
    const firstReleaseReached = new Promise((r) => { hitFirstRelease = r; });
    let releaseOtherWorkers;
    const otherWorkersGate = new Promise((r) => { releaseOtherWorkers = r; });
    let enteredOtherCount = 0;
    let allOthersEntered;
    const allOthersEnteredPromise = new Promise((r) => { allOthersEntered = r; });
    const poolSrv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', async () => {
        const msg = JSON.parse(b || '{}');
        if (msg.method === 'tools/call' && msg.params?.name === 'release_file_reservations' && (msg.params?.arguments?.paths || []).includes('src/w1.mjs')) {
          hitFirstRelease();
          await firstWorkerReleaseGate;
        }
        const payload = msg.params?.name === 'file_reservation_paths'
          ? { granted: msg.params.arguments.paths, conflicts: [] }
          : { ok: true };
        const result = msg.method === 'initialize'
          ? { protocolVersion: '2024-11-05', capabilities: { tools: {} } }
          : { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'pool_sid' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => poolSrv.listen(0, '127.0.0.1', r));
    try {
      const poolCfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: `http://127.0.0.1:${poolSrv.address().port}` });
      // This barrier tests four simultaneous claims regardless of actual host pressure.
      const realFreeMem = os.freemem;
      let fiveBatch;
      try {
        os.freemem = () => 4 * 1024 ** 3;
        fiveBatch = await createOrchestratedRun(db, {
          prompt: 'Pool vs manual resume', member: 'claude', projectDir: repo, fileSets: fiveSets, useWorktree: false, cfg: poolCfg,
        });
      } finally {
        os.freemem = realFreeMem;
      }
      assert.equal(fiveBatch.plan.max_concurrency, 4);
      const poolPromise = executeOrchestratedRun(db, fiveBatch, {
        cfg: poolCfg,
        testExecutor: async (_a, opts) => {
          if (opts.trackKey === fiveBatch.tasks[0].id) return { ok: true, text: 'w1 done' };
          if ([fiveBatch.tasks[1].id, fiveBatch.tasks[2].id, fiveBatch.tasks[3].id].includes(opts.trackKey)) {
            enteredOtherCount += 1;
            if (enteredOtherCount === 3) allOthersEntered();
            await otherWorkersGate;
          }
          return { ok: true, text: 'worker ok' };
        },
      });
      await Promise.all([firstReleaseReached, allOthersEnteredPromise]);
      // All 4 pool slots are held at deterministic barrier (w1 completed & paused in lease release; w2..w4 paused in testExecutor), so Task #5 is guaranteed still 'created'!
      assert.equal(getTask(db, fiveBatch.tasks[4].id).status, 'created');
      const man5 = await resumeOrchestratedTask(db, fiveBatch.tasks[4].id, {
        cfg,
        verifyCmd: 'node -e "process.exit(9)"',
        testExecutor: async () => ({ ok: true, text: 'manual w5' }),
      });
      assert.equal(man5.status, 'ci_failed');
      assert.equal(man5.ci_round, 1);
      assert.equal(man5.exec_gen, 1);
      releaseFirstWorkerMail();
      releaseOtherWorkers();
      await poolPromise;
      const t5Final = getTask(db, fiveBatch.tasks[4].id);
      assert.equal(t5Final.status, 'ci_failed', 'initial worker pool MUST NOT overwrite or complete Task #5 skipping its new verify_cmd');
      assert.equal(t5Final.exec_gen, 1);
      assert.equal(t5Final.ci_round, 1);
      for (const ft of fiveBatch.tasks) cancelTask(db, ft.id, 'cleanup_five');
    } finally {
      releaseFirstWorkerMail?.();
      releaseOtherWorkers?.();
      poolSrv.close();
    }

    // H-01g + H-01h: Crash after ci:r1 completes MUST NOT replay stale ok=true when verify_cmd OR intent/engine step changes!
    const crashCiTask = createTask(db, {
      prompt: 'crash before ci_round update', member: 'claude', projectDir: repo,
      verifyCmd: 'node -e "process.exit(0)"',
    });
    const passFirst = await resumeOrchestratedTask(db, crashCiTask.id, {
      cfg,
      testExecutor: async () => ({ ok: true, text: 'done' }),
    });
    assert.equal(passFirst.status, 'completed');
    assert.equal(passFirst.ci_round, 1);
    // Simulate crash right after ci:r1 step persisted completed(code=0) but BEFORE tasks.ci_round incremented
    db.prepare("UPDATE tasks SET status = 'orphaned', ci_round = 0, finished_at = NULL WHERE id = ?").run(crashCiTask.id);
    const replayNewCi = await resumeOrchestratedTask(db, crashCiTask.id, {
      cfg,
      verifyCmd: 'node -e "process.exit(9)"',
      testExecutor: async () => ({ ok: true, text: 'replayed exec' }),
    });
    assert.equal(replayNewCi.status, 'ci_failed', 'changed verify_cmd MUST re-run ci:r1 instead of replaying stale ok=true');
    assert.equal(replayNewCi.ci_round, 1);
    const ciR1Step = replayNewCi.steps.find((s) => s.step_key === 'ci:r1');
    assert.equal(ciR1Step.attempts, 2);
    assert.equal(ciR1Step.output.ok, false);
    assert.equal(ciR1Step.output.code, 9);
    cancelTask(db, crashCiTask.id, 'cleanup_crash_ci');

    // H-01h: Same verify_cmd & sandbox, but intent changes (review -> implement) producing a new engine step -> ci:r1 MUST re-execute!
    const flagFile = path.join(tmp, 'ci-toggle.txt');
    fs.writeFileSync(flagFile, '0');
    const toggleVerify = ['node', '-e', `process.exit(Number(require('node:fs').readFileSync(${JSON.stringify(flagFile)},'utf8')))`];
    const intentCiTask = createTask(db, {
      prompt: 'intent change ci replay guard', member: 'claude', intent: 'review', projectDir: repo,
      verifyCmd: toggleVerify,
    });
    const revPass = await resumeOrchestratedTask(db, intentCiTask.id, {
      cfg,
      testExecutor: async () => ({ ok: true, text: 'review done' }),
    });
    assert.equal(revPass.status, 'completed');
    assert.equal(revPass.ci_round, 1);
    // Simulate crash right after ci:r1 completed and BEFORE tasks.ci_round updated; now same verify_cmd fails (exit 9) after new implement turn!
    db.prepare("UPDATE tasks SET status = 'orphaned', ci_round = 0, finished_at = NULL WHERE id = ?").run(intentCiTask.id);
    fs.writeFileSync(flagFile, '9');
    const implRes = await resumeOrchestratedTask(db, intentCiTask.id, {
      cfg,
      intent: 'implement',
      testExecutor: async () => ({ ok: true, text: 'implement done' }),
    });
    assert.equal(implRes.status, 'ci_failed', 'new engine step (intent review->implement) MUST NOT replay stale ci:r1 success');
    assert.equal(implRes.ci_round, 1);
    const implCiStep = implRes.steps.find((s) => s.step_key === 'ci:r1');
    assert.equal(implCiStep.attempts, 2);
    assert.equal(implCiStep.output.ok, false);
    assert.equal(implCiStep.output.code, 9);
    cancelTask(db, intentCiTask.id, 'cleanup_intent_ci');

    // H-11: corrupt/truncated file_set_json refuses resume
    const bigTask = createTask(db, { prompt: 'corrupt file_set', member: 'codex', projectDir: repo, fileSets: [many1600] });
    const fetched = getTask(db, bigTask.id);
    assert.equal(fetched.file_set[0].length, 1600);
    assert.ok(!fetched.file_set_corrupt);

    // Manually corrupt file_set_json to simulate legacy truncated record
    db.prepare('UPDATE tasks SET file_set_json = ? WHERE id = ?').run(JSON.stringify({ _truncated: true, preview: '[' }), bigTask.id);
    assert.equal(getTask(db, bigTask.id).file_set_corrupt, true);
    await assert.rejects(
      () => resumeOrchestratedTask(db, bigTask.id, { cfg, testExecutor: async () => ({ ok: true, text: 'x' }) }),
      (err) => err.code === 'CORRUPT_FILE_SET',
    );
  } finally {
    emptyMail.server.close();
    goodMail.server.close();
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H-07 + H-09: Live sibling owner blocks cross-boot takeover; remote external_id never crosses engines; Codync resumes CI R2 cleanly', async () => {
  const repo = makeTempGitRepo('ch-h07-repo-');
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('dsh', 'codex', 'claude', 'codync')").run();

    // H-07: live sibling owner in different boot blocks takeover
    const liveRemote = createTask(db, { prompt: 'owned remotely', member: 'dsh', projectDir: repo });
    db.prepare("UPDATE tasks SET status = 'running', boot_id = 'boot_other', owner_pid = 999991, owner_pid_start_time = 't0', external_id = 'dsh_live_1' WHERE id = ?")
      .run(liveRemote.id);
    await assert.rejects(
      () => executeTask(db, liveRemote.id, {
        isAlive: async () => true,
        testExecutor: async () => ({ ok: true, text: 'should not run' }),
      }),
      (err) => err.code === 'TASK_ALREADY_RUNNING',
    );

    // H-07b: finalizeDispatchedRemoteTask writes fresh owner identity so concurrent resume CANNOT hijack mid-CI
    const bgTask = createTask(db, { prompt: 'bg ci owner', member: 'dsh', projectDir: repo });
    db.prepare("UPDATE tasks SET status = 'dispatched', remote_active = 1, boot_id = 'boot_dead', owner_pid = 777771, owner_pid_start_time = 'old', external_id = 'dsh_bg_1' WHERE id = ?")
      .run(bgTask.id);
    db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, exec_gen, attempts, started_at) VALUES ('stp_bg_1', ?, 'exec:implement:r0', 'engine_turn', 'dispatched', 'h', '{}', 0, 1, '2026-01-01T00:00:00Z')")
      .run(bgTask.id);
    let releaseCi;
    const ciGate = new Promise((r) => { releaseCi = r; });
    let markCiEntered;
    const ciEntered = new Promise((r) => { markCiEntered = r; });
    let bgCiCalls = 0;
    const finPromise = finalizeDispatchedRemoteTask(db, bgTask.id, { ok: true, external_id: 'dsh_bg_1', pending_remote: false, text: 'bg done' }, {
      ciRunner: async () => {
        bgCiCalls += 1;
        markCiEntered();
        await ciGate;
        return { ok: false, summary: 'real ci failure' };
      },
    });
    await ciEntered;
    const midBg = getTask(db, bgTask.id);
    assert.equal(midBg.owner_pid, process.pid, 'reconciler claim must update owner_pid to current process');
    await assert.rejects(
      () => executeTask(db, bgTask.id, { isAlive: async () => false, testExecutor: async () => ({ ok: true, text: 'hijack' }) }),
      (err) => err.code === 'TASK_ALREADY_RUNNING',
    );
    releaseCi();
    const finBg = await finPromise;
    assert.equal(bgCiCalls, 1, 'CI must execute exactly once without hijack');
    assert.equal(finBg.task.status, 'ci_failed');

    // H-07c: Cancelling right after claim blocks step creation; stale onSpawn/onExternalRef after step completes cannot pollute task; steerTask respects cancel fence
    const cancelWinTask = createTask(db, { prompt: 'cancel right after claim', member: 'dsh', projectDir: repo });
    db.prepare("UPDATE tasks SET status = 'dispatched', remote_active = 1, external_id = 'dsh_cw_1' WHERE id = ?").run(cancelWinTask.id);
    db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, exec_gen, attempts, started_at) VALUES ('stp_cw_1', ?, 'exec:implement:r0', 'engine_turn', 'dispatched', 'h', '{}', 0, 1, '2026-01-01T00:00:00Z')")
      .run(cancelWinTask.id);
    let cancelWinCiCalls = 0;
    const cwRes = await finalizeDispatchedRemoteTask(db, cancelWinTask.id, { ok: true, external_id: 'dsh_cw_1', pending_remote: false, text: 'done' }, {
      ciRunner: async () => { cancelWinCiCalls += 1; return { ok: true }; },
    });
    assert.equal(cwRes.claimed, true);
    assert.equal(cancelWinCiCalls, 1);

    // Late onSpawn/onExternalRef fired during CI (after engine_turn step already completed, same exec_gen!) MUST be ignored
    const lateCbTask = createTask(db, { prompt: 'late callback during ci', member: 'codex', projectDir: repo });
    let capturedCallbacks = null;
    const lateDone = await executeTask(db, lateCbTask.id, {
      testExecutor: async (_a, opts) => {
        capturedCallbacks = { onSpawn: opts.onSpawn, onExternalRef: opts.onExternalRef };
        return { ok: true, text: 'engine finished' };
      },
      ciRunner: async () => {
        capturedCallbacks.onSpawn?.({ pid: 555555, pid_start_time: 'late_pid' });
        capturedCallbacks.onExternalRef?.({ external_id: 'late_ext_id', session_id: 'late_sid' });
        return { ok: true, summary: 'ci ok' };
      },
    });
    assert.equal(lateDone.status, 'completed');
    assert.equal(lateDone.pid, null, 'late onSpawn after engine step completion must NOT write pid');
    assert.equal(lateDone.external_id, null, 'late onExternalRef after engine step completion must NOT write external_id');

    // steerTask cancelled before step runs must NOT write a completed steer step
    const steerCancelTask = createTask(db, { prompt: 'steer cancel fence', member: 'codex', projectDir: repo });
    const steerPromise = steerTask(db, steerCancelTask.id, 'please adjust');
    cancelTask(db, steerCancelTask.id, 'cancelled_during_steer');
    await assert.rejects(() => steerPromise, (e) => e.code === 'TASK_OWNERSHIP_LOST' || e.code === 'TASK_ALREADY_TERMINAL');
    const afterSteerCancel = getTask(db, steerCancelTask.id);
    assert.equal(afterSteerCancel.status, 'cancelled');
    assert.equal(afterSteerCancel.steps.filter((s) => s.kind === 'steer' && s.status === 'completed').length, 0);

    const cancelPreStep = createTask(db, { prompt: 'cancel before step', member: 'codex', projectDir: repo });
    let staleOnSpawnCalled = false;
    let savedOnSpawn = null;
    await executeTask(db, cancelPreStep.id, {
      testExecutor: async (_a, opts) => {
        savedOnSpawn = opts.onSpawn;
        cancelTask(db, cancelPreStep.id, 'cancelled_mid_turn');
        savedOnSpawn?.({ pid: 444444, pid_start_time: 'stale_ts' });
        staleOnSpawnCalled = true;
        return { ok: true, text: 'late result after cancel' };
      },
    });
    assert.equal(staleOnSpawnCalled, true);
    const afterCw = getTask(db, cancelPreStep.id);
    assert.equal(afterCw.status, 'cancelled');
    assert.equal(afterCw.pid, null, 'stale onSpawn after cancel/exec_gen bump MUST NOT write task pid');
    assert.equal(afterCw.steps[0].pid, null, 'stale onSpawn after cancel/exec_gen bump MUST NOT write step pid');
    assert.equal(afterCw.steps[0].status, 'cancelled', 'cancelled step MUST NOT be overwritten to completed');

    // H-09a: bound async remote ref hitting 429 MUST NOT fail over to codex with dsh_run_7
    const boundTask = createTask(db, { prompt: 'bound remote', member: 'dsh', projectDir: repo, pinned: false });
    db.prepare("UPDATE tasks SET status = 'dispatched', external_id = 'dsh_run_7' WHERE id = ?").run(boundTask.id);
    const seenCalls = [];
    const res429 = await executeTask(db, boundTask.id, {
      allowFailover: true,
      testExecutor: async (agent, opts) => {
        seenCalls.push({ member: agent.id, externalId: opts.externalId });
        const err = new Error('429 rate limited');
        err.is429 = true;
        throw err;
      },
    });
    assert.equal(seenCalls.length, 1, 'bound remote task must NOT fail over to another engine');
    assert.equal(seenCalls[0].member, 'dsh');
    assert.equal(res429.member, 'dsh');
    assert.equal(res429.status, 'needs_human');

    // H-09b: Fresh dsh_send captures run_id via onExternalRef then dsh_wait hits 429 -> MUST freeze failover and preserve external_id
    db.prepare("DELETE FROM cooldowns WHERE member = 'dsh'").run();
    const midBindTask = createTask(db, { prompt: 'mid-turn bind 429', member: 'dsh', projectDir: repo, pinned: false });
    const midCalls = [];
    const midRes = await executeTask(db, midBindTask.id, {
      allowFailover: true,
      testExecutor: async (agent, opts) => {
        midCalls.push(agent.id);
        return runDshBatonTurn({
          cwd: opts.cwd, prompt: opts.prompt, onExternalRef: opts.onExternalRef,
          rpcCaller: async (tool) => {
            if (tool === 'dsh_send') return { run_id: 'dsh_mid_429', session_id: 's_mid' };
            const err = new Error('429 during dsh_wait');
            err.is429 = true;
            throw err;
          },
        });
      },
    });
    assert.deepEqual(midCalls, ['dsh'], '429 after onExternalRef MUST NOT fail over to codex');
    assert.equal(midRes.member, 'dsh');
    assert.equal(midRes.external_id, 'dsh_mid_429', 'external_id acquired before 429 MUST stay preserved');
    assert.equal(midRes.status, 'needs_human');
    assert.equal(midRes.error_code, 'RATE_LIMITED');

    // H-09b: Codync synchronous reply_id does NOT poison Round-2 CI resume
    const codyncTask = createTask(db, { prompt: 'codync ci r2', member: 'codync', projectDir: repo, pinned: true });
    let turnNum = 0;
    const codyncRunner = async (_bin, args) => {
      turnNum += 1;
      assert.ok(args.includes('send'));
      return { code: 0, stdout: JSON.stringify({ replyId: `rep_${turnNum}`, reply: `codync turn ${turnNum}` }), stderr: '' };
    };
    const r1 = await executeTask(db, codyncTask.id, {
      testExecutor: async (_a, opts) => runCodyncTurn({ ...opts, defaultBot: 'Coder', execRunner: codyncRunner }),
      ciRunner: async () => ({ ok: false, summary: 'fail r1' }),
    });
    assert.equal(r1.status, 'ci_failed');
    assert.equal(r1.external_id, null, 'synchronous Codync turn must not write replyId into tasks.external_id');
    const r2 = await executeTask(db, codyncTask.id, {
      testExecutor: async (_a, opts) => runCodyncTurn({ ...opts, defaultBot: 'Coder', execRunner: codyncRunner }),
      ciRunner: async () => ({ ok: true, summary: 'pass r2' }),
    });
    assert.equal(r2.status, 'completed');
    assert.equal(r2.ci_round, 2);
  } finally {
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('H-10 + M-12: Snapshot failures surface as SNAPSHOT_FAILED (never swallowed), unborn HEAD strips secrets, and multi-worker delegate aggregates all workers', async () => {
  const repo = makeTempGitRepo('ch-h10-repo-');
  const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-unborn-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-h10-app-'));
  const mail = await startMockMailServer();
  const cfg = makeTempCfg(tmp, { workspaceRoot: repo, mailUrl: mail.url });
  const db = openDb(':memory:');
  try {
    db.prepare("UPDATE agents SET status = 'online' WHERE id IN ('codex', 'claude', 'dsh')").run();

    // H-10a: missing worktree returns ok:false
    const miss = commitWorktreeChanges(path.join(tmp, 'does-not-exist'), { taskId: 't_miss', member: 'codex' });
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, 'missing_worktree');

    // H-10b: unborn HEAD with pre-staged .env + safe file stages ONLY safe file
    execFileSync('git', ['init', '-b', 'collab/codex/t_unborn'], { cwd: unborn, windowsHide: true, stdio: 'pipe' });
    fs.writeFileSync(path.join(unborn, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(unborn, 'ok.mjs'), 'export const ok = 1;\n');
    execFileSync('git', ['add', '.env'], { cwd: unborn, windowsHide: true, stdio: 'pipe' });
    const unbornSnap = commitWorktreeChanges(unborn, { taskId: 't_unborn', member: 'codex' });
    assert.equal(unbornSnap.ok, true);
    assert.equal(unbornSnap.committed, true);
    assert.deepEqual(unbornSnap.files, ['ok.mjs']);
    assert.deepEqual(unbornSnap.skipped_secrets, ['.env']);

    // H-10c: Snapshot failure writes retryable failed step, NEVER publishes completed, retries EXACT same step (attempts 1 -> 2), and locks intent against bypass!
    const created = await createOrchestratedRun(db, {
      prompt: 'snapshot retry test', member: 'codex', projectDir: repo,
      verifyCmd: 'node -e "process.exit(0)"', useWorktree: true, cfg,
    });
    let snapEngineCalls = 0;
    let savedWtPath = '';
    const runRes = await executeOrchestratedRun(db, created, {
      cfg,
      testExecutor: async (_a, opts) => {
        snapEngineCalls += 1;
        savedWtPath = opts.cwd;
        fs.writeFileSync(path.join(opts.cwd, 'src', 'a.mjs'), 'export const a = 99;\n');
        // Temporarily rename .git pointer file so git status fails during snapshot
        fs.renameSync(path.join(opts.cwd, '.git'), path.join(opts.cwd, '.git.bak'));
        return { ok: true, text: 'edited' };
      },
    });
    assert.equal(runRes.task.status, 'needs_human');
    assert.equal(runRes.task.error_code, 'SNAPSHOT_FAILED');
    assert.equal(runRes.task.finished_at, null, 'failed snapshot must never publish finished_at/completed');
    assert.equal(runRes.worktree_commit?.ok, false);
    const failedSnapStep = getTask(db, runRes.task.id).steps.find((s) => s.step_key === 'snapshot:r1');
    assert.equal(failedSnapStep.status, 'failed', 'failed snapshot step must be stored as failed (retryable), NOT completed');
    assert.equal(failedSnapStep.attempts, 1);

    // Attempting to bypass failed snapshot by overriding intent='review' MUST fail closed!
    await assert.rejects(
      () => resumeOrchestratedTask(db, runRes.task.id, { intent: 'review', cfg }),
      (e) => e.code === 'INTENT_LOCKED_FOR_FINALIZATION',
    );
    assert.equal(getTask(db, runRes.task.id).status, 'needs_human');

    // Fix git environment and retry the EXACT SAME snapshot:r1 step (attempts 1 -> 2, 0 extra engine/CI calls)
    fs.renameSync(path.join(savedWtPath, '.git.bak'), path.join(savedWtPath, '.git'));
    const retriedSnap = await resumeOrchestratedTask(db, runRes.task.id, {
      cfg,
      testExecutor: async () => { snapEngineCalls += 1; return { ok: true, text: 'should not re-run engine' }; },
    });
    assert.equal(retriedSnap.status, 'completed', 'snapshot retry after fixing git must complete');
    assert.equal(retriedSnap.worktree_commit?.committed, true);
    assert.equal(snapEngineCalls, 1, 'snapshot retry MUST NOT re-invoke engine');
    assert.equal(retriedSnap.ci_round, 1, 'snapshot retry MUST NOT consume another CI round');
    const retriedStep = getTask(db, runRes.task.id).steps.find((s) => s.step_key === 'snapshot:r1');
    assert.equal(retriedStep.status, 'completed');
    assert.equal(retriedStep.attempts, 2, 'must retry the exact same failed snapshot step (attempts 1 -> 2)');

    // H-10d: Snapshot failure at max ci_round=2 still retries snapshot without turning into MAX_CI_ROUNDS_EXCEEDED
    const r2SnapRun = await createOrchestratedRun(db, {
      prompt: 'r2 snapshot retry', member: 'codex', projectDir: repo, useWorktree: true, cfg,
    });
    let r2Wt = '';
    const r2Fail = await executeOrchestratedRun(db, r2SnapRun, {
      cfg,
      testExecutor: async (_a, opts) => {
        r2Wt = opts.cwd;
        fs.writeFileSync(path.join(opts.cwd, 'src', 'b.mjs'), 'export const b = 200;\n');
        fs.renameSync(path.join(opts.cwd, '.git'), path.join(opts.cwd, '.git.bak'));
        return { ok: true, text: 'edited r2' };
      },
    });
    assert.equal(r2Fail.task.error_code, 'SNAPSHOT_FAILED');
    db.prepare('UPDATE tasks SET ci_round = 2 WHERE id = ?').run(r2Fail.task.id);
    fs.renameSync(path.join(r2Wt, '.git.bak'), path.join(r2Wt, '.git'));
    const r2Fixed = await resumeOrchestratedTask(db, r2Fail.task.id, { cfg });
    assert.equal(r2Fixed.status, 'completed');
    assert.equal(r2Fixed.ci_round, 2);

    // N-03: Normal HEAD reset failure aborts; probe timeout/error does NOT misclassify as unborn; --no-renames & unexpected staged abort commit
    const runN03 = (mode) => {
      const called = [];
      const res = commitWorktreeChanges(unborn, {
        taskId: 't_n03',
        member: 'codex',
        gitRunner: (_dir, args) => {
          called.push(args);
          if (args[0] === 'symbolic-ref') return { ok: true, code: 0, error: null, stdout: 'collab/codex/t_n03\n', stderr: '', rawStderr: '' };
          if (args[0] === 'status') return { ok: true, code: 0, error: null, stdout: ' M ok.mjs\0', stderr: '', rawStderr: '' };
          if (args[0] === 'rev-parse' && args[1] === '--verify') {
            if (mode === 'head_timeout') return { ok: false, code: null, error: 'ETIMEDOUT', stdout: '', stderr: 'timed out', rawStderr: '' };
            return { ok: true, code: 0, error: null, stdout: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n', stderr: '', rawStderr: '' };
          }
          if (args[0] === 'show-ref') {
            if (mode === 'head_timeout') return { ok: false, code: null, error: 'ETIMEDOUT', stdout: '', stderr: 'timed out', rawStderr: '' };
            return { ok: true, code: 0, error: null, stdout: '', stderr: '', rawStderr: '' };
          }
          if (args[0] === 'reset') {
            if (mode === 'reset_fail') return { ok: false, code: 128, error: null, stdout: '', stderr: 'index locked', rawStderr: 'index locked' };
            return { ok: true, code: 0, error: null, stdout: '', stderr: '', rawStderr: '' };
          }
          if (args[0] === '--literal-pathspecs') return { ok: true, code: 0, error: null, stdout: '', stderr: '', rawStderr: '' };
          if (args[0] === 'diff' && args[1] === '--cached') {
            return { ok: true, code: 0, error: null, stdout: mode === 'extra_staged' ? 'ok.mjs\0other_deleted.mjs\0' : 'ok.mjs\0', stderr: '', rawStderr: '' };
          }
          return { ok: true, code: 0, error: null, stdout: '', stderr: '', rawStderr: '' };
        },
      });
      return { res, called };
    };
    const headTimeout = runN03('head_timeout');
    assert.equal(headTimeout.res.ok, false);
    assert.equal(headTimeout.res.reason, 'head_check_failed');
    assert.equal(headTimeout.called.some((a) => a[0] === 'rm'), false, 'HEAD probe timeout/error MUST NOT enter git rm --cached');

    const resetFail = runN03('reset_fail');
    assert.equal(resetFail.res.ok, false);
    assert.equal(resetFail.res.reason, 'reset_failed');
    assert.equal(resetFail.called.some((a) => a[0] === 'rm'), false, 'MUST NOT run git rm --cached on a valid HEAD');

    const extraStaged = runN03('extra_staged');
    assert.equal(extraStaged.res.ok, false);
    assert.equal(extraStaged.res.reason, 'unexpected_staged_changes');
    assert.deepEqual(extraStaged.res.unexpected_files, ['other_deleted.mjs']);
    assert.ok(extraStaged.called.some((a) => a[0] === 'diff' && a.includes('--no-renames')), 'diff --cached must pass --no-renames');
    assert.equal(extraStaged.called.some((a) => a.includes('commit')), false, 'MUST NOT commit when unexpected files are staged');

    // M-12: delegate with 2 disjoint file_sets fails overall ok when worker 2 fails
    let idx = 0;
    const delFail = await runDelegatePipeline(db, {
      repoDir: repo,
      prompt: 'parallel delegate',
      fileSets: [['src/a.mjs'], ['src/b.mjs']],
      cfg,
      testExecutor: async () => {
        idx += 1;
        if (idx === 2) throw new Error('worker 2 exploded');
        return { ok: true, text: 'ok' };
      },
    });
    assert.equal(delFail.ok, false, 'delegate must be ok:false when any parallel worker fails');
    assert.equal(delFail.tasks.length, 2);
  } finally {
    mail.server.close();
    db.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(unborn, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M-01 + M-02: Async 9P /proc probes reject editor false-matches and detect real DSH/Muse daemons cleanly', async () => {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-9p-fake-'));
  const fakeLauncher = path.join(fakeRoot, 'baton.cjs');
  fs.writeFileSync(fakeLauncher, '// launcher\n');
  try {
    const batonDir = path.join(fakeRoot, 'home', 'mortal', '.local', 'share', 'dsh-collaboration', 'baton');
    const museDir = path.join(fakeRoot, 'home', 'mortal', '.local', 'state', 'workbench-tincan');
    fs.mkdirSync(batonDir, { recursive: true });
    fs.mkdirSync(museDir, { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'proc', '101'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'proc', '202'), { recursive: true });
    fs.writeFileSync(path.join(batonDir, 'host.sock'), '');
    fs.writeFileSync(path.join(museDir, 'publisher.sock'), '');
    fs.writeFileSync(path.join(museDir, 'runtime-process.json'), JSON.stringify({ pid: 202, executable: '/opt/tincan-workbench-linux-amd64' }));

    // False-match trap: vim editing log files whose names mention dsh-runtimes / tincan-workbench
    fs.writeFileSync(path.join(fakeRoot, 'proc', '101', 'cmdline'), '/usr/bin/vim\0/tmp/dsh-runtimes/debug.log\0');
    fs.writeFileSync(path.join(fakeRoot, 'proc', '202', 'cmdline'), '/usr/bin/vim\0/tmp/tincan-workbench.log\0');

    const cfg = makeTempCfg(fakeRoot, {
      integrations: {
        batonLauncher: fakeLauncher,
        wslDistro: 'Ubuntu-24.04',
        wslUser: 'mortal',
        dshSocket: '/home/mortal/.local/share/dsh-collaboration/baton/host.sock',
        museOperatorClient: '/opt/op.py',
        musePublisherSocket: '/home/mortal/.local/state/workbench-tincan/publisher.sock',
      },
    });
    const failWsl = async () => { throw new Error('wsl unavailable in test'); };

    const dshFalse = await probeDshDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, bypassCache: true, execRunner: failWsl });
    const museFalse = await probeMuseDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, execRunner: failWsl });
    assert.equal(dshFalse.status, 'offline', 'vim editing dsh-runtimes.log must NOT fool DSH 9P probe');
    assert.equal(museFalse.status, 'offline', 'vim editing tincan-workbench.log must NOT fool Muse 9P probe');

    // Now write genuine DSH + Muse daemon cmdlines
    fs.writeFileSync(path.join(fakeRoot, 'proc', '101', 'cmdline'), '/home/mortal/.local/share/node/bin/node\0/home/mortal/.local/lib/dsh-runtimes/0.2.3/server.mjs\0');
    fs.writeFileSync(path.join(fakeRoot, 'proc', '202', 'cmdline'), '/opt/tincan-workbench-linux-amd64\0relay\0--hostname\0workswarm-muse-relay\0');

    const dshReal = await probeDshDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, bypassCache: true, execRunner: failWsl });
    const museReal = await probeMuseDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, bypassCache: true, execRunner: failWsl });
    assert.equal(dshReal.status, 'online');
    assert.match(dshReal.detail, /pid 101 via 9P/);
    assert.equal(museReal.status, 'online');
    assert.match(museReal.detail, /pid 202 via 9P/);

    // N-04: Production cache path (NO bypassCache, NO execRunner) MUST NOT stick online forever after service stops & TTL expires
    const dshLiveProd = await probeDshDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    const museLiveProd = await probeMuseDriver(cfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    assert.equal(dshLiveProd.status, 'online');
    assert.equal(museLiveProd.status, 'online');
    // Stop fake services and let TTL expire; use non-existent wslDistro so fallback fails cleanly without invoking real WSL services
    fs.unlinkSync(path.join(batonDir, 'host.sock'));
    fs.unlinkSync(path.join(museDir, 'publisher.sock'));
    await new Promise((r) => setTimeout(r, 50));
    const offlineCfg = makeTempCfg(fakeRoot, {
      integrations: { ...cfg.integrations, wslDistro: 'Ubuntu-Nonexistent-Test-99999' },
    });
    // First populate cache under offlineCfg with live files, then remove and confirm cache expiry transitions online -> offline
    fs.writeFileSync(path.join(batonDir, 'host.sock'), '');
    fs.writeFileSync(path.join(museDir, 'publisher.sock'), '');
    const d1 = await probeDshDriver(offlineCfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    const m1 = await probeMuseDriver(offlineCfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    assert.equal(d1.status, 'online');
    assert.equal(m1.status, 'online');
    fs.unlinkSync(path.join(batonDir, 'host.sock'));
    fs.unlinkSync(path.join(museDir, 'publisher.sock'));
    await new Promise((r) => setTimeout(r, 50));
    const d2 = await probeDshDriver(offlineCfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    const m2 = await probeMuseDriver(offlineCfg, { baseOverride: fakeRoot, forceWin32: true, cacheTtlMs: 30, failCacheTtlMs: 30 });
    assert.equal(d2.status, 'offline', 'DSH probe INFLIGHT map must not cache online result forever');
    assert.equal(m2.status, 'offline', 'Muse probe INFLIGHT map must not cache online result forever');
  } finally {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('M-03..M-07 + L-03 + L-04: Corrupt overlay detected, disabled codync honored, DB migration aligns role_bots, escalation preserves capabilities, Ultra Burn coalesces, cooldown returns effective until_at', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m03-'));
  const cfg = makeTempCfg(tmp);
  const dbPath = path.join(tmp, 'legacy-v11.db');
  try {
    // M-03: OS-kernel SQLite BEGIN IMMEDIATE overlay lock blocks live contention AND serializes 4 concurrent worker threads with 0 lost updates
    const lockDbPath = path.join(cfg.dataDir, 'tools-overlay.lock.db');
    const holderDb = new DatabaseSync(lockDbPath);
    holderDb.exec('PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE;');
    try {
      assert.throws(
        () => setToolSlotEnabled('codync', false, cfg, undefined, { timeoutMs: 120 }),
        /Timed out acquiring tools overlay lock/i,
        'must NOT bypass live SQLite BEGIN IMMEDIATE lock',
      );
    } finally {
      holderDb.exec('ROLLBACK');
      holderDb.close();
    }

    // 4 real concurrent worker threads toggling 4 distinct tools simultaneously -> strictly monotonic generations 1..4, 0 lost updates!
    const concDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m03-conc-'));
    const concCfg = makeTempCfg(concDir);
    try {
      const workerTools = ['codync', 'weave', 'sem', 'jj'];
      const toolsModuleUrl = new URL('../core/tools.mjs', import.meta.url).href;
      const results = await Promise.all(workerTools.map((toolName) => new Promise((resolve, reject) => {
        const w = new Worker(`
          import { workerData, parentPort } from 'node:worker_threads';
          import { setToolSlotEnabled } from ${JSON.stringify(toolsModuleUrl)};
          const res = setToolSlotEnabled(workerData.toolName, false, workerData.cfg);
          parentPort.postMessage(res);
        `, { eval: true, workerData: { toolName, cfg: concCfg } });
        let msgVal;
        w.on('message', (v) => { msgVal = v; });
        w.on('error', reject);
        w.on('exit', () => resolve(msgVal));
      })));
      const gens = results.map((r) => r.generation).sort((a, b) => a - b);
      assert.deepEqual(gens, [1, 2, 3, 4], '4 concurrent threads must produce strictly sequential generations 1..4');
      const finalOv = JSON.parse(fs.readFileSync(path.join(concCfg.dataDir, 'tools-overlay.json'), 'utf8'));
      assert.deepEqual(finalOv.disabled, [...workerTools].sort(), 'all 4 concurrent disables must be preserved without lost updates');
    } finally {
      fs.rmSync(concDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    // M-03 + M-04: disable -> enable + corrupt overlay detection (including non-string disabled elements!)
    const r1 = setToolSlotEnabled('codync', false, cfg);
    assert.equal(r1.generation, 1);
    // M-05: disabled codync must report offline in probeCloudDriver and throw TOOL_DISABLED in runCodyncTurn
    const codyncProbe = await probeCloudDriver('codync-acp', cfg);
    assert.equal(codyncProbe.status, 'offline');
    assert.match(codyncProbe.detail, /detached/i);
    await assert.rejects(() => runCodyncTurn({ cwd: tmp, prompt: 'hi', cfg }), (err) => err.code === 'TOOL_DISABLED');

    // M-04a: Corrupt overlay (both malformed JSON AND non-string items {"disabled":[{}]}) falls back to last-good disabled set
    fs.writeFileSync(path.join(cfg.dataDir, 'tools-overlay.json'), JSON.stringify({ disabled: [{}] }), 'utf8');
    const corruptNonStr = verifyTools({ cfg, writeStatus: false });
    assert.equal(corruptNonStr.overlay_corrupt, true, '{"disabled":[{}]} must be detected as corrupt');
    assert.equal(corruptNonStr.ok, false);
    assert.equal(isToolEnabled('codync', cfg), false, 'corrupt non-string overlay must fall back to last-good disabled set');
    assert.throws(() => setToolSlotEnabled('codync', false, cfg), /corrupt/i);

    // M-04b: Corrupt backup {"disabled":[null]} + corrupt primary -> fail closed!
    fs.writeFileSync(path.join(cfg.dataDir, 'tools-overlay.last-good.json'), JSON.stringify({ disabled: [null] }), 'utf8');
    assert.equal(isToolEnabled('codync', cfg), false, 'corrupt backup with non-string items must fail closed');
    fs.rmSync(path.join(cfg.dataDir, 'tools-overlay.last-good.json'), { force: true });
    assert.equal(isToolEnabled('codync', cfg), false, 'corrupt overlay without backup must fail closed');
    assert.equal((await probeCloudDriver('codync-acp', cfg)).status, 'offline');

    // Clean up corrupt overlay for subsequent tests
    fs.rmSync(path.join(cfg.dataDir, 'tools-overlay.json'), { force: true });
    const r2 = setToolSlotEnabled('codync', false, cfg);
    assert.equal(r2.generation, 1);
    const r3 = setToolSlotEnabled('codync', true, cfg);
    assert.equal(r3.generation, 2);

    // M-06: pre-v11.1 DB with legacy {"bot":"Coder"} upgrades idempotently to unified DEFAULT_CODYNC_ROLE_BOTS
    const db1 = openDb(dbPath);
    db1.prepare("UPDATE agents SET roles_json = '[\"implementer\",\"planner\",\"researcher\"]', config_json = '{\"bot\":\"Coder\"}' WHERE id = 'codync'").run();
    db1.close();
    const db2 = openDb(dbPath);
    try {
      const codync = listAgents(db2).find((a) => a.id === 'codync');
      assert.ok(codync.roles.includes('reviewer'));
      assert.equal(codync.config.bot, 'auto');
      assert.deepEqual(codync.config.role_bots, DEFAULT_CODYNC_ROLE_BOTS);
      assert.equal(DEFAULT_CODYNC_ROLE_BOTS.planner, 'Researcher');
      assert.equal(DEFAULT_CODYNC_ROLE_BOTS.synthesizer, 'Reviewer');

      // M-07: Round-2 escalation respects required_capabilities, looks up disabled failed agent family, and rejects ambiguous failed family
      db2.prepare("UPDATE agents SET status = 'online' WHERE id IN ('codex', 'claude', 'dsh', 'codex-cloud')").run();
      const uiTask = createTask(db2, { prompt: 'fix react layout', member: 'claude', requiredCapabilities: ['ui'], projectDir: tmp });
      db2.prepare("UPDATE tasks SET status = 'needs_human', ci_round = 2 WHERE id = ?").run(uiTask.id);
      const esc = await resumeOrchestratedTask(db2, uiTask.id, { cfg });
      assert.equal(esc.ci_cap_reached, true);
      assert.equal(esc.escalation?.recommended, false, 'must NOT recommend codex when task requires ui capability');

      // M-07b: Ambiguous failed family (dsh -> multi) cannot guarantee cross-family escalation
      const dshCap = createTask(db2, { prompt: 'dsh failed', member: 'dsh', projectDir: tmp });
      db2.prepare("UPDATE tasks SET status = 'needs_human', ci_round = 2 WHERE id = ?").run(dshCap.id);
      const escDsh = await resumeOrchestratedTask(db2, dshCap.id, { cfg });
      assert.equal(escDsh.escalation?.recommended, false, 'ambiguous family dsh must not claim cross-family escalation');

      // M-07c: Disabled failed agent (codex) must STILL exclude same-family codex-cloud
      const codexCap = createTask(db2, { prompt: 'codex failed', member: 'codex', projectDir: tmp });
      db2.prepare("UPDATE tasks SET status = 'needs_human', ci_round = 2 WHERE id = ?").run(codexCap.id);
      db2.prepare("UPDATE agents SET enabled = 0 WHERE id IN ('codex', 'claude', 'gemini', 'jules', 'agy', 'codync', 'dsh', 'muse', 'magpie', 'dots')").run();
      const escDis = await resumeOrchestratedTask(db2, codexCap.id, { cfg });
      assert.equal(escDis.escalation?.recommended, false, 'disabled failed codex must still exclude same-family codex-cloud');
      db2.prepare('UPDATE agents SET enabled = 1').run();

      // L-04: shorter cooldown after longer cooldown returns the effective longer until_at
      const longCd = setCooldown(db2, 'codex', 7200, 'long');
      const shortCd = setCooldown(db2, 'codex', 60, 'short');
      assert.equal(shortCd.until_at, longCd.until_at, 'setCooldown must return effective DB until_at');
    } finally {
      db2.close();
    }

    // L-03: Ultra Burn coalesces concurrent cold calls and reports 'unknown' on empty output (never 'pass')
    const localDir = path.join(tmp, 'local');
    fs.mkdirSync(localDir, { recursive: true });
    const countFile = path.join(tmp, 'ub-count.txt');
    fs.writeFileSync(path.join(localDir, 'ultra-burn-advisor.mjs'), `
      import fs from 'node:fs';
      const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
      fs.writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
      setTimeout(() => process.stdout.write(''), 80);
    `);
    const [u1, u2] = await Promise.all([probeUltraBurnAsync(cfg), probeUltraBurnAsync(cfg)]);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, 'concurrent cold probes must coalesce to 1 spawn');
    assert.equal(u1.status, 'unknown');
    assert.equal(u2.status, 'unknown');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M-08 + M-10 + M-11 + M-13 + M-14 + L-02: Lexer layer gate, Magpie Retry-After, non-rollback approval expiry, UTF-8 chunk decoding, WriteHub strict verdict, PreInvocation camelCase', async () => {
  // M-08: Lexer-based ESM import boundary gate (incl. regex literals, object-literal division, template ${...}, and \x/\u/\u{} escapes)
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "import '../surface/http.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "export*from'../surface/mcp.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('drivers/x.mjs', 'const m = await import(`../bin/collab-hub.mjs`);').length, 1);
  assert.equal(findLayerBoundaryViolations('adapters/x.mjs', "import { a } from '../core/../surface/ui.js';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "const rx = /['\"]/; import '../surface/http.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "if (ok) /['\"]/.test(s); import '../surface/mcp.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n = { valueOf: () => 4 } / 2; import "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n = function() {} / 2; import "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n = class {} / 2; import "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case 1: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const f = function () { label: {} /[\'"]/.test(s); };\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case obj?.key: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case a ?? b: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case { a: 1 }: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case a ? .5 : 1: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) { case obj?.default: {} /[\'"]/.test(s); }\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const o = { function: 1, case: {} }; label: {} /[\'"]/.test(s);\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n = obj?.default / 2; const sep = "/";\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n = obj.return / 2; const sep = "/";\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'switch (x) {\n  case 1: break\n  default /* fallback */: {} /[\'"]/.test(s);\n}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const f = function () {\n  a()\n  label: {} /[\'"]/.test(s)\n}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const v = cond ?\n  a\n  : {} / 2;\nconst sep = "/";\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const of = 4; const n = of / 2; const sep = "/";\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (let of = 4; of / 2 > 1; of--) { const sep = "/"; }\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'class C { #default=4; f(){const n=this.#default / 2; const sep="/";} }\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'function f(){return\n{} /[\'"]/.test(s)}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'function* g(){yield\n{} /[\'"]/.test(s)}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'function f(){a()\n标签: {} /[\'"]/.test(s)}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const n=1; // comment\u2028import { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const obj = {};\nfor (obj.key of /[\'"]/.source) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for await (const x of /[\'"]/.source) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const of = 4;\nfor (; typeof of / 2; ) {\n  const sep = "/";\n}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (of of /[\'"]/.source) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (1..x of /[\'"]/.source.slice(0, 0)) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (await using of of /[\'"]/.test("abc") ? [] : [null]) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (using of of /[\'"]/.test("abc") ? [] : [null]) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'for (using of /[\'"]/.source) {}\nimport "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'while (ok) {\n  if (done) break\n  /[\'"]/.test(s)\n}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'while (ok) {\n  if (done) continue\n  /[\'"]/.test(s)\n}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'outer: while (ok) {\n  if (done) break outer\n  /[\'"]/.test(s)\n}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'outer: while (ok) {\n  if (done) continue outer\n  /[\'"]/.test(s)\n}\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'debugger\n/[\'"]/.test(s)\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'import "./config.mjs"\n/[\'"]/.test(s)\nimport { createHttpServer } from "../surface/http.mjs";').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', 'const s = `${import(\'../bin/cli-commands.mjs\')}`;').length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "import '../\\x73urface/http.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "import '../\\u0073urface/http.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "import '../\\u{73}urface/http.mjs';").length, 1);
  assert.equal(findLayerBoundaryViolations('core/x.mjs', "// import '../surface/http.mjs'\n/* export * from '../bin/x.mjs' */\nconst s = \"from '../surface/http.mjs'\";").length, 0);

  // M-09: runFallowCheck unwraps Windows npm .cmd shims cleanly without EINVAL
  if (process.platform === 'win32') {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-fallow-cmd-'));
    const prevBin = process.env.COLLAB_HUB_TOOL_FALLOW_BIN;
    try {
      const targetJs = path.join(shimDir, 'fake-fallow.cjs');
      fs.writeFileSync(targetJs, 'console.log(JSON.stringify({ check: { summary: { total_issues: 0 } }, dupes: { stats: { clone_groups: 0 } } }));\n');
      const cmdPath = path.join(shimDir, 'fallow.cmd');
      fs.writeFileSync(cmdPath, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-fallow.cjs" %*\r\n`);
      process.env.COLLAB_HUB_TOOL_FALLOW_BIN = cmdPath;
      const fRes = runFallowCheck(shimDir, { cfg: makeTempCfg(shimDir) });
      assert.equal(fRes.ok, true, `Windows .cmd shim fallow failed: ${fRes.error || ''}`);
      assert.equal(fRes.report?.check?.summary?.total_issues, 0);
    } finally {
      if (prevBin === undefined) delete process.env.COLLAB_HUB_TOOL_FALLOW_BIN;
      else process.env.COLLAB_HUB_TOOL_FALLOW_BIN = prevBin;
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  }

  // P4-02: tools.json pins both Windows & Linux official fallow@3.54.0 SHA-256 and CI uses native release binary (no npm .cmd wrapper)
  const manifestRaw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'tools.json'), 'utf8'));
  const fallowEntry = manifestRaw.tools.find((t) => t.name === 'fallow');
  assert.equal(fallowEntry?.version, '3.54.0');
  assert.match(String(fallowEntry?.sha256_win32 || ''), /^[a-f0-9]{64}$/);
  assert.match(String(fallowEntry?.sha256_linux || ''), /^[a-f0-9]{64}$/);
  const ciYaml = fs.readFileSync(path.resolve(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYaml, /fallow-win32-x64-msvc\.exe/);
  assert.match(ciYaml, /fallow-linux-x64-gnu/);
  assert.match(ciYaml, /COLLAB_HUB_TOOL_FALLOW_BIN/);
  assert.doesNotMatch(ciYaml, /npm install.*fallow@/);

  // Gate #8 Windows read-only sandbox: verifyTools supplies fallback CODYNC_HOME when unset (without overriding user CODYNC_HOME)
  if (process.platform === 'win32') {
    const prevHome = process.env.HOME;
    const prevCodyncHome = process.env.CODYNC_HOME;
    try {
      delete process.env.HOME;
      delete process.env.CODYNC_HOME;
      const vt = verifyTools({ writeStatus: false });
      const ch = vt.tools.find((x) => x.name === 'codync');
      if (ch && ch.enabled && ch.status !== 'missing') {
        assert.equal(ch.status, 'verified', `codync probe must succeed with HOME/CODYNC_HOME unset: ${JSON.stringify(ch)}`);
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCodyncHome === undefined) delete process.env.CODYNC_HOME;
      else process.env.CODYNC_HOME = prevCodyncHome;
    }
  }

  // M-10: Magpie numeric Retry-After: 1200 parsed as 1200s (not default 300s)
  const magpieSrv = http.createServer((_req, res) => {
    res.writeHead(429, { 'Retry-After': '1200', 'Content-Type': 'application/json' });
    res.end('{"error":"rate_limited"}');
  });
  await new Promise((r) => magpieSrv.listen(0, '127.0.0.1', r));
  try {
    const port = magpieSrv.address().port;
    await assert.rejects(
      () => runMagpieTurn({ config: { base_url: `http://127.0.0.1:${port}`, magpie_config_paths: [] } }, { prompt: 'hi' }),
      (err) => err.code === 'RATE_LIMITED' && err.retry_after_s === 1200,
    );
  } finally {
    magpieSrv.close();
  }

  // M-11: Expired approval persists status='expired' even when throwing APPROVAL_EXPIRED; expireStaleApprovals covers approved
  const db = openDb(':memory:');
  try {
    let aprId;
    try { requireApproval(db, 'external_send', { targetId: 't1', payload: { x: 1 } }); }
    catch (e) { aprId = e.approval_id; }
    db.prepare("UPDATE approvals SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(aprId);
    assert.throws(() => decideApproval(db, aprId, { decision: 'approve', verifiedActor: 'human:ui' }), (e) => e.code === 'APPROVAL_EXPIRED');
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(aprId).status, 'expired');

    let apr2;
    try { requireApproval(db, 'external_send', { targetId: 't2', payload: { x: 2 } }); }
    catch (e) { apr2 = e.approval_id; }
    decideApproval(db, apr2, { decision: 'approve', verifiedActor: 'human:ui' });
    db.prepare("UPDATE approvals SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(apr2);
    assert.throws(() => requireApproval(db, 'external_send', { targetId: 't2', payload: { x: 2 }, approvalId: apr2 }), (e) => e.code === 'APPROVAL_EXPIRED');
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(apr2).status, 'expired');

    let apr3;
    try { requireApproval(db, 'external_send', { targetId: 't3', payload: { x: 3 } }); }
    catch (e) { apr3 = e.approval_id; }
    decideApproval(db, apr3, { decision: 'approve', verifiedActor: 'human:ui' });
    db.prepare("UPDATE approvals SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(apr3);
    assert.equal(expireStaleApprovals(db), 1);
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(apr3).status, 'expired');
  } finally {
    db.close();
  }

  // M-13: Multi-byte UTF-8 split across Buffer chunks in runProcess & HTTP body
  const splitRes = await runProcess(process.execPath, ['-e', 'const b=Buffer.from("中文测试","utf8"); process.stdout.write(b.subarray(0,2)); setTimeout(()=>{ process.stdout.write(b.subarray(2,5)); setTimeout(()=>process.stdout.write(b.subarray(5)),15); },15);'], { stepMs: 5000, totalMs: 5000 });
  assert.equal(splitRes.stdout, '中文测试');
  assert.ok(!splitRes.stdout.includes('\uFFFD'));

  const dbHttp = openDb(':memory:');
  const { server } = createHttpServer(dbHttp, { port: 0, host: '127.0.0.1', dataDir: os.tmpdir(), statusDir: os.tmpdir(), appRoot: os.tmpdir(), workspaceRoot: os.tmpdir(), mailUrl: 'http://127.0.0.1:1', integrations: {} }, { startLoop: false });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const rawBody = Buffer.from(JSON.stringify({ prompt: '中文边界测试', execute: false }), 'utf8');
    const resp = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, path: '/api/runs', method: 'POST',
        headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': rawBody.length },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      const mid = rawBody.indexOf(0xe4) + 1;
      req.write(rawBody.subarray(0, mid));
      setTimeout(() => req.end(rawBody.subarray(mid)), 10);
    });
    assert.equal(resp.status, 201);
    assert.equal(resp.body.task.prompt, '中文边界测试');
  } finally {
    server.close();
    dbHttp.close();
  }

  // M-14: WriteHub fact-lock preserves ok:false and strictly validates verdict field types (rejects "", false, [], -1, floats, non-boolean passed, explicit null)
  const whSrv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const parsed = JSON.parse(b);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (parsed.text.includes('CASE_OK_FALSE')) res.end(JSON.stringify({ ok: false, error: 'backend_failed' }));
      else if (parsed.text.includes('CASE_EMPTY_STR')) res.end(JSON.stringify({ blocking_count: '' }));
      else if (parsed.text.includes('CASE_BOOL_BLOCK')) res.end(JSON.stringify({ blocking_count: false }));
      else if (parsed.text.includes('CASE_ARR_BLOCK')) res.end(JSON.stringify({ blocking_count: [] }));
      else if (parsed.text.includes('CASE_NEG_BLOCK')) res.end(JSON.stringify({ blocking_count: -1 }));
      else if (parsed.text.includes('CASE_FLOAT_BLOCK')) res.end(JSON.stringify({ blocking_count: 1.5 }));
      else if (parsed.text.includes('CASE_STR_PASSED')) res.end(JSON.stringify({ passed: 'true' }));
      else if (parsed.text.includes('CASE_NULL_PASSED')) res.end(JSON.stringify({ passed: null, blocking_count: 0 }));
      else if (parsed.text.includes('CASE_NULL_BLOCK')) res.end(JSON.stringify({ passed: true, blocking_count: null }));
      else res.end(JSON.stringify({ note: 'missing verdict fields' }));
    });
  });
  await new Promise((r) => whSrv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${whSrv.address().port}`;
    const rFalse = await checkWriteHubFactLock({ draftText: 'CASE_OK_FALSE', evidenceText: 'ev', env: { COLLAB_HUB_WRITEHUB_URL: url } });
    assert.equal(rFalse.ok, false);
    assert.equal(rFalse.passed, false);
    for (const tag of [
      'CASE_MISSING', 'CASE_EMPTY_STR', 'CASE_BOOL_BLOCK', 'CASE_ARR_BLOCK',
      'CASE_NEG_BLOCK', 'CASE_FLOAT_BLOCK', 'CASE_STR_PASSED', 'CASE_NULL_PASSED', 'CASE_NULL_BLOCK',
    ]) {
      const rBad = await checkWriteHubFactLock({ draftText: tag, evidenceText: 'ev', env: { COLLAB_HUB_WRITEHUB_URL: url } });
      assert.equal(rBad.ok, false, `${tag} must fail`);
      assert.equal(rBad.unverified, true, `${tag} must be unverified`);
      assert.equal(rBad.passed, false, `${tag} must NOT pass`);
    }
  } finally {
    whSrv.close();
  }

  // L-02: Native camelCase `PreInvocation` CLI invocation routes cleanly to PreInvocation (NOT SessionStart)
  const cliPath = path.resolve(process.cwd(), 'bin', 'collab-hub.mjs');
  const hookRes = spawnSync(process.execPath, [cliPath, 'hook', 'PreInvocation', '--client', 'antigravity'], {
    input: JSON.stringify({ invocationNum: 0, lastUserInput: '请帮我 review 这次代码改动' }),
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.equal(hookRes.status, 0);
  const parsedHook = JSON.parse(hookRes.stdout.trim());
  assert.ok(Array.isArray(parsedHook.injectSteps), 'PreInvocation must return injectSteps');
  assert.match(parsedHook.injectSteps[0].systemMessage.systemMessage, /Review intent detected/i);
});
