/**
 * CollabHub v3.2 — Core Dual-Graph Engine, Execution Brakes & Approval Gates,
 * MCP/HTTP/Playbooks/Triggers, PageRank/Blast-Radius/StuckDetector, LangGraph Interrupt-Resume,
 * Audit Hardening, and Codex Rounds 1–2.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  claimApprovalForExecutionTx, createApprovalRequest, decideApprovalRequest,
  deleteExecutionBrake, evaluateExecutionGates, finalizeApprovalExecutionTx,
  listApprovalRequests, releaseClaimedApprovalTx, saveExecutionBrake,
} from '../src/approval-gates.mjs';
import { approveAndResumeWithRuntime } from '../src/approval-resume.mjs';
import { WORKSPACE_ROOT } from '../src/config.mjs';
import {
  anchorNodeToAsset, claimIntent, completeIntent, computeAssetCoverage,
  computeBlastRadius, distillGraphContext, getMissionGraph, linkAssets, linkExplorationNodes,
  listAssets, listEvidenceReceipts, rankAssetsPageRank, recordEvidenceReceipt,
  rollupGoalProgress, scanProjectAssets, upsertAsset, upsertExplorationNode, verifyFindingWithReceipt,
} from '../src/dual-graph.mjs';
import { dispatchBackgroundTask } from '../src/executors.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import { collectHudSnapshot, renderStatusLine } from '../src/hud.mjs';
import { formatCyberHudCard } from '../src/mcp-app-ui.mjs';
import { handleToolCall } from '../src/mcp-server.mjs';
import { runPlaybook } from '../src/playbooks.mjs';
import { dispatchUpgradeTask, recordImprovementItem } from '../src/self-evolution.mjs';
import { diagnoseSystem, saveIncidentLesson } from '../src/self-improve.mjs';
import { detectStuckPatterns } from '../src/stuck-detector.mjs';
import { runTriggerNow, saveTrigger } from '../src/triggers.mjs';
import { promoteInboxFile, stageInboxFile } from '../src/workspace-room.mjs';
import {
  allocateIsolatedPort, createWorktree, mergeWorktree,
  reconcileWorktreeMerge, reviewWorktree, verifyWorktree,
} from '../src/worktree.mjs';
import {
  approvalStatus, callMcpRpc, callMcpTool, countRows, createRoom, expectApprovalRequired,
  gitCommitFile, gitExec, initGitRepo, insertRawTask, makeDispatchDeps, runNodeModule,
  saveGate, seedAgents, setupReviewedWorktree, withTestScope,
} from './v32-helpers.mjs';

const mcpErrorCount = (db) => countRows(db, "SELECT COUNT(*) AS n FROM improvement_items WHERE source = 'mcp_tool_error'");

test('v3.2 Dual-Graph: deterministic asset scan, workspace jail, intent lease & proof-gated receipts', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');

  // 1. Workspace jail enforcement on scanProjectAssets
  assert.throws(() => scanProjectAssets(db, { projectDir: tmp.root, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }), /allowed roots/i);

  // 2. Deterministic asset discovery (idempotent across repeated scans)
  const scan1 = scanProjectAssets(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  const scan2 = scanProjectAssets(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.equal(scan1.project, 'sample-service');
  assert.equal(scan1.scanned_files, 5);
  assert.ok(scan1.counts_by_kind.endpoint >= 2);
  assert.equal(scan1.counts_by_kind.table, 1);
  assert.equal(scan1.counts_by_kind.test, 1);

  const listed = listAssets(db, { project: 'sample-service' });
  const endpoints = listed.assets.filter((a) => a.kind === 'endpoint');
  const tables = listed.assets.filter((a) => a.kind === 'table');
  assert.equal(endpoints.length, 2);
  assert.equal(tables.length, 1);
  assert.equal(listed.assets.length, scan2.assets_upserted);

  // 3. Exploration Graph + TTL-leased Intent claim conflict + stale lease reclamation
  const missionId = 'mis_v32_test';
  const goal = upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'goal', title: 'Verify orders endpoint & ledger invariants', dedupeKey: 'root' });
  const intent = upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'intent', title: 'Check /api/orders idempotency', priority: 90, dedupeKey: 'intent_orders' });
  anchorNodeToAsset(db, { missionId, nodeId: intent.node_id, assetId: endpoints[0].asset_id, anchorRole: 'targets' });

  assert.equal(computeAssetCoverage(db, { project: 'sample-service', missionId }).in_progress_assets, 1);

  const claimed = claimIntent(db, { nodeId: intent.node_id, ownerAgent: 'codex', ttlMinutes: 30 });
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.owner_agent, 'codex');
  assert.throws(() => claimIntent(db, { nodeId: intent.node_id, ownerAgent: 'dsh', ttlMinutes: 30 }), (err) => err.code === 'INTENT_ALREADY_CLAIMED');

  db.prepare('UPDATE exploration_nodes SET lease_expires_at = ? WHERE node_id = ?').run(new Date(Date.now() - 60_000).toISOString(), intent.node_id);
  assert.equal(claimIntent(db, { nodeId: intent.node_id, ownerAgent: 'dsh', ttlMinutes: 15 }).owner_agent, 'dsh');

  // 4. Proof-Gated Invariant: finding CANNOT be created or promoted to verified without evidence receipt
  assert.throws(
    () => upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'finding', title: 'Unbacked claim', status: 'verified' }),
    (err) => err.code === 'FINDING_REQUIRES_EVIDENCE_RECEIPT',
  );

  // 5. Complete intent yielding a hypothesis finding + redacted receipt, then verify finding
  const completed = completeIntent(db, {
    nodeId: intent.node_id,
    ownerAgent: 'dsh',
    outcomeSummary: 'Observed missing idempotency key on /api/orders',
    receipt: {
      kind: 'test_run',
      summary: 'orders integration test output',
      command_or_ref: 'node --test test/server.test.mjs',
      exit_code: 1,
      payload_text: 'Bearer sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 token leaked in test fixture',
    },
    yieldedNodes: [
      { kind: 'finding', title: 'Missing idempotency check in /api/orders', severity: 'high', dedupe_key: 'fnd_orders' },
      { kind: 'fact', title: 'orders_ledger primary key is TEXT id', dedupe_key: 'fct_orders_pk' },
    ],
  });
  assert.equal(completed.intent.status, 'completed');
  assert.ok(completed.receipt.receipt_id);
  assert.equal(completed.receipt.secrets_redacted, true);
  assert.ok(!completed.receipt.payload_text.includes('sk-proj-'));

  const finding = completed.yielded_nodes.find((n) => n.kind === 'finding');
  assert.equal(finding.status, 'hypothesis');

  const verified = verifyFindingWithReceipt(db, { findingNodeId: finding.node_id, receiptId: completed.receipt.receipt_id, actor: 'codex', note: 'Confirmed from test receipt' });
  assert.equal(verified.finding.status, 'verified');
  assert.equal(verified.finding.verified_receipt_id, completed.receipt.receipt_id);

  // 6. Coverage map reflects flagged asset & bounded distilled context redacts secrets
  const covAfter = computeAssetCoverage(db, { project: 'sample-service', missionId });
  assert.equal(covAfter.flagged_assets, 1);
  assert.ok(covAfter.coverage_pct > 0);

  const distilled = distillGraphContext(db, { missionId, project: 'sample-service', maxChars: 900 });
  assert.ok(distilled.length <= 900);
  assert.match(distilled, /Dual-Graph Distilled Context/);
  assert.match(distilled, /verified:rcp_/);
  const fullGraph = getMissionGraph(db, { missionId, project: 'sample-service' });
  assert.equal(fullGraph.nodes.length, 4);
  assert.ok(fullGraph.edges.some((e) => e.relation === 'yields'));
  assert.ok(goal.node_id);
}));

test('v3.2 Execution Brakes & Approval Gates: scope precedence, fanout/retry brakes, payload binding & anti-replay', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. scope_allow + scope_deny (deny always wins)
  saveExecutionBrake(db, { name: 'Allow sample-service only', kind: 'scope_allow', targetPattern: '*sample-service*', effect: 'allow' });
  saveExecutionBrake(db, { name: 'Deny forbidden secrets paths', kind: 'scope_deny', targetPattern: '*.env*,*forbidden*', effect: 'deny' });

  const scopeDeps = { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] };
  await assert.rejects(
    () => dispatchBackgroundTask(db, { member: 'dsh', role: 'implementer', projectDir: tmp.otherProj, title: 'Touch forbidden repo', prompt: 'Inspect files' }, scopeDeps),
    (err) => err.code === 'SCOPE_DENIED' || err.code === 'OUT_OF_SCOPE',
  );
  await assert.rejects(
    () => dispatchBackgroundTask(db, { member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'Edit env', prompt: 'Update config', reservePaths: ['.env.production'] }, scopeDeps),
    (err) => err.code === 'SCOPE_DENIED',
  );

  // 2. risk_gate -> APPROVAL_REQUIRED, deduplicated pending request, payload mismatch & replay block
  saveExecutionBrake(db, { name: 'Gate schema modifications', kind: 'risk_gate', targetPattern: '*schema.mjs*,*migration*', riskLevel: 'high', effect: 'require_approval', reason: 'Schema edits require operator sign-off' });
  const gatedParams = { member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'Update src/schema.mjs', prompt: 'Add audit column to orders_ledger' };
  const deps = { ...scopeDeps, callBaton: async () => ({ run_id: 'hrun-v32-ok', session_id: 'sess-v32' }) };

  const { approvalId: firstApprovalId } = await expectApprovalRequired(() => dispatchBackgroundTask(db, gatedParams, deps));
  await assert.rejects(
    () => dispatchBackgroundTask(db, gatedParams, deps),
    (err) => err.code === 'APPROVAL_REQUIRED' && err.approval?.approval_id === firstApprovalId && err.approval?.deduplicated === true,
  );
  await assert.rejects(() => dispatchBackgroundTask(db, { ...gatedParams, approvalId: firstApprovalId }, deps), (err) => err.code === 'APPROVAL_REQUIRED');

  assert.equal(decideApprovalRequest(db, { approvalId: firstApprovalId, decision: 'approve', decidedBy: 'human-lead', note: 'Reviewed migration' }).status, 'approved');
  await assert.rejects(
    () => dispatchBackgroundTask(db, { ...gatedParams, prompt: 'DROP TABLE orders_ledger;', approvalId: firstApprovalId }, deps),
    (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
  );

  const dispatchedTask = await dispatchBackgroundTask(db, { ...gatedParams, approvalId: firstApprovalId }, deps);
  assert.equal(dispatchedTask.state, 'running');
  assert.equal(dispatchedTask.external_id, 'hrun-v32-ok');
  assert.equal(listApprovalRequests(db, { limit: 10 }).counts.consumed, 1);

  await assert.rejects(
    () => dispatchBackgroundTask(db, { ...gatedParams, approvalId: firstApprovalId }, deps),
    (err) => err.code === 'APPROVAL_ALREADY_CONSUMED',
  );

  // 3. fanout_brake blocks batch runaway
  const fanoutBrk = saveExecutionBrake(db, { name: 'Batch max 1', kind: 'fanout_brake', threshold: 1, effect: 'deny', reason: 'Max 1 task per batch in this test' });
  const okTask = await dispatchBackgroundTask(db, { batchId: 'batch_fanout_1', member: 'dsh', role: 'researcher', projectDir: tmp.proj, title: 'Read README', prompt: 'Summarize README.md' }, deps);
  assert.equal(okTask.batch_id, 'batch_fanout_1');
  await assert.rejects(
    () => dispatchBackgroundTask(db, { batchId: 'batch_fanout_1', member: 'dsh', role: 'researcher', projectDir: tmp.proj, title: 'Second task exceeds fanout', prompt: 'Summarize package.json' }, deps),
    (err) => err.code === 'FANOUT_BRAKE_DENIED',
  );
  deleteExecutionBrake(db, fanoutBrk.brake_id);

  // 4. retry_brake blocks after N consecutive failures
  for (let i = 0; i < 2; i += 1) {
    insertRawTask(db, { taskId: `fail_${i}`, projectDir: tmp.proj, role: 'tester', title: 'Fail task', prompt: 'run', state: 'failed' });
  }
  saveExecutionBrake(db, { name: 'Stop after 2 consecutive failures', kind: 'retry_brake', threshold: 2, effect: 'deny' });
  await assert.rejects(
    () => dispatchBackgroundTask(db, { member: 'dsh', role: 'researcher', projectDir: tmp.proj, title: 'Third try blocked', prompt: 'Should hit retry brake' }, deps),
    (err) => err.code === 'RETRY_BRAKE_DENIED',
  );
}));

test('v3.2 MCP Tools, dual-graph-mission playbook, triggers, Handoff Pack & HTTP routes E2E', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  const srv = await s.startServer(db, { dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] } });

  // 1. dual-graph-mission playbook seeds assets, root goal, 5 lane intents & anchors
  const mission = await runPlaybook(db, { playbook: 'dual-graph-mission', projectDir: tmp.proj, goal: 'Audit endpoints and test coverage across sample-service' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.equal(mission.playbook, 'dual-graph-mission');
  assert.ok(mission.scan.scanned_files >= 5);
  assert.equal(mission.intents.length, 5);

  // 2. MCP tools: collab_graph, collab_evidence, collab_approvals
  const firstIntent = mission.intents[0];
  assert.equal((await handleToolCall(db, 'collab_graph', { action: 'claim_intent', node_id: firstIntent.node_id, owner_agent: 'codex' })).intent.status, 'claimed');
  const recRes = await handleToolCall(db, 'collab_evidence', { action: 'record', mission_id: mission.mission_id, project: 'sample-service', node_id: firstIntent.node_id, kind: 'test_run', summary: 'MCP recorded smoke receipt', payload_text: '5 passed, 0 failed' });
  assert.ok(recRes.receipt.receipt_id.startsWith('rcp_'));
  const brakeRes = await handleToolCall(db, 'collab_approvals', { action: 'save_brake', name: 'MCP Risk Gate', kind: 'risk_gate', target_pattern: '*deploy*', risk_level: 'critical', effect: 'require_approval' });
  assert.equal(brakeRes.brake.kind, 'risk_gate');

  // 3. Handoff pack enriches markdown with Dual-Graph digest
  const pack = buildHandoffPack(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  assert.match(pack.markdown, /## Dual-Graph & Approval Gates/);
  assert.ok(pack.summary.dual_graph_assets >= 5);

  // 4. expire_stale_approvals trigger cleans expired pending approvals and stale intent leases
  const expiredApr = createApprovalRequest(db, { summary: 'Old expired action', payloadSha256: 'abc123', ttlMinutes: 1 });
  db.prepare('UPDATE approval_requests SET expires_at = ? WHERE approval_id = ?').run(new Date(Date.now() - 10_000).toISOString(), expiredApr.approval_id);
  const trg = saveTrigger(db, { name: 'Expire approvals & leases', kind: 'manual', action: 'expire_stale_approvals' });
  const trgRun = runTriggerNow(db, trg.trigger_id);
  assert.equal(trgRun.status, 'ok');
  assert.equal(trgRun.detail.approvals_expired, 1);

  // 5. HTTP API routes + static graph-studio.js + index.html
  const graphRes = await srv.get(`/api/graph/overview?mission_id=${encodeURIComponent(mission.mission_id)}`);
  assert.equal(graphRes.status, 200);
  assert.equal(graphRes.json.mission_id, mission.mission_id);
  assert.ok(graphRes.json.assets.length >= 5);
  assert.equal((await srv.get('/api/graph/coverage?project=sample-service')).status, 200);

  const dispRes = await srv.post('/api/tasks/dispatch', { member: 'dsh', role: 'implementer', project_dir: tmp.proj, title: 'Run deploy script', prompt: 'Deploy service' });
  assert.equal(dispRes.status, 202);
  assert.equal(dispRes.json.code, 'APPROVAL_REQUIRED');
  assert.ok(dispRes.json.approval?.approval_id);

  const decRes = await srv.post('/api/approvals/decide', { approval_id: dispRes.json.approval.approval_id, decision: 'reject', decided_by: 'qa' });
  assert.equal(decRes.status, 200);
  assert.equal(decRes.json.approval.status, 'rejected');

  const v4RootRes = await srv.get('/');
  assert.equal(v4RootRes.status, 200);
  assert.match(v4RootRes.text, /v4-assets/);

  const indexRes = await srv.get('/?legacy=1');
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.text, /v4-assets/);
  assert.match(indexRes.text, /<title>CollabHub[^<]*<\/title>/);

  // 6. Aider PageRank, Blast Radius & Stuck HTTP routes
  const rankRes = await srv.get('/api/graph/rank?project=sample-service');
  assert.equal(rankRes.status, 200);
  assert.ok(rankRes.json.assets.some((a) => a.ref_path === 'src/schema.mjs'));

  const blastRes = await srv.post('/api/graph/blast-radius', { project: 'sample-service', target_assets: ['src/schema.mjs'] });
  assert.equal(blastRes.status, 200);
  assert.ok(blastRes.json.direct_dependents.some((a) => a.ref_path === 'src/server.mjs'));
  assert.ok(blastRes.json.required_tests.some((a) => a.ref_path === 'test/server.test.mjs'));

  const stuckRes = await srv.get('/api/graph/stuck');
  assert.equal(stuckRes.status, 200);
  assert.equal(typeof stuckRes.json.count, 'number');
}));

test('v3.2 Aider PageRank/Blast-Radius, Goal Auto-Rollup & OpenHands StuckDetector', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. Scan captures depends_on + verifies edges & exports
  assert.ok(scanProjectAssets(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }).import_edges_linked >= 2);
  const schemaRanked = rankAssetsPageRank(db, { project: 'sample-service', focusAssets: ['src/schema.mjs'] }).assets.find((a) => a.ref_path === 'src/schema.mjs');
  assert.ok(schemaRanked && schemaRanked.rank_score > 0);
  assert.ok(schemaRanked.exports.includes('SQL'));

  const blast = computeBlastRadius(db, { project: 'sample-service', targetAssets: ['src/schema.mjs'] });
  assert.ok(blast.direct_dependents.some((a) => a.ref_path === 'src/server.mjs'));
  assert.ok(blast.affected_endpoints.some((a) => a.name === '/api/orders'));
  assert.ok(blast.affected_tables.some((a) => a.name === 'orders_ledger'));
  assert.ok(blast.required_tests.some((a) => a.ref_path === 'test/server.test.mjs'));

  // 2. Goal Auto-Rollup: open -> in_progress -> achieved
  const missionId = 'mis_rollup_1';
  const goal = upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'goal', title: 'Complete full check' });
  const intent1 = upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'intent', title: 'Step 1' });
  linkExplorationNodes(db, { missionId, fromNodeId: goal.node_id, toNodeId: intent1.node_id, relation: 'spawns' });
  const completed1 = completeIntent(db, { nodeId: intent1.node_id, ownerAgent: 'codex', yieldedNodes: [{ kind: 'finding', title: 'Issue X' }] });
  assert.equal(completed1.goal_rollups[0].status, 'in_progress');
  const rcp = recordEvidenceReceipt(db, { missionId, project: 'sample-service', summary: 'proof', payloadText: 'ok' });
  assert.equal(verifyFindingWithReceipt(db, { findingNodeId: completed1.yielded_nodes[0].node_id, receiptId: rcp.receipt_id }).goal_rollups[0].status, 'achieved');

  // 3. StuckDetector catches repeated_error_loop, thrashing_loop, intent_churn & silent_stall
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 35 * 60_000).toISOString();
  for (let i = 0; i < 3; i += 1) {
    insertRawTask(db, {
      taskId: `stuck_err_${i}`, projectDir: tmp.proj, role: 'tester', title: 'Run flaky suite',
      prompt: 'test', state: 'failed', payloadSha256: 'same_payload_hash', errorCode: 'ERR_FLAKY', now: nowIso,
    });
  }
  insertRawTask(db, { taskId: 'stuck_silent_1', projectDir: tmp.proj, member: 'claude', channel: 'claude-cli', title: 'Silent task', prompt: 'work', now: oldIso });

  const openIntent = upsertExplorationNode(db, { missionId, project: 'sample-service', kind: 'intent', title: 'Churning intent' });
  for (let i = 0; i < 3; i += 1) claimIntent(db, { nodeId: openIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });

  const stuck = detectStuckPatterns(db, { project: 'sample-service', stallMinutes: 15 });
  assert.equal(stuck.stuck, true);
  const types = new Set(stuck.patterns.map((p) => p.type));
  for (const expected of ['repeated_error_loop', 'thrashing_loop', 'intent_churn', 'silent_stall']) assert.ok(types.has(expected));
  assert.ok(diagnoseSystem(db).findings.some((f) => f.id === 'stuck_loops'));

  saveExecutionBrake(db, { name: 'Block stuck agent', kind: 'stuck_brake', targetPattern: '*', threshold: 1, effect: 'deny' });
  await assert.rejects(
    () => dispatchBackgroundTask(db, { member: 'dsh', role: 'tester', projectDir: tmp.proj, title: 'Retry same agent', prompt: 'Retry' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
    (err) => err.code === 'STUCK_BRAKE_DENIED',
  );

  const scanTrg = saveTrigger(db, { name: 'Stuck scan', kind: 'manual', action: 'stuck_loop_scan' });
  const scanRun = runTriggerNow(db, scanTrg.trigger_id);
  assert.equal(scanRun.status, 'ok');
  assert.ok(scanRun.detail.recorded >= 1);

  assert.ok((await handleToolCall(db, 'collab_graph', { action: 'rank_assets', project: 'sample-service' })).assets.length > 0);
  assert.ok((await handleToolCall(db, 'collab_graph', { action: 'blast_radius', project: 'sample-service', target_assets: ['src/schema.mjs'] })).required_tests.length >= 1);
  const mcpStuck = await handleToolCall(db, 'collab_graph', { action: 'stuck_check', project: 'sample-service' });
  assert.equal(mcpStuck.stuck, true);
  assert.match(formatCyberHudCard({ members: [], tasks: [], merge_queue: [], dual_graph: { coverage_pct: 80 }, pending_approvals: { pending: 2 }, stuck_loops: mcpStuck }), /80% cov/);
}));

test('v3.2 LangGraph Interrupt-Resume across task_dispatch/inbox_promote/worktree_merge, Auto-Receipts & Port Isolation', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj);
  const srv = await s.startServer(db, {
    dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-v32-resumed', session_id: 'sess-resumed' }) },
  });

  // 1. Worktree port isolation + auto-receipts on verify & merge + gated worktree_merge resume
  const wt1 = createWorktree(db, { repoDir: tmp.proj, taskId: 'wt_v32_p1', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
  const wt2 = createWorktree(db, { repoDir: tmp.proj, taskId: 'wt_v32_p2', member: 'codex', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
  assert.ok(wt1.isolated_port >= 15000 && wt1.isolated_port < 30000);
  assert.notEqual(wt1.isolated_port, wt2.isolated_port);
  assert.equal(allocateIsolatedPort(db, 'wt_v32_p1') >= 15000, true);

  gitCommitFile(wt1.worktree_path, 'README.md', '# Sample Service\nUpdated on wt1\n', 'wt1 update');
  reviewWorktree(db, { taskId: 'wt_v32_p1' });
  const verRes = await verifyWorktree(db, { taskId: 'wt_v32_p1', preset: 'node-test' });
  assert.equal(verRes.passed, true);
  assert.ok(verRes.receipt_id?.startsWith('rcp_'));

  const mergeBrk = saveGate(db, 'Gate worktree merges', { actionTypes: ['worktree_merge'] });
  const { approvalId: mergeAprId } = await expectApprovalRequired(() => mergeWorktree(db, { taskId: 'wt_v32_p1', confirmed: true }), { expectCanResume: true });
  const resumedMerge = await approveAndResumeWithRuntime(db, { approvalId: mergeAprId, decidedBy: 'release-mgr' });
  assert.equal(resumedMerge.resumed, true);
  assert.equal(resumedMerge.result.merged, true);
  assert.ok(resumedMerge.result.receipt_id?.startsWith('rcp_'));
  assert.equal(resumedMerge.approval.status, 'consumed');
  deleteExecutionBrake(db, mergeBrk.brake_id);

  // 2. Gate inbox_promote -> Interrupt -> Approve & Resume
  const room = await createRoom(db, { name: 'v32-promote-room', goal: 'Test gated inbox promotion', workspaceRoot: tmp.ws });
  stageInboxFile(db, { roomId: room.room_id, agent: 'codex', relPath: 'spec.md', content: '# Spec\nOK\n' });
  const promBrk = saveGate(db, 'Gate inbox promote', { actionTypes: ['inbox_promote'] });
  const { approvalId: promAprId } = await expectApprovalRequired(() => promoteInboxFile(db, { roomId: room.room_id, agent: 'codex', relPath: 'spec.md', confirmed: true }), { expectCanResume: true });
  const resumedPromote = await approveAndResumeWithRuntime(db, { approvalId: promAprId, decidedBy: 'lead' });
  assert.equal(resumedPromote.result.ok, true);
  assert.equal(resumedPromote.result.destination, 'spec.md');
  assert.equal(fs.readFileSync(path.join(room.room_dir, 'spec.md'), 'utf8'), '# Spec\nOK\n');
  deleteExecutionBrake(db, promBrk.brake_id);

  // 3. Task dispatch gated -> HTTP POST /api/approvals/resume -> Resumes task + Auto-receipt on completion
  saveGate(db, 'Gate intent dispatch', { targetPattern: '*IntentTask*' });
  const intent = upsertExplorationNode(db, { missionId: 'mis_res', project: 'sample-service', kind: 'intent', title: 'Intent work' });
  const { approvalId: dispAprId } = await expectApprovalRequired(
    () => dispatchBackgroundTask(db, { member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'IntentTask run', prompt: 'Execute intent step', intentId: intent.node_id, missionId: 'mis_res' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-v32-resumed' }) }),
    { expectCanResume: true },
  );
  const httpResume = await srv.post('/api/approvals/resume', { approval_id: dispAprId, decided_by: 'http-op' });
  assert.equal(httpResume.status, 200);
  assert.equal(httpResume.json.resumed, true);
  assert.equal(httpResume.json.approval.status, 'consumed');
  assert.equal(httpResume.json.result.state, 'running');

  await handleToolCall(db, 'collab_task_reconcile', { task_id: httpResume.json.result.task_id, state: 'completed', result_text: 'All checks green' });
  const taskReceipts = listEvidenceReceipts(db, { taskId: httpResume.json.result.task_id });
  assert.equal(taskReceipts.length, 1);
  assert.equal(taskReceipts[0].node_id, intent.node_id);

  // 4. CLI smoke check (`graph stuck` & `approvals list`) against isolated temp db/home
  const cliEnv = {
    ...process.env,
    COLLAB_HUB_HOME: path.join(tmp.root, 'cli-home'),
    COLLAB_HUB_POLICY_PATH: path.join(tmp.root, 'cli-policy.json'),
    COLLAB_HUB_DB_PATH: path.join(tmp.root, 'cli-smoke.db'),
    COLLAB_HUB_WORKSPACE: tmp.ws,
  };
  assert.equal(JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', 'graph', 'stuck'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' })).stuck, false);
  assert.equal(JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', 'approvals', 'list'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' })).counts.pending, 0);
}));

test('v3.2 Audit Hardening: stuck_brake scoping, safe merge/upgrade token retention, upgrade_dispatch resume, MCP structured APPROVAL_REQUIRED, HTTP 202 gates, HUD graph metrics & manifest parity', () => withTestScope('collabhub-v32-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj);
  const srv = await s.startServer(db, {
    dispatchDeps: { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-v32-audit', session_id: 'sess-audit' }) },
  });

  // 1. stuck_brake conjunctive scoping: stuck dsh != healthy claude, pattern mismatch != trigger
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  for (let i = 1; i <= 3; i += 1) {
    insertRawTask(db, {
      taskId: `t_stk_dsh_${i}`, projectDir: tmp.proj, title: `Fail ${i}`, prompt: `Prompt ${i}`,
      state: 'failed', errorCode: 'ECONNRESET', errorMessage: 'Reset by peer', now: nowIso,
    });
  }
  insertRawTask(db, { taskId: 't_stk_muse_stall', projectDir: tmp.proj, member: 'muse', role: 'researcher', channel: 'muse-tailnet', title: 'Silent muse', prompt: 'Check docs', now: oldIso });

  const wildStuck = saveExecutionBrake(db, { name: 'Wildcard stuck brake', kind: 'stuck_brake', actionTypes: ['task_dispatch'], targetPattern: '*', effect: 'require_approval' });
  assert.equal(evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'dsh', projectDir: tmp.proj, title: 'x', prompt: 'x' }).decision, 'require_approval');
  assert.equal(evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'claude', projectDir: tmp.proj, title: 'y', prompt: 'y' }).decision, 'allow');
  deleteExecutionBrake(db, wildStuck.brake_id);

  const loopOnlyBrake = saveExecutionBrake(db, { name: 'Only repeated error loops', kind: 'stuck_brake', actionTypes: ['task_dispatch'], targetPattern: 'repeated_error_loop', effect: 'deny' });
  assert.equal(evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'muse', projectDir: tmp.proj, title: 'z', prompt: 'z' }).decision, 'allow');
  const dshDenied = evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'dsh', projectDir: tmp.proj, title: 'z', prompt: 'z' });
  assert.equal(dshDenied.decision, 'deny');
  assert.equal(dshDenied.code, 'STUCK_BRAKE_DENIED');
  deleteExecutionBrake(db, loopOnlyBrake.brake_id);

  // 2. Failed mergeWorktree does NOT prematurely consume an approved token
  setupReviewedWorktree(db, tmp, { taskId: 'wt_conf_keep', file: 'README.md', content: '# Conflict branch side\n', commitMsg: 'branch edit' });
  gitCommitFile(tmp.proj, 'README.md', '# Conflict main side\n', 'main edit');

  const mergeBrk = saveGate(db, 'Gate worktree merge audit', { actionTypes: ['worktree_merge'] });
  const { approvalId: confAprId } = await expectApprovalRequired(() => mergeWorktree(db, { taskId: 'wt_conf_keep', confirmed: true }));
  decideApprovalRequest(db, { approvalId: confAprId, decision: 'approve', decidedBy: 'auditor' });
  assert.throws(() => mergeWorktree(db, { taskId: 'wt_conf_keep', confirmed: true, approvalId: confAprId }));
  assert.equal(approvalStatus(db, confAprId), 'executing');

  const inProgConf = reconcileWorktreeMerge(db, { taskId: 'wt_conf_keep', approvalId: confAprId });
  assert.equal(inProgConf.reconciled, false);
  assert.equal(inProgConf.outcome, 'merge_in_progress');
  assert.equal(inProgConf.approval_status, 'executing');
  assert.equal(approvalStatus(db, confAprId), 'executing');
  try { gitExec(tmp.proj, ['merge', '--abort']); } catch {}
  const afterAbortRec = reconcileWorktreeMerge(db, { taskId: 'wt_conf_keep', approvalId: confAprId });
  assert.equal(afterAbortRec.reconciled, true);
  assert.equal(afterAbortRec.outcome, 'not_merged_released');
  assert.equal(afterAbortRec.approval_status, 'approved');
  assert.equal(approvalStatus(db, confAprId), 'approved');

  // HTTP POST /api/worktrees/merge returns 202 when gated and 200 with approval_id after approval
  setupReviewedWorktree(db, tmp, { taskId: 'wt_http_ok', file: 'NOTES.md', content: 'clean change\n', commitMsg: 'clean note' });

  const merge202 = await srv.post('/api/worktrees/merge', { task_id: 'wt_http_ok', confirmed: true });
  assert.equal(merge202.status, 202);
  assert.equal(merge202.json.code, 'APPROVAL_REQUIRED');
  decideApprovalRequest(db, { approvalId: merge202.json.approval.approval_id, decision: 'approve', decidedBy: 'http-mgr' });
  const merge200 = await srv.post('/api/worktrees/merge', { task_id: 'wt_http_ok', confirmed: true, approval_id: merge202.json.approval.approval_id });
  assert.equal(merge200.status, 200);
  assert.equal(merge200.json.merged, true);
  deleteExecutionBrake(db, mergeBrk.brake_id);

  // 3. HTTP POST /api/rooms/promote returns 202 when gated and 200 with approval_id
  const room = await createRoom(db, { name: 'v32-http-promote', goal: 'Audit HTTP 202 promote', workspaceRoot: tmp.ws });
  stageInboxFile(db, { roomId: room.room_id, agent: 'codex', relPath: 'draft.md', content: '# Draft OK\n' });
  const promBrk = saveExecutionBrake(db, { name: 'Gate HTTP promote', kind: 'risk_gate', actionTypes: ['inbox_promote'], targetPattern: '*', effect: 'require_approval' });
  const prom202 = await srv.post('/api/rooms/promote', { room_id: room.room_id, agent: 'codex', rel_path: 'draft.md', confirmed: true });
  assert.equal(prom202.status, 202);
  decideApprovalRequest(db, { approvalId: prom202.json.approval.approval_id, decision: 'approve', decidedBy: 'http-mgr' });
  const prom200 = await srv.post('/api/rooms/promote', { room_id: room.room_id, agent: 'codex', rel_path: 'draft.md', confirmed: true, approval_id: prom202.json.approval.approval_id });
  assert.equal(prom200.status, 200);
  assert.equal(prom200.json.ok, true);
  deleteExecutionBrake(db, promBrk.brake_id);

  // 4. upgrade_dispatch HTTP 202 + approveAndResumeWithRuntime (desktop_packet)
  const imp = recordImprovementItem(db, { source: 'manual', category: 'reliability', severity: 'high', project: 'sample-service', title: 'Fix empty response handling', proposedFix: 'Add explicit 204 guard in server route.' });
  const upgBrk = saveExecutionBrake(db, { name: 'Gate self-upgrade dispatch', kind: 'risk_gate', actionTypes: ['upgrade_dispatch'], targetPattern: '*', effect: 'require_approval' });
  const upg202 = await srv.post('/api/system/evolve', { action: 'dispatch_upgrade', item_id: imp.item_id, project_dir: tmp.proj, member: 'codex' });
  assert.equal(upg202.status, 202);
  assert.equal(upg202.json.code, 'APPROVAL_REQUIRED');
  assert.equal(upg202.json.approval.can_resume, true);

  const resumedUpg = await approveAndResumeWithRuntime(db, { approvalId: upg202.json.approval.approval_id, decidedBy: 'ops-lead' }, { worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
  assert.equal(resumedUpg.resumed, true);
  assert.equal(resumedUpg.approval.status, 'consumed');
  assert.equal(resumedUpg.result.mode, 'desktop_packet');
  assert.ok(db.prepare('SELECT linked_worktree_id FROM improvement_items WHERE item_id = ?').get(imp.item_id).linked_worktree_id);
  deleteExecutionBrake(db, upgBrk.brake_id);

  // 5. MCP structured APPROVAL_REQUIRED without polluting improvement_items
  const mcpErrBefore = mcpErrorCount(db);
  saveExecutionBrake(db, { name: 'Gate MCP dispatch', kind: 'risk_gate', actionTypes: ['task_dispatch'], targetPattern: '*McpGate*', effect: 'require_approval' });
  const mcpResp = await callMcpTool(db, 'collab_dispatch', { member: 'claude', role: 'implementer', project_dir: WORKSPACE_ROOT, title: 'McpGate task', prompt: 'Verify MCP gate structured error' }, { id: 99 });
  assert.equal(mcpResp.result.isError, true);
  assert.equal(mcpResp.result.structuredContent?.code, 'APPROVAL_REQUIRED');
  assert.ok(mcpResp.result.structuredContent?.approval?.approval_id);
  assert.equal(mcpErrorCount(db), mcpErrBefore);

  // 6. Overview stuck_loops & HUD SQL-only graph/approval/stuck metrics
  scanProjectAssets(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  const ovResp = await srv.get('/api/overview');
  assert.equal(ovResp.status, 200);
  assert.equal(ovResp.json.stuck_loops.stuck, true);
  assert.ok(ovResp.json.stuck_loops.count >= 1);

  const hudSnap = collectHudSnapshot(db);
  assert.ok(hudSnap.graph.assets > 0);
  assert.ok(hudSnap.graph.pending_approvals >= 1);
  assert.ok(hudSnap.graph.stuck_loops >= 1);
  assert.equal(JSON.parse(renderStatusLine(hudSnap, { format: 'json' })).graph.pending_approvals, hudSnap.graph.pending_approvals);
  const hudLine = renderStatusLine(hudSnap, { format: 'statusline', width: 160 });
  assert.match(hudLine, /APR\d+/);
  assert.match(hudLine, /STK\d+/);
  assert.match(renderStatusLine(hudSnap, { format: 'card', width: 68 }), /GRAPH/);

  // 7. Manifest / documentation parity check
  for (const rel of ['server.json', 'smithery.yaml', 'public/llms.txt', 'extensions/collab-hub-browser/manifest.json', 'extensions/collab-hub-vscode/package.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(process.cwd(), rel), 'utf8'), /\b(54 tools|54 MCP|33 tools|\(33\)|\(54\)|"3\.1\.0"|v3\.1\.0)\b/i, `${rel} contains stale v3.1.0 / 54 / 33 metadata`);
  }
}));

test('v3.2 Codex Round 1 Adversarial Remediations (11 P1 + 7 P2)', () => withTestScope('collabhub-v32-r1-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj, { email: 'v32r1@test.local', name: 'V32 R1' });
  const baseDeps = makeDispatchDeps(tmp);
  const srv = await s.startServer(db, { dispatchDeps: { ...baseDeps, callBaton: async () => ({ run_id: 'hrun-v32-r1', session_id: 'sess-r1' }) } });

  // P1-1: MCP approval/brake mutation authority + profile allowlist
  const preApr = createApprovalRequest(db, { actionType: 'task_dispatch', summary: 'MCP self-approve guard test', payloadSha256: 'a'.repeat(64), member: 'dsh', projectDir: tmp.proj });
  const mcpErrBefore = mcpErrorCount(db);
  for (const act of ['approve', 'reject', 'approve_and_resume', 'save_brake', 'delete_brake']) {
    const denied = await callMcpTool(db, 'collab_approvals', { action: act, approval_id: preApr.approval_id, brake_id: 'brk_none', name: 'bad', kind: 'risk_gate' }, { id: `p1_1_${act}` });
    assert.equal(denied.result.isError, true, `action=${act} over MCP must require operator authority`);
    assert.equal(denied.result.structuredContent?.code, 'OPERATOR_AUTHORITY_REQUIRED');
  }
  assert.equal(mcpErrorCount(db), mcpErrBefore, 'authority refusals must not pollute improvement_items');
  assert.equal(approvalStatus(db, preApr.approval_id), 'pending');

  const opSession = {};
  const opOpts = { sessionState: opSession, allowOperatorMutations: true, operatorPrincipal: 'ops-sec' };
  await callMcpRpc(db, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-desktop', version: '1.0.0' } }, { id: 'p1_1_init', ...opOpts });
  const approvedViaMcp = await callMcpTool(db, 'collab_approvals', { action: 'approve', approval_id: preApr.approval_id, decided_by: 'spoofed-superadmin' }, { id: 'p1_1_op_ok', ...opOpts });
  assert.equal(approvedViaMcp.result.isError, undefined);
  assert.equal(approvedViaMcp.result.structuredContent?.approval?.decision_by, 'server:stdio:ops-sec');

  const disallowedResp = await callMcpTool(db, 'collab_approvals', { action: 'list' }, { id: 'p1_1_profile', profile: 'core' });
  assert.equal(disallowedResp.result.isError, true);
  assert.equal(disallowedResp.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

  // P1-2: task_dispatch payload hash completeness + taskId preservation + delayed lesson hit bump
  const g1 = evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'T1', prompt: 'P1', batchId: 'b_hash', reservePaths: ['src/b.mjs', 'src/a.mjs'] });
  const g2 = evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'T1', prompt: 'P1', batchId: 'b_hash', reservePaths: ['src/a.mjs', 'src/b.mjs'] });
  assert.equal(g1.payload_sha256, g2.payload_sha256, 'reservePaths sort order must canonicalize');

  const nowIso = new Date().toISOString();
  const lessonP12 = saveIncidentLesson(db, { member: 'dsh', errorCode: 'ERR_TEST', pattern: 'Test err', guardrail: 'Check return value before using result' });
  const hitsBefore = lessonP12.hits;
  const brkP12 = saveExecutionBrake(db, { name: 'Gate P1-2 fixed taskId', kind: 'risk_gate', actionTypes: ['task_dispatch'], targetPattern: '*P12Gate*', effect: 'require_approval' });
  const p12Base = { taskId: 'ch_p12_fixed', member: 'dsh', role: 'implementer', batchId: 'b_p12', projectDir: tmp.proj, title: 'P12Gate run', prompt: 'Verify role/batchId/reservePaths integrity', reservePaths: ['src/b.mjs', 'src/a.mjs'] };
  const { approvalId: aprP12 } = await expectApprovalRequired(() => dispatchBackgroundTask(db, p12Base, baseDeps), { expectCanResume: true });
  assert.equal(db.prepare('SELECT hits FROM incident_lessons WHERE id = ?').get(lessonP12.id).hits, hitsBefore, 'blocked dispatch must not increment lesson hits');
  decideApprovalRequest(db, { approvalId: aprP12, decision: 'approve', decidedBy: 'sec-lead' });

  for (const mutated of [
    { role: 'reviewer', batchId: 'b_p12', reservePaths: ['src/a.mjs', 'src/b.mjs'] },
    { role: 'implementer', batchId: 'b_evil', reservePaths: ['src/a.mjs', 'src/b.mjs'] },
    { role: 'implementer', batchId: 'b_p12', reservePaths: ['src/a.mjs', 'src/b.mjs', 'src/extra.mjs'] },
  ]) {
    await assert.rejects(() => dispatchBackgroundTask(db, { ...p12Base, approvalId: aprP12, ...mutated }, baseDeps), (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH');
  }
  const resumedP12 = await approveAndResumeWithRuntime(db, { approvalId: aprP12, decidedBy: 'sec-lead', allowAlreadyApproved: true }, { ...baseDeps, callBaton: async () => ({ run_id: 'hrun-p12-fixed', session_id: 's-p12' }) });
  assert.equal(resumedP12.result.task_id, 'ch_p12_fixed', 'resume must preserve explicit taskId');
  assert.equal(resumedP12.approval.status, 'consumed');
  assert.equal(db.prepare('SELECT hits FROM incident_lessons WHERE id = ?').get(lessonP12.id).hits, hitsBefore + 1, 'successful resume increments lesson hits once');
  deleteExecutionBrake(db, brkP12.brake_id);

  // P1-3: inbox_promote binds file content SHA-256 + room_id + task_scope
  const roomP13 = await createRoom(db, { name: 'v32-r1-promote', goal: 'Promote SHA binding test', workspaceRoot: tmp.ws });
  stageInboxFile(db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', content: '# SAFE CONTENT\n' });
  const brkP13 = saveExecutionBrake(db, { name: 'Gate inbox promote content hash', kind: 'risk_gate', actionTypes: ['inbox_promote'], targetPattern: '*', effect: 'require_approval' });
  const { approvalId: aprP13 } = await expectApprovalRequired(() => promoteInboxFile(db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', taskScope: 't_safe', confirmed: true }));
  decideApprovalRequest(db, { approvalId: aprP13, decision: 'approve', decidedBy: 'reviewer' });
  stageInboxFile(db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', content: '# TAMPERED CONTENT\n' });
  assert.throws(() => promoteInboxFile(db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', taskScope: 't_safe', confirmed: true, approvalId: aprP13 }), (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH');

  // P1-4: Cross-action denial, two-phase claim/release/finalize & upgrade->task link
  const crossAction = evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'codex', projectDir: tmp.proj, approvalId: aprP13 });
  assert.equal(crossAction.decision, 'deny');
  assert.equal(crossAction.code, 'APPROVAL_ACTION_MISMATCH');
  deleteExecutionBrake(db, brkP13.brake_id);

  const claimTestApr = createApprovalRequest(db, { actionType: 'worktree_merge', summary: 'Two-phase lock test', payloadSha256: 'b'.repeat(64), member: 'dsh', projectDir: tmp.proj });
  decideApprovalRequest(db, { approvalId: claimTestApr.approval_id, decision: 'approve', decidedBy: 'mgr' });
  const claimArgs = { approvalId: claimTestApr.approval_id, expectedActionType: 'worktree_merge', expectedPayloadSha256: 'b'.repeat(64) };
  assert.equal(claimApprovalForExecutionTx(db, claimArgs).status, 'executing');
  assert.throws(() => claimApprovalForExecutionTx(db, claimArgs), (err) => err.code === 'APPROVAL_IN_FLIGHT');
  releaseClaimedApprovalTx(db, { approvalId: claimTestApr.approval_id });
  assert.equal(approvalStatus(db, claimTestApr.approval_id), 'approved');
  claimApprovalForExecutionTx(db, claimArgs);
  assert.equal(finalizeApprovalExecutionTx(db, { approvalId: claimTestApr.approval_id }).status, 'consumed');

  const impInner = recordImprovementItem(db, { source: 'manual', category: 'reliability', severity: 'high', project: 'sample-service', title: 'Inner task gate upgrade item', proposedFix: 'Handle inner gate resume atomically.' });
  const innerTaskBrk = saveExecutionBrake(db, { name: 'Gate inner upgrade task_dispatch only', kind: 'risk_gate', actionTypes: ['task_dispatch'], targetPattern: '*Inner task gate*', effect: 'require_approval' });
  const upgDeps = { ...baseDeps, callBaton: async () => ({ run_id: 'hrun-upg-inner', session_id: 's-upg-inner' }) };
  const { approvalId: innerAprId } = await expectApprovalRequired(() => dispatchUpgradeTask(db, { itemId: impInner.item_id, projectDir: tmp.proj, member: 'dsh' }, upgDeps));
  const innerResumed = await approveAndResumeWithRuntime(db, { approvalId: innerAprId, decidedBy: 'ops' }, upgDeps);
  assert.equal(innerResumed.resumed, true);
  const impUpdated = db.prepare('SELECT status, linked_worktree_id, linked_task_id FROM improvement_items WHERE item_id = ?').get(impInner.item_id);
  assert.equal(impUpdated.status, 'in_progress');
  assert.ok(impUpdated.linked_worktree_id);
  assert.equal(impUpdated.linked_task_id, innerResumed.result.task_id);
  deleteExecutionBrake(db, innerTaskBrk.brake_id);

  // P1-5: Trigger disappears after approval creation -> pending/rejected token cannot bypass, approved token is consumed
  const fanBrk = saveExecutionBrake(db, { name: 'Fanout P1-5', kind: 'fanout_brake', actionTypes: ['task_dispatch'], targetPattern: '*', threshold: 1, effect: 'require_approval' });
  insertRawTask(db, { taskId: 't_p15_blocker', projectDir: tmp.proj, title: 'Blocker', prompt: 'Wait', now: nowIso });
  const p15Task = { member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'Queued behind fanout', prompt: 'Should consume token' };
  const { approvalId: aprP15 } = await expectApprovalRequired(() => dispatchBackgroundTask(db, p15Task, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }));
  db.prepare("UPDATE tasks SET state = 'cancelled' WHERE task_id = 't_p15_blocker'").run();
  await assert.rejects(() => dispatchBackgroundTask(db, { ...p15Task, approvalId: aprP15 }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }), (err) => err.code === 'APPROVAL_REQUIRED', 'pending approvalId must not allow when trigger clears');

  const rejAprP15 = createApprovalRequest(db, { actionType: 'task_dispatch', summary: 'Rejected clear-trigger test', payloadSha256: 'd'.repeat(64), member: 'dsh', projectDir: tmp.proj });
  decideApprovalRequest(db, { approvalId: rejAprP15.approval_id, decision: 'reject', decidedBy: 'ops' });
  assert.equal(evaluateExecutionGates(db, { actionType: 'task_dispatch', member: 'dsh', projectDir: tmp.proj, approvalId: rejAprP15.approval_id }).decision, 'deny');

  decideApprovalRequest(db, { approvalId: aprP15, decision: 'approve', decidedBy: 'ops' });
  const execWithClearedTrigger = await dispatchBackgroundTask(db, { ...p15Task, approvalId: aprP15 }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-p15' }) });
  assert.equal(execWithClearedTrigger.state, 'running');
  assert.equal(approvalStatus(db, aprP15), 'consumed');
  deleteExecutionBrake(db, fanBrk.brake_id);

  // P1-6: scanProjectAssets policy root + symlink/junction escape + canonical git root in dispatchUpgradeTask
  const outsideDir = s.mkDir('outside-secret-dir');
  fs.writeFileSync(path.join(outsideDir, 'leak.mjs'), 'export const SECRET = 1;\n');
  fs.symlinkSync(outsideDir, path.join(tmp.proj, 'src', 'escape-dir'), 'junction');
  try { fs.symlinkSync(path.join(outsideDir, 'leak.mjs'), path.join(tmp.proj, 'src', 'escape-file.mjs'), 'file'); } catch {}
  scanProjectAssets(db, { projectDir: tmp.proj, project: 'p16-jail', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
  const escAssets = listAssets(db, { project: 'p16-jail' }).assets;
  assert.ok(escAssets.length >= 3 && escAssets.every((a) => !String(a.ref_path || '').includes('leak.mjs') && !String(a.ref_path || '').includes('escape-')), 'symlinks/junctions escaping root must never be indexed');

  const policyFile = path.join(tmp.root, 'custom-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({ allowedWorkspaceRoot: tmp.ws, allowedWorktreeRoot: tmp.wts }));
  const childPolicyRes = runNodeModule(
    "import { openHubDb } from './src/db.mjs'; import { scanProjectAssets } from './src/dual-graph.mjs'; const db = openHubDb(':memory:'); const res = scanProjectAssets(db, { projectDir: process.env.TEST_PROJ_DIR, maxFiles: 20 }); console.log(JSON.stringify({ project: res.project, count: res.scanned_files }));",
    { env: { ...process.env, COLLAB_HUB_POLICY_PATH: policyFile, TEST_PROJ_DIR: tmp.proj } },
  );
  assert.equal(childPolicyRes.status, 0, childPolicyRes.stderr);
  assert.ok(JSON.parse(childPolicyRes.stdout).count >= 3, 'scanProjectAssets should honor policy allowedWorkspaceRoot');

  const scopeBrk = saveExecutionBrake(db, { name: 'Deny sample-service canonical root', kind: 'scope_deny', actionTypes: ['upgrade_dispatch'], targetPattern: `*${path.basename(tmp.proj)}*`, effect: 'deny' });
  const impSub = recordImprovementItem(db, { source: 'manual', category: 'security', severity: 'high', title: 'Subdir upgrade check' });
  await assert.rejects(() => dispatchUpgradeTask(db, { itemId: impSub.item_id, projectDir: path.join(tmp.proj, 'src'), member: 'codex' }, { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts }), (err) => err.code === 'SCOPE_DENIED');
  deleteExecutionBrake(db, scopeBrk.brake_id);

  // P1-7: Cross-project isolation in getMissionGraph & distillGraphContext
  const alphaGoal = upsertExplorationNode(db, { missionId: 'mis_alpha', project: 'alpha', kind: 'goal', title: 'Alpha Goal Secret' });
  const betaGoal = upsertExplorationNode(db, { missionId: 'mis_beta', project: 'beta', kind: 'goal', title: 'Beta Goal Secret' });
  const alphaGraph = getMissionGraph(db, { project: 'alpha' });
  assert.ok(alphaGraph.missions.every((m) => m.project === 'alpha'));
  assert.ok(alphaGraph.nodes.every((n) => n.project === 'alpha'));
  assert.throws(() => getMissionGraph(db, { project: 'alpha', missionId: betaGoal.node_id ? 'mis_beta' : 'mis_beta' }), /CROSS_PROJECT_MISSION_MISMATCH/);
  const gammaDistill = distillGraphContext(db, { project: 'gamma' });
  assert.equal(gammaDistill.includes('Alpha Goal Secret'), false);
  assert.equal(gammaDistill.includes('Beta Goal Secret'), false);
  assert.ok(alphaGoal.node_id && betaGoal.node_id);

  // P1-8: recordEvidenceReceipt redacts BEFORE truncating on summary, commandOrRef & payloadText
  const tailSecret = 'sk-secret1234567890abcdefghijklmnop';
  const bearerTok = 'mytopsecret_bearer_token_9876543210';
  const recRed = recordEvidenceReceipt(db, {
    project: 'p18', kind: 'command_output', actor: 'tester',
    summary: `${'S'.repeat(285)} ${tailSecret}`,
    commandOrRef: `${'C'.repeat(470)} Bearer ${bearerTok}`,
    payloadText: `${'A'.repeat(16500)} token=${tailSecret}`,
  });
  assert.equal(recRed.secrets_redacted, true);
  assert.equal(recRed.summary.includes('sk-secret'), false);
  assert.equal(recRed.command_or_ref.includes(bearerTok), false);
  assert.equal(recRed.payload_text.includes('sk-secret'), false);

  // P1-9: completeIntent strict boolean force (HTTP) & atomic transaction rollback
  const intP19 = upsertExplorationNode(db, { missionId: 'mis_p19', project: 'p19', kind: 'intent', title: 'Atomic complete test' });
  claimIntent(db, { nodeId: intP19.node_id, ownerAgent: 'codex' });
  assert.equal((await srv.post('/api/graph/nodes', { action: 'complete_intent', node_id: intP19.node_id, owner_agent: 'codex', force: 'false' })).status, 400);
  assert.throws(() => completeIntent(db, { nodeId: intP19.node_id, ownerAgent: 'codex', receipt: { summary: 'Partial receipt must roll back' }, yieldedNodes: [{ kind: 'finding', title: 'Unverified child fails', status: 'verified' }] }), /FINDING_REQUIRES_EVIDENCE_RECEIPT/);
  assert.equal(db.prepare('SELECT status FROM exploration_nodes WHERE node_id = ?').get(intP19.node_id).status, 'claimed', 'failed completeIntent must roll back node status atomically');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM evidence_receipts WHERE node_id = ?').get(intP19.node_id).c, 0);

  // P1-10: Receipt project, mission, and finding binding + UI selector
  const fA1 = upsertExplorationNode(db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding 1' });
  const fA2 = upsertExplorationNode(db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding 2' });
  const fAOtherMis = upsertExplorationNode(db, { missionId: 'mis_a2', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Mission2 Finding' });
  const rBeta = recordEvidenceReceipt(db, { missionId: 'mis_b', project: 'beta', kind: 'test_run', actor: 'codex', summary: 'Beta proof' });
  const rAlphaMis1Bound = recordEvidenceReceipt(db, { missionId: 'mis_a', project: 'alpha', nodeId: fA1.node_id, kind: 'test_run', actor: 'codex', summary: 'Bound to fA1' });

  assert.throws(() => verifyFindingWithReceipt(db, { findingNodeId: fA1.node_id, receiptId: rBeta.receipt_id }), /RECEIPT_PROJECT_MISMATCH/);
  assert.throws(() => verifyFindingWithReceipt(db, { findingNodeId: fAOtherMis.node_id, receiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_MISSION_MISMATCH/);
  assert.throws(() => verifyFindingWithReceipt(db, { findingNodeId: fA2.node_id, receiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_ALREADY_BOUND/);
  assert.throws(() => upsertExplorationNode(db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'verified', title: 'Bad direct', verifiedReceiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_ALREADY_BOUND/);
  assert.equal(verifyFindingWithReceipt(db, { findingNodeId: fA1.node_id, receiptId: rAlphaMis1Bound.receipt_id }).finding.status, 'verified');
  assert.match(fs.readFileSync(path.join(process.cwd(), 'web', 'src', 'views', 'CodeView.tsx'), 'utf8'), /merge-queue/);

  // P1-11: Linear wildcard ReDoS & segment/length guards
  assert.throws(() => saveExecutionBrake(db, { name: 'Too long pattern', kind: 'risk_gate', targetPattern: 'x'.repeat(245) }), /character limit/);
  assert.throws(() => saveExecutionBrake(db, { name: 'Too many segments', kind: 'risk_gate', targetPattern: Array.from({ length: 18 }, (_, i) => `s${i}`).join(',') }), /comma-separated segments/);
  const globBrk = saveExecutionBrake(db, { name: 'Linear wildcard perf gate', kind: 'risk_gate', actionTypes: ['custom'], targetPattern: 'a*a*a*a*a*a*a*a*a*a*a*a*b', effect: 'require_approval' });
  const t0 = performance.now();
  const gFast = evaluateExecutionGates(db, { actionType: 'custom', projectDir: '', title: `${'a'.repeat(500)}!` });
  const elapsedMs = performance.now() - t0;
  assert.equal(gFast.decision, 'allow');
  assert.ok(elapsedMs < 150, `linear wildcard took too long: ${elapsedMs}ms`);
  deleteExecutionBrake(db, globBrk.brake_id);

  // P2-1: Oversized resume snapshot stays valid JSON with can_resume=false
  const bigApr = createApprovalRequest(db, { actionType: 'task_dispatch', summary: 'Oversized resume check', payloadSha256: 'c'.repeat(64), member: 'dsh', projectDir: tmp.proj, resumePayload: { member: 'dsh', prompt: 'Z'.repeat(300 * 1024) } });
  assert.equal(bigApr.resume_payload?.__oversized, true);
  assert.equal(bigApr.can_resume, false);
  await assert.rejects(() => approveAndResumeWithRuntime(db, { approvalId: bigApr.approval_id, decidedBy: 'op' }), /APPROVAL_NO_RESUME_PAYLOAD/);

  // P2-2: listAssets, PageRank & BlastRadius per-project edge SQL scoping (>1000 assets)
  for (let i = 0; i < 1005; i += 1) upsertAsset(db, { project: 'bulk-a', kind: 'module', name: `m${i}`, refPath: `src/m${i}.mjs` });
  const b1 = upsertAsset(db, { project: 'scoped-b', kind: 'module', name: 'b1', refPath: 'src/b1.mjs' });
  const b2 = upsertAsset(db, { project: 'scoped-b', kind: 'module', name: 'b2', refPath: 'src/b2.mjs' });
  linkAssets(db, { fromAssetId: b1.asset_id, toAssetId: b2.asset_id, relation: 'depends_on' });

  const listA = listAssets(db, { project: 'bulk-a', limit: 200 });
  assert.equal(listA.total_assets, 1005);
  assert.equal(listA.truncated, true);
  assert.equal(listAssets(db, { project: 'scoped-b', limit: 200 }).edges.length, 1);
  assert.ok(rankAssetsPageRank(db, { project: 'scoped-b', focusAssets: [b1.asset_id] }).assets.some((a) => a.asset_id === b2.asset_id && a.in_degree === 1));
  assert.ok(computeBlastRadius(db, { project: 'scoped-b', targetAssets: [b2.asset_id] }).direct_dependents.some((a) => a.asset_id === b1.asset_id));

  // P2-3: rollupGoalProgress multi-level nested intents + per-goal isolation
  const rg1 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'goal', title: 'Nested Goal 1' });
  const ri1 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'completed', title: 'L1 Intent' });
  const ri2 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'completed', title: 'L2 Intent' });
  const rf1 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'finding', status: 'hypothesis', title: 'L2 Hypothesis' });
  const rg2 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'goal', title: 'Sibling Goal 2' });
  const ri3 = upsertExplorationNode(db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'open', title: 'G2 Intent' });
  for (const [fromNodeId, toNodeId, relation] of [[rg1.node_id, ri1.node_id, 'spawns'], [ri1.node_id, ri2.node_id, 'spawns'], [ri2.node_id, rf1.node_id, 'yields'], [rg2.node_id, ri3.node_id, 'spawns']]) {
    linkExplorationNodes(db, { missionId: 'mis_nest', fromNodeId, toNodeId, relation });
  }
  const rPre = rollupGoalProgress(db, { missionId: 'mis_nest' });
  const g1Pre = rPre.find((r) => r.goal_id === rg1.node_id);
  assert.equal(g1Pre.progress.total, 2);
  assert.equal(g1Pre.progress.unverified_findings, 1);
  assert.equal(g1Pre.status, 'in_progress');
  assert.equal(rPre.find((r) => r.goal_id === rg2.node_id).progress.total, 1);

  const rNest = recordEvidenceReceipt(db, { missionId: 'mis_nest', project: 'nest', kind: 'test_run', actor: 'codex', summary: 'Nested verified proof' });
  verifyFindingWithReceipt(db, { findingNodeId: rf1.node_id, receiptId: rNest.receipt_id });
  const g1Done = rollupGoalProgress(db, { missionId: 'mis_nest' }).find((r) => r.goal_id === rg1.node_id);
  assert.equal(g1Done.progress.unverified_findings, 0);
  assert.equal(g1Done.status, 'achieved');

  // P2-4: Partial unique index idx_worktrees_active_port + inactive port reuse
  const insWtPort = db.prepare(`INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, isolated_port, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'dsh', 'main', 'active', 18444, ?, ?)`);
  insWtPort.run('wt_port_1', tmp.proj, path.join(tmp.wts, 'p1'), path.join(tmp.wts, 'p1'), 'collab/dsh/wt_port_1', nowIso, nowIso);
  assert.throws(() => insWtPort.run('wt_port_2', tmp.proj, path.join(tmp.wts, 'p2'), path.join(tmp.wts, 'p2'), 'collab/dsh/wt_port_2', nowIso, nowIso), /UNIQUE constraint failed/);
  db.prepare("UPDATE worktrees SET state = 'merged' WHERE task_id = 'wt_port_1'").run();
  insWtPort.run('wt_port_2', tmp.proj, path.join(tmp.wts, 'p2'), path.join(tmp.wts, 'p2'), 'collab/dsh/wt_port_2', nowIso, nowIso);

  // P2-5: stuck-detector pushes batchId/project SQL filters BEFORE LIMIT 400
  const oldNoiseIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const insNoise = db.prepare(`INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES (?, 'batch_noise_p25', ?, 'codex', 'implementer', 'desktop-native', 'Noise', 'Noise', 'completed', ?, ?)`);
  for (let i = 0; i < 420; i += 1) insNoise.run(`t_noise_${i}`, tmp.otherProj, nowIso, nowIso);
  for (let i = 1; i <= 3; i += 1) {
    insertRawTask(db, {
      taskId: `t_p25_fail_${i}`, batchId: 'batch_target_p25', projectDir: tmp.proj, title: 'Err', prompt: 'Err',
      state: 'failed', errorCode: 'ETIMEDOUT', errorMessage: 'Timed out', now: oldNoiseIso,
    });
  }
  const stkBatch = detectStuckPatterns(db, { batchId: 'batch_target_p25' });
  assert.equal(stkBatch.stuck, true);
  assert.ok(stkBatch.patterns.some((p) => p.member === 'dsh'));

  // P2-6 & P2-7: Unified UI HTTP 202 APPROVAL_REQUIRED guards & HUD 0 fs.existsSync
  assert.match(fs.readFileSync(path.join(process.cwd(), 'web', 'src', 'views', 'CodeView.tsx'), 'utf8'), /APPROVAL_REQUIRED/);
  assert.match(fs.readFileSync(path.join(process.cwd(), 'web', 'src', 'components', 'DiffReviewPane.tsx'), 'utf8'), /APPROVAL_REQUIRED/);
  const origExists = fs.existsSync;
  let existsCalls = 0;
  const restoreExists = s.patch(fs, 'existsSync', (...args) => { existsCalls += 1; return origExists.apply(fs, args); });
  try {
    assert.ok(typeof collectHudSnapshot(db, { worktreeDir: tmp.wts }).health.score === 'number');
  } finally {
    restoreExists();
  }
  assert.equal(existsCalls, 0, 'collectHudSnapshot must not perform synchronous fs.existsSync probing');
}));

test('v3.2 Codex Round 2 Adversarial Remediations (15 Fixes)', () => withTestScope('collabhub-v32-r2-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);
  initGitRepo(tmp.proj, { email: 'v32r2@test.local', name: 'V32 R2' });
  const baseDeps = makeDispatchDeps(tmp);
  const srv = await s.startServer(db, { dispatchDeps: { ...baseDeps, callBaton: async () => ({ run_id: 'hrun-v32-r2', session_id: 'sess-r2' }) } });

  // NEW P1-A: Pre-dispatch mail reservation failure releases approval & cleans task (no token=consumed, tasks=0)
  const brkLease = saveExecutionBrake(db, { name: 'Gate lease fail rollback', kind: 'risk_gate', actionTypes: ['task_dispatch'], targetPattern: '*LeaseRollback*', effect: 'require_approval' });
  const leaseTask = { taskId: 'ch_p1a_lease', member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'LeaseRollback run', prompt: 'Reserve paths fail test', reservePaths: ['src/server.mjs'] };
  const { approvalId: aprLeaseId } = await expectApprovalRequired(() => dispatchBackgroundTask(db, leaseTask, baseDeps));
  decideApprovalRequest(db, { approvalId: aprLeaseId, decision: 'approve', decidedBy: 'ops' });

  let sendCalls = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(db, { ...leaseTask, approvalId: aprLeaseId }, {
      workspaceRoot: tmp.ws, extraRoots: [tmp.wts],
      reserveMailPaths: async () => { throw new Error('mail server unreachable'); },
      callBaton: async () => { sendCalls += 1; return { run_id: 'should-not-send' }; },
    }),
    /mail server unreachable/,
  );
  assert.equal(sendCalls, 0);
  assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?', 'ch_p1a_lease'), 0);
  assert.equal(approvalStatus(db, aprLeaseId), 'approved');

  const retriedP1a = await dispatchBackgroundTask(db, { ...leaseTask, approvalId: aprLeaseId }, { ...baseDeps, callBaton: async () => { sendCalls += 1; return { run_id: 'hrun-p1a-ok' }; } });
  assert.equal(sendCalls, 1);
  assert.equal(retriedP1a.state, 'running');
  assert.equal(approvalStatus(db, aprLeaseId), 'consumed');
  deleteExecutionBrake(db, brkLease.brake_id);

  // NEW P1-B: Uncommitted rolled-back SQLite tx NEVER publishes hubBus events
  const evMis = 'mis_p1b_tx';
  const intP1b = upsertExplorationNode(db, { missionId: evMis, project: 'p1b', kind: 'intent', title: 'TX Event Isolation' });
  claimIntent(db, { nodeId: intP1b.node_id, ownerAgent: 'codex' });
  const receivedEvents = [];
  const offP1b = s.onBus((ev) => receivedEvents.push(ev));
  try {
    assert.throws(() => completeIntent(db, { nodeId: intP1b.node_id, ownerAgent: 'codex', receipt: { summary: 'Will roll back cleanly' }, yieldedNodes: [{ kind: 'finding', title: 'Missing receipt fails', status: 'verified' }] }), /FINDING_REQUIRES_EVIDENCE_RECEIPT/);
    assert.equal(receivedEvents.filter((e) => e.type === 'evidence.recorded').length, 0, 'rolled-back tx must emit 0 bus events');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM evidence_receipts WHERE mission_id = ?').get(evMis).c, 0);

    completeIntent(db, { nodeId: intP1b.node_id, ownerAgent: 'codex', receipt: { summary: 'Committed cleanly' } });
    assert.equal(receivedEvents.filter((e) => e.type === 'evidence.recorded').length, 1, 'committed tx must publish buffered bus event');
  } finally {
    offP1b();
  }

  // NEW P1-C: Deeply nested preview secrets (depth > 5) are redacted
  const deepApr = createApprovalRequest(db, { actionType: 'task_dispatch', summary: 'Deep redaction test', payloadSha256: 'e'.repeat(64), member: 'dsh', projectDir: tmp.proj, payloadPreview: { l1: { l2: { l3: { l4: { l5: { l6: { secret: 'sk-deepsecret1234567890abcdefghij' } } } } } } } });
  const rawPreview = db.prepare('SELECT payload_preview_json FROM approval_requests WHERE approval_id = ?').get(deepApr.approval_id).payload_preview_json;
  assert.equal(rawPreview.includes('sk-deepsecret'), false);
  assert.match(rawPreview, /\[MAX_DEPTH_REDACTED\]/);

  // NEW P2-A: mailMessageId included in gate hash & approval separation
  const brkMail = saveExecutionBrake(db, { name: 'Gate mailMessageId hash', kind: 'risk_gate', actionTypes: ['task_dispatch'], targetPattern: '*MailBind*', effect: 'require_approval' });
  const mailBase = { taskId: 'ch_p2a_fixed', member: 'dsh', role: 'implementer', projectDir: tmp.proj, title: 'MailBind run', prompt: 'Bind mail A' };
  const { err: errA } = await expectApprovalRequired(() => dispatchBackgroundTask(db, { ...mailBase, mailMessageId: 'mail-A' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }));
  const { err: errB } = await expectApprovalRequired(() => dispatchBackgroundTask(db, { ...mailBase, mailMessageId: 'mail-B' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }));
  assert.notEqual(errA.approval.payload_sha256, errB.approval.payload_sha256);
  assert.notEqual(errA.approval.approval_id, errB.approval.approval_id);
  const resMailB = await approveAndResumeWithRuntime(db, { approvalId: errB.approval.approval_id, decidedBy: 'ops' }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-mail-b' }) });
  assert.equal(resMailB.result.mail_message_id, 'mail-B');
  deleteExecutionBrake(db, brkMail.brake_id);

  // P1-1: HTTP /mcp session binds profile/allowlist at initialize & ignores query escalation
  const httpInit = await srv.post('/mcp?profile=core', { jsonrpc: '2.0', id: 201, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-desktop' } } }, { csrf: false });
  assert.equal(httpInit.status, 200);
  const httpSessId = httpInit.headers.get('mcp-session-id');
  assert.ok(httpSessId);
  const httpEsc = await srv.post('/mcp?profile=full&tools=collab_approvals', { jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'collab_approvals', arguments: { action: 'list' } } }, { csrf: false, headers: { 'Mcp-Session-Id': httpSessId } });
  assert.equal(httpEsc.status, 200);
  assert.equal(httpEsc.json.result.isError, true);
  assert.equal(httpEsc.json.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

  // P1-4: reconcileWorktreeMerge finalizes half-committed merge & releases unmerged executing approval
  const { sha: wtReviewedSha } = setupReviewedWorktree(db, tmp, {
    taskId: 'wt_r2_reconcile', file: 'RECONCILE.md', content: 'reconcile fixture\n',
    commitMsg: 'reconcile commit', gitAuthor: { email: 'v32r2@test.local', name: 'V32 R2' },
  });

  const mergeBrkR2 = saveGate(db, 'Gate reconcile test', { actionTypes: ['worktree_merge'] });
  const { approvalId: aprMergeRec, err: mergeErrR2 } = await expectApprovalRequired(() => mergeWorktree(db, { taskId: 'wt_r2_reconcile', confirmed: true }));
  decideApprovalRequest(db, { approvalId: aprMergeRec, decision: 'approve', decidedBy: 'ops' });
  const claimMergeArgs = { approvalId: aprMergeRec, expectedActionType: 'worktree_merge', expectedPayloadSha256: mergeErrR2.approval.payload_sha256 };
  claimApprovalForExecutionTx(db, claimMergeArgs);

  const unmergedRec = reconcileWorktreeMerge(db, { taskId: 'wt_r2_reconcile', approvalId: aprMergeRec });
  assert.equal(unmergedRec.outcome, 'not_merged_released');
  assert.equal(unmergedRec.approval_status, 'approved');

  claimApprovalForExecutionTx(db, claimMergeArgs);
  gitExec(tmp.proj, ['merge', '--no-ff', wtReviewedSha, '-m', 'simulated crash after git merge']);
  const recResp = await srv.post('/api/worktrees/reconcile-merge', { task_id: 'wt_r2_reconcile', approval_id: aprMergeRec, cleanup: false });
  assert.equal(recResp.status, 200);
  assert.equal(recResp.json.outcome, 'merged_finalized');
  assert.equal(recResp.json.approval_status, 'consumed');
  assert.equal(db.prepare('SELECT state FROM worktrees WHERE task_id = ?').get('wt_r2_reconcile').state, 'merged');
  assert.equal(approvalStatus(db, aprMergeRec), 'consumed');
  deleteExecutionBrake(db, mergeBrkR2.brake_id);

  // P1-7: Shared mission_id across projects isolates edges & anchors strictly per project
  const shAlpha = upsertExplorationNode(db, { missionId: 'shared_m', project: 'alpha', kind: 'goal', title: 'Alpha Shared Goal' });
  const shBetaG = upsertExplorationNode(db, { missionId: 'shared_m', project: 'beta', kind: 'goal', title: 'Beta Shared Goal' });
  const shBetaI = upsertExplorationNode(db, { missionId: 'shared_m', project: 'beta', kind: 'intent', title: 'Beta Shared Intent', detail: 'Beta secret' });
  linkExplorationNodes(db, { missionId: 'shared_m', fromNodeId: shBetaG.node_id, toNodeId: shBetaI.node_id, relation: 'spawns', note: 'beta-edge-note' });
  const shBetaAst = upsertAsset(db, { project: 'beta', kind: 'module', name: 'beta.mjs', refPath: 'src/beta.mjs' });
  anchorNodeToAsset(db, { missionId: 'shared_m', nodeId: shBetaI.node_id, assetId: shBetaAst.asset_id, anchorRole: 'targets' });
  const sharedAlphaView = getMissionGraph(db, { project: 'alpha', missionId: 'shared_m' });
  assert.equal(sharedAlphaView.nodes.length, 1);
  assert.equal(sharedAlphaView.nodes[0].node_id, shAlpha.node_id);
  assert.equal(sharedAlphaView.edges.length, 0, 'shared mission_id must not leak beta edges into alpha view');
  assert.equal(sharedAlphaView.anchors.length, 0, 'shared mission_id must not leak beta anchors into alpha view');

  // P1-9: completeIntent claimed owner omission & strict boolean force
  const intOwner = upsertExplorationNode(db, { missionId: 'mis_own', project: 'own', kind: 'intent', title: 'Owned Intent' });
  claimIntent(db, { nodeId: intOwner.node_id, ownerAgent: 'codex' });
  assert.throws(() => completeIntent(db, { nodeId: intOwner.node_id }), (err) => err.code === 'INTENT_OWNER_MISMATCH');
  assert.throws(() => completeIntent(db, { nodeId: intOwner.node_id, ownerAgent: 'codex', force: 'false' }), (err) => err.code === 'INVALID_FORCE_FLAG');
  await assert.rejects(() => handleToolCall(db, 'collab_graph', { action: 'complete_intent', node_id: intOwner.node_id, owner_agent: 'codex', force: 'false' }), /force must be a strict boolean/);

  // P1-10: upsertExplorationNode rejects mission mismatch on existing finding
  const fEx = upsertExplorationNode(db, { missionId: 'mis_ex_a', project: 'proj_x', kind: 'finding', status: 'hypothesis', title: 'Existing finding' });
  const rExB = recordEvidenceReceipt(db, { missionId: 'mis_ex_b', project: 'proj_x', kind: 'test_run', actor: 'codex', summary: 'Other mission proof' });
  assert.throws(() => upsertExplorationNode(db, { nodeId: fEx.node_id, missionId: 'mis_ex_b', project: 'proj_x', kind: 'finding', title: 'Existing finding', status: 'verified', verifiedReceiptId: rExB.receipt_id }), (err) => err.code === 'NODE_MISSION_MISMATCH');

  // P2-2: 10,303 project edges + 510 assets coverage accuracy + edges_truncated flag
  const largeAssets = [];
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (let i = 0; i < 510; i += 1) largeAssets.push(upsertAsset(db, { project: 'large-p22', kind: 'module', name: `m${i}.mjs`, refPath: `src/m${i}.mjs` }));
    const insEdge = db.prepare('INSERT INTO asset_edges (edge_id, from_asset_id, to_asset_id, relation, created_at) VALUES (?, ?, ?, ?, ?)');
    insEdge.run('e_target_dep', largeAssets[1].asset_id, largeAssets[0].asset_id, 'depends_on', '2025-01-01T00:00:00Z');
    for (let i = 0; i < 10302; i += 1) insEdge.run(`e_noise_${i}`, largeAssets[2 + (i % 250)].asset_id, largeAssets[252 + Math.floor(i / 250)].asset_id, 'depends_on', '2026-01-01T00:00:00Z');
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
  assert.equal(computeAssetCoverage(db, { project: 'large-p22' }).in_scope_assets, 510, 'computeAssetCoverage must not cap at 500 assets');
  const blastLarge = computeBlastRadius(db, { project: 'large-p22', targetAssets: [largeAssets[0].asset_id] });
  assert.ok(blastLarge.direct_dependents.some((a) => a.asset_id === largeAssets[1].asset_id), '10,303 edges must still find direct dependent');
  assert.equal(blastLarge.edges_truncated, false);
  const listEdgeTrunc = listAssets(db, { project: 'large-p22', edgeLimit: 100 });
  assert.equal(listEdgeTrunc.edges_truncated, true);
  assert.equal(listEdgeTrunc.truncated, true);

  // P2-3: rollupGoalProgress exits 'achieved' when child intent turns 'failed'
  const gExit = upsertExplorationNode(db, { missionId: 'mis_exit', project: 'exitp', kind: 'goal', title: 'Exit Achieved Goal' });
  const iExit = upsertExplorationNode(db, { missionId: 'mis_exit', project: 'exitp', kind: 'intent', title: 'Child Intent' });
  linkExplorationNodes(db, { missionId: 'mis_exit', fromNodeId: gExit.node_id, toNodeId: iExit.node_id, relation: 'spawns' });
  assert.equal(completeIntent(db, { nodeId: iExit.node_id, ownerAgent: 'codex', status: 'completed' }).goal_rollups.find((r) => r.goal_id === gExit.node_id).status, 'achieved');
  const exitRoll = completeIntent(db, { nodeId: iExit.node_id, ownerAgent: 'codex', status: 'failed', force: true }).goal_rollups.find((r) => r.goal_id === gExit.node_id);
  assert.equal(exitRoll.status, 'failed');
  assert.equal(exitRoll.progress.pct, 0);

  // P2-4: v310 -> v320 migration resolves duplicate active ports and builds idx_worktrees_active_port
  const legacyDbPath = s.dbPath('legacy-v310.db');
  const leg = s.openRawDb(legacyDbPath);
  const escProj = tmp.proj.replaceAll("'", "''");
  leg.exec(`
    CREATE TABLE worktrees (task_id TEXT PRIMARY KEY, repo_dir TEXT NOT NULL, worktree_path TEXT NOT NULL, wsl_path TEXT NOT NULL, branch_name TEXT NOT NULL, member TEXT NOT NULL, base_ref TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', isolated_port INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO worktrees VALUES ('wt_leg_old', '${escProj}', 'p1', 'p1', 'b1', 'dsh', 'main', 'active', 18888, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO worktrees VALUES ('wt_leg_new', '${escProj}', 'p2', 'p2', 'b2', 'dsh', 'main', 'active', 18888, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
    PRAGMA user_version = 310;
  `);
  s.closeRawDb(leg);
  const migratedDb = s.openDb(legacyDbPath);
  assert.equal(Number(migratedDb.prepare('PRAGMA user_version').get().user_version), 320);
  assert.ok(migratedDb.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_worktrees_active_port'").get());
  const portRows = migratedDb.prepare('SELECT task_id, isolated_port FROM worktrees ORDER BY updated_at DESC').all();
  assert.equal(portRows[0].task_id, 'wt_leg_new');
  assert.equal(portRows[0].isolated_port, 18888);
  assert.notEqual(portRows[1].isolated_port, 18888);

  // P2-5: stuck-detector escapes '_' in LIKE project_dir filter
  const nowIso = new Date().toISOString();
  const withinWindowIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const svcDashDir = path.join(tmp.ws, 'service-api');
  const svcUnderDir = path.join(tmp.ws, 'service_api');
  const insDash = db.prepare(`INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES (?, ?, 'codex', 'implementer', 'desktop-native', 'Ok', 'Ok', 'completed', ?, ?)`);
  for (let i = 0; i < 405; i += 1) insDash.run(`t_dash_${i}`, svcDashDir, nowIso, nowIso);
  for (let i = 1; i <= 3; i += 1) {
    insertRawTask(db, {
      taskId: `t_under_fail_${i}`, projectDir: svcUnderDir, title: 'Err', prompt: 'Err',
      state: 'failed', errorCode: 'EPIPE', errorMessage: 'Broken', now: withinWindowIso,
    });
  }
  const stkExact = detectStuckPatterns(db, { project: 'service_api' });
  assert.equal(stkExact.stuck, true);
  assert.ok(stkExact.count >= 1);

  // P2-7: collectHudSnapshot does 0 fs.existsSync and 0 process.kill probes
  insertRawTask(db, { taskId: 't_hud_pid', projectDir: tmp.proj, member: 'sim', role: 'tester', channel: 'generic-cli', title: 'HUD', prompt: 'HUD', ownerPid: 12345, now: nowIso });
  const origExists = fs.existsSync;
  let existsCalls = 0;
  let killCalls = 0;
  const rEx = s.patch(fs, 'existsSync', (...args) => { existsCalls += 1; return origExists.apply(fs, args); });
  const rKill = s.patch(process, 'kill', () => { killCalls += 1; return true; });
  try {
    assert.ok(typeof collectHudSnapshot(db, { worktreeDir: tmp.wts }).health.score === 'number');
  } finally {
    rEx();
    rKill();
  }
  assert.equal(existsCalls, 0, 'collectHudSnapshot must make 0 fs.existsSync calls');
  assert.equal(killCalls, 0, 'collectHudSnapshot must make 0 process.kill calls');
}));
