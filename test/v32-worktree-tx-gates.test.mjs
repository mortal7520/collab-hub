/**
 * CollabHub v3.2 — Codex Rounds 3–7/8 Adversarial Remediations:
 * Phase-2 rollback & lock contention recovery, SAVEPOINT/ROLLBACK TO TX tracking,
 * reconcileWorktreeMerge hardening, MCP empty allowlists, Unicode asset migration,
 * and pre-send mail/room lease durability.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  claimApprovalForExecutionTx, computeApprovalPayloadHash, createApprovalRequest,
  decideApprovalRequest, deleteExecutionBrake,
} from '../src/approval-gates.mjs';
import { logEvent } from '../src/db.mjs';
import {
  completeIntent, getMissionGraph, linkAssets, linkExplorationNodes, listAssets,
  recordEvidenceReceipt, scanProjectAssets, upsertAsset, upsertExplorationNode,
  verifyFindingWithReceipt,
} from '../src/dual-graph.mjs';
import { hubBus } from '../src/event-bus.mjs';
import {
  cancelTask, dispatchBackgroundTask, pollBackgroundTask,
  reconcilePreSendDispatchRollbacks, sweepOrphanTasks,
} from '../src/executors.mjs';
import { releaseMailPaths } from '../src/mail-sync.mjs';
import { getToolsForProfile } from '../src/mcp-server.mjs';
import { recordImprovementItem } from '../src/self-evolution.mjs';
import { mergeWorktree, reconcileWorktreeMerge } from '../src/worktree.mjs';
import {
  activeClaimCountDb, approvalStatus, approveGatedDispatch, claimApprovalToken,
  cleanupCount, countEvents, countRows, createRoom, deferred, dshTask,
  expectApprovalRequired, gitExec, initGitRepo, insertRawTask, makeDispatchDeps,
  mockMailRpc, okMailDeps, saveGate, seedAgents, setupReviewedWorktree, sleepMs,
  withTempTrigger, withTestScope, writeText, wtRow,
} from './v32-helpers.mjs';

test('v3.2 Codex Round 3 Adversarial Remediations (6 Final Fixes)', () => withTestScope('collabhub-v32-r3-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  const r3Author = { email: 'v32r3@test.local', name: 'V32 R3' };
  initGitRepo(tmp.proj, r3Author);
  const srv = await s.startServer(db, {
    dispatchDeps: { ...makeDispatchDeps(tmp), callBaton: async () => ({ run_id: 'hrun-v32-r3', session_id: 'sess-r3' }) },
  });

  // 1. NEW P1-A: Phase 2 write failure releases claimed approval AND mail leases & deletes task
  const impFail = recordImprovementItem(db, { source: 'manual', category: 'reliability', severity: 'high', project: 'sample-service', title: 'Phase 2 failure cleanup check' });
  const brkPh2 = saveGate(db, 'Gate Phase 2 trigger failure', { targetPattern: '*Phase2Fail*' });
  const ph2Inp = { taskId: 'ch_ph2_fail', member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'Phase2Fail run', prompt: 'Verify Phase 2 cleanup', upgradeItemId: impFail.item_id, reservePaths: ['src/server.mjs'] };
  const aprPh2 = await approveGatedDispatch(db, ph2Inp, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });

  let reserveCalls = 0;
  let releaseCalls = 0;
  let sendCalls = 0;
  await withTempTrigger(
    db, 'fail_imp_phase2', `BEFORE UPDATE OF linked_task_id ON improvement_items WHEN NEW.item_id = '${impFail.item_id}' BEGIN SELECT RAISE(ABORT, 'simulated Phase 2 SQL failure'); END;`,
    () => assert.rejects(
      () => dispatchBackgroundTask(db, { ...ph2Inp, approvalId: aprPh2 }, {
        workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
        reserveMailPaths: async () => { reserveCalls += 1; return { synced: true, has_conflicts: false }; },
        releaseMailPaths: async () => { releaseCalls += 1; },
        callBaton: async () => { sendCalls += 1; return { run_id: 'unexpected' }; },
      }),
      /simulated Phase 2 SQL failure/,
    ),
  );
  assert.equal(reserveCalls, 1);
  assert.equal(releaseCalls, 1, 'Phase 2 failure must release acquired mail leases');
  assert.equal(sendCalls, 0);
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?', 'ch_ph2_fail'), 0);
  assert.equal(approvalStatus(db, aprPh2), 'approved');
  deleteExecutionBrake(db, brkPh2.brake_id);

  // 2. NEW P1-B: SAVEPOINT / ROLLBACK TO suppresses rolled-back events & subscriber throw does not mask COMMIT
  const seenTypes = [];
  const offSave = s.onBus((ev) => { if (String(ev.type).startsWith('fixture.')) seenTypes.push(ev.type); });
  db.exec('BEGIN IMMEDIATE; SAVEPOINT child;');
  logEvent(db, { eventType: 'fixture.undone', actor: 'test', payload: { ok: false } });
  db.exec('ROLLBACK TO child; RELEASE child;');
  logEvent(db, { eventType: 'fixture.kept', actor: 'test', payload: { ok: true } });
  db.exec('COMMIT;');
  assert.deepEqual(seenTypes, ['fixture.kept']);
  assert.equal(countEvents(db, 'fixture.undone'), 0);
  assert.equal(countEvents(db, 'fixture.kept'), 1);
  offSave();

  const offThrow = s.onBus((ev) => { if (ev.type === 'fixture.sub_throw') throw new Error('boom subscriber'); });
  db.exec('BEGIN IMMEDIATE;');
  logEvent(db, { eventType: 'fixture.sub_throw', actor: 'test', payload: { ok: true } });
  assert.doesNotThrow(() => db.exec('COMMIT;'));
  assert.equal(countEvents(db, 'fixture.sub_throw'), 1);
  offThrow();

  // 3. P1-1: Empty allowlist returns 0 tools & HTTP /mcp never inherits COLLAB_HUB_MCP_OPERATOR=1
  assert.equal(getToolsForProfile('core', []).length, 0, 'empty allowlist must return 0 tools');
  s.patchEnv('COLLAB_HUB_MCP_OPERATOR', '1');
  const httpOpApr = createApprovalRequest(db, { actionType: 'task_dispatch', summary: 'HTTP env isolation check', payloadSha256: 'f'.repeat(64), member: 'dsh', projectDir: tmp.proj });
  const initHttp = await srv.post('/mcp?profile=full', { jsonrpc: '2.0', id: 301, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, { csrf: false });
  const tryApproveHttp = await srv.post('/mcp?profile=full', {
    jsonrpc: '2.0', id: 302, method: 'tools/call',
    params: { name: 'collab_approvals', arguments: { action: 'approve', approval_id: httpOpApr.approval_id } },
  }, { csrf: false, headers: { 'Mcp-Session-Id': initHttp.headers.get('mcp-session-id') } });
  assert.equal(tryApproveHttp.json.result.isError, true);
  assert.equal(tryApproveHttp.json.result.structuredContent?.code, 'OPERATOR_AUTHORITY_REQUIRED');

  // 4. P1-4: reconcileWorktreeMerge checks base_ref branch (ignores switched branch) & rejects wrong approvalId
  const { sha: wtBrSha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r3_branch', file: 'R3.md', content: 'branch isolation\n', commitMsg: 'r3 branch check', gitAuthor: r3Author });

  const brkR3Merge = saveGate(db, 'Gate r3 reconcile binding', { actionTypes: ['worktree_merge'] });
  const { err: brErr } = await expectApprovalRequired(() => mergeWorktree(db, { taskId: 'wt_r3_branch', confirmed: true }));
  const aprBrObj = brErr.approval;
  decideApprovalRequest(db, { approvalId: aprBrObj.approval_id, decision: 'approve', decidedBy: 'ops' });
  claimApprovalForExecutionTx(db, { approvalId: aprBrObj.approval_id, expectedActionType: 'worktree_merge', expectedPayloadSha256: aprBrObj.payload_sha256 });

  const foreignApr = claimApprovalToken(db, {
    actionType: 'worktree_merge', summary: 'Wrong worktree token', payloadSha256: '1'.repeat(64), projectDir: tmp.proj,
    payloadPreview: { task_id: 'wt_some_other', repo_dir: tmp.proj, base_ref: 'main', head_sha: wtBrSha },
  });
  assert.throws(() => reconcileWorktreeMerge(db, { taskId: 'wt_r3_branch', approvalId: foreignApr.approval_id }), (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH');

  gitExec(tmp.proj, ['checkout', '-b', 'side-only']);
  gitExec(tmp.proj, ['merge', '--no-ff', wtBrSha, '-m', 'merge into side-only only']);
  const sideRec = reconcileWorktreeMerge(db, { taskId: 'wt_r3_branch', approvalId: aprBrObj.approval_id });
  assert.equal(sideRec.outcome, 'not_merged_released');
  assert.equal(sideRec.approval_status, 'approved');
  gitExec(tmp.proj, ['checkout', 'main']);
  deleteExecutionBrake(db, brkR3Merge.brake_id);

  // 5. P1-10: upsertExplorationNode rejects cross-project updates on existing findings
  const fAlpha = upsertExplorationNode(db, { missionId: 'mis_r3_p', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding' });
  const rAlpha = recordEvidenceReceipt(db, { missionId: 'mis_r3_p', project: 'alpha', kind: 'test_run', actor: 'codex', summary: 'Alpha proof' });
  verifyFindingWithReceipt(db, { findingNodeId: fAlpha.node_id, receiptId: rAlpha.receipt_id });
  assert.throws(
    () => upsertExplorationNode(db, { nodeId: fAlpha.node_id, missionId: 'mis_r3_p', project: 'beta', kind: 'finding', title: 'Moved across projects', status: 'verified' }),
    (err) => err.code === 'NODE_PROJECT_MISMATCH',
  );
  assert.equal(db.prepare('SELECT project FROM exploration_nodes WHERE node_id = ?').get(fAlpha.node_id).project, 'alpha');

  // 6. P2 / P1-6: scanProjectAssets excludes symlink/junction non-code docs (secret.md)
  const extDocDir = s.mkDir('external-docs');
  writeText(path.join(extDocDir, 'secret.md'), '# Outside doc\n');
  fs.symlinkSync(extDocDir, path.join(tmp.proj, 'ext-doc-dir'), 'junction');
  scanProjectAssets(db, { projectDir: tmp.proj, project: 'r3-noncode-jail', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.ok(listAssets(db, { project: 'r3-noncode-jail' }).assets.every((a) => !String(a.ref_path || '').includes('secret.md') && !String(a.ref_path || '').includes('ext-doc-dir')));
}));

test('v3.2 Codex Round 4 Adversarial Remediations (9 Fixes)', () => withTestScope('collabhub-v32-r4-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  const r4Author = { email: 'v32r4@test.local', name: 'V32 R4' };
  initGitRepo(tmp.proj, r4Author);
  const srv = await s.startServer(db, {
    dispatchDeps: { ...makeDispatchDeps(tmp), callBaton: async () => ({ run_id: 'hrun-v32-r4', session_id: 'sess-r4' }) },
  });

  // 1. R4-P1-1: Phase-2 BEGIN IMMEDIATE lock contention releases external leases & recovers cleanly after lock release
  const lockDbPath = s.dbPath('lock-race.sqlite');
  const lockDb = s.openDb(lockDbPath);
  seedAgents(lockDb);
  const writerConn = s.openRawDb(lockDbPath);
  lockDb.exec('PRAGMA busy_timeout = 20;');
  const lockItem = recordImprovementItem(lockDb, { title: 'R4 Phase-2 lock probe', category: 'reliability' });
  saveGate(lockDb, 'r4 lock gate');
  const lockInput = { taskId: 'r4_lock_task', member: 'dsh', role: 'tester', projectDir: tmp.proj, prompt: 'Audit lock recovery', reservePaths: ['src/index.mjs'], injectGuardrails: false, upgradeItemId: lockItem.item_id };
  let sends = 0;
  let reserves = 0;
  let releases = 0;
  const lockDeps = {
    workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
    reserveMailPaths: async () => { reserves += 1; writerConn.exec('BEGIN IMMEDIATE;'); return { synced: true, has_conflicts: false, granted: [{ id: 401 }] }; },
    releaseMailPaths: async () => { releases += 1; },
    callBaton: async () => { sends += 1; return { run_id: 'dsh_r4_ok', session_id: 'sess_r4' }; },
  };
  const aprLockId = await approveGatedDispatch(lockDb, lockInput, lockDeps);
  await assert.rejects(() => dispatchBackgroundTask(lockDb, { ...lockInput, approvalId: aprLockId }, lockDeps), (err) => /locked/i.test(String(err.message)) && err.rollback_pending === true);
  assert.equal(reserves, 1);
  assert.equal(releases, 1);
  assert.equal(sends, 0);

  try { writerConn.exec('ROLLBACK;'); } catch {}
  const retriedTask = await dispatchBackgroundTask(lockDb, { ...lockInput, approvalId: aprLockId }, { ...lockDeps, reserveMailPaths: async () => ({ synced: true, has_conflicts: false }) });
  assert.equal(retriedTask.state, 'running');
  assert.equal(sends, 1);
  assert.equal(approvalStatus(lockDb, aprLockId), 'consumed');
  assert.equal(countRows(lockDb, 'SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?', 'r4_lock_task'), 1);

  const manualApr = claimApprovalToken(lockDb, { actionType: 'task_dispatch', summary: 'Sweep leftover test', payloadSha256: 'a'.repeat(64), projectDir: tmp.proj });
  const nowIso = new Date().toISOString();
  lockDb.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, meta_json, dispatch_token, attempted_at, created_at, updated_at)
    VALUES ('r4_dead_presend', ?, 'dsh', 'tester', 'dsh-baton', 'Dead presend', 'p', 'dispatching', ?, 'tok_dead_1', ?, ?, ?)
  `).run(tmp.proj, JSON.stringify({ pre_send_pending: true, pre_send_pid: 9999999, claimed_approval_id: manualApr.approval_id }), nowIso, nowIso, nowIso);
  assert.ok(sweepOrphanTasks(lockDb).pre_send_rolled_back.some((x) => x.task_id === 'r4_dead_presend'));
  assert.equal(countRows(lockDb, 'SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?', 'r4_dead_presend'), 0);
  assert.equal(approvalStatus(lockDb, manualApr.approval_id), 'approved');
  assert.ok(reconcilePreSendDispatchRollbacks(lockDb));

  // 2. R4-P1-2 & R4-P1-3 & R4-P2-4: Authoritative worktree approval binding, MERGE_HEAD precedence, cleaned idempotency
  const { sha: wtR4Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r4_hard', file: 'R4_HARD.md', content: 'worktree r4\n', commitMsg: 'r4 hard commit', gitAuthor: r4Author });

  const partialApr = claimApprovalToken(db, { actionType: 'worktree_merge', summary: 'Partial legacy approval missing fields', payloadSha256: 'b'.repeat(64), projectDir: tmp.proj, payloadPreview: { task_id: 'wt_r4_hard' } });
  assert.throws(() => reconcileWorktreeMerge(db, { taskId: 'wt_r4_hard', approvalId: partialApr.approval_id }), (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH');

  const brkR4 = saveGate(db, 'Gate r4 merge checks', { actionTypes: ['worktree_merge'] });
  const { err: realErr } = await expectApprovalRequired(() => mergeWorktree(db, { taskId: 'wt_r4_hard', confirmed: true }));
  const realAprObj = realErr.approval;
  decideApprovalRequest(db, { approvalId: realAprObj.approval_id, decision: 'approve', decidedBy: 'ops' });
  claimApprovalForExecutionTx(db, { approvalId: realAprObj.approval_id, expectedActionType: 'worktree_merge', expectedPayloadSha256: realAprObj.payload_sha256 });
  gitExec(tmp.proj, ['merge', '--no-ff', wtR4Sha, '-m', 'merge r4 commit']);
  const gitCommonDir = gitExec(tmp.proj, ['rev-parse', '--git-common-dir'], { ignore: false }).trim();
  const mergeHeadFile = path.resolve(tmp.proj, gitCommonDir, 'MERGE_HEAD');
  writeText(mergeHeadFile, `${wtR4Sha}\n`);
  try {
    const mhWin = reconcileWorktreeMerge(db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id });
    assert.equal(mhWin.reconciled, false);
    assert.equal(mhWin.outcome, 'merge_in_progress');
    assert.equal(approvalStatus(db, realAprObj.approval_id), 'executing');
  } finally { try { fs.unlinkSync(mergeHeadFile); } catch {} }

  const finR4 = reconcileWorktreeMerge(db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id, cleanup: true });
  assert.equal(finR4.reconciled, true);
  assert.equal(finR4.outcome, 'merged_finalized');
  assert.equal(finR4.worktree_state, 'cleaned');
  assert.equal(finR4.cleaned, true);
  const receiptsBeforeCleaned = countRows(db, 'SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = ?', 'wt_r4_hard');
  const repeatClean = reconcileWorktreeMerge(db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id, cleanup: true });
  assert.equal(repeatClean.reconciled, true);
  assert.equal(repeatClean.outcome, 'already_cleaned');
  assert.equal(repeatClean.worktree_state, 'cleaned');
  assert.equal(wtRow(db, 'wt_r4_hard').state, 'cleaned');
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = ?', 'wt_r4_hard'), receiptsBeforeCleaned);
  deleteExecutionBrake(db, brkR4.brake_id);

  // 3. R4-P1-4 & R4-P2-5: rollupGoalProgress project isolation & per-project dedupe_key (+ legacy migration)
  const gA = upsertExplorationNode(db, { missionId: 'shared_r4_mis', project: 'alpha', kind: 'goal', dedupeKey: 'smoke', title: 'Alpha Goal' });
  const gB = upsertExplorationNode(db, { missionId: 'shared_r4_mis', project: 'beta', kind: 'goal', dedupeKey: 'smoke', title: 'Beta Goal' });
  assert.notEqual(gA.node_id, gB.node_id);
  const iA = upsertExplorationNode(db, { missionId: 'shared_r4_mis', project: 'alpha', kind: 'intent', ownerAgent: 'codex', title: 'Alpha Intent' });
  const iB = upsertExplorationNode(db, { missionId: 'shared_r4_mis', project: 'beta', kind: 'intent', ownerAgent: 'codex', title: 'Beta Intent' });
  linkExplorationNodes(db, { missionId: 'shared_r4_mis', fromNodeId: gA.node_id, toNodeId: iA.node_id, relation: 'spawns' });
  linkExplorationNodes(db, { missionId: 'shared_r4_mis', fromNodeId: gB.node_id, toNodeId: iB.node_id, relation: 'spawns' });
  const gBBefore = db.prepare('SELECT status, updated_at, meta_json FROM exploration_nodes WHERE node_id = ?').get(gB.node_id);

  await sleepMs(15);
  const compA = completeIntent(db, { nodeId: iA.node_id, ownerAgent: 'codex', summary: 'Alpha completed cleanly' });
  assert.equal(compA.goal_rollups.length, 1);
  assert.equal(compA.goal_rollups[0].goal_id, gA.node_id);
  assert.equal(compA.goal_rollups[0].status, 'achieved');
  assert.deepEqual(db.prepare('SELECT status, updated_at, meta_json FROM exploration_nodes WHERE node_id = ?').get(gB.node_id), gBBefore);

  const migDbPath = s.dbPath('legacy-dedupe-idx.sqlite');
  const preDb = s.openDb(migDbPath);
  preDb.exec('DROP INDEX IF EXISTS idx_exp_nodes_dedupe; CREATE UNIQUE INDEX idx_exp_nodes_dedupe ON exploration_nodes(mission_id, dedupe_key) WHERE dedupe_key IS NOT NULL;');
  s.closeDb(preDb);
  const upgradedDb = s.openDb(migDbPath);
  const m1 = upsertExplorationNode(upgradedDb, { missionId: 'release', project: 'alpha', kind: 'intent', dedupeKey: 'smoke', title: 'Alpha smoke' });
  const m2 = upsertExplorationNode(upgradedDb, { missionId: 'release', project: 'beta', kind: 'intent', dedupeKey: 'smoke', title: 'Beta smoke' });
  assert.notEqual(m1.node_id, m2.node_id);
  assert.equal(countRows(upgradedDb, "SELECT COUNT(*) AS n FROM exploration_nodes WHERE mission_id = 'release' AND dedupe_key = 'smoke'"), 2);

  // 4. R4-P2-1 & R4-P2-2: Outermost SAVEPOINT RELEASE flush & per-listener hubBus isolation
  const seenBus = [];
  let onceCalls = 0;
  const throwingOnce = () => { onceCalls += 1; throw new Error('throwing once listener'); };
  const offPersist = s.onBus(() => { throw new Error('throwing persistent listener'); });
  const offHealthy = s.onBus((ev) => { seenBus.push(ev.type); });
  hubBus.once('hub-event', throwingOnce);
  try {
    db.exec('SAVEPOINT sp_outer;');
    logEvent(db, { eventType: 'r4.savepoint.outer', actor: 'test' });
    assert.equal(seenBus.includes('r4.savepoint.outer'), false);
    db.exec('RELEASE sp_outer;');
    assert.equal(seenBus.filter((t) => t === 'r4.savepoint.outer').length, 1);
    assert.equal(onceCalls, 1);

    db.exec('BEGIN; SAVEPOINT sp_inner;');
    logEvent(db, { eventType: 'r4.savepoint.rolled_back', actor: 'test' });
    db.exec('RELEASE sp_inner;');
    assert.equal(seenBus.includes('r4.savepoint.rolled_back'), false);
    db.exec('ROLLBACK;');
    assert.equal(seenBus.includes('r4.savepoint.rolled_back'), false);
    assert.equal(countEvents(db, 'r4.savepoint.rolled_back'), 0);

    db.exec('BEGIN;');
    logEvent(db, { eventType: 'r4.commit.isolated', actor: 'test' });
    db.exec('COMMIT;');
    assert.equal(seenBus.filter((t) => t === 'r4.commit.isolated').length, 1);
    assert.equal(onceCalls, 1);
  } finally {
    hubBus.off('hub-event', throwingOnce);
    offPersist();
    offHealthy();
  }

  // 5. R4-P2-3: Explicit empty tools allowlist (`?tools=`, COLLAB_HUB_MCP_TOOLS='', `--tools ""`) enforces 0 tools
  const emptyInit = await srv.post('/mcp?profile=full&tools=', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } }, { csrf: false });
  assert.equal(emptyInit.status, 200);
  const emptyHdr = { 'Mcp-Session-Id': emptyInit.headers.get('mcp-session-id') };
  assert.equal((await srv.post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { csrf: false, headers: emptyHdr })).json.result.tools.length, 0);
  const emptyCall = await srv.post('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collab_roster', arguments: {} } }, { csrf: false, headers: emptyHdr });
  assert.equal(emptyCall.json.result.isError, true);
  assert.equal(emptyCall.json.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

  s.patchEnv('COLLAB_HUB_MCP_TOOLS', '');
  const envInit = await srv.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } }, { csrf: false });
  assert.equal((await srv.post('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { csrf: false, headers: { 'Mcp-Session-Id': envInit.headers.get('mcp-session-id') } })).json.result.tools.length, 0);

  const stdioHome = s.mkDir('stdio-empty-tools-home');
  const stdioChild = spawnSync(process.execPath, [path.resolve('bin/collab-hub.mjs'), 'mcp', '--profile', 'full', '--tools', ''], {
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, COLLAB_HUB_HOME: stdioHome, COLLAB_HUB_DB_PATH: path.join(stdioHome, 'hub.db') },
  });
  assert.equal(stdioChild.status, 0);
  const stdioLines = String(stdioChild.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(stdioLines.find((m) => m.id === 2)?.result?.tools?.length, 0);
}));

test('v3.2 Codex Round 5 Adversarial Remediations (8 Fixes)', () => withTestScope('collabhub-v32-r5-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  const r5Author = { email: 'v32r5@test.local', name: 'V32 R5' };
  initGitRepo(tmp.proj, r5Author);

  // 1. R5-P1-1: pollBackgroundTask during pre_send_pending never hijacks dispatch into 'uncertain'
  const gateBrk = saveGate(db, 'r5 gate');
  const pollInput = { taskId: 'r5_poll_wait', member: 'dsh', role: 'tester', projectDir: tmp.proj, prompt: 'Hold during lease', reservePaths: ['README.md'], injectGuardrails: false };
  const leaseGate = deferred();
  const leaseEntered = deferred();
  let pollSends = 0;
  const pollDeps = {
    workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
    reserveMailPaths: async () => { leaseEntered.resolve(); await leaseGate.promise; return { synced: true, has_conflicts: false }; },
    releaseMailPaths: async () => ({ synced: true }),
    callBaton: async () => { pollSends += 1; return { run_id: 'dsh_r5_poll_ok', session_id: 'sess_r5' }; },
  };
  const pollAprId = await approveGatedDispatch(db, pollInput, pollDeps);
  const inFlightDispatch = dispatchBackgroundTask(db, { ...pollInput, approvalId: pollAprId }, pollDeps);
  await leaseEntered.promise;
  assert.equal((await pollBackgroundTask(db, 'r5_poll_wait', { waitSec: 0 })).state, 'dispatching');
  leaseGate.resolve();
  assert.equal((await inFlightDispatch).state, 'running');
  assert.equal(pollSends, 1);
  assert.equal(approvalStatus(db, pollAprId), 'consumed');

  // 2. R5-P1-2: Synchronous hubBus listener on Phase-1 COMMIT ('approval.executing') cannot reap active dispatch
  const reentInput = { taskId: 'r5_sync_commit', member: 'dsh', role: 'tester', projectDir: tmp.proj, prompt: 'Check ACTIVE_PRE_SEND_TOKENS before Phase-1 COMMIT', reservePaths: ['README.md'], injectGuardrails: false };
  let reentSends = 0;
  const reentDeps = {
    workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
    reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
    callBaton: async () => { reentSends += 1; return { run_id: 'dsh_r5_reent_ok', session_id: 'sess_r5' }; },
  };
  const reentAprId = await approveGatedDispatch(db, reentInput, reentDeps);
  let compensatedDuringCommit = -1;
  const offExec = s.onBus((ev) => {
    if (ev.type === 'approval.executing' && ev.payload?.approval_id === reentAprId) {
      compensatedDuringCommit = reconcilePreSendDispatchRollbacks(db).compensated.length;
    }
  });
  const reentTask = await dispatchBackgroundTask(db, { ...reentInput, approvalId: reentAprId }, reentDeps);
  offExec();
  assert.equal(compensatedDuringCommit, 0);
  assert.equal(reentTask.state, 'running');
  assert.equal(reentSends, 1);
  assert.equal(approvalStatus(db, reentAprId), 'consumed');
  deleteExecutionBrake(db, gateBrk.brake_id);

  // 3. R5-P2-1: Pending mail lease (synced:false) and blocked room_claims remain pending until release succeeds
  const leaseDb = s.openDb(s.dbPath('lease-retry.sqlite'));
  seedAgents(leaseDb);
  await createRoom(leaseDb, { name: 'r5-room', projectDir: tmp.proj, workspaceRoot: tmp.ws });
  const failItem = recordImprovementItem(leaseDb, { title: 'R5 lease durability', category: 'reliability' });
  saveGate(leaseDb, 'r5 lease gate');
  let mailReleaseOk = false;
  const leaseInput = { taskId: 'r5_lease_dur', member: 'dsh', role: 'tester', projectDir: tmp.proj, prompt: 'Test lease durability', reservePaths: ['notes.md'], injectGuardrails: false, upgradeItemId: failItem.item_id };
  const leaseDeps = {
    workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
    reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
    releaseMailPaths: async () => ({ synced: mailReleaseOk }),
    callBaton: async () => ({ run_id: 'unused' }),
  };
  const durAprId = await approveGatedDispatch(leaseDb, leaseInput, leaseDeps);

  leaseDb.exec("CREATE TEMP TRIGGER r5_fail_upgrade BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'phase2 fail'); END;");
  leaseDb.exec("CREATE TEMP TRIGGER r5_fail_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'room release blocked'); END;");
  await assert.rejects(() => dispatchBackgroundTask(leaseDb, { ...leaseInput, approvalId: durAprId }, leaseDeps), /phase2 fail/);
  assert.equal(approvalStatus(leaseDb, durAprId), 'approved');
  assert.equal(countRows(leaseDb, "SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r5_lease_dur'"), 0);
  assert.equal(activeClaimCountDb(leaseDb), 1);
  assert.equal(reconcilePreSendDispatchRollbacks(leaseDb).pending.includes('r5_lease_dur'), true);

  leaseDb.exec('DROP TRIGGER r5_fail_room;');
  const recPending2 = reconcilePreSendDispatchRollbacks(leaseDb);
  assert.equal(activeClaimCountDb(leaseDb), 0);
  assert.equal(recPending2.pending.includes('r5_lease_dur'), true);

  mailReleaseOk = true;
  reconcilePreSendDispatchRollbacks(leaseDb);
  await sleepMs(20);
  assert.equal(reconcilePreSendDispatchRollbacks(leaseDb).pending.length, 0);

  // 4. R5-P1-3 & R5-P2-2: reconcileWorktreeMerge re-reads in lock (no cleaned->merged regression) & finds approval beyond 20 siblings
  const { sha: wtR5Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r5_overlap', file: 'OVERLAP.md', content: 'overlap check\n', commitMsg: 'overlap commit', gitAuthor: r5Author });
  gitExec(tmp.proj, ['merge', '--no-ff', wtR5Sha, '-m', 'merged before overlap']);

  const origPrepare = db.prepare.bind(db);
  let intercepted = false;
  const restorePrep = s.patch(db, 'prepare', (sql) => {
    const stmt = origPrepare(sql);
    if (!intercepted && sql === 'SELECT repo_dir FROM worktrees WHERE task_id = ?') {
      intercepted = true;
      return {
        get(id) {
          const preLock = stmt.get(id);
          assert.equal(reconcileWorktreeMerge(db, { taskId: id, cleanup: true }).worktree_state, 'cleaned');
          return preLock;
        },
      };
    }
    return stmt;
  });
  const overlapOut = reconcileWorktreeMerge(db, { taskId: 'wt_r5_overlap', cleanup: true });
  restorePrep();
  assert.equal(overlapOut.outcome, 'already_cleaned');
  assert.equal(wtRow(db, 'wt_r5_overlap').state, 'cleaned');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r5_overlap'"), 1);

  const { row: wtR5ManyRow, sha: targetShaMany } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r5_many', file: 'MANY.md', content: 'many check\n', commitMsg: 'many commit', gitAuthor: r5Author });
  const claimMergeApr = (taskId, title, summary, repoDir = tmp.proj, member = 'dsh') => {
    const digest = computeApprovalPayloadHash({ actionType: 'worktree_merge', member, role: 'implementer', projectDir: repoDir, title, prompt: targetShaMany, reservePaths: [title], extra: { task_id: taskId, base_ref: 'main' } });
    return claimApprovalToken(db, { actionType: 'worktree_merge', member, projectDir: repoDir, summary, payloadSha256: digest, payloadPreview: { task_id: taskId, repo_dir: repoDir, base_ref: 'main', head_sha: targetShaMany } });
  };
  const oldTargetApr = claimMergeApr('wt_r5_many', wtR5ManyRow.branch_name, 'Old target approval', wtR5ManyRow.repo_dir, wtR5ManyRow.member);
  db.prepare("UPDATE approval_requests SET updated_at = '2025-01-01T00:00:00Z' WHERE approval_id = ?").run(oldTargetApr.approval_id);
  for (let k = 0; k < 24; k += 1) claimMergeApr(`wt_sib_${k}`, `sib-${k}`, `Sibling merge ${k}`);

  gitExec(tmp.proj, ['merge', '--no-ff', targetShaMany, '-m', 'merge many']);
  const recMany = reconcileWorktreeMerge(db, { taskId: 'wt_r5_many', cleanup: true });
  assert.equal(recMany.outcome, 'merged_finalized');
  assert.equal(recMany.approval_id, oldTargetApr.approval_id);
  assert.equal(recMany.approval_status, 'consumed');
  assert.equal(approvalStatus(db, oldTargetApr.approval_id), 'consumed');

  // 5. R5-P2-3: Non-ASCII project names ('Équipe') match SQLite LOWER(project) parity
  const gEq = upsertExplorationNode(db, { missionId: 'intl_r5', project: 'Équipe', kind: 'goal', title: 'Équipe Goal' });
  const iEq1 = upsertExplorationNode(db, { missionId: 'intl_r5', project: 'Équipe', kind: 'intent', dedupeKey: 'smoke', ownerAgent: 'codex', title: 'Équipe Smoke 1' });
  const iEq2 = upsertExplorationNode(db, { missionId: 'intl_r5', project: 'Équipe', kind: 'intent', dedupeKey: 'smoke', ownerAgent: 'codex', title: 'Équipe Smoke 2' });
  assert.equal(iEq1.node_id, iEq2.node_id);
  linkExplorationNodes(db, { missionId: 'intl_r5', fromNodeId: gEq.node_id, toNodeId: iEq1.node_id, relation: 'spawns' });
  const eqDone = completeIntent(db, { nodeId: iEq1.node_id, ownerAgent: 'codex', summary: 'Équipe done' });
  assert.equal(eqDone.goal_rollups.length, 1);
  assert.equal(eqDone.goal_rollups[0].goal_id, gEq.node_id);
  assert.equal(eqDone.goal_rollups[0].status, 'achieved');
  assert.equal(getMissionGraph(db, { missionId: 'intl_r5', project: 'Équipe' }).nodes.length, 2);

  // 6. R5-P2-4 & R5-P2-5: Commented SAVEPOINT RELEASE + COMMIT;BEGIN;ROLLBACK + async once rejection isolation
  const seenR5 = [];
  let asyncOnceCalls = 0;
  let unhandledCount = 0;
  const onUnhandled = () => { unhandledCount += 1; };
  const asyncOnceThrow = async () => { asyncOnceCalls += 1; throw new Error('async once boom'); };
  process.on('unhandledRejection', onUnhandled);
  hubBus.once('hub-event', asyncOnceThrow);
  const offObsR5 = s.onBus((ev) => { seenR5.push(ev.type); });
  try {
    db.exec('/* open */ SAVEPOINT sp_cmt_r5;');
    logEvent(db, { eventType: 'r5.sp.commented', actor: 'test' });
    db.exec('/* close unit */ RELEASE sp_cmt_r5;');
    db.exec('BEGIN;');
    logEvent(db, { eventType: 'r5.multi.commit_abort', actor: 'test' });
    db.exec('COMMIT; /* start next empty and abort */ BEGIN; ROLLBACK;');

    await sleepMs(20);
    assert.equal(countEvents(db, 'r5.sp.commented'), 1);
    assert.equal(countEvents(db, 'r5.multi.commit_abort'), 1);
    assert.equal(seenR5.filter((t) => t === 'r5.sp.commented').length, 1);
    assert.equal(seenR5.filter((t) => t === 'r5.multi.commit_abort').length, 1);
    assert.equal(asyncOnceCalls, 1);
    assert.equal(unhandledCount, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    hubBus.off('hub-event', asyncOnceThrow);
    offObsR5();
  }
}));

