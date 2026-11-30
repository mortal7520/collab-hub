/**
 * CollabHub v4.0 - Deep Multi-Agent Collaboration Core, Security & API Test Suite
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  acknowledgeSteeringNote,
  addSteeringNote,
  auditMemoryFreshness,
  auditRuleParity,
  buildReviewInbox,
  buildTraceReplay,
  detectWorktreeCollisions,
  enqueueDeferredResume,
  estimateMcpSchemaTokenBudget,
  evaluateParallelismFit,
  listHandoffContracts,
  listSteeringNotes,
  markSteeringNoteApplied,
  recommendRerouteForTask,
  scanDiffForTestTampering,
  setBatchBudget,
  validateAndSaveHandoffContract,
} from '../src/collab-v4.mjs';
import { createApprovalRequest } from '../src/approval-gates.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import { openHubDb, upsertMemberStatus } from '../src/db.mjs';
import { upsertAsset, linkAssets } from '../src/dual-graph.mjs';
import { dispatchBackgroundTask } from '../src/executors.mjs';
import { registerMcpServer } from '../src/mcp-hub.mjs';
import { writeMemoryNote } from '../src/memory.mjs';
import { createWorktree } from '../src/worktree.mjs';

function makeTempDir(prefix = 'collabhub-v4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('v4.0 Backend Core: handoffs, mid-flight steering, test-tampering, collisions, memory freshness, rule parity, budgets & HTTP routes', async () => {
  const tmp = makeTempDir('ch-v4-core-');
  const db = openHubDb(':memory:');
  let server = null;

  try {
    const ws = path.join(tmp.dir, 'ws');
    const proj = path.join(ws, 'demo-proj');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'src', 'api.mjs'), 'export const api = 1;\n');
    fs.writeFileSync(path.join(proj, 'src', 'core.mjs'), 'export const core = 1;\n');
    fs.writeFileSync(path.join(proj, 'src', 'ui.mjs'), 'export const ui = 1;\n');
    fs.writeFileSync(path.join(proj, 'AGENTS.md'), '# Rules\nUse git worktree and run tests without secrets via collab-hub.\n');
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Rules\nUse git worktree and run tests without secrets via collab-hub.\n');

    const nowIso = new Date().toISOString();
    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'Ready' });
    upsertMemberStatus(db, { member: 'claude', channel: 'desktop-native', state: 'cooldown', cooldownUntil: new Date(Date.now() + 60000).toISOString(), detail: '429 cooldown' });
    upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'idle', detail: 'WSL Ready' });

    const insTask = db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insTask.run('t_v4_1', 'batch_v4_1', proj, 'codex', 'implementer', 'desktop-native', 'Implement API', 'Write API', 'running', JSON.stringify({ usage: { total_tokens: 90000, cost_usd: 1.5 } }), nowIso, nowIso);
    insTask.run('t_v4_2', 'batch_v4_1', proj, 'claude', 'reviewer', 'claude-cli', 'UI verify', 'Verify UI', 'failed', JSON.stringify({ usage: { total_tokens: 20000, cost_usd: 0.4 } }), nowIso, nowIso);

    // 1. Typed Handoff Contracts
    const badHandoff = validateAndSaveHandoffContract(db, {
      fromTaskId: 't_v4_1',
      toTaskId: 't_v4_2',
      batchId: 'batch_v4_1',
      filesTouched: ['src/api.mjs'],
      verificationProof: { command: 'node --test', exit_code: 1 },
      openRisks: [],
    });
    assert.equal(badHandoff.validation_status, 'rejected');
    assert.ok(badHandoff.validation_errors.includes('nonzero_exit_requires_open_risks'));

    const goodHandoff = validateAndSaveHandoffContract(db, {
      fromTaskId: 't_v4_1',
      toTaskId: 't_v4_2',
      batchId: 'batch_v4_1',
      filesTouched: ['src/api.mjs'],
      contractChanges: ['Added POST /api/tasks/steer'],
      verificationProof: { command: 'node --test', exit_code: 0, summary: '12/12 pass' },
    });
    assert.equal(goodHandoff.validation_status, 'valid');
    assert.equal(listHandoffContracts(db, { batchId: 'batch_v4_1' }).length, 2);

    // 2. Mid-flight steering
    const steer = addSteeringNote(db, { taskId: 't_v4_1', priority: 'urgent', instruction: 'Return HTTP 409 on locked states.' });
    assert.equal(steer.status, 'pending');
    assert.equal(listSteeringNotes(db, { taskId: 't_v4_1' }).length, 1);

    // 3. Test-tampering detector
    const cleanDiff = '+++ b/test/app.test.mjs\n+assert.equal(1, 1);\n';
    assert.equal(scanDiffForTestTampering(cleanDiff).tampered, false);
    const tamperedDiff = '+++ b/test/app.test.mjs\n+test.skip("skip flaky", () => {});\n+// assert.equal(res.status, 200);\n';
    const tampRes = scanDiffForTestTampering(tamperedDiff);
    assert.equal(tampRes.tampered, true);
    assert.equal(tampRes.severity, 'high');
    assert.ok(tampRes.findings.some((f) => f.rule === 'skipped_test_added'));

    // 4. Parallelism Fit & Shared Asset Collisions
    const projName = path.basename(proj);
    const aApi = upsertAsset(db, { project: projName, kind: 'module', name: 'api.mjs', refPath: 'src/api.mjs' });
    const aCore = upsertAsset(db, { project: projName, kind: 'module', name: 'core.mjs', refPath: 'src/core.mjs' });
    const aUi = upsertAsset(db, { project: projName, kind: 'module', name: 'ui.mjs', refPath: 'src/ui.mjs' });
    linkAssets(db, { fromAssetId: aApi.asset_id, toAssetId: aCore.asset_id, relation: 'depends_on' });
    linkAssets(db, { fromAssetId: aUi.asset_id, toAssetId: aCore.asset_id, relation: 'depends_on' });
    const fit = evaluateParallelismFit(db, { projectDir: proj, files: ['src/api.mjs', 'src/ui.mjs'], agentsCount: 2 });
    assert.ok(fit.coupling_score >= 22);
    assert.ok(fit.shared_hubs.some((h) => h.path === 'src/core.mjs'));

    // 5. Batch Budgets (warning + paused)
    const bud = setBatchBudget(db, { batchId: 'batch_v4_1', projectDir: proj, maxTokens: 120000, maxCostUsd: 5, maxLoopSteps: 10 });
    assert.equal(bud.spent_tokens, 110000);
    assert.equal(bud.status, 'warning_80');
    const budPause = setBatchBudget(db, { batchId: 'batch_v4_1', projectDir: proj, maxTokens: 100000, maxCostUsd: 5, maxLoopSteps: 10 });
    assert.equal(budPause.status, 'paused_budget');

    // 6. Memory Freshness & Rule Parity
    writeMemoryNote(db, { project: projName, slug: 'stale-ref', title: 'Stale', content: 'See src/deleted-file.mjs', trustTier: 'observed', skipExport: true });
    writeMemoryNote(db, { project: projName, slug: 'fresh-ref', title: 'Fresh', content: 'See src/api.mjs', trustTier: 'verified', skipExport: true });
    const freshAudit = auditMemoryFreshness(db, { projectDir: proj, project: projName });
    assert.equal(freshAudit.stale_count, 1);
    const parity = auditRuleParity({ projectDir: proj });
    assert.equal(parity.in_sync, true);
    assert.deepEqual(parity.missing_core, ['GEMINI.md']);

    // 7. Review Inbox, Reroute Advisor, Deferred Resumes, Trace Replay & MCP Token Budget
    const reroute = recommendRerouteForTask(db, 't_v4_2');
    assert.ok(reroute && reroute.suggested_member === 'dsh');
    const def = enqueueDeferredResume(db, { taskId: 't_v4_2', member: 'claude', autoResume: true, fallbackMember: 'dsh' });
    assert.equal(def.auto_resume, 1);

    const inbox = buildReviewInbox(db, { projectDir: proj });
    assert.ok(inbox.counts.p0 >= 2);
    assert.ok(inbox.p0.some((x) => x.kind === 'rejected_handoff'));
    assert.ok(inbox.p0.some((x) => x.kind === 'budget_paused'));

    const trace = buildTraceReplay(db, { batchId: 'batch_v4_1' });
    assert.equal(trace.tasks_count, 2);
    assert.ok(trace.steps.some((s) => s.kind === 'steering'));
    assert.ok(trace.steps.some((s) => s.kind === 'handoff_contract'));

    const mcpBudget = estimateMcpSchemaTokenBudget(db);
    assert.ok(Array.isArray(mcpBudget.servers));
    assert.equal(mcpBudget.option_paralysis_threshold, 30);

    // 8. HTTP /api/v4/* routes, CSRF check & /v4-assets/ traversal jail
    server = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false, dispatchDeps: { workspaceRoot: ws } });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const demo = await fetch(`http://127.0.0.1:${port}/api/v4/demo-bundle`).then((r) => r.json());
    assert.ok(demo.review_inbox && demo.mcp_token_budget);

    const csrfBlocked = await fetch(`http://127.0.0.1:${port}/api/tasks/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: 't_v4_1', instruction: 'No CSRF' }),
    });
    assert.equal(csrfBlocked.status, 403);

    const steerOk = await fetch(`http://127.0.0.1:${port}/api/tasks/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify({ task_id: 't_v4_1', priority: 'urgent', instruction: 'Add timeout guard' }),
    });
    assert.equal(steerOk.status, 200);

    const trav = await fetch(`http://127.0.0.1:${port}/v4-assets/..%2f..%2fpackage.json`);
    assert.equal(trav.status, 404);

    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 320);

    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
    const distHtmlPath = path.join(repoRoot, 'public', 'dist', 'index.html');
    assert.equal(fs.existsSync(distHtmlPath), true, 'public/dist/index.html must exist for v4 workbench');
    const distHtml = fs.readFileSync(distHtmlPath, 'utf8');
    assert.match(distHtml, /<meta[^>]+name=["']viewport["']/i);
    assert.equal(distHtml.includes('\u00b7'), false);
    const pagesYml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'pages.yml'), 'utf8');
    assert.equal(pagesYml.includes('public/dist'), true);
    assert.equal(pagesYml.includes('excalidraw-assets'), true);
    assert.equal(pagesYml.includes('npm --prefix web ci'), true);
    assert.equal(pagesYml.includes('npm --prefix web run build'), true);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});

function initTempGitRepo(dir, files = { 'src/shared.mjs': 'export const shared = 1;\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@collab-hub.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'CollabHub Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['checkout', '-B', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('v4.0 Codex Regression Guards: worktree dispatch, paused batch budget, scoped inbox, git diff verification, repo collision isolation, SQL trace pushdown, steer semantics & MCP counts', async () => {
  const tmp = makeTempDir('ch-v4-codex-');
  const db = openHubDb(':memory:');
  let server = null;

  try {
    const ws = path.join(tmp.dir, 'ws');
    const wts = path.join(tmp.dir, 'wts');
    const repoA = path.join(ws, 'repo-a');
    const repoB = path.join(ws, 'repo-b');
    initTempGitRepo(repoA, { 'src/shared.mjs': 'export const s = 1;\n', 'src/index.mjs': 'export const i = 1;\n' });
    initTempGitRepo(repoB, { 'src/shared.mjs': 'export const s = 2;\n', 'src/index.mjs': 'export const i = 2;\n' });

    const nowIso = new Date().toISOString();
    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'Ready' });
    upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'idle', detail: 'WSL Ready' });

    // 1. Strict handoff contract verification against real Git state
    const cleanRejected = validateAndSaveHandoffContract(db, {
      fromTaskId: 't_clean_reject',
      filesTouched: ['src/shared.mjs'],
      verificationProof: { command: 'node --test', exit_code: 0 },
      verifyAgainstGitDiff: true,
      projectDir: repoA,
    });
    assert.equal(cleanRejected.validation_status, 'rejected');
    assert.ok(cleanRejected.validation_errors.some((e) => e.startsWith('files_not_in_git_diff:')));

    const missingRejected = validateAndSaveHandoffContract(db, {
      fromTaskId: 't_missing_reject',
      filesTouched: ['src/does-not-exist.mjs'],
      verificationProof: { command: 'node --test', exit_code: 0 },
      verifyAgainstGitDiff: true,
      projectDir: repoA,
    });
    assert.equal(missingRejected.validation_status, 'rejected');
    assert.ok(missingRejected.validation_errors.some((e) => e.startsWith('files_not_found_in_workspace:')));

    fs.writeFileSync(path.join(repoA, 'src/shared.mjs'), 'export const s = 10;\n');
    const dirtyAccepted = validateAndSaveHandoffContract(db, {
      fromTaskId: 't_dirty_ok',
      filesTouched: ['src/shared.mjs'],
      verificationProof: { command: 'node --test', exit_code: 0 },
      verifyAgainstGitDiff: true,
      projectDir: repoA,
    });
    assert.equal(dirtyAccepted.validation_status, 'valid');
    execFileSync('git', ['checkout', '--', 'src/shared.mjs'], { cwd: repoA, stdio: 'ignore' });

    // 2. Worktree collision isolation across separate repos + committed+dirty union within same repo
    const wtA1 = createWorktree(db, { repoDir: repoA, taskId: 'wt_a1', member: 'dsh', worktreeRoot: wts, workspaceRoot: ws });
    const wtA2 = createWorktree(db, { repoDir: repoA, taskId: 'wt_a2', member: 'codex', worktreeRoot: wts, workspaceRoot: ws });
    const wtB1 = createWorktree(db, { repoDir: repoB, taskId: 'wt_b1', member: 'dsh', worktreeRoot: wts, workspaceRoot: ws });

    // wtA1 commits src/shared.mjs AND leaves an unrelated dirty file src/extra.txt
    fs.writeFileSync(path.join(wtA1.worktree_path, 'src/shared.mjs'), 'export const s = 11;\n');
    execFileSync('git', ['add', 'src/shared.mjs'], { cwd: wtA1.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'touch shared'], { cwd: wtA1.worktree_path, stdio: 'ignore' });
    fs.writeFileSync(path.join(wtA1.worktree_path, 'dirty-only.txt'), 'dirty note\n');

    // wtA2 touches src/shared.mjs (same repo -> MUST collide with wtA1 even though wtA1 has dirty-only.txt!)
    fs.writeFileSync(path.join(wtA2.worktree_path, 'src/shared.mjs'), 'export const s = 12;\n');
    // wtB1 touches src/index.mjs in repoB (different repo -> must NEVER collide with wtA1/wtA2 even if wtA1 also touched index.mjs)
    fs.writeFileSync(path.join(wtA1.worktree_path, 'src/index.mjs'), 'export const i = 100;\n');
    fs.writeFileSync(path.join(wtB1.worktree_path, 'src/index.mjs'), 'export const i = 200;\n');

    const globalCollisions = detectWorktreeCollisions(db);
    assert.equal(globalCollisions.collision_count, 1);
    assert.deepEqual(globalCollisions.collisions[0].direct_files, ['src/shared.mjs']);
    assert.equal(detectWorktreeCollisions(db, { projectDir: repoB }).collision_count, 0);

    // 3. Project-scoped Review Inbox isolation
    const insTask = db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insTask.run('t_scope_a', 'batch_a', repoA, 'dsh', 'implementer', 'dsh-baton', 'Task A done', 'Done A', 'completed', '{}', nowIso, nowIso);
    insTask.run('t_scope_b', 'batch_b', repoB, 'codex', 'implementer', 'desktop-native', 'Task B failed', 'Fail B', 'failed', JSON.stringify({ usage: { total_tokens: 99000 } }), nowIso, nowIso);
    createApprovalRequest(db, {
      actionType: 'task_dispatch',
      riskLevel: 'high',
      actor: 'codex',
      member: 'codex',
      projectDir: repoB,
      summary: 'Repo B high risk merge',
      payloadSha256: 'deadbeef'.repeat(8),
    });
    setBatchBudget(db, { batchId: 'batch_b', projectDir: repoB, maxTokens: 50000, maxLoopSteps: 5 });

    const inboxA = buildReviewInbox(db, { projectDir: repoA });
    assert.equal(inboxA.p0.length, 0, 'repoB approvals and paused budgets must not leak into repoA inbox');
    assert.equal(inboxA.p1.some((x) => x.kind === 'worktree_collision'), true);
    assert.equal(inboxA.p2.some((x) => x.task_id === 't_scope_a'), true);
    assert.equal(inboxA.p2.some((x) => x.task_id === 't_scope_b'), false);

    // 4. Paused Batch Budget circuit breaker blocks dispatchBackgroundTask + HTTP 409
    await assert.rejects(() => dispatchBackgroundTask(db, {
      taskId: 't_blocked_batch',
      batchId: 'batch_b',
      member: 'dsh',
      role: 'reviewer',
      projectDir: repoB,
      prompt: 'Should be blocked by batch_b pause',
    }, {
      workspaceRoot: ws,
      extraRoots: [wts],
      callBaton: async () => ({ run_id: 'should-never-run', session_id: 'never' }),
    }), /BATCH_BUDGET_EXCEEDED/);

    // 5. Trace Replay SQL pushdown survives 320 unrelated events
    insTask.run('t_trace_old', 'batch_trace_old', repoA, 'dsh', 'reviewer', 'dsh-baton', 'Target Trace', 'Trace prompt', 'running', '{}', nowIso, nowIso);
    db.prepare(`INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`).run(
      't_trace_old', 'task.target_marker', 'dsh', '{}', '2026-01-01T00:00:00.000Z',
    );
    const insEv = db.prepare(`INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`);
    for (let k = 0; k < 320; k += 1) {
      insEv.run('t_scope_a', 'noise.event', 'codex', '{}', new Date(Date.now() + k * 10).toISOString());
    }
    const replay = buildTraceReplay(db, { taskId: 't_trace_old' });
    assert.ok(replay.steps.some((s) => s.state === 'task.target_marker'));

    // 6. Steering acknowledge vs applied semantics + idempotency key deduplication
    const s1 = addSteeringNote(db, {
      taskId: 't_trace_old',
      instruction: 'Check rate limiter before merge.',
      idempotencyKey: 'idem-steer-001',
    });
    const s2 = addSteeringNote(db, {
      taskId: 't_trace_old',
      instruction: 'Check rate limiter before merge.',
      idempotencyKey: 'idem-steer-001',
    });
    assert.equal(s1.steering_id, s2.steering_id);
    assert.equal(s2.deduplicated, true);
    assert.equal(listSteeringNotes(db, { taskId: 't_trace_old' }).length, 1);

    const acked = acknowledgeSteeringNote(db, s1.steering_id);
    assert.equal(acked.status, 'acknowledged');
    assert.equal(acked.applied_at, null);
    const applied = markSteeringNoteApplied(db, s1.steering_id, 'dsh');
    assert.equal(applied.status, 'applied');
    assert.ok(applied.applied_at);

    // 7. MCP schema token budget uses measured last_probe_tools_count (including 47 and 0)
    registerMcpServer(db, { id: 'big-probed', name: 'Big Probed MCP', transport: 'stdio', command: 'node', args: ['-v'] });
    registerMcpServer(db, { id: 'empty-probed', name: 'Empty Probed MCP', transport: 'stdio', command: 'node', args: ['-v'] });
    db.prepare('UPDATE mcp_servers SET last_probe_tools_count = ? WHERE server_id = ?').run(47, 'big-probed');
    db.prepare('UPDATE mcp_servers SET last_probe_tools_count = ? WHERE server_id = ?').run(0, 'empty-probed');
    const mcpBudget = estimateMcpSchemaTokenBudget(db, { mcpClientSpecs: [] });
    const bigRow = mcpBudget.servers.find((x) => x.id === 'big-probed');
    const emptyRow = mcpBudget.servers.find((x) => x.id === 'empty-probed');
    assert.equal(bigRow?.tools_count, 47);
    assert.equal(bigRow?.measured, true);
    assert.equal(emptyRow?.tools_count, 0);
    assert.equal(mcpBudget.option_paralysis_warning, true);

    // 8. HTTP POST /api/tasks/dispatch honors worktree:true AND returns 409 on paused batch
    let batonCalled = false;
    server = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      autoPoller: false,
      dispatchDeps: {
        workspaceRoot: ws,
        worktreeRoot: wts,
        extraRoots: [wts],
        callBaton: async ({ taskId }) => {
          batonCalled = true;
          return { run_id: `run_${taskId}`, session_id: `sess_${taskId}` };
        },
        sendMail: async () => ({ message_id: null }),
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1', Origin: base };

    const wtDispatchRes = await fetch(`${base}/api/tasks/dispatch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        task_id: 't_http_wt',
        member: 'dsh',
        role: 'implementer',
        project_dir: repoA,
        title: 'Worktree HTTP dispatch',
        prompt: 'Edit src/shared.mjs safely inside worktree',
        worktree: true,
      }),
    });
    assert.equal(wtDispatchRes.status, 200);
    const wtBody = await wtDispatchRes.json();
    assert.equal(batonCalled, true);
    assert.ok(wtBody.task?.worktree_path);
    assert.equal(wtBody.task?.branch_name, 'collab/dsh/t_http_wt');
    assert.ok(wtBody.worktree?.isolated_port >= 10000);

    const pausedRes = await fetch(`${base}/api/tasks/dispatch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        task_id: 't_http_paused',
        batch_id: 'batch_b',
        member: 'dsh',
        role: 'reviewer',
        project_dir: repoB,
        title: 'Blocked dispatch',
        prompt: 'Should reject HTTP 409',
      }),
    });
    assert.equal(pausedRes.status, 409);
  } finally {
    if (server) await server.shutdown();
    db.close();
    tmp.cleanup();
  }
});