test('v3.2 Codex Round 6 Adversarial Remediations (8 Fixes)', () => withTestScope('collabhub-r6-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj, { email: 'bot@local.test', name: 'CollabBot' });

  // 1. R6-P1-1: Same taskId retry must not release Dispatch #2's active room claim or overlapping mail lease
  const r6RoomProj = s.mkProj('r6-room-proj');
  await createRoom(db, { name: 'r6-room', projectDir: r6RoomProj, workspaceRoot: tmp.ws });
  const retryGate = saveGate(db, 'r6 retry gate');
  const failUpg = recordImprovementItem(db, { title: 'R6 retry fail item', category: 'reliability' });

  let r1MailReleaseOk = false;
  let r1ReleaseCalls = 0;
  const retryBaseInput = dshTask('r6_same_id_retry', r6RoomProj, 'Same id retry check', { reservePaths: ['shared-lock.mjs'] });
  const r1Deps = okMailDeps(tmp, { releaseMailPaths: async () => { r1ReleaseCalls += 1; return { synced: r1MailReleaseOk }; } });
  const r1Apr = await approveGatedDispatch(db, { ...retryBaseInput, upgradeItemId: failUpg.item_id }, r1Deps);
  await withTempTrigger(
    db, 'r6_fail_p2_1', 'BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, "r6_p2_abort"); END;',
    () => assert.rejects(() => dispatchBackgroundTask(db, { ...retryBaseInput, upgradeItemId: failUpg.item_id, approvalId: r1Apr }, r1Deps), /r6_p2_abort/),
  );

  const r2Deps = okMailDeps(tmp, { releaseMailPaths: async () => ({ synced: false }), callBaton: async () => ({ run_id: 'r6-run-retry-2' }) });
  const r2Apr = await approveGatedDispatch(db, retryBaseInput, r2Deps);
  assert.equal((await dispatchBackgroundTask(db, { ...retryBaseInput, approvalId: r2Apr }, r2Deps)).state, 'running');
  assert.equal(activeClaimCountDb(db), 1);

  await sleepMs(20);
  const r1CallsBeforeReconcile = r1ReleaseCalls;
  r1MailReleaseOk = true;
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(20);
  assert.equal(activeClaimCountDb(db), 1);
  assert.equal(r1ReleaseCalls, r1CallsBeforeReconcile);

  db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r6_same_id_retry'").run();
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(20);
  assert.equal(r1ReleaseCalls > r1CallsBeforeReconcile, true);
  assert.equal(cleanupCount(db, 'r6_same_id_retry'), 0);

  db.exec("UPDATE room_claims SET status = 'released' WHERE status = 'active';");
  let diffMailOk = false;
  let diffReleaseCalls = 0;
  const diffBase = dshTask('r6_diff_path_retry', r6RoomProj, 'Diff path retry check', { reservePaths: ['old-only.mjs'] });
  const diffApr1 = await approveGatedDispatch(db, diffBase, okMailDeps(tmp, { releaseMailPaths: async () => ({ synced: false }) }));
  await withTempTrigger(
    db, 'r6_fail_diff', 'BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, "diff_p2_abort"); END;',
    () => assert.rejects(
      () => dispatchBackgroundTask(db, { ...diffBase, approvalId: diffApr1 }, okMailDeps(tmp, { releaseMailPaths: async () => { diffReleaseCalls += 1; return { synced: diffMailOk }; } })),
      /diff_p2_abort/,
    ),
  );
  const diff2Deps = okMailDeps(tmp, { callBaton: async () => ({ run_id: 'r6-run-diff-2' }) });
  const diffApr2 = await approveGatedDispatch(db, { ...diffBase, reservePaths: ['new-other.mjs'] }, diff2Deps);
  assert.equal((await dispatchBackgroundTask(db, { ...diffBase, reservePaths: ['new-other.mjs'], approvalId: diffApr2 }, diff2Deps)).state, 'running');
  await sleepMs(20);
  const diffCallsBeforeReconcile = diffReleaseCalls;
  diffMailOk = true;
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(20);
  assert.equal(diffReleaseCalls > diffCallsBeforeReconcile, true);
  assert.equal(activeClaimCountDb(db), 1);
  assert.equal(cleanupCount(db, 'r6_diff_path_retry'), 0);

  // 2. R6-P2-2: Single-pass cleanup on mail conflict & durable persistence on cancel during lease
  deleteExecutionBrake(db, retryGate.brake_id);
  let confMailOk = false;
  let confReleaseCount = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(db, dshTask('r6_conf_single', r6RoomProj, 'Conflict single cleanup check', { reservePaths: ['conf.mjs'] }), {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted: [{ id: 601 }], has_conflicts: true, conflicts: [{ holder: 'other' }] }),
      releaseMailPaths: async () => { confReleaseCount += 1; return { synced: confMailOk }; },
    }),
    /File reservation conflict/,
  );
  assert.equal(confReleaseCount, 1);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_conf_single' AND kind = 'mail_lease'"), 1);
  assert.equal(reconcilePreSendDispatchRollbacks(db).pending.includes('r6_conf_single'), true);
  await sleepMs(20);
  confMailOk = true;
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(20);
  assert.equal(reconcilePreSendDispatchRollbacks(db).pending.includes('r6_conf_single'), false);

  let cancelMailOk = false;
  const reserveStarted = deferred();
  const reserveGate = deferred();
  const cancelPendingP = dispatchBackgroundTask(db, dshTask('r6_cancel_lease', r6RoomProj, 'Cancel during pre-send lease', { reservePaths: ['cancel-lease.mjs'] }), {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => { reserveStarted.resolve(); await reserveGate.promise; return { synced: true, has_conflicts: false }; },
    releaseMailPaths: async () => ({ synced: cancelMailOk }),
    callBaton: async () => { throw new Error('must never call baton after cancel'); },
  });
  await reserveStarted.promise;
  await cancelTask(db, 'r6_cancel_lease', { reason: 'op cancel during lease', force: true });
  reserveGate.resolve();
  assert.equal((await cancelPendingP).state, 'cancelled');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_cancel_lease' AND kind = 'mail_lease'"), 1);
  assert.equal(reconcilePreSendDispatchRollbacks(db).pending.includes('r6_cancel_lease'), true);
  await sleepMs(20);
  cancelMailOk = true;
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(20);
  assert.equal(reconcilePreSendDispatchRollbacks(db).pending.includes('r6_cancel_lease'), false);

  // 3. R6-P2-1: Closed & reopened file-backed DB recovers orphaned room claim from pre_send_lease_cleanups
  const durableDbPath = s.dbPath('r6-durable-lease.sqlite');
  const durProj = s.mkProj('r6-dur-proj');
  const durDb1 = s.openDb(durableDbPath);
  seedAgents(durDb1);
  await createRoom(durDb1, { name: 'r6-dur-room', projectDir: durProj, workspaceRoot: tmp.ws });
  durDb1.exec("CREATE TEMP TRIGGER r6_blk_room1 BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'blk_room'); END;");
  durDb1.exec("CREATE TEMP TRIGGER r6_fail_p2_dur BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, 'blk_phase2'); END;");
  await assert.rejects(
    () => dispatchBackgroundTask(durDb1, dshTask('r6_reopen_dur', durProj, 'Persist cleanup across DB reopen', { reservePaths: ['dur.mjs'] }), okMailDeps(tmp, { releaseMailPaths: async () => ({ synced: true }) })),
    /blk_phase2/,
  );
  assert.equal(countRows(durDb1, "SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r6_reopen_dur'"), 0);
  assert.equal(activeClaimCountDb(durDb1), 1);
  assert.equal(countRows(durDb1, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_reopen_dur' AND kind = 'room_claim'"), 1);
  s.closeDb(durDb1);

  const durDb2 = s.openDb(durableDbPath);
  const recReopened = reconcilePreSendDispatchRollbacks(durDb2);
  assert.equal(recReopened.pending.length, 0);
  assert.equal(recReopened.compensated.some((c) => c.task_id === 'r6_reopen_dur'), true);
  assert.equal(activeClaimCountDb(durDb2), 0);
  assert.equal(cleanupCount(durDb2), 0);

  // 4. R6-P2-5: Active dsh_send awaiting ACK stays dispatching on poll; dead crashed row becomes uncertain
  const sendWait = deferred();
  const dshGate = deferred();
  const dshInFlightP = dispatchBackgroundTask(db, dshTask('r6_dsh_inflight', tmp.proj, 'Test in-flight dsh ACK wait', { asyncRun: true }), {
    workspaceRoot: tmp.ws,
    callBaton: async (tool) => (tool === 'dsh_send' ? (sendWait.resolve(), await dshGate.promise, { run_id: 'r6-run-ack-1', session_id: 'r6-sess-1' }) : {}),
  });
  await sendWait.promise;
  assert.equal((await pollBackgroundTask(db, 'r6_dsh_inflight', { waitSec: 0 })).state, 'dispatching');
  dshGate.resolve();
  await dshInFlightP;
  await sleepMs(20);
  const afterAck = db.prepare("SELECT state, external_id FROM tasks WHERE task_id = 'r6_dsh_inflight'").get();
  assert.equal(afterAck.state, 'running');
  assert.equal(afterAck.external_id, 'r6-run-ack-1');

  insertRawTask(db, { taskId: 'r6_dsh_dead', projectDir: tmp.proj, role: 'tester', title: 'crashed', prompt: 'crashed', state: 'dispatching' });
  const crashedPolled = await pollBackgroundTask(db, 'r6_dsh_dead', { waitSec: 0 });
  assert.equal(crashedPolled.state, 'uncertain');
  assert.equal(crashedPolled.error_code, 'DSH_RECONCILE_REQUIRED');

  // 5. R6-P1-2 & R6-P2-4: Trigger DDL END before ROLLBACK + partial batch COMMIT error delivery
  db.exec('CREATE TEMP TABLE r6_probe (v TEXT);');
  const seenR6 = [];
  const offR6 = s.onBus((ev) => { seenR6.push(ev.type); });
  const checkTxBatch = (eventType, sql, expectedCount, expectThrows = false) => {
    db.exec('BEGIN;');
    logEvent(db, { eventType, actor: 'test' });
    if (expectThrows) assert.throws(() => db.exec(sql));
    else db.exec(sql);
    assert.equal(countEvents(db, eventType), expectedCount);
    assert.equal(seenR6.filter((t) => t === eventType).length, expectedCount);
  };
  checkTxBatch('r6.trig.rb1', 'CREATE TEMP TRIGGER r6_t1 AFTER INSERT ON r6_probe BEGIN SELECT 1; END; ROLLBACK;', 0);
  checkTxBatch('r6.trig.rb2', "CREATE TEMP TRIGGER r6_t2 AFTER INSERT ON r6_probe WHEN (CASE WHEN 1 THEN 1 ELSE 0 END) BEGIN SELECT CASE WHEN 1 THEN 'END' ELSE 'BEGIN' END; END; ROLLBACK;", 0);
  checkTxBatch('r6.trig.commit', 'CREATE TEMP TRIGGER r6_t3 AFTER INSERT ON r6_probe BEGIN SELECT 1; END; COMMIT;', 1);
  checkTxBatch('r6.partial.commit', 'COMMIT; SELECT * FROM r6_missing_table;', 1, true);
  checkTxBatch('r6.partial.rollback', 'ROLLBACK; SELECT * FROM r6_missing_table;', 0, true);
  offR6();

  // 6. R6-P1-3: reconcileWorktreeMerge atomic upgrade rollback & missing receipt/upgrade backfill
  const { sha: wtR6Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r6_rec', file: 'R6_REC.md', content: 'r6 rec\n', commitMsg: 'r6 rec commit' });
  const wtR6Upg = recordImprovementItem(db, { title: 'R6 worktree atomic upgrade', category: 'reliability', project: 'sample-service' });
  db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ? WHERE item_id = ?").run('wt_r6_rec', wtR6Upg.item_id);
  gitExec(tmp.proj, ['merge', '--no-ff', wtR6Sha, '-m', 'merge r6 rec']);

  await withTempTrigger(
    db, 'r6_fail_upgrade', "BEFORE UPDATE OF status ON improvement_items BEGIN SELECT RAISE(ABORT, 'upgrade failed'); END;",
    () => {
      assert.throws(() => reconcileWorktreeMerge(db, { taskId: 'wt_r6_rec' }), /upgrade failed/);
      assert.notEqual(wtRow(db, 'wt_r6_rec').state, 'merged');
    },
  );

  const firstRec = await withTempTrigger(
    db, 'r6_reject_rcp', "BEFORE INSERT ON evidence_receipts BEGIN SELECT RAISE(ABORT, 'rcp blocked'); END;",
    () => reconcileWorktreeMerge(db, { taskId: 'wt_r6_rec' }),
  );
  assert.equal(firstRec.worktree_state, 'merged');
  assert.equal(firstRec.receipt_id, null);
  assert.deepEqual(firstRec.applied_upgrades, [wtR6Upg.item_id]);
  assert.equal(db.prepare('SELECT status FROM improvement_items WHERE item_id = ?').get(wtR6Upg.item_id).status, 'applied');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'"), 0);

  const backfillRec = reconcileWorktreeMerge(db, { taskId: 'wt_r6_rec' });
  assert.ok(backfillRec.receipt_id);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'"), 1);
  assert.equal(reconcileWorktreeMerge(db, { taskId: 'wt_r6_rec' }).receipt_id, backfillRec.receipt_id);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'"), 1);

  const wtR6Upg2 = recordImprovementItem(db, { title: 'R6 lingering upgrade', category: 'reliability' });
  db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ? WHERE item_id = ?").run('wt_r6_rec', wtR6Upg2.item_id);
  const healRec = reconcileWorktreeMerge(db, { taskId: 'wt_r6_rec', cleanup: true });
  assert.deepEqual(healRec.applied_upgrades, [wtR6Upg2.item_id]);
  assert.equal(healRec.worktree_state, 'cleaned');
  assert.equal(db.prepare('SELECT status FROM improvement_items WHERE item_id = ?').get(wtR6Upg2.item_id).status, 'applied');

  // 7. R6-P2-3: Legacy Unicode asset_key upgrades in-place preserving original asset_id & edges
  const legNow = new Date().toISOString();
  db.prepare(`
    INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
    VALUES ('ast_legacy_eq1', 'Équipe', 'équipe::module::main.mjs', 'module', 'main-old', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
  `).run(legNow, legNow);
  const otherAsset = upsertAsset(db, { project: 'Équipe', kind: 'module', name: 'dep', refPath: 'dep.mjs' });
  linkAssets(db, { fromAssetId: 'ast_legacy_eq1', toAssetId: otherAsset.asset_id, relation: 'depends_on' });

  const upgEq = upsertAsset(db, { project: 'Équipe', kind: 'module', name: 'main-new', refPath: 'main.mjs' });
  assert.equal(upgEq.asset_id, 'ast_legacy_eq1');
  assert.equal(upgEq.asset_key, 'Équipe::module::main.mjs');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM asset_nodes WHERE project = 'Équipe' AND ref_path = 'main.mjs'"), 1);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM asset_edges WHERE from_asset_id = 'ast_legacy_eq1'"), 1);

  const lowerEq = upsertAsset(db, { project: 'équipe', kind: 'module', name: 'main-lower', refPath: 'main.mjs' });
  assert.notEqual(lowerEq.asset_id, 'ast_legacy_eq1');
  assert.equal(lowerEq.asset_key, 'équipe::module::main.mjs');
}));

test('v3.2 Codex Round 7/8 Adversarial Remediations (9 Fixes)', () => withTestScope('collabhub-r78-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj, { email: 'bot@local.test', name: 'CollabBot' });

  // 1. R7-P1-1: Reused room_claims.claim_id across retry with updated generation note cannot be released by old cleanup
  const r7RoomProj = s.mkProj('r7-room-proj');
  await createRoom(db, { name: 'r7-room', projectDir: r7RoomProj, workspaceRoot: tmp.ws });
  const r7Gate = saveGate(db, 'r7 gate');
  const r7Item = recordImprovementItem(db, { title: 'R7 item', category: 'reliability' });
  const r7RoomInput = dshTask('r7_reused_claim', r7RoomProj, 'Reused claim_id check', { reservePaths: ['shared-claim.mjs'], upgradeItemId: r7Item.item_id });
  const r7Apr = await approveGatedDispatch(db, r7RoomInput, { workspaceRoot: tmp.ws });

  db.exec("CREATE TEMP TRIGGER r7_fail_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'room rel transient'); END;");
  await withTempTrigger(
    db, 'r7_fail_p2', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'p2 abort'); END;",
    () => assert.rejects(() => dispatchBackgroundTask(db, { ...r7RoomInput, approvalId: r7Apr }, okMailDeps(tmp, { releaseMailPaths: async () => ({ synced: true }) })), /p2 abort/),
  );
  const firstClaimId = db.prepare("SELECT claim_id FROM room_claims WHERE status = 'active'").get().claim_id;

  assert.equal((await dispatchBackgroundTask(db, { ...r7RoomInput, approvalId: r7Apr }, okMailDeps(tmp, { callBaton: async () => ({ run_id: 'r7-run-claim-ok' }) }))).state, 'running');
  assert.equal(db.prepare("SELECT claim_id FROM room_claims WHERE status = 'active'").get().claim_id, firstClaimId);

  db.exec('DROP TRIGGER r7_fail_room;');
  reconcilePreSendDispatchRollbacks(db);
  assert.equal(activeClaimCountDb(db), 1);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r7_reused_claim' AND kind = 'room_claim'"), 0);
  db.exec("UPDATE tasks SET state = 'completed' WHERE task_id = 'r7_reused_claim'; UPDATE room_claims SET status = 'released' WHERE status = 'active';");

  // 2. R7-P1-2: Mail async release vs re-reserve serialization & reservationIds support
  let heldGen = 0;
  let relCount = 0;
  let releaseDelayFinish;
  const mailProj = s.mkProj('r7-mail-proj');
  const mailInput = dshTask('r7_mail_race', mailProj, 'Mail async race check', { reservePaths: ['race.mjs'], upgradeItemId: r7Item.item_id });
  const mailApr = await approveGatedDispatch(db, mailInput, { workspaceRoot: tmp.ws });
  const mailDeps = {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => { heldGen += 1; return { synced: true, has_conflicts: false }; },
    releaseMailPaths: async () => { relCount += 1; if (relCount === 1) return { synced: false }; await new Promise((r) => { releaseDelayFinish = r; }); heldGen = 0; return { synced: true }; },
    callBaton: async () => ({ run_id: 'r7-run-mail-ok' }),
  };
  await withTempTrigger(
    db, 'r7_fail_p2_mail', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'mail p2 abort'); END;",
    () => assert.rejects(() => dispatchBackgroundTask(db, { ...mailInput, approvalId: mailApr }, mailDeps), /mail p2 abort/),
  );

  assert.equal((await dispatchBackgroundTask(db, { ...mailInput, approvalId: mailApr }, mailDeps)).state, 'running');
  assert.equal(heldGen, 2);
  assert.equal(typeof releaseDelayFinish, 'undefined');

  db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r7_mail_race'").run();
  deleteExecutionBrake(db, r7Gate.brake_id);
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(10);
  assert.equal(typeof releaseDelayFinish, 'function');

  const concurrentRetryP = dispatchBackgroundTask(db, dshTask('r7_mail_race_2', mailProj, 'Must wait for in-flight release before reserving', { reservePaths: ['race.mjs'] }), {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => { heldGen = 99; return { synced: true, has_conflicts: false }; },
    callBaton: async () => ({ run_id: 'r7-run-mail-99' }),
  });
  await sleepMs(20);
  assert.notEqual(heldGen, 99);
  releaseDelayFinish();
  assert.equal((await concurrentRetryP).state, 'running');
  assert.equal(heldGen, 99);

  const rpc7 = mockMailRpc(s, { slug: 'proj-r7' });
  const idRelRes = await releaseMailPaths({ projectDir: path.join(tmp.ws, 'r7-id-rel'), member: 'dsh', paths: ['a.mjs'], reservationIds: [101, 102] });
  rpc7.restore();
  assert.equal(idRelRes.synced, true);
  const relCall = rpc7.bodies.find((b) => b.params?.name === 'release_file_reservations');
  assert.deepEqual(relCall.params.arguments.file_reservation_ids, [101, 102]);
  assert.equal(relCall.params.arguments.paths, undefined);

  // 3. R7-P1-3 & R7-P2-3: Timing-less CREATE TEMP TRIGGER + SAVEPOINT, and COMMIT; BEGIN; SELECT * FROM missing;
  db.exec('CREATE TEMP TABLE r7_probe (n);');
  const seenR7 = [];
  const offR7 = s.onBus((ev) => { seenR7.push(ev.type); });
  db.exec('BEGIN;');
  logEvent(db, { eventType: 'r7.notiming.ddl', actor: 'test' });
  db.exec('CREATE TEMP TRIGGER r7_tr INSERT ON r7_probe BEGIN SELECT 1; END; SAVEPOINT r7_sp_after;');
  assert.equal(db.isTransaction, true);
  assert.equal(seenR7.includes('r7.notiming.ddl'), false);
  db.exec('ROLLBACK;');
  assert.equal(countEvents(db, 'r7.notiming.ddl'), 0);
  assert.equal(seenR7.includes('r7.notiming.ddl'), false);

  db.exec('BEGIN;');
  logEvent(db, { eventType: 'r7.partial.open_tx2', actor: 'test' });
  assert.throws(() => db.exec('COMMIT; BEGIN; SELECT * FROM r7_missing_tbl;'));
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK;');
  assert.equal(countEvents(db, 'r7.partial.open_tx2'), 1);
  assert.equal(seenR7.filter((t) => t === 'r7.partial.open_tx2').length, 1);
  offR7();

  // 4. R7-P1-4 & R7-P1-5: Defer cleanup if receipt missing & ignore pre-merge exit_code=1 receipt
  const { sha: wtR7Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r7_rcp', file: 'R7.md', content: 'r7 proof\n', commitMsg: 'r7 commit' });
  const failedPreMergeRcp = recordEvidenceReceipt(db, {
    project: path.basename(tmp.proj), taskId: 'wt_r7_rcp', kind: 'git_diff', actor: 'test',
    summary: 'Pre-merge ancestry check (not merged yet)', commandOrRef: `git merge-base --is-ancestor ${wtR7Sha} refs/heads/main`,
    exitCode: 1, payloadText: 'not yet merged',
  });
  gitExec(tmp.proj, ['merge', '--no-ff', wtR7Sha, '-m', 'merge r7 commit']);

  const deferredClean = await withTempTrigger(
    db, 'r7_blk_rcp', "BEFORE INSERT ON evidence_receipts BEGIN SELECT RAISE(ABORT, 'rcp temp fail'); END;",
    () => reconcileWorktreeMerge(db, { taskId: 'wt_r7_rcp', cleanup: true }),
  );
  assert.equal(deferredClean.worktree_state, 'merged');
  assert.equal(deferredClean.cleaned, false);
  assert.equal(deferredClean.receipt_id, null);
  assert.equal(wtRow(db, 'wt_r7_rcp').state, 'merged');

  const finishedClean = reconcileWorktreeMerge(db, { taskId: 'wt_r7_rcp', cleanup: true });
  assert.equal(finishedClean.worktree_state, 'cleaned');
  assert.equal(finishedClean.cleaned, true);
  assert.ok(finishedClean.receipt_id);
  assert.notEqual(finishedClean.receipt_id, failedPreMergeRcp.receipt_id);
  assert.equal(db.prepare('SELECT exit_code FROM evidence_receipts WHERE receipt_id = ?').get(finishedClean.receipt_id).exit_code, 0);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r7_rcp'"), 2);

  // 5. R7-P2-1: Codex exec-12bb7880 single-TX delete + pre_send_lease_cleanups persistence under write lock
  const r7LockDbPath = s.dbPath('r7-single-tx.sqlite');
  const r7LockProj = s.mkProj('r7-lock-proj');
  const lockWriter = s.openRawDb(r7LockDbPath);
  const lockDb1 = s.openDb(r7LockDbPath);
  let armLock = false;
  let writerLocked = false;
  lockDb1.exec('PRAGMA busy_timeout = 15;');
  const origExec1 = lockDb1.exec.bind(lockDb1);
  lockDb1.exec = (sql) => {
    const out = origExec1(sql);
    if (armLock && !writerLocked && /^COMMIT/i.test(String(sql)) && countRows(lockDb1, 'SELECT COUNT(*) AS n FROM tasks') === 0) {
      lockWriter.exec('BEGIN IMMEDIATE;');
      writerLocked = true;
    }
    return out;
  };
  seedAgents(lockDb1);
  await createRoom(lockDb1, { name: 'r7-lock-room', projectDir: r7LockProj, workspaceRoot: tmp.ws });
  lockDb1.exec("CREATE TEMP TRIGGER r7_lk_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'blk_room'); END;");
  lockDb1.exec("CREATE TEMP TRIGGER r7_lk_p2 BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, 'blk_p2'); END;");
  await assert.rejects(
    () => dispatchBackgroundTask(lockDb1, dshTask('r7_atomic_cleanup', r7LockProj, 'Single TX task delete + durable cleanup', { reservePaths: ['atomic.mjs'] }), okMailDeps(tmp, { releaseMailPaths: async () => { armLock = true; return { synced: false }; } })),
    /blk_p2/,
  );
  assert.equal(writerLocked, true);
  assert.equal(countRows(lockDb1, "SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r7_atomic_cleanup'"), 0);
  assert.equal(countRows(lockDb1, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r7_atomic_cleanup' AND kind = 'room_claim'"), 1);
  s.closeDb(lockDb1);
  s.closeRawDb(lockWriter);

  const lockDb2 = s.openDb(r7LockDbPath);
  assert.equal(reconcilePreSendDispatchRollbacks(lockDb2).compensated.some((c) => c.task_id === 'r7_atomic_cleanup'), true);
  assert.equal(activeClaimCountDb(lockDb2), 0);

  // 6. R7-P2-2: Real legacy sha256 asset_id kept for 'Équipe/main.mjs' & no PK collision on 'équipe/main.mjs'
  const eqKeyLegacy = 'équipe::module::main.mjs';
  const realOldId = `ast_${createHash('sha256').update(eqKeyLegacy).digest('hex').slice(0, 12)}`;
  const nowIsoEq = new Date().toISOString();
  db.prepare(`
    INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
    VALUES (?, 'Équipe', ?, 'module', 'main.mjs', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
  `).run(realOldId, eqKeyLegacy, nowIsoEq, nowIsoEq);
  const eqMigrated = upsertAsset(db, { project: 'Équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
  assert.equal(eqMigrated.asset_id, realOldId);
  assert.equal(eqMigrated.asset_key, 'Équipe::module::main.mjs');

  const lowerCollisionFree1 = upsertAsset(db, { project: 'équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
  const lowerCollisionFree2 = upsertAsset(db, { project: 'équipe', kind: 'module', name: 'main-v2.mjs', refPath: 'main.mjs' });
  assert.notEqual(lowerCollisionFree1.asset_id, realOldId);
  assert.equal(lowerCollisionFree1.asset_id, lowerCollisionFree2.asset_id);
  assert.equal(lowerCollisionFree1.asset_key, eqKeyLegacy);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM asset_nodes WHERE ref_path = 'main.mjs' AND project IN ('Équipe', 'équipe')"), 2);

  // 7. R7-P2-4: approval.consumed listener & cross-process poller see dispatching during live ACK wait, dead PID -> uncertain
  const r7AckGate = saveGate(db, 'r7 ack gate');
  const ackInput = dshTask('r7_ack_listener', tmp.proj, 'Listener ACK wait visibility check');
  const ackAprId = await approveGatedDispatch(db, ackInput, { workspaceRoot: tmp.ws });

  let duringCommitPollP = null;
  const offConsumed = s.onBus((ev) => {
    if (ev.type === 'approval.consumed') {
      offConsumed();
      duringCommitPollP = pollBackgroundTask(db, 'r7_ack_listener', { waitSec: 0 });
    }
  });
  const ackTask = await dispatchBackgroundTask(db, { ...ackInput, approvalId: ackAprId }, { workspaceRoot: tmp.ws, callBaton: async () => ({ run_id: 'r7-run-listener-ok' }) });
  offConsumed();
  assert.equal((await duringCommitPollP).state, 'dispatching');
  assert.equal(ackTask.state, 'running');
  deleteExecutionBrake(db, r7AckGate.brake_id);

  const liveChild = s.trackChild(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true }));
  const xpNow = new Date().toISOString();
  db.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, owner_pid, meta_json, created_at, updated_at)
    VALUES ('r7_xp_inflight', ?, 'dsh', 'tester', 'dsh-baton', 'xp', 'xp', 'dispatching', 'xp-tok-1', ?, ?, ?, ?)
  `).run(tmp.proj, liveChild.pid, JSON.stringify({ send_in_flight: true, send_owner_pid: liveChild.pid }), xpNow, xpNow);
  assert.equal((await pollBackgroundTask(db, 'r7_xp_inflight', { waitSec: 0 })).state, 'dispatching');
  liveChild.kill();
  await new Promise((r) => liveChild.once('exit', r));
  const deadPolled = await pollBackgroundTask(db, 'r7_xp_inflight', { waitSec: 0 });
  assert.equal(deadPolled.state, 'uncertain');
  assert.equal(deadPolled.error_code, 'DSH_RECONCILE_REQUIRED');
}));
