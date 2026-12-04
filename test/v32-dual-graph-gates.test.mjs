/**
 * CollabHub v3.2.0 — E2E regression suite for ARTEX-inspired safe multi-agent capabilities:
 *  1. Dual-Graph Engine: deterministic asset discovery (modules, endpoints, SQL tables, tests),
 *     workspace jail enforcement, TTL-leased Intent Frontier locking/reclamation, auto-anchored yields,
 *     Asset Coverage Map & secret-redacted bounded context distillation.
 *  2. Verifiable Evidence Receipts ("Keep Its Receipts"): SHA-256 hashed & redacted proofs,
 *     hard FINDING_REQUIRES_EVIDENCE_RECEIPT invariant before verified transition.
 *  3. Runtime Execution Brakes & Approval Gates: scope_deny > scope_allow precedence, fanout_brake,
 *     retry_brake, risk_gate APPROVAL_REQUIRED flow, tampered-payload fail-closed guard,
 *     and one-time atomic approval consumption blocking replay.
 *  4. Full MCP Tools (`collab_graph`, `collab_evidence`, `collab_approvals`), `dual-graph-mission`
 *     playbook, `expire_stale_approvals` trigger, Handoff Pack enrichment, and live HTTP API + UI assets.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';

import {
  claimApprovalForExecutionTx, computeApprovalPayloadHash, createApprovalRequest, decideApprovalRequest,
  deleteExecutionBrake, evaluateExecutionGates, finalizeApprovalExecutionTx,
  listApprovalRequests, listExecutionBrakes, releaseClaimedApprovalTx, saveExecutionBrake,
} from '../src/approval-gates.mjs';
import { approveAndResumeWithRuntime } from '../src/approval-resume.mjs';
import { bootstrapWorkspace } from '../src/bootstrap.mjs';
import { MEMORY_DIR, WORKSPACE_ROOT, normalizeRole } from '../src/config.mjs';
import { createDashboardServer } from '../src/dashboard.mjs';
import {
  bindDbCanonicalPath, clearMemberCooldown, getBusStreamKey, getCommittedMemorySnapshot,
  getDbInstanceId, isChannelProjectAuthDenied, isProcessAlive, logEvent, onDbTransactionSettled,
  openHubDb, recordChannelProjectAuthDenied, upsertMemberStatus,
} from '../src/db.mjs';
import { createHotBackup } from '../src/doctor.mjs';
import {
  anchorNodeToAsset, claimIntent, completeIntent, computeAssetCoverage,
  computeBlastRadius, distillGraphContext, getMissionGraph, linkAssets, linkExplorationNodes,
  listAssets, listEvidenceReceipts, rankAssetsPageRank, recordEvidenceReceipt,
  rollupGoalProgress, scanProjectAssets, upsertAsset, upsertExplorationNode, verifyFindingWithReceipt,
} from '../src/dual-graph.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from '../src/event-bus.mjs';
import { appendTaskLog, cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, reconcilePreSendDispatchRollbacks, sweepOrphanTasks } from '../src/executors.mjs';
import { buildHandoffPack } from '../src/handoff-pack.mjs';
import { collectHudSnapshot, renderStatusLine } from '../src/hud.mjs';
import { buildA2AAgentCard, exportOtlpGenAiTraces } from '../src/interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsage, recordMcpClientActivity } from '../src/live-usage.mjs';
import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from '../src/mail-sync.mjs';
import { formatCyberHudCard } from '../src/mcp-app-ui.mjs';
import { getToolsForProfile, handleMcpJsonRpcMessage, handleToolCall } from '../src/mcp-server.mjs';
import { flushPendingMemoryExports, listMemoryNotes, resolveIsolatedMemoryDir, writeMemoryNote } from '../src/memory.mjs';
import { runPlaybook } from '../src/playbooks.mjs';
import { planDispatch } from '../src/prober.mjs';
import { registerAgent } from '../src/registry.mjs';
import { planWorkOrder, resolveTaskLane } from '../src/router.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from '../src/quality-gate.mjs';
import { listRecipes } from '../src/recipes.mjs';
import { dispatchUpgradeTask, recordImprovementItem } from '../src/self-evolution.mjs';
import { diagnoseSystem, saveIncidentLesson } from '../src/self-improve.mjs';
import { buildSessionBrief, runLifecycleHook } from '../src/session-hooks.mjs';
import { applySetup, planSetup } from '../src/setup.mjs';
import { detectStuckPatterns } from '../src/stuck-detector.mjs';
import { computeAgentTelemetry } from '../src/telemetry.mjs';
import { encodeToon, estimateToonSavings } from '../src/toon.mjs';
import { runTriggerNow, saveTrigger, startTriggerScheduler } from '../src/triggers.mjs';
import { saveWebhook, startWebhookDispatcher } from '../src/webhooks.mjs';
import { appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, promoteInboxFile, reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim, stageInboxFile } from '../src/workspace-room.mjs';
import {
  allocateIsolatedPort, cleanupWorktree, createWorktree, mergeWorktree,
  reconcileWorktreeMerge, reviewWorktree, verifyWorktree,
} from '../src/worktree.mjs';

function makeTempWorkspace(prefix = 'collabhub-v32-') {
  const root = (fs.realpathSync.native || fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(root, 'ws');
  const wts = path.join(root, 'wts');
  const proj = path.join(ws, 'sample-service');
  const otherProj = path.join(ws, 'forbidden-repo');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'test'), { recursive: true });
  fs.mkdirSync(otherProj, { recursive: true });
  fs.mkdirSync(wts, { recursive: true });

  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'sample-service', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(proj, 'README.md'), '# Sample Service\n');
  fs.writeFileSync(path.join(proj, 'src', 'server.mjs'), [
    "import { SQL } from './schema.mjs';",
    'export function route(url) {',
    "  if (url.pathname === '/api/orders') return SQL.length;",
    "  if (url.pathname === '/api/users') return 200;",
    '  return 404;',
    '}',
  ].join('\n'));
  fs.writeFileSync(path.join(proj, 'src', 'schema.mjs'), [
    'export const SQL = `',
    '  CREATE TABLE IF NOT EXISTS orders_ledger (id TEXT PRIMARY KEY);',
    '`;',
  ].join('\n'));
  fs.writeFileSync(path.join(proj, 'test', 'server.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { route } from '../src/server.mjs';",
    "test('route smoke', () => { assert.equal(route({ pathname: '/api/users' }), 200); });",
  ].join('\n'));

  return {
    root,
    dbPath: path.join(root, 'hub.db'),
    ws,
    wts,
    proj,
    otherProj,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeHub() {
  const db = openHubDb(':memory:');
  return { db, close: () => db.close() };
}

function seedAgents(db) {
  upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'claude', channel: 'claude-cli', state: 'online', sessions: [], detail: 'ready' });
  upsertMemberStatus(db, { member: 'muse', channel: 'muse-tailnet', state: 'idle', sessions: [], detail: 'idle' });
}

test('v3.2 Dual-Graph: deterministic asset scan, workspace jail, intent lease & proof-gated receipts', () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  try {
    // 1. Workspace jail enforcement on scanProjectAssets
    assert.throws(
      () => scanProjectAssets(hub.db, { projectDir: tmp.root, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      /allowed roots/i,
    );

    // 2. Deterministic asset discovery (idempotent across repeated scans)
    const scan1 = scanProjectAssets(hub.db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    const scan2 = scanProjectAssets(hub.db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    assert.equal(scan1.project, 'sample-service');
    assert.equal(scan1.scanned_files, 5);
    assert.ok(scan1.counts_by_kind.endpoint >= 2);
    assert.equal(scan1.counts_by_kind.table, 1);
    assert.equal(scan1.counts_by_kind.test, 1);

    const listed = listAssets(hub.db, { project: 'sample-service' });
    const endpoints = listed.assets.filter((a) => a.kind === 'endpoint');
    const tables = listed.assets.filter((a) => a.kind === 'table');
    assert.equal(endpoints.length, 2);
    assert.equal(tables.length, 1);
    assert.equal(listed.assets.length, scan2.assets_upserted);

    // 3. Exploration Graph + TTL-leased Intent claim conflict + stale lease reclamation
    const missionId = 'mis_v32_test';
    const goal = upsertExplorationNode(hub.db, {
      missionId,
      project: 'sample-service',
      kind: 'goal',
      title: 'Verify orders endpoint & ledger invariants',
      dedupeKey: 'root',
    });
    const intent = upsertExplorationNode(hub.db, {
      missionId,
      project: 'sample-service',
      kind: 'intent',
      title: 'Check /api/orders idempotency',
      priority: 90,
      dedupeKey: 'intent_orders',
    });
    anchorNodeToAsset(hub.db, { missionId, nodeId: intent.node_id, assetId: endpoints[0].asset_id, anchorRole: 'targets' });

    const covBefore = computeAssetCoverage(hub.db, { project: 'sample-service', missionId });
    assert.equal(covBefore.in_progress_assets, 1);

    const claimed = claimIntent(hub.db, { nodeId: intent.node_id, ownerAgent: 'codex', ttlMinutes: 30 });
    assert.equal(claimed.status, 'claimed');
    assert.equal(claimed.owner_agent, 'codex');

    // Another agent cannot steal an active lease
    assert.throws(
      () => claimIntent(hub.db, { nodeId: intent.node_id, ownerAgent: 'dsh', ttlMinutes: 30 }),
      (err) => err.code === 'INTENT_ALREADY_CLAIMED',
    );

    // Simulate expired lease -> next claim reclaims cleanly
    hub.db.prepare('UPDATE exploration_nodes SET lease_expires_at = ? WHERE node_id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), intent.node_id);
    const reclaimed = claimIntent(hub.db, { nodeId: intent.node_id, ownerAgent: 'dsh', ttlMinutes: 15 });
    assert.equal(reclaimed.owner_agent, 'dsh');

    // 4. Proof-Gated Invariant: finding CANNOT be created or promoted to verified without evidence receipt
    assert.throws(
      () => upsertExplorationNode(hub.db, {
        missionId,
        project: 'sample-service',
        kind: 'finding',
        title: 'Unbacked claim',
        status: 'verified',
      }),
      (err) => err.code === 'FINDING_REQUIRES_EVIDENCE_RECEIPT',
    );

    // 5. Complete intent yielding a hypothesis finding + redacted receipt, then verify finding
    const completed = completeIntent(hub.db, {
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
        {
          kind: 'finding',
          title: 'Missing idempotency check in /api/orders',
          severity: 'high',
          dedupe_key: 'fnd_orders',
        },
        {
          kind: 'fact',
          title: 'orders_ledger primary key is TEXT id',
          dedupe_key: 'fct_orders_pk',
        },
      ],
    });
    assert.equal(completed.intent.status, 'completed');
    assert.ok(completed.receipt.receipt_id);
    assert.equal(completed.receipt.secrets_redacted, true);
    assert.ok(!completed.receipt.payload_text.includes('sk-proj-'));

    const finding = completed.yielded_nodes.find((n) => n.kind === 'finding');
    assert.equal(finding.status, 'hypothesis');

    // Verify finding with the immutable SHA-256 receipt
    const verified = verifyFindingWithReceipt(hub.db, {
      findingNodeId: finding.node_id,
      receiptId: completed.receipt.receipt_id,
      actor: 'codex',
      note: 'Confirmed from test receipt',
    });
    assert.equal(verified.finding.status, 'verified');
    assert.equal(verified.finding.verified_receipt_id, completed.receipt.receipt_id);

    // 6. Coverage map reflects flagged asset & bounded distilled context redacts secrets
    const covAfter = computeAssetCoverage(hub.db, { project: 'sample-service', missionId });
    assert.equal(covAfter.flagged_assets, 1);
    assert.ok(covAfter.coverage_pct > 0);

    const distilled = distillGraphContext(hub.db, { missionId, project: 'sample-service', maxChars: 900 });
    assert.ok(distilled.length <= 900);
    assert.match(distilled, /Dual-Graph Distilled Context/);
    assert.match(distilled, /verified:rcp_/);
    const fullGraph = getMissionGraph(hub.db, { missionId, project: 'sample-service' });
    assert.equal(fullGraph.nodes.length, 4);
    assert.ok(fullGraph.edges.some((e) => e.relation === 'yields'));
    assert.ok(goal.node_id);
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Execution Brakes & Approval Gates: scope precedence, fanout/retry brakes, payload binding & anti-replay', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  try {
    seedAgents(hub.db);

    // 1. scope_allow + scope_deny (deny always wins)
    saveExecutionBrake(hub.db, {
      name: 'Allow sample-service only',
      kind: 'scope_allow',
      targetPattern: '*sample-service*',
      effect: 'allow',
    });
    saveExecutionBrake(hub.db, {
      name: 'Deny forbidden secrets paths',
      kind: 'scope_deny',
      targetPattern: '*.env*,*forbidden*',
      effect: 'deny',
    });

    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.otherProj,
        title: 'Touch forbidden repo',
        prompt: 'Inspect files',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => err.code === 'SCOPE_DENIED' || err.code === 'OUT_OF_SCOPE',
    );

    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'Edit env',
        prompt: 'Update config',
        reservePaths: ['.env.production'],
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => err.code === 'SCOPE_DENIED',
    );

    // 2. risk_gate -> APPROVAL_REQUIRED, deduplicated pending request, payload mismatch & replay block
    saveExecutionBrake(hub.db, {
      name: 'Gate schema modifications',
      kind: 'risk_gate',
      targetPattern: '*schema.mjs*,*migration*',
      riskLevel: 'high',
      effect: 'require_approval',
      reason: 'Schema edits require operator sign-off',
    });

    const gatedParams = {
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'Update src/schema.mjs',
      prompt: 'Add audit column to orders_ledger',
    };
    const deps = {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-ok', session_id: 'sess-v32' }),
    };

    let firstApprovalId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, gatedParams, deps),
      (err) => {
        firstApprovalId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED' && Boolean(firstApprovalId);
      },
    );

    // Repeating identical dispatch before approval deduplicates to the SAME pending approval_id
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, gatedParams, deps),
      (err) => err.code === 'APPROVAL_REQUIRED' && err.approval?.approval_id === firstApprovalId && err.approval?.deduplicated === true,
    );

    // Cannot bypass while still pending
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...gatedParams, approvalId: firstApprovalId }, deps),
      (err) => err.code === 'APPROVAL_REQUIRED',
    );

    // Approve by human operator
    const approved = decideApprovalRequest(hub.db, {
      approvalId: firstApprovalId,
      decision: 'approve',
      decidedBy: 'human-lead',
      note: 'Reviewed migration',
    });
    assert.equal(approved.status, 'approved');

    // Tampered prompt must fail closed with APPROVAL_PAYLOAD_MISMATCH (approval remains unconsumed!)
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...gatedParams, prompt: 'DROP TABLE orders_ledger;', approvalId: firstApprovalId }, deps),
      (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
    );

    // Valid exact payload succeeds ONCE and atomically marks approval_requests.status = 'consumed'
    const dispatchedTask = await dispatchBackgroundTask(hub.db, { ...gatedParams, approvalId: firstApprovalId }, deps);
    assert.equal(dispatchedTask.state, 'running');
    assert.equal(dispatchedTask.external_id, 'hrun-v32-ok');
    const afterConsume = listApprovalRequests(hub.db, { limit: 10 });
    assert.equal(afterConsume.counts.consumed, 1);

    // Replaying the same consumed approval_id fails closed
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...gatedParams, approvalId: firstApprovalId }, deps),
      (err) => err.code === 'APPROVAL_ALREADY_CONSUMED',
    );

    // 3. fanout_brake blocks batch runaway
    const fanoutBrk = saveExecutionBrake(hub.db, {
      name: 'Batch max 1',
      kind: 'fanout_brake',
      threshold: 1,
      effect: 'deny',
      reason: 'Max 1 task per batch in this test',
    });
    const okTask = await dispatchBackgroundTask(hub.db, {
      batchId: 'batch_fanout_1',
      member: 'dsh',
      role: 'researcher',
      projectDir: tmp.proj,
      title: 'Read README',
      prompt: 'Summarize README.md',
    }, deps);
    assert.equal(okTask.batch_id, 'batch_fanout_1');

    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        batchId: 'batch_fanout_1',
        member: 'dsh',
        role: 'researcher',
        projectDir: tmp.proj,
        title: 'Second task exceeds fanout',
        prompt: 'Summarize package.json',
      }, deps),
      (err) => err.code === 'FANOUT_BRAKE_DENIED',
    );
    deleteExecutionBrake(hub.db, fanoutBrk.brake_id);

    // 4. retry_brake blocks after N consecutive failures
    for (let i = 0; i < 2; i += 1) {
      const now = new Date().toISOString();
      hub.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES (?, ?, 'dsh', 'tester', 'dsh-baton', 'Fail task', 'run', 'failed', ?, ?)
      `).run(`fail_${i}`, tmp.proj, now, now);
    }
    saveExecutionBrake(hub.db, {
      name: 'Stop after 2 consecutive failures',
      kind: 'retry_brake',
      threshold: 2,
      effect: 'deny',
    });
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'researcher',
        projectDir: tmp.proj,
        title: 'Third try blocked',
        prompt: 'Should hit retry brake',
      }, deps),
      (err) => err.code === 'RETRY_BRAKE_DENIED',
    );
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 MCP Tools, dual-graph-mission playbook, triggers, Handoff Pack & HTTP routes E2E', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  seedAgents(hub.db);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. dual-graph-mission playbook seeds assets, root goal, 5 lane intents & anchors
    const mission = await runPlaybook(hub.db, {
      playbook: 'dual-graph-mission',
      projectDir: tmp.proj,
      goal: 'Audit endpoints and test coverage across sample-service',
    }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    assert.equal(mission.playbook, 'dual-graph-mission');
    assert.ok(mission.scan.scanned_files >= 5);
    assert.equal(mission.intents.length, 5);

    // 2. MCP tools: collab_graph, collab_evidence, collab_approvals
    const firstIntent = mission.intents[0];
    const claimedRes = await handleToolCall(hub.db, 'collab_graph', {
      action: 'claim_intent',
      node_id: firstIntent.node_id,
      owner_agent: 'codex',
    });
    assert.equal(claimedRes.intent.status, 'claimed');

    const recRes = await handleToolCall(hub.db, 'collab_evidence', {
      action: 'record',
      mission_id: mission.mission_id,
      project: 'sample-service',
      node_id: firstIntent.node_id,
      kind: 'test_run',
      summary: 'MCP recorded smoke receipt',
      payload_text: '5 passed, 0 failed',
    });
    assert.ok(recRes.receipt.receipt_id.startsWith('rcp_'));

    const brakeRes = await handleToolCall(hub.db, 'collab_approvals', {
      action: 'save_brake',
      name: 'MCP Risk Gate',
      kind: 'risk_gate',
      target_pattern: '*deploy*',
      risk_level: 'critical',
      effect: 'require_approval',
    });
    assert.equal(brakeRes.brake.kind, 'risk_gate');

    // 3. Handoff pack enriches markdown with Dual-Graph digest
    const pack = buildHandoffPack(hub.db, {
      projectDir: tmp.proj,
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
    });
    assert.match(pack.markdown, /## Dual-Graph & Approval Gates/);
    assert.ok(pack.summary.dual_graph_assets >= 5);

    // 4. expire_stale_approvals trigger cleans expired pending approvals and stale intent leases
    const expiredApr = createApprovalRequest(hub.db, {
      summary: 'Old expired action',
      payloadSha256: 'abc123',
      ttlMinutes: 1,
    });
    hub.db.prepare('UPDATE approval_requests SET expires_at = ? WHERE approval_id = ?')
      .run(new Date(Date.now() - 10_000).toISOString(), expiredApr.approval_id);
    const trg = saveTrigger(hub.db, {
      name: 'Expire approvals & leases',
      kind: 'manual',
      action: 'expire_stale_approvals',
    });
    const trgRun = runTriggerNow(hub.db, trg.trigger_id);
    assert.equal(trgRun.status, 'ok');
    assert.equal(trgRun.detail.approvals_expired, 1);

    // 5. HTTP API routes + static graph-studio.js + index.html
    const graphRes = await fetch(`${baseUrl}/api/graph/overview?mission_id=${encodeURIComponent(mission.mission_id)}`);
    assert.equal(graphRes.status, 200);
    const graphJson = await graphRes.json();
    assert.equal(graphJson.mission_id, mission.mission_id);
    assert.ok(graphJson.assets.length >= 5);

    const covRes = await fetch(`${baseUrl}/api/graph/coverage?project=sample-service`);
    assert.equal(covRes.status, 200);

    const dispRes = await fetch(`${baseUrl}/api/tasks/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({
        member: 'dsh',
        role: 'implementer',
        project_dir: tmp.proj,
        title: 'Run deploy script',
        prompt: 'Deploy service',
      }),
    });
    assert.equal(dispRes.status, 202);
    const dispJson = await dispRes.json();
    assert.equal(dispJson.code, 'APPROVAL_REQUIRED');
    assert.ok(dispJson.approval?.approval_id);

    const decRes = await fetch(`${baseUrl}/api/approvals/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ approval_id: dispJson.approval.approval_id, decision: 'reject', decided_by: 'qa' }),
    });
    assert.equal(decRes.status, 200);
    const decJson = await decRes.json();
    assert.equal(decJson.approval.status, 'rejected');

    const studioAsset = await fetch(`${baseUrl}/assets/graph-studio.js`);
    assert.equal(studioAsset.status, 200);
    const studioText = await studioAsset.text();
    assert.match(studioText, /createGraphStudioController/);

    const v4RootRes = await fetch(`${baseUrl}/`);
    assert.equal(v4RootRes.status, 200);
    assert.match(await v4RootRes.text(), /v4-assets/);

    const indexRes = await fetch(`${baseUrl}/?legacy=1`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /data-view="graph"/);
    assert.match(indexHtml, /<title>CollabHub[^<]*<\/title>/);
    assert.match(indexHtml, /id="brandVersion" hidden/);

    // 6. Aider PageRank, Blast Radius & Stuck HTTP routes
    const rankRes = await fetch(`${baseUrl}/api/graph/rank?project=sample-service`);
    assert.equal(rankRes.status, 200);
    const rankJson = await rankRes.json();
    assert.ok(rankJson.assets.some((a) => a.ref_path === 'src/schema.mjs'));

    const blastRes = await fetch(`${baseUrl}/api/graph/blast-radius`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ project: 'sample-service', target_assets: ['src/schema.mjs'] }),
    });
    assert.equal(blastRes.status, 200);
    const blastJson = await blastRes.json();
    assert.ok(blastJson.direct_dependents.some((a) => a.ref_path === 'src/server.mjs'));
    assert.ok(blastJson.required_tests.some((a) => a.ref_path === 'test/server.test.mjs'));

    const stuckRes = await fetch(`${baseUrl}/api/graph/stuck`);
    assert.equal(stuckRes.status, 200);
    const stuckJson = await stuckRes.json();
    assert.equal(typeof stuckJson.count, 'number');
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Aider PageRank/Blast-Radius, Goal Auto-Rollup & OpenHands StuckDetector', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  seedAgents(hub.db);
  try {
    // 1. Scan captures depends_on + verifies edges & exports
    const scan = scanProjectAssets(hub.db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    assert.ok(scan.import_edges_linked >= 2);

    const ranked = rankAssetsPageRank(hub.db, { project: 'sample-service', focusAssets: ['src/schema.mjs'] });
    const schemaRanked = ranked.assets.find((a) => a.ref_path === 'src/schema.mjs');
    assert.ok(schemaRanked && schemaRanked.rank_score > 0);
    assert.ok(schemaRanked.exports.includes('SQL'));

    const blast = computeBlastRadius(hub.db, { project: 'sample-service', targetAssets: ['src/schema.mjs'] });
    assert.ok(blast.direct_dependents.some((a) => a.ref_path === 'src/server.mjs'));
    assert.ok(blast.affected_endpoints.some((a) => a.name === '/api/orders'));
    assert.ok(blast.affected_tables.some((a) => a.name === 'orders_ledger'));
    assert.ok(blast.required_tests.some((a) => a.ref_path === 'test/server.test.mjs'));

    // 2. Goal Auto-Rollup: open -> in_progress -> achieved
    const missionId = 'mis_rollup_1';
    const goal = upsertExplorationNode(hub.db, { missionId, project: 'sample-service', kind: 'goal', title: 'Complete full check' });
    const intent1 = upsertExplorationNode(hub.db, { missionId, project: 'sample-service', kind: 'intent', title: 'Step 1' });
    linkExplorationNodes(hub.db, { missionId, fromNodeId: goal.node_id, toNodeId: intent1.node_id, relation: 'spawns' });
    const completed1 = completeIntent(hub.db, {
      nodeId: intent1.node_id,
      ownerAgent: 'codex',
      yieldedNodes: [{ kind: 'finding', title: 'Issue X' }],
    });
    // Still has hypothesis finding -> in_progress, not achieved yet
    assert.equal(completed1.goal_rollups[0].status, 'in_progress');
    const hypFinding = completed1.yielded_nodes[0];
    const rcp = recordEvidenceReceipt(hub.db, { missionId, project: 'sample-service', summary: 'proof', payloadText: 'ok' });
    const verifiedRes = verifyFindingWithReceipt(hub.db, { findingNodeId: hypFinding.node_id, receiptId: rcp.receipt_id });
    assert.equal(verifiedRes.goal_rollups[0].status, 'achieved');

    // 3. StuckDetector catches repeated_error_loop, thrashing_loop, intent_churn & silent_stall
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 35 * 60_000).toISOString();
    for (let i = 0; i < 3; i += 1) {
      hub.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, payload_sha256, error_code, created_at, updated_at)
        VALUES (?, ?, 'dsh', 'tester', 'dsh-baton', 'Run flaky suite', 'test', 'failed', 'same_payload_hash', 'ERR_FLAKY', ?, ?)
      `).run(`stuck_err_${i}`, tmp.proj, nowIso, nowIso);
    }
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('stuck_silent_1', ?, 'claude', 'implementer', 'claude-cli', 'Silent task', 'work', 'running', ?, ?)
    `).run(tmp.proj, oldIso, oldIso);

    const openIntent = upsertExplorationNode(hub.db, { missionId, project: 'sample-service', kind: 'intent', title: 'Churning intent' });
    for (let i = 0; i < 3; i += 1) claimIntent(hub.db, { nodeId: openIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });

    const stuck = detectStuckPatterns(hub.db, { project: 'sample-service', stallMinutes: 15 });
    assert.equal(stuck.stuck, true);
    const types = new Set(stuck.patterns.map((p) => p.type));
    assert.ok(types.has('repeated_error_loop'));
    assert.ok(types.has('thrashing_loop'));
    assert.ok(types.has('intent_churn'));
    assert.ok(types.has('silent_stall'));

    const diag = diagnoseSystem(hub.db);
    assert.ok(diag.findings.some((f) => f.id === 'stuck_loops'));

    // stuck_brake intercepts new dispatch when stuck loops exist
    saveExecutionBrake(hub.db, {
      name: 'Block stuck agent',
      kind: 'stuck_brake',
      targetPattern: '*',
      threshold: 1,
      effect: 'deny',
    });
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'tester',
        projectDir: tmp.proj,
        title: 'Retry same agent',
        prompt: 'Retry',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => err.code === 'STUCK_BRAKE_DENIED',
    );

    // stuck_loop_scan trigger records high severity patterns to improvement_items
    const scanTrg = saveTrigger(hub.db, { name: 'Stuck scan', kind: 'manual', action: 'stuck_loop_scan' });
    const scanRun = runTriggerNow(hub.db, scanTrg.trigger_id);
    assert.equal(scanRun.status, 'ok');
    assert.ok(scanRun.detail.recorded >= 1);

    // MCP actions + formatCyberHudCard check
    const mcpRank = await handleToolCall(hub.db, 'collab_graph', { action: 'rank_assets', project: 'sample-service' });
    assert.ok(mcpRank.assets.length > 0);
    const mcpBlast = await handleToolCall(hub.db, 'collab_graph', { action: 'blast_radius', project: 'sample-service', target_assets: ['src/schema.mjs'] });
    assert.ok(mcpBlast.required_tests.length >= 1);
    const mcpStuck = await handleToolCall(hub.db, 'collab_graph', { action: 'stuck_check', project: 'sample-service' });
    assert.equal(mcpStuck.stuck, true);
    const hudCard = formatCyberHudCard({
      members: [],
      tasks: [],
      merge_queue: [],
      dual_graph: { coverage_pct: 80 },
      pending_approvals: { pending: 2 },
      stuck_loops: mcpStuck,
    });
    assert.match(hudCard, /80% cov/);
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 LangGraph Interrupt-Resume across task_dispatch/inbox_promote/worktree_merge, Auto-Receipts & Port Isolation', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32 Test', 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-resumed', session_id: 'sess-resumed' }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Worktree port isolation + auto-receipts on verify & merge + gated worktree_merge resume
    const wt1 = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_v32_p1', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    const wt2 = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_v32_p2', member: 'codex', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    assert.ok(wt1.isolated_port >= 15000 && wt1.isolated_port < 30000);
    assert.notEqual(wt1.isolated_port, wt2.isolated_port);
    assert.equal(allocateIsolatedPort(hub.db, 'wt_v32_p1') >= 15000, true);

    fs.writeFileSync(path.join(wt1.worktree_path, 'README.md'), '# Sample Service\nUpdated on wt1\n');
    execFileSync('git', ['add', 'README.md'], { cwd: wt1.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32', 'commit', '-m', 'wt1 update'], { cwd: wt1.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_v32_p1' });

    const verRes = await verifyWorktree(hub.db, { taskId: 'wt_v32_p1', preset: 'node-test' });
    assert.equal(verRes.passed, true);
    assert.ok(verRes.receipt_id?.startsWith('rcp_'));

    // Gate worktree_merge -> Interrupt -> Approve & Resume -> Auto git_diff receipt
    const mergeBrk = saveExecutionBrake(hub.db, {
      name: 'Gate worktree merges',
      kind: 'risk_gate',
      actionTypes: ['worktree_merge'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let mergeAprId = null;
    assert.throws(
      () => mergeWorktree(hub.db, { taskId: 'wt_v32_p1', confirmed: true }),
      (err) => {
        mergeAprId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED' && err.approval?.can_resume === true;
      },
    );
    const resumedMerge = await approveAndResumeWithRuntime(hub.db, { approvalId: mergeAprId, decidedBy: 'release-mgr' });
    assert.equal(resumedMerge.resumed, true);
    assert.equal(resumedMerge.result.merged, true);
    assert.ok(resumedMerge.result.receipt_id?.startsWith('rcp_'));
    assert.equal(resumedMerge.approval.status, 'consumed');
    deleteExecutionBrake(hub.db, mergeBrk.brake_id);

    // 2. Gate inbox_promote -> Interrupt -> Approve & Resume
    const room = await createCollabRoom(hub.db, {
      name: 'v32-promote-room',
      goal: 'Test gated inbox promotion',
      createGitRepo: false,
      writeAgentPointers: false,
      workspaceRoot: tmp.ws,
      confirmed: true,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    stageInboxFile(hub.db, { roomId: room.room_id, agent: 'codex', relPath: 'spec.md', content: '# Spec\nOK\n' });
    const promBrk = saveExecutionBrake(hub.db, {
      name: 'Gate inbox promote',
      kind: 'risk_gate',
      actionTypes: ['inbox_promote'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let promAprId = null;
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId: room.room_id, agent: 'codex', relPath: 'spec.md', confirmed: true }),
      (err) => {
        promAprId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED' && err.approval?.can_resume === true;
      },
    );
    const resumedPromote = await approveAndResumeWithRuntime(hub.db, { approvalId: promAprId, decidedBy: 'lead' });
    assert.equal(resumedPromote.result.ok, true);
    assert.equal(resumedPromote.result.destination, 'spec.md');
    assert.equal(fs.readFileSync(path.join(room.room_dir, 'spec.md'), 'utf8'), '# Spec\nOK\n');
    deleteExecutionBrake(hub.db, promBrk.brake_id);

    // 3. Task dispatch gated -> HTTP POST /api/approvals/resume -> Resumes task + Auto-receipt on completion
    saveExecutionBrake(hub.db, {
      name: 'Gate intent dispatch',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*IntentTask*',
      effect: 'require_approval',
    });
    const intent = upsertExplorationNode(hub.db, { missionId: 'mis_res', project: 'sample-service', kind: 'intent', title: 'Intent work' });
    let dispAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'IntentTask run',
        prompt: 'Execute intent step',
        intentId: intent.node_id,
        missionId: 'mis_res',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-v32-resumed' }) }),
      (err) => {
        dispAprId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED' && err.approval?.can_resume === true;
      },
    );
    const httpResume = await fetch(`${baseUrl}/api/approvals/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ approval_id: dispAprId, decided_by: 'http-op' }),
    });
    assert.equal(httpResume.status, 200);
    const httpJson = await httpResume.json();
    assert.equal(httpJson.resumed, true);
    assert.equal(httpJson.approval.status, 'consumed');
    assert.equal(httpJson.result.state, 'running');

    // Reconcile intent-linked task to completed -> auto-records command_output receipt
    await handleToolCall(hub.db, 'collab_task_reconcile', {
      task_id: httpJson.result.task_id,
      state: 'completed',
      result_text: 'All checks green',
    });
    const taskReceipts = listEvidenceReceipts(hub.db, { taskId: httpJson.result.task_id });
    assert.equal(taskReceipts.length, 1);
    assert.equal(taskReceipts[0].node_id, intent.node_id);

    // 4. CLI smoke check (`graph stuck` & `approvals list`) against temp db
    const tmpDb = path.join(tmp.root, 'cli-smoke.db');
    const cliEnv = { ...process.env, COLLAB_HUB_DB_PATH: tmpDb, COLLAB_HUB_WORKSPACE: tmp.ws };
    const cliOut1 = execFileSync(process.execPath, ['bin/collab-hub.mjs', 'graph', 'stuck'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' });
    assert.equal(JSON.parse(cliOut1).stuck, false);
    const cliOut2 = execFileSync(process.execPath, ['bin/collab-hub.mjs', 'approvals', 'list'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' });
    assert.equal(JSON.parse(cliOut2).counts.pending, 0);
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Audit Hardening: stuck_brake scoping, safe merge/upgrade token retention, upgrade_dispatch resume, MCP structured APPROVAL_REQUIRED, HTTP 202 gates, HUD graph metrics & manifest parity', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace();
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32 Test', 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-audit', session_id: 'sess-audit' }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. stuck_brake conjunctive scoping: stuck dsh != healthy claude, pattern mismatch != trigger
    const nowIso = new Date().toISOString();
    const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    for (let i = 1; i <= 3; i += 1) {
      hub.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_code, error_message, created_at, updated_at)
        VALUES (?, ?, 'dsh', 'implementer', 'dsh-baton', ?, ?, 'failed', 'ECONNRESET', 'Reset by peer', ?, ?)
      `).run(`t_stk_dsh_${i}`, tmp.proj, `Fail ${i}`, `Prompt ${i}`, nowIso, nowIso);
    }
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_stk_muse_stall', ?, 'muse', 'researcher', 'muse-tailnet', 'Silent muse', 'Check docs', 'running', ?, ?)
    `).run(tmp.proj, oldIso, oldIso);

    const wildStuck = saveExecutionBrake(hub.db, {
      name: 'Wildcard stuck brake',
      kind: 'stuck_brake',
      actionTypes: ['task_dispatch'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    assert.equal(evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch', member: 'dsh', projectDir: tmp.proj, title: 'x', prompt: 'x',
    }).decision, 'require_approval');
    assert.equal(evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch', member: 'claude', projectDir: tmp.proj, title: 'y', prompt: 'y',
    }).decision, 'allow');
    deleteExecutionBrake(hub.db, wildStuck.brake_id);

    const loopOnlyBrake = saveExecutionBrake(hub.db, {
      name: 'Only repeated error loops',
      kind: 'stuck_brake',
      actionTypes: ['task_dispatch'],
      targetPattern: 'repeated_error_loop',
      effect: 'deny',
    });
    assert.equal(evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch', member: 'muse', projectDir: tmp.proj, title: 'z', prompt: 'z',
    }).decision, 'allow');
    const dshDenied = evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch', member: 'dsh', projectDir: tmp.proj, title: 'z', prompt: 'z',
    });
    assert.equal(dshDenied.decision, 'deny');
    assert.equal(dshDenied.code, 'STUCK_BRAKE_DENIED');
    deleteExecutionBrake(hub.db, loopOnlyBrake.brake_id);

    // 2. Failed mergeWorktree does NOT prematurely consume an approved token
    const wtConf = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_conf_keep', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtConf.worktree_path, 'README.md'), '# Conflict branch side\n');
    execFileSync('git', ['add', 'README.md'], { cwd: wtConf.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32', 'commit', '-m', 'branch edit'], { cwd: wtConf.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_conf_keep' });

    fs.writeFileSync(path.join(tmp.proj, 'README.md'), '# Conflict main side\n');
    execFileSync('git', ['add', 'README.md'], quiet);
    execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32', 'commit', '-m', 'main edit'], quiet);

    const mergeBrk = saveExecutionBrake(hub.db, {
      name: 'Gate worktree merge audit',
      kind: 'risk_gate',
      actionTypes: ['worktree_merge'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let confAprId = null;
    assert.throws(
      () => mergeWorktree(hub.db, { taskId: 'wt_conf_keep', confirmed: true }),
      (err) => {
        confAprId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED';
      },
    );
    decideApprovalRequest(hub.db, { approvalId: confAprId, decision: 'approve', decidedBy: 'auditor' });
    assert.throws(() => mergeWorktree(hub.db, { taskId: 'wt_conf_keep', confirmed: true, approvalId: confAprId }));
    // While MERGE_HEAD exists (conflict unresolved), approval remains executing & reconcile reports merge_in_progress
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(confAprId).status, 'executing');
    const inProgConf = reconcileWorktreeMerge(hub.db, { taskId: 'wt_conf_keep', approvalId: confAprId });
    assert.equal(inProgConf.reconciled, false);
    assert.equal(inProgConf.outcome, 'merge_in_progress');
    assert.equal(inProgConf.approval_status, 'executing');
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(confAprId).status, 'executing');
    try { execFileSync('git', ['merge', '--abort'], quiet); } catch { /* ignore */ }
    const afterAbortRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_conf_keep', approvalId: confAprId });
    assert.equal(afterAbortRec.reconciled, true);
    assert.equal(afterAbortRec.outcome, 'not_merged_released');
    assert.equal(afterAbortRec.approval_status, 'approved');
    const aprAfterFailMerge = hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(confAprId);
    assert.equal(aprAfterFailMerge.status, 'approved');

    // HTTP POST /api/worktrees/merge returns 202 when gated and 200 with approval_id after approval
    const wtOk = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_http_ok', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtOk.worktree_path, 'NOTES.md'), 'clean change\n');
    execFileSync('git', ['add', 'NOTES.md'], { cwd: wtOk.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=v32@test.local', '-c', 'user.name=V32', 'commit', '-m', 'clean note'], { cwd: wtOk.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_http_ok' });

    const merge202 = await fetch(`${baseUrl}/api/worktrees/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ task_id: 'wt_http_ok', confirmed: true }),
    });
    assert.equal(merge202.status, 202);
    const merge202Body = await merge202.json();
    assert.equal(merge202Body.code, 'APPROVAL_REQUIRED');
    decideApprovalRequest(hub.db, { approvalId: merge202Body.approval.approval_id, decision: 'approve', decidedBy: 'http-mgr' });

    const merge200 = await fetch(`${baseUrl}/api/worktrees/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ task_id: 'wt_http_ok', confirmed: true, approval_id: merge202Body.approval.approval_id }),
    });
    assert.equal(merge200.status, 200);
    assert.equal((await merge200.json()).merged, true);
    deleteExecutionBrake(hub.db, mergeBrk.brake_id);

    // 3. HTTP POST /api/rooms/promote returns 202 when gated and 200 with approval_id
    const room = await createCollabRoom(hub.db, {
      name: 'v32-http-promote',
      goal: 'Audit HTTP 202 promote',
      createGitRepo: false,
      writeAgentPointers: false,
      workspaceRoot: tmp.ws,
      confirmed: true,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    stageInboxFile(hub.db, { roomId: room.room_id, agent: 'codex', relPath: 'draft.md', content: '# Draft OK\n' });
    const promBrk = saveExecutionBrake(hub.db, {
      name: 'Gate HTTP promote',
      kind: 'risk_gate',
      actionTypes: ['inbox_promote'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    const prom202 = await fetch(`${baseUrl}/api/rooms/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ room_id: room.room_id, agent: 'codex', rel_path: 'draft.md', confirmed: true }),
    });
    assert.equal(prom202.status, 202);
    const prom202Body = await prom202.json();
    decideApprovalRequest(hub.db, { approvalId: prom202Body.approval.approval_id, decision: 'approve', decidedBy: 'http-mgr' });

    const prom200 = await fetch(`${baseUrl}/api/rooms/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ room_id: room.room_id, agent: 'codex', rel_path: 'draft.md', confirmed: true, approval_id: prom202Body.approval.approval_id }),
    });
    assert.equal(prom200.status, 200);
    assert.equal((await prom200.json()).ok, true);
    deleteExecutionBrake(hub.db, promBrk.brake_id);

    // 4. upgrade_dispatch HTTP 202 + approveAndResumeWithRuntime (desktop_packet)
    const imp = recordImprovementItem(hub.db, {
      source: 'manual',
      category: 'reliability',
      severity: 'high',
      project: 'sample-service',
      title: 'Fix empty response handling',
      proposedFix: 'Add explicit 204 guard in server route.',
    });
    const upgBrk = saveExecutionBrake(hub.db, {
      name: 'Gate self-upgrade dispatch',
      kind: 'risk_gate',
      actionTypes: ['upgrade_dispatch'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    const upg202 = await fetch(`${baseUrl}/api/system/evolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ action: 'dispatch_upgrade', item_id: imp.item_id, project_dir: tmp.proj, member: 'codex' }),
    });
    assert.equal(upg202.status, 202);
    const upg202Body = await upg202.json();
    assert.equal(upg202Body.code, 'APPROVAL_REQUIRED');
    assert.equal(upg202Body.approval.can_resume, true);

    const resumedUpg = await approveAndResumeWithRuntime(hub.db, {
      approvalId: upg202Body.approval.approval_id,
      decidedBy: 'ops-lead',
    }, { worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    assert.equal(resumedUpg.resumed, true);
    assert.equal(resumedUpg.approval.status, 'consumed');
    assert.equal(resumedUpg.result.mode, 'desktop_packet');
    const impRow = hub.db.prepare('SELECT linked_worktree_id FROM improvement_items WHERE item_id = ?').get(imp.item_id);
    assert.ok(impRow.linked_worktree_id);
    deleteExecutionBrake(hub.db, upgBrk.brake_id);

    // 5. MCP structured APPROVAL_REQUIRED without polluting improvement_items
    const mcpErrBefore = Number(hub.db.prepare("SELECT COUNT(*) AS c FROM improvement_items WHERE source = 'mcp_tool_error'").get()?.c || 0);
    saveExecutionBrake(hub.db, {
      name: 'Gate MCP dispatch',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*McpGate*',
      effect: 'require_approval',
    });
    const mcpResp = await handleMcpJsonRpcMessage(hub.db, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'collab_dispatch',
        arguments: {
          member: 'claude',
          role: 'implementer',
          project_dir: WORKSPACE_ROOT,
          title: 'McpGate task',
          prompt: 'Verify MCP gate structured error',
        },
      },
    });
    assert.equal(mcpResp.result.isError, true);
    assert.equal(mcpResp.result.structuredContent?.code, 'APPROVAL_REQUIRED');
    assert.ok(mcpResp.result.structuredContent?.approval?.approval_id);
    const mcpErrAfter = Number(hub.db.prepare("SELECT COUNT(*) AS c FROM improvement_items WHERE source = 'mcp_tool_error'").get()?.c || 0);
    assert.equal(mcpErrAfter, mcpErrBefore);

    // 6. Overview stuck_loops & HUD SQL-only graph/approval/stuck metrics
    scanProjectAssets(hub.db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    const ovResp = await fetch(`${baseUrl}/api/overview`);
    assert.equal(ovResp.status, 200);
    const ovJson = await ovResp.json();
    assert.equal(ovJson.stuck_loops.stuck, true);
    assert.ok(ovJson.stuck_loops.count >= 1);

    const hudSnap = collectHudSnapshot(hub.db);
    assert.ok(hudSnap.graph.assets > 0);
    assert.ok(hudSnap.graph.pending_approvals >= 1);
    assert.ok(hudSnap.graph.stuck_loops >= 1);
    const hudJson = JSON.parse(renderStatusLine(hudSnap, { format: 'json' }));
    assert.equal(hudJson.graph.pending_approvals, hudSnap.graph.pending_approvals);
    const hudLine = renderStatusLine(hudSnap, { format: 'statusline', width: 160 });
    assert.match(hudLine, /APR\d+/);
    assert.match(hudLine, /STK\d+/);
    const hudCard = renderStatusLine(hudSnap, { format: 'card', width: 68 });
    assert.match(hudCard, /GRAPH/);

    // 7. Manifest / documentation parity check
    for (const rel of ['server.json', 'smithery.yaml', 'public/llms.txt', 'extensions/collab-hub-browser/manifest.json', 'extensions/collab-hub-vscode/package.json']) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(content, /\b(54 tools|54 MCP|33 tools|\(33\)|\(54\)|"3\.1\.0"|v3\.1\.0)\b/i, `${rel} contains stale v3.1.0 / 54 / 33 metadata`);
    }
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 1 Adversarial Remediations (11 P1 + 7 P2)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-v32-r1-');
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v32r1@test.local', '-c', 'user.name=V32 R1', 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-r1', session_id: 'sess-r1' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // ------------------------------------------------------------------
    // P1-1: MCP approval/brake mutation authority + profile allowlist
    // ------------------------------------------------------------------
    const preApr = createApprovalRequest(hub.db, {
      actionType: 'task_dispatch',
      summary: 'MCP self-approve guard test',
      payloadSha256: 'a'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
    });
    const mcpErrBefore = Number(hub.db.prepare("SELECT COUNT(*) AS c FROM improvement_items WHERE source = 'mcp_tool_error'").get()?.c || 0);
    for (const act of ['approve', 'reject', 'approve_and_resume', 'save_brake', 'delete_brake']) {
      const denied = await handleMcpJsonRpcMessage(hub.db, {
        jsonrpc: '2.0',
        id: `p1_1_${act}`,
        method: 'tools/call',
        params: {
          name: 'collab_approvals',
          arguments: { action: act, approval_id: preApr.approval_id, brake_id: 'brk_none', name: 'bad', kind: 'risk_gate' },
        },
      });
      assert.equal(denied.result.isError, true, `action=${act} over MCP must require operator authority`);
      assert.equal(denied.result.structuredContent?.code, 'OPERATOR_AUTHORITY_REQUIRED');
    }
    assert.equal(
      Number(hub.db.prepare("SELECT COUNT(*) AS c FROM improvement_items WHERE source = 'mcp_tool_error'").get()?.c || 0),
      mcpErrBefore,
      'authority refusals must not pollute improvement_items',
    );
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(preApr.approval_id).status, 'pending');

    // Trusted MCP operator session derives decided_by from server operator principal, ignoring clientInfo.name and spoofed decided_by
    const opSession = {};
    await handleMcpJsonRpcMessage(hub.db, {
      jsonrpc: '2.0',
      id: 'p1_1_init',
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-desktop', version: '1.0.0' } },
    }, { sessionState: opSession, allowOperatorMutations: true, operatorPrincipal: 'ops-sec' });
    const approvedViaMcp = await handleMcpJsonRpcMessage(hub.db, {
      jsonrpc: '2.0',
      id: 'p1_1_op_ok',
      method: 'tools/call',
      params: {
        name: 'collab_approvals',
        arguments: { action: 'approve', approval_id: preApr.approval_id, decided_by: 'spoofed-superadmin' },
      },
    }, { sessionState: opSession, allowOperatorMutations: true, operatorPrincipal: 'ops-sec' });
    assert.equal(approvedViaMcp.result.isError, undefined);
    assert.equal(approvedViaMcp.result.structuredContent?.approval?.decision_by, 'server:stdio:ops-sec');

    // Profile allowlist enforcement on tools/call
    const disallowedResp = await handleMcpJsonRpcMessage(hub.db, {
      jsonrpc: '2.0',
      id: 'p1_1_profile',
      method: 'tools/call',
      params: { name: 'collab_approvals', arguments: { action: 'list' } },
    }, { profile: 'core' });
    assert.equal(disallowedResp.result.isError, true);
    assert.equal(disallowedResp.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

    // ------------------------------------------------------------------
    // P1-2: task_dispatch payload hash completeness + taskId preservation + delayed lesson hit bump
    // ------------------------------------------------------------------
    const g1 = evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch',
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'T1',
      prompt: 'P1',
      batchId: 'b_hash',
      reservePaths: ['src/b.mjs', 'src/a.mjs'],
    });
    const g2 = evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch',
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'T1',
      prompt: 'P1',
      batchId: 'b_hash',
      reservePaths: ['src/a.mjs', 'src/b.mjs'],
    });
    assert.equal(g1.payload_sha256, g2.payload_sha256, 'reservePaths sort order must canonicalize');

    const nowIso = new Date().toISOString();
    const lessonP12 = saveIncidentLesson(hub.db, {
      member: 'dsh',
      errorCode: 'ERR_TEST',
      pattern: 'Test err',
      guardrail: 'Check return value before using result',
    });
    const hitsBefore = lessonP12.hits;
    const brkP12 = saveExecutionBrake(hub.db, {
      name: 'Gate P1-2 fixed taskId',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*P12Gate*',
      effect: 'require_approval',
    });
    let aprP12 = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_p12_fixed',
        member: 'dsh',
        role: 'implementer',
        batchId: 'b_p12',
        projectDir: tmp.proj,
        title: 'P12Gate run',
        prompt: 'Verify role/batchId/reservePaths integrity',
        reservePaths: ['src/b.mjs', 'src/a.mjs'],
      }, {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
      }),
      (err) => {
        aprP12 = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED' && err.approval?.can_resume === true;
      },
    );
    assert.equal(hub.db.prepare('SELECT hits FROM incident_lessons WHERE id = ?').get(lessonP12.id).hits, hitsBefore, 'blocked dispatch must not increment lesson hits');
    decideApprovalRequest(hub.db, { approvalId: aprP12, decision: 'approve', decidedBy: 'sec-lead' });

    // Tampered role / batchId / reservePaths must be denied fail-closed
    for (const mutated of [
      { role: 'reviewer', batchId: 'b_p12', reservePaths: ['src/a.mjs', 'src/b.mjs'] },
      { role: 'implementer', batchId: 'b_evil', reservePaths: ['src/a.mjs', 'src/b.mjs'] },
      { role: 'implementer', batchId: 'b_p12', reservePaths: ['src/a.mjs', 'src/b.mjs', 'src/extra.mjs'] },
    ]) {
      await assert.rejects(
        () => dispatchBackgroundTask(hub.db, {
          taskId: 'ch_p12_fixed',
          member: 'dsh',
          projectDir: tmp.proj,
          title: 'P12Gate run',
          prompt: 'Verify role/batchId/reservePaths integrity',
          approvalId: aprP12,
          ...mutated,
        }, {
          workspaceRoot: tmp.ws,
          extraRoots: [tmp.wts],
          reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
        }),
        (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
      );
    }

    const resumedP12 = await approveAndResumeWithRuntime(hub.db, {
      approvalId: aprP12,
      decidedBy: 'sec-lead',
      allowAlreadyApproved: true,
    }, {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-p12-fixed', session_id: 's-p12' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    });
    assert.equal(resumedP12.result.task_id, 'ch_p12_fixed', 'resume must preserve explicit taskId');
    assert.equal(resumedP12.approval.status, 'consumed');
    assert.equal(hub.db.prepare('SELECT hits FROM incident_lessons WHERE id = ?').get(lessonP12.id).hits, hitsBefore + 1, 'successful resume increments lesson hits once');
    deleteExecutionBrake(hub.db, brkP12.brake_id);

    // ------------------------------------------------------------------
    // P1-3: inbox_promote binds file content SHA-256 + room_id + task_scope
    // ------------------------------------------------------------------
    const roomP13 = await createCollabRoom(hub.db, {
      name: 'v32-r1-promote',
      goal: 'Promote SHA binding test',
      createGitRepo: false,
      writeAgentPointers: false,
      workspaceRoot: tmp.ws,
      confirmed: true,
      discoverDeps: { probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null },
    });
    stageInboxFile(hub.db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', content: '# SAFE CONTENT\n' });
    const brkP13 = saveExecutionBrake(hub.db, {
      name: 'Gate inbox promote content hash',
      kind: 'risk_gate',
      actionTypes: ['inbox_promote'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let aprP13 = null;
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', taskScope: 't_safe', confirmed: true }),
      (err) => {
        aprP13 = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED';
      },
    );
    decideApprovalRequest(hub.db, { approvalId: aprP13, decision: 'approve', decidedBy: 'reviewer' });
    // Modify staged file content after approval
    stageInboxFile(hub.db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', content: '# TAMPERED CONTENT\n' });
    assert.throws(
      () => promoteInboxFile(hub.db, { roomId: roomP13.room_id, agent: 'codex', relPath: 'deliverable.md', taskScope: 't_safe', confirmed: true, approvalId: aprP13 }),
      (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
    );

    // ------------------------------------------------------------------
    // P1-4: Cross-action denial, two-phase claim/release/finalize & upgrade->task link
    // ------------------------------------------------------------------
    const crossAction = evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch',
      member: 'codex',
      projectDir: tmp.proj,
      approvalId: aprP13,
    });
    assert.equal(crossAction.decision, 'deny');
    assert.equal(crossAction.code, 'APPROVAL_ACTION_MISMATCH');
    deleteExecutionBrake(hub.db, brkP13.brake_id);

    const claimTestApr = createApprovalRequest(hub.db, {
      actionType: 'worktree_merge',
      summary: 'Two-phase lock test',
      payloadSha256: 'b'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
    });
    decideApprovalRequest(hub.db, { approvalId: claimTestApr.approval_id, decision: 'approve', decidedBy: 'mgr' });
    const claimed1 = claimApprovalForExecutionTx(hub.db, {
      approvalId: claimTestApr.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: 'b'.repeat(64),
    });
    assert.equal(claimed1.status, 'executing');
    assert.throws(
      () => claimApprovalForExecutionTx(hub.db, {
        approvalId: claimTestApr.approval_id,
        expectedActionType: 'worktree_merge',
        expectedPayloadSha256: 'b'.repeat(64),
      }),
      (err) => err.code === 'APPROVAL_IN_FLIGHT',
    );
    releaseClaimedApprovalTx(hub.db, { approvalId: claimTestApr.approval_id });
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(claimTestApr.approval_id).status, 'approved');
    claimApprovalForExecutionTx(hub.db, {
      approvalId: claimTestApr.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: 'b'.repeat(64),
    });
    const finalized = finalizeApprovalExecutionTx(hub.db, { approvalId: claimTestApr.approval_id });
    assert.equal(finalized.status, 'consumed');

    // dispatchUpgradeTask inner task_dispatch gate links item + worktree + task_id upon inner resume
    const impInner = recordImprovementItem(hub.db, {
      source: 'manual',
      category: 'reliability',
      severity: 'high',
      project: 'sample-service',
      title: 'Inner task gate upgrade item',
      proposedFix: 'Handle inner gate resume atomically.',
    });
    const innerTaskBrk = saveExecutionBrake(hub.db, {
      name: 'Gate inner upgrade task_dispatch only',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*Inner task gate*',
      effect: 'require_approval',
    });
    const upgDeps = {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-upg-inner', session_id: 's-upg-inner' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    };
    let innerAprId = null;
    await assert.rejects(
      () => dispatchUpgradeTask(hub.db, { itemId: impInner.item_id, projectDir: tmp.proj, member: 'dsh' }, upgDeps),
      (err) => {
        innerAprId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED';
      },
    );
    assert.ok(innerAprId);
    const innerResumed = await approveAndResumeWithRuntime(hub.db, {
      approvalId: innerAprId,
      decidedBy: 'ops',
    }, upgDeps);
    assert.equal(innerResumed.resumed, true);
    const impUpdated = hub.db.prepare('SELECT status, linked_worktree_id, linked_task_id FROM improvement_items WHERE item_id = ?').get(impInner.item_id);
    assert.equal(impUpdated.status, 'in_progress');
    assert.ok(impUpdated.linked_worktree_id);
    assert.equal(impUpdated.linked_task_id, innerResumed.result.task_id);
    deleteExecutionBrake(hub.db, innerTaskBrk.brake_id);

    // ------------------------------------------------------------------
    // P1-5: Trigger disappears after approval creation -> pending/rejected token cannot bypass, approved token is consumed
    // ------------------------------------------------------------------
    const fanBrk = saveExecutionBrake(hub.db, {
      name: 'Fanout P1-5',
      kind: 'fanout_brake',
      actionTypes: ['task_dispatch'],
      targetPattern: '*',
      threshold: 1,
      effect: 'require_approval',
    });
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_p15_blocker', ?, 'dsh', 'implementer', 'dsh-baton', 'Blocker', 'Wait', 'running', ?, ?)
    `).run(tmp.proj, nowIso, nowIso);
    let aprP15 = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'Queued behind fanout',
        prompt: 'Should consume token',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => {
        aprP15 = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED';
      },
    );
    // Cancel blocker so fanout trigger disappears cleanly
    hub.db.prepare("UPDATE tasks SET state = 'cancelled' WHERE task_id = 't_p15_blocker'").run();
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'Queued behind fanout',
        prompt: 'Should consume token',
        approvalId: aprP15,
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => err.code === 'APPROVAL_REQUIRED',
      'pending approvalId must not allow when trigger clears',
    );
    const rejAprP15 = createApprovalRequest(hub.db, {
      actionType: 'task_dispatch',
      summary: 'Rejected clear-trigger test',
      payloadSha256: 'd'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
    });
    decideApprovalRequest(hub.db, { approvalId: rejAprP15.approval_id, decision: 'reject', decidedBy: 'ops' });
    const rejEval = evaluateExecutionGates(hub.db, {
      actionType: 'task_dispatch',
      member: 'dsh',
      projectDir: tmp.proj,
      approvalId: rejAprP15.approval_id,
    });
    assert.equal(rejEval.decision, 'deny');
    decideApprovalRequest(hub.db, { approvalId: aprP15, decision: 'approve', decidedBy: 'ops' });
    const execWithClearedTrigger = await dispatchBackgroundTask(hub.db, {
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'Queued behind fanout',
      prompt: 'Should consume token',
      approvalId: aprP15,
    }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts], callBaton: async () => ({ run_id: 'hrun-p15' }) });
    assert.equal(execWithClearedTrigger.state, 'running');
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprP15).status, 'consumed');
    deleteExecutionBrake(hub.db, fanBrk.brake_id);

    // ------------------------------------------------------------------
    // P1-6: scanProjectAssets policy root + symlink/junction escape + canonical git root in dispatchUpgradeTask
    // ------------------------------------------------------------------
    const outsideDir = path.join(tmp.root, 'outside-secret-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'leak.mjs'), 'export const SECRET = 1;\n');
    const junctionPath = path.join(tmp.proj, 'src', 'escape-dir');
    fs.symlinkSync(outsideDir, junctionPath, 'junction');
    try { fs.symlinkSync(path.join(outsideDir, 'leak.mjs'), path.join(tmp.proj, 'src', 'escape-file.mjs'), 'file'); } catch { /* ignore if unprivileged file symlink */ }
    scanProjectAssets(hub.db, { projectDir: tmp.proj, project: 'p16-jail', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    const escAssets = listAssets(hub.db, { project: 'p16-jail' }).assets;
    assert.ok(escAssets.length >= 3 && escAssets.every((a) => !String(a.ref_path || '').includes('leak.mjs') && !String(a.ref_path || '').includes('escape-')), 'symlinks/junctions escaping root must never be indexed');

    // Policy override (COLLAB_HUB_POLICY_PATH) in fresh module context
    const policyFile = path.join(tmp.root, 'custom-policy.json');
    fs.writeFileSync(policyFile, JSON.stringify({ allowedWorkspaceRoot: tmp.ws, allowedWorktreeRoot: tmp.wts }));
    const childPolicyOut = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      "import { openHubDb } from './src/db.mjs'; import { scanProjectAssets } from './src/dual-graph.mjs'; const db = openHubDb(':memory:'); const res = scanProjectAssets(db, { projectDir: process.env.TEST_PROJ_DIR, maxFiles: 20 }); console.log(JSON.stringify({ project: res.project, count: res.scanned_files }));",
    ], {
      cwd: process.cwd(),
      env: { ...process.env, COLLAB_HUB_POLICY_PATH: policyFile, TEST_PROJ_DIR: tmp.proj },
      encoding: 'utf8',
    });
    assert.ok(JSON.parse(childPolicyOut).count >= 3, 'scanProjectAssets should honor policy allowedWorkspaceRoot');

    // dispatchUpgradeTask canonical git toplevel catches subdir when repo basename is scope_denied
    const scopeBrk = saveExecutionBrake(hub.db, {
      name: 'Deny sample-service canonical root',
      kind: 'scope_deny',
      actionTypes: ['upgrade_dispatch'],
      targetPattern: `*${path.basename(tmp.proj)}*`,
      effect: 'deny',
    });
    const impSub = recordImprovementItem(hub.db, { source: 'manual', category: 'security', severity: 'high', title: 'Subdir upgrade check' });
    await assert.rejects(
      () => dispatchUpgradeTask(hub.db, { itemId: impSub.item_id, projectDir: path.join(tmp.proj, 'src'), member: 'codex' }, { workspaceRoot: tmp.ws, worktreeRoot: tmp.wts }),
      (err) => err.code === 'SCOPE_DENIED',
    );
    deleteExecutionBrake(hub.db, scopeBrk.brake_id);

    // ------------------------------------------------------------------
    // P1-7: Cross-project isolation in getMissionGraph & distillGraphContext
    // ------------------------------------------------------------------
    const alphaGoal = upsertExplorationNode(hub.db, { missionId: 'mis_alpha', project: 'alpha', kind: 'goal', title: 'Alpha Goal Secret' });
    const betaGoal = upsertExplorationNode(hub.db, { missionId: 'mis_beta', project: 'beta', kind: 'goal', title: 'Beta Goal Secret' });
    const alphaGraph = getMissionGraph(hub.db, { project: 'alpha' });
    assert.ok(alphaGraph.missions.every((m) => m.project === 'alpha'));
    assert.ok(alphaGraph.nodes.every((n) => n.project === 'alpha'));
    assert.throws(
      () => getMissionGraph(hub.db, { project: 'alpha', missionId: betaGoal.node_id ? 'mis_beta' : 'mis_beta' }),
      /CROSS_PROJECT_MISSION_MISMATCH/,
    );
    const gammaDistill = distillGraphContext(hub.db, { project: 'gamma' });
    assert.equal(gammaDistill.includes('Alpha Goal Secret'), false);
    assert.equal(gammaDistill.includes('Beta Goal Secret'), false);
    assert.ok(alphaGoal.node_id && betaGoal.node_id);

    // ------------------------------------------------------------------
    // P1-8: recordEvidenceReceipt redacts BEFORE truncating on summary, commandOrRef & payloadText
    // ------------------------------------------------------------------
    const tailSecret = 'sk-secret1234567890abcdefghijklmnop';
    const bearerTok = 'mytopsecret_bearer_token_9876543210';
    const longPayload = `${'A'.repeat(16500)} token=${tailSecret}`;
    const recRed = recordEvidenceReceipt(hub.db, {
      project: 'p18',
      kind: 'command_output',
      actor: 'tester',
      summary: `${'S'.repeat(285)} ${tailSecret}`,
      commandOrRef: `${'C'.repeat(470)} Bearer ${bearerTok}`,
      payloadText: longPayload,
    });
    assert.equal(recRed.secrets_redacted, true);
    assert.equal(recRed.summary.includes('sk-secret'), false);
    assert.equal(recRed.command_or_ref.includes(bearerTok), false);
    assert.equal(recRed.payload_text.includes('sk-secret'), false);

    // ------------------------------------------------------------------
    // P1-9: completeIntent strict boolean force (HTTP) & atomic transaction rollback
    // ------------------------------------------------------------------
    const intP19 = upsertExplorationNode(hub.db, { missionId: 'mis_p19', project: 'p19', kind: 'intent', title: 'Atomic complete test' });
    claimIntent(hub.db, { nodeId: intP19.node_id, ownerAgent: 'codex' });
    const badForceResp = await fetch(`${baseUrl}/api/graph/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ action: 'complete_intent', node_id: intP19.node_id, owner_agent: 'codex', force: 'false' }),
    });
    assert.equal(badForceResp.status, 400);

    // Roll back on invalid yielded finding (verified without receipt)
    assert.throws(
      () => completeIntent(hub.db, {
        nodeId: intP19.node_id,
        ownerAgent: 'codex',
        receipt: { summary: 'Partial receipt must roll back' },
        yieldedNodes: [{ kind: 'finding', title: 'Unverified child fails', status: 'verified' }],
      }),
      /FINDING_REQUIRES_EVIDENCE_RECEIPT/,
    );
    const rolledRow = hub.db.prepare('SELECT status FROM exploration_nodes WHERE node_id = ?').get(intP19.node_id);
    assert.equal(rolledRow.status, 'claimed', 'failed completeIntent must roll back node status atomically');
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM evidence_receipts WHERE node_id = ?').get(intP19.node_id).c, 0);

    // ------------------------------------------------------------------
    // P1-10: Receipt project, mission, and finding binding + UI selector
    // ------------------------------------------------------------------
    const fA1 = upsertExplorationNode(hub.db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding 1' });
    const fA2 = upsertExplorationNode(hub.db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding 2' });
    const fAOtherMis = upsertExplorationNode(hub.db, { missionId: 'mis_a2', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Mission2 Finding' });
    const rBeta = recordEvidenceReceipt(hub.db, { missionId: 'mis_b', project: 'beta', kind: 'test_run', actor: 'codex', summary: 'Beta proof' });
    const rAlphaMis1Bound = recordEvidenceReceipt(hub.db, { missionId: 'mis_a', project: 'alpha', nodeId: fA1.node_id, kind: 'test_run', actor: 'codex', summary: 'Bound to fA1' });

    assert.throws(() => verifyFindingWithReceipt(hub.db, { findingNodeId: fA1.node_id, receiptId: rBeta.receipt_id }), /RECEIPT_PROJECT_MISMATCH/);
    assert.throws(() => verifyFindingWithReceipt(hub.db, { findingNodeId: fAOtherMis.node_id, receiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_MISSION_MISMATCH/);
    assert.throws(() => verifyFindingWithReceipt(hub.db, { findingNodeId: fA2.node_id, receiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_ALREADY_BOUND/);
    assert.throws(() => upsertExplorationNode(hub.db, { missionId: 'mis_a', project: 'alpha', kind: 'finding', status: 'verified', title: 'Bad direct', verifiedReceiptId: rAlphaMis1Bound.receipt_id }), /RECEIPT_ALREADY_BOUND/);
    assert.equal(verifyFindingWithReceipt(hub.db, { findingNodeId: fA1.node_id, receiptId: rAlphaMis1Bound.receipt_id }).finding.status, 'verified');
    assert.match(fs.readFileSync(path.join(process.cwd(), 'public', 'graph-studio.js'), 'utf8'), /data-gr-rcp-select/);

    // ------------------------------------------------------------------
    // P1-11: Linear wildcard ReDoS & segment/length guards
    // ------------------------------------------------------------------
    assert.throws(
      () => saveExecutionBrake(hub.db, { name: 'Too long pattern', kind: 'risk_gate', targetPattern: 'x'.repeat(245) }),
      /character limit/,
    );
    assert.throws(
      () => saveExecutionBrake(hub.db, { name: 'Too many segments', kind: 'risk_gate', targetPattern: Array.from({ length: 18 }, (_, i) => `s${i}`).join(',') }),
      /comma-separated segments/,
    );
    const globBrk = saveExecutionBrake(hub.db, {
      name: 'Linear wildcard perf gate',
      kind: 'risk_gate',
      actionTypes: ['custom'],
      targetPattern: 'a*a*a*a*a*a*a*a*a*a*a*a*b',
      effect: 'require_approval',
    });
    const t0 = performance.now();
    const gFast = evaluateExecutionGates(hub.db, {
      actionType: 'custom',
      projectDir: '',
      title: `${'a'.repeat(500)}!`,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(gFast.decision, 'allow');
    assert.ok(elapsedMs < 150, `linear wildcard took too long: ${elapsedMs}ms`);
    deleteExecutionBrake(hub.db, globBrk.brake_id);

    // ------------------------------------------------------------------
    // P2-1: Oversized resume snapshot stays valid JSON with can_resume=false
    // ------------------------------------------------------------------
    const bigApr = createApprovalRequest(hub.db, {
      actionType: 'task_dispatch',
      summary: 'Oversized resume check',
      payloadSha256: 'c'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
      resumePayload: { member: 'dsh', prompt: 'Z'.repeat(300 * 1024) },
    });
    assert.equal(bigApr.resume_payload?.__oversized, true);
    assert.equal(bigApr.can_resume, false);
    await assert.rejects(
      () => approveAndResumeWithRuntime(hub.db, { approvalId: bigApr.approval_id, decidedBy: 'op' }),
      /APPROVAL_NO_RESUME_PAYLOAD/,
    );

    // ------------------------------------------------------------------
    // P2-2: listAssets, PageRank & BlastRadius per-project edge SQL scoping (>1000 assets)
    // ------------------------------------------------------------------
    for (let i = 0; i < 1005; i += 1) {
      upsertAsset(hub.db, { project: 'bulk-a', kind: 'module', name: `m${i}`, refPath: `src/m${i}.mjs` });
    }
    const b1 = upsertAsset(hub.db, { project: 'scoped-b', kind: 'module', name: 'b1', refPath: 'src/b1.mjs' });
    const b2 = upsertAsset(hub.db, { project: 'scoped-b', kind: 'module', name: 'b2', refPath: 'src/b2.mjs' });
    linkAssets(hub.db, { fromAssetId: b1.asset_id, toAssetId: b2.asset_id, relation: 'depends_on' });

    const listA = listAssets(hub.db, { project: 'bulk-a', limit: 200 });
    assert.equal(listA.total_assets, 1005);
    assert.equal(listA.truncated, true);
    const listB = listAssets(hub.db, { project: 'scoped-b', limit: 200 });
    assert.equal(listB.edges.length, 1);
    const prB = rankAssetsPageRank(hub.db, { project: 'scoped-b', focusAssets: [b1.asset_id] });
    assert.ok(prB.assets.some((a) => a.asset_id === b2.asset_id && a.in_degree === 1));
    const blastB = computeBlastRadius(hub.db, { project: 'scoped-b', targetAssets: [b2.asset_id] });
    assert.ok(blastB.direct_dependents.some((a) => a.asset_id === b1.asset_id));

    // ------------------------------------------------------------------
    // P2-3: rollupGoalProgress multi-level nested intents + per-goal isolation
    // ------------------------------------------------------------------
    const rg1 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'goal', title: 'Nested Goal 1' });
    const ri1 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'completed', title: 'L1 Intent' });
    const ri2 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'completed', title: 'L2 Intent' });
    const rf1 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'finding', status: 'hypothesis', title: 'L2 Hypothesis' });
    const rg2 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'goal', title: 'Sibling Goal 2' });
    const ri3 = upsertExplorationNode(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'intent', status: 'open', title: 'G2 Intent' });
    linkExplorationNodes(hub.db, { missionId: 'mis_nest', fromNodeId: rg1.node_id, toNodeId: ri1.node_id, relation: 'spawns' });
    linkExplorationNodes(hub.db, { missionId: 'mis_nest', fromNodeId: ri1.node_id, toNodeId: ri2.node_id, relation: 'spawns' });
    linkExplorationNodes(hub.db, { missionId: 'mis_nest', fromNodeId: ri2.node_id, toNodeId: rf1.node_id, relation: 'yields' });
    linkExplorationNodes(hub.db, { missionId: 'mis_nest', fromNodeId: rg2.node_id, toNodeId: ri3.node_id, relation: 'spawns' });

    const rPre = rollupGoalProgress(hub.db, { missionId: 'mis_nest' });
    const g1Pre = rPre.find((r) => r.goal_id === rg1.node_id);
    const g2Pre = rPre.find((r) => r.goal_id === rg2.node_id);
    assert.equal(g1Pre.progress.total, 2);
    assert.equal(g1Pre.progress.unverified_findings, 1);
    assert.equal(g1Pre.status, 'in_progress');
    assert.equal(g2Pre.progress.total, 1);

    const rNest = recordEvidenceReceipt(hub.db, { missionId: 'mis_nest', project: 'nest', kind: 'test_run', actor: 'codex', summary: 'Nested verified proof' });
    verifyFindingWithReceipt(hub.db, { findingNodeId: rf1.node_id, receiptId: rNest.receipt_id });
    const g1Done = rollupGoalProgress(hub.db, { missionId: 'mis_nest' }).find((r) => r.goal_id === rg1.node_id);
    assert.equal(g1Done.progress.unverified_findings, 0);
    assert.equal(g1Done.status, 'achieved');

    // ------------------------------------------------------------------
    // P2-4: Partial unique index idx_worktrees_active_port + inactive port reuse
    // ------------------------------------------------------------------
    hub.db.prepare(`
      INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, isolated_port, created_at, updated_at)
      VALUES ('wt_port_1', ?, ?, ?, 'collab/dsh/wt_port_1', 'dsh', 'main', 'active', 18444, ?, ?)
    `).run(tmp.proj, path.join(tmp.wts, 'p1'), path.join(tmp.wts, 'p1'), nowIso, nowIso);
    assert.throws(
      () => hub.db.prepare(`
        INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, isolated_port, created_at, updated_at)
        VALUES ('wt_port_2', ?, ?, ?, 'collab/dsh/wt_port_2', 'dsh', 'main', 'active', 18444, ?, ?)
      `).run(tmp.proj, path.join(tmp.wts, 'p2'), path.join(tmp.wts, 'p2'), nowIso, nowIso),
      /UNIQUE constraint failed/,
    );
    hub.db.prepare("UPDATE worktrees SET state = 'merged' WHERE task_id = 'wt_port_1'").run();
    hub.db.prepare(`
      INSERT INTO worktrees (task_id, repo_dir, worktree_path, wsl_path, branch_name, member, base_ref, state, isolated_port, created_at, updated_at)
      VALUES ('wt_port_2', ?, ?, ?, 'collab/dsh/wt_port_2', 'dsh', 'main', 'active', 18444, ?, ?)
    `).run(tmp.proj, path.join(tmp.wts, 'p2'), path.join(tmp.wts, 'p2'), nowIso, nowIso);

    // ------------------------------------------------------------------
    // P2-5: stuck-detector pushes batchId/project SQL filters BEFORE LIMIT 400
    // ------------------------------------------------------------------
    const oldNoiseIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const insNoise = hub.db.prepare(`
      INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES (?, 'batch_noise_p25', ?, 'codex', 'implementer', 'desktop-native', 'Noise', 'Noise', 'completed', ?, ?)
    `);
    for (let i = 0; i < 420; i += 1) insNoise.run(`t_noise_${i}`, tmp.otherProj, nowIso, nowIso);
    for (let i = 1; i <= 3; i += 1) {
      hub.db.prepare(`
        INSERT INTO tasks (task_id, batch_id, project_dir, member, role, channel, title, prompt, state, error_code, error_message, created_at, updated_at)
        VALUES (?, 'batch_target_p25', ?, 'dsh', 'implementer', 'dsh-baton', 'Err', 'Err', 'failed', 'ETIMEDOUT', 'Timed out', ?, ?)
      `).run(`t_p25_fail_${i}`, tmp.proj, oldNoiseIso, oldNoiseIso);
    }
    const stkBatch = detectStuckPatterns(hub.db, { batchId: 'batch_target_p25' });
    assert.equal(stkBatch.stuck, true);
    assert.ok(stkBatch.patterns.some((p) => p.member === 'dsh'));

    // ------------------------------------------------------------------
    // P2-6 & P2-7: UI HTTP 202 APPROVAL_REQUIRED guards & HUD 0 fs.existsSync
    // ------------------------------------------------------------------
    const appJs = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
    const graphJs = fs.readFileSync(path.join(process.cwd(), 'public', 'graph-studio.js'), 'utf8');
    assert.match(appJs, /mergeWorktree[\s\S]*?APPROVAL_REQUIRED/);
    assert.match(appJs, /submitDispatch[\s\S]*?APPROVAL_REQUIRED/);
    assert.match(graphJs, /approvals\/resume[\s\S]*?APPROVAL_REQUIRED/);

    const origExistsSync = fs.existsSync;
    let existsCalls = 0;
    fs.existsSync = (...args) => {
      existsCalls += 1;
      return origExistsSync.apply(fs, args);
    };
    try {
      const sqlHud = collectHudSnapshot(hub.db, { worktreeDir: tmp.wts });
      assert.ok(typeof sqlHud.health.score === 'number');
    } finally {
      fs.existsSync = origExistsSync;
    }
    assert.equal(existsCalls, 0, 'collectHudSnapshot must not perform synchronous fs.existsSync probing');
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 2 Adversarial Remediations (15 Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-v32-r2-');
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v32r2@test.local', '-c', 'user.name=V32 R2', 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-r2', session_id: 'sess-r2' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // ------------------------------------------------------------------
    // NEW P1-A: Pre-dispatch mail reservation failure releases approval & cleans task (no token=consumed, tasks=0)
    // ------------------------------------------------------------------
    const brkLease = saveExecutionBrake(hub.db, {
      name: 'Gate lease fail rollback',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*LeaseRollback*',
      effect: 'require_approval',
    });
    let aprLeaseId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_p1a_lease',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'LeaseRollback run',
        prompt: 'Reserve paths fail test',
        reservePaths: ['src/server.mjs'],
      }, {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
      }),
      (err) => {
        aprLeaseId = err.approval?.approval_id || null;
        return err.code === 'APPROVAL_REQUIRED';
      },
    );
    decideApprovalRequest(hub.db, { approvalId: aprLeaseId, decision: 'approve', decidedBy: 'ops' });

    let sendCalls = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_p1a_lease',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'LeaseRollback run',
        prompt: 'Reserve paths fail test',
        reservePaths: ['src/server.mjs'],
        approvalId: aprLeaseId,
      }, {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => { throw new Error('mail server unreachable'); },
        callBaton: async () => { sendCalls += 1; return { run_id: 'should-not-send' }; },
      }),
      /mail server unreachable/,
    );
    assert.equal(sendCalls, 0);
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE task_id = ?').get('ch_p1a_lease').c, 0);
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprLeaseId).status, 'approved');

    const retriedP1a = await dispatchBackgroundTask(hub.db, {
      taskId: 'ch_p1a_lease',
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'LeaseRollback run',
      prompt: 'Reserve paths fail test',
      reservePaths: ['src/server.mjs'],
      approvalId: aprLeaseId,
    }, {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
      callBaton: async () => { sendCalls += 1; return { run_id: 'hrun-p1a-ok' }; },
    });
    assert.equal(sendCalls, 1);
    assert.equal(retriedP1a.state, 'running');
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprLeaseId).status, 'consumed');
    deleteExecutionBrake(hub.db, brkLease.brake_id);

    // ------------------------------------------------------------------
    // NEW P1-B: Uncommitted rolled-back SQLite tx NEVER publishes hubBus events
    // ------------------------------------------------------------------
    const evMis = 'mis_p1b_tx';
    const intP1b = upsertExplorationNode(hub.db, { missionId: evMis, project: 'p1b', kind: 'intent', title: 'TX Event Isolation' });
    claimIntent(hub.db, { nodeId: intP1b.node_id, ownerAgent: 'codex' });
    const receivedEvents = [];
    const onBusEv = (ev) => { receivedEvents.push(ev); };
    hubBus.on('hub-event', onBusEv);
    try {
      assert.throws(
        () => completeIntent(hub.db, {
          nodeId: intP1b.node_id,
          ownerAgent: 'codex',
          receipt: { summary: 'Will roll back cleanly' },
          yieldedNodes: [{ kind: 'finding', title: 'Missing receipt fails', status: 'verified' }],
        }),
        /FINDING_REQUIRES_EVIDENCE_RECEIPT/,
      );
      assert.equal(receivedEvents.filter((e) => e.type === 'evidence.recorded').length, 0, 'rolled-back tx must emit 0 bus events');
      assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM evidence_receipts WHERE mission_id = ?').get(evMis).c, 0);

      completeIntent(hub.db, {
        nodeId: intP1b.node_id,
        ownerAgent: 'codex',
        receipt: { summary: 'Committed cleanly' },
      });
      assert.equal(receivedEvents.filter((e) => e.type === 'evidence.recorded').length, 1, 'committed tx must publish buffered bus event');
    } finally {
      hubBus.off('hub-event', onBusEv);
    }

    // ------------------------------------------------------------------
    // NEW P1-C: Deeply nested preview secrets (depth > 5) are redacted
    // ------------------------------------------------------------------
    const deepApr = createApprovalRequest(hub.db, {
      actionType: 'task_dispatch',
      summary: 'Deep redaction test',
      payloadSha256: 'e'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
      payloadPreview: { l1: { l2: { l3: { l4: { l5: { l6: { secret: 'sk-deepsecret1234567890abcdefghij' } } } } } } },
    });
    const rawPreviewRow = hub.db.prepare('SELECT payload_preview_json FROM approval_requests WHERE approval_id = ?').get(deepApr.approval_id);
    assert.equal(rawPreviewRow.payload_preview_json.includes('sk-deepsecret'), false);
    assert.match(rawPreviewRow.payload_preview_json, /\[MAX_DEPTH_REDACTED\]/);

    // ------------------------------------------------------------------
    // NEW P2-A: mailMessageId included in gate hash & approval separation
    // ------------------------------------------------------------------
    const brkMail = saveExecutionBrake(hub.db, {
      name: 'Gate mailMessageId hash',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*MailBind*',
      effect: 'require_approval',
    });
    let aprMailA = null;
    let aprMailB = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_p2a_fixed',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'MailBind run',
        prompt: 'Bind mail A',
        mailMessageId: 'mail-A',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => { aprMailA = err.approval; return err.code === 'APPROVAL_REQUIRED'; },
    );
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_p2a_fixed',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'MailBind run',
        prompt: 'Bind mail A',
        mailMessageId: 'mail-B',
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => { aprMailB = err.approval; return err.code === 'APPROVAL_REQUIRED'; },
    );
    assert.notEqual(aprMailA.payload_sha256, aprMailB.payload_sha256);
    assert.notEqual(aprMailA.approval_id, aprMailB.approval_id);
    const resMailB = await approveAndResumeWithRuntime(hub.db, { approvalId: aprMailB.approval_id, decidedBy: 'ops' }, {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-mail-b' }),
    });
    assert.equal(resMailB.result.mail_message_id, 'mail-B');
    deleteExecutionBrake(hub.db, brkMail.brake_id);

    // ------------------------------------------------------------------
    // P1-1: HTTP /mcp session binds profile/allowlist at initialize & ignores query escalation
    // ------------------------------------------------------------------
    const httpInit = await fetch(`${baseUrl}/mcp?profile=core`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 201, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'codex-desktop' } } }),
    });
    assert.equal(httpInit.status, 200);
    const httpSessId = httpInit.headers.get('mcp-session-id');
    assert.ok(httpSessId);
    const httpEsc = await fetch(`${baseUrl}/mcp?profile=full&tools=collab_approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': httpSessId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 202, method: 'tools/call', params: { name: 'collab_approvals', arguments: { action: 'list' } } }),
    });
    assert.equal(httpEsc.status, 200);
    const httpEscJson = await httpEsc.json();
    assert.equal(httpEscJson.result.isError, true);
    assert.equal(httpEscJson.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

    // ------------------------------------------------------------------
    // P1-4: reconcileWorktreeMerge finalizes half-committed merge & releases unmerged executing approval
    // ------------------------------------------------------------------
    const wtRec = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r2_reconcile', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtRec.worktree_path, 'RECONCILE.md'), 'reconcile fixture\n');
    execFileSync('git', ['add', 'RECONCILE.md'], { cwd: wtRec.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=v32r2@test.local', '-c', 'user.name=V32 R2', 'commit', '-m', 'reconcile commit'], { cwd: wtRec.worktree_path, stdio: 'ignore' });
    const wtReviewed = reviewWorktree(hub.db, { taskId: 'wt_r2_reconcile' });

    const mergeBrkR2 = saveExecutionBrake(hub.db, {
      name: 'Gate reconcile test',
      kind: 'risk_gate',
      actionTypes: ['worktree_merge'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let aprMergeObj = null;
    assert.throws(
      () => mergeWorktree(hub.db, { taskId: 'wt_r2_reconcile', confirmed: true }),
      (err) => { aprMergeObj = err.approval || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    const aprMergeRec = aprMergeObj.approval_id;
    const wtReviewedSha = hub.db.prepare('SELECT reviewed_head_sha FROM worktrees WHERE task_id = ?').get('wt_r2_reconcile').reviewed_head_sha;
    decideApprovalRequest(hub.db, { approvalId: aprMergeRec, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: aprMergeRec,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: aprMergeObj.payload_sha256,
    });
    // First test unmerged executing release via reconcileWorktreeMerge
    const unmergedRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r2_reconcile', approvalId: aprMergeRec });
    assert.equal(unmergedRec.outcome, 'not_merged_released');
    assert.equal(unmergedRec.approval_status, 'approved');

    // Now simulate crash AFTER git merge succeeded while approval remained executing
    claimApprovalForExecutionTx(hub.db, {
      approvalId: aprMergeRec,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: aprMergeObj.payload_sha256,
    });
    execFileSync('git', ['merge', '--no-ff', wtReviewedSha, '-m', 'simulated crash after git merge'], quiet);
    const recResp = await fetch(`${baseUrl}/api/worktrees/reconcile-merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-CSRF': '1' },
      body: JSON.stringify({ task_id: 'wt_r2_reconcile', approval_id: aprMergeRec, cleanup: false }),
    });
    assert.equal(recResp.status, 200);
    const recJson = await recResp.json();
    assert.equal(recJson.outcome, 'merged_finalized');
    assert.equal(recJson.approval_status, 'consumed');
    assert.equal(hub.db.prepare('SELECT state FROM worktrees WHERE task_id = ?').get('wt_r2_reconcile').state, 'merged');
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprMergeRec).status, 'consumed');
    deleteExecutionBrake(hub.db, mergeBrkR2.brake_id);

    // ------------------------------------------------------------------
    // P1-7: Shared mission_id across projects isolates edges & anchors strictly per project
    // ------------------------------------------------------------------
    const shAlpha = upsertExplorationNode(hub.db, { missionId: 'shared_m', project: 'alpha', kind: 'goal', title: 'Alpha Shared Goal' });
    const shBetaG = upsertExplorationNode(hub.db, { missionId: 'shared_m', project: 'beta', kind: 'goal', title: 'Beta Shared Goal' });
    const shBetaI = upsertExplorationNode(hub.db, { missionId: 'shared_m', project: 'beta', kind: 'intent', title: 'Beta Shared Intent', detail: 'Beta secret' });
    linkExplorationNodes(hub.db, { missionId: 'shared_m', fromNodeId: shBetaG.node_id, toNodeId: shBetaI.node_id, relation: 'spawns', note: 'beta-edge-note' });
    const shBetaAst = upsertAsset(hub.db, { project: 'beta', kind: 'module', name: 'beta.mjs', refPath: 'src/beta.mjs' });
    anchorNodeToAsset(hub.db, { missionId: 'shared_m', nodeId: shBetaI.node_id, assetId: shBetaAst.asset_id, anchorRole: 'targets' });
    const sharedAlphaView = getMissionGraph(hub.db, { project: 'alpha', missionId: 'shared_m' });
    assert.equal(sharedAlphaView.nodes.length, 1);
    assert.equal(sharedAlphaView.nodes[0].node_id, shAlpha.node_id);
    assert.equal(sharedAlphaView.edges.length, 0, 'shared mission_id must not leak beta edges into alpha view');
    assert.equal(sharedAlphaView.anchors.length, 0, 'shared mission_id must not leak beta anchors into alpha view');

    // ------------------------------------------------------------------
    // P1-9: completeIntent claimed owner omission & strict boolean force
    // ------------------------------------------------------------------
    const intOwner = upsertExplorationNode(hub.db, { missionId: 'mis_own', project: 'own', kind: 'intent', title: 'Owned Intent' });
    claimIntent(hub.db, { nodeId: intOwner.node_id, ownerAgent: 'codex' });
    assert.throws(
      () => completeIntent(hub.db, { nodeId: intOwner.node_id }),
      (err) => err.code === 'INTENT_OWNER_MISMATCH',
    );
    assert.throws(
      () => completeIntent(hub.db, { nodeId: intOwner.node_id, ownerAgent: 'codex', force: 'false' }),
      (err) => err.code === 'INVALID_FORCE_FLAG',
    );
    await assert.rejects(
      () => handleToolCall(hub.db, 'collab_graph', { action: 'complete_intent', node_id: intOwner.node_id, owner_agent: 'codex', force: 'false' }),
      /force must be a strict boolean/,
    );

    // ------------------------------------------------------------------
    // P1-10: upsertExplorationNode rejects mission mismatch on existing finding
    // ------------------------------------------------------------------
    const fEx = upsertExplorationNode(hub.db, { missionId: 'mis_ex_a', project: 'proj_x', kind: 'finding', status: 'hypothesis', title: 'Existing finding' });
    const rExB = recordEvidenceReceipt(hub.db, { missionId: 'mis_ex_b', project: 'proj_x', kind: 'test_run', actor: 'codex', summary: 'Other mission proof' });
    assert.throws(
      () => upsertExplorationNode(hub.db, {
        nodeId: fEx.node_id,
        missionId: 'mis_ex_b',
        project: 'proj_x',
        kind: 'finding',
        title: 'Existing finding',
        status: 'verified',
        verifiedReceiptId: rExB.receipt_id,
      }),
      (err) => err.code === 'NODE_MISSION_MISMATCH',
    );

    // ------------------------------------------------------------------
    // P2-2: 10,303 project edges + 510 assets coverage accuracy + edges_truncated flag
    // ------------------------------------------------------------------
    const largeAssets = [];
    hub.db.exec('BEGIN IMMEDIATE;');
    try {
      for (let i = 0; i < 510; i += 1) {
        largeAssets.push(upsertAsset(hub.db, { project: 'large-p22', kind: 'module', name: `m${i}.mjs`, refPath: `src/m${i}.mjs` }));
      }
      const insEdge = hub.db.prepare('INSERT INTO asset_edges (edge_id, from_asset_id, to_asset_id, relation, created_at) VALUES (?, ?, ?, ?, ?)');
      insEdge.run('e_target_dep', largeAssets[1].asset_id, largeAssets[0].asset_id, 'depends_on', '2025-01-01T00:00:00Z');
      for (let i = 0; i < 10302; i += 1) {
        const u = 2 + (i % 250);
        const v = 252 + Math.floor(i / 250);
        insEdge.run(`e_noise_${i}`, largeAssets[u].asset_id, largeAssets[v].asset_id, 'depends_on', '2026-01-01T00:00:00Z');
      }
      hub.db.exec('COMMIT;');
    } catch (err) {
      try { hub.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    const covLarge = computeAssetCoverage(hub.db, { project: 'large-p22' });
    assert.equal(covLarge.in_scope_assets, 510, 'computeAssetCoverage must not cap at 500 assets');
    const blastLarge = computeBlastRadius(hub.db, { project: 'large-p22', targetAssets: [largeAssets[0].asset_id] });
    assert.ok(blastLarge.direct_dependents.some((a) => a.asset_id === largeAssets[1].asset_id), '10,303 edges must still find direct dependent');
    assert.equal(blastLarge.edges_truncated, false);
    const listEdgeTrunc = listAssets(hub.db, { project: 'large-p22', edgeLimit: 100 });
    assert.equal(listEdgeTrunc.edges_truncated, true);
    assert.equal(listEdgeTrunc.truncated, true);

    // ------------------------------------------------------------------
    // P2-3: rollupGoalProgress exits 'achieved' when child intent turns 'failed'
    // ------------------------------------------------------------------
    const gExit = upsertExplorationNode(hub.db, { missionId: 'mis_exit', project: 'exitp', kind: 'goal', title: 'Exit Achieved Goal' });
    const iExit = upsertExplorationNode(hub.db, { missionId: 'mis_exit', project: 'exitp', kind: 'intent', title: 'Child Intent' });
    linkExplorationNodes(hub.db, { missionId: 'mis_exit', fromNodeId: gExit.node_id, toNodeId: iExit.node_id, relation: 'spawns' });
    const c1Exit = completeIntent(hub.db, { nodeId: iExit.node_id, ownerAgent: 'codex', status: 'completed' });
    assert.equal(c1Exit.goal_rollups.find((r) => r.goal_id === gExit.node_id).status, 'achieved');
    const c2Exit = completeIntent(hub.db, { nodeId: iExit.node_id, ownerAgent: 'codex', status: 'failed', force: true });
    const exitRoll = c2Exit.goal_rollups.find((r) => r.goal_id === gExit.node_id);
    assert.equal(exitRoll.status, 'failed');
    assert.equal(exitRoll.progress.pct, 0);

    // ------------------------------------------------------------------
    // P2-4: v310 -> v320 migration resolves duplicate active ports and builds idx_worktrees_active_port
    // ------------------------------------------------------------------
    const legacyDbPath = path.join(tmp.root, 'legacy-v310.db');
    const leg = new DatabaseSync(legacyDbPath);
    leg.exec(`
      CREATE TABLE worktrees (
        task_id TEXT PRIMARY KEY,
        repo_dir TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        wsl_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        member TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        isolated_port INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO worktrees VALUES ('wt_leg_old', '${tmp.proj.replaceAll("'", "''")}', 'p1', 'p1', 'b1', 'dsh', 'main', 'active', 18888, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO worktrees VALUES ('wt_leg_new', '${tmp.proj.replaceAll("'", "''")}', 'p2', 'p2', 'b2', 'dsh', 'main', 'active', 18888, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
      PRAGMA user_version = 310;
    `);
    leg.close();
    const migratedDb = openHubDb(legacyDbPath);
    try {
      assert.equal(Number(migratedDb.prepare('PRAGMA user_version').get().user_version), 320);
      assert.ok(migratedDb.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_worktrees_active_port'").get());
      const portRows = migratedDb.prepare('SELECT task_id, isolated_port FROM worktrees ORDER BY updated_at DESC').all();
      assert.equal(portRows[0].task_id, 'wt_leg_new');
      assert.equal(portRows[0].isolated_port, 18888);
      assert.notEqual(portRows[1].isolated_port, 18888);
    } finally {
      migratedDb.close();
    }

    // ------------------------------------------------------------------
    // P2-5: stuck-detector escapes '_' in LIKE project_dir filter
    // ------------------------------------------------------------------
    const nowIso = new Date().toISOString();
    const withinWindowIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const svcDashDir = path.join(tmp.ws, 'service-api');
    const svcUnderDir = path.join(tmp.ws, 'service_api');
    const insDash = hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES (?, ?, 'codex', 'implementer', 'desktop-native', 'Ok', 'Ok', 'completed', ?, ?)
    `);
    for (let i = 0; i < 405; i += 1) insDash.run(`t_dash_${i}`, svcDashDir, nowIso, nowIso);
    for (let i = 1; i <= 3; i += 1) {
      hub.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_code, error_message, created_at, updated_at)
        VALUES (?, ?, 'dsh', 'implementer', 'dsh-baton', 'Err', 'Err', 'failed', 'EPIPE', 'Broken', ?, ?)
      `).run(`t_under_fail_${i}`, svcUnderDir, withinWindowIso, withinWindowIso);
    }
    const stkExact = detectStuckPatterns(hub.db, { project: 'service_api' });
    assert.equal(stkExact.stuck, true);
    assert.ok(stkExact.count >= 1);

    // ------------------------------------------------------------------
    // P2-7: collectHudSnapshot does 0 fs.existsSync and 0 process.kill probes
    // ------------------------------------------------------------------
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, owner_pid, created_at, updated_at)
      VALUES ('t_hud_pid', ?, 'sim', 'tester', 'generic-cli', 'HUD', 'HUD', 'running', 12345, ?, ?)
    `).run(tmp.proj, nowIso, nowIso);
    const origExists = fs.existsSync;
    const origKill = process.kill;
    let existsCalls = 0;
    let killCalls = 0;
    fs.existsSync = (...args) => { existsCalls += 1; return origExists.apply(fs, args); };
    process.kill = () => { killCalls += 1; return true; };
    try {
      const sqlHud = collectHudSnapshot(hub.db, { worktreeDir: tmp.wts });
      assert.ok(typeof sqlHud.health.score === 'number');
    } finally {
      fs.existsSync = origExists;
      process.kill = origKill;
    }
    assert.equal(existsCalls, 0, 'collectHudSnapshot must make 0 fs.existsSync calls');
    assert.equal(killCalls, 0, 'collectHudSnapshot must make 0 process.kill calls');
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 3 Adversarial Remediations (6 Final Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-v32-r3-');
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', ['-c', 'user.email=v32r3@test.local', '-c', 'user.name=V32 R3', 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-r3', session_id: 'sess-r3' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // ------------------------------------------------------------------
    // 1. NEW P1-A: Phase 2 write failure releases claimed approval AND mail leases & deletes task
    // ------------------------------------------------------------------
    const impFail = recordImprovementItem(hub.db, {
      source: 'manual',
      category: 'reliability',
      severity: 'high',
      project: 'sample-service',
      title: 'Phase 2 failure cleanup check',
    });
    const brkPh2 = saveExecutionBrake(hub.db, {
      name: 'Gate Phase 2 trigger failure',
      kind: 'risk_gate',
      actionTypes: ['task_dispatch'],
      targetPattern: '*Phase2Fail*',
      effect: 'require_approval',
    });
    let aprPh2 = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_ph2_fail',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'Phase2Fail run',
        prompt: 'Verify Phase 2 cleanup',
        upgradeItemId: impFail.item_id,
        reservePaths: ['src/server.mjs'],
      }, { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] }),
      (err) => { aprPh2 = err.approval?.approval_id || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: aprPh2, decision: 'approve', decidedBy: 'ops' });

    hub.db.exec(`
      CREATE TEMP TRIGGER fail_imp_phase2
      BEFORE UPDATE OF linked_task_id ON improvement_items
      WHEN NEW.item_id = '${impFail.item_id}'
      BEGIN
        SELECT RAISE(ABORT, 'simulated Phase 2 SQL failure');
      END;
    `);
    let reserveCalls = 0;
    let releaseCalls = 0;
    let sendCalls = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'ch_ph2_fail',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: 'Phase2Fail run',
        prompt: 'Verify Phase 2 cleanup',
        upgradeItemId: impFail.item_id,
        reservePaths: ['src/server.mjs'],
        approvalId: aprPh2,
      }, {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => { reserveCalls += 1; return { synced: true, has_conflicts: false }; },
        releaseMailPaths: async () => { releaseCalls += 1; },
        callBaton: async () => { sendCalls += 1; return { run_id: 'unexpected' }; },
      }),
      /simulated Phase 2 SQL failure/,
    );
    hub.db.exec('DROP TRIGGER IF EXISTS temp.fail_imp_phase2;');
    assert.equal(reserveCalls, 1);
    assert.equal(releaseCalls, 1, 'Phase 2 failure must release acquired mail leases');
    assert.equal(sendCalls, 0);
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE task_id = ?').get('ch_ph2_fail').c, 0);
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprPh2).status, 'approved');
    deleteExecutionBrake(hub.db, brkPh2.brake_id);

    // ------------------------------------------------------------------
    // 2. NEW P1-B: SAVEPOINT / ROLLBACK TO suppresses rolled-back events & subscriber throw does not mask COMMIT
    // ------------------------------------------------------------------
    const seenTypes = [];
    const onSaveEv = (ev) => {
      if (String(ev.type).startsWith('fixture.')) seenTypes.push(ev.type);
    };
    hubBus.on('hub-event', onSaveEv);
    try {
      hub.db.exec('BEGIN IMMEDIATE;');
      hub.db.exec('SAVEPOINT child;');
      logEvent(hub.db, { eventType: 'fixture.undone', actor: 'test', payload: { ok: false } });
      hub.db.exec('ROLLBACK TO child;');
      hub.db.exec('RELEASE child;');
      logEvent(hub.db, { eventType: 'fixture.kept', actor: 'test', payload: { ok: true } });
      hub.db.exec('COMMIT;');
      assert.deepEqual(seenTypes, ['fixture.kept']);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'fixture.undone'").get().c, 0);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'fixture.kept'").get().c, 1);
    } finally {
      hubBus.off('hub-event', onSaveEv);
    }

    const throwingListener = (ev) => {
      if (ev.type === 'fixture.sub_throw') throw new Error('boom subscriber');
    };
    hubBus.on('hub-event', throwingListener);
    try {
      hub.db.exec('BEGIN IMMEDIATE;');
      logEvent(hub.db, { eventType: 'fixture.sub_throw', actor: 'test', payload: { ok: true } });
      assert.doesNotThrow(() => hub.db.exec('COMMIT;'));
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_type = 'fixture.sub_throw'").get().c, 1);
    } finally {
      hubBus.off('hub-event', throwingListener);
    }

    // ------------------------------------------------------------------
    // 3. P1-1: Empty allowlist returns 0 tools & HTTP /mcp never inherits COLLAB_HUB_MCP_OPERATOR=1
    // ------------------------------------------------------------------
    assert.equal(getToolsForProfile('core', []).length, 0, 'empty allowlist must return 0 tools');
    const prevOpEnv = process.env.COLLAB_HUB_MCP_OPERATOR;
    process.env.COLLAB_HUB_MCP_OPERATOR = '1';
    try {
      const httpOpApr = createApprovalRequest(hub.db, {
        actionType: 'task_dispatch',
        summary: 'HTTP env isolation check',
        payloadSha256: 'f'.repeat(64),
        member: 'dsh',
        projectDir: tmp.proj,
      });
      const initHttp = await fetch(`${baseUrl}/mcp?profile=full`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 301, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
      });
      const sId = initHttp.headers.get('mcp-session-id');
      const tryApproveHttp = await fetch(`${baseUrl}/mcp?profile=full`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sId },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 302,
          method: 'tools/call',
          params: { name: 'collab_approvals', arguments: { action: 'approve', approval_id: httpOpApr.approval_id } },
        }),
      });
      const httpAprJson = await tryApproveHttp.json();
      assert.equal(httpAprJson.result.isError, true);
      assert.equal(httpAprJson.result.structuredContent?.code, 'OPERATOR_AUTHORITY_REQUIRED');
    } finally {
      if (prevOpEnv === undefined) delete process.env.COLLAB_HUB_MCP_OPERATOR;
      else process.env.COLLAB_HUB_MCP_OPERATOR = prevOpEnv;
    }

    // ------------------------------------------------------------------
    // 4. P1-4: reconcileWorktreeMerge checks base_ref branch (ignores switched branch) & rejects wrong approvalId
    // ------------------------------------------------------------------
    const wtBr = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r3_branch', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtBr.worktree_path, 'R3.md'), 'branch isolation\n');
    execFileSync('git', ['add', 'R3.md'], { cwd: wtBr.worktree_path, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.email=v32r3@test.local', '-c', 'user.name=V32 R3', 'commit', '-m', 'r3 branch check'], { cwd: wtBr.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r3_branch' });
    const wtBrSha = hub.db.prepare('SELECT reviewed_head_sha FROM worktrees WHERE task_id = ?').get('wt_r3_branch').reviewed_head_sha;

    const brkR3Merge = saveExecutionBrake(hub.db, {
      name: 'Gate r3 reconcile binding',
      kind: 'risk_gate',
      actionTypes: ['worktree_merge'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let aprBrObj = null;
    assert.throws(
      () => mergeWorktree(hub.db, { taskId: 'wt_r3_branch', confirmed: true }),
      (err) => { aprBrObj = err.approval || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: aprBrObj.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: aprBrObj.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: aprBrObj.payload_sha256,
    });

    // Wrong executing approval for another task must fail with APPROVAL_PAYLOAD_MISMATCH
    const foreignApr = createApprovalRequest(hub.db, {
      actionType: 'worktree_merge',
      summary: 'Wrong worktree token',
      payloadSha256: '1'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
      payloadPreview: { task_id: 'wt_some_other', repo_dir: tmp.proj, base_ref: 'main', head_sha: wtBrSha },
    });
    decideApprovalRequest(hub.db, { approvalId: foreignApr.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: foreignApr.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: '1'.repeat(64),
    });
    assert.throws(
      () => reconcileWorktreeMerge(hub.db, { taskId: 'wt_r3_branch', approvalId: foreignApr.approval_id }),
      (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
    );

    // Switch main repo HEAD to other-branch and merge there -> main is STILL unmerged so reconcile releases!
    execFileSync('git', ['checkout', '-b', 'side-only'], quiet);
    execFileSync('git', ['merge', '--no-ff', wtBrSha, '-m', 'merge into side-only only'], quiet);
    const sideRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r3_branch', approvalId: aprBrObj.approval_id });
    assert.equal(sideRec.outcome, 'not_merged_released');
    assert.equal(sideRec.approval_status, 'approved');
    execFileSync('git', ['checkout', 'main'], quiet);
    deleteExecutionBrake(hub.db, brkR3Merge.brake_id);

    // ------------------------------------------------------------------
    // 5. P1-10: upsertExplorationNode rejects cross-project updates on existing findings
    // ------------------------------------------------------------------
    const fAlpha = upsertExplorationNode(hub.db, { missionId: 'mis_r3_p', project: 'alpha', kind: 'finding', status: 'hypothesis', title: 'Alpha Finding' });
    const rAlpha = recordEvidenceReceipt(hub.db, { missionId: 'mis_r3_p', project: 'alpha', kind: 'test_run', actor: 'codex', summary: 'Alpha proof' });
    verifyFindingWithReceipt(hub.db, { findingNodeId: fAlpha.node_id, receiptId: rAlpha.receipt_id });
    assert.throws(
      () => upsertExplorationNode(hub.db, {
        nodeId: fAlpha.node_id,
        missionId: 'mis_r3_p',
        project: 'beta',
        kind: 'finding',
        title: 'Moved across projects',
        status: 'verified',
      }),
      (err) => err.code === 'NODE_PROJECT_MISMATCH',
    );
    assert.equal(hub.db.prepare('SELECT project FROM exploration_nodes WHERE node_id = ?').get(fAlpha.node_id).project, 'alpha');

    // ------------------------------------------------------------------
    // 6. P2 / P1-6: scanProjectAssets excludes symlink/junction non-code docs (secret.md)
    // ------------------------------------------------------------------
    const extDocDir = path.join(tmp.root, 'external-docs');
    fs.mkdirSync(extDocDir, { recursive: true });
    fs.writeFileSync(path.join(extDocDir, 'secret.md'), '# Outside doc\n');
    fs.symlinkSync(extDocDir, path.join(tmp.proj, 'ext-doc-dir'), 'junction');
    scanProjectAssets(hub.db, { projectDir: tmp.proj, project: 'r3-noncode-jail', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    const jailedAssets = listAssets(hub.db, { project: 'r3-noncode-jail' }).assets;
    assert.ok(jailedAssets.every((a) => !String(a.ref_path || '').includes('secret.md') && !String(a.ref_path || '').includes('ext-doc-dir')));
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 4 Adversarial Remediations (9 Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-v32-r4-');
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  const gitUser = ['-c', 'user.email=v32r4@test.local', '-c', 'user.name=V32 R4'];
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', [...gitUser, 'commit', '-m', 'init'], quiet);

  const server = createDashboardServer(hub.db, {
    host: '127.0.0.1',
    port: 0,
    dispatchDeps: {
      workspaceRoot: tmp.ws,
      worktreeRoot: tmp.wts,
      extraRoots: [tmp.wts],
      callBaton: async () => ({ run_id: 'hrun-v32-r4', session_id: 'sess-r4' }),
      reserveMailPaths: async () => ({ synced: false, has_conflicts: false }),
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // ------------------------------------------------------------------
    // 1. R4-P1-1: Phase-2 BEGIN IMMEDIATE lock contention releases external leases & recovers cleanly after lock release
    // ------------------------------------------------------------------
    const lockDbPath = path.join(tmp.root, 'lock-race.sqlite');
    const lockDb = openHubDb(lockDbPath);
    seedAgents(lockDb);
    const writerConn = new DatabaseSync(lockDbPath);
    try {
      lockDb.exec('PRAGMA busy_timeout = 20;');
      const lockItem = recordImprovementItem(lockDb, { title: 'R4 Phase-2 lock probe', category: 'reliability' });
      saveExecutionBrake(lockDb, { name: 'r4 lock gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
      const lockInput = {
        taskId: 'r4_lock_task',
        member: 'dsh',
        role: 'tester',
        projectDir: tmp.proj,
        prompt: 'Audit lock recovery',
        reservePaths: ['src/index.mjs'],
        injectGuardrails: false,
        upgradeItemId: lockItem.item_id,
      };
      let sends = 0;
      let reserves = 0;
      let releases = 0;
      const lockDeps = {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => {
          reserves += 1;
          writerConn.exec('BEGIN IMMEDIATE;');
          return { synced: true, has_conflicts: false, granted: [{ id: 401 }] };
        },
        releaseMailPaths: async () => {
          releases += 1;
        },
        callBaton: async () => {
          sends += 1;
          return { run_id: 'dsh_r4_ok', session_id: 'sess_r4' };
        },
      };
      let aprLockId = null;
      await assert.rejects(
        () => dispatchBackgroundTask(lockDb, lockInput, lockDeps),
        (err) => {
          aprLockId = err.approval?.approval_id || null;
          return err.code === 'APPROVAL_REQUIRED';
        },
      );
      decideApprovalRequest(lockDb, { approvalId: aprLockId, decision: 'approve', decidedBy: 'ops' });

      await assert.rejects(
        () => dispatchBackgroundTask(lockDb, { ...lockInput, approvalId: aprLockId }, lockDeps),
        (err) => /locked/i.test(String(err.message)) && err.rollback_pending === true,
      );
      assert.equal(reserves, 1);
      assert.equal(releases, 1);
      assert.equal(sends, 0);

      // Release writer lock and retry cleanly -> pre-send rollback compensates before retry consumes approval
      try { writerConn.exec('ROLLBACK;'); } catch {}
      const retryDeps = {
        ...lockDeps,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      };
      const retriedTask = await dispatchBackgroundTask(lockDb, { ...lockInput, approvalId: aprLockId }, retryDeps);
      assert.equal(retriedTask.state, 'running');
      assert.equal(sends, 1);
      assert.equal(lockDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprLockId).status, 'consumed');
      assert.equal(lockDb.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get('r4_lock_task').n, 1);

      // Also test direct sweepOrphanTasks recovery on a simulated crashed pre_send_pending row (approved -> executing)
      const manualApr = createApprovalRequest(lockDb, {
        actionType: 'task_dispatch',
        summary: 'Sweep leftover test',
        payloadSha256: 'a'.repeat(64),
        member: 'dsh',
        projectDir: tmp.proj,
      });
      decideApprovalRequest(lockDb, { approvalId: manualApr.approval_id, decision: 'approve', decidedBy: 'ops' });
      claimApprovalForExecutionTx(lockDb, {
        approvalId: manualApr.approval_id,
        expectedActionType: 'task_dispatch',
        expectedPayloadSha256: 'a'.repeat(64),
      });
      const nowIso = new Date().toISOString();
      lockDb.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, meta_json, dispatch_token, attempted_at, created_at, updated_at)
        VALUES ('r4_dead_presend', ?, 'dsh', 'tester', 'dsh-baton', 'Dead presend', 'p', 'dispatching', ?, 'tok_dead_1', ?, ?, ?)
      `).run(
        tmp.proj,
        JSON.stringify({ pre_send_pending: true, pre_send_pid: 9999999, claimed_approval_id: manualApr.approval_id }),
        nowIso, nowIso, nowIso,
      );
      const swept = sweepOrphanTasks(lockDb);
      assert.ok(swept.pre_send_rolled_back.some((x) => x.task_id === 'r4_dead_presend'));
      assert.equal(lockDb.prepare('SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?').get('r4_dead_presend').n, 0);
      assert.equal(lockDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(manualApr.approval_id).status, 'approved');
      assert.ok(reconcilePreSendDispatchRollbacks(lockDb));
    } finally {
      try { writerConn.close(); } catch {}
      lockDb.close();
    }

    // ------------------------------------------------------------------
    // 2. R4-P1-2 & R4-P1-3 & R4-P2-4: Authoritative worktree approval binding, MERGE_HEAD precedence, cleaned idempotency
    // ------------------------------------------------------------------
    const wtR4 = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r4_hard', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR4.worktree_path, 'R4_HARD.md'), 'worktree r4\n');
    execFileSync('git', ['add', 'R4_HARD.md'], { cwd: wtR4.worktree_path, stdio: 'ignore' });
    execFileSync('git', [...gitUser, 'commit', '-m', 'r4 hard commit'], { cwd: wtR4.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r4_hard' });
    const wtR4Sha = hub.db.prepare('SELECT reviewed_head_sha FROM worktrees WHERE task_id = ?').get('wt_r4_hard').reviewed_head_sha;

    // Incomplete approval preview (missing base_ref/head_sha/repo_dir) with matching task_id must throw APPROVAL_PAYLOAD_MISMATCH
    const partialApr = createApprovalRequest(hub.db, {
      actionType: 'worktree_merge',
      summary: 'Partial legacy approval missing fields',
      payloadSha256: 'b'.repeat(64),
      member: 'dsh',
      projectDir: tmp.proj,
      payloadPreview: { task_id: 'wt_r4_hard' },
    });
    decideApprovalRequest(hub.db, { approvalId: partialApr.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: partialApr.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: 'b'.repeat(64),
    });
    assert.throws(
      () => reconcileWorktreeMerge(hub.db, { taskId: 'wt_r4_hard', approvalId: partialApr.approval_id }),
      (err) => err.code === 'APPROVAL_PAYLOAD_MISMATCH',
    );

    // Real merge approval + simulate active MERGE_HEAD even when branch commit was fast-forwarded elsewhere or state checks run
    const brkR4 = saveExecutionBrake(hub.db, {
      name: 'Gate r4 merge checks',
      kind: 'risk_gate',
      actionTypes: ['worktree_merge'],
      targetPattern: '*',
      effect: 'require_approval',
    });
    let realAprObj = null;
    assert.throws(
      () => mergeWorktree(hub.db, { taskId: 'wt_r4_hard', confirmed: true }),
      (err) => { realAprObj = err.approval || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: realAprObj.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: realAprObj.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: realAprObj.payload_sha256,
    });
    // Merge cleanly to make wtR4Sha an ancestor of main, then place synthetic MERGE_HEAD to prove MERGE_HEAD wins over isMerged!
    execFileSync('git', ['merge', '--no-ff', wtR4Sha, '-m', 'merge r4 commit'], quiet);
    const gitCommonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: tmp.proj, encoding: 'utf8' }).trim();
    const mergeHeadFile = path.resolve(tmp.proj, gitCommonDir, 'MERGE_HEAD');
    fs.writeFileSync(mergeHeadFile, `${wtR4Sha}\n`, 'utf8');
    try {
      const mhWin = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id });
      assert.equal(mhWin.reconciled, false);
      assert.equal(mhWin.outcome, 'merge_in_progress');
      assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(realAprObj.approval_id).status, 'executing');
    } finally {
      try { fs.unlinkSync(mergeHeadFile); } catch {}
    }

    // Reconcile after MERGE_HEAD cleared + cleanup, then verify repeat reconcile on cleaned worktree is idempotent (0 new receipts)
    const finR4 = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id, cleanup: true });
    assert.equal(finR4.reconciled, true);
    assert.equal(finR4.outcome, 'merged_finalized');
    assert.equal(finR4.worktree_state, 'cleaned');
    assert.equal(finR4.cleaned, true);
    const receiptsBeforeCleaned = hub.db.prepare('SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = ?').get('wt_r4_hard').n;
    const repeatClean = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r4_hard', approvalId: realAprObj.approval_id, cleanup: true });
    assert.equal(repeatClean.reconciled, true);
    assert.equal(repeatClean.outcome, 'already_cleaned');
    assert.equal(repeatClean.worktree_state, 'cleaned');
    assert.equal(hub.db.prepare('SELECT state FROM worktrees WHERE task_id = ?').get('wt_r4_hard').state, 'cleaned');
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = ?').get('wt_r4_hard').n, receiptsBeforeCleaned);
    deleteExecutionBrake(hub.db, brkR4.brake_id);

    // ------------------------------------------------------------------
    // 3. R4-P1-4 & R4-P2-5: rollupGoalProgress project isolation & per-project dedupe_key (+ legacy migration)
    // ------------------------------------------------------------------
    const gA = upsertExplorationNode(hub.db, { missionId: 'shared_r4_mis', project: 'alpha', kind: 'goal', dedupeKey: 'smoke', title: 'Alpha Goal' });
    const gB = upsertExplorationNode(hub.db, { missionId: 'shared_r4_mis', project: 'beta', kind: 'goal', dedupeKey: 'smoke', title: 'Beta Goal' });
    assert.notEqual(gA.node_id, gB.node_id);
    const iA = upsertExplorationNode(hub.db, { missionId: 'shared_r4_mis', project: 'alpha', kind: 'intent', ownerAgent: 'codex', title: 'Alpha Intent' });
    const iB = upsertExplorationNode(hub.db, { missionId: 'shared_r4_mis', project: 'beta', kind: 'intent', ownerAgent: 'codex', title: 'Beta Intent' });
    linkExplorationNodes(hub.db, { missionId: 'shared_r4_mis', fromNodeId: gA.node_id, toNodeId: iA.node_id, relation: 'spawns' });
    linkExplorationNodes(hub.db, { missionId: 'shared_r4_mis', fromNodeId: gB.node_id, toNodeId: iB.node_id, relation: 'spawns' });
    const gBBefore = hub.db.prepare('SELECT status, updated_at, meta_json FROM exploration_nodes WHERE node_id = ?').get(gB.node_id);

    await new Promise((r) => setTimeout(r, 15));
    const compA = completeIntent(hub.db, { nodeId: iA.node_id, ownerAgent: 'codex', summary: 'Alpha completed cleanly' });
    assert.equal(compA.goal_rollups.length, 1);
    assert.equal(compA.goal_rollups[0].goal_id, gA.node_id);
    assert.equal(compA.goal_rollups[0].status, 'achieved');
    const gBAfter = hub.db.prepare('SELECT status, updated_at, meta_json FROM exploration_nodes WHERE node_id = ?').get(gB.node_id);
    assert.equal(gBAfter.status, gBBefore.status);
    assert.equal(gBAfter.updated_at, gBBefore.updated_at);
    assert.equal(gBAfter.meta_json, gBBefore.meta_json);

    // Verify legacy DB containing old idx_exp_nodes_dedupe(mission_id, dedupe_key) upgrades automatically on openHubDb
    const migDbPath = path.join(tmp.root, 'legacy-dedupe-idx.sqlite');
    const preDb = openHubDb(migDbPath);
    preDb.exec('DROP INDEX IF EXISTS idx_exp_nodes_dedupe;');
    preDb.exec('CREATE UNIQUE INDEX idx_exp_nodes_dedupe ON exploration_nodes(mission_id, dedupe_key) WHERE dedupe_key IS NOT NULL;');
    preDb.close();
    const upgradedDb = openHubDb(migDbPath);
    try {
      const m1 = upsertExplorationNode(upgradedDb, { missionId: 'release', project: 'alpha', kind: 'intent', dedupeKey: 'smoke', title: 'Alpha smoke' });
      const m2 = upsertExplorationNode(upgradedDb, { missionId: 'release', project: 'beta', kind: 'intent', dedupeKey: 'smoke', title: 'Beta smoke' });
      assert.notEqual(m1.node_id, m2.node_id);
      assert.equal(upgradedDb.prepare("SELECT COUNT(*) AS n FROM exploration_nodes WHERE mission_id = 'release' AND dedupe_key = 'smoke'").get().n, 2);
    } finally {
      upgradedDb.close();
    }

    // ------------------------------------------------------------------
    // 4. R4-P2-1 & R4-P2-2: Outermost SAVEPOINT RELEASE flush & per-listener hubBus isolation
    // ------------------------------------------------------------------
    const seenBus = [];
    let onceCalls = 0;
    const throwingOnce = () => {
      onceCalls += 1;
      throw new Error('throwing once listener');
    };
    const throwingPersistent = () => {
      throw new Error('throwing persistent listener');
    };
    const healthyObserver = (ev) => {
      seenBus.push(ev.type);
    };
    hubBus.once('hub-event', throwingOnce);
    hubBus.on('hub-event', throwingPersistent);
    hubBus.on('hub-event', healthyObserver);
    try {
      hub.db.exec('SAVEPOINT sp_outer;');
      logEvent(hub.db, { eventType: 'r4.savepoint.outer', actor: 'test' });
      assert.equal(seenBus.includes('r4.savepoint.outer'), false);
      hub.db.exec('RELEASE sp_outer;');
      assert.equal(seenBus.filter((t) => t === 'r4.savepoint.outer').length, 1);
      assert.equal(onceCalls, 1);

      // Nested RELEASE followed by outer ROLLBACK must NOT emit
      hub.db.exec('BEGIN; SAVEPOINT sp_inner;');
      logEvent(hub.db, { eventType: 'r4.savepoint.rolled_back', actor: 'test' });
      hub.db.exec('RELEASE sp_inner;');
      assert.equal(seenBus.includes('r4.savepoint.rolled_back'), false);
      hub.db.exec('ROLLBACK;');
      assert.equal(seenBus.includes('r4.savepoint.rolled_back'), false);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r4.savepoint.rolled_back'").get().n, 0);

      // Regular COMMIT delivers to healthy listener even when persistent throwing listener runs first, and once listener never fires twice
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r4.commit.isolated', actor: 'test' });
      hub.db.exec('COMMIT;');
      assert.equal(seenBus.filter((t) => t === 'r4.commit.isolated').length, 1);
      assert.equal(onceCalls, 1);
    } finally {
      hubBus.off('hub-event', throwingOnce);
      hubBus.off('hub-event', throwingPersistent);
      hubBus.off('hub-event', healthyObserver);
    }

    // ------------------------------------------------------------------
    // 5. R4-P2-3: Explicit empty tools allowlist (`?tools=`, COLLAB_HUB_MCP_TOOLS='', `--tools ""`) enforces 0 tools
    // ------------------------------------------------------------------
    const emptyInit = await fetch(`${baseUrl}/mcp?profile=full&tools=`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } }),
    });
    assert.equal(emptyInit.status, 200);
    const emptySessId = emptyInit.headers.get('mcp-session-id');
    const emptyList = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': emptySessId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal((await emptyList.json()).result.tools.length, 0);
    const emptyCall = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': emptySessId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collab_roster', arguments: {} } }),
    });
    const emptyCallJson = await emptyCall.json();
    assert.equal(emptyCallJson.result.isError, true);
    assert.equal(emptyCallJson.result.structuredContent?.code, 'TOOL_NOT_ALLOWED_IN_PROFILE');

    const prevToolsEnv = process.env.COLLAB_HUB_MCP_TOOLS;
    process.env.COLLAB_HUB_MCP_TOOLS = '';
    try {
      const envInit = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } }),
      });
      const envSessId = envInit.headers.get('mcp-session-id');
      const envList = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': envSessId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      assert.equal((await envList.json()).result.tools.length, 0);
    } finally {
      if (prevToolsEnv === undefined) delete process.env.COLLAB_HUB_MCP_TOOLS;
      else process.env.COLLAB_HUB_MCP_TOOLS = prevToolsEnv;
    }

    // Real stdio subprocess with `--tools ""` must list 0 tools
    const stdioHome = path.join(tmp.root, 'stdio-empty-tools-home');
    fs.mkdirSync(stdioHome, { recursive: true });
    const stdioChild = spawnSync(
      process.execPath,
      [path.resolve('bin/collab-hub.mjs'), 'mcp', '--profile', 'full', '--tools', ''],
      {
        input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, COLLAB_HUB_HOME: stdioHome, COLLAB_HUB_DB_PATH: path.join(stdioHome, 'hub.db') },
      },
    );
    assert.equal(stdioChild.status, 0);
    const stdioLines = String(stdioChild.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const listResp = stdioLines.find((m) => m.id === 2);
    assert.equal(listResp?.result?.tools?.length, 0);
  } finally {
    await server.shutdown({ drainMs: 500 });
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 5 Adversarial Remediations (8 Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-v32-r5-');
  seedAgents(hub.db);
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  const gitUser = ['-c', 'user.email=v32r5@test.local', '-c', 'user.name=V32 R5'];
  execFileSync('git', ['init', '-b', 'main'], quiet);
  execFileSync('git', ['add', '-A'], quiet);
  execFileSync('git', [...gitUser, 'commit', '-m', 'init'], quiet);

  try {
    // ------------------------------------------------------------------
    // 1. R5-P1-1: pollBackgroundTask during pre_send_pending never hijacks dispatch into 'uncertain'
    // ------------------------------------------------------------------
    const gateBrk = saveExecutionBrake(hub.db, { name: 'r5 gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const pollInput = {
      taskId: 'r5_poll_wait',
      member: 'dsh',
      role: 'tester',
      projectDir: tmp.proj,
      prompt: 'Hold during lease',
      reservePaths: ['README.md'],
      injectGuardrails: false,
    };
    let releaseLeaseGate = null;
    const leaseGateReady = new Promise((r) => { releaseLeaseGate = r; });
    let leaseEnteredResolve = null;
    const leaseEntered = new Promise((r) => { leaseEnteredResolve = r; });
    let pollSends = 0;
    const pollDeps = {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      reserveMailPaths: async () => {
        leaseEnteredResolve();
        await leaseGateReady;
        return { synced: true, has_conflicts: false };
      },
      releaseMailPaths: async () => ({ synced: true }),
      callBaton: async () => {
        pollSends += 1;
        return { run_id: 'dsh_r5_poll_ok', session_id: 'sess_r5' };
      },
    };
    let pollAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, pollInput, pollDeps),
      (err) => { pollAprId = err.approval?.approval_id || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: pollAprId, decision: 'approve', decidedBy: 'ops' });

    const inFlightDispatch = dispatchBackgroundTask(hub.db, { ...pollInput, approvalId: pollAprId }, pollDeps);
    await leaseEntered;
    const polledSnap = await pollBackgroundTask(hub.db, 'r5_poll_wait', { waitSec: 0 });
    assert.equal(polledSnap.state, 'dispatching');
    releaseLeaseGate();
    const dispatchedOk = await inFlightDispatch;
    assert.equal(dispatchedOk.state, 'running');
    assert.equal(pollSends, 1);
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(pollAprId).status, 'consumed');

    // ------------------------------------------------------------------
    // 2. R5-P1-2: Synchronous hubBus listener on Phase-1 COMMIT ('approval.executing') cannot reap active dispatch
    // ------------------------------------------------------------------
    const reentInput = {
      taskId: 'r5_sync_commit',
      member: 'dsh',
      role: 'tester',
      projectDir: tmp.proj,
      prompt: 'Check ACTIVE_PRE_SEND_TOKENS before Phase-1 COMMIT',
      reservePaths: ['README.md'],
      injectGuardrails: false,
    };
    let reentSends = 0;
    const reentDeps = {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      callBaton: async () => {
        reentSends += 1;
        return { run_id: 'dsh_r5_reent_ok', session_id: 'sess_r5' };
      },
    };
    let reentAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, reentInput, reentDeps),
      (err) => { reentAprId = err.approval?.approval_id || null; return err.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: reentAprId, decision: 'approve', decidedBy: 'ops' });

    let compensatedDuringCommit = -1;
    const onExecEvt = (ev) => {
      if (ev.type !== 'approval.executing' || ev.payload?.approval_id !== reentAprId) return;
      compensatedDuringCommit = reconcilePreSendDispatchRollbacks(hub.db).compensated.length;
    };
    hubBus.on('hub-event', onExecEvt);
    let reentTask;
    try {
      reentTask = await dispatchBackgroundTask(hub.db, { ...reentInput, approvalId: reentAprId }, reentDeps);
    } finally {
      hubBus.off('hub-event', onExecEvt);
    }
    assert.equal(compensatedDuringCommit, 0);
    assert.equal(reentTask.state, 'running');
    assert.equal(reentSends, 1);
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(reentAprId).status, 'consumed');
    deleteExecutionBrake(hub.db, gateBrk.brake_id);

    // ------------------------------------------------------------------
    // 3. R5-P2-1: Pending mail lease (synced:false) and blocked room_claims remain pending until release succeeds
    // ------------------------------------------------------------------
    const leaseDbPath = path.join(tmp.root, 'lease-retry.sqlite');
    const leaseDb = openHubDb(leaseDbPath);
    seedAgents(leaseDb);
    try {
      await createCollabRoom(leaseDb, {
        name: 'r5-room',
        projectDir: tmp.proj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const failItem = recordImprovementItem(leaseDb, { title: 'R5 lease durability', category: 'reliability' });
      saveExecutionBrake(leaseDb, { name: 'r5 lease gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
      let mailReleaseOk = false;
      const leaseInput = {
        taskId: 'r5_lease_dur',
        member: 'dsh',
        role: 'tester',
        projectDir: tmp.proj,
        prompt: 'Test lease durability',
        reservePaths: ['notes.md'],
        injectGuardrails: false,
        upgradeItemId: failItem.item_id,
      };
      const leaseDeps = {
        workspaceRoot: tmp.ws,
        extraRoots: [tmp.wts],
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => ({ synced: mailReleaseOk }),
        callBaton: async () => ({ run_id: 'unused' }),
      };
      let durAprId = null;
      await assert.rejects(
        () => dispatchBackgroundTask(leaseDb, leaseInput, leaseDeps),
        (err) => { durAprId = err.approval?.approval_id || null; return err.code === 'APPROVAL_REQUIRED'; },
      );
      decideApprovalRequest(leaseDb, { approvalId: durAprId, decision: 'approve', decidedBy: 'ops' });

      leaseDb.exec("CREATE TEMP TRIGGER r5_fail_upgrade BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'phase2 fail'); END;");
      leaseDb.exec("CREATE TEMP TRIGGER r5_fail_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'room release blocked'); END;");
      await assert.rejects(
        () => dispatchBackgroundTask(leaseDb, { ...leaseInput, approvalId: durAprId }, leaseDeps),
        /phase2 fail/,
      );
      assert.equal(leaseDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(durAprId).status, 'approved');
      assert.equal(leaseDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r5_lease_dur'").get().n, 0);
      assert.equal(leaseDb.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);

      const recPending1 = reconcilePreSendDispatchRollbacks(leaseDb);
      assert.equal(recPending1.pending.includes('r5_lease_dur'), true);

      // Unblock room release first -> mail release is still unconfirmed (synced:false), so still pending!
      leaseDb.exec('DROP TRIGGER r5_fail_room;');
      const recPending2 = reconcilePreSendDispatchRollbacks(leaseDb);
      assert.equal(leaseDb.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 0);
      assert.equal(recPending2.pending.includes('r5_lease_dur'), true);

      // Enable confirmed mail release and trigger retry + microtask settle -> clears pending completely!
      mailReleaseOk = true;
      reconcilePreSendDispatchRollbacks(leaseDb);
      await new Promise((r) => setTimeout(r, 20));
      const recCleared = reconcilePreSendDispatchRollbacks(leaseDb);
      assert.equal(recCleared.pending.length, 0);
    } finally {
      leaseDb.close();
    }

    // ------------------------------------------------------------------
    // 4. R5-P1-3 & R5-P2-2: reconcileWorktreeMerge re-reads in lock (no cleaned->merged regression) & finds approval beyond 20 siblings
    // ------------------------------------------------------------------
    const wtR5Overlap = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r5_overlap', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR5Overlap.worktree_path, 'OVERLAP.md'), 'overlap check\n');
    execFileSync('git', ['add', 'OVERLAP.md'], { cwd: wtR5Overlap.worktree_path, stdio: 'ignore' });
    execFileSync('git', [...gitUser, 'commit', '-m', 'overlap commit'], { cwd: wtR5Overlap.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r5_overlap' });
    const wtR5Sha = hub.db.prepare("SELECT reviewed_head_sha FROM worktrees WHERE task_id = 'wt_r5_overlap'").get().reviewed_head_sha;
    execFileSync('git', ['merge', '--no-ff', wtR5Sha, '-m', 'merged before overlap'], quiet);

    const origPrepare = hub.db.prepare.bind(hub.db);
    let intercepted = false;
    hub.db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (!intercepted && sql === 'SELECT repo_dir FROM worktrees WHERE task_id = ?') {
        intercepted = true;
        return {
          get(id) {
            const preLock = stmt.get(id);
            const inner = reconcileWorktreeMerge(hub.db, { taskId: id, cleanup: true });
            assert.equal(inner.worktree_state, 'cleaned');
            return preLock;
          },
        };
      }
      return stmt;
    };
    let overlapOut;
    try {
      overlapOut = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r5_overlap', cleanup: true });
    } finally {
      hub.db.prepare = origPrepare;
    }
    assert.equal(overlapOut.outcome, 'already_cleaned');
    assert.equal(hub.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt_r5_overlap'").get().state, 'cleaned');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r5_overlap'").get().n, 1);

    // R5-P2-2: >20 newer executing approvals must not hide older target approval when approvalId omitted
    const wtR5Many = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r5_many', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR5Many.worktree_path, 'MANY.md'), 'many check\n');
    execFileSync('git', ['add', 'MANY.md'], { cwd: wtR5Many.worktree_path, stdio: 'ignore' });
    execFileSync('git', [...gitUser, 'commit', '-m', 'many commit'], { cwd: wtR5Many.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r5_many' });
    const wtR5ManyRow = hub.db.prepare("SELECT * FROM worktrees WHERE task_id = 'wt_r5_many'").get();
    const targetShaMany = wtR5ManyRow.reviewed_head_sha;
    const targetDigestMany = computeApprovalPayloadHash({
      actionType: 'worktree_merge',
      member: wtR5ManyRow.member,
      role: 'implementer',
      projectDir: wtR5ManyRow.repo_dir,
      title: wtR5ManyRow.branch_name,
      prompt: targetShaMany,
      reservePaths: [wtR5ManyRow.branch_name],
      extra: { task_id: 'wt_r5_many', base_ref: 'main' },
    });
    const oldTargetApr = createApprovalRequest(hub.db, {
      actionType: 'worktree_merge',
      member: wtR5ManyRow.member,
      projectDir: wtR5ManyRow.repo_dir,
      summary: 'Old target approval',
      payloadSha256: targetDigestMany,
      payloadPreview: { task_id: 'wt_r5_many', repo_dir: wtR5ManyRow.repo_dir, base_ref: 'main', head_sha: targetShaMany },
    });
    decideApprovalRequest(hub.db, { approvalId: oldTargetApr.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, {
      approvalId: oldTargetApr.approval_id,
      expectedActionType: 'worktree_merge',
      expectedPayloadSha256: targetDigestMany,
    });
    hub.db.prepare("UPDATE approval_requests SET updated_at = '2025-01-01T00:00:00Z' WHERE approval_id = ?").run(oldTargetApr.approval_id);

    for (let k = 0; k < 24; k += 1) {
      const sibDigest = computeApprovalPayloadHash({
        actionType: 'worktree_merge',
        member: 'dsh',
        role: 'implementer',
        projectDir: tmp.proj,
        title: `sib-${k}`,
        prompt: targetShaMany,
        reservePaths: [`sib-${k}`],
        extra: { task_id: `wt_sib_${k}`, base_ref: 'main' },
      });
      const sibApr = createApprovalRequest(hub.db, {
        actionType: 'worktree_merge',
        member: 'dsh',
        projectDir: tmp.proj,
        summary: `Sibling merge ${k}`,
        payloadSha256: sibDigest,
        payloadPreview: { task_id: `wt_sib_${k}`, repo_dir: tmp.proj, base_ref: 'main', head_sha: targetShaMany },
      });
      decideApprovalRequest(hub.db, { approvalId: sibApr.approval_id, decision: 'approve', decidedBy: 'ops' });
      claimApprovalForExecutionTx(hub.db, {
        approvalId: sibApr.approval_id,
        expectedActionType: 'worktree_merge',
        expectedPayloadSha256: sibDigest,
      });
    }
    execFileSync('git', ['merge', '--no-ff', targetShaMany, '-m', 'merge many'], quiet);
    const recMany = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r5_many', cleanup: true });
    assert.equal(recMany.outcome, 'merged_finalized');
    assert.equal(recMany.approval_id, oldTargetApr.approval_id);
    assert.equal(recMany.approval_status, 'consumed');
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(oldTargetApr.approval_id).status, 'consumed');

    // ------------------------------------------------------------------
    // 5. R5-P2-3: Non-ASCII project names ('Équipe') match SQLite LOWER(project) parity
    // ------------------------------------------------------------------
    const gEq = upsertExplorationNode(hub.db, { missionId: 'intl_r5', project: 'Équipe', kind: 'goal', title: 'Équipe Goal' });
    const iEq1 = upsertExplorationNode(hub.db, { missionId: 'intl_r5', project: 'Équipe', kind: 'intent', dedupeKey: 'smoke', ownerAgent: 'codex', title: 'Équipe Smoke 1' });
    const iEq2 = upsertExplorationNode(hub.db, { missionId: 'intl_r5', project: 'Équipe', kind: 'intent', dedupeKey: 'smoke', ownerAgent: 'codex', title: 'Équipe Smoke 2' });
    assert.equal(iEq1.node_id, iEq2.node_id);
    linkExplorationNodes(hub.db, { missionId: 'intl_r5', fromNodeId: gEq.node_id, toNodeId: iEq1.node_id, relation: 'spawns' });
    const eqDone = completeIntent(hub.db, { nodeId: iEq1.node_id, ownerAgent: 'codex', summary: 'Équipe done' });
    assert.equal(eqDone.goal_rollups.length, 1);
    assert.equal(eqDone.goal_rollups[0].goal_id, gEq.node_id);
    assert.equal(eqDone.goal_rollups[0].status, 'achieved');
    assert.equal(getMissionGraph(hub.db, { missionId: 'intl_r5', project: 'Équipe' }).nodes.length, 2);

    // ------------------------------------------------------------------
    // 6. R5-P2-4 & R5-P2-5: Commented SAVEPOINT RELEASE + COMMIT;BEGIN;ROLLBACK + async once rejection isolation
    // ------------------------------------------------------------------
    const seenR5 = [];
    let asyncOnceCalls = 0;
    let unhandledCount = 0;
    const onUnhandled = () => { unhandledCount += 1; };
    const asyncOnceThrow = async () => {
      asyncOnceCalls += 1;
      throw new Error('async once boom');
    };
    const obsR5 = (ev) => { seenR5.push(ev.type); };
    process.on('unhandledRejection', onUnhandled);
    hubBus.once('hub-event', asyncOnceThrow);
    hubBus.on('hub-event', obsR5);
    try {
      hub.db.exec('/* open */ SAVEPOINT sp_cmt_r5;');
      logEvent(hub.db, { eventType: 'r5.sp.commented', actor: 'test' });
      hub.db.exec('/* close unit */ RELEASE sp_cmt_r5;');

      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r5.multi.commit_abort', actor: 'test' });
      hub.db.exec('COMMIT; /* start next empty and abort */ BEGIN; ROLLBACK;');

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r5.sp.commented'").get().n, 1);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r5.multi.commit_abort'").get().n, 1);
      assert.equal(seenR5.filter((t) => t === 'r5.sp.commented').length, 1);
      assert.equal(seenR5.filter((t) => t === 'r5.multi.commit_abort').length, 1);
      assert.equal(asyncOnceCalls, 1);
      assert.equal(unhandledCount, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      hubBus.off('hub-event', asyncOnceThrow);
      hubBus.off('hub-event', obsR5);
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 6 Adversarial Remediations (8 Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-r6-');
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  const gitUser = ['-c', 'user.name=CollabBot', '-c', 'user.email=bot@local.test'];
  try {
    seedAgents(hub.db);
    execFileSync('git', ['init', '-b', 'main'], quiet);
    execFileSync('git', ['add', '.'], quiet);
    execFileSync('git', [...gitUser, 'commit', '-m', 'init'], quiet);

    // ------------------------------------------------------------------
    // 1. R6-P1-1: Same taskId retry must not release Dispatch #2's active room claim or overlapping mail lease
    // ------------------------------------------------------------------
    const r6RoomProj = path.join(tmp.ws, 'r6-room-proj');
    fs.mkdirSync(r6RoomProj, { recursive: true });
    await createCollabRoom(hub.db, {
      name: 'r6-room',
      projectDir: r6RoomProj,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const retryGate = saveExecutionBrake(hub.db, {
      name: 'r6 retry gate',
      kind: 'risk_gate',
      targetPattern: '*',
      actionTypes: ['task_dispatch'],
    });
    const failUpg = recordImprovementItem(hub.db, { title: 'R6 retry fail item', category: 'reliability' });

    let r1MailReleaseOk = false;
    let r1ReleaseCalls = 0;
    const retryBaseInput = {
      taskId: 'r6_same_id_retry',
      member: 'dsh',
      role: 'tester',
      projectDir: r6RoomProj,
      prompt: 'Same id retry check',
      reservePaths: ['shared-lock.mjs'],
      injectGuardrails: false,
    };
    let r1Apr = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...retryBaseInput, upgradeItemId: failUpg.item_id }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => { r1ReleaseCalls += 1; return { synced: r1MailReleaseOk }; },
      }),
      (e) => { r1Apr = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: r1Apr, decision: 'approve', decidedBy: 'ops' });
    hub.db.exec('CREATE TEMP TRIGGER r6_fail_p2_1 BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, "r6_p2_abort"); END;');
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...retryBaseInput, upgradeItemId: failUpg.item_id, approvalId: r1Apr }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => { r1ReleaseCalls += 1; return { synced: r1MailReleaseOk }; },
      }),
      /r6_p2_abort/,
    );
    hub.db.exec('DROP TRIGGER r6_fail_p2_1;');
    const r1ReleaseCallsAtFail = r1ReleaseCalls;

    // Dispatch #2 reuses the same taskId and succeeds while Dispatch #1's mail release is still pending
    let r2Apr = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, retryBaseInput, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => ({ synced: false }),
        callBaton: async () => ({ run_id: 'r6-run-retry-2' }),
      }),
      (e) => { r2Apr = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: r2Apr, decision: 'approve', decidedBy: 'ops' });
    const d2Task = await dispatchBackgroundTask(hub.db, { ...retryBaseInput, approvalId: r2Apr }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      releaseMailPaths: async () => ({ synced: false }),
      callBaton: async () => ({ run_id: 'r6-run-retry-2' }),
    });
    assert.equal(d2Task.state, 'running');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);

    // Enable Dispatch #1 mail release: reconcile must NOT release Dispatch #2's room claim OR fire overlapping mail release
    await new Promise((r) => setTimeout(r, 20));
    const r1CallsBeforeReconcile = r1ReleaseCalls;
    r1MailReleaseOk = true;
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);
    assert.equal(r1ReleaseCalls, r1CallsBeforeReconcile);

    // Clear running state -> Dispatch #1's stale mail cleanup now drains cleanly on reconcile
    hub.db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r6_same_id_retry'").run();
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(r1ReleaseCalls > r1CallsBeforeReconcile, true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_same_id_retry'").get().n, 0);

    // Clean up Dispatch #2's room claim & test non-overlapping paths retry releases Dispatch #1 immediately
    hub.db.exec("UPDATE room_claims SET status = 'released' WHERE status = 'active';");
    let diffMailOk = false;
    let diffReleaseCalls = 0;
    const diffBase = {
      taskId: 'r6_diff_path_retry',
      member: 'dsh',
      role: 'tester',
      projectDir: r6RoomProj,
      prompt: 'Diff path retry check',
      reservePaths: ['old-only.mjs'],
      injectGuardrails: false,
    };
    let diffApr1 = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, diffBase, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => ({ synced: false }),
      }),
      (e) => { diffApr1 = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: diffApr1, decision: 'approve', decidedBy: 'ops' });
    hub.db.exec('CREATE TEMP TRIGGER r6_fail_diff BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, "diff_p2_abort"); END;');
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...diffBase, approvalId: diffApr1 }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => { diffReleaseCalls += 1; return { synced: diffMailOk }; },
      }),
      /diff_p2_abort/,
    );
    hub.db.exec('DROP TRIGGER r6_fail_diff;');
    const diffCallsAtFail = diffReleaseCalls;
    let diffApr2 = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...diffBase, reservePaths: ['new-other.mjs'] }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        callBaton: async () => ({ run_id: 'r6-run-diff-2' }),
      }),
      (e) => { diffApr2 = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: diffApr2, decision: 'approve', decidedBy: 'ops' });
    const diffTask2 = await dispatchBackgroundTask(hub.db, { ...diffBase, reservePaths: ['new-other.mjs'], approvalId: diffApr2 }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      callBaton: async () => ({ run_id: 'r6-run-diff-2' }),
    });
    assert.equal(diffTask2.state, 'running');
    await new Promise((r) => setTimeout(r, 20));
    const diffCallsBeforeReconcile = diffReleaseCalls;
    diffMailOk = true;
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(diffReleaseCalls > diffCallsBeforeReconcile, true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_diff_path_retry'").get().n, 0);

    // ------------------------------------------------------------------
    // 2. R6-P2-2: Single-pass cleanup on mail conflict & durable persistence on cancel during lease
    // ------------------------------------------------------------------
    deleteExecutionBrake(hub.db, retryGate.brake_id);
    let confMailOk = false;
    let confReleaseCount = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'r6_conf_single',
        member: 'dsh',
        role: 'tester',
        projectDir: r6RoomProj,
        prompt: 'Conflict single cleanup check',
        reservePaths: ['conf.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 601 }], has_conflicts: true, conflicts: [{ holder: 'other' }] }),
        releaseMailPaths: async () => { confReleaseCount += 1; return { synced: confMailOk }; },
      }),
      /File reservation conflict/,
    );
    assert.equal(confReleaseCount, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_conf_single' AND kind = 'mail_lease'").get().n, 1);
    const recConf1 = reconcilePreSendDispatchRollbacks(hub.db);
    assert.equal(recConf1.pending.includes('r6_conf_single'), true);
    await new Promise((r) => setTimeout(r, 20));
    confMailOk = true;
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reconcilePreSendDispatchRollbacks(hub.db).pending.includes('r6_conf_single'), false);

    // Cancel during pre-send lease (!ownedAtPhase2) with unconfirmed mail release must persist cleanup
    let cancelMailOk = false;
    let releaseLeaseResolve;
    const reserveStarted = new Promise((res) => { releaseLeaseResolve = res; });
    let finishReserve;
    const reserveGate = new Promise((res) => { finishReserve = res; });
    const cancelPendingP = dispatchBackgroundTask(hub.db, {
      taskId: 'r6_cancel_lease',
      member: 'dsh',
      role: 'tester',
      projectDir: r6RoomProj,
      prompt: 'Cancel during pre-send lease',
      reservePaths: ['cancel-lease.mjs'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => {
        releaseLeaseResolve();
        await reserveGate;
        return { synced: true, has_conflicts: false };
      },
      releaseMailPaths: async () => ({ synced: cancelMailOk }),
      callBaton: async () => { throw new Error('must never call baton after cancel'); },
    });
    await reserveStarted;
    await cancelTask(hub.db, 'r6_cancel_lease', { reason: 'op cancel during lease', force: true });
    finishReserve();
    const cancelTaskOut = await cancelPendingP;
    assert.equal(cancelTaskOut.state, 'cancelled');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_cancel_lease' AND kind = 'mail_lease'").get().n, 1);
    assert.equal(reconcilePreSendDispatchRollbacks(hub.db).pending.includes('r6_cancel_lease'), true);
    await new Promise((r) => setTimeout(r, 20));
    cancelMailOk = true;
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reconcilePreSendDispatchRollbacks(hub.db).pending.includes('r6_cancel_lease'), false);

    // ------------------------------------------------------------------
    // 3. R6-P2-1: Closed & reopened file-backed DB recovers orphaned room claim from pre_send_lease_cleanups
    // ------------------------------------------------------------------
    const durableDbPath = path.join(tmp.root, 'r6-durable-lease.sqlite');
    const durProj = path.join(tmp.ws, 'r6-dur-proj');
    fs.mkdirSync(durProj, { recursive: true });
    const durDb1 = openHubDb(durableDbPath);
    try {
      seedAgents(durDb1);
      await createCollabRoom(durDb1, {
        name: 'r6-dur-room',
        projectDir: durProj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      durDb1.exec("CREATE TEMP TRIGGER r6_blk_room1 BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'blk_room'); END;");
      durDb1.exec("CREATE TEMP TRIGGER r6_fail_p2_dur BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, 'blk_phase2'); END;");
      await assert.rejects(
        () => dispatchBackgroundTask(durDb1, {
          taskId: 'r6_reopen_dur',
          member: 'dsh',
          role: 'tester',
          projectDir: durProj,
          prompt: 'Persist cleanup across DB reopen',
          reservePaths: ['dur.mjs'],
          injectGuardrails: false,
        }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
          releaseMailPaths: async () => ({ synced: true }),
        }),
        /blk_phase2/,
      );
      assert.equal(durDb1.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r6_reopen_dur'").get().n, 0);
      assert.equal(durDb1.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);
      assert.equal(durDb1.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r6_reopen_dur' AND kind = 'room_claim'").get().n, 1);
    } finally {
      durDb1.close();
    }
    const durDb2 = openHubDb(durableDbPath);
    try {
      const recReopened = reconcilePreSendDispatchRollbacks(durDb2);
      assert.equal(recReopened.pending.length, 0);
      assert.equal(recReopened.compensated.some((c) => c.task_id === 'r6_reopen_dur'), true);
      assert.equal(durDb2.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 0);
      assert.equal(durDb2.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);
    } finally {
      durDb2.close();
    }

    // ------------------------------------------------------------------
    // 4. R6-P2-5: Active dsh_send awaiting ACK stays dispatching on poll; dead crashed row becomes uncertain
    // ------------------------------------------------------------------
    let releaseDshSend;
    const dshSendStarted = new Promise((r) => {
      hub.db.prepare('SELECT 1').get();
      releaseDshSend = null;
    });
    void dshSendStarted;
    let notifySendStarted;
    const sendWait = new Promise((r) => { notifySendStarted = r; });
    let finishDshSend;
    const dshGate = new Promise((r) => { finishDshSend = r; });
    const dshInFlightP = dispatchBackgroundTask(hub.db, {
      taskId: 'r6_dsh_inflight',
      member: 'dsh',
      role: 'tester',
      projectDir: tmp.proj,
      prompt: 'Test in-flight dsh ACK wait',
      asyncRun: true,
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      callBaton: async (tool) => {
        if (tool === 'dsh_send') {
          notifySendStarted();
          await dshGate;
          return { run_id: 'r6-run-ack-1', session_id: 'r6-sess-1' };
        }
        return {};
      },
    });
    await sendWait;
    const duringAck = await pollBackgroundTask(hub.db, 'r6_dsh_inflight', { waitSec: 0 });
    assert.equal(duringAck.state, 'dispatching');
    finishDshSend();
    await dshInFlightP;
    await new Promise((r) => setTimeout(r, 20));
    const afterAck = hub.db.prepare("SELECT state, external_id FROM tasks WHERE task_id = 'r6_dsh_inflight'").get();
    assert.equal(afterAck.state, 'running');
    assert.equal(afterAck.external_id, 'r6-run-ack-1');
    void releaseDshSend;

    const crashNow = new Date().toISOString();
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('r6_dsh_dead', ?, 'dsh', 'tester', 'dsh-baton', 'crashed', 'crashed', 'dispatching', ?, ?)
    `).run(tmp.proj, crashNow, crashNow);
    const crashedPolled = await pollBackgroundTask(hub.db, 'r6_dsh_dead', { waitSec: 0 });
    assert.equal(crashedPolled.state, 'uncertain');
    assert.equal(crashedPolled.error_code, 'DSH_RECONCILE_REQUIRED');

    // ------------------------------------------------------------------
    // 5. R6-P1-2 & R6-P2-4: Trigger DDL END before ROLLBACK + partial batch COMMIT error delivery
    // ------------------------------------------------------------------
    hub.db.exec('CREATE TEMP TABLE r6_probe (v TEXT);');
    const seenR6 = [];
    const obsR6 = (ev) => { seenR6.push(ev.type); };
    hubBus.on('hub-event', obsR6);
    try {
      // R6-P1-2: trigger DDL inside TX followed by ROLLBACK must deliver 0
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r6.trig.rb1', actor: 'test' });
      hub.db.exec('CREATE TEMP TRIGGER r6_t1 AFTER INSERT ON r6_probe BEGIN SELECT 1; END; ROLLBACK;');
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r6.trig.rb1'").get().n, 0);
      assert.equal(seenR6.filter((t) => t === 'r6.trig.rb1').length, 0);

      // R6-P1-2 variant: CASE/END & string 'END'/'BEGIN' inside trigger + ROLLBACK -> 0; COMMIT -> 1
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r6.trig.rb2', actor: 'test' });
      hub.db.exec("CREATE TEMP TRIGGER r6_t2 AFTER INSERT ON r6_probe WHEN (CASE WHEN 1 THEN 1 ELSE 0 END) BEGIN SELECT CASE WHEN 1 THEN 'END' ELSE 'BEGIN' END; END; ROLLBACK;");
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r6.trig.rb2'").get().n, 0);
      assert.equal(seenR6.filter((t) => t === 'r6.trig.rb2').length, 0);

      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r6.trig.commit', actor: 'test' });
      hub.db.exec('CREATE TEMP TRIGGER r6_t3 AFTER INSERT ON r6_probe BEGIN SELECT 1; END; COMMIT;');
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r6.trig.commit'").get().n, 1);
      assert.equal(seenR6.filter((t) => t === 'r6.trig.commit').length, 1);

      // R6-P2-4: COMMIT; SELECT * FROM missing_table; delivers persisted event; ROLLBACK; SELECT * ... delivers 0
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r6.partial.commit', actor: 'test' });
      assert.throws(() => hub.db.exec('COMMIT; SELECT * FROM r6_missing_table;'));
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r6.partial.commit'").get().n, 1);
      assert.equal(seenR6.filter((t) => t === 'r6.partial.commit').length, 1);

      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r6.partial.rollback', actor: 'test' });
      assert.throws(() => hub.db.exec('ROLLBACK; SELECT * FROM r6_missing_table;'));
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r6.partial.rollback'").get().n, 0);
      assert.equal(seenR6.filter((t) => t === 'r6.partial.rollback').length, 0);
    } finally {
      hubBus.off('hub-event', obsR6);
    }

    // ------------------------------------------------------------------
    // 6. R6-P1-3: reconcileWorktreeMerge atomic upgrade rollback & missing receipt/upgrade backfill
    // ------------------------------------------------------------------
    const wtR6Rec = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r6_rec', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR6Rec.worktree_path, 'R6_REC.md'), 'r6 rec\n');
    execFileSync('git', ['add', 'R6_REC.md'], { cwd: wtR6Rec.worktree_path, stdio: 'ignore' });
    execFileSync('git', [...gitUser, 'commit', '-m', 'r6 rec commit'], { cwd: wtR6Rec.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r6_rec' });
    const wtR6Sha = hub.db.prepare("SELECT reviewed_head_sha FROM worktrees WHERE task_id = 'wt_r6_rec'").get().reviewed_head_sha;
    const wtR6Upg = recordImprovementItem(hub.db, {
      title: 'R6 worktree atomic upgrade',
      category: 'reliability',
      project: 'sample-service',
    });
    hub.db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ? WHERE item_id = ?")
      .run('wt_r6_rec', wtR6Upg.item_id);
    execFileSync('git', ['merge', '--no-ff', wtR6Sha, '-m', 'merge r6 rec'], quiet);

    // (a) Upgrade trigger throws -> TX rolls back worktrees.state (must NOT stick in 'merged')
    hub.db.exec("CREATE TEMP TRIGGER r6_fail_upgrade BEFORE UPDATE OF status ON improvement_items BEGIN SELECT RAISE(ABORT, 'upgrade failed'); END;");
    assert.throws(
      () => reconcileWorktreeMerge(hub.db, { taskId: 'wt_r6_rec' }),
      /upgrade failed/,
    );
    assert.notEqual(hub.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt_r6_rec'").get().state, 'merged');
    hub.db.exec('DROP TRIGGER r6_fail_upgrade;');

    // (b) Receipt trigger fails on first successful TX -> receipt_id null, retry backfills exact 1 receipt + idempotent repeat
    hub.db.exec("CREATE TEMP TRIGGER r6_reject_rcp BEFORE INSERT ON evidence_receipts BEGIN SELECT RAISE(ABORT, 'rcp blocked'); END;");
    const firstRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r6_rec' });
    assert.equal(firstRec.worktree_state, 'merged');
    assert.equal(firstRec.receipt_id, null);
    assert.deepEqual(firstRec.applied_upgrades, [wtR6Upg.item_id]);
    assert.equal(hub.db.prepare("SELECT status FROM improvement_items WHERE item_id = ?").get(wtR6Upg.item_id).status, 'applied');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'").get().n, 0);
    hub.db.exec('DROP TRIGGER r6_reject_rcp;');

    const backfillRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r6_rec' });
    assert.ok(backfillRec.receipt_id);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'").get().n, 1);

    const noopRepeatRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r6_rec' });
    assert.equal(noopRepeatRec.receipt_id, backfillRec.receipt_id);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r6_rec'").get().n, 1);

    // (c) Already-'merged' row with lingering unapplied upgrade -> reconcile applies it cleanly
    const wtR6Upg2 = recordImprovementItem(hub.db, { title: 'R6 lingering upgrade', category: 'reliability' });
    hub.db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = ? WHERE item_id = ?")
      .run('wt_r6_rec', wtR6Upg2.item_id);
    const healRec = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r6_rec', cleanup: true });
    assert.deepEqual(healRec.applied_upgrades, [wtR6Upg2.item_id]);
    assert.equal(healRec.worktree_state, 'cleaned');
    assert.equal(hub.db.prepare("SELECT status FROM improvement_items WHERE item_id = ?").get(wtR6Upg2.item_id).status, 'applied');

    // ------------------------------------------------------------------
    // 7. R6-P2-3: Legacy Unicode asset_key upgrades in-place preserving original asset_id & edges
    // ------------------------------------------------------------------
    const legNow = new Date().toISOString();
    hub.db.prepare(`
      INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
      VALUES ('ast_legacy_eq1', 'Équipe', 'équipe::module::main.mjs', 'module', 'main-old', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
    `).run(legNow, legNow);
    const otherAsset = upsertAsset(hub.db, { project: 'Équipe', kind: 'module', name: 'dep', refPath: 'dep.mjs' });
    linkAssets(hub.db, { fromAssetId: 'ast_legacy_eq1', toAssetId: otherAsset.asset_id, relation: 'depends_on' });

    const upgEq = upsertAsset(hub.db, { project: 'Équipe', kind: 'module', name: 'main-new', refPath: 'main.mjs' });
    assert.equal(upgEq.asset_id, 'ast_legacy_eq1');
    assert.equal(upgEq.asset_key, 'Équipe::module::main.mjs');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM asset_nodes WHERE project = 'Équipe' AND ref_path = 'main.mjs'").get().n, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM asset_edges WHERE from_asset_id = 'ast_legacy_eq1'").get().n, 1);

    // Distinct lowercase project 'équipe' must still get its own separate asset_id without colliding
    const lowerEq = upsertAsset(hub.db, { project: 'équipe', kind: 'module', name: 'main-lower', refPath: 'main.mjs' });
    assert.notEqual(lowerEq.asset_id, 'ast_legacy_eq1');
    assert.equal(lowerEq.asset_key, 'équipe::module::main.mjs');
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 7/8 Adversarial Remediations (9 Fixes)', async () => {
  const hub = makeHub();
  const tmp = makeTempWorkspace('collabhub-r78-');
  const quiet = { cwd: tmp.proj, stdio: 'ignore' };
  const gitUser = ['-c', 'user.name=CollabBot', '-c', 'user.email=bot@local.test'];
  try {
    seedAgents(hub.db);
    execFileSync('git', ['init', '-b', 'main'], quiet);
    execFileSync('git', ['add', '.'], quiet);
    execFileSync('git', [...gitUser, 'commit', '-m', 'init'], quiet);

    // ------------------------------------------------------------------
    // 1. R7-P1-1: Reused room_claims.claim_id across retry with updated generation note cannot be released by old cleanup
    // ------------------------------------------------------------------
    const r7RoomProj = path.join(tmp.ws, 'r7-room-proj');
    fs.mkdirSync(r7RoomProj, { recursive: true });
    await createCollabRoom(hub.db, {
      name: 'r7-room',
      projectDir: r7RoomProj,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r7Gate = saveExecutionBrake(hub.db, { name: 'r7 gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const r7Item = recordImprovementItem(hub.db, { title: 'R7 item', category: 'reliability' });
    const r7RoomInput = {
      taskId: 'r7_reused_claim',
      member: 'dsh',
      role: 'tester',
      projectDir: r7RoomProj,
      prompt: 'Reused claim_id check',
      reservePaths: ['shared-claim.mjs'],
      injectGuardrails: false,
      upgradeItemId: r7Item.item_id,
    };
    let r7Apr = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, r7RoomInput, { workspaceRoot: tmp.ws }),
      (e) => { r7Apr = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: r7Apr, decision: 'approve', decidedBy: 'ops' });

    hub.db.exec("CREATE TEMP TRIGGER r7_fail_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'room rel transient'); END;");
    hub.db.exec("CREATE TEMP TRIGGER r7_fail_p2 BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'p2 abort'); END;");
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...r7RoomInput, approvalId: r7Apr }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => ({ synced: true }),
      }),
      /p2 abort/,
    );
    hub.db.exec('DROP TRIGGER r7_fail_p2;');
    const firstClaimId = hub.db.prepare("SELECT claim_id FROM room_claims WHERE status = 'active'").get().claim_id;

    // Dispatch #2 reuses exact taskId, member, scope, and path -> claimRoomPath reuses firstClaimId with new #tok2 notes
    const r7Retry = await dispatchBackgroundTask(hub.db, { ...r7RoomInput, approvalId: r7Apr }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      callBaton: async () => ({ run_id: 'r7-run-claim-ok' }),
    });
    assert.equal(r7Retry.state, 'running');
    assert.equal(hub.db.prepare("SELECT claim_id FROM room_claims WHERE status = 'active'").get().claim_id, firstClaimId);

    // Unblock room release trigger & run reconcile: must NOT release Dispatch #2's active lease, and must drop stale cleanup row
    hub.db.exec('DROP TRIGGER r7_fail_room;');
    reconcilePreSendDispatchRollbacks(hub.db);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r7_reused_claim' AND kind = 'room_claim'").get().n, 0);
    hub.db.exec("UPDATE tasks SET state = 'completed' WHERE task_id = 'r7_reused_claim'; UPDATE room_claims SET status = 'released' WHERE status = 'active';");

    // ------------------------------------------------------------------
    // 2. R7-P1-2: Mail async release vs re-reserve serialization & reservationIds support
    // ------------------------------------------------------------------
    // (a) Codex exec-366d2009: Dispatch #1 failed mail release -> Dispatch #2 retry does NOT start delayed stale release
    let heldGen = 0;
    let relCount = 0;
    let releaseDelayFinish;
    const mailProj = path.join(tmp.ws, 'r7-mail-proj');
    fs.mkdirSync(mailProj, { recursive: true });
    const mailInput = {
      taskId: 'r7_mail_race',
      member: 'dsh',
      role: 'tester',
      projectDir: mailProj,
      prompt: 'Mail async race check',
      reservePaths: ['race.mjs'],
      injectGuardrails: false,
      upgradeItemId: r7Item.item_id,
    };
    let mailApr = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, mailInput, { workspaceRoot: tmp.ws }),
      (e) => { mailApr = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: mailApr, decision: 'approve', decidedBy: 'ops' });

    const mailDeps = {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => { heldGen += 1; return { synced: true, has_conflicts: false }; },
      releaseMailPaths: async () => {
        relCount += 1;
        if (relCount === 1) return { synced: false };
        await new Promise((r) => { releaseDelayFinish = r; });
        heldGen = 0;
        return { synced: true };
      },
      callBaton: async () => ({ run_id: 'r7-run-mail-ok' }),
    };
    hub.db.exec("CREATE TEMP TRIGGER r7_fail_p2_mail BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'mail p2 abort'); END;");
    await assert.rejects(() => dispatchBackgroundTask(hub.db, { ...mailInput, approvalId: mailApr }, mailDeps), /mail p2 abort/);
    hub.db.exec('DROP TRIGGER r7_fail_p2_mail;');

    const mailOk = await dispatchBackgroundTask(hub.db, { ...mailInput, approvalId: mailApr }, mailDeps);
    assert.equal(mailOk.state, 'running');
    assert.equal(heldGen, 2);
    assert.equal(typeof releaseDelayFinish, 'undefined');

    // Clear running state, start external delayed reconcile while Dispatch #2b enters -> Dispatch #2b awaits in-flight release first!
    hub.db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r7_mail_race'").run();
    deleteExecutionBrake(hub.db, r7Gate.brake_id);
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(typeof releaseDelayFinish, 'function');

    const concurrentRetryP = dispatchBackgroundTask(hub.db, {
      taskId: 'r7_mail_race_2',
      member: 'dsh',
      role: 'tester',
      projectDir: mailProj,
      prompt: 'Must wait for in-flight release before reserving',
      reservePaths: ['race.mjs'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => {
        heldGen = 99;
        return { synced: true, has_conflicts: false };
      },
      callBaton: async () => ({ run_id: 'r7-run-mail-99' }),
    });
    await new Promise((r) => setTimeout(r, 20));
    // Still awaiting delayed release of gen 1 before reserving gen 99
    assert.notEqual(heldGen, 99);
    releaseDelayFinish();
    const retryAfterInFlight = await concurrentRetryP;
    assert.equal(retryAfterInFlight.state, 'running');
    assert.equal(heldGen, 99);

    // (b) releaseMailPaths uses file_reservation_ids when reservationIds supplied
    const origFetch = globalThis.fetch;
    const rpcBodies = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      rpcBodies.push(body);
      if (body.params?.name === 'ensure_project') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { slug: 'proj-r7' } } }), { status: 200 });
      }
      if (body.params?.name === 'register_agent') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { name: 'SilverWolf' } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { released: 2 } } }), { status: 200 });
    };
    try {
      const idRelRes = await releaseMailPaths({ projectDir: path.join(tmp.ws, 'r7-id-rel'), member: 'dsh', paths: ['a.mjs'], reservationIds: [101, 102] });
      assert.equal(idRelRes.synced, true);
      const relCall = rpcBodies.find((b) => b.params?.name === 'release_file_reservations');
      assert.deepEqual(relCall.params.arguments.file_reservation_ids, [101, 102]);
      assert.equal(relCall.params.arguments.paths, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }

    // ------------------------------------------------------------------
    // 3. R7-P1-3 & R7-P2-3: Timing-less CREATE TEMP TRIGGER + SAVEPOINT, and COMMIT; BEGIN; SELECT * FROM missing;
    // ------------------------------------------------------------------
    hub.db.exec('CREATE TEMP TABLE r7_probe (n);');
    const seenR7 = [];
    const obsR7 = (ev) => { seenR7.push(ev.type); };
    hubBus.on('hub-event', obsR7);
    try {
      // R7-P1-3: timing-less trigger + SAVEPOINT inside TX must deliver 0 before & after ROLLBACK
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r7.notiming.ddl', actor: 'test' });
      hub.db.exec('CREATE TEMP TRIGGER r7_tr INSERT ON r7_probe BEGIN SELECT 1; END; SAVEPOINT r7_sp_after;');
      assert.equal(hub.db.isTransaction, true);
      assert.equal(seenR7.includes('r7.notiming.ddl'), false);
      hub.db.exec('ROLLBACK;');
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r7.notiming.ddl'").get().n, 0);
      assert.equal(seenR7.includes('r7.notiming.ddl'), false);

      // R7-P2-3: COMMIT; BEGIN; SELECT * FROM missing; -> ROLLBACK TX2 still delivers TX1 committed event!
      hub.db.exec('BEGIN;');
      logEvent(hub.db, { eventType: 'r7.partial.open_tx2', actor: 'test' });
      assert.throws(() => hub.db.exec('COMMIT; BEGIN; SELECT * FROM r7_missing_tbl;'));
      assert.equal(hub.db.isTransaction, true);
      hub.db.exec('ROLLBACK;');
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r7.partial.open_tx2'").get().n, 1);
      assert.equal(seenR7.filter((t) => t === 'r7.partial.open_tx2').length, 1);
    } finally {
      hubBus.off('hub-event', obsR7);
    }

    // ------------------------------------------------------------------
    // 4. R7-P1-4 & R7-P1-5: Defer cleanup if receipt missing & ignore pre-merge exit_code=1 receipt
    // ------------------------------------------------------------------
    const wtR7 = createWorktree(hub.db, { repoDir: tmp.proj, taskId: 'wt_r7_rcp', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR7.worktree_path, 'R7.md'), 'r7 proof\n');
    execFileSync('git', ['add', 'R7.md'], { cwd: wtR7.worktree_path, stdio: 'ignore' });
    execFileSync('git', [...gitUser, 'commit', '-m', 'r7 commit'], { cwd: wtR7.worktree_path, stdio: 'ignore' });
    reviewWorktree(hub.db, { taskId: 'wt_r7_rcp' });
    const wtR7Sha = hub.db.prepare("SELECT reviewed_head_sha FROM worktrees WHERE task_id = 'wt_r7_rcp'").get().reviewed_head_sha;

    // R7-P1-5: seed a pre-merge failed check receipt (exit_code = 1) with exact same command_or_ref
    const failedPreMergeRcp = recordEvidenceReceipt(hub.db, {
      project: path.basename(tmp.proj),
      taskId: 'wt_r7_rcp',
      kind: 'git_diff',
      actor: 'test',
      summary: 'Pre-merge ancestry check (not merged yet)',
      commandOrRef: `git merge-base --is-ancestor ${wtR7Sha} refs/heads/main`,
      exitCode: 1,
      payloadText: 'not yet merged',
    });

    execFileSync('git', ['merge', '--no-ff', wtR7Sha, '-m', 'merge r7 commit'], quiet);

    // R7-P1-4: block new receipt insert with cleanup: true -> cleanup must defer (state remains 'merged')
    hub.db.exec("CREATE TEMP TRIGGER r7_blk_rcp BEFORE INSERT ON evidence_receipts BEGIN SELECT RAISE(ABORT, 'rcp temp fail'); END;");
    const deferredClean = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r7_rcp', cleanup: true });
    assert.equal(deferredClean.worktree_state, 'merged');
    assert.equal(deferredClean.cleaned, false);
    assert.equal(deferredClean.receipt_id, null);
    assert.equal(hub.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt_r7_rcp'").get().state, 'merged');
    hub.db.exec('DROP TRIGGER r7_blk_rcp;');

    // Retry with unblocked DB: records NEW exit_code=0 receipt (ignoring failedPreMergeRcp) AND finishes cleanup
    const finishedClean = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r7_rcp', cleanup: true });
    assert.equal(finishedClean.worktree_state, 'cleaned');
    assert.equal(finishedClean.cleaned, true);
    assert.ok(finishedClean.receipt_id);
    assert.notEqual(finishedClean.receipt_id, failedPreMergeRcp.receipt_id);
    assert.equal(hub.db.prepare("SELECT exit_code FROM evidence_receipts WHERE receipt_id = ?").get(finishedClean.receipt_id).exit_code, 0);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r7_rcp'").get().n, 2);

    // ------------------------------------------------------------------
    // 5. R7-P2-1: Codex exec-12bb7880 single-TX delete + pre_send_lease_cleanups persistence under write lock
    // ------------------------------------------------------------------
    const r7LockDbPath = path.join(tmp.root, 'r7-single-tx.sqlite');
    const r7LockProj = path.join(tmp.ws, 'r7-lock-proj');
    fs.mkdirSync(r7LockProj, { recursive: true });
    const lockWriter = new DatabaseSync(r7LockDbPath);
    let lockDb1 = openHubDb(r7LockDbPath);
    let armLock = false;
    let writerLocked = false;
    try {
      lockDb1.exec('PRAGMA busy_timeout = 15;');
      const origExec1 = lockDb1.exec.bind(lockDb1);
      lockDb1.exec = (sql) => {
        const out = origExec1(sql);
        if (armLock && !writerLocked && /^COMMIT/i.test(String(sql)) && lockDb1.prepare('SELECT COUNT(*) AS n FROM tasks').get().n === 0) {
          lockWriter.exec('BEGIN IMMEDIATE;');
          writerLocked = true;
        }
        return out;
      };
      seedAgents(lockDb1);
      await createCollabRoom(lockDb1, {
        name: 'r7-lock-room',
        projectDir: r7LockProj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      lockDb1.exec("CREATE TEMP TRIGGER r7_lk_room BEFORE UPDATE OF status ON room_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'blk_room'); END;");
      lockDb1.exec("CREATE TEMP TRIGGER r7_lk_p2 BEFORE UPDATE OF meta_json ON tasks BEGIN SELECT RAISE(ABORT, 'blk_p2'); END;");
      await assert.rejects(
        () => dispatchBackgroundTask(lockDb1, {
          taskId: 'r7_atomic_cleanup',
          member: 'dsh',
          role: 'tester',
          projectDir: r7LockProj,
          prompt: 'Single TX task delete + durable cleanup',
          reservePaths: ['atomic.mjs'],
          injectGuardrails: false,
        }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
          releaseMailPaths: async () => { armLock = true; return { synced: false }; },
        }),
        /blk_p2/,
      );
      assert.equal(writerLocked, true);
      assert.equal(lockDb1.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r7_atomic_cleanup'").get().n, 0);
      assert.equal(lockDb1.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r7_atomic_cleanup' AND kind = 'room_claim'").get().n, 1);
    } finally {
      lockDb1.close();
      if (writerLocked) lockWriter.exec('ROLLBACK;');
      lockWriter.close();
    }
    const lockDb2 = openHubDb(r7LockDbPath);
    try {
      const recAfterLock = reconcilePreSendDispatchRollbacks(lockDb2);
      assert.equal(recAfterLock.compensated.some((c) => c.task_id === 'r7_atomic_cleanup'), true);
      assert.equal(lockDb2.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 0);
    } finally {
      lockDb2.close();
    }

    // ------------------------------------------------------------------
    // 6. R7-P2-2: Real legacy sha256 asset_id kept for 'Équipe/main.mjs' & no PK collision on 'équipe/main.mjs'
    // ------------------------------------------------------------------
    const eqKeyLegacy = 'équipe::module::main.mjs';
    const realOldId = `ast_${createHash('sha256').update(eqKeyLegacy).digest('hex').slice(0, 12)}`;
    const nowIsoEq = new Date().toISOString();
    hub.db.prepare(`
      INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
      VALUES (?, 'Équipe', ?, 'module', 'main.mjs', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
    `).run(realOldId, eqKeyLegacy, nowIsoEq, nowIsoEq);
    const eqMigrated = upsertAsset(hub.db, { project: 'Équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
    assert.equal(eqMigrated.asset_id, realOldId);
    assert.equal(eqMigrated.asset_key, 'Équipe::module::main.mjs');

    const lowerCollisionFree1 = upsertAsset(hub.db, { project: 'équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
    const lowerCollisionFree2 = upsertAsset(hub.db, { project: 'équipe', kind: 'module', name: 'main-v2.mjs', refPath: 'main.mjs' });
    assert.notEqual(lowerCollisionFree1.asset_id, realOldId);
    assert.equal(lowerCollisionFree1.asset_id, lowerCollisionFree2.asset_id);
    assert.equal(lowerCollisionFree1.asset_key, eqKeyLegacy);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM asset_nodes WHERE ref_path = 'main.mjs' AND project IN ('Équipe', 'équipe')").get().n, 2);

    // ------------------------------------------------------------------
    // 7. R7-P2-4: approval.consumed listener & cross-process poller see dispatching during live ACK wait, dead PID -> uncertain
    // ------------------------------------------------------------------
    const r7AckGate = saveExecutionBrake(hub.db, { name: 'r7 ack gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const ackInput = {
      taskId: 'r7_ack_listener',
      member: 'dsh',
      role: 'tester',
      projectDir: tmp.proj,
      prompt: 'Listener ACK wait visibility check',
      injectGuardrails: false,
    };
    let ackAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, ackInput, { workspaceRoot: tmp.ws }),
      (e) => { ackAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: ackAprId, decision: 'approve', decidedBy: 'ops' });

    let duringCommitPollP = null;
    const onConsumed = (ev) => {
      if (ev.type === 'approval.consumed') {
        hubBus.off('hub-event', onConsumed);
        duringCommitPollP = pollBackgroundTask(hub.db, 'r7_ack_listener', { waitSec: 0 });
      }
    };
    hubBus.on('hub-event', onConsumed);
    const ackTask = await dispatchBackgroundTask(hub.db, { ...ackInput, approvalId: ackAprId }, {
      workspaceRoot: tmp.ws,
      callBaton: async () => ({ run_id: 'r7-run-listener-ok' }),
    });
    hubBus.off('hub-event', onConsumed);
    const duringCommitSnap = await duringCommitPollP;
    assert.equal(duringCommitSnap.state, 'dispatching');
    assert.equal(ackTask.state, 'running');
    deleteExecutionBrake(hub.db, r7AckGate.brake_id);

    // Cross-process poll while send_owner_pid is alive -> stays dispatching; once process exits -> uncertain / DSH_RECONCILE_REQUIRED
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const xpNow = new Date().toISOString();
      hub.db.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, owner_pid, meta_json, created_at, updated_at)
        VALUES ('r7_xp_inflight', ?, 'dsh', 'tester', 'dsh-baton', 'xp', 'xp', 'dispatching', 'xp-tok-1', ?, ?, ?, ?)
      `).run(tmp.proj, liveChild.pid, JSON.stringify({ send_in_flight: true, send_owner_pid: liveChild.pid }), xpNow, xpNow);
      const livePolled = await pollBackgroundTask(hub.db, 'r7_xp_inflight', { waitSec: 0 });
      assert.equal(livePolled.state, 'dispatching');

      liveChild.kill();
      await new Promise((r) => liveChild.once('exit', r));
      const deadPolled = await pollBackgroundTask(hub.db, 'r7_xp_inflight', { waitSec: 0 });
      assert.equal(deadPolled.state, 'uncertain');
      assert.equal(deadPolled.error_code, 'DSH_RECONCILE_REQUIRED');
    } finally {
      try { liveChild.kill(); } catch {}
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 8/9 Adversarial Remediations (10 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r8-');
  const hub = makeHub();
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    seedAgents(hub.db);

    // ------------------------------------------------------------------
    // 1. R8-P1-1: cancelTask only releases room_claim rows belonging to that task's dispatch generation
    // ------------------------------------------------------------------
    const r8RoomProj = path.join(tmp.ws, 'r8-room-proj');
    fs.mkdirSync(r8RoomProj, { recursive: true });
    await createCollabRoom(hub.db, {
      name: 'r8-room',
      projectDir: r8RoomProj,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r8Send = (id) => dispatchBackgroundTask(hub.db, {
      taskId: id,
      batchId: 'r8_room_batch',
      member: 'dsh',
      role: 'tester',
      projectDir: r8RoomProj,
      prompt: `Room lease check ${id}`,
      reservePaths: ['notes.md'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      releaseMailPaths: async () => ({ synced: true }),
      callBaton: async (tool) => (tool === 'dsh_cancel' ? { ok: true } : { run_id: `run-${id}` }),
    });
    const taskA = await r8Send('r8_room_a');
    const taskB = await r8Send('r8_room_b');
    assert.equal(taskA.meta.room_claims[0].claim_id, taskB.meta.room_claims[0].claim_id);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);

    await cancelTask(hub.db, taskA.task_id, { reason: 'done A', force: true }, { callBaton: async () => ({ ok: true }) });
    assert.equal(hub.db.prepare("SELECT state FROM tasks WHERE task_id = 'r8_room_b'").get().state, 'running');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 1);

    await cancelTask(hub.db, taskB.task_id, { reason: 'done B', force: true }, { callBaton: async () => ({ ok: true }) });
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM room_claims WHERE status = 'active'").get().n, 0);

    // ------------------------------------------------------------------
    // 2. R8-P1-2: Cross-process path-only mail cleanup fails closed while live PID is releasing
    // ------------------------------------------------------------------
    const r8RaceDbPath = path.join(tmp.root, 'r8-xp-mail.sqlite');
    const r8MailProj = path.join(tmp.ws, 'r8-xp-mail-proj');
    fs.mkdirSync(r8MailProj, { recursive: true });
    const raceDb = openHubDb(r8RaceDbPath);
    let finishOldMailRelease;
    try {
      raceDb.exec('CREATE TABLE r8_mail_state (gen INTEGER); INSERT INTO r8_mail_state VALUES (1);');
      seedAgents(raceDb);
      const itemRace = recordImprovementItem(raceDb, { title: 'R8 cross-process mail gate', category: 'reliability' });
      saveExecutionBrake(raceDb, { name: 'r8_xp_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
      const raceInput = {
        taskId: 'r8_xp_mail',
        member: 'dsh',
        role: 'tester',
        projectDir: r8MailProj,
        prompt: 'Cross-process path-only release vs retry',
        reservePaths: ['notes.md'],
        injectGuardrails: false,
        upgradeItemId: itemRace.item_id,
      };
      let raceAprId = null;
      await assert.rejects(
        () => dispatchBackgroundTask(raceDb, raceInput, { workspaceRoot: tmp.ws }),
        (e) => { raceAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
      );
      decideApprovalRequest(raceDb, { approvalId: raceAprId, decision: 'approve', decidedBy: 'ops' });

      raceDb.exec("CREATE TEMP TRIGGER r8_fail_p2_xp BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'r8 p2 abort'); END;");
      let relCall = 0;
      await assert.rejects(
        () => dispatchBackgroundTask(raceDb, { ...raceInput, approvalId: raceAprId }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
          releaseMailPaths: async () => {
            relCall += 1;
            if (relCall === 1) return { synced: false };
            await new Promise((res) => { finishOldMailRelease = res; });
            raceDb.exec('UPDATE r8_mail_state SET gen = 0;');
            return { synced: true };
          },
          callBaton: async () => ({ run_id: 'should-not-run' }),
        }),
        /r8 p2 abort/,
      );
      raceDb.exec('DROP TRIGGER r8_fail_p2_xp;');

      reconcilePreSendDispatchRollbacks(raceDb);
      await new Promise((r) => setImmediate(r));
      assert.equal(typeof finishOldMailRelease, 'function');

      const childCode = [
        "import { openHubDb } from './src/db.mjs';",
        "import { dispatchBackgroundTask } from './src/executors.mjs';",
        'const db = openHubDb(process.env.FIX_DB);',
        'const inp = JSON.parse(process.env.FIX_INPUT);',
        'try {',
        "  const out = await dispatchBackgroundTask(db, inp, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => { db.exec('UPDATE r8_mail_state SET gen = 2;'); return { synced: true, has_conflicts: false }; }, releaseMailPaths: async () => ({ synced: false }), callBaton: async () => ({ run_id: 'child-ok' }) });",
        "  console.log('OK:' + out.state);",
        '} catch (e) {',
        "  console.log('ERR:' + (e.code || e.message));",
        '} finally { db.close(); }',
      ].join(' ');
      const blockedRun = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          COLLAB_HUB_APP_ROOT: tmp.root,
          COLLAB_HUB_DB_PATH: r8RaceDbPath,
          FIX_DB: r8RaceDbPath,
          FIX_WS: tmp.ws,
          FIX_INPUT: JSON.stringify({ ...raceInput, approvalId: raceAprId }),
        },
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      });
      assert.equal(blockedRun.status, 0, blockedRun.stderr);
      assert.equal(blockedRun.stdout.trim(), 'ERR:MAIL_LEASE_RELEASE_IN_FLIGHT');
      assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 1);
      assert.equal(raceDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(raceAprId).status, 'approved');
      assert.equal(raceDb.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);

      finishOldMailRelease();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 0);
      assert.equal(raceDb.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);

      const unblockedRun = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          COLLAB_HUB_APP_ROOT: tmp.root,
          COLLAB_HUB_DB_PATH: r8RaceDbPath,
          FIX_DB: r8RaceDbPath,
          FIX_WS: tmp.ws,
          FIX_INPUT: JSON.stringify({ ...raceInput, approvalId: raceAprId }),
        },
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      });
      assert.equal(unblockedRun.status, 0, unblockedRun.stderr);
      assert.equal(unblockedRun.stdout.trim(), 'OK:running');
      assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 2);
    } finally {
      if (finishOldMailRelease) finishOldMailRelease();
      raceDb.close();
    }

    // ------------------------------------------------------------------
    // 3. R8-P1-3: Dashboard DB relay skips polling while write DB has an open transaction
    // ------------------------------------------------------------------
    const relayDb = openHubDb(':memory:');
    const dash = createDashboardServer(relayDb, { port: 0 });
    let relaySeen = 0;
    const onRelayEv = (ev) => {
      if (ev.type === 'r8.relay.rb' || ev.type === 'r8.relay.ok') relaySeen += 1;
    };
    hubBus.on('hub-event', onRelayEv);
    try {
      relayDb.exec('BEGIN;');
      logEvent(relayDb, { eventType: 'r8.relay.rb', actor: 'test', payload: { n: 1 } });
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(relayDb.isTransaction, true);
      assert.equal(relaySeen, 0);
      relayDb.exec('ROLLBACK;');
      assert.equal(relayDb.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r8.relay.rb'").get().n, 0);
      assert.equal(relaySeen, 0);

      logEvent(relayDb, { eventType: 'r8.relay.ok', actor: 'test', payload: { n: 2 } });
      assert.equal(relaySeen, 1);
    } finally {
      hubBus.off('hub-event', onRelayEv);
      await dash.shutdown({ drainMs: 10 });
      relayDb.close();
    }

    // ------------------------------------------------------------------
    // 4. R8-P1-4: Reverse Unicode migration (lowercase 'équipe' scanned before uppercase 'Équipe')
    // ------------------------------------------------------------------
    const r8Now = new Date().toISOString();
    hub.db.prepare(`
      INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
      VALUES ('ast_legacy_eq_rev', 'Équipe', 'équipe::module::main.mjs', 'module', 'main.mjs', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
    `).run(r8Now, r8Now);

    const lowUpsert = upsertAsset(hub.db, { project: 'équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
    assert.equal(lowUpsert.project, 'équipe');
    assert.notEqual(lowUpsert.asset_id, 'ast_legacy_eq_rev');

    const upUpsert = upsertAsset(hub.db, { project: 'Équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
    assert.equal(upUpsert.project, 'Équipe');
    assert.equal(upUpsert.asset_id, 'ast_legacy_eq_rev');
    assert.equal(listAssets(hub.db, { project: 'équipe' }).assets.length, 1);
    assert.equal(listAssets(hub.db, { project: 'Équipe' }).assets.length, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM asset_nodes WHERE ref_path = 'main.mjs'").get().n, 2);

    // ------------------------------------------------------------------
    // 5 & 10. R8-P1-5 & R8-P2-5: Poll-before-reconcile & dead-child durable mail_lease cleanup
    // ------------------------------------------------------------------
    const runDeadPreSendChild = (dbPath, taskId, projDir) => {
      const dbInit = openHubDb(dbPath);
      let aprId = null;
      try {
        dbInit.exec('CREATE TABLE IF NOT EXISTS r8_child_mail (held INTEGER); DELETE FROM r8_child_mail; INSERT INTO r8_child_mail VALUES (0);');
        seedAgents(dbInit);
        saveExecutionBrake(dbInit, { name: `gate_${taskId}`, kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
        const childInp = {
          taskId,
          member: 'dsh',
          role: 'tester',
          projectDir: projDir,
          prompt: `Child exit inside reserveMailPaths (${taskId})`,
          reservePaths: ['notes.md'],
          injectGuardrails: false,
        };
        const p = dispatchBackgroundTask(dbInit, childInp, { workspaceRoot: tmp.ws });
        return p.catch((e) => {
          assert.equal(e.code, 'APPROVAL_REQUIRED');
          aprId = e.approval.approval_id;
          decideApprovalRequest(dbInit, { approvalId: aprId, decision: 'approve', decidedBy: 'ops' });
          dbInit.close();
          const crashScript = [
            "import { openHubDb } from './src/db.mjs';",
            "import { dispatchBackgroundTask } from './src/executors.mjs';",
            'const db = openHubDb(process.env.FIX_DB);',
            'const inp = JSON.parse(process.env.FIX_INPUT);',
            "await dispatchBackgroundTask(db, inp, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => { db.exec('UPDATE r8_child_mail SET held = 1;'); process.exit(74); }, callBaton: async () => { throw new Error('never send'); } });",
          ].join(' ');
          const cr = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript], {
            cwd: process.cwd(),
            env: {
              ...process.env,
              COLLAB_HUB_APP_ROOT: tmp.root,
              COLLAB_HUB_DB_PATH: dbPath,
              FIX_DB: dbPath,
              FIX_WS: tmp.ws,
              FIX_INPUT: JSON.stringify({ ...childInp, approvalId: aprId }),
            },
            encoding: 'utf8',
            timeout: 10000,
            windowsHide: true,
          });
          assert.equal(cr.status, 74, cr.stderr);
          return aprId;
        });
      } catch (err) {
        dbInit.close();
        throw err;
      }
    };

    const r8PollProj = path.join(tmp.ws, 'r8-dead-poll-proj');
    fs.mkdirSync(r8PollProj, { recursive: true });
    const pollCrashDbPath = path.join(tmp.root, 'r8-poll-crash.sqlite');
    const pollCrashAprId = await runDeadPreSendChild(pollCrashDbPath, 'r8_poll_dead_pre', r8PollProj);
    const pollCrashDb = openHubDb(pollCrashDbPath);
    try {
      const polledDead = await pollBackgroundTask(pollCrashDb, 'r8_poll_dead_pre', { waitSec: 0 });
      assert.equal(polledDead.state, 'rolled_back');
      assert.equal(polledDead.error_code, 'PRE_SEND_OWNER_DEAD');
      assert.equal(pollCrashDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(pollCrashAprId).status, 'approved');
      assert.equal(pollCrashDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r8_poll_dead_pre'").get().n, 0);
      assert.equal(pollCrashDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r8_poll_dead_pre' AND kind = 'mail_lease'").get().n, 1);

      let observedRelIds = null;
      const recAfterPoll = reconcilePreSendDispatchRollbacks(pollCrashDb, {
        findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [12] }),
        releaseMailPaths: async (arg) => {
          observedRelIds = arg.reservationIds;
          pollCrashDb.exec('UPDATE r8_child_mail SET held = 0;');
          return { synced: true };
        },
      });
      assert.equal(recAfterPoll.pending.includes('r8_poll_dead_pre'), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(observedRelIds, [12]);
      assert.equal(pollCrashDb.prepare('SELECT held FROM r8_child_mail').get().held, 0);
      assert.equal(pollCrashDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r8_poll_dead_pre'").get().n, 0);
    } finally {
      pollCrashDb.close();
    }

    const r8RecProj = path.join(tmp.ws, 'r8-dead-rec-proj');
    fs.mkdirSync(r8RecProj, { recursive: true });
    const recCrashDbPath = path.join(tmp.root, 'r8-rec-crash.sqlite');
    const recCrashAprId = await runDeadPreSendChild(recCrashDbPath, 'r8_rec_dead_pre', r8RecProj);
    const recCrashDb = openHubDb(recCrashDbPath);
    try {
      let recRelIds = null;
      const recFirst = reconcilePreSendDispatchRollbacks(recCrashDb, {
        findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [15] }),
        releaseMailPaths: async (arg) => {
          recRelIds = arg.reservationIds;
          recCrashDb.exec('UPDATE r8_child_mail SET held = 0;');
          return { synced: true };
        },
      });
      assert.equal(recFirst.compensated.some((c) => c.task_id === 'r8_rec_dead_pre'), true);
      assert.equal(recCrashDb.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(recCrashAprId).status, 'approved');
      assert.equal(recCrashDb.prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r8_rec_dead_pre'").get().n, 0);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(recRelIds, [15]);
      assert.equal(recCrashDb.prepare('SELECT held FROM r8_child_mail').get().held, 0);
      assert.equal(recCrashDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r8_rec_dead_pre'").get().n, 0);
    } finally {
      recCrashDb.close();
    }

    // ------------------------------------------------------------------
    // 6 & 9. R8-P2-1 & R8-P2-4: Structured repo/baseRef receipt match + worktree.merged event deferring cleanup
    // ------------------------------------------------------------------
    const r8Repo = path.join(tmp.ws, 'r8-merge-repo');
    fs.mkdirSync(r8Repo, { recursive: true });
    const gitR8 = (args, cwd = r8Repo) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true }).trim();
    gitR8(['init', '--initial-branch=main']);
    fs.writeFileSync(path.join(r8Repo, 'README.md'), 'init\n');
    gitR8(['add', '.']);
    gitR8(['commit', '-m', 'init main']);

    const wtR8 = createWorktree(hub.db, { repoDir: r8Repo, taskId: 'wt_r8_merge', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR8.worktree_path, 'R8.md'), 'r8 content\n');
    gitR8(['add', 'R8.md'], wtR8.worktree_path);
    gitR8(['commit', '-m', 'r8 branch commit'], wtR8.worktree_path);
    reviewWorktree(hub.db, { taskId: 'wt_r8_merge' });
    const wtR8Sha = hub.db.prepare("SELECT reviewed_head_sha FROM worktrees WHERE task_id = 'wt_r8_merge'").get().reviewed_head_sha;

    // Seed an earlier receipt from another branch ('release') with same taskId + SHA + basename
    const releaseBranchReceipt = recordEvidenceReceipt(hub.db, {
      project: path.basename(r8Repo),
      taskId: 'wt_r8_merge',
      kind: 'git_diff',
      actor: 'test',
      summary: 'Prior merge into release branch',
      commandOrRef: `git merge --no-ff ${wtR8Sha}`,
      exitCode: 0,
      payloadText: 'Previously merged into refs/heads/release',
    });

    gitR8(['merge', '--no-ff', wtR8Sha, '-m', 'merge into main']);

    // Block only worktree.merged event write while allowing evidence_receipts -> cleanup must defer!
    hub.db.exec("CREATE TEMP TRIGGER r8_blk_merged_ev BEFORE INSERT ON events WHEN NEW.event_type = 'worktree.merged' BEGIN SELECT RAISE(ABORT, 'blk_merged_event'); END;");
    const deferredEvClean = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r8_merge', cleanup: true });
    assert.equal(deferredEvClean.worktree_state, 'merged');
    assert.equal(deferredEvClean.cleaned, false);
    assert.ok(deferredEvClean.receipt_id);
    assert.notEqual(deferredEvClean.receipt_id, releaseBranchReceipt.receipt_id);
    assert.match(deferredEvClean.cleanup_warning || '', /worktree\.merged/);
    assert.equal(hub.db.prepare("SELECT state FROM worktrees WHERE task_id = 'wt_r8_merge'").get().state, 'merged');
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = 'wt_r8_merge' AND event_type = 'worktree.merged'").get().n, 0);
    hub.db.exec('DROP TRIGGER r8_blk_merged_ev;');

    // Retry unblocked: records worktree.merged (count=1), reuses main receipt (total receipts=2), and finishes cleanup
    const finalEvClean = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r8_merge', cleanup: true });
    assert.equal(finalEvClean.worktree_state, 'cleaned');
    assert.equal(finalEvClean.cleaned, true);
    assert.equal(finalEvClean.receipt_id, deferredEvClean.receipt_id);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = 'wt_r8_merge' AND event_type = 'worktree.merged'").get().n, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r8_merge'").get().n, 2);

    // ------------------------------------------------------------------
    // 7 & 8. R8-P2-2 & R8-P2-3: db.close() flushes committed TX1 events; payload mutation never alters emitted snapshot
    // ------------------------------------------------------------------
    const closeDbPath = path.join(tmp.root, 'r8-close-outbox.sqlite');
    const seenOutbox = [];
    const onOutboxEv = (ev) => {
      if (ev.type === 'r8.close.tx1' || ev.type === 'r8.close.uncommitted' || ev.type === 'r8.mut.snapshot') {
        seenOutbox.push(ev);
      }
    };
    hubBus.on('hub-event', onOutboxEv);
    let closeDb = openHubDb(closeDbPath);
    try {
      const mutablePayload = { stage: 'queued' };
      closeDb.exec('BEGIN;');
      logEvent(closeDb, { eventType: 'r8.mut.snapshot', actor: 'test', payload: mutablePayload });
      mutablePayload.stage = 'done';
      closeDb.exec('COMMIT;');
      assert.equal(JSON.parse(closeDb.prepare("SELECT payload_json FROM events WHERE event_type = 'r8.mut.snapshot'").get().payload_json).stage, 'queued');
      assert.equal(seenOutbox.find((e) => e.type === 'r8.mut.snapshot')?.payload?.stage, 'queued');

      closeDb.exec('BEGIN;');
      logEvent(closeDb, { eventType: 'r8.close.tx1', actor: 'test', payload: { ok: 1 } });
      try { closeDb.exec('COMMIT; BEGIN; SELECT * FROM missing_r8_tbl;'); } catch {}
      closeDb.close();
      assert.equal(seenOutbox.filter((e) => e.type === 'r8.close.tx1').length, 1);

      closeDb = openHubDb(closeDbPath);
      assert.equal(closeDb.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r8.close.tx1'").get().n, 1);

      closeDb.exec('BEGIN;');
      logEvent(closeDb, { eventType: 'r8.close.uncommitted', actor: 'test', payload: { ok: 0 } });
      closeDb.close();
      assert.equal(seenOutbox.filter((e) => e.type === 'r8.close.uncommitted').length, 0);

      closeDb = openHubDb(closeDbPath);
      assert.equal(closeDb.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r8.close.uncommitted'").get().n, 0);
    } finally {
      hubBus.off('hub-event', onOutboxEv);
      try { closeDb.close(); } catch {}
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 9/10 Adversarial Remediations (8 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r10-');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const hub = makeHub();
  try {
    seedAgents(hub.db);

    // ------------------------------------------------------------------
    // 1. R9-P1-1: Write-lock failure on releasePreSendLeases placeholder skips path-only release
    // ------------------------------------------------------------------
    const r9LockDbPath = path.join(tmp.root, 'r9-placeholder-lock.sqlite');
    const r9LockProj = path.join(tmp.ws, 'r9-lock-proj');
    fs.mkdirSync(r9LockProj, { recursive: true });
    const lockDb = openHubDb(r9LockDbPath);
    const lockWriter = new DatabaseSync(r9LockDbPath);
    let writerHolding = false;
    try {
      seedAgents(lockDb);
      lockDb.exec('PRAGMA busy_timeout = 15;');
      let extHeld = 0;
      let pathRelCalls = 0;
      await assert.rejects(
        () => dispatchBackgroundTask(lockDb, {
          taskId: 'r9_lock_skip',
          member: 'dsh',
          role: 'tester',
          projectDir: r9LockProj,
          prompt: 'Write-lock blocks placeholder',
          reservePaths: ['notes.md'],
          injectGuardrails: false,
        }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths: async () => {
            extHeld = 1;
            lockWriter.exec('BEGIN IMMEDIATE;');
            writerHolding = true;
            return { synced: true, has_conflicts: false };
          },
          releaseMailPaths: async () => {
            pathRelCalls += 1;
            extHeld = 0;
            return { synced: true };
          },
          callBaton: async () => ({ run_id: 'should-not-run' }),
        }),
        /database is locked/i,
      );
      assert.equal(pathRelCalls, 0);
      assert.equal(extHeld, 1);

      lockWriter.exec('ROLLBACK;');
      writerHolding = false;
      reconcilePreSendDispatchRollbacks(lockDb, {
        releaseMailPaths: async () => {
          pathRelCalls += 1;
          extHeld = 0;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(pathRelCalls, 1);
      assert.equal(extHeld, 0);
      assert.equal(lockDb.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);
    } finally {
      if (writerHolding) lockWriter.exec('ROLLBACK;');
      lockWriter.close();
      lockDb.close();
    }

    // ------------------------------------------------------------------
    // 2. R9-P1-2: Non-terminal recoverable states (needs_input) protect Mail lease from stale cleanup
    // ------------------------------------------------------------------
    const r9NiProj = path.join(tmp.ws, 'r9-needs-input-proj');
    fs.mkdirSync(r9NiProj, { recursive: true });
    let niMailGen = 0;
    let niRelCalls = 0;
    const itemNi = recordImprovementItem(hub.db, { title: 'R9 needs_input fixture', category: 'reliability' });
    const brakeNi = saveExecutionBrake(hub.db, { name: 'r9_ni_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const niInput = {
      taskId: 'r9_ni_task',
      member: 'dsh',
      role: 'tester',
      projectDir: r9NiProj,
      prompt: 'Needs input lease protection',
      reservePaths: ['ni.md'],
      injectGuardrails: false,
      upgradeItemId: itemNi.item_id,
    };
    let niAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, niInput, { workspaceRoot: tmp.ws }),
      (e) => { niAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: niAprId, decision: 'approve', decidedBy: 'ops' });

    hub.db.exec("CREATE TEMP TRIGGER r9_fail_ni BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'r9 ni abort'); END;");
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...niInput, approvalId: niAprId }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => { niMailGen = 1; return { synced: true, has_conflicts: false }; },
        releaseMailPaths: async () => ({ synced: false }),
      }),
      /r9 ni abort/,
    );
    hub.db.exec('DROP TRIGGER r9_fail_ni;');

    const niRunning = await dispatchBackgroundTask(hub.db, { ...niInput, approvalId: niAprId }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => { niMailGen = 2; return { synced: true, has_conflicts: false }; },
      callBaton: async () => ({ run_id: 'run-ni-2' }),
    });
    assert.equal(niRunning.state, 'running');
    const niWaiting = await pollBackgroundTask(hub.db, 'r9_ni_task', { waitSec: 0 }, {
      callBaton: async () => ({ state: 'needs_input', needs_input_reason: 'confirm edit' }),
    });
    assert.equal(niWaiting.state, 'needs_input');

    reconcilePreSendDispatchRollbacks(hub.db, {
      releaseMailPaths: async () => { niRelCalls += 1; niMailGen = 0; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(niRelCalls, 0);
    assert.equal(niMailGen, 2);

    hub.db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r9_ni_task'").run();
    reconcilePreSendDispatchRollbacks(hub.db, {
      releaseMailPaths: async () => { niRelCalls += 1; niMailGen = 0; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(niRelCalls, 1);
    assert.equal(niMailGen, 0);
    deleteExecutionBrake(hub.db, brakeNi.brake_id);

    // ------------------------------------------------------------------
    // 3. R9-P1-3: SSE /api/events/stream Last-Event-ID never replays uncommitted TX events
    // ------------------------------------------------------------------
    const testSseCommittedSnapshot = async (useFileDb) => {
      const sseDbPath = useFileDb ? path.join(tmp.root, 'r9-sse-file.sqlite') : ':memory:';
      const sseDb = openHubDb(sseDbPath);
      const server = createDashboardServer(sseDb, {
        host: '127.0.0.1',
        port: 0,
        dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      try {
        logEvent(sseDb, { eventType: 'r9.sse.base', actor: 'test', payload: { seq: 1 } });
        sseDb.exec('BEGIN;');
        logEvent(sseDb, { eventType: 'r9.sse.uncommitted', actor: 'test', payload: { seq: 2 } });

        const collected = await new Promise((resolve, reject) => {
          let buf = '';
          const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/events/stream',
            headers: { Host: `127.0.0.1:${port}`, 'Last-Event-ID': 'e1-l0' },
          }, (res) => {
            res.on('data', (c) => { buf += c.toString('utf8'); });
            setTimeout(() => {
              sseDb.exec('ROLLBACK;');
              setTimeout(() => {
                req.destroy();
                resolve(buf);
              }, 80);
            }, 120);
          });
          req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
          req.end();
        });
        assert.equal(collected.includes('r9.sse.uncommitted'), false);
        assert.equal(sseDb.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r9.sse.uncommitted'").get().n, 0);
      } finally {
        await server.shutdown({ drainMs: 10 });
        sseDb.close();
      }
    };
    await testSseCommittedSnapshot(false);
    await testSseCommittedSnapshot(true);

    // ------------------------------------------------------------------
    // 4. R9-P1-4: Token-verified Mail recovery never clobbers unrelated lease #7
    // ------------------------------------------------------------------
    const r9PreMailProj = path.join(tmp.ws, 'r9-pre-mail-proj');
    fs.mkdirSync(r9PreMailProj, { recursive: true });
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => deadChild.once('exit', r));

    const aprPre = createApprovalRequest(hub.db, {
      actionType: 'task_dispatch',
      riskLevel: 'high',
      actor: 'ops',
      member: 'dsh',
      projectDir: r9PreMailProj,
      summary: 'r9 pre-reserve death',
      payloadSha256: createHash('sha256').update('r9_pre_death', 'utf8').digest('hex'),
    });
    decideApprovalRequest(hub.db, { approvalId: aprPre.approval_id, decision: 'approve', decidedBy: 'ops' });
    claimApprovalForExecutionTx(hub.db, { approvalId: aprPre.approval_id, expectedActionType: 'task_dispatch', expectedPayloadSha256: aprPre.payload_sha256 });
    const nowPre = new Date().toISOString();
    // (a) Child died BEFORE attempting reserveMailPaths (mail_reserve_attempted = 0)
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, mail_reserve_attempted, meta_json, created_at, updated_at)
      VALUES ('r9_dead_before_reserve', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'tok-before-res', 0, ?, ?, ?)
    `).run(
      r9PreMailProj,
      JSON.stringify({ pre_send_pending: true, pre_send_pid: deadChild.pid, reserve_paths: ['notes.md'], claimed_approval_id: aprPre.approval_id }),
      nowPre,
      nowPre,
    );
    let preResCalls = 0;
    const preRec = reconcilePreSendDispatchRollbacks(hub.db, {
      releaseMailPaths: async () => { preResCalls += 1; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(preRec.compensated.some((c) => c.task_id === 'r9_dead_before_reserve'), true);
    assert.equal(preResCalls, 0);
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);
    assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(aprPre.approval_id).status, 'approved');

    // (b) Child died AFTER attempting reserveMailPaths (mail_reserve_attempted = 1): unverified fails closed, verified releases only [12]
    claimApprovalForExecutionTx(hub.db, { approvalId: aprPre.approval_id, expectedActionType: 'task_dispatch', expectedPayloadSha256: aprPre.payload_sha256 });
    hub.db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, mail_reserve_attempted, meta_json, created_at, updated_at)
      VALUES ('r9_dead_in_reserve', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'tok-in-res', 1, ?, ?, ?)
    `).run(
      r9PreMailProj,
      JSON.stringify({ pre_send_pending: true, pre_send_pid: deadChild.pid, reserve_paths: ['notes.md'], claimed_approval_id: aprPre.approval_id }),
      nowPre,
      nowPre,
    );
    const activeExternalLeases = new Set([7, 12]);
    let inResPathCalls = 0;
    const polledInRes = await pollBackgroundTask(hub.db, 'r9_dead_in_reserve', { waitSec: 0 });
    assert.equal(polledInRes.state, 'rolled_back');
    assert.equal(hub.db.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r9_dead_in_reserve'").get().require_token_verify, 1);

    // Offline / unverified lookup fails closed and keeps both #7 and #12 + retains cleanup row
    reconcilePreSendDispatchRollbacks(hub.db, {
      findMailReservationsByToken: async () => ({ verified: false, reason: 'mail_offline' }),
      releaseMailPaths: async () => { inResPathCalls += 1; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(inResPathCalls, 0);
    assert.equal(activeExternalLeases.has(7), true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r9_dead_in_reserve'").get().n, 1);

    // Authoritatively verified lookup returns only [12] -> releases #12 and preserves unrelated #7
    let releasedArg = null;
    reconcilePreSendDispatchRollbacks(hub.db, {
      findMailReservationsByToken: async ({ dispatchToken }) => {
        assert.equal(dispatchToken, 'tok-in-res');
        return { verified: true, reservation_ids: [12] };
      },
      releaseMailPaths: async (arg) => {
        releasedArg = arg;
        for (const id of arg.reservationIds || []) activeExternalLeases.delete(id);
        return { synced: true };
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(releasedArg?.requireReservationIds, true);
    assert.deepEqual(releasedArg?.reservationIds, [12]);
    assert.equal(activeExternalLeases.has(7), true);
    assert.equal(activeExternalLeases.has(12), false);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r9_dead_in_reserve'").get().n, 0);

    // Verify findMailReservationsByToken & releaseMailPaths(requireReservationIds: true)
    const origFetchR9 = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.params?.name === 'ensure_project') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { slug: 'r9-tok-proj' } } }), { status: 200 });
      }
      if (body.params?.name === 'register_agent') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { name: 'SilverWolf' } } }), { status: 200 });
      }
      if (body.method === 'resources/read') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            contents: [{
              text: JSON.stringify([
                { id: 7, agent_name: 'SilverWolf', path_pattern: 'notes.md', reason: 'CollabHub task other #tok-other' },
                { id: 12, agent_name: 'SilverWolf', path_pattern: 'notes.md', reason: 'CollabHub task r9 #tok-match-9' },
              ]),
            }],
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { released: 1 } } }), { status: 200 });
    };
    try {
      const foundTok = await findMailReservationsByToken({ projectDir: path.join(tmp.ws, 'r9-tok-proj'), member: 'dsh', dispatchToken: 'tok-match-9' });
      assert.equal(foundTok.verified, true);
      assert.deepEqual(foundTok.reservation_ids, [12]);
      const emptyGuardRes = await releaseMailPaths({ projectDir: path.join(tmp.ws, 'r9-tok-proj'), member: 'dsh', paths: ['notes.md'], reservationIds: [], requireReservationIds: true });
      assert.equal(emptyGuardRes.synced, false);
      assert.equal(emptyGuardRes.reason, 'reservation_ids_required');
    } finally {
      globalThis.fetch = origFetchR9;
    }

    // ------------------------------------------------------------------
    // 5. R9-P2-1: Legacy baseline room_claims note ('Task <id>') releases on cancel
    // ------------------------------------------------------------------
    const r9LegProj = path.join(tmp.ws, 'r9-leg-room-proj');
    fs.mkdirSync(r9LegProj, { recursive: true });
    await createCollabRoom(hub.db, {
      name: 'r9-leg-room',
      projectDir: r9LegProj,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const legA = await dispatchBackgroundTask(hub.db, {
      taskId: 'r9_leg_a',
      batchId: 'r9_leg_batch',
      member: 'dsh',
      role: 'tester',
      projectDir: r9LegProj,
      prompt: 'Legacy room note A',
      reservePaths: ['legacy.md'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
      callBaton: async () => ({ run_id: 'run-leg-a' }),
    });
    hub.db.prepare('UPDATE room_claims SET notes = ? WHERE claim_id = ?').run(`Task ${legA.task_id}`, legA.meta.room_claims[0].claim_id);
    await cancelTask(hub.db, legA.task_id, { reason: 'legacy cancel', force: true }, { callBaton: async () => ({ ok: true }) });
    assert.equal(hub.db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(legA.meta.room_claims[0].claim_id).status, 'released');

    // ------------------------------------------------------------------
    // 6 & 7. R9-P2-2 & R9-P2-3: Exact line-1 marker match & strict repo/event match across same-basename repos
    // ------------------------------------------------------------------
    const r9Parent1 = path.join(tmp.ws, 'repo-one');
    const r9Parent2 = path.join(tmp.ws, 'repo-two');
    const r9Repo1 = path.join(r9Parent1, 'shared-app');
    const r9Repo2 = path.join(r9Parent2, 'shared-app');
    fs.mkdirSync(r9Parent1, { recursive: true });
    fs.mkdirSync(r9Parent2, { recursive: true });
    fs.mkdirSync(r9Repo1, { recursive: true });
    const gitIn = (args, cwd) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', windowsHide: true }).trim();
    gitIn(['init', '--initial-branch=main'], r9Repo1);
    fs.writeFileSync(path.join(r9Repo1, 'README.md'), 'init\n');
    gitIn(['add', '.'], r9Repo1);
    gitIn(['commit', '-m', 'init main'], r9Repo1);

    const wtR9 = createWorktree(hub.db, { repoDir: r9Repo1, taskId: 'wt_r9_dup', member: 'dsh', worktreeRoot: tmp.wts, workspaceRoot: tmp.ws });
    fs.writeFileSync(path.join(wtR9.worktree_path, 'R9.md'), 'r9\n');
    gitIn(['add', 'R9.md'], wtR9.worktree_path);
    gitIn(['commit', '-m', 'r9 commit'], wtR9.worktree_path);
    reviewWorktree(hub.db, { taskId: 'wt_r9_dup' });
    const wtR9Sha = hub.db.prepare("SELECT reviewed_head_sha FROM worktrees WHERE task_id = 'wt_r9_dup'").get().reviewed_head_sha;
    gitIn(['merge', '--no-ff', wtR9Sha, '-m', 'merge into repo1 main'], r9Repo1);

    // R9-P2-2: Body-only substring marker on line 2 must NOT match existingReceipt
    const realRcp1 = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r9_dup', cleanup: true });
    assert.equal(realRcp1.worktree_state, 'cleaned');
    const realRcp1Row = hub.db.prepare('SELECT payload_text, command_or_ref FROM evidence_receipts WHERE receipt_id = ?').get(realRcp1.receipt_id);
    const markerLine = String(realRcp1Row.payload_text).split(/\r?\n/, 1)[0];

    // Clone exact repo1 to repo2 (same basename 'shared-app', same branch & SHA) and seed forged body-only receipt + legacy event
    gitIn(['clone', '--quiet', '--bare', '--no-hardlinks', r9Repo1, r9Repo2], tmp.ws);
    hub.db.prepare("UPDATE worktrees SET repo_dir = ?, state = 'active' WHERE task_id = 'wt_r9_dup'").run(r9Repo2);
    const r9Repo2Posix = (fs.realpathSync.native || fs.realpathSync)(r9Repo2).replaceAll('\\', '/').replace(/\/+$/, '');
    const r9Repo2Norm = process.platform === 'win32' ? r9Repo2Posix.toLowerCase() : r9Repo2Posix;
    const repo2RealMarker = markerLine.replace(/repo=[0-9a-f]+/, `repo=${createHash('sha256').update(r9Repo2Norm, 'utf8').digest('hex').slice(0, 24)}`);
    const bodyOnlyReceipt = recordEvidenceReceipt(hub.db, {
      project: 'shared-app',
      taskId: 'wt_r9_dup',
      kind: 'git_diff',
      actor: 'test',
      summary: 'Body-only forged marker',
      commandOrRef: realRcp1Row.command_or_ref,
      exitCode: 0,
      payloadText: `forged body header\n${repo2RealMarker}`,
    });
    hub.db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES ('wt_r9_dup', 'worktree.merged', 'test', ?, ?)")
      .run(JSON.stringify({ branch: wtR9.branch_name }), new Date().toISOString());

    const recRepo2 = reconcileWorktreeMerge(hub.db, { taskId: 'wt_r9_dup', cleanup: true });
    assert.equal(recRepo2.worktree_state, 'cleaned');
    assert.notEqual(recRepo2.receipt_id, realRcp1.receipt_id);
    assert.notEqual(recRepo2.receipt_id, bodyOnlyReceipt.receipt_id);
    const repo2Evs = hub.db.prepare("SELECT payload_json FROM events WHERE task_id = 'wt_r9_dup' AND event_type = 'worktree.merged'").all();
    assert.equal(repo2Evs.some((e) => {
      const p = JSON.parse(e.payload_json || '{}');
      return p.receipt_id === recRepo2.receipt_id && p.base_ref === 'main' && p.head_sha === wtR9Sha;
    }), true);

    // ------------------------------------------------------------------
    // 8. R9-P2-4: Dashboard DB relay uses hubBus.publish so throwing subscriber 1 does not starve subscriber 2
    // ------------------------------------------------------------------
    const isoDb = openHubDb(':memory:');
    const isoDash = createDashboardServer(isoDb, { host: '127.0.0.1', port: 0 });
    let sub1Calls = 0;
    let sub2Calls = 0;
    const listener1 = (ev) => {
      if (ev.type === 'r9.relay.isolation') {
        sub1Calls += 1;
        throw new Error('subscriber 1 boom');
      }
    };
    const listener2 = (ev) => {
      if (ev.type === 'r9.relay.isolation') sub2Calls += 1;
    };
    hubBus.on('hub-event', listener1);
    hubBus.on('hub-event', listener2);
    try {
      isoDb.prepare("INSERT INTO events (event_type, actor, payload_json, created_at) VALUES ('r9.relay.isolation', 'test', '{}', ?)")
        .run(new Date().toISOString());
      await new Promise((r) => setTimeout(r, 2500));
      assert.equal(sub1Calls, 1);
      assert.equal(sub2Calls, 1);
    } finally {
      hubBus.off('hub-event', listener1);
      hubBus.off('hub-event', listener2);
      await isoDash.shutdown({ drainMs: 10 });
      isoDb.close();
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 10/11 Adversarial Remediations (8 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r10-11-');
  const hub = makeHub();
  seedAgents(hub.db);

  try {
    // ------------------------------------------------------------------
    // 1. R10-P1-1: reconcilePreSendDispatchRollbacks never writes/dispatches inside caller TX
    // ------------------------------------------------------------------
    const r10TxDbPath = path.join(tmp.root, 'r10-tx-rec.sqlite');
    const r10TxDb = openHubDb(r10TxDbPath);
    const extConn = new DatabaseSync(r10TxDbPath);
    const r10TxProj = path.join(tmp.ws, 'r10-tx-proj');
    fs.mkdirSync(r10TxProj, { recursive: true });
    try {
      r10TxDb.prepare(`
        INSERT INTO pre_send_lease_cleanups (
          clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at
        ) VALUES ('mail:r10-tx-tok', 'r10_tx_task', 'r10-tx-tok', 'mail_lease', ?, 'dsh', '["notes.md"]', '[555]', ?)
      `).run(r10TxProj, new Date().toISOString());

      let relCallsInTx = 0;
      let observedTxFlag = null;
      let observedExtPid = null;
      r10TxDb.exec('BEGIN IMMEDIATE;');
      const recInTx = reconcilePreSendDispatchRollbacks(r10TxDb, {
        releaseMailPaths: async () => {
          relCallsInTx += 1;
          observedTxFlag = r10TxDb.isTransaction;
          observedExtPid = extConn.prepare("SELECT in_flight_pid FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'").get()?.in_flight_pid ?? null;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(recInTx.pending.includes('r10_tx_task'), true);
      assert.equal(extConn.prepare("SELECT in_flight_pid FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'").get()?.in_flight_pid ?? null, null);
      r10TxDb.exec('ROLLBACK;');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(relCallsInTx, 0);

      reconcilePreSendDispatchRollbacks(r10TxDb, {
        releaseMailPaths: async (arg) => {
          relCallsInTx += 1;
          observedTxFlag = r10TxDb.isTransaction;
          observedExtPid = extConn.prepare("SELECT in_flight_pid FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'").get()?.in_flight_pid ?? null;
          assert.deepEqual(arg.reservationIds, [555]);
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(relCallsInTx, 1);
      assert.equal(observedTxFlag, false);
      assert.equal(observedExtPid, process.pid);
      assert.equal(r10TxDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'").get().n, 0);
    } finally {
      extConn.close();
      r10TxDb.close();
    }

    // ------------------------------------------------------------------
    // 2. R10-P1-2: Strict Mail reservation verification (owner + exact token + positive int ID)
    // ------------------------------------------------------------------
    const origFetchR10 = globalThis.fetch;
    let mockList = [];
    globalThis.fetch = async (_url, init) => {
      const p = JSON.parse(String(init?.body || '{}'));
      let result;
      if (p.params?.name === 'ensure_project') {
        result = { structuredContent: { slug: 'r10-tok-proj' } };
      } else if (p.params?.name === 'register_agent') {
        result = { structuredContent: { name: 'SilverWolf' } };
      } else if (p.method === 'resources/read') {
        result = { contents: [{ text: JSON.stringify(mockList) }] };
      } else {
        throw new Error(`Unexpected RPC method: ${p.method}`);
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: p.id, result }), { status: 200 });
    };
    try {
      const q = { projectDir: path.join(tmp.ws, 'r10-tok-proj'), member: 'dsh', dispatchToken: 'tok-exact' };
      mockList = [{ id: 41, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }];
      const rOk = await findMailReservationsByToken(q);
      assert.equal(rOk.verified, true);
      assert.deepEqual(rOk.reservation_ids, [41]);

      mockList = [{ id: 42, reason: 'CollabHub task t #tok-exact' }];
      assert.equal((await findMailReservationsByToken(q)).verified, false);

      mockList = [{ agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }];
      assert.equal((await findMailReservationsByToken(q)).verified, false);

      mockList = [{ id: 0, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }];
      assert.equal((await findMailReservationsByToken(q)).verified, false);

      mockList = [{ id: 43, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact-other' }];
      const rPrefix = await findMailReservationsByToken(q);
      assert.equal(rPrefix.verified, true);
      assert.deepEqual(rPrefix.reservation_ids, []);
    } finally {
      globalThis.fetch = origFetchR10;
    }

    // ------------------------------------------------------------------
    // 3. R10-P1-3: Confirmed zero-granted conflict skips release; unknown granted fails closed via token
    // ------------------------------------------------------------------
    const r10ConfProj = path.join(tmp.ws, 'r10-conf-proj');
    fs.mkdirSync(r10ConfProj, { recursive: true });
    let unrelatedHeld = 1;
    let zeroConfRelCalls = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'r10_zero_grant_conf',
        member: 'dsh',
        role: 'tester',
        projectDir: r10ConfProj,
        prompt: 'Confirmed zero grant conflict',
        reservePaths: ['shared.md'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
        releaseMailPaths: async () => { zeroConfRelCalls += 1; unrelatedHeld = 0; return { synced: true }; },
      }),
      /File reservation conflict/,
    );
    assert.equal(zeroConfRelCalls, 0);
    assert.equal(unrelatedHeld, 1);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r10_zero_grant_conf'").get().n, 0);

    // Unknown granted shape (`granted` omitted / `granted_known: false`): offline token verify fails closed (no path-only release)
    let unkRelCalls = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'r10_unk_grant_conf',
        member: 'dsh',
        role: 'tester',
        projectDir: r10ConfProj,
        prompt: 'Unknown grant conflict',
        reservePaths: ['shared.md'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted_known: false, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
        findMailReservationsByToken: async () => ({ verified: false, reason: 'mail_offline' }),
        releaseMailPaths: async () => { unkRelCalls += 1; return { synced: true }; },
      }),
      /File reservation conflict/,
    );
    assert.equal(unkRelCalls, 0);
    assert.equal(hub.db.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r10_unk_grant_conf'").get()?.require_token_verify, 1);
    let releasedVerifiedIds = null;
    reconcilePreSendDispatchRollbacks(hub.db, {
      findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [808] }),
      releaseMailPaths: async (arg) => { releasedVerifiedIds = arg.reservationIds; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(releasedVerifiedIds, [808]);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r10_unk_grant_conf'").get().n, 0);

    // ------------------------------------------------------------------
    // 4. R10-P1-4: Pre-v3.2 schema upgrade backfills legacy cleanup/pending rows for token verification
    // ------------------------------------------------------------------
    const migDbPath = path.join(tmp.root, 'r10-legacy-mig.sqlite');
    const r10MigProj = path.join(tmp.ws, 'r10-mig-proj');
    fs.mkdirSync(r10MigProj, { recursive: true });
    let migDb = openHubDb(migDbPath);
    try {
      seedAgents(migDb);
      const migDead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
      await new Promise((r) => migDead.once('exit', r));
      migDb.prepare(`
        INSERT INTO pre_send_lease_cleanups (
          clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at
        ) VALUES ('mail:r10-mig-clean', 'r10_mig_old_clean', 'r10-mig-clean', 'mail_lease', ?, 'dsh', '["mig.md"]', '[]', ?)
      `).run(r10MigProj, new Date().toISOString());
      migDb.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, meta_json, created_at, updated_at)
        VALUES ('r10_mig_old_task', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'r10-mig-task-tok', ?, ?, ?)
      `).run(
        r10MigProj,
        JSON.stringify({ pre_send_pending: true, pre_send_pid: migDead.pid, reserve_paths: ['mig2.md'] }),
        new Date().toISOString(),
        new Date().toISOString(),
      );
      migDb.exec('ALTER TABLE pre_send_lease_cleanups DROP COLUMN require_token_verify;');
      migDb.exec('ALTER TABLE tasks DROP COLUMN mail_reserve_attempted;');
      migDb.close();

      migDb = openHubDb(migDbPath);
      assert.equal(migDb.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-mig-clean'").get().require_token_verify, 1);
      assert.equal(migDb.prepare("SELECT mail_reserve_attempted FROM tasks WHERE task_id = 'r10_mig_old_task'").get().mail_reserve_attempted, 1);

      const tokenLookedUp = [];
      const releasedByMig = [];
      reconcilePreSendDispatchRollbacks(migDb, {
        findMailReservationsByToken: async ({ dispatchToken }) => {
          tokenLookedUp.push(dispatchToken);
          return { verified: true, reservation_ids: dispatchToken === 'r10-mig-task-tok' ? [91] : [] };
        },
        releaseMailPaths: async (arg) => {
          releasedByMig.push(...(arg.reservationIds || []));
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(tokenLookedUp.includes('r10-mig-clean'), true);
      assert.equal(tokenLookedUp.includes('r10-mig-task-tok'), true);
      assert.deepEqual(releasedByMig, [91]);
      assert.equal(migDb.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);
    } finally {
      migDb.close();
    }

    // ------------------------------------------------------------------
    // 5, 7, 8. R10-P1-5, R10-P2-2, R10-P2-3: Committed GET /api/events, initial :memory: SSE replay, shutdown cleanup
    // ------------------------------------------------------------------
    const sseMemDb = openHubDb(':memory:');
    const sseDash = createDashboardServer(sseMemDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    await new Promise((r) => sseDash.listen(0, '127.0.0.1', r));
    const ssePort = sseDash.address().port;
    try {
      logEvent(sseMemDb, { eventType: 'r10.events.base', actor: 'test', payload: { ok: 1 } });
      sseMemDb.exec('BEGIN;');
      logEvent(sseMemDb, { eventType: 'r10.events.uncommitted', actor: 'test', payload: { uncommitted: 1 } });
      const evRespRaw = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: ssePort, path: '/api/events?limit=80', headers: { Host: `127.0.0.1:${ssePort}` } }, (res) => {
          let s = '';
          res.on('data', (c) => { s += c.toString('utf8'); });
          res.on('end', () => resolve(s));
        }).on('error', reject);
      });
      const evJson = JSON.parse(evRespRaw);
      assert.equal(evJson.events.some((e) => e.event_type === 'r10.events.base'), true);
      assert.equal(evJson.events.some((e) => e.event_type === 'r10.events.uncommitted'), false);
      sseMemDb.exec('ROLLBACK;');

      // Initial SSE on :memory: without Last-Event-ID while TX is open: receives committed delta after COMMIT (not before!)
      sseMemDb.exec('BEGIN;');
      let initBuf = '';
      let initReq;
      await new Promise((resolve, reject) => {
        initReq = http.get({ host: '127.0.0.1', port: ssePort, path: '/api/events/stream', headers: { Host: `127.0.0.1:${ssePort}` } }, (res) => {
          res.on('data', (c) => {
            initBuf += c.toString('utf8');
            if (initBuf.includes('"type":"connected"')) resolve();
          });
        });
        initReq.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      });
      logEvent(sseMemDb, { eventType: 'r10.sse.init.delta', actor: 'test', payload: { v: 2 } });
      assert.equal(initBuf.includes('r10.sse.init.delta'), false);
      sseMemDb.exec('COMMIT;');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(initBuf.includes('r10.sse.init.delta'), true);
      initReq.destroy();

      // Waiting SSE on open :memory: TX does NOT block shutdown()
      sseMemDb.exec('BEGIN;');
      let waitBuf = '';
      let waitReq;
      let waitReqErr = null;
      await new Promise((resolve, reject) => {
        waitReq = http.get({ host: '127.0.0.1', port: ssePort, path: '/api/events/stream', headers: { Host: `127.0.0.1:${ssePort}` } }, (res) => {
          res.on('data', (c) => {
            waitBuf += c.toString('utf8');
            if (waitBuf.includes('"type":"connected"')) resolve();
          });
        });
        waitReq.on('error', (err) => { waitReqErr = err; if (err.code !== 'ECONNRESET') reject(err); });
      });
      const shutStart = Date.now();
      await sseDash.shutdown({ drainMs: 10 });
      const shutElapsed = Date.now() - shutStart;
      assert.equal(shutElapsed < 400, true);
      assert.equal(waitReqErr, null);
      sseMemDb.exec('ROLLBACK;');
      waitReq.destroy();
    } finally {
      try { if (sseMemDb.isTransaction) sseMemDb.exec('ROLLBACK;'); } catch {}
      await sseDash.shutdown({ drainMs: 10 });
      sseMemDb.close();
    }

    // ------------------------------------------------------------------
    // 6. R10-P2-1: Task cancelled right after Phase 1 aborts BEFORE calling reserveMailPaths
    // ------------------------------------------------------------------
    const r10CancelProj = path.join(tmp.ws, 'r10-cancel-proj');
    fs.mkdirSync(r10CancelProj, { recursive: true });
    const brkCancel = saveExecutionBrake(hub.db, { name: 'r10_cancel_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const cancelInp = {
      taskId: 'r10_cancel_pre_reserve',
      member: 'dsh',
      role: 'tester',
      projectDir: r10CancelProj,
      prompt: 'Cancel before reserveMailPaths',
      reservePaths: ['cancel.md'],
      injectGuardrails: false,
    };
    let cancelAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, cancelInp, { workspaceRoot: tmp.ws }),
      (e) => { cancelAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: cancelAprId, decision: 'approve', decidedBy: 'ops' });

    let preReserveCalls = 0;
    const cancelHook = (ev) => {
      if (ev.type === 'approval.executing' && ev.payload?.approval_id === cancelAprId) {
        cancelTask(hub.db, 'r10_cancel_pre_reserve', { force: true, reason: 'cancelled between phase1 and reserve' });
      }
    };
    hubBus.on('hub-event', cancelHook);
    try {
      const cancelledOut = await dispatchBackgroundTask(hub.db, { ...cancelInp, approvalId: cancelAprId }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => { preReserveCalls += 1; return { synced: true, granted: [{ id: 777 }], granted_known: true, has_conflicts: false }; },
        callBaton: async () => { throw new Error('must never call baton'); },
      });
      assert.equal(preReserveCalls, 0);
      assert.equal(cancelledOut.state, 'cancelled');
      assert.equal(hub.db.prepare('SELECT status FROM approval_requests WHERE approval_id = ?').get(cancelAprId).status, 'approved');
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r10_cancel_pre_reserve'").get().n, 0);
    } finally {
      hubBus.off('hub-event', cancelHook);
      deleteExecutionBrake(hub.db, brkCancel.brake_id);
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 11/12 Adversarial Remediations (6 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r11-12-');
  const hub = makeHub();
  seedAgents(hub.db);

  try {
    // ------------------------------------------------------------------
    // 1. R11-P1-1: Already-migrated R10 schema + whitespace '[ ]' + pretty meta_json + interrupted migration retry
    // ------------------------------------------------------------------
    const migPath = path.join(tmp.root, 'r11-mig-retry.sqlite');
    const migProj = path.join(tmp.ws, 'r11-mig-proj');
    fs.mkdirSync(migProj, { recursive: true });
    let migDb = openHubDb(migPath);
    try {
      seedAgents(migDb);
      const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true });
      await new Promise((r) => deadChild.once('exit', r));

      // Seed rows with existing R10 columns defaulted to 0, formatted JSON '[  ]', and pretty-printed meta_json
      migDb.prepare(`
        INSERT INTO pre_send_lease_cleanups (
          clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, require_token_verify, created_at
        ) VALUES ('mail:r11-ws-clean', 'r11_old_clean', 'r11-ws-clean', 'mail_lease', ?, 'dsh', '["m.md"]', '[  ]', 0, ?)
      `).run(migProj, new Date().toISOString());
      migDb.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, mail_reserve_attempted, meta_json, created_at, updated_at)
        VALUES ('r11_pretty_task', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'r11-pretty-tok', 0, ?, ?, ?)
      `).run(
        migProj,
        JSON.stringify({ pre_send_pending: true, pre_send_pid: deadChild.pid, reserve_paths: ['p.md'] }, null, 2),
        new Date().toISOString(),
        new Date().toISOString(),
      );
      // Simulate a Round-10 DB where columns exist (DEFAULT 0) without schema_migrations record, AND interrupt first migration attempt
      migDb.exec("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r12_mail_lease_verify_backfill', 'v320_r13_mail_lease_verify_backfill');");
      migDb.exec("CREATE TRIGGER r11_abort_mig BEFORE UPDATE ON pre_send_lease_cleanups BEGIN SELECT RAISE(ABORT, 'mig_interrupted'); END;");
      migDb.close();

      assert.throws(() => openHubDb(migPath), /mig_interrupted/);
      const rawConn = new DatabaseSync(migPath);
      rawConn.exec('DROP TRIGGER r11_abort_mig;');
      rawConn.close();

      migDb = openHubDb(migPath);
      assert.equal(migDb.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r11-ws-clean'").get().require_token_verify, 1);
      assert.equal(migDb.prepare("SELECT mail_reserve_attempted FROM tasks WHERE task_id = 'r11_pretty_task'").get().mail_reserve_attempted, 1);

      const lookups = [];
      const releasedIds = [];
      reconcilePreSendDispatchRollbacks(migDb, {
        findMailReservationsByToken: async ({ dispatchToken }) => {
          lookups.push(dispatchToken);
          return { verified: true, reservation_ids: dispatchToken === 'r11-pretty-tok' ? [501] : [] };
        },
        releaseMailPaths: async (arg) => {
          releasedIds.push(...(arg.reservationIds || []));
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(lookups.includes('r11-ws-clean'), true);
      assert.equal(lookups.includes('r11-pretty-tok'), true);
      assert.deepEqual(releasedIds, [501]);
      assert.equal(migDb.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups').get().n, 0);
    } finally {
      migDb.close();
    }

    // ------------------------------------------------------------------
    // 2 & 5. R11-P1-2 & R11-P2-3: :memory: db.prepare('BEGIN').run() update isolation + 'COMMIT; BEGIN' SSE/events continuity
    // ------------------------------------------------------------------
    const memDb = openHubDb(':memory:');
    const memDash = createDashboardServer(memDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    await new Promise((r) => memDash.listen(0, '127.0.0.1', r));
    const memPort = memDash.address().port;
    try {
      const anchorId = logEvent(memDb, { eventType: 'fixture.anchor', actor: 'test', payload: { v: 1 } });
      memDb.prepare('BEGIN').run();
      memDb.prepare("UPDATE events SET event_type = 'dirty.mutated' WHERE id = ?").run(anchorId);
      const evDuringUpdate = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: memPort, path: '/api/events?limit=80', headers: { Host: `127.0.0.1:${memPort}` } }, (res) => {
          let s = '';
          res.on('data', (c) => { s += c.toString('utf8'); });
          res.on('end', () => resolve(JSON.parse(s)));
        }).on('error', reject);
      });
      assert.equal(evDuringUpdate.events.some((e) => e.event_type === 'fixture.anchor'), true);
      assert.equal(evDuringUpdate.events.some((e) => e.event_type === 'dirty.mutated'), false);
      memDb.prepare('ROLLBACK').run();

      // Consecutive 'COMMIT; BEGIN': TX1 event appears in GET /api/events during TX2, and initial SSE in TX2 only sees TX2 commit
      memDb.exec('BEGIN;');
      logEvent(memDb, { eventType: 'r11.tx1.delta', actor: 'test', payload: { tx: 1 } });
      memDb.exec('COMMIT; BEGIN');
      const evDuringTx2 = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: memPort, path: '/api/events?limit=80', headers: { Host: `127.0.0.1:${memPort}` } }, (res) => {
          let s = '';
          res.on('data', (c) => { s += c.toString('utf8'); });
          res.on('end', () => resolve(JSON.parse(s)));
        }).on('error', reject);
      });
      assert.equal(evDuringTx2.events.some((e) => e.event_type === 'r11.tx1.delta'), true);

      let tx2SseBuf = '';
      let tx2Req;
      await new Promise((resolve, reject) => {
        tx2Req = http.get({ host: '127.0.0.1', port: memPort, path: '/api/events/stream', headers: { Host: `127.0.0.1:${memPort}` } }, (res) => {
          res.on('data', (c) => {
            tx2SseBuf += c.toString('utf8');
            if (tx2SseBuf.includes('"type":"connected"')) resolve();
          });
        });
        tx2Req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      });
      assert.equal(tx2SseBuf.includes('r11.tx1.delta'), false);
      logEvent(memDb, { eventType: 'r11.tx2.after_connect', actor: 'test', payload: { tx: 2 } });
      memDb.exec('COMMIT;');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(tx2SseBuf.includes('r11.tx1.delta'), false);
      assert.equal(tx2SseBuf.includes('r11.tx2.after_connect'), true);
      tx2Req.destroy();
    } finally {
      try { if (memDb.isTransaction) memDb.exec('ROLLBACK;'); } catch {}
      await memDash.shutdown({ drainMs: 10 });
      memDb.close();
    }

    // ------------------------------------------------------------------
    // 3. R11-P2-1: Mixed partial-ID grant triggers token lookup and releases ALL active IDs [41, 42]
    // ------------------------------------------------------------------
    const r11Proj = path.join(tmp.ws, 'r11-mixed-proj');
    fs.mkdirSync(r11Proj, { recursive: true });
    const heldMixed = new Set([41, 42]);
    let mixedLookups = 0;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, {
        taskId: 'r11_mixed_grant',
        member: 'dsh',
        role: 'tester',
        projectDir: r11Proj,
        prompt: 'Mixed partial ID grant',
        reservePaths: ['a.mjs', 'b.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41, path: 'a.mjs' }, { path_pattern: 'b.mjs' }], has_conflicts: true, conflicts: [{ reason: 'overlap' }] }),
        findMailReservationsByToken: async () => { mixedLookups += 1; return { verified: true, reservation_ids: [41, 42] }; },
        releaseMailPaths: async (arg) => {
          assert.equal(arg.requireReservationIds, true);
          for (const id of arg.reservationIds || []) heldMixed.delete(id);
          return { synced: true };
        },
      }),
      /File reservation conflict/,
    );
    assert.equal(mixedLookups, 1);
    assert.equal(heldMixed.size, 0);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r11_mixed_grant'").get().n, 0);

    // ------------------------------------------------------------------
    // 4. R11-P2-2: Lost file_reservation_paths ACK triggers token recovery instead of dropping lease
    // ------------------------------------------------------------------
    const origFetchR11 = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const m = JSON.parse(String(init?.body || '{}'));
      if (m.params?.name === 'file_reservation_paths') {
        throw new Error('fixture ACK lost after grant');
      }
      const structuredContent = m.params?.name === 'ensure_project'
        ? { slug: 'r11-lost-ack' }
        : { name: 'SilverWolf' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { structuredContent } }), { status: 200 });
    };
    const brkLost = saveExecutionBrake(hub.db, { name: 'r11_lost_ack_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const lostItem = recordImprovementItem(hub.db, { title: 'R11 lost ACK', category: 'reliability' });
    const lostInp = {
      taskId: 'r11_lost_ack_task',
      member: 'dsh',
      role: 'tester',
      projectDir: r11Proj,
      prompt: 'Lost ACK recovery',
      reservePaths: ['lost.mjs'],
      injectGuardrails: false,
      upgradeItemId: lostItem.item_id,
    };
    try {
      const directLost = await reserveMailPaths({ projectDir: r11Proj, member: 'dsh', paths: ['lost.mjs'], reason: 'test' });
      assert.equal(directLost.synced, false);
      assert.equal(directLost.attempted, true);

      let lostAprId = null;
      await assert.rejects(
        () => dispatchBackgroundTask(hub.db, lostInp, { workspaceRoot: tmp.ws }),
        (e) => { lostAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
      );
      decideApprovalRequest(hub.db, { approvalId: lostAprId, decision: 'approve', decidedBy: 'ops' });

      hub.db.exec("CREATE TEMP TRIGGER r11_fail_lost BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'lost p2 abort'); END;");
      let lostRelCalls = 0;
      let lostReleasedIds = null;
      await assert.rejects(
        () => dispatchBackgroundTask(hub.db, { ...lostInp, approvalId: lostAprId }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths,
          findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [41] }),
          releaseMailPaths: async (arg) => {
            lostRelCalls += 1;
            lostReleasedIds = arg.reservationIds;
            return { synced: lostRelCalls > 1 };
          },
        }),
        /lost p2 abort/,
      );
      hub.db.exec('DROP TRIGGER r11_fail_lost;');
      assert.equal(lostRelCalls, 1);
      assert.deepEqual(lostReleasedIds, [41]);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r11_lost_ack_task'").get().n, 1);

      reconcilePreSendDispatchRollbacks(hub.db);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(lostRelCalls, 2);
      assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r11_lost_ack_task'").get().n, 0);
    } finally {
      globalThis.fetch = origFetchR11;
      deleteExecutionBrake(hub.db, brkLost.brake_id);
    }

    // ------------------------------------------------------------------
    // 6. R11-P3-1: Unsafe integer IDs rejected symmetrically in both numeric and string forms
    // ------------------------------------------------------------------
    const origFetchUnsafe = globalThis.fetch;
    let unsafeIdVal = 9007199254740993;
    globalThis.fetch = async (_url, init) => {
      const m = JSON.parse(String(init?.body || '{}'));
      let result;
      if (m.params?.name === 'ensure_project') result = { structuredContent: { slug: 'r11-unsafe-proj' } };
      else if (m.params?.name === 'register_agent') result = { structuredContent: { name: 'SilverWolf' } };
      else result = { contents: [{ text: JSON.stringify([{ id: unsafeIdVal, agent_name: 'SilverWolf', reason: 't #tok-safe-int' }]) }] };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { status: 200 });
    };
    try {
      const safeQ = { projectDir: path.join(tmp.ws, 'r11-unsafe-proj'), member: 'dsh', dispatchToken: 'tok-safe-int' };
      unsafeIdVal = 9007199254740992; // exact non-safe int (2^53)
      assert.equal((await findMailReservationsByToken(safeQ)).verified, false);
      unsafeIdVal = '9007199254740993';
      assert.equal((await findMailReservationsByToken(safeQ)).verified, false);
      unsafeIdVal = 41;
      const validRes = await findMailReservationsByToken(safeQ);
      assert.equal(validRes.verified, true);
      assert.deepEqual(validRes.reservation_ids, [41]);
    } finally {
      globalThis.fetch = origFetchUnsafe;
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 12/13 Adversarial Remediations (5 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r12-13-');
  const hub = makeHub();
  seedAgents(hub.db);

  try {
    // ------------------------------------------------------------------
    // 1. R12-P1-1: generic-cli & openai-http terminal paths reuse grant classification, token verify & retry ledger
    // ------------------------------------------------------------------
    const r12Proj = path.join(tmp.ws, 'r12-driver-proj');
    fs.mkdirSync(r12Proj, { recursive: true });
    registerAgent(hub.db, {
      agentId: 'r12http',
      name: 'R12Http',
      roles: ['tester'],
      driver: 'openai-http',
      config: { base_url: 'http://127.0.0.1:1/v1', model: 'fixture' },
    });
    registerAgent(hub.db, {
      agentId: 'r12cli',
      name: 'R12Cli',
      roles: ['tester'],
      driver: 'generic-cli',
      config: { command: 'node' },
    });

    // (a) openai-http + allowLeaseConflict: true + granted: [] -> zero releaseMailPaths calls (lease #7 preserved)
    let heldZero = true;
    let zeroRelCalls = 0;
    const httpZeroOut = await dispatchBackgroundTask(hub.db, {
      taskId: 'r12_http_zero',
      member: 'r12http',
      role: 'tester',
      projectDir: r12Proj,
      prompt: 'Zero grant allowConflict test',
      reservePaths: ['a.mjs'],
      allowLeaseConflict: true,
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
      releaseMailPaths: async () => { zeroRelCalls += 1; heldZero = false; return { synced: true }; },
      runOpenAiHttp: async () => ({ id: 'resp-zero', content: 'ok', model: 'fixture', usage: {} }),
    });
    assert.equal(httpZeroOut.state, 'completed');
    assert.equal(zeroRelCalls, 0);
    assert.equal(heldZero, true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_http_zero'").get().n, 0);

    // (b) generic-cli + mixed partial grant [{id: 41}, {path: 'b'}] -> looks up via token and releases BOTH [41, 42]
    const heldMixed = new Set([41, 42]);
    let mixedLookups = 0;
    const cliMixedOut = await dispatchBackgroundTask(hub.db, {
      taskId: 'r12_cli_mixed',
      member: 'r12cli',
      role: 'tester',
      projectDir: r12Proj,
      prompt: 'Mixed partial grant CLI test',
      reservePaths: ['a.mjs', 'b.mjs'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41, path: 'a.mjs' }, { path_pattern: 'b.mjs' }], has_conflicts: false, conflicts: [] }),
      findMailReservationsByToken: async () => { mixedLookups += 1; return { verified: true, reservation_ids: [41, 42] }; },
      releaseMailPaths: async (arg) => {
        assert.equal(arg.requireReservationIds, true);
        for (const id of arg.reservationIds || []) heldMixed.delete(id);
        return { synced: true };
      },
      runGenericCli: async () => ({ stdout: 'done', exitCode: 0 }),
    });
    assert.equal(cliMixedOut.state, 'completed');
    assert.equal(mixedLookups, 1);
    assert.equal(heldMixed.size, 0);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_cli_mixed'").get().n, 0);

    // (c) openai-http + lost ACK { synced: false, attempted: true } + failed first release -> durable retry frees lease [91]
    let lostHeld = true;
    let lostRelCalls = 0;
    const httpLostOut = await dispatchBackgroundTask(hub.db, {
      taskId: 'r12_http_lost_ack',
      member: 'r12http',
      role: 'tester',
      projectDir: r12Proj,
      prompt: 'Lost ACK completed HTTP test',
      reservePaths: ['lost.mjs'],
      injectGuardrails: false,
    }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: false, attempted: true, reason: 'ack timeout' }),
      findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [91] }),
      releaseMailPaths: async (arg) => {
        lostRelCalls += 1;
        assert.deepEqual(arg.reservationIds, [91]);
        assert.equal(arg.requireReservationIds, true);
        if (lostRelCalls === 1) return { synced: false };
        lostHeld = false;
        return { synced: true };
      },
      runOpenAiHttp: async () => ({ id: 'resp-lost', content: 'ok', model: 'fixture', usage: {} }),
    });
    assert.equal(httpLostOut.state, 'completed');
    assert.equal(lostRelCalls, 1);
    assert.equal(lostHeld, true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_http_lost_ack'").get().n, 1);
    reconcilePreSendDispatchRollbacks(hub.db);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(lostRelCalls, 2);
    assert.equal(lostHeld, false);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_http_lost_ack'").get().n, 0);

    // ------------------------------------------------------------------
    // 2. R12-P2-1: Uncertain lost-ACK retains cleanup row when first token lookup returns empty before remote grants
    // ------------------------------------------------------------------
    const r12Brk = saveExecutionBrake(hub.db, { name: 'r12_ack_win_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
    const r12Item = recordImprovementItem(hub.db, { title: 'R12 uncertain ACK window', category: 'reliability' });
    const ackInp = {
      taskId: 'r12_ack_recheck',
      member: 'dsh',
      role: 'tester',
      projectDir: r12Proj,
      prompt: 'Delayed remote materialization',
      reservePaths: ['delay.mjs'],
      injectGuardrails: false,
      upgradeItemId: r12Item.item_id,
    };
    let ackAprId = null;
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, ackInp, { workspaceRoot: tmp.ws }),
      (e) => { ackAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
    );
    decideApprovalRequest(hub.db, { approvalId: ackAprId, decision: 'approve', decidedBy: 'ops' });

    let materialized = false;
    let ackLookups = 0;
    let ackReleased = false;
    hub.db.exec("CREATE TEMP TRIGGER r12_fail_ack BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'ack p2 abort'); END;");
    await assert.rejects(
      () => dispatchBackgroundTask(hub.db, { ...ackInp, approvalId: ackAprId }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: false, attempted: true, reason: 'mock timeout' }),
        findMailReservationsByToken: async () => {
          ackLookups += 1;
          return { verified: true, reservation_ids: materialized ? [41] : [] };
        },
        releaseMailPaths: async (arg) => {
          assert.deepEqual(arg.reservationIds, [41]);
          ackReleased = true;
          return { synced: true };
        },
      }),
      /ack p2 abort/,
    );
    hub.db.exec('DROP TRIGGER r12_fail_ack;');
    assert.equal(ackLookups, 1);
    assert.equal(ackReleased, false);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_ack_recheck'").get().n, 1);

    // Remote still hasn't materialized on reconcile #1 -> row MUST remain in verify_until window
    reconcilePreSendDispatchRollbacks(hub.db, {
      findMailReservationsByToken: async () => {
        ackLookups += 1;
        return { verified: true, reservation_ids: materialized ? [41] : [] };
      },
      releaseMailPaths: async () => { ackReleased = true; return { synced: true }; },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ackLookups, 2);
    assert.equal(ackReleased, false);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_ack_recheck'").get().n, 1);

    // Remote materializes [41] -> reconcile #2 verifies & releases [41] and clears cleanup row
    materialized = true;
    reconcilePreSendDispatchRollbacks(hub.db, {
      findMailReservationsByToken: async () => {
        ackLookups += 1;
        return { verified: true, reservation_ids: [41] };
      },
      releaseMailPaths: async (arg) => {
        assert.deepEqual(arg.reservationIds, [41]);
        ackReleased = true;
        return { synced: true };
      },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ackLookups, 3);
    assert.equal(ackReleased, true);
    assert.equal(hub.db.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r12_ack_recheck'").get().n, 0);
    deleteExecutionBrake(hub.db, r12Brk.brake_id);

    // ------------------------------------------------------------------
    // 3. R12-P2-2: Legacy partial-ID cleanup row '[41]' migrates to require_token_verify=1 & unions [41, 42]
    // ------------------------------------------------------------------
    const partDbPath = path.join(tmp.root, 'r12-partial-id.sqlite');
    let partDb = openHubDb(partDbPath);
    try {
      partDb.prepare(`
        INSERT INTO pre_send_lease_cleanups (
          clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, require_token_verify, created_at
        ) VALUES ('mail:r12-part-tok', 'r12_part_task', 'r12-part-tok', 'mail_lease', ?, 'dsh', '["x.md"]', '[41]', 0, ?)
      `).run(r12Proj, new Date().toISOString());
      partDb.exec("DELETE FROM schema_migrations WHERE migration_id = 'v320_r13_mail_lease_verify_backfill';");
      partDb.close();

      partDb = openHubDb(partDbPath);
      const partRow = partDb.prepare("SELECT require_token_verify, reservation_ids_json FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r12-part-tok'").get();
      assert.equal(partRow.require_token_verify, 1);
      assert.equal(partRow.reservation_ids_json, '[41]');

      let partRelIds = null;
      reconcilePreSendDispatchRollbacks(partDb, {
        findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [41, 42] }),
        releaseMailPaths: async (arg) => {
          partRelIds = arg.reservationIds;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(partRelIds, [41, 42]);
      assert.equal(partDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r12-part-tok'").get().n, 0);
    } finally {
      partDb.close();
    }

    // ------------------------------------------------------------------
    // 4 & 5. R12-P2-3 & R12-P2-4: StatementSync.iterate().next() TX delivery/SSE + comment-safe trigger DDL in exec
    // ------------------------------------------------------------------
    const iterDb = openHubDb(':memory:');
    const iterDash = createDashboardServer(iterDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    await new Promise((r) => iterDash.listen(0, '127.0.0.1', r));
    const iterPort = iterDash.address().port;
    let busHits = 0;
    const iterHook = (e) => { if (e.type === 'r12.iter.event') busHits += 1; };
    hubBus.on('hub-event', iterHook);
    try {
      // R12-P2-4: CREATE /* comment */ TRIGGER inside BEGIN; ...; COMMIT;
      iterDb.exec('CREATE TABLE r12_base(n INTEGER); CREATE TABLE r12_audit(n INTEGER);');
      iterDb.exec('BEGIN; CREATE /* fixture instrumentation */ TRIGGER r12_trig AFTER INSERT ON r12_base BEGIN INSERT INTO r12_audit VALUES (new.n); END; COMMIT;');
      assert.equal(iterDb.isTransaction, false);
      iterDb.prepare('INSERT INTO r12_base VALUES (42)').run();
      assert.equal(iterDb.prepare('SELECT n FROM r12_audit').get()?.n, 42);

      // R12-P2-3: prepare('BEGIN').iterate().next() + SSE + prepare('COMMIT').iterate().next()
      const beginIter = iterDb.prepare('BEGIN').iterate();
      assert.equal(iterDb.isTransaction, false);
      beginIter.next();
      assert.equal(iterDb.isTransaction, true);

      let iterSseBuf = '';
      let iterReq;
      await new Promise((resolve, reject) => {
        iterReq = http.get({ host: '127.0.0.1', port: iterPort, path: '/api/events/stream', headers: { Host: `127.0.0.1:${iterPort}` } }, (res) => {
          res.on('data', (c) => {
            iterSseBuf += c.toString('utf8');
            if (iterSseBuf.includes('"type":"connected"')) resolve();
          });
        });
        iterReq.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      });
      logEvent(iterDb, { eventType: 'r12.iter.event', actor: 'test', payload: { ok: 1 } });
      assert.equal(busHits, 0);
      assert.equal(iterSseBuf.includes('r12.iter.event'), false);

      const commitIter = iterDb.prepare('COMMIT').iterate();
      assert.equal(iterDb.isTransaction, true);
      commitIter.next();
      assert.equal(iterDb.isTransaction, false);
      assert.equal(busHits, 1);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(iterSseBuf.includes('r12.iter.event'), true);
      iterReq.destroy();
    } finally {
      hubBus.off('hub-event', iterHook);
      try { if (iterDb.isTransaction) iterDb.exec('ROLLBACK;'); } catch {}
      await iterDash.shutdown({ drainMs: 10 });
      iterDb.close();
    }
  } finally {
    hub.close();
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 13/14 Adversarial Remediations (4 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r13-14-');
  const repoRoot = path.resolve(import.meta.dirname, '..');

  try {
    // ------------------------------------------------------------------
    // 1. R13-P1 (a): Crash inside task.completed listener preserves durable Mail lease cleanup [41]
    // ------------------------------------------------------------------
    const projA = path.join(tmp.ws, 'r13-crash-proj');
    fs.mkdirSync(projA, { recursive: true });
    const crashDbPath = path.join(tmp.root, 'r13-crash.sqlite');
    const initCrashDb = openHubDb(crashDbPath);
    initCrashDb.close();

    const crashChildScript = [
      "import { openHubDb } from './src/db.mjs';",
      "import { hubBus } from './src/event-bus.mjs';",
      "import { dispatchBackgroundTask } from './src/executors.mjs';",
      "import { registerAgent } from './src/registry.mjs';",
      'const db = openHubDb(process.env.FIX_DB);',
      "registerAgent(db, { agentId: 'r13cli', name: 'R13Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });",
      "hubBus.on('hub-event', (ev) => { if (ev.type === 'task.completed' && ev.task_id === 'r13_crash_completed') process.exit(0); });",
      "await dispatchBackgroundTask(db, { taskId: 'r13_crash_completed', member: 'r13cli', role: 'tester', projectDir: process.env.FIX_PROJ, prompt: 'crash on completed', reservePaths: ['a.mjs'], injectGuardrails: false }, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }], has_conflicts: false }), runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }) });",
    ].join(' ');
    const crA = spawnSync(process.execPath, ['--input-type=module', '-e', crashChildScript], {
      cwd: repoRoot,
      env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: crashDbPath, FIX_DB: crashDbPath, FIX_WS: tmp.ws, FIX_PROJ: projA },
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(crA.status, 0, crA.stderr);

    const dbA = openHubDb(crashDbPath);
    try {
      assert.equal(dbA.prepare("SELECT state FROM tasks WHERE task_id = 'r13_crash_completed'").get()?.state, 'completed');
      const rowA = dbA.prepare("SELECT kind, reservation_ids_json, require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r13_crash_completed'").get();
      assert.ok(rowA, 'pre_send_lease_cleanups row must commit atomically with terminal completed state');
      assert.equal(rowA.kind, 'mail_lease');
      assert.equal(rowA.reservation_ids_json, '[41]');
      assert.equal(rowA.require_token_verify, 0);

      let recRelA = null;
      reconcilePreSendDispatchRollbacks(dbA, {
        releaseMailPaths: async (arg) => {
          recRelA = arg;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(recRelA?.requireReservationIds, true);
      assert.deepEqual(recRelA?.reservationIds, [41]);
      assert.equal(dbA.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r13_crash_completed'").get().n, 0);
    } finally {
      dbA.close();
    }

    // ------------------------------------------------------------------
    // 2. R13-P1 (b): External write lock on terminal cleanup + reopen DB preserves [41, 42]
    // ------------------------------------------------------------------
    const lockDbPath = path.join(tmp.root, 'r13-lock.sqlite');
    const lockDb1 = openHubDb(lockDbPath);
    lockDb1.exec('PRAGMA busy_timeout = 80;');
    registerAgent(lockDb1, { agentId: 'r13cli', name: 'R13Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });
    const lockerConn = new DatabaseSync(lockDbPath);
    lockerConn.exec('PRAGMA busy_timeout = 80;');
    let lockerHeld = false;
    const onCompletedLock = (ev) => {
      if (ev.type === 'task.completed' && ev.task_id === 'r13_lock_completed' && !lockerHeld) {
        lockerConn.exec('BEGIN IMMEDIATE;');
        lockerHeld = true;
      }
    };
    hubBus.on('hub-event', onCompletedLock);
    try {
      const lockOut = await dispatchBackgroundTask(lockDb1, {
        taskId: 'r13_lock_completed',
        member: 'r13cli',
        role: 'tester',
        projectDir: projA,
        prompt: 'write lock on terminal lease release',
        reservePaths: ['a.mjs', 'b.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
        releaseMailPaths: async () => ({ synced: false }),
        runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
      });
      assert.equal(lockOut.state, 'completed');
      assert.equal(lockerHeld, true);
    } finally {
      hubBus.off('hub-event', onCompletedLock);
      lockDb1.close();
      if (lockerHeld) {
        try { lockerConn.exec('ROLLBACK;'); } catch {}
      }
      lockerConn.close();
    }

    const lockDb2 = openHubDb(lockDbPath);
    try {
      assert.equal(lockDb2.prepare("SELECT state FROM tasks WHERE task_id = 'r13_lock_completed'").get()?.state, 'completed');
      const rowL = lockDb2.prepare("SELECT reservation_ids_json FROM pre_send_lease_cleanups WHERE task_id = 'r13_lock_completed'").get();
      assert.equal(rowL?.reservation_ids_json, '[41,42]');
      let relIdsL = null;
      reconcilePreSendDispatchRollbacks(lockDb2, {
        releaseMailPaths: async (arg) => {
          relIdsL = arg.reservationIds;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(relIdsL, [41, 42]);
      assert.equal(lockDb2.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r13_lock_completed'").get().n, 0);
    } finally {
      lockDb2.close();
    }

    // ------------------------------------------------------------------
    // 3. R13-P1 (c): Confirmed zero-grant allowLeaseConflict crash inserts zero cleanup rows
    // ------------------------------------------------------------------
    const zeroDbPath = path.join(tmp.root, 'r13-zero.sqlite');
    const initZeroDb = openHubDb(zeroDbPath);
    initZeroDb.close();
    const zeroChildScript = [
      "import { openHubDb } from './src/db.mjs';",
      "import { hubBus } from './src/event-bus.mjs';",
      "import { dispatchBackgroundTask } from './src/executors.mjs';",
      "import { registerAgent } from './src/registry.mjs';",
      'const db = openHubDb(process.env.FIX_DB);',
      "registerAgent(db, { agentId: 'r13cli', name: 'R13Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });",
      "hubBus.on('hub-event', (ev) => { if (ev.type === 'task.completed' && ev.task_id === 'r13_zero_crash') process.exit(0); });",
      "await dispatchBackgroundTask(db, { taskId: 'r13_zero_crash', member: 'r13cli', role: 'tester', projectDir: process.env.FIX_PROJ, prompt: 'zero grant crash', reservePaths: ['a.mjs'], allowLeaseConflict: true, injectGuardrails: false }, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => ({ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }), runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }) });",
    ].join(' ');
    const crZ = spawnSync(process.execPath, ['--input-type=module', '-e', zeroChildScript], {
      cwd: repoRoot,
      env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: zeroDbPath, FIX_DB: zeroDbPath, FIX_WS: tmp.ws, FIX_PROJ: projA },
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(crZ.status, 0, crZ.stderr);
    const dbZ = openHubDb(zeroDbPath);
    try {
      assert.equal(dbZ.prepare("SELECT state FROM tasks WHERE task_id = 'r13_zero_crash'").get()?.state, 'completed');
      assert.equal(dbZ.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r13_zero_crash'").get().n, 0);
    } finally {
      dbZ.close();
    }

    // ------------------------------------------------------------------
    // 4. R13-P2-1: Dead dispatcher process in reserveMailPaths sets verify_until on crash recovery
    // ------------------------------------------------------------------
    const deadResDbPath = path.join(tmp.root, 'r13-dead-res.sqlite');
    const deadDbInit = openHubDb(deadResDbPath);
    try {
      seedAgents(deadDbInit);
      saveExecutionBrake(deadDbInit, { name: 'r13_dead_gate', kind: 'risk_gate', targetPattern: '*', actionTypes: ['task_dispatch'] });
      let deadAprId = null;
      const baseInp = {
        taskId: 'r13_dead_reserve',
        member: 'dsh',
        role: 'tester',
        projectDir: projA,
        prompt: 'exit inside reserveMailPaths',
        reservePaths: ['late.mjs'],
        injectGuardrails: false,
      };
      await assert.rejects(
        () => dispatchBackgroundTask(deadDbInit, baseInp, { workspaceRoot: tmp.ws }),
        (e) => { deadAprId = e.approval?.approval_id || null; return e.code === 'APPROVAL_REQUIRED'; },
      );
      decideApprovalRequest(deadDbInit, { approvalId: deadAprId, decision: 'approve', decidedBy: 'ops' });
      deadDbInit.close();

      const deadScript = [
        "import { openHubDb } from './src/db.mjs';",
        "import { dispatchBackgroundTask } from './src/executors.mjs';",
        'const db = openHubDb(process.env.FIX_DB);',
        'const inp = JSON.parse(process.env.FIX_INPUT);',
        'await dispatchBackgroundTask(db, inp, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => process.exit(74) });',
      ].join(' ');
      const crDead = spawnSync(process.execPath, ['--input-type=module', '-e', deadScript], {
        cwd: repoRoot,
        env: {
          ...process.env,
          COLLAB_HUB_APP_ROOT: tmp.root,
          COLLAB_HUB_DB_PATH: deadResDbPath,
          FIX_DB: deadResDbPath,
          FIX_WS: tmp.ws,
          FIX_INPUT: JSON.stringify({ ...baseInp, approvalId: deadAprId }),
        },
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
      assert.equal(crDead.status, 74, crDead.stderr);
    } catch (err) {
      try { deadDbInit.close(); } catch {}
      throw err;
    }

    const deadRec1 = openHubDb(deadResDbPath);
    try {
      let lateRel1 = 0;
      reconcilePreSendDispatchRollbacks(deadRec1, {
        findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [] }),
        releaseMailPaths: async () => { lateRel1 += 1; return { synced: true }; },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(lateRel1, 0);
      const retained = deadRec1.prepare("SELECT require_token_verify, verify_until FROM pre_send_lease_cleanups WHERE task_id = 'r13_dead_reserve'").get();
      assert.ok(retained, 'first empty lookup after dispatcher crash must retain row in verify_until window');
      assert.equal(retained.require_token_verify, 1);
      assert.ok(Date.parse(retained.verify_until) > Date.now());
    } finally {
      deadRec1.close();
    }

    const deadRec2 = openHubDb(deadResDbPath);
    try {
      let lateIds2 = null;
      reconcilePreSendDispatchRollbacks(deadRec2, {
        findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [63] }),
        releaseMailPaths: async (arg) => {
          lateIds2 = arg.reservationIds;
          return { synced: true };
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(lateIds2, [63]);
      assert.equal(deadRec2.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r13_dead_reserve'").get().n, 0);
    } finally {
      deadRec2.close();
    }

    // ------------------------------------------------------------------
    // 5 & 6. R13-P2-2 & R13-P2-3: Leading semicolons in prepare/exec TCL + new.end trigger columns
    // ------------------------------------------------------------------
    const semiDb = openHubDb(':memory:');
    const semiDash = createDashboardServer(semiDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    await new Promise((r) => semiDash.listen(0, '127.0.0.1', r));
    const semiPort = semiDash.address().port;
    let semiHits = 0;
    const onSemiEv = (e) => { if (String(e.type).startsWith('r13.semi.')) semiHits += 1; };
    hubBus.on('hub-event', onSemiEv);
    try {
      // R13-P2-3: CREATE TRIGGER with new.end, CASE ... END, and new."begin"
      semiDb.exec(`
        BEGIN;
        CREATE TABLE r13_audit(v INTEGER);
        CREATE TABLE r13_src("end" INTEGER, "case" INTEGER, "begin" INTEGER);
        CREATE /* c */ TRIGGER r13_end_col AFTER INSERT ON r13_src
        WHEN new."begin" > 0
        BEGIN
          INSERT INTO r13_audit SELECT new.end;
          INSERT INTO r13_audit SELECT CASE WHEN new."case" > 0 THEN new.end + 1 ELSE 0 END;
        END;
        INSERT INTO r13_src VALUES (42, 1, 1);
        COMMIT;
      `);
      assert.equal(semiDb.isTransaction, false);
      assert.deepEqual(semiDb.prepare('SELECT v FROM r13_audit ORDER BY rowid ASC').all().map((r) => r.v), [42, 43]);

      // R13-P2-2: Leading semicolons in prepare().iterate()
      logEvent(semiDb, { eventType: 'r13.semi.base', actor: 'test', payload: { seq: 0 } });
      const hitsBeforeLeadBegin = semiHits;
      const beginSemiIter = semiDb.prepare('; BEGIN').iterate();
      assert.equal(semiDb.isTransaction, false);
      beginSemiIter.next();
      assert.equal(semiDb.isTransaction, true);

      let semiSseBuf = '';
      let semiReq;
      await new Promise((resolve, reject) => {
        semiReq = http.get({ host: '127.0.0.1', port: semiPort, path: '/api/events/stream', headers: { Host: `127.0.0.1:${semiPort}` } }, (res) => {
          res.on('data', (c) => {
            semiSseBuf += c.toString('utf8');
            if (semiSseBuf.includes('"type":"connected"')) resolve();
          });
        });
        semiReq.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      });

      logEvent(semiDb, { eventType: 'r13.semi.delta', actor: 'test', payload: { seq: 1 } });
      assert.equal(semiHits, hitsBeforeLeadBegin);
      assert.equal(semiSseBuf.includes('r13.semi.delta'), false);

      // REST /api/events must serve pre-TX committed base and hide uncommitted delta
      const restPre = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: semiPort, path: '/api/events?limit=20', headers: { Host: `127.0.0.1:${semiPort}` } }, (res) => {
          let s = '';
          res.on('data', (d) => { s += d; });
          res.on('end', () => resolve(JSON.parse(s)));
        }).on('error', reject);
      });
      assert.equal(restPre.events.some((e) => e.event_type === 'r13.semi.base'), true);
      assert.equal(restPre.events.some((e) => e.event_type === 'r13.semi.delta'), false);

      const commitSemiIter = semiDb.prepare(' ; ; -- lead\n /* block */ ; COMMIT').iterate();
      commitSemiIter.next();
      assert.equal(semiDb.isTransaction, false);
      assert.equal(semiHits, hitsBeforeLeadBegin + 1);
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(semiSseBuf.includes('r13.semi.delta'), true);
      semiReq.destroy();

      // '; ROLLBACK' suppresses uncommitted event
      semiDb.prepare('; BEGIN').iterate().next();
      logEvent(semiDb, { eventType: 'r13.semi.rb', actor: 'test', payload: { seq: 2 } });
      semiDb.prepare(' ; ROLLBACK').iterate().next();
      assert.equal(semiDb.isTransaction, false);
      assert.equal(semiDb.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'r13.semi.rb'").get().n, 0);
      assert.equal(semiHits, hitsBeforeLeadBegin + 1);
    } finally {
      hubBus.off('hub-event', onSemiEv);
      try { if (semiDb.isTransaction) semiDb.exec('ROLLBACK;'); } catch {}
      await semiDash.shutdown({ drainMs: 10 });
      semiDb.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 14/15 Adversarial Remediations (3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r14-15-');
  const repoRoot = path.resolve(import.meta.dirname, '..');

  try {
    // ------------------------------------------------------------------
    // 1. R14-P1-1 (a): Outer caller TX open during generic-cli completion defers external Mail release until COMMIT (or skips on ROLLBACK)
    // ------------------------------------------------------------------
    const txProj = path.join(tmp.ws, 'r14-tx-proj');
    fs.mkdirSync(txProj, { recursive: true });
    const txDbPath = path.join(tmp.root, 'r14-outer-tx.sqlite');
    const txDb = openHubDb(txDbPath);
    txDb.exec('PRAGMA busy_timeout = 200;');
    seedAgents(txDb);
    registerAgent(txDb, { agentId: 'r14cli', name: 'R14Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });
    const readerConn = new DatabaseSync(txDbPath);
    readerConn.exec('PRAGMA busy_timeout = 200;');

    try {
      // (i) Outer TX ROLLBACK -> external Mail release MUST stay 0, task reverts to running, cleanup ledger stays empty
      let rbRelCalls = 0;
      const outRb = await dispatchBackgroundTask(txDb, {
        taskId: 'r14_tx_rb',
        member: 'r14cli',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Outer TX rollback test',
        reservePaths: ['rb.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
        releaseMailPaths: async () => { rbRelCalls += 1; return { synced: true }; },
        runGenericCli: async () => {
          txDb.exec('BEGIN;');
          return { stdout: 'ok', exitCode: 0 };
        },
      });
      assert.equal(outRb.state, 'completed');
      assert.equal(readerConn.prepare("SELECT state FROM tasks WHERE task_id = 'r14_tx_rb'").get()?.state, 'running');
      assert.equal(rbRelCalls, 0);

      txDb.exec('ROLLBACK;');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(txDb.prepare("SELECT state FROM tasks WHERE task_id = 'r14_tx_rb'").get()?.state, 'running');
      assert.equal(txDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_tx_rb'").get().n, 0);
      assert.equal(rbRelCalls, 0);

      // (ii) Outer TX COMMIT -> external Mail release waits until COMMIT, then releases [41, 42] once and clears ledger
      let cmtRelCalls = 0;
      let cmtRelIds = null;
      const outCmt = await dispatchBackgroundTask(txDb, {
        taskId: 'r14_tx_cmt',
        member: 'r14cli',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Outer TX commit test',
        reservePaths: ['cmt.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
        releaseMailPaths: async (arg) => {
          cmtRelCalls += 1;
          cmtRelIds = arg.reservationIds;
          assert.equal(arg.requireReservationIds, true);
          return { synced: true };
        },
        runGenericCli: async () => {
          txDb.exec('BEGIN;');
          return { stdout: 'ok', exitCode: 0 };
        },
      });
      assert.equal(outCmt.state, 'completed');
      assert.equal(readerConn.prepare("SELECT state FROM tasks WHERE task_id = 'r14_tx_cmt'").get()?.state, 'running');
      assert.equal(cmtRelCalls, 0);

      txDb.exec('COMMIT;');
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(readerConn.prepare("SELECT state FROM tasks WHERE task_id = 'r14_tx_cmt'").get()?.state, 'completed');
      assert.equal(cmtRelCalls, 1);
      assert.deepEqual(cmtRelIds, [41, 42]);
      assert.equal(txDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_tx_cmt'").get().n, 0);

      // ------------------------------------------------------------------
      // 2. R14-P1-1 (b): SAVEPOINT inside outer TX rolls back task terminal update if cleanup insert fails
      // ------------------------------------------------------------------
      const dshSp = await dispatchBackgroundTask(txDb, {
        taskId: 'r14_sp_dsh',
        member: 'dsh',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Savepoint rollback on cleanup failure',
        reservePaths: ['sp.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 51 }], has_conflicts: false }),
        callBaton: async () => ({ run_id: 'r14-run-sp' }),
      });
      assert.equal(dshSp.state, 'running');

      txDb.exec("CREATE TEMP TRIGGER r14_fail_cleanup BEFORE INSERT ON pre_send_lease_cleanups WHEN NEW.task_id = 'r14_sp_dsh' BEGIN SELECT RAISE(ABORT, 'r14 cleanup fail'); END;");
      txDb.exec('BEGIN;');
      await assert.rejects(
        () => pollBackgroundTask(txDb, 'r14_sp_dsh', { waitSec: 0 }, {
          callBaton: async () => ({ state: 'completed', result: 'ok' }),
        }),
        /r14 cleanup fail/,
      );
      txDb.exec('COMMIT;');
      txDb.exec('DROP TRIGGER r14_fail_cleanup;');
      assert.equal(txDb.prepare("SELECT state FROM tasks WHERE task_id = 'r14_sp_dsh'").get()?.state, 'running');
      assert.equal(txDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_sp_dsh'").get().n, 0);
    } finally {
      try { if (txDb.isTransaction) txDb.exec('ROLLBACK;'); } catch {}
      readerConn.close();
      txDb.close();
    }

    // ------------------------------------------------------------------
    // 3. R14-P1-2: Concurrent recovery vs task process never double-releases or deletes in-flight claim
    // ------------------------------------------------------------------
    const raceDb = openHubDb(':memory:');
    registerAgent(raceDb, { agentId: 'r14cli', name: 'R14Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });
    const helperChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { windowsHide: true });
    const remotePid = helperChild.pid;
    let onRaceCompleted = null;
    try {
      // (a) known_ids claimed by remote alive PID during task.completed -> task process skips release & preserves row
      let remoteIdsCalls = 0;
      onRaceCompleted = (ev) => {
        if (ev.type === 'task.completed' && ev.task_id === 'r14_race_ids') {
          raceDb.prepare(`
            UPDATE pre_send_lease_cleanups
            SET in_flight_pid = ?, in_flight_at = ?, in_flight_token = 'tok-remote-r14'
            WHERE task_id = 'r14_race_ids'
          `).run(remotePid, new Date().toISOString());
        }
      };
      hubBus.on('hub-event', onRaceCompleted);
      const outIdsRace = await dispatchBackgroundTask(raceDb, {
        taskId: 'r14_race_ids',
        member: 'r14cli',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Remote PID in_flight known_ids race',
        reservePaths: ['race-ids.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 71 }, { id: 72 }], has_conflicts: false }),
        releaseMailPaths: async () => { remoteIdsCalls += 1; return { synced: true }; },
        runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
      });
      hubBus.off('hub-event', onRaceCompleted);
      onRaceCompleted = null;
      assert.equal(outIdsRace.state, 'completed');
      assert.equal(remoteIdsCalls, 0);
      const keptRow = raceDb.prepare("SELECT in_flight_pid, in_flight_token FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_ids'").get();
      assert.equal(keptRow?.in_flight_pid, remotePid);
      assert.equal(keptRow?.in_flight_token, 'tok-remote-r14');
      raceDb.prepare("UPDATE pre_send_lease_cleanups SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL WHERE task_id = 'r14_race_ids'").run();
      reconcilePreSendDispatchRollbacks(raceDb);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(remoteIdsCalls, 1);
      assert.equal(raceDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_ids'").get().n, 0);

      // (b) Same-process paused recovery -> task process awaits existing in-flight release (1 call total) & keeps row until completion
      let sameCalls = 0;
      let resumePausedRec = null;
      const pausedRecPromise = new Promise((r) => { resumePausedRec = r; });
      let enteredRec = null;
      const recEnteredPromise = new Promise((r) => { enteredRec = r; });
      onRaceCompleted = (ev) => {
        if (ev.type === 'task.completed' && ev.task_id === 'r14_race_same') {
          reconcilePreSendDispatchRollbacks(raceDb, {
            releaseMailPaths: async (arg) => {
              sameCalls += 1;
              assert.deepEqual(arg.reservationIds, [81]);
              enteredRec();
              await pausedRecPromise;
              return { synced: true };
            },
          });
        }
      };
      hubBus.on('hub-event', onRaceCompleted);
      const taskDispatchPromise = dispatchBackgroundTask(raceDb, {
        taskId: 'r14_race_same',
        member: 'r14cli',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Paused recovery vs task process race',
        reservePaths: ['race-same.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 81 }], has_conflicts: false }),
        releaseMailPaths: async () => { sameCalls += 1; return { synced: true }; },
        runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
      });
      await recEnteredPromise;
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(sameCalls, 1);
      assert.equal(raceDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_same'").get().n, 1);
      resumePausedRec();
      await taskDispatchPromise;
      hubBus.off('hub-event', onRaceCompleted);
      onRaceCompleted = null;
      assert.equal(sameCalls, 1);
      assert.equal(raceDb.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_same'").get().n, 0);

      // (c) legacy_path_only claimed by live remote PID -> task process keeps placeholder & blocks new overlapping dispatch
      let legTaskRelCalls = 0;
      onRaceCompleted = (ev) => {
        if (ev.type === 'task.completed' && ev.task_id === 'r14_race_leg') {
          raceDb.prepare(`
            UPDATE pre_send_lease_cleanups
            SET in_flight_pid = ?, in_flight_at = ?, in_flight_token = 'tok-legacy-r14'
            WHERE task_id = 'r14_race_leg'
          `).run(remotePid, new Date().toISOString());
        }
      };
      hubBus.on('hub-event', onRaceCompleted);
      const outLegRace = await dispatchBackgroundTask(raceDb, {
        taskId: 'r14_race_leg',
        member: 'r14cli',
        role: 'tester',
        projectDir: txProj,
        prompt: 'Legacy path_only in_flight race',
        reservePaths: ['shared-leg.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
        releaseMailPaths: async () => { legTaskRelCalls += 1; return { synced: true }; },
        runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
      });
      hubBus.off('hub-event', onRaceCompleted);
      onRaceCompleted = null;
      assert.equal(outLegRace.state, 'completed');
      assert.equal(legTaskRelCalls, 0);
      assert.equal(raceDb.prepare("SELECT in_flight_token FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_leg'").get()?.in_flight_token, 'tok-legacy-r14');

      await assert.rejects(
        () => dispatchBackgroundTask(raceDb, {
          taskId: 'r14_blocked_by_inflight',
          member: 'r14cli',
          role: 'tester',
          projectDir: txProj,
          prompt: 'Should be blocked while remote recovery placeholder is live',
          reservePaths: ['shared-leg.mjs'],
          injectGuardrails: false,
        }, { workspaceRoot: tmp.ws }),
        /MAIL_LEASE_RELEASE_IN_FLIGHT/,
      );
      raceDb.prepare("DELETE FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_leg'").run();
    } finally {
      if (onRaceCompleted) hubBus.off('hub-event', onRaceCompleted);
      try { helperChild.kill(); } catch {}
      raceDb.close();
    }

    // ------------------------------------------------------------------
    // 4. R14-P2: Legacy Room claim ('Task <id>') recovers on terminal crash while protecting subsequent holders
    // ------------------------------------------------------------------
    const legRoomProj = path.join(tmp.ws, 'r14-leg-room-proj');
    fs.mkdirSync(legRoomProj, { recursive: true });
    const legRoomDbPath = path.join(tmp.root, 'r14-leg-room.sqlite');
    const legRoomInit = openHubDb(legRoomDbPath);
    try {
      await createCollabRoom(legRoomInit, {
        name: 'r14-leg-room',
        projectDir: legRoomProj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      registerAgent(legRoomInit, { agentId: 'r14cli', name: 'R14Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });
    } finally {
      legRoomInit.close();
    }

    const legCrashScript = [
      "import { openHubDb } from './src/db.mjs';",
      "import { hubBus } from './src/event-bus.mjs';",
      "import { dispatchBackgroundTask } from './src/executors.mjs';",
      'const db = openHubDb(process.env.FIX_DB);',
      "hubBus.on('hub-event', (ev) => { if (ev.type === 'task.completed' && ev.task_id === 'r14_leg_crash') process.exit(0); });",
      "await dispatchBackgroundTask(db, { taskId: 'r14_leg_crash', member: 'r14cli', role: 'tester', projectDir: process.env.FIX_PROJ, prompt: 'legacy room claim crash', reservePaths: ['leg.mjs'], injectGuardrails: false }, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => ({ synced: false, has_conflicts: false }), runGenericCli: async () => { db.prepare(\"UPDATE room_claims SET notes = 'Task r14_leg_crash' WHERE notes LIKE 'Task r14_leg_crash #%'\").run(); return { stdout: 'ok', exitCode: 0 }; } });",
    ].join(' ');
    const crLeg = spawnSync(process.execPath, ['--input-type=module', '-e', legCrashScript], {
      cwd: repoRoot,
      env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: legRoomDbPath, FIX_DB: legRoomDbPath, FIX_WS: tmp.ws, FIX_PROJ: legRoomProj },
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(crLeg.status, 0, crLeg.stderr);

    const legRoomRec = openHubDb(legRoomDbPath);
    try {
      assert.equal(legRoomRec.prepare("SELECT state FROM tasks WHERE task_id = 'r14_leg_crash'").get()?.state, 'completed');
      const legCleanup = legRoomRec.prepare("SELECT kind, expected_notes, claim_id FROM pre_send_lease_cleanups WHERE task_id = 'r14_leg_crash'").get();
      assert.equal(legCleanup?.kind, 'room_claim');
      assert.equal(legCleanup?.expected_notes, 'Task r14_leg_crash');
      reconcilePreSendDispatchRollbacks(legRoomRec);
      assert.equal(legRoomRec.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(legCleanup.claim_id)?.status, 'released');
      assert.equal(legRoomRec.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_leg_crash'").get().n, 0);

      // (b) Subsequent-holder protection: stale legacy cleanup must NEVER release claim now owned by another agent/task/scope
      const roomRow = legRoomRec.prepare('SELECT room_id FROM room_claims WHERE claim_id = ?').get(legCleanup.claim_id);
      const nowIso = new Date().toISOString();
      const expIso = new Date(Date.now() + 600000).toISOString();
      legRoomRec.prepare(`
        INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at)
        VALUES ('clm-r14-next', ?, 'next.mjs', 'other_agent', 'other_scope', ?, 'active', 'Task other_task', ?, ?)
      `).run(roomRow.room_id, expIso, nowIso, nowIso);
      legRoomRec.prepare(`
        INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, claim_id, task_scope, expected_notes, created_at)
        VALUES ('room:legacy:r14_stale_leg:clm-r14-next', 'r14_stale_leg', '', 'room_claim', '', 'r14cli', 'clm-r14-next', 'orig_scope', 'Task r14_stale_leg', ?)
      `).run(nowIso);
      reconcilePreSendDispatchRollbacks(legRoomRec);
      assert.equal(legRoomRec.prepare("SELECT status FROM room_claims WHERE claim_id = 'clm-r14-next'").get()?.status, 'active');
      assert.equal(legRoomRec.prepare("SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r14_stale_leg'").get().n, 0);
    } finally {
      legRoomRec.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 15/16 Adversarial Remediations (2 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r15-16-');
  const roomProj = path.join(tmp.ws, 'r15-reenter-room');
  fs.mkdirSync(roomProj, { recursive: true });

  try {
    // ------------------------------------------------------------------
    // 1. R15-P1: Synchronous onDbTransactionSettled re-entrancy on Mail claim COMMIT never double-releases
    // ------------------------------------------------------------------
    for (const [label, idsJson] of [['known_ids', '[41]'], ['legacy_path_only', '[]']]) {
      const db = openHubDb(':memory:');
      seedAgents(db);
      let unsub = null;
      let resumeRelease = null;
      try {
        const cleanId = `mail:r15-re-${label}`;
        const taskId = `r15_re_${label}`;
        const tok = `r15-re-${label}`;
        db.prepare(`
          INSERT INTO pre_send_lease_cleanups (
            clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at
          ) VALUES (?, ?, ?, 'mail_lease', ?, 'dsh', '["reenter.mjs"]', ?, '2026-01-01T00:00:00.000Z')
        `).run(cleanId, taskId, tok, roomProj, idsJson);

        let calls = 0;
        let nested = 0;
        let markEntered = null;
        const enteredPromise = new Promise((r) => { markEntered = r; });
        const pausePromise = new Promise((r) => { resumeRelease = r; });
        const dep = {
          releaseMailPaths: async (arg) => {
            calls += 1;
            if (label === 'known_ids') {
              assert.deepEqual(arg.reservationIds, [41]);
              assert.equal(arg.requireReservationIds, true);
            }
            markEntered();
            await pausePromise;
            return { synced: true };
          },
        };

        unsub = onDbTransactionSettled(db, () => {
          const rowTok = db.prepare('SELECT in_flight_token FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId)?.in_flight_token;
          if (!rowTok) return;
          unsub();
          unsub = null;
          nested += 1;
          reconcilePreSendDispatchRollbacks(db, dep);
        });

        reconcilePreSendDispatchRollbacks(db, dep);
        await enteredPromise;
        await new Promise((r) => setImmediate(r));

        assert.equal(nested, 1);
        assert.equal(calls, 1, `re-entrant COMMIT hook must not trigger a second release for ${label}`);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId).n, 1);

        let overlapPromise = null;
        let overlapReserveCalls = 0;
        let overlapDone = false;
        if (label === 'legacy_path_only') {
          overlapPromise = dispatchBackgroundTask(db, {
            taskId: 'r15_overlap_blk',
            member: 'dsh',
            role: 'tester',
            projectDir: roomProj,
            prompt: 'Overlapping dispatch must wait until re-entrant path release finishes',
            reservePaths: ['reenter.mjs'],
            injectGuardrails: false,
          }, {
            workspaceRoot: tmp.ws,
            reserveMailPaths: async () => { overlapReserveCalls += 1; return { synced: true, has_conflicts: false }; },
            callBaton: async () => ({ run_id: 'r15-overlap-ok' }),
          }).then((res) => { overlapDone = true; return res; });
          await new Promise((r) => setTimeout(r, 25));
          assert.equal(overlapDone, false);
          assert.equal(overlapReserveCalls, 0);
        }

        resumeRelease();
        resumeRelease = null;
        if (overlapPromise) {
          const ov = await overlapPromise;
          assert.equal(ov.state, 'running');
          assert.equal(overlapReserveCalls, 1);
        } else {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(calls, 1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId).n, 0);
      } finally {
        if (resumeRelease) resumeRelease();
        if (unsub) unsub();
        db.close();
      }
    }

    // ------------------------------------------------------------------
    // 2. R15-P2: ROOM-LOG.md & CLAIMS.md never leak uncommitted or rolled-back TX mutations
    // ------------------------------------------------------------------
    const r15Db = openHubDb(':memory:');
    seedAgents(r15Db);
    try {
      await createCollabRoom(r15Db, {
        name: 'r15-room-tx',
        projectDir: roomProj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });

      const dshTask = await dispatchBackgroundTask(r15Db, {
        taskId: 'r15_room_log_tx',
        member: 'dsh',
        role: 'tester',
        projectDir: roomProj,
        prompt: 'Verify ROOM-LOG.md outer TX consistency',
        reservePaths: ['log-tx.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 92 }], has_conflicts: false }),
        callBaton: async () => ({ run_id: 'run-r15-room' }),
      });
      assert.equal(dshTask.state, 'running');

      const logPath = path.join(roomProj, 'ROOM-LOG.md');
      const claimsPath = path.join(roomProj, 'CLAIMS.md');
      const preRollLog = fs.readFileSync(logPath, 'utf8');
      assert.equal(fs.readFileSync(claimsPath, 'utf8').includes('log-tx.mjs'), true);

      // (a) Outer TX ROLLBACK leaves 0 completion entries in ROOM-LOG.md and preserves active claim
      r15Db.exec('BEGIN;');
      const polledRb = await pollBackgroundTask(r15Db, 'r15_room_log_tx', { waitSec: 0 }, {
        callBaton: async () => ({ state: 'completed', final_text: 'done' }),
      });
      assert.equal(polledRb.state, 'completed');
      assert.equal(fs.readFileSync(logPath, 'utf8'), preRollLog, 'ROOM-LOG.md must not append before outer COMMIT');

      r15Db.exec('ROLLBACK;');
      assert.equal(r15Db.prepare("SELECT state FROM tasks WHERE task_id = 'r15_room_log_tx'").get()?.state, 'running');
      assert.equal(r15Db.prepare("SELECT status FROM room_claims WHERE claim_id = ?").get(dshTask.meta.room_claims[0].claim_id)?.status, 'active');
      assert.equal(r15Db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE message LIKE '%r15_room_log_tx%' AND kind = 'completed'").get().n, 0);
      assert.equal(fs.readFileSync(logPath, 'utf8'), preRollLog, 'ROOM-LOG.md must have 0 completion lines after ROLLBACK');
      const claimsAfterRollback = fs.readFileSync(claimsPath, 'utf8');
      assert.equal(claimsAfterRollback.includes('| active |'), true);
      assert.equal(claimsAfterRollback.includes('| released |'), false);

      // (b) Outer TX COMMIT releases claim & writes exact 1 completion line after COMMIT
      r15Db.exec('BEGIN;');
      await pollBackgroundTask(r15Db, 'r15_room_log_tx', { waitSec: 0 }, {
        callBaton: async () => ({ state: 'completed', final_text: 'done' }),
      });
      assert.equal(fs.readFileSync(logPath, 'utf8'), preRollLog);

      r15Db.exec('COMMIT;');
      assert.equal(r15Db.prepare("SELECT state FROM tasks WHERE task_id = 'r15_room_log_tx'").get()?.state, 'completed');
      assert.equal(r15Db.prepare("SELECT status FROM room_claims WHERE claim_id = ?").get(dshTask.meta.room_claims[0].claim_id)?.status, 'released');
      assert.equal(r15Db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE message LIKE '%r15_room_log_tx%' AND kind = 'completed'").get().n, 1);
      const afterCommitLog = fs.readFileSync(logPath, 'utf8');
      const compLines = afterCommitLog.split(/\r?\n/).filter((l) => l.includes('r15_room_log_tx') && l.includes('(completed)'));
      assert.equal(compLines.length, 1);
      const claimsAfterCommit = fs.readFileSync(claimsPath, 'utf8');
      assert.equal(claimsAfterCommit.includes('| released |'), true);
      assert.equal(claimsAfterCommit.includes('| active |'), false);

      // (c) Inner SAVEPOINT rollback inside committed outer TX discards undone ROOM-LOG entry and keeps committed entry
      r15Db.exec('BEGIN; SAVEPOINT r15_sp;');
      appendRoomLog(r15Db, { roomId: 'r15-room-tx', actor: 'dsh', kind: 'note', message: 'savepoint_undone' });
      r15Db.exec('ROLLBACK TO SAVEPOINT r15_sp; RELEASE SAVEPOINT r15_sp;');
      appendRoomLog(r15Db, { roomId: 'r15-room-tx', actor: 'dsh', kind: 'note', message: 'savepoint_kept' });
      r15Db.exec('COMMIT;');
      const spLog = fs.readFileSync(logPath, 'utf8');
      assert.equal(spLog.includes('savepoint_undone'), false);
      assert.equal(spLog.includes('savepoint_kept'), true);
    } finally {
      try { if (r15Db.isTransaction) r15Db.exec('ROLLBACK;'); } catch {}
      r15Db.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 16/17 Adversarial Remediations (3 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r16-');
  const origAppendFileSync = fs.appendFileSync;
  try {
    const r16Db = openHubDb(path.join(tmp.root, 'r16.db'));
    seedAgents(r16Db);
    try {
      const roomProj = path.join(tmp.ws, 'r16-room-proj');
      fs.mkdirSync(roomProj, { recursive: true });
      await createCollabRoom(r16Db, {
        name: 'r16-room-proj',
        projectDir: roomProj,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const logPath = path.join(roomProj, 'ROOM-LOG.md');

      // Ensure initial (init) row was created with file_synced = 1 and never duplicates
      const initRow = r16Db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'init'").get();
      assert.equal(Number(initRow?.file_synced), 1);

      // 1. R16-P2-1: Inner savepoint rollback + same-ms identical retry across 24 transactions -> 24 DB rows & exact 24 Markdown lines
      const fixedPayload = 'savepoint_same_ms_retry';
      for (let i = 0; i < 24; i += 1) {
        r16Db.exec('BEGIN; SAVEPOINT sp_dup;');
        appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: fixedPayload });
        r16Db.exec('ROLLBACK TO SAVEPOINT sp_dup; RELEASE SAVEPOINT sp_dup;');
        appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: fixedPayload });
        r16Db.exec('COMMIT;');
      }
      assert.equal(
        r16Db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r16-room-proj' AND message = ?").get(fixedPayload).n,
        24,
      );
      assert.equal(
        r16Db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r16-room-proj' AND message = ? AND file_synced = 1").get(fixedPayload).n,
        24,
      );
      const spLines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((l) => l.includes(fixedPayload));
      assert.equal(spLines.length, 24, `expected 24 lines after 24 savepoint retries, got ${spLines.length}`);
      const initLines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter((l) => l.includes('(init)'));
      assert.equal(initLines.length, 1);

      // 2a. R16-P2-2a: Transient EBUSY mid-batch pauses remaining rows at file_synced=0 and preserves exact order on catch-up
      let faultedEbusy = false;
      fs.appendFileSync = function patchedAppend(targetPath, data, opts) {
        if (!faultedEbusy && String(targetPath).endsWith('ROOM-LOG.md') && String(data).includes('ebusy_fail_2')) {
          faultedEbusy = true;
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        }
        return origAppendFileSync.call(this, targetPath, data, opts);
      };
      try {
        r16Db.exec('BEGIN;');
        appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: 'ebusy_ok_1' });
        appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: 'ebusy_fail_2' });
        appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: 'ebusy_after_3' });
        r16Db.exec('COMMIT;');
      } finally {
        fs.appendFileSync = origAppendFileSync;
      }
      assert.equal(faultedEbusy, true);
      const midEbusyContent = fs.readFileSync(logPath, 'utf8');
      assert.equal(midEbusyContent.includes('ebusy_ok_1'), true);
      assert.equal(midEbusyContent.includes('ebusy_fail_2'), false);
      assert.equal(midEbusyContent.includes('ebusy_after_3'), false);
      assert.equal(r16Db.prepare("SELECT file_synced FROM room_log WHERE message = 'ebusy_ok_1'").get()?.file_synced, 1);
      assert.equal(r16Db.prepare("SELECT file_synced FROM room_log WHERE message = 'ebusy_fail_2'").get()?.file_synced, 0);
      assert.equal(r16Db.prepare("SELECT file_synced FROM room_log WHERE message = 'ebusy_after_3'").get()?.file_synced, 0);

      appendRoomLog(r16Db, { roomId: 'r16-room-proj', actor: 'dsh', kind: 'note', message: 'ebusy_next_4' });
      const healedEbusy = fs.readFileSync(logPath, 'utf8');
      for (const m of ['ebusy_ok_1', 'ebusy_fail_2', 'ebusy_after_3', 'ebusy_next_4']) {
        assert.equal(healedEbusy.split(m).length - 1, 1, `expected ${m} once in ROOM-LOG.md`);
        assert.equal(r16Db.prepare('SELECT file_synced FROM room_log WHERE message = ?').get(m)?.file_synced, 1);
      }
      assert.ok(healedEbusy.indexOf('ebusy_ok_1') < healedEbusy.indexOf('ebusy_fail_2'));
      assert.ok(healedEbusy.indexOf('ebusy_fail_2') < healedEbusy.indexOf('ebusy_after_3'));
      assert.ok(healedEbusy.indexOf('ebusy_after_3') < healedEbusy.indexOf('ebusy_next_4'));

      // 3. R16-P2-3: Outer TX DSH completion COMMIT writes (completed) before (release), matching SQLite room_log.id order
      await dispatchBackgroundTask(r16Db, {
        taskId: 'r16_order_tx',
        member: 'dsh',
        role: 'tester',
        projectDir: roomProj,
        prompt: 'Verify ROOM-LOG.md completed -> release ordering',
        reservePaths: ['order-tx.mjs'],
        injectGuardrails: false,
      }, {
        workspaceRoot: tmp.ws,
        reserveMailPaths: async () => ({ synced: true, granted: [{ id: 93 }], has_conflicts: false }),
        callBaton: async () => ({ run_id: 'run-r16-order' }),
      });

      r16Db.exec('BEGIN;');
      const polledOrder = await pollBackgroundTask(r16Db, 'r16_order_tx', { waitSec: 0 }, {
        callBaton: async () => ({ state: 'completed', final_text: 'done' }),
      });
      assert.equal(polledOrder.state, 'completed');
      r16Db.exec('COMMIT;');

      const compRow = r16Db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'completed' AND message LIKE '%r16_order_tx%'").get();
      const relRow = r16Db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'release' AND message LIKE '%order-tx.mjs%'").get();
      assert.ok(compRow && relRow);
      assert.equal(compRow.file_synced, 1);
      assert.equal(relRow.file_synced, 1);
      assert.ok(compRow.id < relRow.id, `expected completed id ${compRow.id} < release id ${relRow.id}`);

      const orderedLines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
      const compLineIdx = orderedLines.findIndex((l) => l.includes('(completed)') && l.includes('r16_order_tx'));
      const relLineIdx = orderedLines.findIndex((l) => l.includes('(release)') && l.includes('order-tx.mjs'));
      assert.ok(compLineIdx >= 0 && relLineIdx >= 0 && compLineIdx < relLineIdx, `expected completed line (${compLineIdx}) before release line (${relLineIdx})`);
    } finally {
      fs.appendFileSync = origAppendFileSync;
      try { if (r16Db.isTransaction) r16Db.exec('ROLLBACK;'); } catch {}
      r16Db.close();
    }

    // 2b. R16-P2-2b: Subprocess process.exit(0) inside committed room.logged event never loses entry across reopen
    const crashDbPath = path.join(tmp.root, 'r16-crash.db');
    const crashRoomDir = path.join(tmp.ws, 'r16-crash-room');
    fs.mkdirSync(crashRoomDir, { recursive: true });
    const seedCrashDb = openHubDb(crashDbPath);
    try {
      await createCollabRoom(seedCrashDb, {
        name: 'r16-crash-room',
        projectDir: crashRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    } finally {
      seedCrashDb.close();
    }

    const childScript = `
      const { openHubDb } = await import(process.env.R16_MOD_DB);
      const { hubBus } = await import(process.env.R16_MOD_BUS);
      const { appendRoomLog } = await import(process.env.R16_MOD_ROOM);
      const db = openHubDb(process.env.R16_DB_PATH);
      hubBus.on('hub-event', (ev) => {
        if (ev.type === 'room.logged' && ev.payload?.message === 'crash_in_room_logged') {
          process.stdout.write('EXITED_ON_ROOM_LOGGED\\n');
          process.exit(0);
        }
      });
      db.exec('BEGIN;');
      appendRoomLog(db, { roomId: 'r16-crash-room', actor: 'dsh', kind: 'note', message: 'crash_in_room_logged' });
      db.exec('COMMIT;');
    `;
    const childRes = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: process.cwd(),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        R16_DB_PATH: crashDbPath,
        R16_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
        R16_MOD_BUS: pathToFileURL(path.resolve(process.cwd(), 'src/event-bus.mjs')).href,
        R16_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
      },
    });
    assert.equal(childRes.status, 0, `child failed: ${childRes.stderr}`);
    assert.equal(childRes.stdout.includes('EXITED_ON_ROOM_LOGGED'), true);

    const crashLogPath = path.join(crashRoomDir, 'ROOM-LOG.md');
    assert.equal(fs.readFileSync(crashLogPath, 'utf8').includes('crash_in_room_logged'), false);

    const reopenedDb = openHubDb(crashDbPath);
    try {
      const crashedRow = reopenedDb.prepare("SELECT id, file_synced FROM room_log WHERE message = 'crash_in_room_logged'").get();
      assert.ok(crashedRow);
      assert.equal(crashedRow.file_synced, 0);

      appendRoomLog(reopenedDb, { roomId: 'r16-crash-room', actor: 'dsh', kind: 'note', message: 'post_reopen_after_crash' });
      const healedCrash = fs.readFileSync(crashLogPath, 'utf8');
      assert.equal(healedCrash.split('crash_in_room_logged').length - 1, 1);
      assert.equal(healedCrash.split('post_reopen_after_crash').length - 1, 1);
      assert.ok(healedCrash.indexOf('crash_in_room_logged') < healedCrash.indexOf('post_reopen_after_crash'));
      assert.equal(reopenedDb.prepare("SELECT file_synced FROM room_log WHERE message = 'crash_in_room_logged'").get()?.file_synced, 1);
      assert.equal(reopenedDb.prepare("SELECT file_synced FROM room_log WHERE message = 'post_reopen_after_crash'").get()?.file_synced, 1);
    } finally {
      reopenedDb.close();
    }

    // Verify legacy pre-file_synced DB upgrade backfills historical rows without duplicating on append
    const legacyDbPath = path.join(tmp.root, 'r16-legacy.db');
    const legacyRoomDir = path.join(tmp.ws, 'r16-legacy-room');
    fs.mkdirSync(legacyRoomDir, { recursive: true });
    const legacyInitAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(legacyRoomDir, 'ROOM-LOG.md'),
      `# Room Activity Log (Append-Only) — r16-legacy-room\n\n- \`${legacyInitAt}\` [collab-hub] (init) **Room Initialized**: legacy\n`,
      'utf8',
    );
    const rawLegacy = new DatabaseSync(legacyDbPath);
    try {
      rawLegacy.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawLegacy.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
        VALUES ('room_r16-legacy-room', 'r16-legacy-room', ?, 'legacy', '[]', ?, ?)
      `).run(legacyRoomDir, legacyInitAt, legacyInitAt);
      rawLegacy.prepare(`
        INSERT INTO room_log (room_id, actor, kind, message, created_at)
        VALUES ('room_r16-legacy-room', 'collab-hub', 'note', 'legacy_already_written', ?)
      `).run(legacyInitAt);
      fs.appendFileSync(path.join(legacyRoomDir, 'ROOM-LOG.md'), `- \`${legacyInitAt}\` [collab-hub] (note) legacy_already_written\n`, 'utf8');
    } finally {
      rawLegacy.close();
    }

    const upgradedDb = openHubDb(legacyDbPath);
    try {
      assert.equal(upgradedDb.prepare("SELECT file_synced FROM room_log WHERE message = 'legacy_already_written'").get()?.file_synced, 2);
      appendRoomLog(upgradedDb, { roomId: 'r16-legacy-room', actor: 'dsh', kind: 'note', message: 'after_legacy_upgrade' });
      assert.equal(upgradedDb.prepare("SELECT file_synced FROM room_log WHERE message = 'legacy_already_written'").get()?.file_synced, 1);
      const upgradedLog = fs.readFileSync(path.join(legacyRoomDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(upgradedLog.split('legacy_already_written').length - 1, 1);
      assert.equal(upgradedLog.split('after_legacy_upgrade').length - 1, 1);
    } finally {
      upgradedDb.close();
    }
  } finally {
    fs.appendFileSync = origAppendFileSync;
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 17/18 Adversarial Remediations (3 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r17-');
  const waitExit = (child) => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  try {
    // 1. R17-P2-1: Cross-process CLAIMS.md read-render-rename-clear-dirty serialization
    const raceDbPath = path.join(tmp.root, 'r17-race.db');
    const raceRoomDir = path.join(tmp.ws, 'r17-race-room');
    const readyFlag = path.join(tmp.root, 'child-a-before-rename.flag');
    fs.mkdirSync(raceRoomDir, { recursive: true });
    let initialClaimId = null;
    const seedRaceDb = openHubDb(raceDbPath);
    try {
      await createCollabRoom(seedRaceDb, {
        name: 'r17-race-room',
        projectDir: raceRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const cl = claimRoomPath(seedRaceDb, {
        roomId: 'r17-race-room',
        pathGlob: 'race-file.mjs',
        ownerAgent: 'dsh',
      });
      initialClaimId = cl.claim_id;
    } finally {
      seedRaceDb.close();
    }

    const childAScript = `
      const fs = await import('node:fs');
      const origRename = fs.default.renameSync;
      const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      let paused = false;
      fs.default.renameSync = function patchedRename(src, dst) {
        if (!paused && String(dst).endsWith('CLAIMS.md')) {
          paused = true;
          fs.default.writeFileSync(process.env.R17_READY_FLAG, '1', 'utf8');
          sleepMs(250);
        }
        return origRename.call(this, src, dst);
      };
      const { openHubDb } = await import(process.env.R17_MOD_DB);
      const { releaseRoomClaim } = await import(process.env.R17_MOD_ROOM);
      const db = openHubDb(process.env.R17_DB_PATH);
      try {
        releaseRoomClaim(db, { claimId: process.env.R17_CLAIM_ID, ownerAgent: 'dsh' });
      } finally {
        db.close();
      }
    `;
    const childBScript = `
      const { openHubDb } = await import(process.env.R17_MOD_DB);
      const { claimRoomPath } = await import(process.env.R17_MOD_ROOM);
      const db = openHubDb(process.env.R17_DB_PATH);
      try {
        claimRoomPath(db, { roomId: 'r17-race-room', pathGlob: 'race-file.mjs', ownerAgent: 'codex' });
      } finally {
        db.close();
      }
    `;
    const commonEnv = {
      ...process.env,
      R17_DB_PATH: raceDbPath,
      R17_READY_FLAG: readyFlag,
      R17_CLAIM_ID: initialClaimId,
      R17_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
      R17_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
    };

    const childA = spawn(process.execPath, ['--input-type=module', '-e', childAScript], {
      cwd: process.cwd(),
      windowsHide: true,
      env: commonEnv,
    });
    const childAPromise = waitExit(childA);
    let childB = null;
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(readyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(readyFlag), true, 'Child A should pause before renameSync');
      childB = spawn(process.execPath, ['--input-type=module', '-e', childBScript], {
        cwd: process.cwd(),
        windowsHide: true,
        env: commonEnv,
      });
      const childBPromise = waitExit(childB);
      const [resA, resB] = await Promise.all([childAPromise, childBPromise]);
      assert.equal(resA.code, 0, `childA failed: ${resA.stderr}`);
      assert.equal(resB.code, 0, `childB failed: ${resB.stderr}`);
    } finally {
      try { if (childA.exitCode === null) childA.kill(); } catch {}
      try { if (childB && childB.exitCode === null) childB.kill(); } catch {}
    }

    const verifyRaceDb = openHubDb(raceDbPath);
    try {
      const activeRaceClaims = verifyRaceDb.prepare("SELECT owner_agent FROM room_claims WHERE room_id = 'room_r17-race-room' AND path_glob = 'race-file.mjs' AND status = 'active'").all();
      assert.equal(activeRaceClaims.length, 1);
      assert.equal(activeRaceClaims[0].owner_agent, 'codex');
      assert.equal(verifyRaceDb.prepare("SELECT claims_file_dirty FROM collab_rooms WHERE room_id = 'room_r17-race-room'").get()?.claims_file_dirty, 0);
      const claimsPath = path.join(raceRoomDir, 'CLAIMS.md');
      const claimsAfterRace = fs.readFileSync(claimsPath, 'utf8');
      assert.equal(claimsAfterRace.includes('`codex`') && claimsAfterRace.includes('| active |'), true);
      const statusAfterRace = getRoomStatus(verifyRaceDb, 'r17-race-room');
      assert.equal(statusAfterRace.active_claims.length, 1);
      assert.equal(fs.readFileSync(claimsPath, 'utf8').includes('| active |'), true);

      // 4. R17-P3: Repeated createCollabRoom does not create duplicate init records
      await createCollabRoom(verifyRaceDb, {
        name: 'r17-race-room',
        projectDir: raceRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      assert.equal(
        verifyRaceDb.prepare("SELECT COUNT(*) AS n, MIN(file_synced) AS s FROM room_log WHERE room_id = 'room_r17-race-room' AND kind = 'init'").get()?.n,
        1,
      );
      const raceRoomLines = fs.readFileSync(path.join(raceRoomDir, 'ROOM-LOG.md'), 'utf8').split(/\r?\n/).filter((l) => l.includes('(init)'));
      assert.equal(raceRoomLines.length, 1);
    } finally {
      verifyRaceDb.close();
    }

    // 2. R17-P2-2: Crash after fs.appendFileSync BEFORE SQLite COMMIT(file_synced=1) never duplicates on reopen/append
    const appendCrashDbPath = path.join(tmp.root, 'r17-append-crash.db');
    const appendCrashDir = path.join(tmp.ws, 'r17-append-crash-room');
    fs.mkdirSync(appendCrashDir, { recursive: true });
    const seedAppendDb = openHubDb(appendCrashDbPath);
    try {
      await createCollabRoom(seedAppendDb, {
        name: 'r17-append-crash-room',
        projectDir: appendCrashDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    } finally {
      seedAppendDb.close();
    }

    const appendCrashChild = `
      const fs = await import('node:fs');
      const origAppend = fs.default.appendFileSync;
      fs.default.appendFileSync = function patchedAppend(p, d, o) {
        const res = origAppend.call(this, p, d, o);
        if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('crash_after_append_before_commit')) {
          process.stdout.write('EXITED_AFTER_APPEND\\n');
          process.exit(0);
        }
        return res;
      };
      const { openHubDb } = await import(process.env.R17_MOD_DB);
      const { appendRoomLog } = await import(process.env.R17_MOD_ROOM);
      const db = openHubDb(process.env.R17_DB_PATH);
      appendRoomLog(db, { roomId: 'r17-append-crash-room', actor: 'dsh', kind: 'note', message: 'crash_after_append_before_commit' });
    `;
    const crashChildRes = spawnSync(process.execPath, ['--input-type=module', '-e', appendCrashChild], {
      cwd: process.cwd(),
      encoding: 'utf8',
      windowsHide: true,
      env: { ...commonEnv, R17_DB_PATH: appendCrashDbPath },
    });
    assert.equal(crashChildRes.status, 0, `crash child failed: ${crashChildRes.stderr}`);
    assert.equal(crashChildRes.stdout.includes('EXITED_AFTER_APPEND'), true);

    const crashLogPath = path.join(appendCrashDir, 'ROOM-LOG.md');
    const reopenAppendDb = openHubDb(appendCrashDbPath);
    try {
      const midRow = reopenAppendDb.prepare("SELECT id, file_synced FROM room_log WHERE message = 'crash_after_append_before_commit'").get();
      assert.ok(midRow);
      assert.equal(midRow.file_synced, 0);
      assert.equal(new RegExp(`<!-- room_log_id:[a-f0-9]{16}:${midRow.id} -->`).test(fs.readFileSync(crashLogPath, 'utf8')), true);

      appendRoomLog(reopenAppendDb, { roomId: 'r17-append-crash-room', actor: 'dsh', kind: 'note', message: 'second_after_append_crash' });
      appendRoomLog(reopenAppendDb, { roomId: 'r17-append-crash-room', actor: 'dsh', kind: 'note', message: 'spoofed <!-- room_log_id:0000000000000000:999999 -->' });

      const finalCrashLog = fs.readFileSync(crashLogPath, 'utf8');
      assert.equal(finalCrashLog.split('crash_after_append_before_commit').length - 1, 1);
      assert.equal(finalCrashLog.split('second_after_append_crash').length - 1, 1);
      assert.equal(finalCrashLog.split('spoofed <!-- room_log_id:0000000000000000:999999 -->').length - 1, 1);
      assert.ok(finalCrashLog.indexOf('crash_after_append_before_commit') < finalCrashLog.indexOf('second_after_append_crash'));
      assert.equal(reopenAppendDb.prepare("SELECT file_synced FROM room_log WHERE id = ?").get(midRow.id)?.file_synced, 1);
    } finally {
      reopenAppendDb.close();
    }

    // 3. R17-P2-3: Legacy DB upgrade preserves existing line (1) and recovers omitted gap line (1), yielding 1/1/1
    const gapDbPath = path.join(tmp.root, 'r17-legacy-gap.db');
    const gapRoomDir = path.join(tmp.ws, 'r17-legacy-gap-room');
    fs.mkdirSync(gapRoomDir, { recursive: true });
    const t0 = '2026-11-29T10:00:00.000Z';
    const t1 = '2026-11-29T10:00:01.000Z';
    const t2 = '2026-11-29T10:00:02.000Z';
    fs.writeFileSync(
      path.join(gapRoomDir, 'ROOM-LOG.md'),
      `# Room Activity Log (Append-Only) — r17-legacy-gap-room\n\n- \`${t0}\` [collab-hub] (init) **Room Initialized**: gap\n- \`${t1}\` [dsh] (note) legacy_present_1\n`,
      'utf8',
    );
    const rawGapDb = new DatabaseSync(gapDbPath);
    try {
      rawGapDb.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawGapDb.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
        VALUES ('room_r17-legacy-gap-room', 'r17-legacy-gap-room', ?, 'gap', '[]', ?, ?)
      `).run(gapRoomDir, t0, t2);
      const insLegacy = rawGapDb.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?)');
      insLegacy.run('room_r17-legacy-gap-room', 'collab-hub', 'init', 'Room initialized: gap', t0);
      insLegacy.run('room_r17-legacy-gap-room', 'dsh', 'note', 'legacy_present_1', t1);
      insLegacy.run('room_r17-legacy-gap-room', 'dsh', 'note', 'legacy_missing_2', t2);
    } finally {
      rawGapDb.close();
    }

    const gapUpgradedDb = openHubDb(gapDbPath);
    try {
      assert.equal(gapUpgradedDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r17-legacy-gap-room' AND file_synced = 2").get()?.n, 3);
      appendRoomLog(gapUpgradedDb, { roomId: 'r17-legacy-gap-room', actor: 'dsh', kind: 'note', message: 'post_upgrade_3' });
      const healedGap = fs.readFileSync(path.join(gapRoomDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(healedGap.split('(init)').length - 1, 1);
      assert.equal(healedGap.split('legacy_present_1').length - 1, 1);
      assert.equal(healedGap.split('legacy_missing_2').length - 1, 1);
      assert.equal(healedGap.split('post_upgrade_3').length - 1, 1);
      assert.ok(healedGap.indexOf('legacy_present_1') < healedGap.indexOf('legacy_missing_2'));
      assert.ok(healedGap.indexOf('legacy_missing_2') < healedGap.indexOf('post_upgrade_3'));
      assert.equal(gapUpgradedDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r17-legacy-gap-room' AND file_synced != 1").get()?.n, 0);
    } finally {
      gapUpgradedDb.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 18/19 Adversarial Remediations (3 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r18-');
  const waitExit = (child) => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  const origOpenSync = fs.openSync;
  const origCloseSync = fs.closeSync;
  const origReadSync = fs.readSync;
  const origReadFileSync = fs.readFileSync;
  try {
    // 1. R18-P2-1: Pre-existing R17 DB that already had file_synced=1 still reconciles missing entries on R19 upgrade
    const r17DbPath = path.join(tmp.root, 'r18-from-r17.db');
    const r17RoomDir = path.join(tmp.ws, 'r18-from-r17-room');
    fs.mkdirSync(r17RoomDir, { recursive: true });
    const rt0 = '2026-11-29T11:00:00.000Z';
    const rt1 = '2026-11-29T11:00:01.000Z';
    const rt2 = '2026-11-29T11:00:02.000Z';
    fs.writeFileSync(
      path.join(r17RoomDir, 'ROOM-LOG.md'),
      `# Room Activity Log (Append-Only) — r18-from-r17-room\n\n- \`${rt0}\` [collab-hub] (init) **Room Initialized**: r17\n- \`${rt1}\` [dsh] (note) r17_present_1\n`,
      'utf8',
    );
    const rawR17 = new DatabaseSync(r17DbPath);
    try {
      rawR17.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          claims_file_dirty INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL,
          file_synced INTEGER NOT NULL DEFAULT 0
        );
      `);
      rawR17.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
        VALUES ('room_r18-from-r17-room', 'r18-from-r17-room', ?, 'r17', '[]', 0, ?, ?)
      `).run(r17RoomDir, rt0, rt2);
      const insR17 = rawR17.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced) VALUES (?, ?, ?, ?, ?, 1)');
      insR17.run('room_r18-from-r17-room', 'collab-hub', 'init', 'Room initialized: r17', rt0);
      insR17.run('room_r18-from-r17-room', 'dsh', 'note', 'r17_present_1', rt1);
      insR17.run('room_r18-from-r17-room', 'dsh', 'note', 'r17_missing_2', rt2);
    } finally {
      rawR17.close();
    }

    const upgradedR17Db = openHubDb(r17DbPath);
    try {
      assert.equal(upgradedR17Db.prepare("SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = 'room_r18-from-r17-room'").get()?.room_log_reconcile_needed, 1);
      appendRoomLog(upgradedR17Db, { roomId: 'r18-from-r17-room', actor: 'dsh', kind: 'note', message: 'r17_new_3' });
      const healedR17 = fs.readFileSync(path.join(r17RoomDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(healedR17.split('r17_present_1').length - 1, 1);
      assert.equal(healedR17.split('r17_missing_2').length - 1, 1);
      assert.equal(healedR17.split('r17_new_3').length - 1, 1);
      assert.ok(healedR17.indexOf('r17_present_1') < healedR17.indexOf('r17_missing_2'));
      assert.ok(healedR17.indexOf('r17_missing_2') < healedR17.indexOf('r17_new_3'));
      assert.equal(upgradedR17Db.prepare("SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = 'room_r18-from-r17-room'").get()?.room_log_reconcile_needed, 0);
      assert.equal(upgradedR17Db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r18-from-r17-room' AND file_synced != 1").get()?.n, 0);
    } finally {
      upgradedR17Db.close();
    }

    // 2. R18-P2-2: Middle gap between A and C rebuilds atomically as A -> mid note -> B -> C -> tail note -> D while preserving headers & human notes
    const midGapDbPath = path.join(tmp.root, 'r18-mid-gap.db');
    const midGapDir = path.join(tmp.ws, 'r18-mid-gap-room');
    fs.mkdirSync(midGapDir, { recursive: true });
    const mt0 = '2026-11-29T12:00:00.000Z';
    const mt1 = '2026-11-29T12:00:01.000Z';
    const mt2 = '2026-11-29T12:00:02.000Z';
    const mt3 = '2026-11-29T12:00:03.000Z';
    fs.writeFileSync(
      path.join(midGapDir, 'ROOM-LOG.md'),
      [
        '# Room Activity Log (Append-Only) — r18-mid-gap-room',
        '',
        `- \`${mt0}\` [collab-hub] (init) **Room Initialized**: midgap`,
        `- \`${mt1}\` [dsh] (note) mid_gap_A`,
        '> Human mid note preserved',
        `- \`${mt3}\` [dsh] (note) mid_gap_C`,
        '> Human tail note preserved',
        '',
      ].join('\n'),
      'utf8',
    );
    const rawMid = new DatabaseSync(midGapDbPath);
    try {
      rawMid.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawMid.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
        VALUES ('room_r18-mid-gap-room', 'r18-mid-gap-room', ?, 'midgap', '[]', ?, ?)
      `).run(midGapDir, mt0, mt3);
      const insMid = rawMid.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?)');
      insMid.run('room_r18-mid-gap-room', 'collab-hub', 'init', 'Room initialized: midgap', mt0);
      insMid.run('room_r18-mid-gap-room', 'dsh', 'note', 'mid_gap_A', mt1);
      insMid.run('room_r18-mid-gap-room', 'dsh', 'note', 'mid_gap_B', mt2);
      insMid.run('room_r18-mid-gap-room', 'dsh', 'note', 'mid_gap_C', mt3);
    } finally {
      rawMid.close();
    }

    const upgradedMidDb = openHubDb(midGapDbPath);
    try {
      appendRoomLog(upgradedMidDb, { roomId: 'r18-mid-gap-room', actor: 'dsh', kind: 'note', message: 'mid_gap_D' });
      const midLog = fs.readFileSync(path.join(midGapDir, 'ROOM-LOG.md'), 'utf8');
      for (const tok of ['# Room Activity Log (Append-Only) — r18-mid-gap-room', 'mid_gap_A', '> Human mid note preserved', 'mid_gap_B', 'mid_gap_C', '> Human tail note preserved', 'mid_gap_D']) {
        assert.equal(midLog.split(tok).length - 1, 1, `expected single occurrence of ${tok}`);
      }
      assert.ok(midLog.indexOf('# Room Activity Log') < midLog.indexOf('mid_gap_A'));
      assert.ok(midLog.indexOf('mid_gap_A') < midLog.indexOf('> Human mid note preserved'));
      assert.ok(midLog.indexOf('> Human mid note preserved') < midLog.indexOf('mid_gap_B'));
      assert.ok(midLog.indexOf('mid_gap_B') < midLog.indexOf('mid_gap_C'));
      assert.ok(midLog.indexOf('mid_gap_C') < midLog.indexOf('> Human tail note preserved'));
      assert.ok(midLog.indexOf('> Human tail note preserved') < midLog.indexOf('mid_gap_D'));
      assert.equal(upgradedMidDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r18-mid-gap-room' AND file_synced != 1").get()?.n, 0);
    } finally {
      upgradedMidDb.close();
    }

    // 3. R18-P2-3: Two independent DBs mounting the same room dir do not collide on numeric id=2
    const sharedDir = path.join(tmp.ws, 'r18-shared-room');
    fs.mkdirSync(sharedDir, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r18-db1.db'));
    const db2 = openHubDb(path.join(tmp.root, 'r18-db2.db'));
    try {
      assert.notEqual(getDbInstanceId(db1), getDbInstanceId(db2));
      await createCollabRoom(db1, {
        name: 'r18-shared-room',
        projectDir: sharedDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const e1 = appendRoomLog(db1, { roomId: 'r18-shared-room', actor: 'codex', kind: 'note', message: 'msg_from_db1' });
      await createCollabRoom(db2, {
        name: 'r18-shared-room',
        projectDir: sharedDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const e2 = appendRoomLog(db2, { roomId: 'r18-shared-room', actor: 'dsh', kind: 'note', message: 'msg_from_db2' });
      assert.equal(e1.id, 2);
      assert.equal(e2.id, 2);
      const sharedContent = fs.readFileSync(path.join(sharedDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(sharedContent.split('msg_from_db1').length - 1, 1);
      assert.equal(sharedContent.split('msg_from_db2').length - 1, 1);
      assert.equal(sharedContent.includes(`<!-- room_log_id:${getDbInstanceId(db1)}:2 -->`), true);
      assert.equal(sharedContent.includes(`<!-- room_log_id:${getDbInstanceId(db2)}:2 -->`), true);
      assert.equal(db1.prepare('SELECT file_synced FROM room_log WHERE id = 2').get()?.file_synced, 1);
      assert.equal(db2.prepare('SELECT file_synced FROM room_log WHERE id = 2').get()?.file_synced, 1);
    } finally {
      db1.close();
      db2.close();
    }

    // 4. R18-P3-1: Concurrent createCollabRoom across 2 processes produces exact 1 init row & 1 init line
    const concDbPath = path.join(tmp.root, 'r18-conc-init.db');
    const concRoomDir = path.join(tmp.ws, 'r18-conc-init-room');
    const concReadyFlag = path.join(tmp.root, 'conc-init-ready.flag');
    fs.mkdirSync(concRoomDir, { recursive: true });
    openHubDb(concDbPath).close();
    const concAScript = `
      const fs = await import('node:fs');
      const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      const { openHubDb } = await import(process.env.R18_MOD_DB);
      const { createCollabRoom } = await import(process.env.R18_MOD_ROOM);
      const db = openHubDb(process.env.R18_DB_PATH);
      const origWrite = fs.default.writeFileSync;
      let signaled = false;
      fs.default.writeFileSync = function patchedWrite(p, d, o) {
        const r = origWrite.call(this, p, d, o);
        if (!signaled && String(p).endsWith('CLAIMS.md')) {
          signaled = true;
          origWrite.call(this, process.env.R18_READY_FLAG, '1', 'utf8');
          sleepMs(200);
        }
        return r;
      };
      try {
        await createCollabRoom(db, {
          name: 'r18-conc-init',
          projectDir: process.env.R18_ROOM_DIR,
          workspaceRoot: process.env.R18_WS,
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: false,
        });
      } finally {
        fs.default.writeFileSync = origWrite;
        db.close();
      }
    `;
    const concBScript = `
      const { openHubDb } = await import(process.env.R18_MOD_DB);
      const { createCollabRoom } = await import(process.env.R18_MOD_ROOM);
      const db = openHubDb(process.env.R18_DB_PATH);
      try {
        await createCollabRoom(db, {
          name: 'r18-conc-init',
          projectDir: process.env.R18_ROOM_DIR,
          workspaceRoot: process.env.R18_WS,
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: false,
        });
      } finally {
        db.close();
      }
    `;
    const concEnv = {
      ...process.env,
      R18_DB_PATH: concDbPath,
      R18_ROOM_DIR: concRoomDir,
      R18_WS: tmp.ws,
      R18_READY_FLAG: concReadyFlag,
      R18_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
      R18_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
    };
    const concA = spawn(process.execPath, ['--input-type=module', '-e', concAScript], { cwd: process.cwd(), windowsHide: true, env: concEnv });
    const concAPromise = waitExit(concA);
    let concB = null;
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(concReadyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(concReadyFlag), true);
      concB = spawn(process.execPath, ['--input-type=module', '-e', concBScript], { cwd: process.cwd(), windowsHide: true, env: concEnv });
      const [resA, resB] = await Promise.all([concAPromise, waitExit(concB)]);
      assert.equal(resA.code, 0, `concA failed: ${resA.stderr}`);
      assert.equal(resB.code, 0, `concB failed: ${resB.stderr}`);
    } finally {
      try { if (concA.exitCode === null) concA.kill(); } catch {}
      try { if (concB && concB.exitCode === null) concB.kill(); } catch {}
    }
    const concCheckDb = openHubDb(concDbPath);
    try {
      assert.equal(concCheckDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r18-conc-init' AND kind = 'init'").get()?.n, 1);
      const initLines = fs.readFileSync(path.join(concRoomDir, 'ROOM-LOG.md'), 'utf8').split(/\r?\n/).filter((l) => l.includes('(init)'));
      assert.equal(initLines.length, 1);
    } finally {
      concCheckDb.close();
    }

    // 5. R18-P3-2: Steady-state appends use bounded tail reads (0 full readFileSync calls) on large ROOM-LOG.md
    const perfDb = openHubDb(path.join(tmp.root, 'r18-tail-perf.db'));
    const perfDir = path.join(tmp.ws, 'r18-tail-perf-room');
    fs.mkdirSync(perfDir, { recursive: true });
    try {
      await createCollabRoom(perfDb, {
        name: 'r18-tail-perf',
        projectDir: perfDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const perfLogPath = path.join(perfDir, 'ROOM-LOG.md');
      const padLine = `- \`2026-11-29T09:00:00.000Z\` [dsh] (note) ${'X'.repeat(180)}\n`;
      fs.appendFileSync(perfLogPath, padLine.repeat(600), 'utf8');
      assert.ok(fs.statSync(perfLogPath).size > 120000);
      appendRoomLog(perfDb, { roomId: 'r18-tail-perf', actor: 'dsh', kind: 'note', message: 'warmup_after_pad' });

      let readFileCalls = 0;
      let readSyncBytes = 0;
      const logFds = new Set();
      fs.openSync = function spyOpen(p, flags, mode) {
        const fd = origOpenSync.call(this, p, flags, mode);
        if (String(p).endsWith('ROOM-LOG.md')) logFds.add(fd);
        return fd;
      };
      fs.closeSync = function spyClose(fd) {
        logFds.delete(fd);
        return origCloseSync.call(this, fd);
      };
      fs.readSync = function spyRead(fd, buf, offset, len, pos) {
        const n = origReadSync.call(this, fd, buf, offset, len, pos);
        if (logFds.has(fd)) readSyncBytes += Number(n || 0);
        return n;
      };
      fs.readFileSync = function spyReadFile(p, opts) {
        if (String(p).endsWith('ROOM-LOG.md')) readFileCalls += 1;
        return origReadFileSync.call(this, p, opts);
      };
      try {
        for (let k = 0; k < 64; k += 1) {
          appendRoomLog(perfDb, { roomId: 'r18-tail-perf', actor: 'dsh', kind: 'note', message: `tail_perf_${k}` });
        }
      } finally {
        fs.openSync = origOpenSync;
        fs.closeSync = origCloseSync;
        fs.readSync = origReadSync;
        fs.readFileSync = origReadFileSync;
      }
      assert.equal(readFileCalls, 0, 'steady-state appendRoomLog must never full-read ROOM-LOG.md');
      assert.ok(readSyncBytes <= 64 * 4096, `expected bounded tail read <= 262144 bytes, got ${readSyncBytes}`);
      const finalPerf = origReadFileSync.call(fs, perfLogPath, 'utf8');
      for (let k = 0; k < 64; k += 1) {
        assert.equal(finalPerf.includes(`tail_perf_${k}`), true);
      }
      assert.equal(perfDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r18-tail-perf' AND file_synced != 1").get()?.n, 0);
    } finally {
      perfDb.close();
    }
  } finally {
    fs.openSync = origOpenSync;
    fs.closeSync = origCloseSync;
    fs.readSync = origReadSync;
    fs.readFileSync = origReadFileSync;
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 19/20 Adversarial Remediations (1 P1 + 3 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r19-');
  const waitExit = (child) => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  try {
    // 1. R19-P1: Upgrade preserves user-recorded kind='init' rows via is_system_init partial unique index
    const userInitDbPath = path.join(tmp.root, 'r19-user-init.db');
    const userInitRoomDir = path.join(tmp.ws, 'r19-user-init-room');
    fs.mkdirSync(userInitRoomDir, { recursive: true });
    const ut0 = '2026-11-29T13:00:00.000Z';
    const ut1 = '2026-11-29T13:00:01.000Z';
    fs.writeFileSync(
      path.join(userInitRoomDir, 'ROOM-LOG.md'),
      `# Room Activity Log (Append-Only) — r19-user-init-room\n\n- \`${ut0}\` [collab-hub] (init) **Room Initialized**: p1\n- \`${ut1}\` [qa] (init) qa_env_init\n`,
      'utf8',
    );
    const rawUserInit = new DatabaseSync(userInitDbPath);
    try {
      rawUserInit.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawUserInit.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
        VALUES ('room_r19-user-init-room', 'r19-user-init-room', ?, 'p1', '[]', ?, ?)
      `).run(userInitRoomDir, ut0, ut1);
      const insUi = rawUserInit.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?)');
      insUi.run('room_r19-user-init-room', 'collab-hub', 'init', 'Room initialized: p1', ut0);
      insUi.run('room_r19-user-init-room', 'qa', 'init', 'qa_env_init', ut1);
    } finally {
      rawUserInit.close();
    }

    const upgradedUserInitDb = openHubDb(userInitDbPath);
    try {
      const initRows = upgradedUserInitDb.prepare("SELECT actor, kind, message, is_system_init FROM room_log WHERE room_id = 'room_r19-user-init-room' ORDER BY id ASC").all();
      assert.equal(initRows.length, 2);
      assert.equal(initRows[0].is_system_init, 1);
      assert.equal(initRows[1].actor, 'qa');
      assert.equal(initRows[1].message, 'qa_env_init');
      assert.equal(initRows[1].is_system_init, 0);

      appendRoomLog(upgradedUserInitDb, { roomId: 'r19-user-init-room', actor: 'qa', kind: 'init', message: 'qa_second_init' });
      await createCollabRoom(upgradedUserInitDb, {
        name: 'r19-user-init-room',
        projectDir: userInitRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const finalUiRows = upgradedUserInitDb.prepare("SELECT message, is_system_init, file_synced FROM room_log WHERE room_id = 'room_r19-user-init-room' ORDER BY id ASC").all();
      assert.equal(finalUiRows.length, 3);
      assert.equal(finalUiRows.filter((r) => r.is_system_init === 1).length, 1);
      assert.equal(finalUiRows.every((r) => r.file_synced === 1), true);
      const uiContent = fs.readFileSync(path.join(userInitRoomDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(uiContent.includes('qa_env_init'), true);
      assert.equal(uiContent.includes('qa_second_init'), true);
    } finally {
      upgradedUserInitDb.close();
    }

    // 2. R19-P2-1: Cross-DB rebuild + concurrent append share room physical lock so no committed append is overwritten
    const crossDbA = path.join(tmp.root, 'r19-cross-a.db');
    const crossDbB = path.join(tmp.root, 'r19-cross-b.db');
    const crossDir = path.join(tmp.ws, 'r19-cross-room');
    const crossReadyFlag = path.join(tmp.root, 'r19-cross-a-before-rename.flag');
    fs.mkdirSync(crossDir, { recursive: true });
    const seedA = openHubDb(crossDbA);
    const seedB = openHubDb(crossDbB);
    try {
      await createCollabRoom(seedA, {
        name: 'r19-cross-room',
        projectDir: crossDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      appendRoomLog(seedA, { roomId: 'r19-cross-room', actor: 'codex', kind: 'note', message: 'dbA_before_reconcile' });
      await createCollabRoom(seedB, {
        name: 'r19-cross-room',
        projectDir: crossDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      seedA.prepare("UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = 'room_r19-cross-room'").run();
    } finally {
      seedA.close();
      seedB.close();
    }

    const crossAScript = `
      const fs = await import('node:fs');
      const origRename = fs.default.renameSync;
      const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      let paused = false;
      fs.default.renameSync = function patchedRename(src, dst) {
        if (!paused && String(dst).endsWith('ROOM-LOG.md')) {
          paused = true;
          fs.default.writeFileSync(process.env.R19_READY_FLAG, '1', 'utf8');
          sleepMs(250);
        }
        return origRename.call(this, src, dst);
      };
      const { openHubDb } = await import(process.env.R19_MOD_DB);
      const { appendRoomLog } = await import(process.env.R19_MOD_ROOM);
      const db = openHubDb(process.env.R19_DB_A);
      try {
        appendRoomLog(db, { roomId: 'r19-cross-room', actor: 'codex', kind: 'note', message: 'dbA_during_reconcile' });
      } finally {
        db.close();
      }
    `;
    const crossBScript = `
      const { openHubDb } = await import(process.env.R19_MOD_DB);
      const { appendRoomLog } = await import(process.env.R19_MOD_ROOM);
      const db = openHubDb(process.env.R19_DB_B);
      try {
        appendRoomLog(db, { roomId: 'r19-cross-room', actor: 'dsh', kind: 'note', message: 'dbB_concurrent_append' });
      } finally {
        db.close();
      }
    `;
    const r19Env = {
      ...process.env,
      R19_DB_A: crossDbA,
      R19_DB_B: crossDbB,
      R19_READY_FLAG: crossReadyFlag,
      R19_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
      R19_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
    };
    const crossA = spawn(process.execPath, ['--input-type=module', '-e', crossAScript], { cwd: process.cwd(), windowsHide: true, env: r19Env });
    const crossAPromise = waitExit(crossA);
    let crossB = null;
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(crossReadyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(crossReadyFlag), true);
      crossB = spawn(process.execPath, ['--input-type=module', '-e', crossBScript], { cwd: process.cwd(), windowsHide: true, env: r19Env });
      const [resCA, resCB] = await Promise.all([crossAPromise, waitExit(crossB)]);
      assert.equal(resCA.code, 0, `crossA failed: ${resCA.stderr}`);
      assert.equal(resCB.code, 0, `crossB failed: ${resCB.stderr}`);
    } finally {
      try { if (crossA.exitCode === null) crossA.kill(); } catch {}
      try { if (crossB && crossB.exitCode === null) crossB.kill(); } catch {}
    }

    const crossContent = fs.readFileSync(path.join(crossDir, 'ROOM-LOG.md'), 'utf8');
    assert.equal(crossContent.split('dbA_before_reconcile').length - 1, 1);
    assert.equal(crossContent.split('dbA_during_reconcile').length - 1, 1);
    assert.equal(crossContent.split('dbB_concurrent_append').length - 1, 1);
    const verA = openHubDb(crossDbA);
    const verB = openHubDb(crossDbB);
    try {
      assert.equal(verA.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-cross-room' AND file_synced != 1").get()?.n, 0);
      assert.equal(verB.prepare("SELECT file_synced FROM room_log WHERE message = 'dbB_concurrent_append'").get()?.file_synced, 1);
    } finally {
      verA.close();
      verB.close();
    }

    // 3. R19-P2-2: Multi-byte CJK batch (24 x 588 Han chars ~45 KB) crash before COMMIT recovers exact 24 lines (not 28)
    const cjkDbPath = path.join(tmp.root, 'r19-cjk.db');
    const cjkDir = path.join(tmp.ws, 'r19-cjk-room');
    fs.mkdirSync(cjkDir, { recursive: true });
    const seedCjkDb = openHubDb(cjkDbPath);
    try {
      await createCollabRoom(seedCjkDb, {
        name: 'r19-cjk-room',
        projectDir: cjkDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    } finally {
      seedCjkDb.close();
    }

    const cjkChildScript = `
      const fs = await import('node:fs');
      const origAppend = fs.default.appendFileSync;
      let writes = 0;
      fs.default.appendFileSync = function patchedAppend(p, d, o) {
        const res = origAppend.call(this, p, d, o);
        if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('汉汉汉')) {
          writes += 1;
          if (writes === 24) {
            process.stdout.write('EXITED_AT_24TH_CJK\\n');
            process.exit(0);
          }
        }
        return res;
      };
      const { openHubDb } = await import(process.env.R19_MOD_DB);
      const { appendRoomLog } = await import(process.env.R19_MOD_ROOM);
      const db = openHubDb(process.env.R19_CJK_DB);
      const prefixBody = '汉'.repeat(580);
      db.exec('BEGIN;');
      for (let i = 0; i < 24; i += 1) {
        appendRoomLog(db, { roomId: 'r19-cjk-room', actor: 'dsh', kind: 'note', message: 'CJK_' + String(i).padStart(2, '0') + '_' + prefixBody });
      }
      db.exec('COMMIT;');
    `;
    const cjkRes = spawnSync(process.execPath, ['--input-type=module', '-e', cjkChildScript], {
      cwd: process.cwd(),
      encoding: 'utf8',
      windowsHide: true,
      env: { ...r19Env, R19_CJK_DB: cjkDbPath },
    });
    assert.equal(cjkRes.status, 0, `cjk child failed: ${cjkRes.stderr}`);
    assert.equal(cjkRes.stdout.includes('EXITED_AT_24TH_CJK'), true);

    const reopenCjkDb = openHubDb(cjkDbPath);
    try {
      assert.equal(reopenCjkDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-cjk-room' AND message LIKE 'CJK_%' AND file_synced = 0").get()?.n, 24);
      appendRoomLog(reopenCjkDb, { roomId: 'r19-cjk-room', actor: 'dsh', kind: 'note', message: 'after_cjk_crash' });
      const cjkContent = fs.readFileSync(path.join(cjkDir, 'ROOM-LOG.md'), 'utf8');
      const cjkMatchedLines = cjkContent.split(/\r?\n/).filter((l) => l.includes('CJK_') && l.includes('汉汉汉'));
      assert.equal(cjkMatchedLines.length, 24, `expected exact 24 CJK lines after recovery, got ${cjkMatchedLines.length}`);
      assert.equal(cjkContent.split('after_cjk_crash').length - 1, 1);
      assert.equal(reopenCjkDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-cjk-room' AND file_synced != 1").get()?.n, 0);
    } finally {
      reopenCjkDb.close();
    }

    // 4. R19-P2-3: Reconcile coalesces identifiable duplicate copies of the same persistent row while preserving human notes
    const dupDbPath = path.join(tmp.root, 'r19-dup-merge.db');
    const dupDir = path.join(tmp.ws, 'r19-dup-room');
    fs.mkdirSync(dupDir, { recursive: true });
    const dt0 = '2026-11-29T14:00:00.000Z';
    const dt1 = '2026-11-29T14:00:01.000Z';
    fs.writeFileSync(
      path.join(dupDir, 'ROOM-LOG.md'),
      [
        '# Room Activity Log (Append-Only) — r19-dup-room',
        '',
        `- \`${dt0}\` [collab-hub] (init) **Room Initialized**: dupmerge`,
        `- \`${dt1}\` [dsh] (note) legacy_dup_target <!-- room_log_id:2 -->`,
        `- \`${dt1}\` [dsh] (note) legacy_dup_target <!-- room_log_id:2 -->`,
        `- \`${dt1}\` [dsh] (note) legacy_dup_target`,
        '> Operator manual remark preserved',
        '',
      ].join('\n'),
      'utf8',
    );
    const rawDup = new DatabaseSync(dupDbPath);
    try {
      rawDup.exec(`
        CREATE TABLE collab_rooms (
          room_id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          room_dir TEXT NOT NULL,
          goal TEXT,
          agents_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE room_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'note',
          message TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawDup.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
        VALUES ('room_r19-dup-room', 'r19-dup-room', ?, 'dupmerge', '[]', ?, ?)
      `).run(dupDir, dt0, dt1);
      const insDup = rawDup.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?)');
      insDup.run('room_r19-dup-room', 'collab-hub', 'init', 'Room initialized: dupmerge', dt0);
      insDup.run('room_r19-dup-room', 'dsh', 'note', 'legacy_dup_target', dt1);
    } finally {
      rawDup.close();
    }

    const upgradedDupDb = openHubDb(dupDbPath);
    try {
      appendRoomLog(upgradedDupDb, { roomId: 'r19-dup-room', actor: 'dsh', kind: 'note', message: 'after_dup_merge' });
      const mergedLog = fs.readFileSync(path.join(dupDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(mergedLog.split('legacy_dup_target').length - 1, 1);
      assert.equal(mergedLog.split('> Operator manual remark preserved').length - 1, 1);
      assert.equal(mergedLog.split('after_dup_merge').length - 1, 1);
      assert.equal(upgradedDupDb.prepare("SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = 'room_r19-dup-room'").get()?.room_log_reconcile_needed, 0);
    } finally {
      upgradedDupDb.close();
    }

    // 5. R19-P3: Retry after room_log insert failure in createCollabRoom yields exact 1 SQLite init row & 1 ROOM-LOG.md (init) line
    const retryInitDb = openHubDb(path.join(tmp.root, 'r19-retry-init.db'));
    const retryInitDir = path.join(tmp.ws, 'r19-retry-init-room');
    fs.mkdirSync(retryInitDir, { recursive: true });
    try {
      retryInitDb.exec(`
        CREATE TRIGGER block_room_init_once
        BEFORE INSERT ON room_log
        WHEN NEW.is_system_init = 1
        BEGIN
          SELECT RAISE(ABORT, 'injected_init_fail');
        END;
      `);
      await assert.rejects(
        () => createCollabRoom(retryInitDb, {
          name: 'r19-retry-init',
          projectDir: retryInitDir,
          workspaceRoot: tmp.ws,
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: false,
        }),
        /injected_init_fail/,
      );
      assert.equal(retryInitDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-retry-init' AND is_system_init = 1").get()?.n, 0);
      assert.equal(fs.existsSync(path.join(retryInitDir, 'ROOM-LOG.md')), false);

      retryInitDb.exec('DROP TRIGGER block_room_init_once;');
      await createCollabRoom(retryInitDb, {
        name: 'r19-retry-init',
        projectDir: retryInitDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      assert.equal(retryInitDb.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-retry-init' AND is_system_init = 1 AND file_synced = 1").get()?.n, 1);
      const retryLines = fs.readFileSync(path.join(retryInitDir, 'ROOM-LOG.md'), 'utf8').split(/\r?\n/).filter((l) => l.includes('(init)'));
      assert.equal(retryLines.length, 1);
    } finally {
      retryInitDb.close();
    }
  } finally {
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 20/21 Adversarial Remediations (1 P1 + 3 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r20-');
  const waitExit = (child) => new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  const origUnlinkSync = fs.unlinkSync;
  const origOpenSync = fs.openSync;
  const origDateNow = Date.now;
  let sleeper = null;
  try {
    // 1. R20-P1: Blocked physical lock respects deadline & backoff instead of spinning past timeoutMs
    const { DatabaseSync } = await import('node:sqlite');
    const lockDb = openHubDb(path.join(tmp.root, 'r20-lock-eperm.db'));
    const lockRoomDir = path.join(tmp.ws, 'r20-lock-eperm-room');
    fs.mkdirSync(lockRoomDir, { recursive: true });
    let blockerDb = null;
    try {
      await createCollabRoom(lockDb, {
        name: 'r20-lock-eperm',
        projectDir: lockRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const lockDbPath = path.join(lockRoomDir, '.ROOM-LOG.md.lock.db');
      assert.equal(fs.existsSync(lockDbPath), true, 'init sync must materialize .ROOM-LOG.md.lock.db');
      blockerDb = new DatabaseSync(lockDbPath);
      blockerDb.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');

      let nowCalls = 0;
      let fakeNow = origDateNow.call(Date);
      Date.now = () => {
        nowCalls += 1;
        if (nowCalls > 2) fakeNow += 2800;
        return fakeNow;
      };
      try {
        appendRoomLog(lockDb, { roomId: 'r20-lock-eperm', actor: 'dsh', kind: 'note', message: 'blocked_by_eperm_lock' });
      } finally {
        Date.now = origDateNow;
        try { blockerDb.exec('ROLLBACK;'); } catch {}
        try { blockerDb.close(); } catch {}
        blockerDb = null;
      }
      assert.ok(nowCalls >= 3 && nowCalls <= 15, `expected bounded deadline checks before 8s timeout, got ${nowCalls}`);
      assert.equal(lockDb.isTransaction, false);
      assert.equal(lockDb.prepare("SELECT file_synced FROM room_log WHERE message = 'blocked_by_eperm_lock'").get()?.file_synced, 0);

      appendRoomLog(lockDb, { roomId: 'r20-lock-eperm', actor: 'dsh', kind: 'note', message: 'recovered_after_eperm' });
      assert.equal(lockDb.prepare("SELECT file_synced FROM room_log WHERE message = 'blocked_by_eperm_lock'").get()?.file_synced, 1);
      assert.equal(lockDb.prepare("SELECT file_synced FROM room_log WHERE message = 'recovered_after_eperm'").get()?.file_synced, 1);

      // 2a. R20-P2-1a: Live holder PID >30s age is NEVER evicted prematurely
      sleeper = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.env.R20_LOCK_DB); db.exec('BEGIN EXCLUSIVE;'); console.log('LOCKED'); setInterval(() => {}, 1000);",
        ],
        {
          cwd: process.cwd(),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, R20_LOCK_DB: lockDbPath },
        },
      );
      await new Promise((resolve, reject) => {
        let out = '';
        sleeper.stdout.on('data', (d) => {
          out += String(d);
          if (out.includes('LOCKED')) resolve();
        });
        sleeper.once('exit', (code) => reject(new Error(`sleeper exited early: ${code}`)));
      });
      const pastDate = new Date(Date.now() - 45000);
      fs.utimesSync(lockDbPath, pastDate, pastDate);

      const childWaitScript = `
        const { openHubDb } = await import(process.env.R20_MOD_DB);
        const { appendRoomLog } = await import(process.env.R20_MOD_ROOM);
        const db = openHubDb(process.env.R20_DB_PATH);
        try {
          appendRoomLog(db, { roomId: 'r20-lock-eperm', actor: 'codex', kind: 'note', message: 'waited_for_alive_45s' });
        } finally {
          db.close();
        }
      `;
      const waitingChild = spawn(process.execPath, ['--input-type=module', '-e', childWaitScript], {
        cwd: process.cwd(),
        windowsHide: true,
        env: {
          ...process.env,
          R20_DB_PATH: path.join(tmp.root, 'r20-lock-eperm.db'),
          R20_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
          R20_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
        },
      });
      const waitingPromise = waitExit(waitingChild);
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(waitingChild.exitCode, null, 'alive lock >45s mtime must not be evicted');
      assert.equal(fs.readFileSync(path.join(lockRoomDir, 'ROOM-LOG.md'), 'utf8').includes('waited_for_alive_45s'), false);

      // 2b. R20-P2-1b: Killing live holder releases OS lock immediately with zero .reap sidecars
      sleeper.kill();
      await new Promise((resolve) => sleeper.once('exit', resolve));
      const resWait = await waitingPromise;
      assert.equal(resWait.code, 0, `waitingChild failed: ${resWait.stderr}`);
      assert.equal(fs.readFileSync(path.join(lockRoomDir, 'ROOM-LOG.md'), 'utf8').split('waited_for_alive_45s').length - 1, 1);
      assert.equal(fs.existsSync(path.join(lockRoomDir, '.ROOM-LOG.md.lock.reap')), false);
    } finally {
      Date.now = origDateNow;
      fs.unlinkSync = origUnlinkSync;
      fs.openSync = origOpenSync;
      try { if (blockerDb) { blockerDb.exec('ROLLBACK;'); blockerDb.close(); } } catch {}
      try { if (sleeper && sleeper.exitCode === null) sleeper.kill(); } catch {}
      lockDb.close();
    }

    // 3. R20-P2-2: DB that already recorded R19 migration still coalesces duplicate rows via v320_r20_room_log_reconcile
    const r19DoneDbPath = path.join(tmp.root, 'r20-from-r19.db');
    const r19DoneDir = path.join(tmp.ws, 'r20-from-r19-room');
    fs.mkdirSync(r19DoneDir, { recursive: true });
    const seedR19Db = openHubDb(r19DoneDbPath);
    let r19DbId = '';
    const rt0 = '2026-11-29T15:00:00.000Z';
    const rt1 = '2026-11-29T15:00:01.000Z';
    try {
      r19DbId = getDbInstanceId(seedR19Db);
      seedR19Db.exec('BEGIN IMMEDIATE;');
      seedR19Db.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, room_log_reconcile_needed, created_at, updated_at)
        VALUES ('room_r20-from-r19-room', 'r20-from-r19-room', ?, 'r20', '[]', 0, ?, ?)
      `).run(r19DoneDir, rt0, rt1);
      seedR19Db.prepare(`
        INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init)
        VALUES ('room_r20-from-r19-room', 'collab-hub', 'init', 'Room initialized: r20', ?, 1, 1)
      `).run(rt0);
      seedR19Db.prepare(`
        INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init)
        VALUES ('room_r20-from-r19-room', 'dsh', 'note', 'dup_r19_persisted', ?, 1, 0)
      `).run(rt1);
      seedR19Db.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r20_room_log_reconcile'").run();
      seedR19Db.prepare("INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES ('v320_r19_room_log_reconcile', ?)").run(rt1);
      seedR19Db.exec('COMMIT;');
      fs.writeFileSync(
        path.join(r19DoneDir, 'ROOM-LOG.md'),
        [
          '# Room Activity Log (Append-Only) — r20-from-r19-room',
          '',
          `- \`${rt0}\` [collab-hub] (init) **Room Initialized**: r20`,
          `- \`${rt1}\` [dsh] (note) dup_r19_persisted <!-- room_log_id:2 -->`,
          `- \`${rt1}\` [dsh] (note) dup_r19_persisted <!-- room_log_id:${r19DbId}:2 -->`,
          '> Keep manual note across R20',
          '',
        ].join('\n'),
        'utf8',
      );
    } finally {
      seedR19Db.close();
    }

    const r20Upgraded = openHubDb(r19DoneDbPath);
    try {
      assert.equal(Boolean(r20Upgraded.prepare("SELECT 1 FROM schema_migrations WHERE migration_id = 'v320_r20_room_log_reconcile'").get()), true);
      assert.equal(r20Upgraded.prepare("SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = 'room_r20-from-r19-room'").get()?.room_log_reconcile_needed, 1);
      appendRoomLog(r20Upgraded, { roomId: 'r20-from-r19-room', actor: 'dsh', kind: 'note', message: 'post_r20_dedup' });
      const healedR20 = fs.readFileSync(path.join(r19DoneDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(healedR20.split('dup_r19_persisted').length - 1, 1);
      assert.equal(healedR20.split('> Keep manual note across R20').length - 1, 1);
      assert.equal(healedR20.split('post_r20_dedup').length - 1, 1);
      assert.equal(r20Upgraded.prepare("SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = 'room_r20-from-r19-room'").get()?.room_log_reconcile_needed, 0);
    } finally {
      r20Upgraded.close();
    }

    // 4. R20-P2-3: First-sync crash (room_log_last_size === 0) + foreign DB growth >4KB does not duplicate DB A's row
    const firstDbAPath = path.join(tmp.root, 'r20-first-a.db');
    const firstDbBPath = path.join(tmp.root, 'r20-first-b.db');
    const firstRoomDir = path.join(tmp.ws, 'r20-first-room');
    fs.mkdirSync(firstRoomDir, { recursive: true });
    openHubDb(firstDbAPath).close();

    const crashFirstChild = `
      const fs = await import('node:fs');
      const origAppend = fs.default.appendFileSync;
      fs.default.appendFileSync = function patchedAppend(p, d, o) {
        const r = origAppend.call(this, p, d, o);
        if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('Room initialized:')) {
          process.stdout.write('EXITED_FIRST_INIT_APPEND\\n');
          process.exit(0);
        }
        return r;
      };
      const { openHubDb } = await import(process.env.R20_MOD_DB);
      const { createCollabRoom } = await import(process.env.R20_MOD_ROOM);
      const db = openHubDb(process.env.R20_DB_A);
      await createCollabRoom(db, {
        name: 'r20-first-room',
        projectDir: process.env.R20_ROOM_DIR,
        workspaceRoot: process.env.R20_WS,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    `;
    const firstChildRes = spawnSync(process.execPath, ['--input-type=module', '-e', crashFirstChild], {
      cwd: process.cwd(),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        R20_DB_A: firstDbAPath,
        R20_ROOM_DIR: firstRoomDir,
        R20_WS: tmp.ws,
        R20_MOD_DB: pathToFileURL(path.resolve(process.cwd(), 'src/db.mjs')).href,
        R20_MOD_ROOM: pathToFileURL(path.resolve(process.cwd(), 'src/workspace-room.mjs')).href,
      },
    });
    assert.equal(firstChildRes.status, 0, `firstChild failed: ${firstChildRes.stderr}`);
    assert.equal(firstChildRes.stdout.includes('EXITED_FIRST_INIT_APPEND'), true);

    // DB B appends >8 KB to push DB A's crashed first line well outside the 4 KiB tail
    const foreignB = openHubDb(firstDbBPath);
    try {
      await createCollabRoom(foreignB, {
        name: 'r20-first-room',
        projectDir: firstRoomDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      for (let k = 0; k < 45; k += 1) {
        appendRoomLog(foreignB, { roomId: 'r20-first-room', actor: 'codex', kind: 'note', message: `foreign_push_${k}_${'Y'.repeat(160)}` });
      }
      assert.ok(fs.statSync(path.join(firstRoomDir, 'ROOM-LOG.md')).size > 8000);
    } finally {
      foreignB.close();
    }

    const reopenFirstA = openHubDb(firstDbAPath);
    try {
      const aInst = getDbInstanceId(reopenFirstA);
      assert.equal(reopenFirstA.prepare("SELECT room_log_last_size FROM collab_rooms WHERE room_id = 'room_r20-first-room'").get()?.room_log_last_size, 0);
      assert.equal(reopenFirstA.prepare("SELECT file_synced FROM room_log WHERE room_id = 'room_r20-first-room' AND is_system_init = 1").get()?.file_synced, 0);
      appendRoomLog(reopenFirstA, { roomId: 'r20-first-room', actor: 'dsh', kind: 'note', message: 'dbA_after_foreign_growth' });
      const finalFirstContent = fs.readFileSync(path.join(firstRoomDir, 'ROOM-LOG.md'), 'utf8');
      assert.equal(finalFirstContent.split(`<!-- room_log_id:${aInst}:1 -->`).length - 1, 1);
      assert.equal(finalFirstContent.split('dbA_after_foreign_growth').length - 1, 1);
      assert.ok(reopenFirstA.prepare("SELECT room_log_last_size FROM collab_rooms WHERE room_id = 'room_r20-first-room'").get()?.room_log_last_size > 8000);
      assert.equal(reopenFirstA.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r20-first-room' AND file_synced != 1").get()?.n, 0);
    } finally {
      reopenFirstA.close();
    }
  } finally {
    Date.now = origDateNow;
    fs.unlinkSync = origUnlinkSync;
    fs.openSync = origOpenSync;
    try { if (sleeper && sleeper.exitCode === null) sleeper.kill(); } catch {}
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 21/22/23 Adversarial Remediations (4 P2 Fixes)', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  const { Worker } = await import('node:worker_threads');
  const tmp = makeTempWorkspace('r23-');
  const dbModuleHref = new URL('../src/db.mjs', import.meta.url).href;
  const roomModuleHref = new URL('../src/workspace-room.mjs', import.meta.url).href;
  const origUnlinkSync = fs.unlinkSync;
  const activeChildren = new Set();
  const activeWorkers = new Set();
  const openHandles = [];
  const openDbs = [];

  try {
    // ------------------------------------------------------------------
    // R22 P2-1: Cross-process proceeds immediately when A released lock under unlinkSync EPERM / open AV handle
    // ------------------------------------------------------------------
    const db1Path = path.join(tmp.root, 'r23-p21-a.sqlite');
    const db1BPath = path.join(tmp.root, 'r23-p21-b.sqlite');
    const db1 = openHubDb(db1Path);
    openDbs.push(db1);
    let room1Dir = null;
    let room1Id = null;
    const created1 = await createCollabRoom(db1, {
      name: 'r23-crossproc-release',
      projectDir: tmp.proj,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    room1Id = created1.room_id;
    room1Dir = fs.realpathSync(created1.room_dir);
    const lock1DbPath = path.join(room1Dir, '.ROOM-LOG.md.lock.db');

    // Poison unlinkSync globally for lock paths AND keep a Windows read handle open on .ROOM-LOG.md.lock.db
    const avHandle = fs.openSync(lock1DbPath, 'r');
    openHandles.push(avHandle);
    fs.unlinkSync = (targetPath, ...rest) => {
      const p = String(targetPath);
      if (p.includes('.ROOM-LOG.md.lock')) {
        throw Object.assign(new Error('EPERM: simulated permanent AV unlink block'), { code: 'EPERM' });
      }
      return origUnlinkSync.call(fs, targetPath, ...rest);
    };

    appendRoomLog(db1, { roomId: room1Id, actor: 'codex', kind: 'note', message: 'r23_p21_a_idle' });
    // Process A now stays completely idle! Prepare separate DB B for Process B.
    const db1B = openHubDb(db1BPath);
    const now1 = new Date().toISOString();
    db1B.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r23-crossproc-release', ?, '', '["codex","claude"]', ?, ?)
    `).run(room1Id, room1Dir, now1, now1);
    db1B.close();

    const tStartB = Date.now();
    const procBRes = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const db = openHubDb(${JSON.stringify(db1BPath)});
        try {
          appendRoomLog(db, { roomId: ${JSON.stringify(room1Id)}, actor: 'claude', kind: 'note', message: 'r23_p21_b_fast' });
        } finally {
          db.close();
        }
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const procBMs = Date.now() - tStartB;
    assert.equal(procBRes.status, 0, `Process B stderr: ${procBRes.stderr}`);
    assert.ok(procBMs < 2500, `Process B must acquire immediately without waiting 8s, took ${procBMs}ms`);
    const log1 = fs.readFileSync(path.join(room1Dir, 'ROOM-LOG.md'), 'utf8');
    assert.equal(log1.split('r23_p21_a_idle').length - 1, 1);
    assert.equal(log1.split('r23_p21_b_fast').length - 1, 1);

    fs.unlinkSync = origUnlinkSync;
    fs.closeSync(avHandle);
    openHandles.pop();
    db1.close();
    openDbs.pop();

    // ------------------------------------------------------------------
    // R22 P2-2: Same-PID Node worker_threads MUST NOT evict active main-thread lock >30s
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r23-p22');
    fs.mkdirSync(proj2, { recursive: true });
    const db2Path = path.join(tmp.root, 'r23-p22.sqlite');
    const db2 = openHubDb(db2Path);
    openDbs.push(db2);
    const created2 = await createCollabRoom(db2, {
      name: 'r23-worker-threads',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room2Id = created2.room_id;
    const room2Dir = fs.realpathSync(created2.room_dir);
    const log2Path = path.join(room2Dir, 'ROOM-LOG.md');
    const lock2DbPath = path.join(room2Dir, '.ROOM-LOG.md.lock.db');
    db2.close();
    openDbs.pop();

    // Hold lock exclusively in main thread & age mtime by -45s
    const mainHolder = new DatabaseSync(lock2DbPath);
    mainHolder.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    const aged45s = new Date(Date.now() - 45000);
    fs.utimesSync(lock2DbPath, aged45s, aged45s);

    let workerDone = false;
    const worker = new Worker(
      `
      import { parentPort, workerData } from 'node:worker_threads';
      import { openHubDb } from ${JSON.stringify(dbModuleHref)};
      import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
      const db = openHubDb(workerData.dbPath);
      try {
        appendRoomLog(db, { roomId: workerData.roomId, actor: 'claude', kind: 'note', message: 'r23_worker_row_preserved' });
        parentPort.postMessage({ ok: true, pid: process.pid });
      } catch (err) {
        parentPort.postMessage({ ok: false, error: String(err?.stack || err) });
      } finally {
        db.close();
      }
      `,
      { eval: true, workerData: { dbPath: db2Path, roomId: room2Id } },
    );
    activeWorkers.add(worker);
    const workerPromise = new Promise((resolve, reject) => {
      worker.on('message', (msg) => {
        workerDone = true;
        resolve(msg);
      });
      worker.on('error', reject);
    });

    await new Promise((r) => setTimeout(r, 450));
    assert.equal(workerDone, false, 'same-PID Worker must block while main thread holds lock even if mtime >45s');
    assert.equal(fs.readFileSync(log2Path, 'utf8').includes('r23_worker_row_preserved'), false);

    // Main thread commits a manual line under its held lock and releases cleanly
    fs.appendFileSync(log2Path, '> main_thread_held_line\n', 'utf8');
    mainHolder.exec('ROLLBACK;');
    mainHolder.close();

    const wRes = await workerPromise;
    await worker.terminate();
    activeWorkers.delete(worker);
    assert.equal(wRes.ok, true, `worker error: ${wRes.error}`);
    assert.equal(wRes.pid, process.pid);
    const log2After = fs.readFileSync(log2Path, 'utf8');
    assert.equal(log2After.split('> main_thread_held_line').length - 1, 1);
    assert.equal(log2After.split('r23_worker_row_preserved').length - 1, 1);

    // ------------------------------------------------------------------
    // R22 P2-3: Crash holder killed -> competing children finish with zero .reap/.guard TOCTOU files
    // ------------------------------------------------------------------
    const crashHolder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(${JSON.stringify(lock2DbPath)}); db.exec('BEGIN EXCLUSIVE;'); console.log('LOCKED'); setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    activeChildren.add(crashHolder);
    await new Promise((resolve, reject) => {
      let out = '';
      crashHolder.stdout.on('data', (d) => {
        out += String(d);
        if (out.includes('LOCKED')) resolve();
      });
      crashHolder.once('exit', (c) => reject(new Error(`crashHolder exited early: ${c}`)));
    });
    crashHolder.kill();
    await new Promise((r) => crashHolder.once('exit', r));
    activeChildren.delete(crashHolder);

    const racePromises = ['racer_1', 'racer_2'].map((tag) => new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { openHubDb } from ${JSON.stringify(dbModuleHref)};
          import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
          const db = openHubDb(${JSON.stringify(db2Path)});
          try {
            appendRoomLog(db, { roomId: ${JSON.stringify(room2Id)}, actor: 'codex', kind: 'note', message: ${JSON.stringify(tag)} });
          } finally {
            db.close();
          }
          `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      activeChildren.add(c);
      let stderr = '';
      c.stderr.on('data', (d) => { stderr += String(d); });
      c.on('exit', (code) => {
        activeChildren.delete(c);
        resolve({ code, stderr });
      });
    }));
    const raceResults = await Promise.all(racePromises);
    for (const rr of raceResults) {
      assert.equal(rr.code, 0, `racer stderr: ${rr.stderr}`);
    }
    const final2 = fs.readFileSync(log2Path, 'utf8');
    assert.equal(final2.split('racer_1').length - 1, 1);
    assert.equal(final2.split('racer_2').length - 1, 1);
    assert.equal(fs.existsSync(path.join(room2Dir, '.ROOM-LOG.md.lock.reap')), false);
    assert.equal(fs.existsSync(path.join(room2Dir, '.ROOM-LOG.md.lock.reap.guard')), false);

    // ------------------------------------------------------------------
    // R22 P2-4A: Shrink occurs AFTER outer query & BEFORE physical lock acquisition + crash before COMMIT + regrowth >30KB
    // ------------------------------------------------------------------
    const proj4a = path.join(tmp.ws, 'proj-r23-p24a');
    fs.mkdirSync(proj4a, { recursive: true });
    const db4APath = path.join(tmp.root, 'r23-p24a-a.sqlite');
    const db4BPath = path.join(tmp.root, 'r23-p24a-b.sqlite');
    const db4A = openHubDb(db4APath);
    openDbs.push(db4A);
    const created4a = await createCollabRoom(db4A, {
      name: 'r23-lock-race-shrink',
      projectDir: proj4a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room4aId = created4a.room_id;
    const room4aDir = fs.realpathSync(created4a.room_dir);
    const log4aPath = path.join(room4aDir, 'ROOM-LOG.md');
    const lock4aDbPath = path.join(room4aDir, '.ROOM-LOG.md.lock.db');
    const pad900 = 'x'.repeat(900);
    for (let i = 0; i < 40; i += 1) {
      appendRoomLog(db4A, { roomId: room4aId, actor: 'codex', kind: 'note', message: `seed4a_${i}_${pad900}` });
    }
    const baseline4a = Number(db4A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(room4aId)?.room_log_last_size || 0);
    assert.ok(baseline4a > 21729, `expected baseline4a > 21729, got ${baseline4a}`);
    db4A.close();
    openDbs.pop();

    // Parent acquires physical lock BEFORE Child A starts, simulating B about to shrink ROOM-LOG.md
    const lockBlocker = new DatabaseSync(lock4aDbPath);
    lockBlocker.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    const crashMarker4a = 'row_a_shrink_during_lock_wait';
    const child4aPromise = new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import fs from 'node:fs';
          import path from 'node:path';
          import { openHubDb } from ${JSON.stringify(dbModuleHref)};
          import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
          const targetLog = path.resolve(${JSON.stringify(log4aPath)});
          const origAppend = fs.appendFileSync;
          const origRename = fs.renameSync;
          fs.appendFileSync = (p, data, opts) => {
            const res = origAppend.call(fs, p, data, opts);
            if (path.resolve(String(p)) === targetLog && String(data).includes(${JSON.stringify(crashMarker4a)})) {
              process.exit(2);
            }
            return res;
          };
          fs.renameSync = (from, to) => {
            const res = origRename.call(fs, from, to);
            if (path.resolve(String(to)) === targetLog && origAppend && fs.readFileSync(targetLog, 'utf8').includes(${JSON.stringify(crashMarker4a)})) {
              process.exit(2);
            }
            return res;
          };
          const db = openHubDb(${JSON.stringify(db4APath)});
          appendRoomLog(db, { roomId: ${JSON.stringify(room4aId)}, actor: 'codex', kind: 'note', message: ${JSON.stringify(crashMarker4a)} });
          `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      activeChildren.add(c);
      let stderr = '';
      c.stderr.on('data', (d) => { stderr += String(d); });
      c.on('exit', (code) => {
        activeChildren.delete(c);
        resolve({ code, stderr });
      });
    });

    // Wait so Child A commits row_log, passes outer query, and is blocked at withRoomFileLock
    await new Promise((r) => setTimeout(r, 350));
    // Now shrink ROOM-LOG.md WHILE holding the lock BEFORE releasing to Child A!
    fs.writeFileSync(log4aPath, '# Collab Room: r23-lock-race-shrink\n\n- shrunk-after-outer-precheck\n', 'utf8');
    assert.ok(fs.statSync(log4aPath).size < 400);
    lockBlocker.exec('ROLLBACK;');
    lockBlocker.close();

    const child4aRes = await child4aPromise;
    assert.equal(child4aRes.code, 2, `child4a stderr: ${child4aRes.stderr}`);
    assert.equal(fs.readFileSync(log4aPath, 'utf8').split(crashMarker4a).length - 1, 1);

    // Pre-TX invalidation INSIDE physical lock must have persisted room_log_last_size = 0 before exit(2)!
    const inspect4a = openHubDb(db4APath);
    assert.equal(inspect4a.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(room4aId)?.room_log_last_size, 0);
    inspect4a.close();

    // DB B regrows ROOM-LOG.md past 30KB
    const db4B = openHubDb(db4BPath);
    const now4 = new Date().toISOString();
    db4B.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r23-lock-race-shrink', ?, '', '["codex","claude"]', ?, ?)
    `).run(room4aId, room4aDir, now4, now4);
    const pad950 = 'y'.repeat(950);
    for (let i = 0; i < 45; i += 1) {
      appendRoomLog(db4B, { roomId: room4aId, actor: 'claude', kind: 'note', message: `regrow4a_${i}_${pad950}` });
    }
    assert.ok(fs.statSync(log4aPath).size > 30000);
    db4B.close();

    const recover4a = openHubDb(db4APath);
    try {
      getRoomStatus(recover4a, room4aId);
      assert.equal(fs.readFileSync(log4aPath, 'utf8').split(crashMarker4a).length - 1, 1);
      assert.equal(recover4a.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(room4aId)?.n, 0);
    } finally {
      recover4a.close();
    }

    // ------------------------------------------------------------------
    // R22 P2-4B: Shift-left reconcile epoch bump detects shifted row even when size stays > baseline
    // ------------------------------------------------------------------
    const proj4b = path.join(tmp.ws, 'proj-r23-p24b');
    fs.mkdirSync(proj4b, { recursive: true });
    const db4bAPath = path.join(tmp.root, 'r23-p24b-a.sqlite');
    const db4bBPath = path.join(tmp.root, 'r23-p24b-b.sqlite');
    const db4bA = openHubDb(db4bAPath);
    openDbs.push(db4bA);
    const created4b = await createCollabRoom(db4bA, {
      name: 'r23-epoch-shift-left',
      projectDir: proj4b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room4bId = created4b.room_id;
    const room4bDir = fs.realpathSync(created4b.room_dir);
    const log4bPath = path.join(room4bDir, 'ROOM-LOG.md');
    for (let i = 0; i < 40; i += 1) {
      appendRoomLog(db4bA, { roomId: room4bId, actor: 'codex', kind: 'note', message: `seed4b_${i}_${pad900}` });
    }
    db4bA.close();
    openDbs.pop();

    const crashMarker4b = 'row_a_shift_left_epoch';
    const child4bRes = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const targetLog = path.resolve(${JSON.stringify(log4bPath)});
        const origAppend = fs.appendFileSync;
        fs.appendFileSync = (p, data, opts) => {
          const res = origAppend.call(fs, p, data, opts);
          if (path.resolve(String(p)) === targetLog && String(data).includes(${JSON.stringify(crashMarker4b)})) {
            process.exit(2);
          }
          return res;
        };
        const db = openHubDb(${JSON.stringify(db4bAPath)});
        appendRoomLog(db, { roomId: ${JSON.stringify(room4bId)}, actor: 'codex', kind: 'note', message: ${JSON.stringify(crashMarker4b)} });
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(child4bRes.status, 2, `child4b stderr: ${child4bRes.stderr}`);

    // DB B reconciles ROOM-LOG.md (bumps lock epoch) and appends >30KB pushing row_a_shift_left_epoch far above tail
    const db4bB = openHubDb(db4bBPath);
    const now4b = new Date().toISOString();
    db4bB.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, room_log_reconcile_needed, created_at, updated_at)
      VALUES (?, 'r23-epoch-shift-left', ?, '', '["codex","claude"]', 1, ?, ?)
    `).run(room4bId, room4bDir, now4b, now4b);
    getRoomStatus(db4bB, room4bId);
    for (let i = 0; i < 45; i += 1) {
      appendRoomLog(db4bB, { roomId: room4bId, actor: 'claude', kind: 'note', message: `regrow4b_${i}_${pad950}` });
    }
    assert.ok(fs.statSync(log4bPath).size > 30000);
    db4bB.close();

    const recover4b = openHubDb(db4bAPath);
    try {
      getRoomStatus(recover4b, room4bId);
      assert.equal(fs.readFileSync(log4bPath, 'utf8').split(crashMarker4b).length - 1, 1);
      assert.equal(recover4b.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(room4bId)?.n, 0);
    } finally {
      recover4b.close();
    }
  } finally {
    fs.unlinkSync = origUnlinkSync;
    for (const h of openHandles) { try { fs.closeSync(h); } catch {} }
    for (const d of openDbs) { try { d.close(); } catch {} }
    for (const c of activeChildren) { try { if (c.exitCode === null) c.kill(); } catch {} }
    for (const w of activeWorkers) { try { await w.terminate(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 23/24 Adversarial Remediations (3 P2 + 1 P3 Fixes)', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  const tmp = makeTempWorkspace('r24-');
  const dbModuleHref = new URL('../src/db.mjs', import.meta.url).href;
  const roomModuleHref = new URL('../src/workspace-room.mjs', import.meta.url).href;
  const origPrepare = DatabaseSync.prototype.prepare;
  const activeChildren = new Set();
  const heldLockDbs = [];
  const openHubDbs = [];

  try {
    // ------------------------------------------------------------------
    // R23 P2-1: Post-renameSync crash during rebuild still prevents duplicate after >30KB regrowth
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r24-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1APath = path.join(tmp.root, 'r24-p21-a.sqlite');
    const db1BPath = path.join(tmp.root, 'r24-p21-b.sqlite');
    const db1CPath = path.join(tmp.root, 'r24-p21-c.sqlite');

    const db1BInit = openHubDb(db1BPath);
    openHubDbs.push(db1BInit);
    const created1 = await createCollabRoom(db1BInit, {
      name: 'r24-renamesync-gen',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room1Id = created1.room_id;
    const room1Dir = fs.realpathSync(created1.room_dir);
    const log1Path = path.join(room1Dir, 'ROOM-LOG.md');
    const pad900 = 'x'.repeat(900);
    // Keep only 1 row in db1B later by using raw lines + 40 rows from db1B before deleting from db1B?
    // Even cleaner: db1B seeds 1 small note + 39 rows in db1C (not in db1B), OR manually mark 39 non-B rows?
    // Seed 40 large rows via db1C (so DB A learns >21KB baseline, while DB B itself only owns 1 row!)
    db1BInit.close();
    openHubDbs.pop();

    const db1A = openHubDb(db1APath);
    openHubDbs.push(db1A);
    const now1 = new Date().toISOString();
    db1A.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r24-renamesync-gen', ?, '', '["codex","claude"]', ?, ?)
    `).run(room1Id, room1Dir, now1, now1);
    for (let i = 0; i < 40; i += 1) {
      appendRoomLog(db1A, { roomId: room1Id, actor: 'codex', kind: 'note', message: `seedA_${i}_${pad900}` });
    }
    const base1A = Number(db1A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(room1Id)?.room_log_last_size || 0);
    assert.ok(base1A > 21729, `expected base1A > 21729, got ${base1A}`);
    db1A.close();
    openHubDbs.pop();

    // Child A appends r24_p21_row and crashes after appendFileSync BEFORE COMMIT (file_synced = 0)
    const crashRes1A = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const target = path.resolve(${JSON.stringify(log1Path)});
        const origAppend = fs.appendFileSync;
        fs.appendFileSync = (p, d, o) => {
          const r = origAppend.call(fs, p, d, o);
          if (path.resolve(String(p)) === target && String(d).includes('r24_p21_row')) process.exit(2);
          return r;
        };
        const db = openHubDb(${JSON.stringify(db1APath)});
        appendRoomLog(db, { roomId: ${JSON.stringify(room1Id)}, actor: 'codex', kind: 'note', message: 'r24_p21_row' });
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(crashRes1A.status, 2, `crashRes1A stderr: ${crashRes1A.stderr}`);

    // Child B (which shrinks ROOM-LOG.md via reconcile, keeping only its own init row + untracked human note,
    // wait — simulate B reconciling shrunk file AND crashing right inside fs.renameSync IMMEDIATELY after rename succeeds!)
    // Seed DB A lines were tagged by db1A's db_instance_id, so remove DB A's 40 seed lines from disk before B reconciles
    // OR let DB B have 1 row & overwrite ROOM-LOG.md header + r24_p21_row? No, preserve DB A's r24_p21_row inside B's reconcile!
    const preShrinkLines = fs.readFileSync(log1Path, 'utf8').split(/\r?\n/).filter((l) => !l.includes('seedA_'));
    fs.writeFileSync(log1Path, `${preShrinkLines.join('\n').trim()}\n`, 'utf8');

    const db1BPrep = openHubDb(db1BPath);
    db1BPrep.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(room1Id);
    db1BPrep.close();

    const crashRes1B = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { getRoomStatus } from ${JSON.stringify(roomModuleHref)};
        const target = path.resolve(${JSON.stringify(log1Path)});
        const origRename = fs.renameSync;
        fs.renameSync = (from, to) => {
          origRename.call(fs, from, to);
          if (path.resolve(String(to)) === target) process.exit(3);
        };
        const db = openHubDb(${JSON.stringify(db1BPath)});
        getRoomStatus(db, ${JSON.stringify(room1Id)});
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(crashRes1B.status, 3, `crashRes1B stderr: ${crashRes1B.stderr}`);
    const afterCrash1B = fs.readFileSync(log1Path, 'utf8');
    assert.match(afterCrash1B, /<!-- room_log_gen:[a-f0-9]{16} -->/);
    assert.equal(afterCrash1B.split('r24_p21_row').length - 1, 1);

    // DB C appends >30KB pushing ROOM-LOG.md well past DB A's old 21KB+ baseline
    const db1C = openHubDb(db1CPath);
    openHubDbs.push(db1C);
    const now1C = new Date().toISOString();
    db1C.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r24-renamesync-gen', ?, '', '["codex","claude"]', ?, ?)
    `).run(room1Id, room1Dir, now1C, now1C);
    const pad950 = 'y'.repeat(950);
    for (let i = 0; i < 45; i += 1) {
      appendRoomLog(db1C, { roomId: room1Id, actor: 'claude', kind: 'note', message: `grow1C_${i}_${pad950}` });
    }
    assert.ok(fs.statSync(log1Path).size > 30000);
    db1C.close();
    openHubDbs.pop();

    // DB A recovers without duplicating r24_p21_row despite crash after renameSync!
    const rec1A = openHubDb(db1APath);
    openHubDbs.push(rec1A);
    getRoomStatus(rec1A, room1Id);
    assert.equal(fs.readFileSync(log1Path, 'utf8').split('r24_p21_row').length - 1, 1);
    assert.equal(rec1A.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(room1Id)?.n, 0);
    const genMeta = rec1A.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_gen:${room1Id}`)?.value;
    assert.match(String(genMeta || ''), /^[a-f0-9]{16}$/);
    rec1A.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R23 P2-2: Room re-bound dirA -> dirB while writer waits on dirA physical lock (Log & Claims)
    // ------------------------------------------------------------------
    const dirA = path.join(tmp.ws, 'proj-r24-p22-a');
    const dirB = path.join(tmp.ws, 'proj-r24-p22-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const db2LogPath = path.join(tmp.root, 'r24-p22-log.sqlite');
    const db2Log = openHubDb(db2LogPath);
    openHubDbs.push(db2Log);
    const r2a = await createCollabRoom(db2Log, {
      name: 'r24-rebind-log',
      projectDir: dirA,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDirA = fs.realpathSync(r2a.room_dir);
    const lockADbPath = path.join(realDirA, '.ROOM-LOG.md.lock.db');
    const blockerLogA = new DatabaseSync(lockADbPath);
    heldLockDbs.push(blockerLogA);
    blockerLogA.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');

    const childLogRebind = new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
          import { openHubDb } from ${JSON.stringify(dbModuleHref)};
          import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
          const db = openHubDb(${JSON.stringify(db2LogPath)});
          try {
            appendRoomLog(db, { roomId: ${JSON.stringify(r2a.room_id)}, actor: 'codex', kind: 'note', message: 'r24_moved_to_dir_b' });
          } finally {
            db.close();
          }
          `,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      activeChildren.add(c);
      let stderr = '';
      c.stderr.on('data', (d) => { stderr += String(d); });
      c.on('exit', (code) => { activeChildren.delete(c); resolve({ code, stderr }); });
    });

    await new Promise((r) => setTimeout(r, 350));
    await createCollabRoom(db2Log, {
      name: 'r24-rebind-log',
      projectDir: dirB,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDirB = fs.realpathSync(dirB);
    blockerLogA.exec('ROLLBACK;');
    blockerLogA.close();
    heldLockDbs.pop();

    const logRebindRes = await childLogRebind;
    assert.equal(logRebindRes.code, 0, `log rebind stderr: ${logRebindRes.stderr}`);
    assert.equal(fs.readFileSync(path.join(realDirA, 'ROOM-LOG.md'), 'utf8').includes('r24_moved_to_dir_b'), false);
    assert.equal(fs.readFileSync(path.join(realDirB, 'ROOM-LOG.md'), 'utf8').split('r24_moved_to_dir_b').length - 1, 1);
    assert.equal(db2Log.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r2a.room_id)?.n, 0);
    db2Log.close();
    openHubDbs.pop();

    // Claims re-bind check: must ALSO acquire Dir B2's lock instead of clobbering Dir B2 under Dir A2's lock!
    const dirA2 = path.join(tmp.ws, 'proj-r24-claims-a');
    const dirB2 = path.join(tmp.ws, 'proj-r24-claims-b');
    fs.mkdirSync(dirA2, { recursive: true });
    fs.mkdirSync(dirB2, { recursive: true });
    const db2ClaimsPath = path.join(tmp.root, 'r24-p22-claims.sqlite');
    const db2Claims = openHubDb(db2ClaimsPath);
    openHubDbs.push(db2Claims);
    const rCA = await createCollabRoom(db2Claims, {
      name: 'r24-rebind-claims',
      projectDir: dirA2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDirA2 = fs.realpathSync(dirA2);
    const realDirB2 = fs.realpathSync(dirB2);
    const lockClaimsA2 = path.join(realDirA2, '.CLAIMS.md.lock.db');
    const lockClaimsB2 = path.join(realDirB2, '.CLAIMS.md.lock.db');
    // Pre-init BOTH .CLAIMS.md.lock.db files
    for (const p of [lockClaimsA2, lockClaimsB2]) {
      const initLock = new DatabaseSync(p);
      initLock.exec('PRAGMA journal_mode = PERSIST; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL DEFAULT 0); INSERT OR IGNORE INTO _lock (id) VALUES (1); COMMIT;');
      initLock.close();
    }

    const holdClaimsA2 = new DatabaseSync(lockClaimsA2);
    heldLockDbs.push(holdClaimsA2);
    holdClaimsA2.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');

    const childClaimsWait = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { claimRoomPath } from ${JSON.stringify(roomModuleHref)};
        const db = openHubDb(${JSON.stringify(db2ClaimsPath)});
        try {
          claimRoomPath(db, { roomId: ${JSON.stringify(rCA.room_id)}, ownerAgent: 'codex', pathGlob: 'src/rebound.mjs' });
        } finally {
          db.close();
        }
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    activeChildren.add(childClaimsWait);
    let claimsStderr = '';
    childClaimsWait.stderr.on('data', (d) => { claimsStderr += String(d); });
    const claimsExitPromise = new Promise((resolve) => {
      childClaimsWait.on('exit', (code) => { activeChildren.delete(childClaimsWait); resolve({ code, stderr: claimsStderr }); });
    });

    await new Promise((r) => setTimeout(r, 350));
    await createCollabRoom(db2Claims, {
      name: 'r24-rebind-claims',
      projectDir: dirB2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const holdClaimsB2 = new DatabaseSync(lockClaimsB2);
    heldLockDbs.push(holdClaimsB2);
    holdClaimsB2.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    fs.writeFileSync(path.join(realDirB2, 'CLAIMS.md'), '# SENTINEL_B2_PROTECTED\n', 'utf8');
    // Release A2 lock while B2 lock stays HELD!
    holdClaimsA2.exec('ROLLBACK;');
    holdClaimsA2.close();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(childClaimsWait.exitCode, null, 'Claims writer must re-acquire Dir B2 lock instead of writing while Dir B2 lock is held');
    assert.equal(fs.readFileSync(path.join(realDirB2, 'CLAIMS.md'), 'utf8'), '# SENTINEL_B2_PROTECTED\n');

    holdClaimsB2.exec('ROLLBACK;');
    holdClaimsB2.close();
    const claimsRes = await claimsExitPromise;
    assert.equal(claimsRes.code, 0, `claims rebind stderr: ${claimsRes.stderr}`);
    assert.ok(fs.readFileSync(path.join(realDirB2, 'CLAIMS.md'), 'utf8').includes('src/rebound.mjs'));
    assert.equal(db2Claims.prepare('SELECT claims_file_dirty FROM collab_rooms WHERE room_id = ?').get(rCA.room_id)?.claims_file_dirty, 0);
    db2Claims.close();

    // ------------------------------------------------------------------
    // R23 P2-3 & P3-1: Live legacy R22 .lock coexistence + dead legacy non-unlink + PERSIST on subsequent connection
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r24-p23');
    fs.mkdirSync(proj3, { recursive: true });
    const db3Path = path.join(tmp.root, 'r24-p23.sqlite');
    const db3 = openHubDb(db3Path);
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r24-legacy-persist',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir3 = fs.realpathSync(r3.room_dir);
    const legacyLock3 = path.join(realDir3, '.ROOM-LOG.md.lock');
    db3.close();
    openHubDbs.pop();

    const sleeperLegacy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
    activeChildren.add(sleeperLegacy);
    fs.writeFileSync(legacyLock3, JSON.stringify({ pid: sleeperLegacy.pid, token: 'legacy-r22-live' }), 'utf8');

    const childWaitLegacy = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const db = openHubDb(${JSON.stringify(db3Path)});
        try {
          appendRoomLog(db, { roomId: ${JSON.stringify(r3.room_id)}, actor: 'claude', kind: 'note', message: 'r24_waited_legacy' });
        } finally {
          db.close();
        }
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    activeChildren.add(childWaitLegacy);
    let legacyStderr = '';
    childWaitLegacy.stderr.on('data', (d) => { legacyStderr += String(d); });
    const legacyExitPromise = new Promise((resolve) => {
      childWaitLegacy.on('exit', (code) => { activeChildren.delete(childWaitLegacy); resolve({ code, stderr: legacyStderr }); });
    });

    await new Promise((r) => setTimeout(r, 400));
    assert.equal(childWaitLegacy.exitCode, null, 'R24 writer must yield while live legacy R22 .lock holder is alive');
    assert.equal(fs.readFileSync(path.join(realDir3, 'ROOM-LOG.md'), 'utf8').includes('r24_waited_legacy'), false);

    sleeperLegacy.kill();
    await new Promise((r) => sleeperLegacy.once('exit', r));
    activeChildren.delete(sleeperLegacy);
    const legacyRes = await legacyExitPromise;
    assert.equal(legacyRes.code, 0, `legacy wait stderr: ${legacyRes.stderr}`);
    assert.equal(fs.readFileSync(path.join(realDir3, 'ROOM-LOG.md'), 'utf8').split('r24_waited_legacy').length - 1, 1);
    assert.equal(fs.existsSync(legacyLock3), false, 'dead legacy .lock barrier should be reaped and cleaned upon release');

    // P3-1: Verify subsequent lock DB connection enforces PRAGMA journal_mode = PERSIST
    const observedJournalModes = [];
    DatabaseSync.prototype.prepare = function patchedPrepare(sql) {
      const stmt = origPrepare.call(this, sql);
      if (String(sql).trim().toUpperCase() === 'PRAGMA JOURNAL_MODE = PERSIST;') {
        const origGet = stmt.get.bind(stmt);
        stmt.get = (...args) => {
          const res = origGet(...args);
          observedJournalModes.push(String(res?.journal_mode || '').toLowerCase());
          return res;
        };
      }
      return stmt;
    };
    const db3Follow = openHubDb(db3Path);
    openHubDbs.push(db3Follow);
    appendRoomLog(db3Follow, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r24_p31_persist_verified' });
    DatabaseSync.prototype.prepare = origPrepare;
    assert.ok(observedJournalModes.length >= 1, 'subsequent lock connection must execute PRAGMA journal_mode = PERSIST');
    assert.equal(observedJournalModes.every((m) => m === 'persist'), true);
    assert.equal(db3Follow.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r3.room_id)?.n, 0);
    db3Follow.close();
    openHubDbs.pop();
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
    for (const d of heldLockDbs) {
      try { d.exec('ROLLBACK;'); } catch {}
      try { d.close(); } catch {}
    }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const c of activeChildren) { try { if (c.exitCode === null) c.kill(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 24/25 Adversarial Remediations (3 P2 Fixes)', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const tmp = makeTempWorkspace('r25-');
  const dbModuleHref = new URL('../src/db.mjs', import.meta.url).href;
  const roomModuleHref = new URL('../src/workspace-room.mjs', import.meta.url).href;
  const origUnlinkSync = fs.unlinkSync;
  const activeChildren = new Set();
  const openHubDbs = [];

  try {
    // ------------------------------------------------------------------
    // R24 P2-1: Long header (>600 UTF-8 bytes) keeps <!-- room_log_gen:... --> on line 0
    //           and prevents duplicate rows after post-renameSync crash + >36KB regrowth
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r25-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1APath = path.join(tmp.root, 'r25-p21-a.sqlite');
    const db1BPath = path.join(tmp.root, 'r25-p21-b.sqlite');
    const db1CPath = path.join(tmp.root, 'r25-p21-c.sqlite');

    const db1B = openHubDb(db1BPath);
    openHubDbs.push(db1B);
    const created1 = await createCollabRoom(db1B, {
      name: 'r25-long-header-gen',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room1Id = created1.room_id;
    const room1Dir = fs.realpathSync(created1.room_dir);
    const log1Path = path.join(room1Dir, 'ROOM-LOG.md');
    db1B.close();
    openHubDbs.pop();

    const longHeaderTitle = `# ${'长标题并发验证'.repeat(30)}`; // >600 UTF-8 bytes
    fs.writeFileSync(log1Path, `${longHeaderTitle}\n\n`, 'utf8');

    const db1A = openHubDb(db1APath);
    openHubDbs.push(db1A);
    const now1 = new Date().toISOString();
    db1A.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r25-long-header-gen', ?, '', '["codex","claude"]', ?, ?)
    `).run(room1Id, room1Dir, now1, now1);
    const pad900 = 'x'.repeat(900);
    for (let i = 0; i < 40; i += 1) {
      appendRoomLog(db1A, { roomId: room1Id, actor: 'codex', kind: 'note', message: `seed25_${i}_${pad900}` });
    }
    assert.ok(Number(db1A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(room1Id)?.room_log_last_size || 0) > 22000);
    db1A.close();
    openHubDbs.pop();

    const crashA = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const target = path.resolve(${JSON.stringify(log1Path)});
        const origAppend = fs.appendFileSync;
        fs.appendFileSync = (p, d, o) => {
          const r = origAppend.call(fs, p, d, o);
          if (path.resolve(String(p)) === target && String(d).includes('r25_long_title_row')) process.exit(2);
          return r;
        };
        const db = openHubDb(${JSON.stringify(db1APath)});
        appendRoomLog(db, { roomId: ${JSON.stringify(room1Id)}, actor: 'codex', kind: 'note', message: 'r25_long_title_row' });
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(crashA.status, 2, `crashA stderr: ${crashA.stderr}`);

    // Shrink by keeping long header + init + foreign r25_long_title_row before B reconciles & crashes in renameSync
    const preShrink = fs.readFileSync(log1Path, 'utf8').split(/\r?\n/).filter((l) => !l.includes('seed25_'));
    fs.writeFileSync(log1Path, `${preShrink.join('\n').trim()}\n`, 'utf8');
    const db1BPrep = openHubDb(db1BPath);
    db1BPrep.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(room1Id);
    db1BPrep.close();

    const crashB = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { getRoomStatus } from ${JSON.stringify(roomModuleHref)};
        const target = path.resolve(${JSON.stringify(log1Path)});
        const origRename = fs.renameSync;
        fs.renameSync = (from, to) => {
          origRename.call(fs, from, to);
          if (path.resolve(String(to)) === target) process.exit(3);
        };
        const db = openHubDb(${JSON.stringify(db1BPath)});
        getRoomStatus(db, ${JSON.stringify(room1Id)});
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(crashB.status, 3, `crashB stderr: ${crashB.stderr}`);
    const afterB = fs.readFileSync(log1Path, 'utf8');
    assert.match(afterB.split(/\r?\n/)[0], /^<!-- room_log_gen:[a-f0-9]{16} -->$/);
    assert.equal(afterB.split('长标题并发验证').length - 1, 30);

    // Regrow >36KB via DB C
    const db1C = openHubDb(db1CPath);
    openHubDbs.push(db1C);
    const now1C = new Date().toISOString();
    db1C.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at)
      VALUES (?, 'r25-long-header-gen', ?, '', '["codex","claude"]', ?, ?)
    `).run(room1Id, room1Dir, now1C, now1C);
    const pad950 = 'z'.repeat(950);
    for (let i = 0; i < 55; i += 1) {
      appendRoomLog(db1C, { roomId: room1Id, actor: 'claude', kind: 'note', message: `grow25_${i}_${pad950}` });
    }
    assert.ok(fs.statSync(log1Path).size > 36000);
    db1C.close();
    openHubDbs.pop();

    const rec1A = openHubDb(db1APath);
    openHubDbs.push(rec1A);
    getRoomStatus(rec1A, room1Id);
    assert.equal(fs.readFileSync(log1Path, 'utf8').split('r25_long_title_row').length - 1, 1);
    assert.equal(rec1A.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(room1Id)?.n, 0);
    rec1A.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R24 P2-2: Bidirectional legacy mutex (R25 holds first -> R22 blocked) + unlinkSync EPERM fallback
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r25-p22');
    fs.mkdirSync(proj2, { recursive: true });
    const db2Path = path.join(tmp.root, 'r25-p22.sqlite');
    const db2 = openHubDb(db2Path);
    openHubDbs.push(db2);
    const created2 = await createCollabRoom(db2, {
      name: 'r25-bidir-mutex',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const room2Id = created2.room_id;
    const room2Dir = fs.realpathSync(created2.room_dir);
    const log2Path = path.join(room2Dir, 'ROOM-LOG.md');
    const legacyLock2 = path.join(room2Dir, '.ROOM-LOG.md.lock');
    db2.close();
    openHubDbs.pop();

    // Spawn R25 child that pauses 450ms inside appendFileSync while holding both .lock.db and .lock barrier
    const slowR25 = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const target = path.resolve(${JSON.stringify(log2Path)});
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        const origAppend = fs.appendFileSync;
        fs.appendFileSync = (p, d, o) => {
          if (path.resolve(String(p)) === target && String(d).includes('r25_holds_legacy_first')) {
            console.log('INSIDE_LOCK');
            Atomics.wait(sleepBuf, 0, 0, 450);
          }
          return origAppend.call(fs, p, d, o);
        };
        const db = openHubDb(${JSON.stringify(db2Path)});
        try {
          appendRoomLog(db, { roomId: ${JSON.stringify(room2Id)}, actor: 'codex', kind: 'note', message: 'r25_holds_legacy_first' });
        } finally {
          db.close();
        }
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    activeChildren.add(slowR25);
    let slowR25Stderr = '';
    slowR25.stderr.on('data', (d) => { slowR25Stderr += String(d); });
    const slowR25Exit = new Promise((resolve) => {
      slowR25.on('exit', (code) => { activeChildren.delete(slowR25); resolve({ code, stderr: slowR25Stderr }); });
    });
    await new Promise((resolve, reject) => {
      let out = '';
      slowR25.stdout.on('data', (d) => {
        out += String(d);
        if (out.includes('INSIDE_LOCK')) resolve();
      });
      slowR25.once('exit', (c) => reject(new Error(`slowR25 exited early ${c}: ${slowR25Stderr}`)));
    });

    // While R25 holds lock, legacy R22 O_EXCL open MUST fail EEXIST and observe live slowR25.pid!
    assert.throws(() => fs.openSync(legacyLock2, 'wx'), { code: 'EEXIST' });
    const barrierJson = JSON.parse(fs.readFileSync(legacyLock2, 'utf8'));
    assert.equal(barrierJson.pid, slowR25.pid);
    assert.equal(barrierJson.protocol, 'v3.2-sqlite');

    const slowRes = await slowR25Exit;
    assert.equal(slowRes.code, 0, `slowR25 stderr: ${slowRes.stderr}`);
    assert.equal(fs.existsSync(legacyLock2), false, 'barrier should unlink cleanly on normal release');

    // Verify unlinkSync EPERM fallback marks { pid: 0, released: true } + aged mtime so next writer enters in <2s
    const db2A = openHubDb(db2Path);
    openHubDbs.push(db2A);
    fs.unlinkSync = (p, ...rest) => {
      if (String(p).includes('.ROOM-LOG.md.lock')) {
        throw Object.assign(new Error('EPERM: simulated release barrier pin'), { code: 'EPERM' });
      }
      return origUnlinkSync.call(fs, p, ...rest);
    };
    appendRoomLog(db2A, { roomId: room2Id, actor: 'codex', kind: 'note', message: 'r25_eperm_released_fallback' });
    fs.unlinkSync = origUnlinkSync;
    const relMeta = JSON.parse(fs.readFileSync(legacyLock2, 'utf8'));
    assert.equal(relMeta.pid, 0);
    assert.equal(relMeta.released, true);
    assert.ok(Date.now() - fs.statSync(legacyLock2).mtimeMs > 30000);
    const tNext = Date.now();
    appendRoomLog(db2A, { roomId: room2Id, actor: 'claude', kind: 'note', message: 'r25_reclaims_released_barrier' });
    assert.ok(Date.now() - tNext < 2000);
    assert.equal(fs.existsSync(legacyLock2), false);

    for (const suffix of ['', '.reap']) {
      const target = legacyLock2 + suffix;
      fs.writeFileSync(legacyLock2, JSON.stringify({ pid: 0, token: 'released-main', released: true }));
      if (suffix) fs.writeFileSync(target, JSON.stringify({ pid: 0, token: 'released-reap', released: true }));
      const readOriginal = fs.readFileSync;
      let blockedUnlink = false;
      let blockedVerification = false;
      fs.unlinkSync = (candidate, ...args) => {
        if (candidate === target && !blockedUnlink) {
          blockedUnlink = true;
          throw Object.assign(new Error('Simulated sharing denial during stale-lock removal'), { code: 'EPERM' });
        }
        return origUnlinkSync.call(fs, candidate, ...args);
      };
      fs.readFileSync = (candidate, ...args) => {
        const body = readOriginal.call(fs, candidate, ...args);
        if (candidate === target && blockedUnlink && !blockedVerification && String(body).includes('"pid":' + process.pid + ',')) {
          blockedVerification = true;
          throw Object.assign(new Error('Simulated temporary verification read failure'), { code: 'EBUSY' });
        }
        return body;
      };
      const marker = 'r25_recovery_after_busy_verification_' + (suffix ? 'reap' : 'main');
      try {
        appendRoomLog(db2A, { roomId: room2Id, actor: 'codex', kind: 'note', message: marker });
      } finally {
        fs.unlinkSync = origUnlinkSync;
        fs.readFileSync = readOriginal;
      }
      assert.ok(blockedUnlink && blockedVerification);
      assert.equal(fs.existsSync(legacyLock2), false);
      assert.equal(fs.existsSync(legacyLock2 + '.reap'), false);
      assert.equal(fs.readFileSync(log2Path, 'utf8').split(marker).length - 1, 1);
    }
    db2A.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R24 P2-3: Re-binding room_dir to a fresh empty folder projects full history & claims cleanly
    // ------------------------------------------------------------------
    const dirOld = path.join(tmp.ws, 'proj-r25-old');
    const dirEmptyNew = path.join(tmp.ws, 'proj-r25-new-empty');
    fs.mkdirSync(dirOld, { recursive: true });
    fs.mkdirSync(dirEmptyNew, { recursive: true });
    const db3Path = path.join(tmp.root, 'r25-p23.sqlite');
    const db3 = openHubDb(db3Path);
    openHubDbs.push(db3);

    const created3 = await createCollabRoom(db3, {
      name: 'r25-rebind-empty',
      goal: 'carry full history',
      projectDir: dirOld,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db3, { roomId: created3.room_id, actor: 'codex', kind: 'decision', message: 'r25_hist_decision_1' });
    appendRoomLog(db3, { roomId: created3.room_id, actor: 'claude', kind: 'decision', message: 'r25_hist_decision_2' });
    claimRoomPath(db3, { roomId: created3.room_id, ownerAgent: 'codex', pathGlob: 'src/carried.mjs' });

    await createCollabRoom(db3, {
      name: 'r25-rebind-empty',
      goal: 'carry full history',
      projectDir: dirEmptyNew,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });

    const newLogPath = path.join(fs.realpathSync(dirEmptyNew), 'ROOM-LOG.md');
    const newClaimsPath = path.join(fs.realpathSync(dirEmptyNew), 'CLAIMS.md');
    getRoomStatus(db3, created3.room_id);
    assert.equal(fs.existsSync(newLogPath), true, 're-binding to empty dir must project ROOM-LOG.md immediately');
    const logAfterMove = fs.readFileSync(newLogPath, 'utf8');
    assert.ok(logAfterMove.includes('# Room Activity Log'));
    assert.equal(logAfterMove.split('Room initialized: carry full history').length - 1, 1);
    assert.equal(logAfterMove.split('r25_hist_decision_1').length - 1, 1);
    assert.equal(logAfterMove.split('r25_hist_decision_2').length - 1, 1);
    assert.match(logAfterMove.split(/\r?\n/)[0], /^<!-- room_log_gen:[a-f0-9]{16} -->$/);
    assert.ok(fs.readFileSync(newClaimsPath, 'utf8').includes('src/carried.mjs'));

    appendRoomLog(db3, { roomId: created3.room_id, actor: 'dsh', kind: 'decision', message: 'r25_hist_decision_3' });
    const finalNewLog = fs.readFileSync(newLogPath, 'utf8');
    assert.equal(finalNewLog.split('Room initialized: carry full history').length - 1, 1);
    assert.equal(finalNewLog.split('r25_hist_decision_1').length - 1, 1);
    assert.equal(finalNewLog.split('r25_hist_decision_2').length - 1, 1);
    assert.equal(finalNewLog.split('r25_hist_decision_3').length - 1, 1);
    assert.equal(db3.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(created3.room_id)?.n, 0);
    db3.close();
    openHubDbs.pop();
  } finally {
    fs.unlinkSync = origUnlinkSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const c of activeChildren) { try { if (c.exitCode === null) c.kill(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 25/26 Adversarial Remediations (4 P2 Fixes)', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const tmp = makeTempWorkspace('r26-');
  const dbModuleHref = new URL('../src/db.mjs', import.meta.url).href;
  const roomModuleHref = new URL('../src/workspace-room.mjs', import.meta.url).href;
  const origOpenSync = fs.openSync;
  const origUnlinkSync = fs.unlinkSync;
  const origReadFileSync = fs.readFileSync;
  const activeChildren = new Set();
  const openHubDbs = [];
  const waitExit = (c) => new Promise((resolve) => {
    if (c.exitCode !== null) return resolve();
    c.once('exit', resolve);
  });

  try {
    // ------------------------------------------------------------------
    // R25 P2-1: Stale legacy .lock reap uses .reap generation check -> 0 unlinks against successor
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r26-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1Path = path.join(tmp.root, 'r26-p21.sqlite');
    const db1 = openHubDb(db1Path);
    openHubDbs.push(db1);
    const r1 = await createCollabRoom(db1, {
      name: 'r26-reap-successor',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir1 = fs.realpathSync(r1.room_dir);
    const legacyLock1 = path.join(realDir1, '.ROOM-LOG.md.lock');
    const reapLock1 = `${legacyLock1}.reap`;

    const sleeper1 = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 220);'], { stdio: 'ignore', windowsHide: true });
    activeChildren.add(sleeper1);
    fs.writeFileSync(legacyLock1, JSON.stringify({ pid: 999999, token: 'dead-gen-r26' }), 'utf8');

    let swappedOnce = false;
    let unlinksAgainstLiveSuccessor = 0;
    const isAlive = isProcessAlive;
    fs.openSync = (targetPath, flags, mode) => {
      const fd = origOpenSync.call(fs, targetPath, flags, mode);
      if (!swappedOnce && path.resolve(String(targetPath)) === path.resolve(reapLock1) && flags === 'wx') {
        swappedOnce = true;
        fs.writeFileSync(legacyLock1, JSON.stringify({ pid: sleeper1.pid, token: 'live-successor-r26' }), 'utf8');
      }
      return fd;
    };
    fs.unlinkSync = (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(legacyLock1) && isAlive(sleeper1.pid)) {
        try {
          if (origReadFileSync.call(fs, legacyLock1, 'utf8').includes('live-successor-r26')) {
            unlinksAgainstLiveSuccessor += 1;
          }
        } catch {}
      }
      return origUnlinkSync.call(fs, targetPath, ...rest);
    };

    try {
      appendRoomLog(db1, { roomId: r1.room_id, actor: 'codex', kind: 'note', message: 'r26_p21_safe_reap' });
    } finally {
      fs.openSync = origOpenSync;
      fs.unlinkSync = origUnlinkSync;
    }
    await waitExit(sleeper1);
    activeChildren.delete(sleeper1);
    assert.equal(swappedOnce, true);
    assert.equal(unlinksAgainstLiveSuccessor, 0, 'stale legacy reap must never unlink newly swapped live successor');
    assert.equal(fs.readFileSync(path.join(realDir1, 'ROOM-LOG.md'), 'utf8').split('r26_p21_safe_reap').length - 1, 1);
    assert.equal(db1.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r1.room_id)?.n, 0);
    db1.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R25 P2-2: Single transient readFileSync EBUSY during releaseBarrierTokenFile must NOT strand PID
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r26-p22');
    fs.mkdirSync(proj2, { recursive: true });
    const db2Path = path.join(tmp.root, 'r26-p22.sqlite');
    const db2 = openHubDb(db2Path);
    openHubDbs.push(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r26-release-ebusy',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir2 = fs.realpathSync(r2.room_dir);
    const legacyLock2 = path.join(realDir2, '.ROOM-LOG.md.lock');

    let injectReadEbusyOnce = true;
    fs.readFileSync = (targetPath, ...rest) => {
      if (injectReadEbusyOnce && path.resolve(String(targetPath)) === path.resolve(legacyLock2)) {
        injectReadEbusyOnce = false;
        throw Object.assign(new Error('EBUSY: simulated single transient read EBUSY on release'), { code: 'EBUSY' });
      }
      return origReadFileSync.call(fs, targetPath, ...rest);
    };
    try {
      appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r26_ebusy_rel_1' });
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(injectReadEbusyOnce, false);
    assert.equal(fs.existsSync(legacyLock2), false, 'retry after transient EBUSY must clean up .lock before releasing .lock.db');
    db2.close();
    openHubDbs.pop();

    const tChildStart = Date.now();
    const res2Child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const db = openHubDb(${JSON.stringify(db2Path)});
        try {
          appendRoomLog(db, { roomId: ${JSON.stringify(r2.room_id)}, actor: 'claude', kind: 'note', message: 'r26_ebusy_rel_2' });
        } finally {
          db.close();
        }
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(res2Child.status, 0, `child append stderr: ${res2Child.stderr}`);
    assert.ok(Date.now() - tChildStart < 2500, 'next writer must finish without 8s stall after transient release EBUSY');
    const log2 = fs.readFileSync(path.join(realDir2, 'ROOM-LOG.md'), 'utf8');
    assert.equal(log2.split('r26_ebusy_rel_1').length - 1, 1);
    assert.equal(log2.split('r26_ebusy_rel_2').length - 1, 1);

    // ------------------------------------------------------------------
    // R25 P2-3: Pre-R26 DB with R24 crashed long-header file (gen >512B) heals cleanly on upgrade
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r26-p23');
    fs.mkdirSync(proj3, { recursive: true });
    const db3Path = path.join(tmp.root, 'r26-p23-old.sqlite');
    const db3 = openHubDb(db3Path);
    openHubDbs.push(db3);
    const db3InstanceId = getDbInstanceId(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r26-upgrade-longgen',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir3 = fs.realpathSync(r3.room_dir);
    const log3Path = path.join(realDir3, 'ROOM-LOG.md');
    const r3Ts = '2026-11-29T17:00:00.000Z';
    const r3Row = db3.prepare(`
      INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init)
      VALUES (?, 'codex', 'note', 'r26_r24_longgen_crashed', ?, 0, 0)
    `).run(r3.room_id, r3Ts);
    const r3RowId = Number(r3Row.lastInsertRowid);
    db3.prepare('UPDATE collab_rooms SET room_log_last_size = 22500, room_log_reconcile_needed = 0 WHERE room_id = ?').run(r3.room_id);
    db3.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").run();
    db3.close();
    openHubDbs.pop();

    const longTitleR24 = `# ${'存量长标题偏移超过五一二字节测试'.repeat(25)}`; // >1100 bytes before gen comment
    const foreignGrowth = Array.from({ length: 40 }, (_, i) => `- \`2026-11-29T17:01:00.000Z\` [claude] (note) fgrow_${i}_${'k'.repeat(900)}`).join('\n');
    fs.writeFileSync(
      log3Path,
      [
        longTitleR24,
        '<!-- room_log_gen:0123456789abcdef -->',
        `- \`${r3Ts}\` [codex] (note) r26_r24_longgen_crashed <!-- room_log_id:${db3InstanceId}:${r3RowId} -->`,
        foreignGrowth,
        '',
      ].join('\n'),
      'utf8',
    );
    assert.ok(Buffer.byteLength(longTitleR24, 'utf8') > 600);
    assert.ok(fs.statSync(log3Path).size > 35000);

    const db3Upgraded = openHubDb(db3Path);
    openHubDbs.push(db3Upgraded);
    assert.equal(Boolean(db3Upgraded.prepare("SELECT 1 FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").get()), true);
    getRoomStatus(db3Upgraded, r3.room_id);
    const log3After = fs.readFileSync(log3Path, 'utf8');
    assert.equal(log3After.split('r26_r24_longgen_crashed').length - 1, 1);
    assert.match(log3After.split(/\r?\n/)[0], /^<!-- room_log_gen:[a-f0-9]{16} -->$/);
    assert.equal(db3Upgraded.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r3.room_id)?.n, 0);
    db3Upgraded.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R25 P2-4: Pre-R26 already-moved DB projects missing history on upgrade + runtime missing-file self-heal
    // ------------------------------------------------------------------
    const dir4Old = path.join(tmp.ws, 'proj-r26-p24-old');
    const dir4MovedEmpty = path.join(tmp.ws, 'proj-r26-p24-moved-empty');
    fs.mkdirSync(dir4Old, { recursive: true });
    fs.mkdirSync(dir4MovedEmpty, { recursive: true });
    const db4Path = path.join(tmp.root, 'r26-p24.sqlite');
    const db4 = openHubDb(db4Path);
    openHubDbs.push(db4);
    const r4 = await createCollabRoom(db4, {
      name: 'r26-moved-unprojected',
      projectDir: dir4Old,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'decision', message: 'r26_old_decision_pre_upgrade' });
    // Simulate R24 DB state where room_dir already moved to empty dir4MovedEmpty without projecting history
    const realMovedEmpty = fs.realpathSync(dir4MovedEmpty);
    db4.prepare('UPDATE collab_rooms SET room_dir = ?, room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?')
      .run(realMovedEmpty, r4.room_id);
    db4.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").run();
    db4.close();
    openHubDbs.pop();

    const db4Up = openHubDb(db4Path);
    openHubDbs.push(db4Up);
    await createCollabRoom(db4Up, {
      name: 'r26-moved-unprojected',
      projectDir: realMovedEmpty,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    getRoomStatus(db4Up, r4.room_id);
    appendRoomLog(db4Up, { roomId: r4.room_id, actor: 'claude', kind: 'decision', message: 'r26_new_decision_post_upgrade' });

    const movedLogPath = path.join(realMovedEmpty, 'ROOM-LOG.md');
    const movedContent = fs.readFileSync(movedLogPath, 'utf8');
    assert.equal(movedContent.split('Room initialized:').length - 1, 1);
    assert.equal(movedContent.split('r26_old_decision_pre_upgrade').length - 1, 1);
    assert.equal(movedContent.split('r26_new_decision_post_upgrade').length - 1, 1);
    assert.equal(db4Up.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r4.room_id)?.n, 0);

    // Runtime defense-in-depth: even if ROOM-LOG.md is removed on an already-migrated DB, appendRoomLog rebuilds history
    fs.unlinkSync(movedLogPath);
    appendRoomLog(db4Up, { roomId: r4.room_id, actor: 'dsh', kind: 'decision', message: 'r26_after_runtime_delete' });
    const rebuiltContent = fs.readFileSync(movedLogPath, 'utf8');
    assert.equal(rebuiltContent.split('Room initialized:').length - 1, 1);
    assert.equal(rebuiltContent.split('r26_old_decision_pre_upgrade').length - 1, 1);
    assert.equal(rebuiltContent.split('r26_new_decision_post_upgrade').length - 1, 1);
    assert.equal(rebuiltContent.split('r26_after_runtime_delete').length - 1, 1);
    db4Up.close();
    openHubDbs.pop();
  } finally {
    fs.openSync = origOpenSync;
    fs.unlinkSync = origUnlinkSync;
    fs.readFileSync = origReadFileSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const c of activeChildren) { try { if (c.exitCode === null) c.kill(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 26/27 Adversarial Remediations (3 P2 + 1 P3 Fixes)', async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const tmp = makeTempWorkspace('r27-');
  const dbModuleHref = new URL('../src/db.mjs', import.meta.url).href;
  const roomModuleHref = new URL('../src/workspace-room.mjs', import.meta.url).href;
  const origOpenSync = fs.openSync;
  const origUnlinkSync = fs.unlinkSync;
  const origReadFileSync = fs.readFileSync;
  const activeChildren = new Set();
  const openHubDbs = [];
  const waitExit = (c) => new Promise((resolve) => {
    if (c.exitCode !== null) return resolve();
    c.once('exit', resolve);
  });
  const isAlive = isProcessAlive;

  try {
    // ------------------------------------------------------------------
    // R26 P2-1a: Reaping stale .reap uses .reap.guard -> 0 unlinks against live .reap successor
    // ------------------------------------------------------------------
    const proj1a = path.join(tmp.ws, 'proj-r27-p21a');
    fs.mkdirSync(proj1a, { recursive: true });
    const db1aPath = path.join(tmp.root, 'r27-p21a.sqlite');
    const db1a = openHubDb(db1aPath);
    openHubDbs.push(db1a);
    const r1a = await createCollabRoom(db1a, {
      name: 'r27-reap-guard-race',
      projectDir: proj1a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir1a = fs.realpathSync(r1a.room_dir);
    const legacyLock1a = path.join(realDir1a, '.ROOM-LOG.md.lock');
    const reapLock1a = `${legacyLock1a}.reap`;
    const reapGuard1a = `${reapLock1a}.guard`;

    const sleeper1a = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 260);'], { stdio: 'ignore', windowsHide: true });
    activeChildren.add(sleeper1a);
    fs.writeFileSync(legacyLock1a, JSON.stringify({ pid: 999999, token: 'dead-main-r27a' }), 'utf8');
    fs.writeFileSync(reapLock1a, JSON.stringify({ pid: 999998, token: 'dead-reap-r27a' }), 'utf8');

    let swappedReapOnce = false;
    let unlinksAgainstLiveReap = 0;
    fs.openSync = (targetPath, flags, mode) => {
      const fd = origOpenSync.call(fs, targetPath, flags, mode);
      if (!swappedReapOnce && path.resolve(String(targetPath)) === path.resolve(reapGuard1a) && flags === 'wx') {
        swappedReapOnce = true;
        fs.writeFileSync(reapLock1a, JSON.stringify({ pid: sleeper1a.pid, token: 'live-reap-successor-r27' }), 'utf8');
      }
      return fd;
    };
    fs.unlinkSync = (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(reapLock1a) && isAlive(sleeper1a.pid)) {
        try {
          if (origReadFileSync.call(fs, reapLock1a, 'utf8').includes('live-reap-successor-r27')) {
            unlinksAgainstLiveReap += 1;
          }
        } catch {}
      }
      return origUnlinkSync.call(fs, targetPath, ...rest);
    };

    try {
      appendRoomLog(db1a, { roomId: r1a.room_id, actor: 'codex', kind: 'note', message: 'r27_p21_reap_guard_safe' });
    } finally {
      fs.openSync = origOpenSync;
      fs.unlinkSync = origUnlinkSync;
    }
    await waitExit(sleeper1a);
    activeChildren.delete(sleeper1a);
    assert.equal(swappedReapOnce, true);
    assert.equal(unlinksAgainstLiveReap, 0, '.reap.guard must prevent unlinking swapped live .reap successor');
    assert.equal(fs.readFileSync(path.join(realDir1a, 'ROOM-LOG.md'), 'utf8').split('r27_p21_reap_guard_safe').length - 1, 1);
    assert.equal(db1a.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r1a.room_id)?.n, 0);
    db1a.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R26 P2-1b: Stale .reap.guard is taken over via open fd without unlinking path
    // ------------------------------------------------------------------
    const proj1b = path.join(tmp.ws, 'proj-r27-p21b');
    fs.mkdirSync(proj1b, { recursive: true });
    const db1bPath = path.join(tmp.root, 'r27-p21b.sqlite');
    const db1b = openHubDb(db1bPath);
    openHubDbs.push(db1b);
    const r1b = await createCollabRoom(db1b, {
      name: 'r27-stale-guard-fd',
      projectDir: proj1b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir1b = fs.realpathSync(r1b.room_dir);
    const legacyLock1b = path.join(realDir1b, '.ROOM-LOG.md.lock');
    const reapLock1b = `${legacyLock1b}.reap`;
    const reapGuard1b = `${reapLock1b}.guard`;
    fs.writeFileSync(legacyLock1b, JSON.stringify({ pid: 999997, token: 'dead-main-r27b' }), 'utf8');
    fs.writeFileSync(reapLock1b, JSON.stringify({ pid: 999996, token: 'dead-reap-r27b' }), 'utf8');
    fs.writeFileSync(reapGuard1b, JSON.stringify({ pid: 999995, token: 'dead-guard-r27b' }), 'utf8');

    let unlinksOfDeadGuard = 0;
    fs.unlinkSync = (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(reapGuard1b)) {
        try {
          if (origReadFileSync.call(fs, reapGuard1b, 'utf8').includes('dead-guard-r27b')) {
            unlinksOfDeadGuard += 1;
          }
        } catch {}
      }
      return origUnlinkSync.call(fs, targetPath, ...rest);
    };
    try {
      appendRoomLog(db1b, { roomId: r1b.room_id, actor: 'claude', kind: 'note', message: 'r27_p21_fd_guard_takeover' });
    } finally {
      fs.unlinkSync = origUnlinkSync;
    }
    assert.equal(unlinksOfDeadGuard, 0, 'stale .reap.guard takeover must use open fd without unlinking predecessor token');
    assert.equal(fs.readFileSync(path.join(realDir1b, 'ROOM-LOG.md'), 'utf8').split('r27_p21_fd_guard_takeover').length - 1, 1);
    assert.equal(db1b.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r1b.room_id)?.n, 0);
    db1b.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R26 P2-2: Sustained >2.6s readFileSync EBUSY on barrier release recovers via capped backoff
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r27-p22');
    fs.mkdirSync(proj2, { recursive: true });
    const db2Path = path.join(tmp.root, 'r27-p22.sqlite');
    const db2 = openHubDb(db2Path);
    openHubDbs.push(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r27-sustained-ebusy',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const realDir2 = fs.realpathSync(r2.room_dir);
    const legacyLock2 = path.join(realDir2, '.ROOM-LOG.md.lock');

    const ebusyUntil = Date.now() + 2700;
    let ebusyReadHits = 0;
    fs.readFileSync = (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(legacyLock2) && Date.now() < ebusyUntil) {
        ebusyReadHits += 1;
        throw Object.assign(new Error('EBUSY: simulated 2.7s read block on release'), { code: 'EBUSY' });
      }
      return origReadFileSync.call(fs, targetPath, ...rest);
    };
    try {
      appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r27_sustained_ebusy_1' });
      assert.ok(ebusyReadHits >= 6, 'initial sync release retries must hit EBUSY');
      assert.equal(fs.existsSync(legacyLock2), true, 'lock file should still exist during sustained EBUSY');

      const waitUntil = ebusyUntil + 900;
      while (fs.existsSync(legacyLock2) && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(fs.existsSync(legacyLock2), false, 'capped-backoff retry must clean up .lock after >2.6s EBUSY ends');
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    db2.close();
    openHubDbs.pop();

    const tChild2Start = Date.now();
    const res2Child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { openHubDb } from ${JSON.stringify(dbModuleHref)};
        import { appendRoomLog } from ${JSON.stringify(roomModuleHref)};
        const db = openHubDb(${JSON.stringify(db2Path)});
        try {
          appendRoomLog(db, { roomId: ${JSON.stringify(r2.room_id)}, actor: 'claude', kind: 'note', message: 'r27_sustained_ebusy_2' });
        } finally {
          db.close();
        }
        `,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(res2Child.status, 0, `child append stderr: ${res2Child.stderr}`);
    assert.ok(Date.now() - tChild2Start < 2500, 'next writer must finish without 8s stall after >2.6s EBUSY recovery');
    const log2 = fs.readFileSync(path.join(realDir2, 'ROOM-LOG.md'), 'utf8');
    assert.equal(log2.split('r27_sustained_ebusy_1').length - 1, 1);
    assert.equal(log2.split('r27_sustained_ebusy_2').length - 1, 1);

    // ------------------------------------------------------------------
    // R26 P2-3: Multi-DB shared room preserves foreign active claims on upgrade & writes; owning DB self-heals
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r27-p23-shared');
    fs.mkdirSync(proj3, { recursive: true });
    const dbYPath = path.join(tmp.root, 'r27-p23-dby.sqlite');
    const dbXPath = path.join(tmp.root, 'r27-p23-dbx.sqlite');

    const dbY = openHubDb(dbYPath);
    openHubDbs.push(dbY);
    const dbYInstanceId = getDbInstanceId(dbY);
    const rY = await createCollabRoom(dbY, {
      name: 'r27-shared-claims',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimY = claimRoomPath(dbY, {
      roomId: rY.room_id,
      pathGlob: 'src/db-y/*',
      ownerAgent: 'codex',
      ttlMinutes: 40,
      notes: 'held by DB Y',
    });
    const sharedClaimsPath = path.join(fs.realpathSync(rY.room_dir), 'CLAIMS.md');
    assert.ok(fs.readFileSync(sharedClaimsPath, 'utf8').includes('src/db-y/*'));
    // Strip origin comment to verify pre-R27 untagged foreign active row is ALSO preserved by DB X
    const untaggedClaims = fs.readFileSync(sharedClaimsPath, 'utf8').replace(/\s*<!--\s*claim_origin:[^>]+-->/g, '');
    fs.writeFileSync(sharedClaimsPath, untaggedClaims, 'utf8');

    const dbX = openHubDb(dbXPath);
    openHubDbs.push(dbX);
    const rX = await createCollabRoom(dbX, {
      name: 'r27-shared-claims',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(dbX, { roomId: rX.room_id, actor: 'claude', kind: 'note', message: 'r27_dbx_log_only' });
    dbX.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
    dbX.close();
    openHubDbs.pop();

    const dbXUp = openHubDb(dbXPath);
    openHubDbs.push(dbXUp);
    assert.equal(dbXUp.prepare('SELECT claims_file_dirty FROM collab_rooms WHERE room_id = ?').get(rX.room_id)?.claims_file_dirty, 0);
    getRoomStatus(dbXUp, rX.room_id);
    const claimsAfterDbXUpgrade = fs.readFileSync(sharedClaimsPath, 'utf8');
    assert.ok(claimsAfterDbXUpgrade.includes('src/db-y/*'), 'log-only DB X upgrade must preserve DB Y active claim');
    assert.ok(claimsAfterDbXUpgrade.includes('| active |'));

    // Even when DB X claims & releases its own zone (forcing CLAIMS.md rewrite), DB Y active claim stays preserved
    const claimX = claimRoomPath(dbXUp, {
      roomId: rX.room_id,
      pathGlob: 'src/db-x/*',
      ownerAgent: 'claude',
      ttlMinutes: 30,
    });
    const claimsWhileBothActive = fs.readFileSync(sharedClaimsPath, 'utf8');
    assert.ok(claimsWhileBothActive.includes('src/db-y/*'));
    assert.ok(claimsWhileBothActive.includes('src/db-x/*'));

    releaseRoomClaim(dbXUp, { claimId: claimX.claim_id, ownerAgent: 'claude' });
    const claimsAfterDbXRelease = fs.readFileSync(sharedClaimsPath, 'utf8');
    assert.ok(claimsAfterDbXRelease.includes('`src/db-y/*` | `codex`'), 'DB X releasing own claim must keep DB Y active claim');
    assert.ok(claimsAfterDbXRelease.includes('| active |'));
    assert.ok(claimsAfterDbXRelease.includes('`src/db-x/*`'));

    // Simulate pre-R27 wiped CLAIMS.md while DB Y's own claims_file_dirty === 0 -> getRoomStatus on DB Y restores & tags it
    fs.writeFileSync(
      sharedClaimsPath,
      '# Active File & Zone Claims — r27-shared-claims\n\n| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |\n|---|---|---|---|---|\n| `ROOM-LOG.md` | `collab-hub` | — | append-only | No active exclusive path claims |\n',
      'utf8',
    );
    assert.equal(dbY.prepare('SELECT claims_file_dirty FROM collab_rooms WHERE room_id = ?').get(rY.room_id)?.claims_file_dirty, 0);
    getRoomStatus(dbY, rY.room_id);
    const claimsHealedByY = fs.readFileSync(sharedClaimsPath, 'utf8');
    assert.ok(claimsHealedByY.includes('`src/db-y/*` | `codex`'));
    assert.ok(claimsHealedByY.includes(`<!-- claim_origin:${dbYInstanceId}:${claimY.claim_id} -->`));
    dbXUp.close();
    openHubDbs.pop();
    dbY.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R26 P3-1: getRoomStatus & reconcileStaleClaimsInAllRooms restore deleted ROOM-LOG.md when all rows file_synced=1
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r27-p31-missing');
    fs.mkdirSync(proj4, { recursive: true });
    const db4Path = path.join(tmp.root, 'r27-p31.sqlite');
    const db4 = openHubDb(db4Path);
    openHubDbs.push(db4);
    const r4 = await createCollabRoom(db4, {
      name: 'r27-missing-log-status',
      goal: 'restore deleted ROOM-LOG without append',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'decision', message: 'r27_p31_d1' });
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'claude', kind: 'decision', message: 'r27_p31_d2' });
    assert.equal(db4.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r4.room_id)?.n, 0);
    assert.equal(db4.prepare('SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r4.room_id)?.room_log_reconcile_needed, 0);

    const log4Path = path.join(fs.realpathSync(r4.room_dir), 'ROOM-LOG.md');
    fs.unlinkSync(log4Path);
    assert.equal(fs.existsSync(log4Path), false);

    getRoomStatus(db4, r4.room_id);
    assert.equal(fs.existsSync(log4Path), true, 'getRoomStatus must immediately restore missing ROOM-LOG.md');
    const restoredByStatus = fs.readFileSync(log4Path, 'utf8');
    assert.match(restoredByStatus.split(/\r?\n/)[0], /^<!-- room_log_gen:[a-f0-9]{16} -->$/);
    assert.equal(restoredByStatus.split('Room initialized: restore deleted ROOM-LOG without append').length - 1, 1);
    assert.equal(restoredByStatus.split('r27_p31_d1').length - 1, 1);
    assert.equal(restoredByStatus.split('r27_p31_d2').length - 1, 1);

    fs.unlinkSync(log4Path);
    reconcileStaleClaimsInAllRooms(db4);
    assert.equal(fs.existsSync(log4Path), true, 'reconcileStaleClaimsInAllRooms must immediately restore missing ROOM-LOG.md');
    const restoredBySweep = fs.readFileSync(log4Path, 'utf8');
    assert.equal(restoredBySweep.split('r27_p31_d1').length - 1, 1);
    assert.equal(restoredBySweep.split('r27_p31_d2').length - 1, 1);
    assert.equal(db4.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r4.room_id)?.n, 0);
    db4.close();
    openHubDbs.pop();
  } finally {
    fs.openSync = origOpenSync;
    fs.unlinkSync = origUnlinkSync;
    fs.readFileSync = origReadFileSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const c of activeChildren) { try { if (c.exitCode === null) c.kill(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 27/28 Adversarial Remediations (5 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('r28-');
  const origLstatSync = fs.lstatSync;
  const origReadFileSync = fs.readFileSync;
  const origRenameSync = fs.renameSync;
  const openHubDbs = [];

  try {
    // ------------------------------------------------------------------
    // R27 P2-1: Untagged foreign active claim preserved even if other DB released same path/owner/scope
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r28-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1APath = path.join(tmp.root, 'r28-p21-dba.sqlite');
    const db1BPath = path.join(tmp.root, 'r28-p21-dbb.sqlite');

    const db1A = openHubDb(db1APath);
    openHubDbs.push(db1A);
    const r1A = await createCollabRoom(db1A, {
      name: 'r28-untagged-collision',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const relTarget = claimRoomPath(db1A, {
      roomId: r1A.room_id,
      pathGlob: 'src/shared-target.mjs',
      ownerAgent: 'codex',
      taskScope: 's1',
      ttlMinutes: 10,
      notes: 'historical A',
    });
    releaseRoomClaim(db1A, { claimId: relTarget.claim_id, ownerAgent: 'codex', taskScope: 's1' });

    const db1B = openHubDb(db1BPath);
    openHubDbs.push(db1B);
    const r1B = await createCollabRoom(db1B, {
      name: 'r28-untagged-collision',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db1B, {
      roomId: r1B.room_id,
      pathGlob: 'src/shared-target.mjs',
      ownerAgent: 'codex',
      taskScope: 's1',
      ttlMinutes: 45,
      notes: 'historical A',
    });
    const claimsPath1 = path.join(fs.realpathSync(proj1), 'CLAIMS.md');
    // Convert active claim on disk to legacy untagged row format
    fs.writeFileSync(
      claimsPath1,
      fs.readFileSync(claimsPath1, 'utf8').replace(/\s*<!--\s*claim_origin:[^>]+-->/g, ''),
      'utf8',
    );
    db1A.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
    db1A.close();
    openHubDbs.pop();

    const db1AUp = openHubDb(db1APath);
    openHubDbs.push(db1AUp);
    getRoomStatus(db1AUp, r1A.room_id);
    const claims1AfterUpgrade = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(claims1AfterUpgrade.includes('`src/shared-target.mjs` | `codex (s1)`'));
    assert.equal(claims1AfterUpgrade.split('| active |').length - 1, 1, 'untagged foreign active claim must survive DB A upgrade');

    // Also rewrite CLAIMS.md via another claim/release cycle on DB A -> DB B active claim must STILL survive
    const cOtherA = claimRoomPath(db1AUp, {
      roomId: r1A.room_id,
      pathGlob: 'src/other-a.mjs',
      ownerAgent: 'claude',
      ttlMinutes: 20,
    });
    releaseRoomClaim(db1AUp, { claimId: cOtherA.claim_id, ownerAgent: 'claude' });
    const claims1AfterRewrite = fs.readFileSync(claimsPath1, 'utf8');
    assert.equal(
      claims1AfterRewrite.split(/\r?\n/).filter((l) => l.includes('`src/shared-target.mjs`') && l.includes('| active |')).length,
      1,
      'untagged foreign active claim must survive DB A CLAIMS.md rewrite',
    );
    assert.equal(getRoomStatus(db1B, r1B.room_id).active_claims.length, 1);
    db1AUp.close();
    openHubDbs.pop();
    db1B.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R27 P2-2: Valid path_glob containing backticks round-trips across DBs with 0 rewrite loops
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r28-p22-backticks');
    fs.mkdirSync(proj2, { recursive: true });
    const db2Y = openHubDb(path.join(tmp.root, 'r28-p22-y.sqlite'));
    const db2X = openHubDb(path.join(tmp.root, 'r28-p22-x.sqlite'));
    openHubDbs.push(db2Y, db2X);
    const r2Y = await createCollabRoom(db2Y, {
      name: 'r28-backtick-paths',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const backtickPath = 'src/tpl`v1``a.mjs';
    claimRoomPath(db2Y, { roomId: r2Y.room_id, pathGlob: backtickPath, ownerAgent: 'codex', ttlMinutes: 35 });

    const r2X = await createCollabRoom(db2X, {
      name: 'r28-backtick-paths',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db2X, { roomId: r2X.room_id, pathGlob: 'src/other-x.mjs', ownerAgent: 'claude', ttlMinutes: 35 });

    const claimsPath2 = path.join(fs.realpathSync(proj2), 'CLAIMS.md');
    const claims2Text = fs.readFileSync(claimsPath2, 'utf8');
    assert.ok(claims2Text.includes(backtickPath), 'backtick claim path must survive foreign DB CLAIMS.md rewrite');
    assert.equal(claims2Text.split('| active |').length - 1, 2);

    let renameCount2 = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(claimsPath2)) renameCount2 += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db2Y, r2Y.room_id);
      getRoomStatus(db2Y, r2Y.room_id);
      getRoomStatus(db2X, r2X.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renameCount2, 0, 'checkMissingFiles must parse backtick path claim_origin cleanly without rewrite loop');
    db2Y.close();
    db2X.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // R27 P2-3: 61+ active claims all projected in CLAIMS.md with 0 rewrite loop
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r28-p23-61claims');
    fs.mkdirSync(proj3, { recursive: true });
    const db3 = openHubDb(path.join(tmp.root, 'r28-p23.sqlite'));
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r28-61-active-claims',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    for (let i = 0; i < 61; i += 1) {
      claimRoomPath(db3, {
        roomId: r3.room_id,
        pathGlob: `src/mod_${String(i).padStart(2, '0')}.mjs`,
        ownerAgent: i % 2 === 0 ? 'codex' : 'claude',
        ttlMinutes: 40,
      });
    }
    const claimsPath3 = path.join(fs.realpathSync(proj3), 'CLAIMS.md');
    const claims3Text = fs.readFileSync(claimsPath3, 'utf8');
    assert.equal(claims3Text.split('| active |').length - 1, 61, 'all 61 active claims must be rendered in CLAIMS.md');
    assert.ok(claims3Text.includes('src/mod_00.mjs'));
    assert.ok(claims3Text.includes('src/mod_60.mjs'));

    let renameCount3 = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(claimsPath3)) renameCount3 += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      const st3a = getRoomStatus(db3, r3.room_id);
      const st3b = getRoomStatus(db3, r3.room_id);
      assert.equal(st3a.active_claims.length, 61);
      assert.equal(st3b.active_claims.length, 61);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renameCount3, 0, 'getRoomStatus must not rewrite CLAIMS.md repeatedly when 61+ active claims exist');
    db3.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R27 P2-4: Multi-DB deleted ROOM-LOG.md restores BOTH DB A & DB B with 0 ping-pong
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r28-p24-multilog');
    fs.mkdirSync(proj4, { recursive: true });
    const db4A = openHubDb(path.join(tmp.root, 'r28-p24-a.sqlite'));
    const db4B = openHubDb(path.join(tmp.root, 'r28-p24-b.sqlite'));
    openHubDbs.push(db4A, db4B);

    const r4A = await createCollabRoom(db4A, {
      name: 'r28-multi-log-restore',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r4B = await createCollabRoom(db4B, {
      name: 'r28-multi-log-restore',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'decision', message: 'r28_hist_a1' });
    appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'decision', message: 'r28_hist_b1' });
    const logPath4 = path.join(fs.realpathSync(proj4), 'ROOM-LOG.md');

    fs.unlinkSync(logPath4);
    getRoomStatus(db4A, r4A.room_id);
    assert.equal(fs.readFileSync(logPath4, 'utf8').split('r28_hist_a1').length - 1, 1);

    getRoomStatus(db4B, r4B.room_id);
    const afterBothRestore = fs.readFileSync(logPath4, 'utf8');
    assert.equal(afterBothRestore.split('r28_hist_a1').length - 1, 1, 'second DB status must retain DB A row');
    assert.equal(afterBothRestore.split('r28_hist_b1').length - 1, 1, 'second DB status must restore DB B missing history');

    let logRenameCount4 = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath4)) logRenameCount4 += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db4A, r4A.room_id); // adopts current line-0 gen without rewrite
      getRoomStatus(db4B, r4B.room_id);
      getRoomStatus(db4A, r4A.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(logRenameCount4, 0, 'alternating getRoomStatus calls must adopt generation without ping-pong rewrites');

    // Also verify direct appendRoomLog on DB B after DB A rebuilt deleted file restores DB B historical row too
    fs.unlinkSync(logPath4);
    getRoomStatus(db4A, r4A.room_id);
    appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'decision', message: 'r28_hist_b2' });
    const afterDirectAppend = fs.readFileSync(logPath4, 'utf8');
    assert.equal(afterDirectAppend.split('r28_hist_a1').length - 1, 1);
    assert.equal(afterDirectAppend.split('r28_hist_b1').length - 1, 1);
    assert.equal(afterDirectAppend.split('r28_hist_b2').length - 1, 1);
    db4A.close();
    db4B.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // R27 P2-5: Per-room EBUSY error in reconcileStaleClaimsInAllRooms does not block healthy Room B
    // ------------------------------------------------------------------
    const proj5A = path.join(tmp.ws, 'proj-r28-p25-a');
    const proj5B = path.join(tmp.ws, 'proj-r28-p25-b');
    fs.mkdirSync(proj5A, { recursive: true });
    fs.mkdirSync(proj5B, { recursive: true });
    const db5 = openHubDb(path.join(tmp.root, 'r28-p25.sqlite'));
    openHubDbs.push(db5);

    const r5A = await createCollabRoom(db5, {
      name: 'r28-fault-room-a',
      projectDir: proj5A,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r5B = await createCollabRoom(db5, {
      name: 'r28-fault-room-b',
      projectDir: proj5B,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db5, { roomId: r5A.room_id, actor: 'codex', kind: 'note', message: 'r28_room_a_log' });
    claimRoomPath(db5, { roomId: r5A.room_id, pathGlob: 'src/a.mjs', ownerAgent: 'codex', ttlMinutes: 30 });
    appendRoomLog(db5, { roomId: r5B.room_id, actor: 'claude', kind: 'note', message: 'r28_room_b_log' });
    claimRoomPath(db5, { roomId: r5B.room_id, pathGlob: 'src/b.mjs', ownerAgent: 'claude', ttlMinutes: 30 });

    const realDir5A = fs.realpathSync(proj5A);
    const realDir5B = fs.realpathSync(proj5B);
    const log5A = path.join(realDir5A, 'ROOM-LOG.md');
    const claims5A = path.join(realDir5A, 'CLAIMS.md');
    const log5B = path.join(realDir5B, 'ROOM-LOG.md');
    const claims5B = path.join(realDir5B, 'CLAIMS.md');

    fs.unlinkSync(log5A);
    fs.unlinkSync(claims5A);
    fs.unlinkSync(log5B);
    fs.unlinkSync(claims5B);

    const faultyTargets5A = new Set([path.resolve(log5A), path.resolve(claims5A)]);
    fs.lstatSync = (targetPath, ...rest) => {
      if (faultyTargets5A.has(path.resolve(String(targetPath)))) {
        throw Object.assign(new Error('EBUSY: simulated Room A lstat EBUSY'), { code: 'EBUSY' });
      }
      return origLstatSync.call(fs, targetPath, ...rest);
    };
    try {
      reconcileStaleClaimsInAllRooms(db5);
    } finally {
      fs.lstatSync = origLstatSync;
    }

    assert.equal(fs.existsSync(log5B), true, 'healthy Room B ROOM-LOG.md must recover despite Room A EBUSY');
    assert.ok(fs.readFileSync(log5B, 'utf8').includes('r28_room_b_log'));
    assert.equal(fs.existsSync(claims5B), true, 'healthy Room B CLAIMS.md must recover despite Room A EBUSY');
    assert.ok(fs.readFileSync(claims5B, 'utf8').includes('src/b.mjs'));

    // After Room A EBUSY clears, next sweep restores Room A too
    reconcileStaleClaimsInAllRooms(db5);
    assert.equal(fs.existsSync(log5A), true);
    assert.ok(fs.readFileSync(log5A, 'utf8').includes('r28_room_a_log'));
    assert.equal(fs.existsSync(claims5A), true);
    assert.ok(fs.readFileSync(claims5A, 'utf8').includes('src/a.mjs'));

    db5.close();
    openHubDbs.pop();
  } finally {
    fs.lstatSync = origLstatSync;
    fs.readFileSync = origReadFileSync;
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 28/29 Adversarial Remediations (4 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('r29-');
  const origRenameSync = fs.renameSync;
  const openHubDbs = [];

  try {
    // ------------------------------------------------------------------
    // R28 P2-1: Identical lease_expires_at untagged foreign row with different notes is preserved
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r29-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1A = openHubDb(path.join(tmp.root, 'r29-p21-a.sqlite'));
    const db1B = openHubDb(path.join(tmp.root, 'r29-p21-b.sqlite'));
    openHubDbs.push(db1A, db1B);

    const r1A = await createCollabRoom(db1A, {
      name: 'r29-same-exp-notes',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1B = await createCollabRoom(db1B, {
      name: 'r29-same-exp-notes',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });

    const fixedExp = '2099-01-01T00:00:00.000Z';
    const c1A = claimRoomPath(db1A, {
      roomId: r1A.room_id,
      pathGlob: 'src/same-exp.mjs',
      ownerAgent: 'codex',
      taskScope: 's1',
      ttlMinutes: 30,
      notes: 'note_A',
    });
    const c1B = claimRoomPath(db1B, {
      roomId: r1B.room_id,
      pathGlob: 'src/same-exp.mjs',
      ownerAgent: 'codex',
      taskScope: 's1',
      ttlMinutes: 30,
      notes: 'note_B',
    });
    db1A.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run(fixedExp, c1A.claim_id);
    db1B.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run(fixedExp, c1B.claim_id);

    const claimsPath1 = path.join(fs.realpathSync(proj1), 'CLAIMS.md');
    fs.writeFileSync(
      claimsPath1,
      [
        '# Active File & Zone Claims — r29-same-exp-notes',
        '',
        '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |',
        '|---|---|---|---|---|',
        `| \`src/same-exp.mjs\` | \`codex (s1)\` | ${fixedExp} | active | note_A <!-- claim_origin:${getDbInstanceId(db1A)}:${c1A.claim_id} --> |`,
        `| \`src/same-exp.mjs\` | \`codex (s1)\` | ${fixedExp} | active | note_B |`,
        '',
      ].join('\n'),
      'utf8',
    );
    const other1A = claimRoomPath(db1A, {
      roomId: r1A.room_id,
      pathGlob: 'src/other-1a.mjs',
      ownerAgent: 'claude',
      ttlMinutes: 30,
    });
    releaseRoomClaim(db1A, { claimId: other1A.claim_id, ownerAgent: 'claude' });
    const claims1After = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(claims1After.includes('note_A'), 'DB A own claim with note_A must stay active');
    assert.ok(claims1After.includes('note_B'), 'untagged foreign claim with same expiry but note_B must survive');
    assert.equal(claims1After.split('| active |').length - 1, 2);
    db1A.close();
    db1B.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // R28 P2-2: Upgrade + renewRoomClaim/re-claim then releaseRoomClaim leaves 0 ghost active rows
    // ------------------------------------------------------------------
    const proj2a = path.join(tmp.ws, 'proj-r29-p22a');
    fs.mkdirSync(proj2a, { recursive: true });
    const db2aPath = path.join(tmp.root, 'r29-p22a.sqlite');
    const db2a = openHubDb(db2aPath);
    openHubDbs.push(db2a);
    const r2a = await createCollabRoom(db2a, {
      name: 'r29-renew-release-legacy',
      projectDir: proj2a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const c2a = claimRoomPath(db2a, {
      roomId: r2a.room_id,
      pathGlob: 'src/renew-legacy.mjs',
      ownerAgent: 'codex',
      ttlMinutes: 15,
      notes: 'initial 15m',
    });
    const claimsPath2a = path.join(fs.realpathSync(proj2a), 'CLAIMS.md');
    fs.writeFileSync(
      claimsPath2a,
      fs.readFileSync(claimsPath2a, 'utf8').replace(/\s*<!--\s*claim_origin:[^>]+-->/g, ''),
      'utf8',
    );
    db2a.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
    db2a.close();
    openHubDbs.pop();

    const db2aUp = openHubDb(db2aPath);
    openHubDbs.push(db2aUp);
    renewRoomClaim(db2aUp, { claimId: c2a.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
    const afterRenewText = fs.readFileSync(claimsPath2a, 'utf8');
    assert.equal(afterRenewText.split('| active |').length - 1, 1, 'renew after upgrade must replace untagged row cleanly without duplicating');
    assert.equal(db2aUp.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${r2a.room_id}`) || null, null);

    releaseRoomClaim(db2aUp, { claimId: c2a.claim_id, ownerAgent: 'codex' });
    const st2aAfter = getRoomStatus(db2aUp, r2a.room_id);
    assert.equal(st2aAfter.active_claims.length, 0);
    assert.equal(fs.readFileSync(claimsPath2a, 'utf8').split('| active |').length - 1, 0, 'release after renew must leave 0 ghost active rows');
    db2aUp.close();
    openHubDbs.pop();

    // Also test same-owner re-claim via claimRoomPath updating TTL & notes on untagged pre-R27 row
    const proj2b = path.join(tmp.ws, 'proj-r29-p22b');
    fs.mkdirSync(proj2b, { recursive: true });
    const db2b = openHubDb(path.join(tmp.root, 'r29-p22b.sqlite'));
    openHubDbs.push(db2b);
    const r2b = await createCollabRoom(db2b, {
      name: 'r29-reclaim-legacy',
      projectDir: proj2b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const c2b = claimRoomPath(db2b, {
      roomId: r2b.room_id,
      pathGlob: 'src/reclaim-legacy.mjs',
      ownerAgent: 'claude',
      ttlMinutes: 10,
      notes: 'first notes',
    });
    const claimsPath2b = path.join(fs.realpathSync(proj2b), 'CLAIMS.md');
    fs.writeFileSync(
      claimsPath2b,
      fs.readFileSync(claimsPath2b, 'utf8').replace(/\s*<!--\s*claim_origin:[^>]+-->/g, ''),
      'utf8',
    );
    claimRoomPath(db2b, {
      roomId: r2b.room_id,
      pathGlob: 'src/reclaim-legacy.mjs',
      ownerAgent: 'claude',
      ttlMinutes: 50,
      notes: 'updated notes',
    });
    assert.equal(fs.readFileSync(claimsPath2b, 'utf8').split('| active |').length - 1, 1);
    releaseRoomClaim(db2b, { claimId: c2b.claim_id, ownerAgent: 'claude' });
    assert.equal(fs.readFileSync(claimsPath2b, 'utf8').split('| active |').length - 1, 0);
    db2b.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R28 P2-3: Same-generation ROOM-LOG.md truncation before direct appendRoomLog restores deleted synced row
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r29-p23');
    fs.mkdirSync(proj3, { recursive: true });
    const db3 = openHubDb(path.join(tmp.root, 'r29-p23.sqlite'));
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r29-same-gen-shrink',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'decision', message: 'r29_synced_row_1' });
    const logPath3 = path.join(fs.realpathSync(proj3), 'ROOM-LOG.md');
    fs.unlinkSync(logPath3);
    getRoomStatus(db3, r3.room_id); // creates file with line-0 <!-- room_log_gen:... --> and stores hub_meta gen + room_log_last_size

    const fullLog3 = fs.readFileSync(logPath3, 'utf8');
    const genLine3 = fullLog3.split(/\r?\n/)[0];
    assert.match(genLine3, /^<!-- room_log_gen:[a-f0-9]{16} -->$/);
    const shrunkSameGen3 = `${fullLog3.split(/\r?\n/).filter((l) => !l.includes('r29_synced_row_1')).join('\n').trimEnd()}\n`;
    assert.ok(Buffer.byteLength(shrunkSameGen3, 'utf8') < Buffer.byteLength(fullLog3, 'utf8'));
    fs.writeFileSync(logPath3, shrunkSameGen3, 'utf8');

    appendRoomLog(db3, { roomId: r3.room_id, actor: 'claude', kind: 'decision', message: 'r29_appended_row_2' });
    getRoomStatus(db3, r3.room_id);
    const healedLog3 = fs.readFileSync(logPath3, 'utf8');
    assert.equal(healedLog3.split('r29_synced_row_1').length - 1, 1, 'same-gen truncation before direct append must restore deleted synced row');
    assert.equal(healedLog3.split('r29_appended_row_2').length - 1, 1);
    assert.equal(db3.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ?').get(r3.room_id)?.n, 3);
    assert.equal(db3.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r3.room_id)?.n, 0);
    db3.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R28 P2-4: Out-of-order tagged rows on disk trigger ordered rewrite instead of adopting wrong order
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r29-p24');
    fs.mkdirSync(proj4, { recursive: true });
    const db4 = openHubDb(path.join(tmp.root, 'r29-p24.sqlite'));
    openHubDbs.push(db4);
    const r4 = await createCollabRoom(db4, {
      name: 'r29-row-order-check',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'note', message: 'r29_order_first' });
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'claude', kind: 'note', message: 'r29_order_second' });
    const logPath4 = path.join(fs.realpathSync(proj4), 'ROOM-LOG.md');
    const lines4 = fs.readFileSync(logPath4, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const idxFirst = lines4.findIndex((l) => l.includes('r29_order_first'));
    const idxSecond = lines4.findIndex((l) => l.includes('r29_order_second'));
    assert.ok(idxFirst >= 0 && idxSecond > idxFirst);
    const swappedLines = [...lines4];
    swappedLines[idxFirst] = lines4[idxSecond];
    swappedLines[idxSecond] = lines4[idxFirst];
    if (/^<!-- room_log_gen:/.test(swappedLines[0])) {
      swappedLines[0] = '<!-- room_log_gen:deadbeef01234567 -->';
    } else {
      swappedLines.unshift('<!-- room_log_gen:deadbeef01234567 -->');
    }
    fs.writeFileSync(logPath4, `${swappedLines.join('\n')}\n`, 'utf8');

    getRoomStatus(db4, r4.room_id);
    const reorderedText = fs.readFileSync(logPath4, 'utf8');
    assert.ok(
      reorderedText.indexOf('r29_order_first') < reorderedText.indexOf('r29_order_second'),
      'out-of-order tagged rows must be rewritten in ascending SQLite ID order',
    );
    assert.equal(db4.prepare('SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r4.room_id)?.room_log_reconcile_needed, 0);

    let renamesAfterReorder = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath4)) renamesAfterReorder += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db4, r4.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renamesAfterReorder, 0, 'subsequent getRoomStatus after ordered rewrite must perform 0 renames');
    db4.close();
    openHubDbs.pop();
  } finally {
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 29/30 Adversarial Remediations (4 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('r30-');
  const origRenameSync = fs.renameSync;
  const openHubDbs = [];

  try {
    // ------------------------------------------------------------------
    // R29 P2-1: Notes with space at char 80 & pre-R27 leading spaces leave 0 ghost active rows
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r30-p21');
    fs.mkdirSync(proj1, { recursive: true });
    const db1Path = path.join(tmp.root, 'r30-p21.sqlite');
    const db1 = openHubDb(db1Path);
    openHubDbs.push(db1);
    const r1 = await createCollabRoom(db1, {
      name: 'r30-note-80-space',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const note80Space = `${'a'.repeat(79)} b`;
    const c1 = claimRoomPath(db1, {
      roomId: r1.room_id,
      pathGlob: 'src/note80.mjs',
      ownerAgent: 'codex',
      ttlMinutes: 15,
      notes: note80Space,
    });
    const preR27LeadNote = `${'   '}${'x'.repeat(80)}`;
    const c1b = claimRoomPath(db1, {
      roomId: r1.room_id,
      pathGlob: 'src/lead80.mjs',
      ownerAgent: 'claude',
      ttlMinutes: 15,
      notes: preR27LeadNote,
    });
    const claimsPath1 = path.join(fs.realpathSync(proj1), 'CLAIMS.md');
    // Simulate legacy untagged disk rows (including pre-R27 raw slice(0,80) without leading trim)
    fs.writeFileSync(
      claimsPath1,
      [
        `# Active File & Zone Claims — r30-note-80-space`,
        '',
        '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |',
        '|---|---|---|---|---|',
        `| \`src/note80.mjs\` | \`codex\` | ${c1.lease_expires_at} | active | ${'a'.repeat(79)} |`,
        `| \`src/lead80.mjs\` | \`claude\` | ${c1b.lease_expires_at} | active | ${'x'.repeat(77)} |`,
        '',
      ].join('\n'),
      'utf8',
    );
    renewRoomClaim(db1, { claimId: c1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
    renewRoomClaim(db1, { claimId: c1b.claim_id, ownerAgent: 'claude', ttlMinutes: 45 });
    assert.equal(fs.readFileSync(claimsPath1, 'utf8').split('| active |').length - 1, 2);

    releaseRoomClaim(db1, { claimId: c1.claim_id, ownerAgent: 'codex' });
    releaseRoomClaim(db1, { claimId: c1b.claim_id, ownerAgent: 'claude' });
    const st1 = getRoomStatus(db1, r1.room_id);
    assert.equal(st1.active_claims.length, 0);
    assert.equal(fs.readFileSync(claimsPath1, 'utf8').split('| active |').length - 1, 0, '80-char space & pre-R27 leading space notes must leave 0 ghost rows');
    db1.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R29 P2-2: 257 legacy untagged claims renewed in one outer TX leave 0 ghost active rows
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r30-p22');
    fs.mkdirSync(proj2, { recursive: true });
    const db2 = openHubDb(path.join(tmp.root, 'r30-p22.sqlite'));
    openHubDbs.push(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r30-batch-257-renew',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claims2 = [];
    for (let i = 0; i < 257; i += 1) {
      claims2.push(claimRoomPath(db2, {
        roomId: r2.room_id,
        pathGlob: `src/batch_${String(i).padStart(3, '0')}.mjs`,
        ownerAgent: 'codex',
        ttlMinutes: 15,
        notes: `batch_${i}`,
      }));
    }
    const claimsPath2 = path.join(fs.realpathSync(proj2), 'CLAIMS.md');
    fs.writeFileSync(
      claimsPath2,
      fs.readFileSync(claimsPath2, 'utf8').replace(/\s*<!--\s*claim_origin:[^>]+-->/g, ''),
      'utf8',
    );

    db2.exec('BEGIN;');
    try {
      for (const c of claims2) {
        renewRoomClaim(db2, { claimId: c.claim_id, ownerAgent: 'codex', ttlMinutes: 50 });
      }
      db2.exec('COMMIT;');
    } catch (err) {
      try { db2.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    const afterBatchRenew = fs.readFileSync(claimsPath2, 'utf8');
    assert.equal(afterBatchRenew.split('| active |').length - 1, 257, 'all 257 untagged claims must replace cleanly with no 256 cap loss');

    releaseRoomClaim(db2, { claimId: claims2[0].claim_id, ownerAgent: 'codex' });
    const afterReleaseFirst = fs.readFileSync(claimsPath2, 'utf8');
    assert.equal(getRoomStatus(db2, r2.room_id).active_claims.length, 256);
    assert.equal(afterReleaseFirst.split('| active |').length - 1, 256);
    assert.equal(
      afterReleaseFirst.split(/\r?\n/).some((l) => l.includes('src/batch_000.mjs') && l.includes('| active |')),
      false,
      'first released claim out of 257 batch must not stay active',
    );
    db2.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R29 P2-3: Same-gen truncation + direct appendRoomLog with renameSync EBUSY retains gap flag and heals on retry
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r30-p23');
    fs.mkdirSync(proj3, { recursive: true });
    const db3Path = path.join(tmp.root, 'r30-p23.sqlite');
    const db3 = openHubDb(db3Path);
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r30-ebusy-shrink-flag',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'decision', message: 'r30_old_synced' });
    const logPath3 = path.join(fs.realpathSync(proj3), 'ROOM-LOG.md');
    fs.unlinkSync(logPath3);
    getRoomStatus(db3, r3.room_id);

    const fullLog3 = fs.readFileSync(logPath3, 'utf8');
    const shrunk3 = `${fullLog3.split(/\r?\n/).filter((l) => !l.includes('r30_old_synced')).join('\n').trimEnd()}\n`;
    fs.writeFileSync(logPath3, shrunk3, 'utf8');

    let ebusyRenameOnce = false;
    fs.renameSync = (from, to) => {
      if (!ebusyRenameOnce && path.resolve(String(to)) === path.resolve(logPath3)) {
        ebusyRenameOnce = true;
        throw Object.assign(new Error('EBUSY: simulated reconcile rename EBUSY'), { code: 'EBUSY' });
      }
      return origRenameSync.call(fs, from, to);
    };
    try {
      appendRoomLog(db3, { roomId: r3.room_id, actor: 'claude', kind: 'decision', message: 'r30_new_after_ebusy' });
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(ebusyRenameOnce, true);
    const meta3Mid = db3.prepare('SELECT room_log_last_size, room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r3.room_id);
    assert.equal(meta3Mid?.room_log_last_size, 0);
    assert.equal(meta3Mid?.room_log_reconcile_needed, 1, 'failed reconcile after size invalidation must persist room_log_reconcile_needed=1');
    db3.close();
    openHubDbs.pop();

    const db3Reopen = openHubDb(db3Path);
    openHubDbs.push(db3Reopen);
    getRoomStatus(db3Reopen, r3.room_id);
    const healedLog3 = fs.readFileSync(logPath3, 'utf8');
    assert.equal(healedLog3.split('r30_old_synced').length - 1, 1);
    assert.equal(healedLog3.split('r30_new_after_ebusy').length - 1, 1);
    assert.equal(db3Reopen.prepare('SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r3.room_id)?.room_log_reconcile_needed, 0);
    assert.equal(db3Reopen.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r3.room_id)?.n, 0);
    db3Reopen.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // R29 P2-4: Reordering out-of-order DB A rows preserves interleaved DB B order (A2 B1 A1 B2 -> A1 B1 A2 B2)
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r30-p24');
    fs.mkdirSync(proj4, { recursive: true });
    const db4A = openHubDb(path.join(tmp.root, 'r30-p24-a.sqlite'));
    const db4B = openHubDb(path.join(tmp.root, 'r30-p24-b.sqlite'));
    openHubDbs.push(db4A, db4B);
    const r4A = await createCollabRoom(db4A, {
      name: 'r30-interleaved-reorder',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r4B = await createCollabRoom(db4B, {
      name: 'r30-interleaved-reorder',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: 'r30_inter_A1' });
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: 'r30_inter_A2' });
    appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'note', message: 'r30_inter_B1' });
    appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'note', message: 'r30_inter_B2' });

    const logPath4 = path.join(fs.realpathSync(proj4), 'ROOM-LOG.md');
    const origLines4 = fs.readFileSync(logPath4, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const findLine = (tok) => origLines4.find((l) => l.includes(tok));
    const initA = origLines4.find((l) => l.includes('(init)') && l.includes(getDbInstanceId(db4A)));
    const initB = origLines4.find((l) => l.includes('(init)') && l.includes(getDbInstanceId(db4B)));
    assert.ok(initA && findLine('r30_inter_A1') && findLine('r30_inter_A2') && findLine('r30_inter_B1') && findLine('r30_inter_B2'));

    fs.writeFileSync(
      logPath4,
      [
        '<!-- room_log_gen:cafebabe01234567 -->',
        '# Room Activity Log (Append-Only) — r30-interleaved-reorder',
        '',
        initA,
        ...(initB && initB !== initA ? [initB] : []),
        findLine('r30_inter_A2'),
        findLine('r30_inter_B1'),
        findLine('r30_inter_A1'),
        findLine('r30_inter_B2'),
        '',
      ].join('\n'),
      'utf8',
    );

    getRoomStatus(db4A, r4A.room_id);
    const fixedByA = fs.readFileSync(logPath4, 'utf8');
    assert.ok(fixedByA.indexOf('r30_inter_A1') < fixedByA.indexOf('r30_inter_B1'));
    assert.ok(fixedByA.indexOf('r30_inter_B1') < fixedByA.indexOf('r30_inter_A2'));
    assert.ok(fixedByA.indexOf('r30_inter_A2') < fixedByA.indexOf('r30_inter_B2'));

    let renamesByB = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath4)) renamesByB += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db4B, r4B.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renamesByB, 0, 'DB B must adopt ordered result with 0 rewrites');
    db4A.close();
    db4B.close();
    openHubDbs.length = 0;
  } finally {
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 30/31 Adversarial Remediations (4 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('r31-');
  const openHubDbs = [];
  const origRenameSync = fs.renameSync;
  try {
    // ------------------------------------------------------------------
    // 1. R30 P2-1: Codepoint-safe 80-char claim note truncation (no lone surrogate -> U+FFFD)
    //    plus legacy \uFFFD disk row matching on renew/release
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r31-surrogate');
    fs.mkdirSync(proj1, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r31-surrogate.sqlite'));
    openHubDbs.push(db1);
    const r1 = await createCollabRoom(db1, {
      name: 'r31-surrogate',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimsPath1 = path.join(fs.realpathSync(proj1), 'CLAIMS.md');
    const surrogateNote = `${'a'.repeat(79)}🙂`; // 81 UTF-16 code units, 80 Unicode code points
    const clm1 = claimRoomPath(db1, {
      roomId: r1.room_id,
      pathGlob: 'src/surrogate.js',
      ownerAgent: 'codex',
      ttlMinutes: 30,
      notes: surrogateNote,
    });
    const rendered1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(rendered1.includes(surrogateNote), 'full surrogate emoji note should be preserved intact');
    assert.equal(rendered1.includes('\uFFFD'), false, 'must not split surrogate pair into U+FFFD');
    renewRoomClaim(db1, { claimId: clm1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
    releaseRoomClaim(db1, { claimId: clm1.claim_id, ownerAgent: 'codex' });
    const afterRel1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.equal(/\|\s*active\s*\|/i.test(afterRel1), false, 'released surrogate claim must leave 0 active rows');

    // Legacy pre-R31 untagged disk row that already suffered UTF-16 split (\uFFFD)
    const clm1b = claimRoomPath(db1, {
      roomId: r1.room_id,
      pathGlob: 'src/legacy-surrogate.js',
      ownerAgent: 'codex',
      ttlMinutes: 35,
      notes: surrogateNote,
    });
    const beforeInject1b = fs.readFileSync(claimsPath1, 'utf8').replace(/\r?\n$/, '');
    const legacyCorruptLine = `| \`src/legacy-surrogate.js\` | \`codex\` | ${clm1b.lease_expires_at} | active | ${'a'.repeat(79)}\uFFFD |`;
    fs.writeFileSync(claimsPath1, `${beforeInject1b}\n${legacyCorruptLine}\n`, 'utf8');
    renewRoomClaim(db1, { claimId: clm1b.claim_id, ownerAgent: 'codex', ttlMinutes: 60 });
    assert.equal(
      fs.readFileSync(claimsPath1, 'utf8').includes(`${'a'.repeat(79)}\uFFFD`),
      false,
      'renewing claim should strip pre-R31 split-surrogate untagged row',
    );
    releaseRoomClaim(db1, { claimId: clm1b.claim_id, ownerAgent: 'codex' });
    assert.equal(/\|\s*active\s*\|/i.test(fs.readFileSync(claimsPath1, 'utf8')), false);
    db1.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 2. R30 P2-2: Re-normalize pre-R31 trailing-space hub_meta signatures & preserve foreign rows
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r31-r29-sigs');
    fs.mkdirSync(proj2, { recursive: true });
    const db2 = openHubDb(path.join(tmp.root, 'r31-r29-sigs.sqlite'));
    openHubDbs.push(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r31-r29-sigs',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimsPath2 = path.join(fs.realpathSync(proj2), 'CLAIMS.md');
    const clm2 = claimRoomPath(db2, {
      roomId: r2.room_id,
      pathGlob: 'src/keep.js',
      ownerAgent: 'codex',
      ttlMinutes: 25,
      notes: 'renewed note',
    });
    const oldExp2 = new Date(Date.now() + 90 * 60000).toISOString();
    const trimmedNote79 = 'x'.repeat(79);
    const foreignLine2 = '| `other/foreign.js` | `claude` | 2099-01-01T00:00:00.000Z | active | genuine foreign claim |';
    const r29GhostLine = `| \`src/keep.js\` | \`codex\` | ${oldExp2} | active | ${trimmedNote79} |`;
    const baseClaims2 = fs.readFileSync(claimsPath2, 'utf8').replace(/\r?\n$/, '');
    fs.writeFileSync(claimsPath2, `${baseClaims2}\n${r29GhostLine}\n${foreignLine2}\n`, 'utf8');

    // Seed R29-formatted hub_meta JSON array with trailing space + already-expired entry
    const r29SigWithTrailingSpace = `src/keep.js\x00codex\x00${oldExp2}\x00${trimmedNote79} `;
    const expiredSig = 'src/keep.js\x00codex\x002020-01-01T00:00:00.000Z\x00expired';
    db2.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      `room_claim_legacy_sigs:${r2.room_id}`,
      JSON.stringify([
        { sig: r29SigWithTrailingSpace, exp: oldExp2 },
        { sig: expiredSig, exp: '2020-01-01T00:00:00.000Z' },
      ]),
      new Date().toISOString(),
    );
    db2.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(r2.room_id);
    getRoomStatus(db2, r2.room_id);

    const claimsAfter2 = fs.readFileSync(claimsPath2, 'utf8');
    assert.equal(claimsAfter2.includes(oldExp2), false, 'R29 trailing-space legacy sig must strip ghost row');
    assert.ok(claimsAfter2.includes(clm2.claim_id), 'live tagged claim must stay rendered');
    assert.ok(claimsAfter2.includes('other/foreign.js'), 'genuine foreign untagged row must remain preserved');
    assert.equal(
      db2.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${r2.room_id}`),
      undefined,
      'resolved & expired legacy signature array should be deleted after CLAIMS.md resolution',
    );
    db2.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 3. R30 P2-3: Zero-baseline recovery with existing file_synced = 1 history
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r31-zero-base');
    fs.mkdirSync(proj3, { recursive: true });
    const db3 = openHubDb(path.join(tmp.root, 'r31-zero-base.sqlite'));
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r31-zero-base',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath3 = path.join(fs.realpathSync(proj3), 'ROOM-LOG.md');
    appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r31_hist_1' });
    appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r31_hist_2' });

    // Force an explicit generation marker first so fileGen === dbLastGen holds across truncation
    const fullLines3 = fs.readFileSync(logPath3, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    fs.writeFileSync(logPath3, `${fullLines3.filter((l) => !l.includes('r31_hist_2')).join('\n')}\n`, 'utf8');
    getRoomStatus(db3, r3.room_id);
    const genLine3 = fs.readFileSync(logPath3, 'utf8').split(/\r?\n/)[0];
    assert.match(genLine3, /^<!-- room_log_gen:[a-f0-9]{16} -->$/);

    // Simulate interrupted R29 state: zero baseline + reconcile=0 + matching gen header on shrunk file
    fs.writeFileSync(logPath3, `${genLine3}\n# Room Activity Log (Append-Only) — r31-zero-base\n\n`, 'utf8');
    db3.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?').run(r3.room_id);
    db3.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${r3.room_id}`);

    appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r31_after_zero_base' });
    const healed3a = fs.readFileSync(logPath3, 'utf8');
    assert.equal(healed3a.split('r31_hist_1').length - 1, 1);
    assert.equal(healed3a.split('r31_hist_2').length - 1, 1);
    assert.equal(healed3a.split('r31_after_zero_base').length - 1, 1);
    assert.ok(healed3a.indexOf('r31_hist_1') < healed3a.indexOf('r31_hist_2'));
    assert.ok(healed3a.indexOf('r31_hist_2') < healed3a.indexOf('r31_after_zero_base'));
    assert.ok(db3.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r3.room_id).room_log_last_size > 0);

    // Also verify getRoomStatus heals zero-baseline with file_synced = 1 even when fileGen matches
    const genLine3b = fs.readFileSync(logPath3, 'utf8').split(/\r?\n/)[0];
    const droppedHist2 = fs.readFileSync(logPath3, 'utf8').split(/\r?\n/).filter((l) => !l.includes('r31_hist_2')).join('\n');
    fs.writeFileSync(logPath3, droppedHist2, 'utf8');
    assert.equal(fs.readFileSync(logPath3, 'utf8').split(/\r?\n/)[0], genLine3b);
    db3.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?').run(r3.room_id);
    db3.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${r3.room_id}`);
    getRoomStatus(db3, r3.room_id);
    assert.equal(fs.readFileSync(logPath3, 'utf8').split('r31_hist_2').length - 1, 1, 'getRoomStatus must heal zero-baseline synced history');
    db3.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 4. R30 P2-4: Same-gen shrink masked by foreign append beyond prior size
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r31-masked-shrink');
    fs.mkdirSync(proj4, { recursive: true });
    const db4A = openHubDb(path.join(tmp.root, 'r31-shrink-a.sqlite'));
    const db4B = openHubDb(path.join(tmp.root, 'r31-shrink-b.sqlite'));
    openHubDbs.push(db4A, db4B);

    const r4A = await createCollabRoom(db4A, {
      name: 'r31-masked-shrink',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r4B = await createCollabRoom(db4B, {
      name: 'r31-masked-shrink',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath4 = path.join(fs.realpathSync(proj4), 'ROOM-LOG.md');
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: 'r31_base_A0' });
    // Trigger initial generation header so both DBs share explicit room_log_gen
    fs.writeFileSync(
      logPath4,
      fs.readFileSync(logPath4, 'utf8').split(/\r?\n/).filter((l) => !l.includes('r31_base_A0')).join('\n'),
      'utf8',
    );
    getRoomStatus(db4A, r4A.room_id);
    getRoomStatus(db4B, r4B.room_id);

    // Part 4A (size <= 512..small): A appends r31_drop_small, file shrinks keeping gen0, B masks beyond A's prior size, A runs getRoomStatus
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: `r31_drop_small_${'S'.repeat(60)}` });
    const sizeBeforeShrinkA = db4A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r4A.room_id).room_log_last_size;
    const genBefore4A = fs.readFileSync(logPath4, 'utf8').split(/\r?\n/)[0];
    const linesBefore4A = fs.readFileSync(logPath4, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const shrunk4A = `${linesBefore4A.filter((l) => !l.includes('r31_drop_small_')).join('\n')}\n`;
    fs.writeFileSync(logPath4, shrunk4A, 'utf8');
    assert.ok(fs.statSync(logPath4).size < sizeBeforeShrinkA);

    for (let i = 0; i < 6; i += 1) {
      appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'note', message: `r31_b_mask1_${i}_${'M'.repeat(80)}` });
    }
    assert.ok(fs.statSync(logPath4).size > sizeBeforeShrinkA + 300);
    assert.equal(fs.readFileSync(logPath4, 'utf8').split(/\r?\n/)[0], genBefore4A, 'same gen preserved across foreign masking appends');

    getRoomStatus(db4A, r4A.room_id);
    const healed4A = fs.readFileSync(logPath4, 'utf8');
    assert.equal(healed4A.split('r31_drop_small_').length - 1, 1, 'getRoomStatus must detect same-gen masked shrink via anchor');
    for (let i = 0; i < 6; i += 1) {
      assert.equal(healed4A.split(`r31_b_mask1_${i}_`).length - 1, 1, 'foreign masking rows must be preserved');
    }

    // Part 4B (size > 1000B, tail anchor outside head 512B): shrink middle+tail keeping gen, B masks, A calls appendRoomLog
    getRoomStatus(db4B, r4B.room_id);
    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: `r31_drop_tail_${'T'.repeat(70)}` });
    const sizeBeforeShrinkB = db4A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r4A.room_id).room_log_last_size;
    assert.ok(sizeBeforeShrinkB > 900);
    const genBefore4B = fs.readFileSync(logPath4, 'utf8').split(/\r?\n/)[0];
    const shrunk4B = `${fs.readFileSync(logPath4, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => !l.includes('r31_drop_tail_')).join('\n')}\n`;
    fs.writeFileSync(logPath4, shrunk4B, 'utf8');
    assert.ok(fs.statSync(logPath4).size < sizeBeforeShrinkB);

    for (let i = 0; i < 5; i += 1) {
      appendRoomLog(db4B, { roomId: r4B.room_id, actor: 'claude', kind: 'note', message: `r31_b_mask2_${i}_${'N'.repeat(90)}` });
    }
    assert.ok(fs.statSync(logPath4).size > sizeBeforeShrinkB + 200);
    assert.equal(fs.readFileSync(logPath4, 'utf8').split(/\r?\n/)[0], genBefore4B);

    appendRoomLog(db4A, { roomId: r4A.room_id, actor: 'codex', kind: 'note', message: 'r31_after_masked_shrink' });
    const healed4B = fs.readFileSync(logPath4, 'utf8');
    assert.equal(healed4B.split('r31_drop_tail_').length - 1, 1, 'appendRoomLog must detect >512B tail shrink via anchor');
    assert.equal(healed4B.split('r31_after_masked_shrink').length - 1, 1);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(healed4B.split(`r31_b_mask2_${i}_`).length - 1, 1);
    }

    let renamesByB = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath4)) renamesByB += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db4B, r4B.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renamesByB, 0, 'DB B must adopt reconciled file with 0 rewrites');
    db4A.close();
    db4B.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 5. R30 P3-1: O(1) per-renewal hub_meta storage & clean post-commit purge
    // ------------------------------------------------------------------
    const proj5 = path.join(tmp.ws, 'proj-r31-o1-lsig');
    fs.mkdirSync(proj5, { recursive: true });
    const db5 = openHubDb(path.join(tmp.root, 'r31-o1-lsig.sqlite'));
    openHubDbs.push(db5);
    const r5 = await createCollabRoom(db5, {
      name: 'r31-o1-lsig',
      projectDir: proj5,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimsPath5 = path.join(fs.realpathSync(proj5), 'CLAIMS.md');
    const clm5 = claimRoomPath(db5, {
      roomId: r5.room_id,
      pathGlob: 'src/batch.js',
      ownerAgent: 'codex',
      ttlMinutes: 20,
      notes: 'batch renewal O(1) check',
    });

    db5.exec('BEGIN IMMEDIATE;');
    try {
      for (let i = 0; i < 300; i += 1) {
        renewRoomClaim(db5, { claimId: clm5.claim_id, ownerAgent: 'codex', ttlMinutes: 21 + i });
      }
      const lsigRows = db5.prepare("SELECT key, length(value) AS len FROM hub_meta WHERE key >= ? AND key < ?")
        .all(`room_claim_lsig:${r5.room_id}:`, `room_claim_lsig:${r5.room_id};`);
      assert.equal(lsigRows.length, 300, 'each distinct superseded sig should have its own O(1) key');
      const maxLen = lsigRows.reduce((m, r) => Math.max(m, Number(r.len || 0)), 0);
      assert.ok(maxLen < 400, `each per-sig hub_meta row must stay small (<400B, got ${maxLen})`);
      assert.equal(
        db5.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${r5.room_id}`),
        undefined,
        'monolithic room_claim_legacy_sigs array must not be written by batch renewals',
      );
      db5.exec('COMMIT;');
    } catch (e) {
      try { db5.exec('ROLLBACK;'); } catch {}
      throw e;
    }

    const lsigAfterCommit = db5.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key >= ? AND key < ?")
      .get(`room_claim_lsig:${r5.room_id}:`, `room_claim_lsig:${r5.room_id};`)?.n;
    assert.equal(lsigAfterCommit, 0, 'all resolved room_claim_lsig:* rows must be deleted on post-commit CLAIMS.md sync');

    releaseRoomClaim(db5, { claimId: clm5.claim_id, ownerAgent: 'codex' });
    assert.equal(/\|\s*active\s*\|/i.test(fs.readFileSync(claimsPath5, 'utf8')), false);
    db5.close();
    openHubDbs.pop();
  } finally {
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 31/32 Adversarial Remediations (4 P2 Fixes)', async () => {
  const tmp = makeTempWorkspace('r32-');
  const openHubDbs = [];
  const origRenameSync = fs.renameSync;
  const origAppendFileSync = fs.appendFileSync;
  const origStatSync = fs.statSync;
  try {
    // ------------------------------------------------------------------
    // 1. R31 P2-1: Anchorless upgraded pre-R31 DBs backfill anchor & catch masked shrink
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r32-anchor-upgrade');
    fs.mkdirSync(proj1, { recursive: true });
    const db1A = openHubDb(path.join(tmp.root, 'r32-up-a.sqlite'));
    const db1B = openHubDb(path.join(tmp.root, 'r32-up-b.sqlite'));
    openHubDbs.push(db1A, db1B);

    const r1A = await createCollabRoom(db1A, {
      name: 'r32-anchor-upgrade',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1B = await createCollabRoom(db1B, {
      name: 'r32-anchor-upgrade',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath1 = path.join(fs.realpathSync(proj1), 'ROOM-LOG.md');
    appendRoomLog(db1A, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r32_up_seed' });
    // Trigger initial generation header and adopt in B
    fs.writeFileSync(
      logPath1,
      fs.readFileSync(logPath1, 'utf8').split(/\r?\n/).filter((l) => !l.includes('r32_up_seed')).join('\n'),
      'utf8',
    );
    getRoomStatus(db1A, r1A.room_id);
    getRoomStatus(db1B, r1B.room_id);

    appendRoomLog(db1A, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: `r32_up_drop1_${'U'.repeat(60)}` });
    // Simulate upgraded pre-R31 DB A: file_synced=1 history, positive size baseline, matching gen, NO room_log_anchor
    db1A.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${r1A.room_id}`);
    let renamesOnBackfill = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath1)) renamesOnBackfill += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db1A, r1A.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renamesOnBackfill, 0, 'establishing missing anchor on intact file needs 0 rewrites');
    assert.ok(
      db1A.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r1A.room_id}`)?.value,
      'getRoomStatus must backfill missing room_log_anchor on upgraded DB',
    );

    const size1A = db1A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r1A.room_id).room_log_last_size;
    const gen1A = fs.readFileSync(logPath1, 'utf8').split(/\r?\n/)[0];
    fs.writeFileSync(
      logPath1,
      `${fs.readFileSync(logPath1, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => !l.includes('r32_up_drop1_')).join('\n')}\n`,
      'utf8',
    );
    assert.ok(fs.statSync(logPath1).size < size1A);
    for (let i = 0; i < 6; i += 1) {
      appendRoomLog(db1B, { roomId: r1B.room_id, actor: 'claude', kind: 'note', message: `r32_b_mask_${i}_${'M'.repeat(85)}` });
    }
    assert.ok(fs.statSync(logPath1).size > size1A + 300);
    assert.equal(fs.readFileSync(logPath1, 'utf8').split(/\r?\n/)[0], gen1A);

    getRoomStatus(db1A, r1A.room_id);
    assert.equal(fs.readFileSync(logPath1, 'utf8').split('r32_up_drop1_').length - 1, 1);

    // Subcase 1B: Direct appendRoomLog (without prior getRoomStatus) on anchorless pre-R31 DB
    getRoomStatus(db1B, r1B.room_id);
    appendRoomLog(db1A, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: `r32_up_drop2_${'V'.repeat(70)}` });
    const size1B = db1A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r1A.room_id).room_log_last_size;
    db1A.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${r1A.room_id}`);
    fs.writeFileSync(
      logPath1,
      `${fs.readFileSync(logPath1, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => !l.includes('r32_up_drop2_')).join('\n')}\n`,
      'utf8',
    );
    for (let i = 0; i < 5; i += 1) {
      appendRoomLog(db1B, { roomId: r1B.room_id, actor: 'claude', kind: 'note', message: `r32_b_mask2_${i}_${'N'.repeat(90)}` });
    }
    assert.ok(fs.statSync(logPath1).size > size1B + 200);
    appendRoomLog(db1A, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r32_direct_append_healed' });
    const after1B = fs.readFileSync(logPath1, 'utf8');
    assert.equal(after1B.split('r32_up_drop2_').length - 1, 1);
    assert.equal(after1B.split('r32_direct_append_healed').length - 1, 1);
    assert.ok(db1A.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r1A.room_id}`)?.value);
    db1A.close();
    db1B.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 2. R31 P2-2: Partial batch write commits prefix anchor + reconcile_needed = 1
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r32-partial-batch');
    fs.mkdirSync(proj2, { recursive: true });
    const db2 = openHubDb(path.join(tmp.root, 'r32-partial.sqlite'));
    openHubDbs.push(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r32-partial-batch',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath2 = path.join(fs.realpathSync(proj2), 'ROOM-LOG.md');
    const preBatchContent2 = fs.readFileSync(logPath2, 'utf8');
    const preBatchSize2 = fs.statSync(logPath2).size;

    db2.exec('BEGIN IMMEDIATE;');
    appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r32_partial_row_1' });
    appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r32_partial_row_2' });
    fs.appendFileSync = function failSecondAppend(p, d, o) {
      if (path.resolve(String(p)) === path.resolve(logPath2) && String(d).includes('r32_partial_row_2')) {
        throw Object.assign(new Error('Simulated EBUSY on second batch row'), { code: 'EBUSY' });
      }
      return origAppendFileSync.call(this, p, d, o);
    };
    try {
      db2.exec('COMMIT;');
    } finally {
      fs.appendFileSync = origAppendFileSync;
    }

    const prefixSize2 = fs.statSync(logPath2).size;
    assert.ok(prefixSize2 > preBatchSize2, 'first batch row must have appended to disk');
    const partialRoomRow2 = db2.prepare('SELECT room_log_last_size, room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r2.room_id);
    assert.equal(partialRoomRow2.room_log_last_size, prefixSize2, 'room_log_last_size must match committed prefix');
    assert.equal(partialRoomRow2.room_log_reconcile_needed, 1, 'partial failure must persist room_log_reconcile_needed=1');
    const partialAnchor2 = JSON.parse(db2.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r2.room_id}`).value);
    assert.equal(partialAnchor2.size, prefixSize2, 'anchor must track committed prefix size rather than lagging');

    // Simulate restoring file back to pre-batch prefix before retrying
    fs.writeFileSync(logPath2, preBatchContent2, 'utf8');
    getRoomStatus(db2, r2.room_id);
    const recovered2 = fs.readFileSync(logPath2, 'utf8');
    assert.equal(recovered2.split('r32_partial_row_1').length - 1, 1);
    assert.equal(recovered2.split('r32_partial_row_2').length - 1, 1);
    assert.ok(recovered2.indexOf('r32_partial_row_1') < recovered2.indexOf('r32_partial_row_2'));
    assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r2.room_id).n, 0);

    // Fallback when metadata update itself fails alongside partial batch EBUSY
    const preFallbackContent2 = fs.readFileSync(logPath2, 'utf8');
    db2.exec('BEGIN IMMEDIATE;');
    appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r32_partial_row_3' });
    appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r32_partial_row_4' });
    fs.appendFileSync = function failFourthAppend(p, d, o) {
      if (path.resolve(String(p)) === path.resolve(logPath2) && String(d).includes('r32_partial_row_4')) {
        throw Object.assign(new Error('Simulated EBUSY on 4th row'), { code: 'EBUSY' });
      }
      return origAppendFileSync.call(this, p, d, o);
    };
    fs.statSync = function failStatAfterPartial(p, o) {
      if (path.resolve(String(p)) === path.resolve(logPath2)) {
        throw Object.assign(new Error('Simulated EIO on statSync'), { code: 'EIO' });
      }
      return origStatSync.call(this, p, o);
    };
    try {
      db2.exec('COMMIT;');
    } finally {
      fs.appendFileSync = origAppendFileSync;
      fs.statSync = origStatSync;
    }
    const fallbackState2 = db2.prepare('SELECT room_log_last_size, room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r2.room_id);
    assert.equal(fallbackState2.room_log_last_size, 0);
    assert.equal(fallbackState2.room_log_reconcile_needed, 1);
    assert.equal(db2.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r2.room_id}`), undefined);
    fs.writeFileSync(logPath2, preFallbackContent2, 'utf8');
    getRoomStatus(db2, r2.room_id);
    const recovered2b = fs.readFileSync(logPath2, 'utf8');
    assert.equal(recovered2b.split('r32_partial_row_3').length - 1, 1);
    assert.equal(recovered2b.split('r32_partial_row_4').length - 1, 1);
    db2.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 3. R31 P2-3: Hot-backup fork prevents two bodies sharing one db_instance_id:id
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r32-hot-backup');
    fs.mkdirSync(proj3, { recursive: true });
    const db3Orig = openHubDb(path.join(tmp.root, 'r32-orig.sqlite'));
    openHubDbs.push(db3Orig);
    const r3 = await createCollabRoom(db3Orig, {
      name: 'r32-hot-backup',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath3 = path.join(fs.realpathSync(proj3), 'ROOM-LOG.md');
    appendRoomLog(db3Orig, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r32_before_backup' });
    const sharedDbId3 = getDbInstanceId(db3Orig);
    const backup = createHotBackup(db3Orig, { backupDir: path.join(tmp.root, 'backups'), keepLast: 5 });

    const origMsg3 = appendRoomLog(db3Orig, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r32_orig_diverged_3' });
    db3Orig.close();
    openHubDbs.pop();

    const db3Restored = openHubDb(backup.backup_path);
    openHubDbs.push(db3Restored);
    assert.equal(getDbInstanceId(db3Restored), sharedDbId3);
    const restoredMsg3 = appendRoomLog(db3Restored, { roomId: r3.room_id, actor: 'claude', kind: 'note', message: 'r32_restored_authoritative_3' });
    assert.equal(restoredMsg3.id, origMsg3.id);

    const logAfterFork3 = fs.readFileSync(logPath3, 'utf8');
    const tag3 = `<!-- room_log_id:${sharedDbId3}:${restoredMsg3.id} -->`;
    assert.equal(logAfterFork3.split(tag3).length - 1, 1, 'exactly 1 active managed line must hold db_instance_id:id');
    assert.equal(logAfterFork3.split('r32_restored_authoritative_3').length - 1, 1);
    assert.ok(
      logAfterFork3.includes(`r32_orig_diverged_3 <!-- room_log_archived:${sharedDbId3}:${origMsg3.id} -->`),
      'diverged prior line should be archived cleanly rather than keeping conflicting tag',
    );
    assert.equal(
      db3Restored.prepare('SELECT room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r3.room_id).room_log_reconcile_needed,
      0,
    );

    // Explicit reconcile heals disk even if colliding own tags or orphaned own IDs pre-existed alongside foreign tag
    const injected3 = `${logAfterFork3.replace(/\r?\n$/, '')}\n`
      + `- \`2026-11-29T19:00:00.000Z\` [codex] (note) r32_colliding_dup_3 ${tag3}\n`
      + `- \`2026-11-29T19:00:01.000Z\` [codex] (note) r32_orphaned_own_99 <!-- room_log_id:${sharedDbId3}:99 -->\n`
      + `- \`2026-11-29T19:00:02.000Z\` [claude] (note) r32_foreign_keep_99 <!-- room_log_id:0123456789abcdef:99 -->\n`;
    fs.writeFileSync(logPath3, injected3, 'utf8');
    db3Restored.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r3.room_id);
    getRoomStatus(db3Restored, r3.room_id);
    const cleaned3 = fs.readFileSync(logPath3, 'utf8');
    assert.equal(cleaned3.split(tag3).length - 1, 1);
    assert.equal(cleaned3.split(`<!-- room_log_id:${sharedDbId3}:99 -->`).length - 1, 0);
    assert.ok(cleaned3.includes(`r32_orphaned_own_99 <!-- room_log_archived:${sharedDbId3}:99 -->`));
    assert.ok(cleaned3.includes('r32_foreign_keep_99 <!-- room_log_id:0123456789abcdef:99 -->'), 'foreign tags must remain untouched');

    let renames3b = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath3)) renames3b += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db3Restored, r3.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renames3b, 0, 'clean reconciled log with archived diverged history must adopt with 0 rewrites');
    db3Restored.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 4. R31 P2-4: detectStuckPatterns + approval-gates Unicode & full-path parity
    // ------------------------------------------------------------------
    const db4 = openHubDb(path.join(tmp.root, 'r32-stuck-unicode.sqlite'));
    openHubDbs.push(db4);
    const dirEquipeAscii = path.join(tmp.ws, 'Equipe');
    const dirEquipeAccent = path.join(tmp.ws, 'Équipe');
    const dirAsciiPrimary = path.join(tmp.ws, 'ascii-proj');
    const dirAsciiSibling = path.join(tmp.ws, 'other-parent', 'ascii-proj');
    const nowIso4 = new Date().toISOString();
    const withinWinIso4 = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const staleIso4 = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const insCompleted4 = db4.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES (?, ?, 'claude', 'implementer', 'claude-cli', 'OK', 'OK', 'completed', ?, ?)
    `);
    for (let i = 0; i < 405; i += 1) {
      insCompleted4.run(`t_eq_ascii_${i}`, dirEquipeAscii, nowIso4, nowIso4);
    }
    const insFailed4 = db4.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_code, error_message, created_at, updated_at)
      VALUES (?, ?, ?, 'implementer', 'desktop-native', ?, ?, 'failed', ?, ?, ?, ?)
    `);
    for (let i = 1; i <= 3; i += 1) {
      insFailed4.run(`t_eq_acc_${i}`, dirEquipeAccent, 'codex', 'Accent Work', 'Accent Prompt', 'ERR_ACCENT', 'Boom', withinWinIso4, withinWinIso4);
      insFailed4.run(`t_asc_1_${i}`, dirAsciiPrimary, 'dsh', `Ascii1 ${i}`, `P1 ${i}`, 'ERR_ASCII_1', 'Fail1', withinWinIso4, withinWinIso4);
      insFailed4.run(`t_asc_2_${i}`, dirAsciiSibling, 'claude', `Ascii2 ${i}`, `P2 ${i}`, 'ERR_ASCII_2', 'Fail2', withinWinIso4, withinWinIso4);
    }
    db4.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_eq_run_1', ?, 'codex', 'implementer', 'desktop-native', 'Running', 'Running', 'running', ?, ?)
    `).run(dirEquipeAccent, nowIso4, nowIso4);
    db4.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_asc_stall_1', ?, 'dsh', 'tester', 'dsh-baton', 'Stalled', 'Stalled', 'running', ?, ?)
    `).run(dirAsciiPrimary, staleIso4, staleIso4);

    const intentAsc = upsertExplorationNode(db4, { missionId: 'mis_r32_asc', project: 'ascii-proj', kind: 'intent', title: 'ASCII intent churn' });
    for (let i = 0; i < 3; i += 1) claimIntent(db4, { nodeId: intentAsc.node_id, ownerAgent: 'dsh', ttlMinutes: 10 });

    // Unicode accented name variants + full path + isolation from ASCII 'Equipe'
    for (const qProj of ['Équipe', 'équipe', 'E\u0301quipe', dirEquipeAccent]) {
      const rep = detectStuckPatterns(db4, { project: qProj });
      assert.equal(rep.stuck, true, `query "${qProj}" should detect stuck patterns`);
      const errPat = rep.patterns.find((p) => p.type === 'repeated_error_loop' && p.signature === 'ERR_ACCENT');
      assert.ok(errPat, `query "${qProj}" should find ERR_ACCENT loop`);
      assert.equal(errPat.count, 3);
    }
    const asciiEqRep = detectStuckPatterns(db4, { project: 'Equipe' });
    assert.equal(asciiEqRep.stuck, false, 'ASCII "Equipe" must not match accented "Équipe"');

    // Full path on ASCII project isolates sibling directory with same basename while matching intent_churn
    const fullPathRep = detectStuckPatterns(db4, { project: dirAsciiPrimary });
    assert.equal(fullPathRep.stuck, true);
    const fullTypes = new Set(fullPathRep.patterns.map((p) => p.type));
    assert.ok(fullTypes.has('repeated_error_loop'));
    assert.ok(fullTypes.has('silent_stall'));
    assert.ok(fullTypes.has('intent_churn'));
    assert.equal(
      fullPathRep.patterns.some((p) => p.signature === 'ERR_ASCII_2'),
      false,
      'full-path filter must exclude sibling project sharing the same basename',
    );

    // Approval gates integration: stuck_brake, fanout_brake, and retry_brake on accented Équipe full path
    const brStuck = saveExecutionBrake(db4, { name: 'R32 Stuck', kind: 'stuck_brake', scopeProject: 'Équipe', targetPattern: '*', effect: 'deny' });
    assert.equal(evaluateExecutionGates(db4, { actionType: 'task_dispatch', member: 'codex', projectDir: dirEquipeAccent, title: 'x', prompt: 'x' }).code, 'STUCK_BRAKE_DENIED');
    deleteExecutionBrake(db4, brStuck.brake_id);

    const brFan = saveExecutionBrake(db4, { name: 'R32 Fanout', kind: 'fanout_brake', scopeProject: 'équipe', threshold: 1, effect: 'deny' });
    assert.equal(evaluateExecutionGates(db4, { actionType: 'task_dispatch', member: 'codex', projectDir: dirEquipeAccent, title: 'x', prompt: 'x' }).code, 'FANOUT_BRAKE_DENIED');
    deleteExecutionBrake(db4, brFan.brake_id);

    const brRetry = saveExecutionBrake(db4, { name: 'R32 Retry', kind: 'retry_brake', scopeProject: 'Équipe', threshold: 3, effect: 'deny' });
    assert.equal(evaluateExecutionGates(db4, { actionType: 'task_dispatch', member: 'codex', projectDir: dirEquipeAccent, title: 'x', prompt: 'x' }).code, 'RETRY_BRAKE_DENIED');
    deleteExecutionBrake(db4, brRetry.brake_id);

    db4.close();
    openHubDbs.pop();
  } finally {
    fs.renameSync = origRenameSync;
    fs.appendFileSync = origAppendFileSync;
    fs.statSync = origStatSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 32/33 Adversarial Remediations (4 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('r33-');
  const openHubDbs = [];
  const origRenameSync = fs.renameSync;
  const origAppendFileSync = fs.appendFileSync;
  const origStatSync = fs.statSync;
  try {
    // ------------------------------------------------------------------
    // 1. R32 P2-1: Full-batch success followed by final statSync EBUSY clears
    //    stale size/anchor and persists room_log_reconcile_needed = 1
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r33-single-stat-err');
    fs.mkdirSync(proj1, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r33-stat-err.sqlite'));
    openHubDbs.push(db1);
    const r1 = await createCollabRoom(db1, {
      name: 'r33-stat-err',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath1 = path.join(fs.realpathSync(proj1), 'ROOM-LOG.md');
    const preContent1 = fs.readFileSync(logPath1, 'utf8');
    const preSize1 = fs.statSync(logPath1).size;
    let sawAppend1 = false;
    fs.appendFileSync = function spyAppend1(p, d, o) {
      if (path.resolve(String(p)) === path.resolve(logPath1) && String(d).includes('r33_single_row_stat_fail')) {
        sawAppend1 = true;
      }
      return origAppendFileSync.call(this, p, d, o);
    };
    fs.statSync = function failFinalStat1(p, o) {
      if (sawAppend1 && path.resolve(String(p)) === path.resolve(logPath1)) {
        throw Object.assign(new Error('Simulated final EBUSY on statSync'), { code: 'EBUSY' });
      }
      return origStatSync.call(this, p, o);
    };
    try {
      appendRoomLog(db1, { roomId: r1.room_id, actor: 'codex', kind: 'note', message: 'r33_single_row_stat_fail' });
    } finally {
      fs.appendFileSync = origAppendFileSync;
      fs.statSync = origStatSync;
    }

    assert.equal(sawAppend1, true);
    assert.ok(fs.statSync(logPath1).size > preSize1);
    const rowAfterStatErr = db1.prepare('SELECT room_log_last_size, room_log_reconcile_needed FROM collab_rooms WHERE room_id = ?').get(r1.room_id);
    assert.equal(rowAfterStatErr.room_log_last_size, 0, 'stale pre-batch baseline must be cleared on final metadata failure');
    assert.equal(rowAfterStatErr.room_log_reconcile_needed, 1, 'reconcile_needed=1 must be persisted on final metadata failure');
    assert.equal(db1.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r1.room_id}`), undefined);

    // Restore disk back to pre-append prefix and reopen / query status -> committed row must recover
    fs.writeFileSync(logPath1, preContent1, 'utf8');
    getRoomStatus(db1, r1.room_id);
    const recovered1 = fs.readFileSync(logPath1, 'utf8');
    assert.equal(recovered1.split('r33_single_row_stat_fail').length - 1, 1);
    assert.equal(db1.prepare('SELECT COUNT(*) AS n FROM room_log WHERE room_id = ? AND file_synced != 1').get(r1.room_id).n, 0);
    db1.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 2. R32 P2-2: Hot-backup cross-room global ID reuse archives conflicting own tag
    // ------------------------------------------------------------------
    const proj2A = path.join(tmp.ws, 'proj-r33-fork-a');
    const proj2B = path.join(tmp.ws, 'proj-r33-fork-b');
    fs.mkdirSync(proj2A, { recursive: true });
    fs.mkdirSync(proj2B, { recursive: true });
    const db2Orig = openHubDb(path.join(tmp.root, 'r33-fork-orig.sqlite'));
    openHubDbs.push(db2Orig);
    const r2A = await createCollabRoom(db2Orig, {
      name: 'r33-fork-a',
      projectDir: proj2A,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r2B = await createCollabRoom(db2Orig, {
      name: 'r33-fork-b',
      projectDir: proj2B,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath2A = path.join(fs.realpathSync(proj2A), 'ROOM-LOG.md');
    const logPath2B = path.join(fs.realpathSync(proj2B), 'ROOM-LOG.md');
    const sharedDbId2 = getDbInstanceId(db2Orig);
    const bak2 = createHotBackup(db2Orig, { backupDir: path.join(tmp.root, 'backups-r33'), keepLast: 5 });

    // Original DB appends global ID N in Room A, then closes
    const origA = appendRoomLog(db2Orig, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_orig_roomA_before_restore' });
    db2Orig.close();
    openHubDbs.pop();

    // Restored DB lets Room B consume that exact same global ID N, then Room A appends ID N+1
    const db2Rest1 = openHubDb(bak2.backup_path);
    openHubDbs.push(db2Rest1);
    assert.equal(getDbInstanceId(db2Rest1), sharedDbId2);
    const restB = appendRoomLog(db2Rest1, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r33_restored_roomB_takes_id' });
    assert.equal(restB.id, origA.id);
    const restA = appendRoomLog(db2Rest1, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_restored_roomA_next_id' });
    assert.ok(restA.id > restB.id);

    const content2A = fs.readFileSync(logPath2A, 'utf8');
    assert.equal(content2A.split(`<!-- room_log_id:${sharedDbId2}:${origA.id} -->`).length - 1, 0, 'cross-room colliding ID must not remain live in Room A');
    assert.ok(content2A.includes(`r33_orig_roomA_before_restore <!-- room_log_archived:${sharedDbId2}:${origA.id} -->`));
    assert.equal(content2A.split(`<!-- room_log_id:${sharedDbId2}:${restA.id} -->`).length - 1, 1);
    assert.equal(fs.readFileSync(logPath2B, 'utf8').split(`<!-- room_log_id:${sharedDbId2}:${restB.id} -->`).length - 1, 1);

    // Subcase 2B: getRoomStatus(restoredDb, roomA) without prior append on A also archives cross-room own-tag collision
    const bak2b = createHotBackup(db2Rest1, { backupDir: path.join(tmp.root, 'backups-r33-b'), keepLast: 5 });
    const origA2 = appendRoomLog(db2Rest1, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_orig_roomA_sub2' });
    db2Rest1.close();
    openHubDbs.pop();

    const db2Rest2 = openHubDb(bak2b.backup_path);
    openHubDbs.push(db2Rest2);
    const restB2 = appendRoomLog(db2Rest2, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r33_restored_roomB_takes_sub2' });
    assert.equal(restB2.id, origA2.id);
    getRoomStatus(db2Rest2, r2A.room_id);
    const content2A2 = fs.readFileSync(logPath2A, 'utf8');
    assert.equal(content2A2.split(`<!-- room_log_id:${sharedDbId2}:${origA2.id} -->`).length - 1, 0);
    assert.ok(content2A2.includes(`r33_orig_roomA_sub2 <!-- room_log_archived:${sharedDbId2}:${origA2.id} -->`));
    db2Rest2.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 3, 4, 5. R32 P2-3, P2-4 & R32 P3-1: intent_claimed starvation,
    //    sibling directory disambiguation, and listExecutionBrakes Unicode parity
    // ------------------------------------------------------------------
    const db3 = openHubDb(path.join(tmp.root, 'r33-stuck-gates.sqlite'));
    openHubDbs.push(db3);
    const parentAEquipe = path.join(tmp.ws, 'parent-a', 'Équipe');
    const parentBEquipe = path.join(tmp.ws, 'parent-b', 'Équipe');
    const targetChurnProj = 'target-churn-r33';
    const otherNoisyProj = 'other-noisy-r33';

    // 3 claims on target intent, followed by 450 newer graph.intent_claimed events in another project
    const targetIntent = upsertExplorationNode(db3, {
      missionId: 'mis_r33_churn',
      project: targetChurnProj,
      kind: 'intent',
      title: 'Target intent under high noise',
    });
    for (let i = 0; i < 3; i += 1) claimIntent(db3, { nodeId: targetIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });
    const noisyIntent = upsertExplorationNode(db3, {
      missionId: 'mis_r33_noise',
      project: otherNoisyProj,
      kind: 'intent',
      title: 'Noisy unrelated intent',
    });
    const baseMs = Date.now() + 1000;
    const insEv3 = db3.prepare('INSERT INTO events (event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?)');
    db3.exec('BEGIN IMMEDIATE;');
    try {
      for (let i = 0; i < 450; i += 1) {
        insEv3.run(
          'graph.intent_claimed',
          'claude',
          JSON.stringify({ node_id: noisyIntent.node_id, mission_id: 'mis_r33_noise' }),
          new Date(baseMs + i).toISOString(),
        );
      }
      db3.exec('COMMIT;');
    } catch (e) {
      try { db3.exec('ROLLBACK;'); } catch {}
      throw e;
    }

    const churnRep = detectStuckPatterns(db3, { project: targetChurnProj });
    const targetChurnPat = churnRep.patterns.find((p) => p.type === 'intent_churn' && p.node_id === targetIntent.node_id);
    assert.ok(targetChurnPat, 'target intent_churn must not be drowned out by >400 newer events in other projects');
    assert.equal(targetChurnPat.count, 3);

    // Sibling Équipe disambiguation via linked_task_id and task.meta_json.intent_id
    const nowIso3 = new Date().toISOString();
    db3.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r33_sib_linked', ?, 'codex', 'implementer', 'desktop-native', 'Sib A', 'Sib A', 'completed', ?, ?)
    `).run(parentAEquipe, nowIso3, nowIso3);
    const linkedSibIntent = upsertExplorationNode(db3, {
      missionId: 'mis_r33_sib1',
      project: 'Équipe',
      kind: 'intent',
      title: 'Sibling A linked intent',
      linkedTaskId: 't_r33_sib_linked',
    });
    const metaSibIntent = upsertExplorationNode(db3, {
      missionId: 'mis_r33_sib2',
      project: 'Équipe',
      kind: 'intent',
      title: 'Sibling A meta intent',
    });
    db3.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, meta_json, created_at, updated_at)
      VALUES ('t_r33_sib_meta', ?, 'codex', 'implementer', 'desktop-native', 'Sib A Meta', 'Sib A Meta', 'completed', ?, ?, ?)
    `).run(parentAEquipe, JSON.stringify({ intent_id: metaSibIntent.node_id }), nowIso3, nowIso3);

    for (let i = 0; i < 3; i += 1) {
      claimIntent(db3, { nodeId: linkedSibIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });
      claimIntent(db3, { nodeId: metaSibIntent.node_id, ownerAgent: 'claude', ttlMinutes: 10 });
    }

    const sibARep = detectStuckPatterns(db3, { project: parentAEquipe });
    assert.equal(sibARep.stuck, true);
    assert.ok(sibARep.patterns.some((p) => p.type === 'intent_churn' && p.node_id === linkedSibIntent.node_id));
    assert.ok(sibARep.patterns.some((p) => p.type === 'intent_churn' && p.node_id === metaSibIntent.node_id));

    const sibBRep = detectStuckPatterns(db3, { project: parentBEquipe });
    assert.equal(sibBRep.stuck, false, 'sibling parentB/Équipe must NOT inherit parentA/Équipe basename intents');

    // listExecutionBrakes NFC Unicode parity with evaluateExecutionGates
    const accBrake = saveExecutionBrake(db3, {
      name: 'R33 Accent List',
      kind: 'risk_gate',
      scopeProject: 'Équipe',
      targetPattern: '*',
      effect: 'require_approval',
    });
    for (const q of ['Équipe', 'équipe', 'E\u0301quipe', parentAEquipe]) {
      const listed = listExecutionBrakes(db3, { project: q });
      assert.equal(listed.length, 1, `listExecutionBrakes({ project: "${q}" }) must match Équipe`);
      assert.equal(listed[0].brake_id, accBrake.brake_id);
    }
    assert.equal(listExecutionBrakes(db3, { project: 'Equipe' }).length, 0);
    db3.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 6. R32 P3-2: Intact headerless ROOM-LOG.md backfills anchor with 0 rewrites
    // ------------------------------------------------------------------
    const proj6 = path.join(tmp.ws, 'proj-r33-headerless-adopt');
    fs.mkdirSync(proj6, { recursive: true });
    const db6A = openHubDb(path.join(tmp.root, 'r33-hl-a.sqlite'));
    const db6B = openHubDb(path.join(tmp.root, 'r33-hl-b.sqlite'));
    openHubDbs.push(db6A, db6B);
    const r6A = await createCollabRoom(db6A, {
      name: 'r33-hl-adopt',
      projectDir: proj6,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r6B = await createCollabRoom(db6B, {
      name: 'r33-hl-adopt',
      projectDir: proj6,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db6A, { roomId: r6A.room_id, actor: 'codex', kind: 'note', message: `r33_hl_row_${'H'.repeat(60)}` });
    const logPath6 = path.join(fs.realpathSync(proj6), 'ROOM-LOG.md');
    assert.equal(/^<!-- room_log_gen:/.test(fs.readFileSync(logPath6, 'utf8')), false, 'cleanly created file starts headerless');

    // Drop anchor only (upgraded clean headerless fixture) and verify 0 renames on backfill
    db6A.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${r6A.room_id}`);
    let renames6 = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath6)) renames6 += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      getRoomStatus(db6A, r6A.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renames6, 0, 'intact headerless file must adopt with 0 rewrites during anchor backfill');
    const anchor6 = db6A.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r6A.room_id}`)?.value;
    assert.ok(anchor6, 'room_log_anchor must be backfilled on headerless adoption');

    // Subsequent shrink + foreign append beyond prior size on still-headerless file must heal
    const size6Before = db6A.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r6A.room_id).room_log_last_size;
    fs.writeFileSync(
      logPath6,
      `${fs.readFileSync(logPath6, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).filter((l) => !l.includes('r33_hl_row_')).join('\n')}\n`,
      'utf8',
    );
    for (let i = 0; i < 6; i += 1) {
      appendRoomLog(db6B, { roomId: r6B.room_id, actor: 'claude', kind: 'note', message: `r33_hl_mask_${i}_${'M'.repeat(85)}` });
    }
    assert.ok(fs.statSync(logPath6).size > size6Before + 200);
    getRoomStatus(db6A, r6A.room_id);
    assert.equal(fs.readFileSync(logPath6, 'utf8').split('r33_hl_row_').length - 1, 1);
    db6A.close();
    db6B.close();
    openHubDbs.length = 0;
  } finally {
    fs.renameSync = origRenameSync;
    fs.appendFileSync = origAppendFileSync;
    fs.statSync = origStatSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 33/34 Adversarial Remediations (3 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('r34-');
  const openHubDbs = [];
  const origRenameSync = fs.renameSync;
  const origReadSync = fs.readSync;
  const origReadFileSync = fs.readFileSync;
  try {
    // ------------------------------------------------------------------
    // 1. R33 P2-1: Same-DB multiple rooms sharing projectDir preserve each other's rows cleanly
    //    while cross-dir hot-backup collisions still archive stale own tags
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r34-shared-dir');
    const proj1c = path.join(tmp.ws, 'proj-r34-other-dir');
    fs.mkdirSync(proj1, { recursive: true });
    fs.mkdirSync(proj1c, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r34-shared-dir.sqlite'));
    openHubDbs.push(db1);
    const db1Id = getDbInstanceId(db1);

    const r1A = await createCollabRoom(db1, {
      name: 'r34-sib-a',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1B = await createCollabRoom(db1, {
      name: 'r34-sib-b',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const msg1A = appendRoomLog(db1, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r34_sib_room_A' });
    const msg1B = appendRoomLog(db1, { roomId: r1B.room_id, actor: 'claude', kind: 'note', message: 'r34_sib_room_B' });
    const logPath1 = path.join(fs.realpathSync(proj1), 'ROOM-LOG.md');

    let renames1 = 0;
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(logPath1)) renames1 += 1;
      return origRenameSync.call(fs, from, to);
    };
    try {
      for (let i = 0; i < 4; i += 1) {
        getRoomStatus(db1, i % 2 === 0 ? r1A.room_id : r1B.room_id);
      }
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(renames1, 0, 'alternating status checks on same-DB shared-dir rooms must rewrite 0 times');
    const logAfterAlt1 = fs.readFileSync(logPath1, 'utf8');
    assert.equal(logAfterAlt1.includes('room_log_archived'), false, 'valid sibling rows in shared dir must never be archived');
    assert.equal(logAfterAlt1.split(`<!-- room_log_id:${db1Id}:${msg1A.id} -->`).length - 1, 1);
    assert.equal(logAfterAlt1.split(`<!-- room_log_id:${db1Id}:${msg1B.id} -->`).length - 1, 1);

    // Cross-dir hot-backup collision still archives when room C lives in a different physical dir
    const r1C = await createCollabRoom(db1, {
      name: 'r34-other-dir',
      projectDir: proj1c,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const bak1 = createHotBackup(db1, { backupDir: path.join(tmp.root, 'bak-r34-1'), keepLast: 5 });
    const origAExtra = appendRoomLog(db1, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r34_cross_dir_orig_A' });
    db1.close();
    openHubDbs.pop();

    const db1Rest = openHubDb(bak1.backup_path);
    openHubDbs.push(db1Rest);
    const restC = appendRoomLog(db1Rest, { roomId: r1C.room_id, actor: 'claude', kind: 'note', message: 'r34_cross_dir_takes_id' });
    assert.equal(restC.id, origAExtra.id);
    getRoomStatus(db1Rest, r1A.room_id);
    const logAfterCross1 = fs.readFileSync(logPath1, 'utf8');
    assert.equal(logAfterCross1.split(`<!-- room_log_id:${db1Id}:${origAExtra.id} -->`).length - 1, 0);
    assert.ok(logAfterCross1.includes(`r34_cross_dir_orig_A <!-- room_log_archived:${db1Id}:${origAExtra.id} -->`));
    db1Rest.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 2. R33 P2-2: Unicode line/paragraph separators U+2028 / U+2029 parse cleanly
    //    without duplicating IDs across reconciles or missing fork collisions
    // ------------------------------------------------------------------
    const proj2 = path.join(tmp.ws, 'proj-r34-u2028');
    const proj2B = path.join(tmp.ws, 'proj-r34-u2028-b');
    fs.mkdirSync(proj2, { recursive: true });
    fs.mkdirSync(proj2B, { recursive: true });
    const db2 = openHubDb(path.join(tmp.root, 'r34-u2028.sqlite'));
    openHubDbs.push(db2);
    const db2Id = getDbInstanceId(db2);
    const r2 = await createCollabRoom(db2, {
      name: 'r34-u2028',
      projectDir: proj2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r2B = await createCollabRoom(db2, {
      name: 'r34-u2028-b',
      projectDir: proj2B,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath2 = path.join(fs.realpathSync(proj2), 'ROOM-LOG.md');
    const u2028Msg = appendRoomLog(db2, {
      roomId: r2.room_id,
      actor: 'codex',
      kind: 'note',
      message: 'r34_ls_\u2028_ps_\u2029_payload',
    });
    const uTag2 = `<!-- room_log_id:${db2Id}:${u2028Msg.id} -->`;
    for (let i = 0; i < 2; i += 1) {
      db2.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r2.room_id);
      getRoomStatus(db2, r2.room_id);
      assert.equal(fs.readFileSync(logPath2, 'utf8').split(uTag2).length - 1, 1, `reconcile #${i + 1} must keep 1 copy of U+2028 row`);
    }

    const bak2 = createHotBackup(db2, { backupDir: path.join(tmp.root, 'bak-r34-2'), keepLast: 5 });
    const uForkMsg = appendRoomLog(db2, {
      roomId: r2.room_id,
      actor: 'codex',
      kind: 'note',
      message: 'r34_fork_u2028_\u2028_orig',
    });
    db2.close();
    openHubDbs.pop();

    const db2Rest = openHubDb(bak2.backup_path);
    openHubDbs.push(db2Rest);
    const bSteal2 = appendRoomLog(db2Rest, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r34_b_steal_u2028_id' });
    assert.equal(bSteal2.id, uForkMsg.id);
    getRoomStatus(db2Rest, r2.room_id);
    const logAfterFork2 = fs.readFileSync(logPath2, 'utf8');
    assert.equal(logAfterFork2.split(`<!-- room_log_id:${db2Id}:${uForkMsg.id} -->`).length - 1, 0);
    assert.ok(logAfterFork2.includes(`r34_fork_u2028_\u2028_orig <!-- room_log_archived:${db2Id}:${uForkMsg.id} -->`));
    db2Rest.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 3. R33 P2-3: >1000 sibling same-basename candidates must not starve target project
    // ------------------------------------------------------------------
    const db3 = openHubDb(path.join(tmp.root, 'r34-team-pag.sqlite'));
    openHubDbs.push(db3);
    const parentATeam = path.join(tmp.ws, 'sib-a', 'Team');
    const parentBTeam = path.join(tmp.ws, 'sib-b', 'Team');
    const baseMs3 = Date.now() - 10000;
    const oldIso3 = new Date(baseMs3).toISOString();

    db3.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r34_team_a', ?, 'codex', 'implementer', 'desktop-native', 'Team A', 'Team A', 'completed', ?, ?)
    `).run(parentATeam, oldIso3, oldIso3);
    db3.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r34_team_b', ?, 'claude', 'implementer', 'claude-cli', 'Team B', 'Team B', 'completed', ?, ?)
    `).run(parentBTeam, oldIso3, oldIso3);

    const intentTeamA = upsertExplorationNode(db3, {
      missionId: 'mis_r34_team_a',
      project: 'Team',
      kind: 'intent',
      title: 'Older Team A intent',
      linkedTaskId: 't_r34_team_a',
    });
    for (let i = 0; i < 3; i += 1) claimIntent(db3, { nodeId: intentTeamA.node_id, ownerAgent: 'codex', ttlMinutes: 10 });

    const insExp3 = db3.prepare(`
      INSERT INTO exploration_nodes (node_id, mission_id, project, kind, title, status, linked_task_id, meta_json, created_at, updated_at)
      VALUES (?, 'mis_r34_team_b', 'Team', 'intent', ?, 'open', 't_r34_team_b', '{}', ?, ?)
    `);
    db3.exec('BEGIN IMMEDIATE;');
    try {
      for (let i = 0; i < 1050; i += 1) {
        const ts = new Date(baseMs3 + 5000 + Math.floor(i / 10)).toISOString();
        insExp3.run(`node_r34_b_${String(i).padStart(4, '0')}`, `Noisy Team B ${i}`, ts, ts);
      }
      db3.exec('COMMIT;');
    } catch (e) {
      try { db3.exec('ROLLBACK;'); } catch {}
      throw e;
    }

    const repTeamA = detectStuckPatterns(db3, { project: parentATeam });
    const foundTeamA = repTeamA.patterns.find((p) => p.type === 'intent_churn' && p.node_id === intentTeamA.node_id);
    assert.ok(foundTeamA, 'keyset pagination must find Team A intent behind 1050 newer sibling Team B intents');
    assert.equal(foundTeamA.count, 3);
    const repTeamB = detectStuckPatterns(db3, { project: parentBTeam });
    assert.equal(
      repTeamB.patterns.some((p) => p.node_id === intentTeamA.node_id),
      false,
      'Team B query must still exclude Team A intent',
    );
    db3.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 4. R33 P3-1: Identical verbatim duplicate tagged row coalesces on getRoomStatus & appendRoomLog
    // ------------------------------------------------------------------
    const proj4 = path.join(tmp.ws, 'proj-r34-verbatim-dup');
    fs.mkdirSync(proj4, { recursive: true });
    const db4 = openHubDb(path.join(tmp.root, 'r34-dup.sqlite'));
    openHubDbs.push(db4);
    const db4Id = getDbInstanceId(db4);
    const r4 = await createCollabRoom(db4, {
      name: 'r34-dup',
      projectDir: proj4,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath4 = path.join(fs.realpathSync(proj4), 'ROOM-LOG.md');
    const targetMsg4 = appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'note', message: 'r34_dup_victim_row' });
    db4.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 15; i += 1) {
      appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'note', message: `r34_pad_${i}_${'P'.repeat(400)}` });
    }
    db4.exec('COMMIT;');
    assert.ok(fs.statSync(logPath4).size > 6000);

    const dupTag4 = `<!-- room_log_id:${db4Id}:${targetMsg4.id} -->`;
    const victimLine4 = fs.readFileSync(logPath4, 'utf8').split(/\r?\n/).find((l) => l.includes(dupTag4));
    assert.ok(victimLine4);

    // Subcase 4A: verbatim duplicate caught & coalesced by getRoomStatus
    fs.appendFileSync(logPath4, `${victimLine4}\n`, 'utf8');
    assert.equal(fs.readFileSync(logPath4, 'utf8').split(dupTag4).length - 1, 2);
    getRoomStatus(db4, r4.room_id);
    assert.equal(fs.readFileSync(logPath4, 'utf8').split(dupTag4).length - 1, 1, 'getRoomStatus must coalesce verbatim duplicate back to 1');

    // Subcase 4B: verbatim duplicate caught & coalesced during appendRoomLog even >4KB from start
    fs.appendFileSync(logPath4, `${victimLine4}\n`, 'utf8');
    appendRoomLog(db4, { roomId: r4.room_id, actor: 'claude', kind: 'note', message: 'r34_after_verbatim_dup' });
    const afterDup4B = fs.readFileSync(logPath4, 'utf8');
    assert.equal(afterDup4B.split(dupTag4).length - 1, 1, 'appendRoomLog must coalesce synced duplicate in grown suffix');
    assert.equal(afterDup4B.split('r34_after_verbatim_dup').length - 1, 1);
    db4.close();
    openHubDbs.pop();

    // ------------------------------------------------------------------
    // 5. R33 P3-2: Read-only getRoomStatus persists verified scan watermark on >100KB shared log
    // ------------------------------------------------------------------
    const proj5 = path.join(tmp.ws, 'proj-r34-scan-watermark');
    fs.mkdirSync(proj5, { recursive: true });
    const db5A = openHubDb(path.join(tmp.root, 'r34-wm-a.sqlite'));
    const db5B = openHubDb(path.join(tmp.root, 'r34-wm-b.sqlite'));
    openHubDbs.push(db5A, db5B);
    const db5AId = getDbInstanceId(db5A);
    const r5A = await createCollabRoom(db5A, {
      name: 'r34-scan-wm',
      projectDir: proj5,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r5B = await createCollabRoom(db5B, {
      name: 'r34-scan-wm',
      projectDir: proj5,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath5 = path.join(fs.realpathSync(proj5), 'ROOM-LOG.md');
    getRoomStatus(db5A, r5A.room_id);

    db5B.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 180; i += 1) {
      appendRoomLog(db5B, { roomId: r5B.room_id, actor: 'claude', kind: 'note', message: `r34_wm_grow_${i}_${'G'.repeat(550)}` });
    }
    db5B.exec('COMMIT;');
    assert.ok(fs.statSync(logPath5).size > 100000);

    const measureReads = (fn) => {
      let readBytes = 0;
      let readFileCalls = 0;
      let renames = 0;
      const targetResolved = path.resolve(logPath5);
      const trackedFds = new WeakMap();
      const origOpenSync = fs.openSync;
      const origCloseSync = fs.closeSync;
      const openMap = new Set();
      fs.openSync = function trackOpen(p, flags, mode) {
        const fd = origOpenSync.call(this, p, flags, mode);
        if (path.resolve(String(p)) === targetResolved) openMap.add(fd);
        return fd;
      };
      fs.closeSync = function trackClose(fd) {
        openMap.delete(fd);
        return origCloseSync.call(this, fd);
      };
      fs.readSync = function countRead(fd, buffer, offset, length, position) {
        const n = origReadSync.call(this, fd, buffer, offset, length, position);
        if (openMap.has(fd) && n > 0) readBytes += n;
        return n;
      };
      fs.readFileSync = function countReadFile(p, opt) {
        if (path.resolve(String(p)) === targetResolved) readFileCalls += 1;
        return origReadFileSync.call(this, p, opt);
      };
      fs.renameSync = function countRename(from, to) {
        if (path.resolve(String(to)) === targetResolved) renames += 1;
        return origRenameSync.call(this, from, to);
      };
      try {
        fn();
      } finally {
        fs.openSync = origOpenSync;
        fs.closeSync = origCloseSync;
        fs.readSync = origReadSync;
        fs.readFileSync = origReadFileSync;
        fs.renameSync = origRenameSync;
      }
      return { readBytes, readFileCalls, renames };
    };

    const call1 = measureReads(() => getRoomStatus(db5A, r5A.room_id));
    const call2 = measureReads(() => getRoomStatus(db5A, r5A.room_id));
    const call3 = measureReads(() => getRoomStatus(db5A, r5A.room_id));
    assert.ok(call1.readBytes > 100000, 'first observer pass should scan newly grown >100KB suffix once');
    assert.equal(call1.renames, 0);
    assert.equal(call1.readFileCalls, 0);
    assert.ok(call2.readBytes <= 4096, `2nd steady check must be bounded <=4096B (got ${call2.readBytes})`);
    assert.equal(call2.readFileCalls, 0);
    assert.equal(call2.renames, 0);
    assert.ok(call3.readBytes <= 4096, `3rd steady check must be bounded <=4096B (got ${call3.readBytes})`);
    assert.equal(call3.readFileCalls, 0);
    assert.equal(call3.renames, 0);

    // Later own duplicate appended after call3 is still detected & coalesced
    const aInitTag5 = `<!-- room_log_id:${db5AId}:1 -->`;
    const aInitLine5 = fs.readFileSync(logPath5, 'utf8').split(/\r?\n/).find((l) => l.includes(aInitTag5));
    assert.ok(aInitLine5);
    fs.appendFileSync(logPath5, `${aInitLine5}\n`, 'utf8');
    getRoomStatus(db5A, r5A.room_id);
    assert.equal(fs.readFileSync(logPath5, 'utf8').split(aInitTag5).length - 1, 1);

    db5A.close();
    db5B.close();
    openHubDbs.length = 0;
  } finally {
    fs.renameSync = origRenameSync;
    fs.readSync = origReadSync;
    fs.readFileSync = origReadFileSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 34/35 Adversarial Remediations (2 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-v32-r35-');
  const openHubDbs = [];
  const origRenameSync = fs.renameSync;
  const origRealpathSync = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  try {
    // ------------------------------------------------------------------
    // 1. R34 P2-1: CLAIMS.md preserves same-DB sibling rooms sharing projectDir
    // ------------------------------------------------------------------
    const proj1 = path.join(tmp.ws, 'proj-r35-claims-shared');
    fs.mkdirSync(proj1, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r35-p21.sqlite'));
    const db1Foreign = openHubDb(path.join(tmp.root, 'r35-p21-foreign.sqlite'));
    openHubDbs.push(db1, db1Foreign);

    const r1A = await createCollabRoom(db1, {
      name: 'r35-shared-a',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1B = await createCollabRoom(db1, {
      name: 'r35-shared-b',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1F = await createCollabRoom(db1Foreign, {
      name: 'r35-shared-foreign',
      projectDir: proj1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimsPath1 = path.join(origRealpathSync(proj1), 'CLAIMS.md');

    claimRoomPath(db1, { roomId: r1A.room_id, ownerAgent: 'codex', pathGlob: 'src/alpha.mjs' });
    claimRoomPath(db1, { roomId: r1B.room_id, ownerAgent: 'claude', pathGlob: 'src/beta.mjs' });
    claimRoomPath(db1Foreign, { roomId: r1F.room_id, ownerAgent: 'dsh', pathGlob: 'src/foreign.mjs' });

    const initialClaims1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(initialClaims1.includes('src/alpha.mjs'), 'CLAIMS.md must keep sibling A claim');
    assert.ok(initialClaims1.includes('src/beta.mjs'), 'CLAIMS.md must keep sibling B claim');
    assert.ok(initialClaims1.includes('src/foreign.mjs'), 'CLAIMS.md must keep foreign DB claim');

    let claimsRenames = 0;
    const targetClaimsResolved = path.resolve(claimsPath1);
    fs.renameSync = function countClaimsRename(from, to) {
      if (path.resolve(String(to)) === targetClaimsResolved) claimsRenames += 1;
      return origRenameSync.call(this, from, to);
    };
    try {
      getRoomStatus(db1, r1A.room_id);
      getRoomStatus(db1, r1B.room_id);
      getRoomStatus(db1, r1A.room_id);
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(claimsRenames, 0, 'alternating getRoomStatus across same-dir siblings must perform 0 CLAIMS.md rewrites');
    const afterAltClaims1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(afterAltClaims1.includes('src/alpha.mjs'));
    assert.ok(afterAltClaims1.includes('src/beta.mjs'));
    assert.ok(afterAltClaims1.includes('src/foreign.mjs'));

    // Even if CLAIMS.md is removed from disk, getRoomStatus(A) restores BOTH A and B active claims
    fs.unlinkSync(claimsPath1);
    getRoomStatus(db1, r1A.room_id);
    const restoredClaims1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(restoredClaims1.includes('src/alpha.mjs'));
    assert.ok(restoredClaims1.includes('src/beta.mjs'));

    // Releasing A leaves B active cleanly
    releaseRoomClaim(db1, { roomId: r1A.room_id, pathGlob: 'src/alpha.mjs', ownerAgent: 'codex' });
    const afterReleaseClaims1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.ok(afterReleaseClaims1.includes('src/beta.mjs'));
    assert.match(afterReleaseClaims1, /`src\/alpha\.mjs` \| `codex` \| [^|]+ \| released \|/);

    db1.close();
    db1Foreign.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 2. R34 P2-2: Rebinding B off shared dir1 archives B tags & strips B claims from dir1
    // ------------------------------------------------------------------
    const dir1 = path.join(tmp.ws, 'proj-r35-rebind-1');
    const dir2 = path.join(tmp.ws, 'proj-r35-rebind-2');
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    const db2 = openHubDb(path.join(tmp.root, 'r35-p22.sqlite'));
    openHubDbs.push(db2);
    const db2Id = getDbInstanceId(db2);

    const r2A = await createCollabRoom(db2, {
      name: 'r35-rebind-a',
      projectDir: dir1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r2B = await createCollabRoom(db2, {
      name: 'r35-rebind-b',
      projectDir: dir1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const bRow = appendRoomLog(db2, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r35_b_moved_log' });
    db2.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 32; i += 1) {
      appendRoomLog(db2, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: `r35_a_pad_${i}_${'A'.repeat(200)}` });
    }
    db2.exec('COMMIT;');
    claimRoomPath(db2, { roomId: r2A.room_id, ownerAgent: 'codex', pathGlob: 'src/stay.mjs' });
    claimRoomPath(db2, { roomId: r2B.room_id, ownerAgent: 'claude', pathGlob: 'src/move.mjs' });

    const dir1LogPath = path.join(origRealpathSync(dir1), 'ROOM-LOG.md');
    const dir2LogPath = path.join(origRealpathSync(dir2), 'ROOM-LOG.md');
    const dir1ClaimsPath = path.join(origRealpathSync(dir1), 'CLAIMS.md');
    const dir2ClaimsPath = path.join(origRealpathSync(dir2), 'CLAIMS.md');
    const bLiveTag = `<!-- room_log_id:${db2Id}:${bRow.id} -->`;
    const bArchivedTag = `<!-- room_log_archived:${db2Id}:${bRow.id} -->`;

    // Rebind B from dir1 -> dir2
    await createCollabRoom(db2, {
      name: 'r35-rebind-b',
      projectDir: dir2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });

    const dir1LogAfterRebind = fs.readFileSync(dir1LogPath, 'utf8');
    const dir2LogAfterRebind = fs.readFileSync(dir2LogPath, 'utf8');
    assert.equal(dir1LogAfterRebind.split(bLiveTag).length - 1, 0, 'old shared dir must no longer hold live room_log_id for moved room B');
    assert.equal(dir1LogAfterRebind.split(bArchivedTag).length - 1, 1, 'old shared dir must archive moved room B tag immediately');
    assert.equal(dir1LogAfterRebind.split('r35_a_pad_31').length - 1, 1, 'old shared dir must preserve room A logs');
    assert.equal(dir2LogAfterRebind.split(bLiveTag).length - 1, 1, 'new dir must hold live room_log_id for moved room B');

    const dir1ClaimsAfterRebind = fs.readFileSync(dir1ClaimsPath, 'utf8');
    const dir2ClaimsAfterRebind = fs.readFileSync(dir2ClaimsPath, 'utf8');
    assert.ok(dir1ClaimsAfterRebind.includes('src/stay.mjs'));
    assert.equal(dir1ClaimsAfterRebind.includes('src/move.mjs'), false, 'old shared dir CLAIMS.md must drop moved claim');
    assert.ok(dir2ClaimsAfterRebind.includes('src/move.mjs'));
    assert.equal(dir2ClaimsAfterRebind.includes('src/stay.mjs'), false);

    getRoomStatus(db2, r2A.room_id);
    appendRoomLog(db2, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r35_a_after_b_move' });
    const dir1LogFinal = fs.readFileSync(dir1LogPath, 'utf8');
    assert.equal(dir1LogFinal.split(bLiveTag).length - 1, 0);
    assert.equal(dir1LogFinal.split(bArchivedTag).length - 1, 1);
    assert.equal(dir1LogFinal.split('r35_a_after_b_move').length - 1, 1);

    // Sole-room rebind off orphan dir also archives old tags & strips old claims
    const dirSolo1 = path.join(tmp.ws, 'proj-r35-solo-1');
    const dirSolo2 = path.join(tmp.ws, 'proj-r35-solo-2');
    fs.mkdirSync(dirSolo1, { recursive: true });
    fs.mkdirSync(dirSolo2, { recursive: true });
    const rSolo = await createCollabRoom(db2, {
      name: 'r35-solo-move',
      projectDir: dirSolo1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const soloRow = appendRoomLog(db2, { roomId: rSolo.room_id, actor: 'codex', kind: 'note', message: 'r35_solo_moved' });
    claimRoomPath(db2, { roomId: rSolo.room_id, ownerAgent: 'codex', pathGlob: 'src/solo-move.mjs' });
    await createCollabRoom(db2, {
      name: 'r35-solo-move',
      projectDir: dirSolo2,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const solo1Log = fs.readFileSync(path.join(origRealpathSync(dirSolo1), 'ROOM-LOG.md'), 'utf8');
    const solo2Log = fs.readFileSync(path.join(origRealpathSync(dirSolo2), 'ROOM-LOG.md'), 'utf8');
    const solo1Claims = fs.readFileSync(path.join(origRealpathSync(dirSolo1), 'CLAIMS.md'), 'utf8');
    assert.equal(solo1Log.split(`<!-- room_log_id:${db2Id}:${soloRow.id} -->`).length - 1, 0);
    assert.equal(solo1Log.split(`<!-- room_log_archived:${db2Id}:${soloRow.id} -->`).length - 1, 1);
    assert.equal(solo1Claims.includes('src/solo-move.mjs'), false);
    assert.equal(solo2Log.split(`<!-- room_log_id:${db2Id}:${soloRow.id} -->`).length - 1, 1);

    db2.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 3. R34 P3-1: Split-write trailing half-line cannot advance verified scan watermark past newline
    // ------------------------------------------------------------------
    const proj3 = path.join(tmp.ws, 'proj-r35-split-line');
    fs.mkdirSync(proj3, { recursive: true });
    const db3 = openHubDb(path.join(tmp.root, 'r35-p31.sqlite'));
    openHubDbs.push(db3);
    const db3Id = getDbInstanceId(db3);
    const r3 = await createCollabRoom(db3, {
      name: 'r35-split',
      projectDir: proj3,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath3 = path.join(origRealpathSync(proj3), 'ROOM-LOG.md');
    const target3 = appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: 'r35_split_victim_row' });
    db3.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 15; i += 1) {
      appendRoomLog(db3, { roomId: r3.room_id, actor: 'codex', kind: 'note', message: `r35_pad_${i}_${'S'.repeat(400)}` });
    }
    db3.exec('COMMIT;');
    const dupTag3 = `<!-- room_log_id:${db3Id}:${target3.id} -->`;
    const victimLine3 = fs.readFileSync(logPath3, 'utf8').split(/\r?\n/).find((l) => l.includes(dupTag3));
    assert.ok(victimLine3);

    const cutAt = Math.max(10, victimLine3.indexOf('<!-- room_log_id:') - 8);
    const half1 = victimLine3.slice(0, cutAt);
    const half2 = `${victimLine3.slice(cutAt)}\n`;

    // Subcase A: split write with no preceding complete new lines
    fs.appendFileSync(logPath3, half1, 'utf8');
    getRoomStatus(db3, r3.room_id);
    assert.equal(db3.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_verified_scan:${r3.room_id}`), undefined);
    fs.appendFileSync(logPath3, half2, 'utf8');
    getRoomStatus(db3, r3.room_id);
    assert.equal(fs.readFileSync(logPath3, 'utf8').split(dupTag3).length - 1, 1, 'split duplicate after idle boundary must coalesce back to 1');

    // Subcase B: 100KB complete foreign suffix + trailing half1 -> watermark stops at '\n' before half1 -> half2 triggers coalesce
    const foreignLines = Array.from({ length: 160 }, (_, idx) => `- \`2026-11-29T00:00:00.000Z\` [foreign] (note) f_${idx}_${'F'.repeat(600)}`).join('\n') + '\n';
    fs.appendFileSync(logPath3, foreignLines + half1, 'utf8');
    getRoomStatus(db3, r3.room_id);
    const rawScan3 = db3.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_verified_scan:${r3.room_id}`)?.value;
    assert.ok(rawScan3, 'complete 100KB foreign suffix before trailing half-line should record bounded scan watermark');
    const parsedScan3 = JSON.parse(rawScan3);
    const sizeAfterHalf1 = fs.statSync(logPath3).size;
    assert.equal(parsedScan3.size, sizeAfterHalf1 - Buffer.byteLength(half1, 'utf8'));
    assert.equal(fs.readFileSync(logPath3)[parsedScan3.size - 1], 0x0a);

    fs.appendFileSync(logPath3, half2, 'utf8');
    getRoomStatus(db3, r3.room_id);
    assert.equal(fs.readFileSync(logPath3, 'utf8').split(dupTag3).length - 1, 1, 'split duplicate trailing >100KB complete suffix must still coalesce back to 1');

    db3.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 4. R34 P3-2: Zero realpathSync calls on 80 unrelated rooms during appendRoomLog / claimRoomPath / reconcile
    // ------------------------------------------------------------------
    const db4 = openHubDb(path.join(tmp.root, 'r35-p32.sqlite'));
    openHubDbs.push(db4);
    const projTarget = path.join(tmp.ws, 'proj-r35-target');
    fs.mkdirSync(projTarget, { recursive: true });
    const targetRoom = await createCollabRoom(db4, {
      name: 'r35-target',
      projectDir: projTarget,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });

    const unrelatedDirs = new Set();
    for (let i = 0; i < 80; i += 1) {
      const uDir = path.join(tmp.ws, `proj-r35-unrel-${String(i).padStart(2, '0')}`);
      fs.mkdirSync(uDir, { recursive: true });
      await createCollabRoom(db4, {
        name: `r35-unrel-${String(i).padStart(2, '0')}`,
        projectDir: uDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      const canon = path.resolve(origRealpathSync(uDir));
      unrelatedDirs.add(process.platform === 'win32' ? canon.toLowerCase() : canon);
    }

    const unrelatedHits = [];
    const checkHit = (p) => {
      const norm = path.resolve(String(p));
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (unrelatedDirs.has(key)) unrelatedHits.push(norm);
    };
    const wrappedRealpath = function trackRealpath(p, opt) {
      checkHit(p);
      return origRealpathSync.call(fs, p, opt);
    };
    wrappedRealpath.native = function trackRealpathNative(p, opt) {
      checkHit(p);
      return origRealpathNative.call(fs.realpathSync, p, opt);
    };
    fs.realpathSync = wrappedRealpath;
    try {
      appendRoomLog(db4, { roomId: targetRoom.room_id, actor: 'codex', kind: 'note', message: 'r35_zero_unrelated_realpath' });
      claimRoomPath(db4, { roomId: targetRoom.room_id, ownerAgent: 'codex', pathGlob: 'src/zero-scan.mjs' });
      // Full reconcile after missing ROOM-LOG.md must also not touch the 80 unrelated rooms
      const targetLogPath = path.join(origRealpathSync(projTarget), 'ROOM-LOG.md');
      fs.unlinkSync(targetLogPath);
      getRoomStatus(db4, targetRoom.room_id);
      assert.ok(fs.existsSync(targetLogPath));
    } finally {
      fs.realpathSync = origRealpathSync;
      fs.realpathSync.native = origRealpathNative;
    }
    assert.deepEqual(unrelatedHits, [], 'normal append/claim/reconcile must perform 0 realpathSync calls on 80 unrelated rooms');

    db4.close();
    openHubDbs.length = 0;
  } finally {
    fs.renameSync = origRenameSync;
    fs.realpathSync = origRealpathSync;
    fs.realpathSync.native = origRealpathNative;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 35/36 Adversarial Remediations (6 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-v32-r36-');
  const openHubDbs = [];
  const memProjectsToClean = new Set();
  const origRenameSync = fs.renameSync;
  const origRealpathSync = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  const regProj = (name) => {
    memProjectsToClean.add(name);
    return name;
  };
  try {
    // ------------------------------------------------------------------
    // 1. R35 P2-1: Shared-dir B-only missing CLAIMS.md & B-expired queried via A
    // ------------------------------------------------------------------
    const dir1 = path.join(tmp.ws, 'proj-r36-p21');
    fs.mkdirSync(dir1, { recursive: true });
    const db1 = openHubDb(path.join(tmp.root, 'r36-p21.sqlite'));
    openHubDbs.push(db1);
    const r1A = await createCollabRoom(db1, {
      name: regProj('r36-p21-a'),
      projectDir: dir1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r1B = await createCollabRoom(db1, {
      name: regProj('r36-p21-b'),
      projectDir: dir1,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const claimsPath1 = path.join(origRealpathSync(dir1), 'CLAIMS.md');

    // Only B claims a path; A has 0 claims
    const claim1B = claimRoomPath(db1, { roomId: r1B.room_id, ownerAgent: 'claude', pathGlob: 'src/b-only.mjs' });
    assert.ok(fs.readFileSync(claimsPath1, 'utf8').includes('src/b-only.mjs'));

    // Delete CLAIMS.md and query ONLY A -> must restore CLAIMS.md immediately with B's active claim
    fs.unlinkSync(claimsPath1);
    assert.equal(fs.existsSync(claimsPath1), false);
    getRoomStatus(db1, r1A.room_id);
    assert.equal(fs.existsSync(claimsPath1), true, 'getRoomStatus(A) must recreate deleted shared CLAIMS.md even when only sibling B holds claims');
    assert.ok(fs.readFileSync(claimsPath1, 'utf8').includes('src/b-only.mjs'));

    // Now A holds an active claim while B's claim expires; querying ONLY A must mark B's expired row non-active
    claimRoomPath(db1, { roomId: r1A.room_id, ownerAgent: 'codex', pathGlob: 'src/a-live.mjs' });
    db1.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run('2020-01-01T00:00:00.000Z', claim1B.claim_id);
    getRoomStatus(db1, r1A.room_id);
    const claimsAfterExp1 = fs.readFileSync(claimsPath1, 'utf8');
    assert.match(claimsAfterExp1, /`src\/a-live\.mjs` \| `codex` \| [^|]+ \| active \|/);
    assert.equal(/`src\/b-only\.mjs` \| `claude` \| [^|]+ \| active \|/.test(claimsAfterExp1), false, 'expired sibling claim must no longer render active when querying A');
    assert.match(claimsAfterExp1, /`src\/b-only\.mjs` \| `claude` \| [^|]+ \| expired \|/);
    db1.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 2. R35 P2-2: Sole-room rebind with transient EBUSY recovers durably across DB reopen & retry
    // ------------------------------------------------------------------
    const dir2a = path.join(tmp.ws, 'proj-r36-p22-a');
    const dir2b = path.join(tmp.ws, 'proj-r36-p22-b');
    fs.mkdirSync(dir2a, { recursive: true });
    fs.mkdirSync(dir2b, { recursive: true });
    const db2Path = path.join(tmp.root, 'r36-p22.sqlite');
    const db2 = openHubDb(db2Path);
    openHubDbs.push(db2);
    const db2Id = getDbInstanceId(db2);
    const r2 = await createCollabRoom(db2, {
      name: regProj('r36-p22-solo'),
      projectDir: dir2a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const log2 = appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r36_ebusy_log_entry' });
    claimRoomPath(db2, { roomId: r2.room_id, ownerAgent: 'codex', pathGlob: 'src/ebusy-claim.mjs' });
    const dir2aLogPath = path.join(origRealpathSync(dir2a), 'ROOM-LOG.md');
    const dir2bLogPath = path.join(origRealpathSync(dir2b), 'ROOM-LOG.md');
    const dir2aClaimsPath = path.join(origRealpathSync(dir2a), 'CLAIMS.md');
    const dir2bClaimsPath = path.join(origRealpathSync(dir2b), 'CLAIMS.md');

    let ebusyThrown = false;
    fs.renameSync = function failOnceOldLog(from, to) {
      if (!ebusyThrown && path.resolve(String(to)) === path.resolve(dir2aLogPath)) {
        ebusyThrown = true;
        throw Object.assign(new Error('EBUSY: simulated transient lock'), { code: 'EBUSY' });
      }
      return origRenameSync.call(this, from, to);
    };
    try {
      await createCollabRoom(db2, {
        name: regProj('r36-p22-solo'),
        projectDir: dir2b,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(ebusyThrown, true);
    // Claims cleanup already succeeded independently, while log cleanup remained pending durably in hub_meta
    assert.equal(fs.readFileSync(dir2aClaimsPath, 'utf8').includes('src/ebusy-claim.mjs'), false);
    assert.ok(fs.readFileSync(dir2bClaimsPath, 'utf8').includes('src/ebusy-claim.mjs'));
    assert.equal(fs.readFileSync(dir2aLogPath, 'utf8').split(`<!-- room_log_id:${db2Id}:${log2.id} -->`).length - 1, 1);
    const pendingRows2 = db2.prepare("SELECT key, value FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:%'").all();
    assert.equal(pendingRows2.length, 1);
    assert.equal(JSON.parse(pendingRows2[0].value).log_pending, true);
    assert.equal(JSON.parse(pendingRows2[0].value).claims_pending, false);
    db2.close();
    openHubDbs.length = 0;

    // Reopen DB and run getRoomStatus -> durable pending log cleanup drains and clears
    const db2Reopen = openHubDb(db2Path);
    openHubDbs.push(db2Reopen);
    getRoomStatus(db2Reopen, r2.room_id);
    const dir2aLogAfter = fs.readFileSync(dir2aLogPath, 'utf8');
    assert.equal(dir2aLogAfter.split(`<!-- room_log_id:${db2Id}:${log2.id} -->`).length - 1, 0, 'reopened DB must archive pending orphan log');
    assert.equal(dir2aLogAfter.split(`<!-- room_log_archived:${db2Id}:${log2.id} -->`).length - 1, 1);
    assert.equal(fs.readFileSync(dir2bLogPath, 'utf8').split(`<!-- room_log_id:${db2Id}:${log2.id} -->`).length - 1, 1);
    assert.equal(db2Reopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:%'").get().n, 0);

    // Retry of same createCollabRoom after EBUSY on CLAIMS.md rename also drains pending claims cleanup
    const dir2c = path.join(tmp.ws, 'proj-r36-p22-c');
    const dir2d = path.join(tmp.ws, 'proj-r36-p22-d');
    fs.mkdirSync(dir2c, { recursive: true });
    fs.mkdirSync(dir2d, { recursive: true });
    const r2c = await createCollabRoom(db2Reopen, {
      name: regProj('r36-p22-claims-retry'),
      projectDir: dir2c,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db2Reopen, { roomId: r2c.room_id, ownerAgent: 'codex', pathGlob: 'src/ebusy-claims-retry.mjs' });
    const dir2cClaimsPath = path.join(origRealpathSync(dir2c), 'CLAIMS.md');
    let ebusyClaimsThrown = false;
    fs.renameSync = function failOnceOldClaims(from, to) {
      if (!ebusyClaimsThrown && path.resolve(String(to)) === path.resolve(dir2cClaimsPath)) {
        ebusyClaimsThrown = true;
        throw Object.assign(new Error('EBUSY: claims rename retry'), { code: 'EBUSY' });
      }
      return origRenameSync.call(this, from, to);
    };
    try {
      await createCollabRoom(db2Reopen, {
        name: regProj('r36-p22-claims-retry'),
        projectDir: dir2d,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(ebusyClaimsThrown, true);
    assert.ok(fs.readFileSync(dir2cClaimsPath, 'utf8').includes('src/ebusy-claims-retry.mjs'));
    await createCollabRoom(db2Reopen, {
      name: regProj('r36-p22-claims-retry'),
      projectDir: dir2d,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(fs.readFileSync(dir2cClaimsPath, 'utf8').includes('src/ebusy-claims-retry.mjs'), false);
    assert.equal(db2Reopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:%'").get().n, 0);

    db2Reopen.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 3. R35 P2-3: SQLite trigger rejecting room_dir update leaks 0 files in target dir
    // ------------------------------------------------------------------
    const dir3a = path.join(tmp.ws, 'proj-r36-p23-a');
    const dir3b = path.join(tmp.ws, 'proj-r36-p23-b');
    fs.mkdirSync(dir3a, { recursive: true });
    fs.mkdirSync(dir3b, { recursive: true });
    const db3 = openHubDb(path.join(tmp.root, 'r36-p23.sqlite'));
    openHubDbs.push(db3);
    const r3 = await createCollabRoom(db3, {
      name: regProj('r36-trig'),
      projectDir: dir3a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db3, { roomId: r3.room_id, ownerAgent: 'codex', pathGlob: 'src/no-leak.mjs' });
    db3.exec(`
      CREATE TEMP TRIGGER r36_block_room_dir_rebind
      BEFORE UPDATE OF room_dir ON collab_rooms
      BEGIN
        SELECT RAISE(ABORT, 'blocked_rebind_trigger');
      END;
    `);
    await assert.rejects(
      () => createCollabRoom(db3, {
        name: regProj('r36-trig'),
        projectDir: dir3b,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      }),
      /blocked_rebind_trigger/,
    );
    const realDir3a = origRealpathSync(dir3a);
    const realDir3b = origRealpathSync(dir3b);
    assert.equal(fs.existsSync(path.join(realDir3b, 'CLAIMS.md')), false, 'aborted rebind must not create CLAIMS.md in target dir');
    assert.equal(fs.existsSync(path.join(realDir3b, 'COLLAB-ROOM.md')), false, 'aborted rebind must not create COLLAB-ROOM.md in target dir');
    assert.equal(fs.existsSync(path.join(realDir3b, 'ROOM-LOG.md')), false);
    assert.equal(db3.prepare('SELECT room_dir FROM collab_rooms WHERE room_id = ?').get(r3.room_id)?.room_dir, realDir3a);
    assert.ok(fs.readFileSync(path.join(realDir3a, 'CLAIMS.md'), 'utf8').includes('src/no-leak.mjs'));
    db3.exec('DROP TRIGGER r36_block_room_dir_rebind;');
    db3.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 4. R35 P2-4: createCollabRoom inside an open caller transaction (ROLLBACK & COMMIT)
    // ------------------------------------------------------------------
    const dir4a = path.join(tmp.ws, 'proj-r36-p24-a');
    const dir4b = path.join(tmp.ws, 'proj-r36-p24-b');
    const dir4Fresh = path.join(origRealpathSync(tmp.ws), 'r36-tx-fresh-rb');
    fs.mkdirSync(dir4a, { recursive: true });
    fs.mkdirSync(dir4b, { recursive: true });
    const db4 = openHubDb(path.join(tmp.root, 'r36-p24.sqlite'));
    openHubDbs.push(db4);
    const db4Id = getDbInstanceId(db4);
    const r4 = await createCollabRoom(db4, {
      name: regProj('r36-tx'),
      projectDir: dir4a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r4Log = appendRoomLog(db4, { roomId: r4.room_id, actor: 'codex', kind: 'note', message: 'r36_tx_moved_log' });
    claimRoomPath(db4, { roomId: r4.room_id, ownerAgent: 'codex', pathGlob: 'src/tx-claim.mjs' });

    // Subcase A: ROLLBACK outer TX on both brand-new room create and rebind
    db4.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db4, {
      name: regProj('r36-tx-fresh-rb'),
      goal: 'fresh rollback',
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    await createCollabRoom(db4, {
      name: regProj('r36-tx'),
      goal: 'rebind rollback',
      projectDir: dir4b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(fs.existsSync(path.join(origRealpathSync(dir4b), 'CLAIMS.md')), false, 'files must not be materialized before outer TX commits');
    assert.equal(fs.existsSync(path.join(dir4Fresh, 'CLAIMS.md')), false);
    db4.exec('ROLLBACK;');
    assert.equal(fs.existsSync(path.join(origRealpathSync(dir4b), 'CLAIMS.md')), false, 'rolled-back TX must leave zero CLAIMS.md in target dir');
    assert.equal(fs.existsSync(path.join(origRealpathSync(dir4b), 'ROOM-LOG.md')), false);
    assert.equal(fs.existsSync(dir4Fresh), false, 'rolled-back brand-new room dir must be removed cleanly');
    assert.equal(fs.existsSync(path.join(MEMORY_DIR, 'r36-tx-fresh-rb', 'collab-room-charter.md')), false);
    assert.equal(db4.prepare("SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r36-tx-fresh-rb'").get().n, 0);
    assert.ok(fs.readFileSync(path.join(origRealpathSync(dir4a), 'CLAIMS.md'), 'utf8').includes('src/tx-claim.mjs'));

    // Subcase B: COMMIT outer TX materializes target files and archives/strips prior dir cleanly
    db4.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db4, {
      name: regProj('r36-tx'),
      goal: 'rebind commit goal',
      projectDir: dir4b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(fs.existsSync(path.join(origRealpathSync(dir4b), 'CLAIMS.md')), false);
    db4.exec('COMMIT;');
    const dir4aLog = fs.readFileSync(path.join(origRealpathSync(dir4a), 'ROOM-LOG.md'), 'utf8');
    const dir4bLog = fs.readFileSync(path.join(origRealpathSync(dir4b), 'ROOM-LOG.md'), 'utf8');
    const dir4aClaims = fs.readFileSync(path.join(origRealpathSync(dir4a), 'CLAIMS.md'), 'utf8');
    const dir4bClaims = fs.readFileSync(path.join(origRealpathSync(dir4b), 'CLAIMS.md'), 'utf8');
    assert.ok(dir4bClaims.includes('src/tx-claim.mjs'));
    assert.equal(dir4aClaims.includes('src/tx-claim.mjs'), false);
    assert.equal(dir4bLog.split(`<!-- room_log_id:${db4Id}:${r4Log.id} -->`).length - 1, 1);
    assert.equal(dir4aLog.split(`<!-- room_log_id:${db4Id}:${r4Log.id} -->`).length - 1, 0);
    assert.equal(dir4aLog.split(`<!-- room_log_archived:${db4Id}:${r4Log.id} -->`).length - 1, 1);
    assert.ok(fs.readFileSync(path.join(MEMORY_DIR, 'r36-tx', 'collab-room-charter.md'), 'utf8').includes('rebind commit goal'));
    db4.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 5. R35 P2-5: Rebinding room holding untagged legacy claim strips old dir (shared & orphan)
    // ------------------------------------------------------------------
    const dir5a = path.join(tmp.ws, 'proj-r36-p25-shared-1');
    const dir5b = path.join(tmp.ws, 'proj-r36-p25-shared-2');
    const dir5c = path.join(tmp.ws, 'proj-r36-p25-solo-1');
    const dir5d = path.join(tmp.ws, 'proj-r36-p25-solo-2');
    for (const d of [dir5a, dir5b, dir5c, dir5d]) fs.mkdirSync(d, { recursive: true });
    const db5 = openHubDb(path.join(tmp.root, 'r36-p25.sqlite'));
    openHubDbs.push(db5);

    // 5A: Shared dir with sibling staying behind
    const r5A = await createCollabRoom(db5, {
      name: regProj('r36-leg-stay'),
      projectDir: dir5a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r5B = await createCollabRoom(db5, {
      name: regProj('r36-leg-move'),
      projectDir: dir5a,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db5, { roomId: r5A.room_id, ownerAgent: 'codex', pathGlob: 'src/legacy-stay.mjs' });
    claimRoomPath(db5, { roomId: r5B.room_id, ownerAgent: 'claude', pathGlob: 'src/legacy-shared.mjs' });
    const dir5aClaimsPath = path.join(origRealpathSync(dir5a), 'CLAIMS.md');
    const dir5aLegacyRaw = fs.readFileSync(dir5aClaimsPath, 'utf8')
      .replace(/\s*<!--\s*claim_origin:[^>]+-->/g, '')
      .replace(/[ \t]+\|/g, ' |');
    fs.writeFileSync(dir5aClaimsPath, dir5aLegacyRaw, 'utf8');
    await createCollabRoom(db5, {
      name: regProj('r36-leg-move'),
      projectDir: dir5b,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const dir5aAfter = fs.readFileSync(dir5aClaimsPath, 'utf8');
    const dir5bAfter = fs.readFileSync(path.join(origRealpathSync(dir5b), 'CLAIMS.md'), 'utf8');
    assert.ok(dir5aAfter.includes('src/legacy-stay.mjs'));
    assert.equal(dir5aAfter.includes('src/legacy-shared.mjs'), false, 'shared dir must strip untagged legacy claim of moved sibling');
    assert.ok(dir5bAfter.includes('src/legacy-shared.mjs'));

    // 5B: Orphan dir sole room rebind removes own untagged row & keeps foreign untagged row
    const r5S = await createCollabRoom(db5, {
      name: regProj('r36-leg-solo'),
      projectDir: dir5c,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db5, { roomId: r5S.room_id, ownerAgent: 'codex', pathGlob: 'src/legacy-solo.mjs' });
    const dir5cClaimsPath = path.join(origRealpathSync(dir5c), 'CLAIMS.md');
    const dir5cLegacyRaw = fs.readFileSync(dir5cClaimsPath, 'utf8')
      .replace(/\s*<!--\s*claim_origin:[^>]+-->/g, '')
      .replace(/[ \t]+\|/g, ' |')
      .trimEnd()
      + '\n| `src/foreign-untagged.mjs` | `external` | 2099-01-01T00:00:00.000Z | active | foreign note |\n';
    fs.writeFileSync(dir5cClaimsPath, dir5cLegacyRaw, 'utf8');
    await createCollabRoom(db5, {
      name: regProj('r36-leg-solo'),
      projectDir: dir5d,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const dir5cAfter = fs.readFileSync(dir5cClaimsPath, 'utf8');
    const dir5dAfter = fs.readFileSync(path.join(origRealpathSync(dir5d), 'CLAIMS.md'), 'utf8');
    assert.equal(dir5cAfter.includes('src/legacy-solo.mjs'), false, 'orphan dir must strip untagged legacy claim of moved room');
    assert.ok(dir5cAfter.includes('src/foreign-untagged.mjs'), 'orphan dir cleanup must keep unrelated foreign untagged claim');
    assert.ok(dir5dAfter.includes('src/legacy-solo.mjs'));
    db5.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 6. R35 P2-6: Unterminated split comment temporarily equal to tagged row must wait for newline
    // ------------------------------------------------------------------
    const proj6 = path.join(tmp.ws, 'proj-r36-p26');
    fs.mkdirSync(proj6, { recursive: true });
    const db6 = openHubDb(path.join(tmp.root, 'r36-p26.sqlite'));
    openHubDbs.push(db6);
    const db6Id = getDbInstanceId(db6);
    const r6 = await createCollabRoom(db6, {
      name: regProj('r36-p26-tail'),
      projectDir: proj6,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const logPath6 = path.join(origRealpathSync(proj6), 'ROOM-LOG.md');
    const target6 = appendRoomLog(db6, { roomId: r6.room_id, actor: 'codex', kind: 'note', message: 'r36_tail_victim' });
    db6.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 15; i += 1) {
      appendRoomLog(db6, { roomId: r6.room_id, actor: 'codex', kind: 'note', message: `r36_pad_${i}_${'T'.repeat(400)}` });
    }
    db6.exec('COMMIT;');
    const tag6 = `<!-- room_log_id:${db6Id}:${target6.id} -->`;
    const victimLine6 = fs.readFileSync(logPath6, 'utf8').split(/\r?\n/).find((l) => l.includes(tag6));
    assert.ok(victimLine6);

    let renames6 = 0;
    const logPath6Resolved = path.resolve(logPath6);
    fs.renameSync = function trackLog6Rename(from, to) {
      if (path.resolve(String(to)) === logPath6Resolved) renames6 += 1;
      return origRenameSync.call(this, from, to);
    };
    try {
      // Chunk 1 equals victimLine6 without trailing '\n'
      fs.appendFileSync(logPath6, victimLine6, 'utf8');
      getRoomStatus(db6, r6.room_id);
      assert.equal(renames6, 0, 'unterminated trailing line must not trigger premature rewrite');

      // Chunk 2 turns line into a distinct human note + '\n' -> full line must be preserved intact
      const fullHumanComment = `${victimLine6} -- human explanatory note`;
      fs.appendFileSync(logPath6, ' -- human explanatory note\n', 'utf8');
      getRoomStatus(db6, r6.room_id);
      const afterComment6 = fs.readFileSync(logPath6, 'utf8');
      assert.equal(afterComment6.split(fullHumanComment).length - 1, 1, 'completed human note must stay completely intact');
      assert.equal(
        afterComment6.split(/\r?\n/).filter((l) => l.trimEnd() === victimLine6).length,
        1,
        'original canonical tagged line must remain unique',
      );

      // Now append an exact unterminated duplicate -> still 0 rewrites before '\n', then coalesced once '\n' arrives
      fs.appendFileSync(logPath6, victimLine6, 'utf8');
      const renamesBeforeNl = renames6;
      getRoomStatus(db6, r6.room_id);
      assert.equal(renames6, renamesBeforeNl, 'unterminated exact duplicate must wait for newline termination');
      fs.appendFileSync(logPath6, '\n', 'utf8');
      getRoomStatus(db6, r6.room_id);
      const afterExactDup6 = fs.readFileSync(logPath6, 'utf8');
      assert.equal(
        afterExactDup6.split(/\r?\n/).filter((l) => l.trimEnd() === victimLine6).length,
        1,
        'terminated duplicate must coalesce back to 1',
      );
      assert.equal(afterExactDup6.split(fullHumanComment).length - 1, 1, 'completed human note must still stay intact');
    } finally {
      fs.renameSync = origRenameSync;
    }
    db6.close();
    openHubDbs.length = 0;

    // ------------------------------------------------------------------
    // 7. R35 P3-1: Deleting CLAIMS.md with 80 unrelated active-claim rooms triggers 0 realpathSync calls on unrelated dirs
    // ------------------------------------------------------------------
    const db7 = openHubDb(path.join(tmp.root, 'r36-p31.sqlite'));
    openHubDbs.push(db7);
    const proj7Target = path.join(tmp.ws, 'proj-r36-target-claims');
    fs.mkdirSync(proj7Target, { recursive: true });
    const target7 = await createCollabRoom(db7, {
      name: regProj('r36-claims-target'),
      projectDir: proj7Target,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db7, { roomId: target7.room_id, ownerAgent: 'codex', pathGlob: 'src/target-p31.mjs' });

    const unrelatedDirs7 = new Set();
    for (let i = 0; i < 80; i += 1) {
      const uDir = path.join(tmp.ws, `proj-r36-u-${String(i).padStart(2, '0')}`);
      fs.mkdirSync(uDir, { recursive: true });
      const ur = await createCollabRoom(db7, {
        name: regProj(`r36-u-${String(i).padStart(2, '0')}`),
        projectDir: uDir,
        workspaceRoot: tmp.ws,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      claimRoomPath(db7, { roomId: ur.room_id, ownerAgent: 'codex', pathGlob: `src/u-${i}.mjs` });
      const canon = path.resolve(origRealpathSync(uDir));
      unrelatedDirs7.add(process.platform === 'win32' ? canon.toLowerCase() : canon);
    }

    const targetClaimsPath7 = path.join(origRealpathSync(proj7Target), 'CLAIMS.md');
    fs.unlinkSync(targetClaimsPath7);
    const unrelatedHits7 = [];
    const checkHit7 = (p) => {
      const norm = path.resolve(String(p));
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (unrelatedDirs7.has(key)) unrelatedHits7.push(norm);
    };
    const wrappedRealpath7 = function trackRealpath7(p, opt) {
      checkHit7(p);
      return origRealpathSync.call(fs, p, opt);
    };
    wrappedRealpath7.native = function trackRealpath7Native(p, opt) {
      checkHit7(p);
      return origRealpathNative.call(fs.realpathSync, p, opt);
    };
    fs.realpathSync = wrappedRealpath7;
    try {
      getRoomStatus(db7, target7.room_id);
      assert.ok(fs.readFileSync(targetClaimsPath7, 'utf8').includes('src/target-p31.mjs'));
    } finally {
      fs.realpathSync = origRealpathSync;
      fs.realpathSync.native = origRealpathNative;
    }
    assert.deepEqual(unrelatedHits7, [], 'restoring deleted CLAIMS.md must perform 0 realpathSync calls on 80 unrelated active-claim rooms');

    db7.close();
    openHubDbs.length = 0;
  } finally {
    fs.renameSync = origRenameSync;
    fs.realpathSync = origRealpathSync;
    fs.realpathSync.native = origRealpathNative;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 36/37 Adversarial Remediations (7 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r37-');
  const openHubDbs = [];
  const origLstatSync = fs.lstatSync;
  const origRealpathSync = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  const origRenameSync = fs.renameSync;
  const origToISOString = Date.prototype.toISOString;
  const memProjectsToClean = [
    'r37-p21', 'r37-p27', 'r37-orph-prior', 'r37-orph-iso', 'r37-orph-iso2',
    'r37-sib-moved', 'r37-sib-1', 'r37-sib-2', 'r37-sib-fail', 'r37-sib-f1', 'r37-sib-f2',
    'r37-p24-fail', 'r37-p25-sp', 'r37-p25-over', 'r37-scale-host', 'r37-scale-sib',
  ];
  for (let i = 0; i < 85; i += 1) memProjectsToClean.push(`r37-u-${i}`);

  try {
    const db = openHubDb(tmp.dbPath);
    openHubDbs.push(db);

    // -------------------------------------------------------------------------
    // 1. R36 P2-6: writeMemoryNote atomic SAVEPOINT + pre-commit mkdir elimination + field-level export guard
    // -------------------------------------------------------------------------
    const memRoot = path.join(tmp.root, 'isolated-mem');
    const fixedIso = '2026-11-30T00:00:00.000Z';
    Date.prototype.toISOString = () => fixedIso;
    try {
      db.exec('BEGIN IMMEDIATE;');
      writeMemoryNote(db, {
        project: 'r37-mem-abort',
        slug: 'rolled-back',
        title: 'Aborted Note',
        tags: ['abort'],
        author: 'codex',
        content: 'must not touch disk before commit',
        memoryDir: memRoot,
      });
      assert.equal(
        fs.existsSync(path.join(memRoot, 'r37-mem-abort')),
        false,
        'writeMemoryNote must not create projDir before transaction commits',
      );
      db.exec('ROLLBACK;');
      assert.equal(fs.existsSync(path.join(memRoot, 'r37-mem-abort')), false);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r37-mem-abort'").get().n, 0);

      // Same-timestamp overwrite inside outer TX: winner content/title/tags/author must win on commit
      db.exec('BEGIN IMMEDIATE;');
      writeMemoryNote(db, {
        project: 'r37-mem-win',
        slug: 'same-ms',
        title: 'Stale Title',
        tags: ['old'],
        author: 'codex',
        content: 'stale body',
        memoryDir: memRoot,
      });
      writeMemoryNote(db, {
        project: 'r37-mem-win',
        slug: 'same-ms',
        title: 'Winner Title',
        tags: ['new'],
        author: 'claude',
        content: 'winner body',
        memoryDir: memRoot,
      });
      db.exec('COMMIT;');
      const winMd = fs.readFileSync(path.join(memRoot, 'r37-mem-win', 'same-ms.md'), 'utf8');
      assert.ok(winMd.includes('title: "Winner Title"'));
      assert.ok(winMd.includes('author: "claude"'));
      assert.ok(winMd.includes('tags: "new"'));
      assert.ok(winMd.includes('winner body'));
      assert.equal(winMd.includes('Stale Title'), false);

      // Caller SAVEPOINT rollback of overwrite must keep earlier committed content intact
      db.exec('BEGIN IMMEDIATE;');
      db.exec('SAVEPOINT caller_mem_sp;');
      writeMemoryNote(db, {
        project: 'r37-mem-win',
        slug: 'same-ms',
        title: 'Savepoint Rolled Title',
        tags: ['bad'],
        author: 'dsh',
        content: 'rolled body',
        memoryDir: memRoot,
      });
      writeMemoryNote(db, {
        project: 'r37-mem-win',
        slug: 'ghost-note',
        title: 'Ghost',
        content: 'ghost body',
        memoryDir: memRoot,
      });
      db.exec('ROLLBACK TO SAVEPOINT caller_mem_sp; RELEASE SAVEPOINT caller_mem_sp;');
      db.exec('COMMIT;');
      const stillWinMd = fs.readFileSync(path.join(memRoot, 'r37-mem-win', 'same-ms.md'), 'utf8');
      assert.ok(stillWinMd.includes('Winner Title'));
      assert.equal(stillWinMd.includes('Savepoint Rolled Title'), false);
      assert.equal(fs.existsSync(path.join(memRoot, 'r37-mem-win', 'ghost-note.md')), false);
    } finally {
      Date.prototype.toISOString = origToISOString;
    }

    // -------------------------------------------------------------------------
    // 2. R36 P2-1: checkDirClaimsFileNeedsSync detects field drift & duplicate own active tags even when dirty=0
    // -------------------------------------------------------------------------
    const p21Dir = path.join(tmp.ws, 'r37-p21');
    fs.mkdirSync(p21Dir, { recursive: true });
    const r21 = await createCollabRoom(db, {
      name: 'r37-p21',
      projectDir: p21Dir,
      workspaceRoot: tmp.ws,
      goal: 'P2-1 claims field drift detection',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const c21 = claimRoomPath(db, {
      roomId: r21.room_id,
      ownerAgent: 'codex',
      taskScope: 'scopeA',
      pathGlob: 'src/alpha.mjs',
      notes: 'authoritative note',
      ttlSeconds: 3600,
    });
    const claims21Path = path.join(origRealpathSync(p21Dir), 'CLAIMS.md');
    const cleanClaims21 = fs.readFileSync(claims21Path, 'utf8');
    assert.ok(cleanClaims21.includes('src/alpha.mjs'));
    assert.equal(db.prepare('SELECT claims_file_dirty FROM collab_rooms WHERE room_id = ?').get(r21.room_id).claims_file_dirty, 0);

    // Case 2a: Drift expiresAt/notes/pathGlob/owner while claims_file_dirty stays 0
    const driftedClaims21 = cleanClaims21
      .replace('`src/alpha.mjs`', '`src/stale.mjs`')
      .replace('`codex (scopeA)`', '`claude (other)`')
      .replace('authoritative note', 'stale drifted note');
    fs.writeFileSync(claims21Path, driftedClaims21, 'utf8');
    reconcileStaleClaimsInAllRooms(db);
    const repaired21 = fs.readFileSync(claims21Path, 'utf8');
    assert.ok(repaired21.includes('`src/alpha.mjs`'));
    assert.ok(repaired21.includes('`codex (scopeA)`'));
    assert.ok(repaired21.includes('authoritative note'));
    assert.equal(repaired21.includes('`src/stale.mjs`'), false);

    // Case 2b: Duplicate own active tag rows while claims_file_dirty = 0
    const activeLine21 = repaired21.split(/\r?\n/).find((l) => l.includes(`claim_origin:${getDbInstanceId(db)}:${c21.claim_id}`));
    assert.ok(activeLine21);
    fs.writeFileSync(claims21Path, `${repaired21}${activeLine21}\n`, 'utf8');
    reconcileStaleClaimsInAllRooms(db);
    const deduped21 = fs.readFileSync(claims21Path, 'utf8');
    const matchCount21 = deduped21.split(/\r?\n/).filter((l) => l.includes(`claim_origin:${getDbInstanceId(db)}:${c21.claim_id}`)).length;
    assert.equal(matchCount21, 1, 'duplicate active own claim row must be repaired back to 1 row');

    // -------------------------------------------------------------------------
    // 3. R36 P3-1: Single-pass same-dir index + dirty-room dir dedup across 85 unrelated claim rooms
    // -------------------------------------------------------------------------
    const sharedScaleDir = path.join(tmp.ws, 'r37-scale-shared');
    fs.mkdirSync(sharedScaleDir, { recursive: true });
    const hostScale = await createCollabRoom(db, {
      name: 'r37-scale-host',
      projectDir: sharedScaleDir,
      workspaceRoot: tmp.ws,
      goal: 'Scale host',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const sibScale = await createCollabRoom(db, {
      name: 'r37-scale-sib',
      projectDir: sharedScaleDir,
      workspaceRoot: tmp.ws,
      goal: 'Scale sibling',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db, { roomId: hostScale.room_id, ownerAgent: 'codex', pathGlob: 'src/shared-host.mjs' });
    claimRoomPath(db, { roomId: sibScale.room_id, ownerAgent: 'claude', pathGlob: 'src/shared-sib.mjs' });

    const unrelatedScaleDirs = new Set();
    for (let i = 0; i < 85; i += 1) {
      const uDir = path.join(tmp.ws, `r37-u-${i}`);
      fs.mkdirSync(uDir, { recursive: true });
      const ur = await createCollabRoom(db, {
        name: `r37-u-${i}`,
        projectDir: uDir,
        workspaceRoot: tmp.ws,
        goal: `Scale unrelated ${i}`,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      claimRoomPath(db, { roomId: ur.room_id, ownerAgent: 'codex', pathGlob: `src/u-${i}.mjs` });
      const canon = path.resolve(origRealpathSync(uDir));
      unrelatedScaleDirs.add(process.platform === 'win32' ? canon.toLowerCase() : canon);
    }

    // Mark BOTH same-dir dirty rooms dirty AND force missing check across all 85+ rooms
    db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(hostScale.room_id, sibScale.room_id);
    const sharedClaimsPath = path.join(origRealpathSync(sharedScaleDir), 'CLAIMS.md');
    let sharedClaimsRenameCount = 0;
    let collabRoomsFullScans = 0;
    const origPrepare = db.prepare.bind(db);
    const origDbOrigPrepare = db.__origPrepare;
    const countPrep = (origFn) => function countedPrepare(sql) {
      if (typeof sql === 'string' && sql.includes('SELECT room_id, room_dir FROM collab_rooms') && !sql.includes('WHERE')) {
        collabRoomsFullScans += 1;
      }
      return origFn.call(this, sql);
    };
    const perDirRealpathCounts = new Map();
    const recordRealpathHit = (p) => {
      const norm = path.resolve(String(p));
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (unrelatedScaleDirs.has(key)) {
        perDirRealpathCounts.set(key, (perDirRealpathCounts.get(key) || 0) + 1);
      }
    };
    const wrappedRealpathScale = function trackScale(p, opt) {
      recordRealpathHit(p);
      return origRealpathSync.call(fs, p, opt);
    };
    wrappedRealpathScale.native = function trackScaleNative(p, opt) {
      recordRealpathHit(p);
      return origRealpathNative.call(fs.realpathSync, p, opt);
    };
    fs.realpathSync = wrappedRealpathScale;
    fs.realpathSync.native = wrappedRealpathScale.native;
    fs.renameSync = function trackClaimsRename(fromP, toP) {
      if (path.resolve(String(toP)).toLowerCase() === path.resolve(sharedClaimsPath).toLowerCase()) {
        sharedClaimsRenameCount += 1;
      }
      return origRenameSync.call(fs, fromP, toP);
    };
    db.__origPrepare = countPrep(origDbOrigPrepare);
    try {
      reconcileStaleClaimsInAllRooms(db);
    } finally {
      db.__origPrepare = origDbOrigPrepare;
      db.prepare = origPrepare;
      fs.renameSync = origRenameSync;
      fs.realpathSync = origRealpathSync;
      fs.realpathSync.native = origRealpathNative;
    }
    assert.equal(sharedClaimsRenameCount, 1, 'same-dir dirty sibling rooms must deduplicate CLAIMS.md write to 1 rename');
    assert.ok(collabRoomsFullScans <= 4, `expected O(1) full collab_rooms index build across 85+ rooms, saw ${collabRoomsFullScans}`);
    for (const [dirKey, cnt] of perDirRealpathCounts.entries()) {
      assert.ok(cnt <= 2, `unrelated dir ${dirKey} realpathSync count must stay O(1) (<=2 across claims+logs passes), got ${cnt}`);
    }

    // Deleting sharedClaimsPath and restoring via single-room getRoomStatus must do 0 realpathSync calls on 85 unrelated dirs
    fs.unlinkSync(sharedClaimsPath);
    const singleRoomUnrelatedHits = [];
    const trackSingle = (p) => {
      const norm = path.resolve(String(p));
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (unrelatedScaleDirs.has(key)) singleRoomUnrelatedHits.push(norm);
    };
    fs.realpathSync = function wrappedSingle(p, opt) {
      trackSingle(p);
      return origRealpathSync.call(fs, p, opt);
    };
    fs.realpathSync.native = function wrappedSingleNative(p, opt) {
      trackSingle(p);
      return origRealpathNative.call(fs.realpathSync, p, opt);
    };
    try {
      getRoomStatus(db, hostScale.room_id);
      assert.ok(fs.readFileSync(sharedClaimsPath, 'utf8').includes('src/shared-host.mjs'));
    } finally {
      fs.realpathSync = origRealpathSync;
      fs.realpathSync.native = origRealpathNative;
    }
    assert.deepEqual(singleRoomUnrelatedHits, [], 'single-room getRoomStatus must perform 0 realpathSync calls on 85 unrelated dirs');

    // -------------------------------------------------------------------------
    // 4. R36 P2-7: Reconcile preserves unterminated partial EOF bytes verbatim & bounds baseline at last \n
    // -------------------------------------------------------------------------
    const p27Dir = path.join(tmp.ws, 'r37-p27');
    fs.mkdirSync(p27Dir, { recursive: true });
    const r27 = await createCollabRoom(db, {
      name: 'r37-p27',
      projectDir: p27Dir,
      workspaceRoot: tmp.ws,
      goal: 'P2-7 unterminated tail',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db, { roomId: r27.room_id, actor: 'codex', kind: 'handoff', message: 'row one complete' });
    const log27Path = path.join(origRealpathSync(p27Dir), 'ROOM-LOG.md');
    const partialTailBuf = Buffer.from('- `2026-11-30T00:00:01.000Z` [ext-agent] (note) 半截中文未换行', 'utf8');
    fs.appendFileSync(log27Path, partialTailBuf);
    // Insert a 2nd DB row directly while forcing reconcile path
    db.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES (?, ?, ?, ?, ?, 0, 0)')
      .run(r27.room_id, 'claude', 'decision', 'row two reconciled', '2026-11-30T00:00:02.000Z');
    db.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r27.room_id);
    getRoomStatus(db, r27.room_id);

    const bufAfterReconcile = fs.readFileSync(log27Path);
    assert.ok(bufAfterReconcile.length > partialTailBuf.length);
    assert.equal(
      bufAfterReconcile.subarray(bufAfterReconcile.length - partialTailBuf.length).equals(partialTailBuf),
      true,
      'unterminated trailing bytes must be preserved byte-for-byte without synthesized newline',
    );
    assert.notEqual(bufAfterReconcile[bufAfterReconcile.length - 1], 0x0a);
    const prefixEnd27 = bufAfterReconcile.length - partialTailBuf.length;
    assert.equal(bufAfterReconcile[prefixEnd27 - 1], 0x0a, 'reconciled prefix right before partial tail must end with \\n');
    const roomRow27 = db.prepare('SELECT room_log_last_size FROM collab_rooms WHERE room_id = ?').get(r27.room_id);
    assert.equal(Number(roomRow27.room_log_last_size), prefixEnd27, 'room_log_last_size must stop at last complete \\n before partial tail');
    const anchor27 = JSON.parse(db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${r27.room_id}`).value);
    assert.equal(anchor27.size, prefixEnd27);
    const prefixText27 = bufAfterReconcile.subarray(0, prefixEnd27).toString('utf8');
    assert.ok(prefixText27.includes('row one complete'));
    assert.ok(prefixText27.includes('row two reconciled'));

    // Concurrent external writer now finishes that trailing line with newline; subsequent appendRoomLog succeeds cleanly
    fs.appendFileSync(log27Path, Buffer.from('完成\n', 'utf8'));
    appendRoomLog(db, { roomId: r27.room_id, actor: 'codex', kind: 'handoff', message: 'row three after external line completed' });
    const finalText27 = fs.readFileSync(log27Path, 'utf8');
    assert.ok(finalText27.includes('半截中文未换行完成'));
    assert.ok(finalText27.includes('row three after external line completed'));

    // -------------------------------------------------------------------------
    // 5. R36 P2-2 & P2-3: flushPendingOrphanDirCleanups offline retry + partial row isolation + atomic multi-sibling handoff
    // -------------------------------------------------------------------------
    const priorDirA = path.join(tmp.ws, 'r37-orph-prior');
    const movedDirA = path.join(tmp.ws, 'r37-orph-moved');
    fs.mkdirSync(priorDirA, { recursive: true });
    fs.mkdirSync(movedDirA, { recursive: true });
    const rOrph = await createCollabRoom(db, {
      name: 'r37-orph-prior',
      projectDir: priorDirA,
      workspaceRoot: tmp.ws,
      goal: 'Orphan offline retry',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(db, { roomId: rOrph.room_id, actor: 'codex', kind: 'note', message: 'orphan log entry' });
    claimRoomPath(db, { roomId: rOrph.room_id, ownerAgent: 'codex', pathGlob: 'src/orph.mjs' });

    // Create a second independent orphan room whose priorDir remains online for per-row isolation test
    const priorIsoDir = path.join(tmp.ws, 'r37-orph-iso');
    const movedIsoDir = path.join(tmp.ws, 'r37-orph-iso2');
    fs.mkdirSync(priorIsoDir, { recursive: true });
    fs.mkdirSync(movedIsoDir, { recursive: true });
    const rIso = await createCollabRoom(db, {
      name: 'r37-orph-iso',
      projectDir: priorIsoDir,
      workspaceRoot: tmp.ws,
      goal: 'Row isolation peer',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    claimRoomPath(db, { roomId: rIso.room_id, ownerAgent: 'claude', pathGlob: 'src/iso.mjs' });

    // Move both rooms inside an outer TX, then simulate offline/EACCES on priorDirA before COMMIT flushes cleanups
    const priorRealA = origRealpathSync(priorDirA);
    const priorRealIso = origRealpathSync(priorIsoDir);
    db.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db, {
      name: 'r37-orph-prior',
      projectDir: movedDirA,
      workspaceRoot: tmp.ws,
      goal: 'Orphan offline retry moved',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    await createCollabRoom(db, {
      name: 'r37-orph-iso',
      projectDir: movedIsoDir,
      workspaceRoot: tmp.ws,
      goal: 'Row isolation moved',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    fs.lstatSync = function blockPriorA(p, opt) {
      if (path.resolve(String(p)).toLowerCase() === priorRealA.toLowerCase()) {
        throw Object.assign(new Error('EACCES: simulated offline priorDir'), { code: 'EACCES' });
      }
      return origLstatSync.call(fs, p, opt);
    };
    try {
      db.exec('COMMIT;');
      // Offline priorDirA pending row must survive AND online rIso cleanup must still succeed
      const pendingKeyPrefixA = `room_orphan_cleanup:${rOrph.room_id}:`;
      const pendingKeyPrefixIso = `room_orphan_cleanup:${rIso.room_id}:`;
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?').get(`${pendingKeyPrefixA}%`).n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?').get(`${pendingKeyPrefixIso}%`).n, 0);
      assert.equal(fs.readFileSync(path.join(priorRealIso, 'CLAIMS.md'), 'utf8').includes('src/iso.mjs'), false);
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
      fs.lstatSync = origLstatSync;
    }

    // Now test logPath EACCES inside priorRealA while claimsPath succeeds: claims cleaned, log stays pending
    const priorLogA = path.join(priorRealA, 'ROOM-LOG.md');
    fs.lstatSync = function blockPriorLog(p, opt) {
      if (path.resolve(String(p)).toLowerCase() === path.resolve(priorLogA).toLowerCase()) {
        throw Object.assign(new Error('EACCES: log locked'), { code: 'EACCES' });
      }
      return origLstatSync.call(fs, p, opt);
    };
    try {
      reconcileStaleClaimsInAllRooms(db);
      assert.equal(fs.readFileSync(path.join(priorRealA, 'CLAIMS.md'), 'utf8').includes('src/orph.mjs'), false);
      const partialRow = db.prepare('SELECT value FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${rOrph.room_id}:%`);
      assert.ok(partialRow);
      const parsedPartial = JSON.parse(partialRow.value);
      assert.equal(parsedPartial.log_pending, true);
      assert.equal(parsedPartial.claims_pending, false);
    } finally {
      fs.lstatSync = origLstatSync;
    }

    // Prior dir back online with an unterminated trailing byte suffix: earlier complete lines archive & tail stays verbatim,
    // while R37 P2-2 keeps log_pending=true until the partial trailing line terminates with \n
    const orphanUnterminatedTail = Buffer.from('- `2026-11-30T00:05:00Z` [ext] (note) 半截未换行的尾部', 'utf8');
    fs.appendFileSync(priorLogA, orphanUnterminatedTail);
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${rOrph.room_id}:%`).n, 1);
    const archivedLogBuf = fs.readFileSync(priorLogA);
    assert.ok(archivedLogBuf.toString('utf8').includes('room_log_archived:'));
    assert.equal(archivedLogBuf.subarray(archivedLogBuf.length - orphanUnterminatedTail.length).equals(orphanUnterminatedTail), true);
    assert.notEqual(archivedLogBuf[archivedLogBuf.length - 1], 0x0a);
    // Completing the trailing line with \n allows the next reconcile pass to retire log_pending cleanly
    fs.appendFileSync(priorLogA, Buffer.from('\n', 'utf8'));
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${rOrph.room_id}:%`).n, 0);

    // R36 P2-3: Atomic multi-sibling handoff + single-pass cleanup convergence
    const sibShareDir = path.join(tmp.ws, 'r37-sib-share');
    const sibMovedDst = path.join(tmp.ws, 'r37-sib-moved-dst');
    fs.mkdirSync(sibShareDir, { recursive: true });
    fs.mkdirSync(sibMovedDst, { recursive: true });
    const rSibMoved = await createCollabRoom(db, {
      name: 'r37-sib-moved',
      projectDir: sibShareDir,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const movedRealSibDir = origRealpathSync(sibShareDir);
    const sibLegacyClaimsPath = path.join(movedRealSibDir, 'CLAIMS.md');
    fs.writeFileSync(
      sibLegacyClaimsPath,
      [
        '# Active File & Zone Claims — r37-sib-moved',
        '',
        '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |',
        '|---|---|---|---|---|',
        '| `src/sib-leg.mjs` | `codex` | 2027-01-01T00:00:00Z | active | note |',
        '',
      ].join('\n'),
      'utf8',
    );
    // Queue orphan cleanup by moving rSibMoved inside outer TX, then simulate offline ENOENT during COMMIT flush
    db.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db, {
      name: 'r37-sib-moved',
      projectDir: sibMovedDst,
      workspaceRoot: tmp.ws,
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    fs.lstatSync = function deferCleanup(p, opt) {
      if (path.resolve(String(p)).toLowerCase() === movedRealSibDir.toLowerCase()) {
        throw Object.assign(new Error('ENOENT: offline during commit flush'), { code: 'ENOENT' });
      }
      return origLstatSync.call(fs, p, opt);
    };
    try {
      db.exec('COMMIT;');
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
      fs.lstatSync = origLstatSync;
    }
    // Register two sibling rooms directly in SQLite so they share sibShareDir before cleanup runs
    const nowIsoSib = '2026-11-30T01:00:00.000Z';
    db.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, room_log_last_size, room_log_reconcile_needed, claims_file_dirty, created_at, updated_at)
      VALUES (?, ?, ?, '', '["codex"]', 123, 0, 0, ?, ?), (?, ?, ?, '', '["claude"]', 456, 0, 0, ?, ?)
    `).run('room_r37-sib-1', 'r37-sib-1', movedRealSibDir, nowIsoSib, nowIsoSib, 'room_r37-sib-2', 'r37-sib-2', movedRealSibDir, nowIsoSib, nowIsoSib);
    // Ensure pending orphan cleanup key exists cleanly
    const sibKey = `room_orphan_cleanup:${rSibMoved.room_id}:${createHash('sha256').update(process.platform === 'win32' ? path.resolve(movedRealSibDir).toLowerCase() : path.resolve(movedRealSibDir), 'utf8').digest('hex').slice(0, 16)}`;
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      sibKey,
      JSON.stringify({
        room_id: rSibMoved.room_id,
        prior_dir: movedRealSibDir,
        prior_canon: process.platform === 'win32' ? path.resolve(movedRealSibDir).toLowerCase() : path.resolve(movedRealSibDir),
        log_pending: true,
        claims_pending: true,
        legacy_sigs: ['src/sib-leg.mjs\x00codex\x002027-01-01T00:00:00Z\x00note'],
        created_at: nowIsoSib,
      }),
      nowIsoSib,
    );

    // Inject failure right on DELETE FROM hub_meta to prove BEGIN IMMEDIATE rolls back ALL sibling updates + moved sigs
    db.exec(`
      CREATE TRIGGER tmp_abort_orphan_del BEFORE DELETE ON hub_meta
      WHEN OLD.key = '${sibKey}'
      BEGIN
        SELECT RAISE(ABORT, 'inject handoff abort');
      END;
    `);
    try {
      reconcileStaleClaimsInAllRooms(db);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key = ?').get(sibKey).n, 1);
      const s1Fail = db.prepare('SELECT room_log_reconcile_needed, claims_file_dirty, room_log_last_size FROM collab_rooms WHERE room_id = ?').get('room_r37-sib-1');
      const s2Fail = db.prepare('SELECT room_log_reconcile_needed, claims_file_dirty, room_log_last_size FROM collab_rooms WHERE room_id = ?').get('room_r37-sib-2');
      assert.equal(s1Fail.claims_file_dirty, 0);
      assert.equal(s1Fail.room_log_reconcile_needed, 0);
      assert.equal(s1Fail.room_log_last_size, 123);
      assert.equal(s2Fail.claims_file_dirty, 0);
      assert.equal(s2Fail.room_log_reconcile_needed, 0);
      assert.equal(s2Fail.room_log_last_size, 456);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_dir_moved_legacy_sig:%'").get().n, 0);
      assert.ok(fs.readFileSync(sibLegacyClaimsPath, 'utf8').includes('src/sib-leg.mjs'));
    } finally {
      db.exec('DROP TRIGGER IF EXISTS tmp_abort_orphan_del;');
    }
    // Without fault: single-pass reconcile hands off atomically, strips moved legacy sig from CLAIMS.md, and clears both siblings
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key = ?').get(sibKey).n, 0);
    assert.equal(fs.readFileSync(sibLegacyClaimsPath, 'utf8').includes('src/sib-leg.mjs'), false);
    const s1Done = db.prepare('SELECT room_log_reconcile_needed, claims_file_dirty, room_log_last_size FROM collab_rooms WHERE room_id = ?').get('room_r37-sib-1');
    const s2Done = db.prepare('SELECT room_log_reconcile_needed, claims_file_dirty, room_log_last_size FROM collab_rooms WHERE room_id = ?').get('room_r37-sib-2');
    assert.equal(s1Done.claims_file_dirty, 0);
    assert.equal(s1Done.room_log_reconcile_needed, 0);
    assert.notEqual(s1Done.room_log_last_size, 123);
    assert.equal(s2Done.claims_file_dirty, 0);
    assert.equal(s2Done.room_log_reconcile_needed, 0);
    assert.notEqual(s2Done.room_log_last_size, 456);

    // -------------------------------------------------------------------------
    // 6. R36 P2-4 & P2-5: createCollabRoom outer-TX SAVEPOINT + createOpToken + zero pre-commit dir + committed-row charter
    // -------------------------------------------------------------------------
    const p24FailDir = path.join(tmp.ws, 'r37-p24-fail');
    db.exec(`
      CREATE TRIGGER tmp_abort_room_mem BEFORE INSERT ON memory_notes
      WHEN NEW.project = 'r37-p24-fail'
      BEGIN
        SELECT RAISE(ABORT, 'inject room memory_notes fail');
      END;
    `);
    try {
      db.exec('BEGIN IMMEDIATE;');
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r37-p24-fail',
          workspaceRoot: tmp.ws,
          goal: 'Must fully roll back inside outer TX',
          agents: ['codex'],
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: true,
        }),
        /inject room memory_notes fail/,
      );
      db.exec('COMMIT;');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r37-p24-fail'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r37-p24-fail'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r37-p24-fail'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_canon_dir:room_r37-p24-fail%' OR key LIKE 'room_create_token:room_r37-p24-fail%'").get().n, 0);
      assert.equal(fs.existsSync(p24FailDir), false, 'aborted/failed createCollabRoom must not pre-create target room dir');
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
      db.exec('DROP TRIGGER IF EXISTS tmp_abort_room_mem;');
    }

    // P2-5a: Caller savepoint rollback of create #1 followed by create #2 (same room name & dir) writes committed goal & agents
    const p25SpDir = path.join(tmp.ws, 'r37-p25-sp');
    fs.mkdirSync(p25SpDir, { recursive: true });
    db.exec('BEGIN IMMEDIATE;');
    db.exec('SAVEPOINT sp_p25;');
    await createCollabRoom(db, {
      name: 'r37-p25-sp',
      projectDir: p25SpDir,
      workspaceRoot: tmp.ws,
      goal: 'Rolled Back Pre-Savepoint Goal',
      agents: ['dsh'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    db.exec('ROLLBACK TO SAVEPOINT sp_p25; RELEASE SAVEPOINT sp_p25;');
    await createCollabRoom(db, {
      name: 'r37-p25-sp',
      projectDir: p25SpDir,
      workspaceRoot: tmp.ws,
      goal: 'Committed Winner Goal',
      agents: ['claude'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    db.exec('COMMIT;');
    const charterSp = fs.readFileSync(path.join(p25SpDir, 'COLLAB-ROOM.md'), 'utf8');
    assert.ok(charterSp.includes('Committed Winner Goal'));
    assert.ok(charterSp.includes('`claude`'));
    assert.equal(charterSp.includes('Rolled Back Pre-Savepoint Goal'), false);

    // P2-5b: Two non-rolled-back createCollabRoom calls for same room inside single outer TX -> token guard skips #1, #2 wins
    const p25OverDir = path.join(tmp.ws, 'r37-p25-over');
    fs.mkdirSync(p25OverDir, { recursive: true });
    db.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db, {
      name: 'r37-p25-over',
      projectDir: p25OverDir,
      workspaceRoot: tmp.ws,
      goal: 'Superseded First Goal',
      agents: ['codex'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    await createCollabRoom(db, {
      name: 'r37-p25-over',
      projectDir: p25OverDir,
      workspaceRoot: tmp.ws,
      goal: 'Latest Committed Second Goal',
      agents: ['muse'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    db.exec('COMMIT;');
    const charterOver = fs.readFileSync(path.join(p25OverDir, 'COLLAB-ROOM.md'), 'utf8');
    assert.ok(charterOver.includes('Latest Committed Second Goal'));
    assert.ok(charterOver.includes('`muse`'));
    assert.equal(charterOver.includes('Superseded First Goal'), false);

    db.close();
    openHubDbs.length = 0;
  } finally {
    Date.prototype.toISOString = origToISOString;
    fs.lstatSync = origLstatSync;
    fs.realpathSync = origRealpathSync;
    fs.realpathSync.native = origRealpathNative;
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 37/38 Adversarial Remediations (5 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r38-');
  const openHubDbs = [];
  const origMkdirSync = fs.mkdirSync;
  const origRenameSync = fs.renameSync;
  const memProjectsToClean = [
    'r38-p22-src', 'r38-p23-stand', 'r38-p24-ext', 'r38-p25-status', 'r38-p25-reconcile',
    'r38-dv-a', 'r38-dv-b', 'r38-dv-sib',
  ];
  for (let i = 0; i < 80; i += 1) memProjectsToClean.push(`r38-d-${i}`);

  try {
    const db = openHubDb(tmp.dbPath);
    openHubDbs.push(db);

    // -------------------------------------------------------------------------
    // 1. R37 P2-1: Cross-connection writeMemoryNote Markdown export serialization + parity
    // -------------------------------------------------------------------------
    const dbB = openHubDb(tmp.dbPath);
    openHubDbs.push(dbB);
    const memDir38 = path.join(tmp.root, 'r38-mem');

    // Deterministic interleaved reproduction: Conn A commits first revision in outer TX,
    // pauses just before its export callback enters BEGIN IMMEDIATE while Conn B commits second revision;
    // Conn A must NOT overwrite second revision's Markdown.
    let unsubEarly = null;
    unsubEarly = onDbTransactionSettled(db, () => {
      if (unsubEarly) {
        try { unsubEarly(); } catch {}
        unsubEarly = null;
      }
      writeMemoryNote(dbB, {
        project: 'r38-p21',
        slug: 'shared-note',
        title: 'Second Title',
        tags: ['v2'],
        author: 'claude',
        content: 'second revision',
        memoryDir: memDir38,
      });
    });
    db.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(db, {
      project: 'r38-p21',
      slug: 'shared-note',
      title: 'First Title',
      tags: ['v1'],
      author: 'codex',
      content: 'first revision',
      memoryDir: memDir38,
    });
    db.exec('COMMIT;');
    const sharedMdPath = path.join(memDir38, 'r38-p21', 'shared-note.md');
    const finalMd38 = fs.readFileSync(sharedMdPath, 'utf8');
    const finalRow38 = db.prepare("SELECT title, content, author FROM memory_notes WHERE project = 'r38-p21' AND slug = 'shared-note'").get();
    assert.equal(finalRow38.content, 'second revision');
    assert.ok(finalMd38.includes('second revision'), 'Markdown must reflect second revision');
    assert.ok(finalMd38.includes('Second Title'));
    assert.equal(finalMd38.includes('first revision'), false, 'stale export from Conn A must not overwrite second revision');

    // Real multi-thread OS concurrency stress via Worker: final Markdown on disk MUST match final SQLite row
    const dbUrl = pathToFileURL(path.resolve('src/db.mjs')).href;
    const memUrl = pathToFileURL(path.resolve('src/memory.mjs')).href;
    const workerDone = new Promise((resolve, reject) => {
      const w = new Worker(
        `
          import { workerData } from 'node:worker_threads';
          import { openHubDb } from ${JSON.stringify(dbUrl)};
          import { writeMemoryNote } from ${JSON.stringify(memUrl)};
          const wdb = openHubDb(workerData.dbPath);
          try {
            for (let i = 0; i < 8; i += 1) {
              writeMemoryNote(wdb, {
                project: 'r38-race',
                slug: 'concurrent-note',
                title: 'Worker Rev ' + i,
                author: 'codex',
                content: 'worker-rev-' + i,
                memoryDir: workerData.memDir,
              });
            }
          } finally {
            wdb.close();
          }
        `,
        { eval: true, workerData: { dbPath: tmp.dbPath, memDir: memDir38 } },
      );
      w.once('error', reject);
      w.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker exited with ${code}`))));
    });
    for (let i = 0; i < 8; i += 1) {
      writeMemoryNote(db, {
        project: 'r38-race',
        slug: 'concurrent-note',
        title: `Main Rev ${i}`,
        author: 'claude',
        content: `main-rev-${i}`,
        memoryDir: memDir38,
      });
    }
    await workerDone;
    const raceRow = db.prepare("SELECT title, content, author FROM memory_notes WHERE project = 'r38-race' AND slug = 'concurrent-note'").get();
    const raceMd = fs.readFileSync(path.join(memDir38, 'r38-race', 'concurrent-note.md'), 'utf8');
    assert.ok(raceMd.includes(raceRow.content), `exported Markdown (${raceMd}) must match final SQLite content (${raceRow.content})`);
    assert.ok(raceMd.includes(JSON.stringify(raceRow.title)));
    dbB.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R37 P2-2: 7-byte short unterminated own tag at EOF on move keeps log_pending=true until completed
    // -------------------------------------------------------------------------
    const p22PriorDir = path.join(tmp.ws, 'r38-p22-prior');
    const p22NewDir = path.join(tmp.ws, 'r38-p22-new');
    fs.mkdirSync(p22PriorDir, { recursive: true });
    fs.mkdirSync(p22NewDir, { recursive: true });
    const r22 = await createCollabRoom(db, {
      name: 'r38-p22-src',
      projectDir: p22PriorDir,
      workspaceRoot: tmp.ws,
      goal: 'R37 P2-2 partial tail pending retain',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const l22First = appendRoomLog(db, { roomId: r22.room_id, actor: 'codex', kind: 'note', message: 'complete first line' });
    const l22Second = appendRoomLog(db, { roomId: r22.room_id, actor: 'claude', kind: 'handoff', message: 'truncated second line' });
    const p22LogPath = path.join(fs.realpathSync(p22PriorDir), 'ROOM-LOG.md');
    const fullLogText22 = fs.readFileSync(p22LogPath, 'utf8');
    const myDbId22 = getDbInstanceId(db);
    const secondTagLine = fullLogText22.split(/\r?\n/).find((l) => l.includes(`<!-- room_log_id:${myDbId22}:${l22Second.id} -->`));
    assert.ok(secondTagLine);
    const linesWithoutLast = fullLogText22.replace(/\r?\n$/, '').split(/\r?\n/).slice(0, -1);
    const cutPoint = secondTagLine.length - 7;
    const partialPrefix7 = secondTagLine.slice(0, cutPoint);
    const missingSuffix7 = secondTagLine.slice(cutPoint);
    fs.writeFileSync(p22LogPath, `${linesWithoutLast.join('\n')}\n${partialPrefix7}`, 'utf8');

    // Move room out of p22PriorDir -> complete line1 archived, 7-byte-short line2 kept verbatim, log_pending stays true!
    await createCollabRoom(db, {
      name: 'r38-p22-src',
      projectDir: p22NewDir,
      workspaceRoot: tmp.ws,
      goal: 'Moved cleanly',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const pending22 = db.prepare('SELECT value FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${r22.room_id}:%`);
    assert.ok(pending22, 'pending orphan cleanup must NOT be deleted while unterminated trailing bytes remain');
    assert.equal(JSON.parse(pending22.value).log_pending, true);
    const afterMovePriorBuf = fs.readFileSync(p22LogPath);
    assert.ok(afterMovePriorBuf.toString('utf8').includes(`room_log_archived:${myDbId22}:${l22First.id}`));
    assert.equal(afterMovePriorBuf.subarray(afterMovePriorBuf.length - Buffer.byteLength(partialPrefix7, 'utf8')).toString('utf8'), partialPrefix7);
    assert.notEqual(afterMovePriorBuf[afterMovePriorBuf.length - 1], 0x0a);

    // Finish writing the last 7 bytes + \n, then run reconcile -> tag #2 is archived and pending count drops to 0
    fs.appendFileSync(p22LogPath, `${missingSuffix7}\n`, 'utf8');
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${r22.room_id}:%`).n, 0);
    const finishedPriorText = fs.readFileSync(p22LogPath, 'utf8');
    assert.ok(finishedPriorText.includes(`room_log_archived:${myDbId22}:${l22Second.id}`));
    assert.equal(finishedPriorText.includes(`room_log_id:${myDbId22}:${l22Second.id}`), false);

    // -------------------------------------------------------------------------
    // 3. R37 P2-3: Standalone createCollabRoom commits collab_rooms/room_log/registerAgent/memory_notes/events atomically
    // -------------------------------------------------------------------------
    const p23Dir = path.join(tmp.ws, 'r38-p23-stand');
    db.exec(`
      CREATE TRIGGER tmp_abort_standalone_mem BEFORE INSERT ON memory_notes
      WHEN NEW.project = 'r38-p23-stand'
      BEGIN
        SELECT RAISE(ABORT, 'inject standalone memory fail');
      END;
    `);
    try {
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r38-p23-stand',
          workspaceRoot: tmp.ws,
          goal: 'Standalone atomic abort',
          agents: ['codex'],
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: true,
        }),
        /inject standalone memory fail/,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS tmp_abort_standalone_mem;');
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r38-p23-stand'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r38-p23-stand'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r38-p23-stand'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.created' AND payload_json LIKE '%r38-p23-stand%'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_%:room_r38-p23-stand%'").get().n, 0);
    assert.equal(fs.existsSync(p23Dir), false);

    // -------------------------------------------------------------------------
    // 4. R37 P2-4: Outer TX rollback never rmdirSyncs an empty dir created by another caller mid-TX
    // -------------------------------------------------------------------------
    const p24ExtDir = path.join(tmp.ws, 'r38-p24-ext');
    assert.equal(fs.existsSync(p24ExtDir), false);
    db.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db, {
      name: 'r38-p24-ext',
      workspaceRoot: tmp.ws,
      goal: 'External dir safety on rollback',
      agents: ['codex'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(fs.existsSync(p24ExtDir), false);
    fs.mkdirSync(p24ExtDir);
    db.exec('ROLLBACK;');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r38-p24-ext'").get().n, 0);
    assert.equal(fs.existsSync(p24ExtDir), true, 'rollback must NEVER delete an empty directory created externally');

    // -------------------------------------------------------------------------
    // 5. R37 P2-5: Durable room_pending_scaffold outbox recovers across DB reopen after transient EBUSY
    // -------------------------------------------------------------------------
    const p25StatusDir = path.join(tmp.ws, 'r38-p25-status');
    const p25RecDir = path.join(tmp.ws, 'r38-p25-reconcile');
    db.exec('BEGIN IMMEDIATE;');
    const r25A = await createCollabRoom(db, {
      name: 'r38-p25-status',
      workspaceRoot: tmp.ws,
      goal: 'Recover via getRoomStatus',
      agents: ['codex'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const r25B = await createCollabRoom(db, {
      name: 'r38-p25-reconcile',
      workspaceRoot: tmp.ws,
      goal: 'Recover via reconcileStaleClaimsInAllRooms',
      agents: ['claude'],
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    fs.mkdirSync = function transientEbusy(p, opts) {
      const low = path.resolve(String(p)).toLowerCase();
      if (low === path.resolve(p25StatusDir).toLowerCase() || low === path.resolve(p25RecDir).toLowerCase()) {
        throw Object.assign(new Error('EBUSY: simulated transient lock'), { code: 'EBUSY' });
      }
      return origMkdirSync.call(fs, p, opts);
    };
    try {
      db.exec('COMMIT;');
    } finally {
      fs.mkdirSync = origMkdirSync;
    }
    assert.equal(fs.existsSync(p25StatusDir), false);
    assert.equal(fs.existsSync(p25RecDir), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_pending_scaffold:room_r38-p25-%'").get().n, 2);

    // Close DB completely and reopen
    db.close();
    openHubDbs.length = 0;
    const dbReopen = openHubDb(tmp.dbPath);
    openHubDbs.push(dbReopen);

    getRoomStatus(dbReopen, r25A.room_id);
    assert.ok(fs.readFileSync(path.join(p25StatusDir, 'COLLAB-ROOM.md'), 'utf8').includes('Recover via getRoomStatus'));
    assert.ok(fs.existsSync(path.join(p25StatusDir, 'CLAIMS.md')));
    assert.ok(fs.existsSync(path.join(p25StatusDir, 'ROOM-LOG.md')));
    assert.ok(fs.existsSync(path.join(p25StatusDir, 'inbox')));
    assert.equal(dbReopen.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${r25A.room_id}`).n, 0);
    assert.equal(dbReopen.prepare('SELECT COUNT(*) AS n FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${r25B.room_id}`).n, 1);

    reconcileStaleClaimsInAllRooms(dbReopen);
    assert.ok(fs.readFileSync(path.join(p25RecDir, 'COLLAB-ROOM.md'), 'utf8').includes('Recover via reconcileStaleClaimsInAllRooms'));
    assert.ok(fs.existsSync(path.join(p25RecDir, 'CLAIMS.md')));
    assert.ok(fs.existsSync(path.join(p25RecDir, 'ROOM-LOG.md')));
    assert.equal(dbReopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_pending_scaffold:room_r38-p25-%'").get().n, 0);

    // -------------------------------------------------------------------------
    // 6. R37 P3-1: 80 dirty active-claim dirs reuse shared sameDirIndex (O(1) scans) & refresh via PRAGMA data_version
    // -------------------------------------------------------------------------
    const dirtyRoomIds80 = [];
    for (let i = 0; i < 80; i += 1) {
      const dDir = path.join(tmp.ws, `r38-d-${i}`);
      fs.mkdirSync(dDir, { recursive: true });
      const rd = await createCollabRoom(dbReopen, {
        name: `r38-d-${i}`,
        projectDir: dDir,
        workspaceRoot: tmp.ws,
        goal: `Dirty batch room ${i}`,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      claimRoomPath(dbReopen, { roomId: rd.room_id, ownerAgent: 'codex', pathGlob: `src/d-${i}.mjs` });
      dirtyRoomIds80.push(rd.room_id);
    }
    const ph80 = dirtyRoomIds80.map(() => '?').join(', ');
    dbReopen.prepare(`UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (${ph80})`).run(...dirtyRoomIds80);

    let fullRoomScans38 = 0;
    let canonRangeScans38 = 0;
    const origPrepReopen = dbReopen.__origPrepare;
    dbReopen.__origPrepare = function countGlobalScans(sql) {
      if (typeof sql === 'string') {
        if (sql.includes('SELECT room_id, room_dir FROM collab_rooms') && !sql.includes('WHERE')) fullRoomScans38 += 1;
        if (sql.includes("key >= 'room_canon_dir:' AND key < 'room_canon_dir;'")) canonRangeScans38 += 1;
      }
      return origPrepReopen.call(this, sql);
    };
    try {
      reconcileStaleClaimsInAllRooms(dbReopen);
    } finally {
      dbReopen.__origPrepare = origPrepReopen;
    }
    assert.ok(fullRoomScans38 <= 2, `expected <=2 full collab_rooms scans for 80 dirty dirs, got ${fullRoomScans38}`);
    assert.ok(canonRangeScans38 <= 2, `expected <=2 canon_dir range scans for 80 dirty dirs, got ${canonRangeScans38}`);
    assert.equal(dbReopen.prepare(`SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN (${ph80}) AND claims_file_dirty = 1`).get(...dirtyRoomIds80).n, 0);

    // Cross-connection mid-sweep data_version invalidation test
    const dvDirA = path.join(tmp.ws, 'r38-dv-a');
    const dvDirB = path.join(tmp.ws, 'r38-dv-b');
    fs.mkdirSync(dvDirA, { recursive: true });
    fs.mkdirSync(dvDirB, { recursive: true });
    const dvA = await createCollabRoom(dbReopen, { name: 'r38-dv-a', projectDir: dvDirA, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    const dvB = await createCollabRoom(dbReopen, { name: 'r38-dv-b', projectDir: dvDirB, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    claimRoomPath(dbReopen, { roomId: dvA.room_id, ownerAgent: 'codex', pathGlob: 'src/dva.mjs' });
    claimRoomPath(dbReopen, { roomId: dvB.room_id, ownerAgent: 'claude', pathGlob: 'src/dvb.mjs' });
    dbReopen.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(dvA.room_id, dvB.room_id);

    const dbConn2 = openHubDb(tmp.dbPath);
    openHubDbs.push(dbConn2);
    const dvRealB = fs.realpathSync(dvDirB);
    const origRealpathDv = fs.realpathSync;
    let injectedSibDuringSweep = false;
    fs.realpathSync = function injectBetweenDirtyRooms(p, opt) {
      const resPath = origRealpathDv.call(fs, p, opt);
      if (!injectedSibDuringSweep && !dbReopen.isTransaction && path.resolve(String(p)).toLowerCase() === path.resolve(dvDirB).toLowerCase()) {
        injectedSibDuringSweep = true;
        const nowDv = '2026-11-30T02:00:00.000Z';
        dbConn2.exec('BEGIN IMMEDIATE;');
        dbConn2.prepare(`
          INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
          VALUES (?, ?, ?, '', '["dsh"]', 1, ?, ?)
        `).run('room_r38-dv-sib', 'r38-dv-sib', dvRealB, nowDv, nowDv);
        dbConn2.prepare(`
          INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, '', ?, 'active', 'mid-sweep sib', ?, ?)
        `).run('clm_dv_sib', 'room_r38-dv-sib', 'src/dv-sib.mjs', 'dsh', '2027-01-01T00:00:00Z', nowDv, nowDv);
        dbConn2.exec('COMMIT;');
      }
      return resPath;
    };
    try {
      reconcileStaleClaimsInAllRooms(dbReopen);
    } finally {
      fs.realpathSync = origRealpathDv;
    }
    assert.equal(injectedSibDuringSweep, true);
    const dvBClaimsText = fs.readFileSync(path.join(dvRealB, 'CLAIMS.md'), 'utf8');
    assert.ok(dvBClaimsText.includes('src/dvb.mjs'));
    assert.ok(dvBClaimsText.includes('src/dv-sib.mjs'), 'refreshIfStale must detect PRAGMA data_version change and render new sibling claim');
    assert.equal(dbReopen.prepare("SELECT claims_file_dirty FROM collab_rooms WHERE room_id = 'room_r38-dv-sib'").get().claims_file_dirty, 0);

    dbConn2.close();
    openHubDbs.pop();
    dbReopen.close();
    openHubDbs.length = 0;
  } finally {
    fs.mkdirSync = origMkdirSync;
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 38/39 Adversarial Remediations (3 P2 + 3 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r39-');
  const openHubDbs = [];
  const origWriteFileSync = fs.writeFileSync;
  const memProjectsToClean = [
    'r39-p22-enospc',
    'r39-p22-custom',
    'r39-p22-claims',
    'r39-p23-race',
    'r39-p32',
    'r39-p32-bullet',
    'r39-p32-partial',
    'r39-p33-git',
    'r39-p33-hook',
    'r39-dv-a',
    'r39-dv-b',
  ];
  for (let i = 0; i < 80; i += 1) memProjectsToClean.push(`r39-d-${i}`);

  let busListener = null;
  try {
    // -------------------------------------------------------------------------
    // 1. R38 P2-1: Unrelated write-lock contention between commit & export recovers on reopen AND listMemoryNotes
    // -------------------------------------------------------------------------
    const db = openHubDb(tmp.dbPath);
    openHubDbs.push(db);
    const dbLock = openHubDb(tmp.dbPath);
    openHubDbs.push(dbLock);
    const memDir39 = path.join(tmp.root, 'memory-r39');

    writeMemoryNote(db, {
      project: 'r39-p21',
      slug: 'lock-note',
      title: 'Old Title',
      author: 'codex',
      content: 'old-version',
      memoryDir: memDir39,
    });
    const lockNotePath = path.join(memDir39, 'r39-p21', 'lock-note.md');
    assert.ok(fs.readFileSync(lockNotePath, 'utf8').includes('old-version'));

    // Keep busy_timeout short on db so dbLock's unrelated BEGIN IMMEDIATE causes SQLITE_BUSY on post-commit export
    db.exec('PRAGMA busy_timeout = 40;');
    let acquiredUnrelatedLock = false;
    let lockUnsub = null;
    lockUnsub = onDbTransactionSettled(db, () => {
      if (lockUnsub) {
        try { lockUnsub(); } catch {}
        lockUnsub = null;
      }
      dbLock.exec('BEGIN IMMEDIATE;');
      dbLock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.unrelated_lock',
        'codex',
        '{}',
        new Date().toISOString(),
      );
      acquiredUnrelatedLock = true;
    });

    db.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(db, {
      project: 'r39-p21',
      slug: 'lock-note',
      title: 'Latest Title',
      author: 'claude',
      content: 'latest-version',
      memoryDir: memDir39,
    });
    db.exec('COMMIT;');

    assert.equal(acquiredUnrelatedLock, true);
    assert.equal(db.prepare("SELECT content FROM memory_notes WHERE project = 'r39-p21' AND slug = 'lock-note'").get().content, 'latest-version');
    assert.ok(fs.readFileSync(lockNotePath, 'utf8').includes('old-version'), 'disk .md stays at old-version while export hit SQLITE_BUSY');
    assert.equal(
      fs.readFileSync(lockNotePath, 'utf8').includes('latest-version'),
      false,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n >= 1,
      true,
      'pending memory export marker must persist in hub_meta across SQLITE_BUSY',
    );

    dbLock.exec('COMMIT;');
    dbLock.close();
    openHubDbs.pop();
    db.close();
    openHubDbs.pop();

    const dbReopened = openHubDb(tmp.dbPath);
    openHubDbs.push(dbReopened);
    const healedOnReopen = fs.readFileSync(lockNotePath, 'utf8');
    assert.ok(healedOnReopen.includes('latest-version'), 'openHubDb must automatically flush deferred memory export on reopen');
    assert.ok(healedOnReopen.includes('Latest Title'));
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n,
      0,
    );

    // Also verify live read recovery via listMemoryNotes() without closing DB
    const dbLock2 = openHubDb(tmp.dbPath);
    openHubDbs.push(dbLock2);
    dbReopened.exec('PRAGMA busy_timeout = 40;');
    writeMemoryNote(dbReopened, {
      project: 'r39-p21',
      slug: 'read-heal-note',
      title: 'Read Heal v1',
      author: 'codex',
      content: 'read-v1',
      memoryDir: memDir39,
    });
    const readHealPath = path.join(memDir39, 'r39-p21', 'read-heal-note.md');
    let unsubReadHeal = null;
    unsubReadHeal = onDbTransactionSettled(dbReopened, () => {
      if (unsubReadHeal) {
        try { unsubReadHeal(); } catch {}
        unsubReadHeal = null;
      }
      dbLock2.exec('BEGIN IMMEDIATE;');
      dbLock2.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.unrelated_lock_2',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbReopened.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbReopened, {
      project: 'r39-p21',
      slug: 'read-heal-note',
      title: 'Read Heal v2',
      author: 'agy',
      content: 'read-v2',
      memoryDir: memDir39,
    });
    dbReopened.exec('COMMIT;');
    assert.ok(fs.readFileSync(readHealPath, 'utf8').includes('read-v1'));
    dbLock2.exec('COMMIT;');
    dbLock2.close();
    openHubDbs.pop();
    dbReopened.exec('PRAGMA busy_timeout = 8000;');
    const listedNotes = listMemoryNotes(dbReopened, { project: 'r39-p21' });
    assert.equal(listedNotes.length, 2);
    assert.ok(fs.readFileSync(readHealPath, 'utf8').includes('read-v2'), 'listMemoryNotes must heal pending export without requiring DB reopen');
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n,
      0,
    );

    // -------------------------------------------------------------------------
    // 2. R38 P2-2: ENOSPC partial write on COLLAB-ROOM.md / CLAIMS.md never leaves '# Par'; pre-existing user charter preserved
    // -------------------------------------------------------------------------
    const p22EnospcDir = path.join(tmp.ws, 'r39-p22-enospc');
    fs.mkdirSync(p22EnospcDir, { recursive: true });
    let injectedEnospcCharter = false;
    fs.writeFileSync = function failCharterWrite(p, data, opts) {
      const sPath = String(p || '');
      if (!injectedEnospcCharter && sPath.startsWith(p22EnospcDir) && sPath.includes('COLLAB-ROOM.md')) {
        injectedEnospcCharter = true;
        origWriteFileSync.call(fs, p, '# Par', 'utf8');
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return origWriteFileSync.call(fs, p, data, opts);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(dbReopened, {
          name: 'r39-p22-enospc',
          projectDir: p22EnospcDir,
          workspaceRoot: tmp.ws,
          goal: 'Full recovery goal after ENOSPC',
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: true,
        }),
        /ENOSPC/,
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(injectedEnospcCharter, true);
    assert.equal(
      fs.existsSync(path.join(p22EnospcDir, 'COLLAB-ROOM.md')),
      false,
      'truncated # Par must never remain published at COLLAB-ROOM.md',
    );
    assert.equal(
      fs.readdirSync(p22EnospcDir).some((n) => n.includes('.tmp.')),
      false,
      'temporary file from failed writeFileExclusiveAtomic must be cleaned up',
    );
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r39-p22-enospc'").get().n,
      1,
    );
    const stEnospcRecovered = getRoomStatus(dbReopened, 'r39-p22-enospc');
    assert.equal(stEnospcRecovered.room_id, 'room_r39-p22-enospc');
    const recoveredCharter = fs.readFileSync(path.join(p22EnospcDir, 'COLLAB-ROOM.md'), 'utf8');
    assert.ok(recoveredCharter.includes('Full recovery goal after ENOSPC'));
    assert.equal(fs.existsSync(path.join(p22EnospcDir, 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(p22EnospcDir, 'CLAUDE.md')), true);
    assert.equal(fs.existsSync(path.join(p22EnospcDir, 'CLAIMS.md')), true);
    assert.equal(fs.existsSync(path.join(p22EnospcDir, 'ROOM-LOG.md')), true);
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r39-p22-enospc'").get().n,
      0,
    );

    // Pre-existing user COLLAB-ROOM.md MUST be preserved verbatim
    const p22CustomDir = path.join(tmp.ws, 'r39-p22-custom');
    fs.mkdirSync(p22CustomDir, { recursive: true });
    const customCharterBody = '# My Custom Charter\nDo not overwrite user prose.\n';
    fs.writeFileSync(path.join(p22CustomDir, 'COLLAB-ROOM.md'), customCharterBody, 'utf8');
    await createCollabRoom(dbReopened, {
      name: 'r39-p22-custom',
      projectDir: p22CustomDir,
      workspaceRoot: tmp.ws,
      goal: 'Should not clobber existing charter',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(fs.readFileSync(path.join(p22CustomDir, 'COLLAB-ROOM.md'), 'utf8'), customCharterBody);

    // Truncated '# Par' in CLAIMS.md (e.g. crash mid-write) heals cleanly via getRoomStatus
    const p22ClaimsDir = path.join(tmp.ws, 'r39-p22-claims');
    fs.mkdirSync(p22ClaimsDir, { recursive: true });
    let injectedClaimsCrash = false;
    fs.writeFileSync = function failClaimsWrite(p, data, opts) {
      const sPath = String(p || '');
      if (!injectedClaimsCrash && sPath.startsWith(p22ClaimsDir) && sPath.endsWith('CLAIMS.md')) {
        injectedClaimsCrash = true;
        origWriteFileSync.call(fs, p, '# Par', 'utf8');
        throw Object.assign(new Error('ENOSPC claims'), { code: 'ENOSPC' });
      }
      return origWriteFileSync.call(fs, p, data, opts);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(dbReopened, {
          name: 'r39-p22-claims',
          projectDir: p22ClaimsDir,
          workspaceRoot: tmp.ws,
          goal: 'Claims crash recovery room',
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: false,
        }),
        /ENOSPC claims/,
      );
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
    assert.equal(injectedClaimsCrash, true);
    // Also simulate OS crash leaving truncated '# Par' directly in CLAIMS.md before recovery runs
    fs.writeFileSync(path.join(p22ClaimsDir, 'CLAIMS.md'), '# Par', 'utf8');
    getRoomStatus(dbReopened, 'r39-p22-claims');
    const healedClaimsText = fs.readFileSync(path.join(p22ClaimsDir, 'CLAIMS.md'), 'utf8');
    assert.ok(healedClaimsText.includes('|---|---|---|---|---|'), 'truncated CLAIMS.md must heal to full table');
    assert.equal(healedClaimsText.includes('# Par'), false);
    assert.equal(dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r39-p22-claims'").get().n, 0);

    // -------------------------------------------------------------------------
    // 3. R38 P2-3: Paused flushPendingRoomScaffolds vs concurrent createCollabRoom move never recreates oldDir
    // -------------------------------------------------------------------------
    const p23OldDir = path.join(tmp.ws, 'r39-p23-race');
    const p23NewDir = path.join(tmp.ws, 'r39-p23-new');
    fs.mkdirSync(p23NewDir, { recursive: true });
    let blockOldOnce = true;
    const origMkdirSync39 = fs.mkdirSync;
    fs.mkdirSync = function pauseBlockOld(p, o) {
      if (blockOldOnce && path.resolve(String(p)) === path.resolve(p23OldDir)) {
        blockOldOnce = false;
        throw Object.assign(new Error('EBUSY simulated crash'), { code: 'EBUSY' });
      }
      return origMkdirSync39.call(fs, p, o);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(dbReopened, {
          name: 'r39-p23-race',
          workspaceRoot: tmp.ws,
          goal: 'Initial oldDir goal',
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: true,
        }),
        /EBUSY simulated crash/,
      );
    } finally {
      fs.mkdirSync = origMkdirSync39;
    }
    assert.equal(fs.existsSync(p23OldDir), false);
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r39-p23-race'").get().n,
      1,
    );

    const p23PausedFlag = path.join(tmp.root, 'p23-paused.flag');
    const p23MovedFlag = path.join(tmp.root, 'p23-moved.flag');
    const dbUrl39 = pathToFileURL(path.resolve('src/db.mjs')).href;
    const roomUrl39 = pathToFileURL(path.resolve('src/workspace-room.mjs')).href;
    const p23WorkerDone = new Promise((resolve, reject) => {
      const w = new Worker(
        `
          import fs from 'node:fs';
          import { workerData } from 'node:worker_threads';
          import { openHubDb } from ${JSON.stringify(dbUrl39)};
          import { getRoomStatus } from ${JSON.stringify(roomUrl39)};
          const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
          const wdb = openHubDb(workerData.dbPath);
          const origPrep = wdb.__origPrepare;
          let pausedOnce = false;
          wdb.__origPrepare = function wrapPendingRead(sql) {
            const stmt = origPrep.call(this, sql);
            if (!pausedOnce && typeof sql === 'string' && sql.includes('SELECT key, value FROM hub_meta WHERE key = ?')) {
              const origAll = stmt.all.bind(stmt);
              stmt.all = (...args) => {
                const res = origAll(...args);
                if (!pausedOnce && String(args[0] || '') === 'room_pending_scaffold:room_r39-p23-race') {
                  pausedOnce = true;
                  fs.writeFileSync(workerData.pausedFlag, '1', 'utf8');
                  const deadline = Date.now() + 8000;
                  while (!fs.existsSync(workerData.movedFlag) && Date.now() < deadline) {
                    sleepMs(15);
                  }
                }
                return res;
              };
            }
            return stmt;
          };
          try {
            getRoomStatus(wdb, 'r39-p23-race');
          } finally {
            wdb.__origPrepare = origPrep;
            wdb.close();
          }
        `,
        { eval: true, workerData: { dbPath: tmp.dbPath, pausedFlag: p23PausedFlag, movedFlag: p23MovedFlag } },
      );
      w.once('error', reject);
      w.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`p23 Worker exited ${code}`))));
    });

    const p23Deadline = Date.now() + 8000;
    while (!fs.existsSync(p23PausedFlag) && Date.now() < p23Deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(fs.existsSync(p23PausedFlag), true);
    await createCollabRoom(dbReopened, {
      name: 'r39-p23-race',
      projectDir: p23NewDir,
      workspaceRoot: tmp.ws,
      goal: 'Migrated safely to newDir',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    fs.writeFileSync(p23MovedFlag, '1', 'utf8');
    await p23WorkerDone;

    assert.equal(fs.existsSync(p23OldDir), false, 'paused scaffold worker must NEVER recreate superseded oldDir');
    assert.equal(
      fs.realpathSync(dbReopened.prepare("SELECT room_dir FROM collab_rooms WHERE room_id = 'room_r39-p23-race'").get().room_dir),
      fs.realpathSync(p23NewDir),
    );
    assert.ok(fs.readFileSync(path.join(p23NewDir, 'COLLAB-ROOM.md'), 'utf8').includes('Migrated safely to newDir'));
    assert.equal(fs.existsSync(path.join(p23NewDir, 'CLAIMS.md')), true);
    assert.equal(fs.existsSync(path.join(p23NewDir, 'ROOM-LOG.md')), true);

    // -------------------------------------------------------------------------
    // 4. R38 P3-1: 80 dirty dirs + 80 concurrent heartbeats from dbHb stay <= 2 full scans AND detect real room insert
    // -------------------------------------------------------------------------
    const dirty80Ids = [];
    for (let i = 0; i < 80; i += 1) {
      const dDir = path.join(tmp.ws, `r39-d-${i}`);
      fs.mkdirSync(dDir, { recursive: true });
      const rd = await createCollabRoom(dbReopened, {
        name: `r39-d-${i}`,
        projectDir: dDir,
        workspaceRoot: tmp.ws,
        goal: `R39 Dirty dir ${i}`,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      });
      claimRoomPath(dbReopened, { roomId: rd.room_id, ownerAgent: 'codex', pathGlob: `src/r39-${i}.mjs` });
      dirty80Ids.push(rd.room_id);
    }
    const ph39 = dirty80Ids.map(() => '?').join(', ');
    dbReopened.prepare(`UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (${ph39})`).run(...dirty80Ids);

    const dbHb = openHubDb(tmp.dbPath);
    openHubDbs.push(dbHb);
    let fullRoomScans39 = 0;
    let canonRangeScans39 = 0;
    let heartbeatsFired = 0;
    const origPrepHb = dbReopened.__origPrepare;
    const origExecHb = dbReopened.__origExec;
    dbReopened.__origPrepare = function spyHbScans(sql) {
      if (typeof sql === 'string') {
        if (sql.includes('SELECT room_id, room_dir FROM collab_rooms') && !sql.includes('WHERE')) fullRoomScans39 += 1;
        if (sql.includes("key >= 'room_canon_dir:' AND key < 'room_canon_dir;'")) canonRangeScans39 += 1;
      }
      return origPrepHb.call(this, sql);
    };
    dbReopened.__origExec = function fireHbBetweenDirtyRooms(sql) {
      if (String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE;' && heartbeatsFired < 80) {
        heartbeatsFired += 1;
        const nowHb = new Date().toISOString();
        dbHb.prepare(`
          INSERT INTO member_status (member, channel, state, detail, checked_at)
          VALUES ('codex', 'desktop-native', 'online', ?, ?)
          ON CONFLICT(member) DO UPDATE SET detail = excluded.detail, checked_at = excluded.checked_at
        `).run(`hb-${heartbeatsFired}`, nowHb);
        dbHb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
          'member.heartbeat',
          'codex',
          JSON.stringify({ n: heartbeatsFired }),
          nowHb,
        );
      }
      return origExecHb.call(this, sql);
    };
    try {
      reconcileStaleClaimsInAllRooms(dbReopened);
    } finally {
      dbReopened.__origPrepare = origPrepHb;
      dbReopened.__origExec = origExecHb;
    }
    assert.equal(heartbeatsFired, 80);
    assert.ok(fullRoomScans39 <= 2, `expected <=2 full collab_rooms scans even with ${heartbeatsFired} concurrent heartbeats, got ${fullRoomScans39}`);
    assert.ok(canonRangeScans39 <= 2, `expected <=2 canon_dir range scans with concurrent heartbeats, got ${canonRangeScans39}`);
    assert.equal(dbReopened.prepare(`SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN (${ph39}) AND claims_file_dirty = 1`).get(...dirty80Ids).n, 0);

    // Real topology insert on dbHb MUST increment room_dir_topology_rev and invalidate sameDirIndex
    const dvDirA39 = path.join(tmp.ws, 'r39-dv-a');
    const dvDirB39 = path.join(tmp.ws, 'r39-dv-b');
    fs.mkdirSync(dvDirA39, { recursive: true });
    fs.mkdirSync(dvDirB39, { recursive: true });
    const dvA39 = await createCollabRoom(dbReopened, { name: 'r39-dv-a', projectDir: dvDirA39, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    const dvB39 = await createCollabRoom(dbReopened, { name: 'r39-dv-b', projectDir: dvDirB39, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    claimRoomPath(dbReopened, { roomId: dvA39.room_id, ownerAgent: 'codex', pathGlob: 'src/dva39.mjs' });
    claimRoomPath(dbReopened, { roomId: dvB39.room_id, ownerAgent: 'claude', pathGlob: 'src/dvb39.mjs' });
    dbReopened.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(dvA39.room_id, dvB39.room_id);

    const dvRealB39 = fs.realpathSync(dvDirB39);
    const origRealpath39 = fs.realpathSync;
    let injectedSib39 = false;
    fs.realpathSync = function injectTopoChange(p, opt) {
      const rp = origRealpath39.call(fs, p, opt);
      if (!injectedSib39 && !dbReopened.isTransaction && path.resolve(String(p)).toLowerCase() === path.resolve(dvDirB39).toLowerCase()) {
        injectedSib39 = true;
        const nowTopo = '2026-11-30T03:00:00.000Z';
        dbHb.exec('BEGIN IMMEDIATE;');
        dbHb.prepare(`
          INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
          VALUES (?, ?, ?, '', '["dsh"]', 1, ?, ?)
        `).run('room_r39-dv-sib', 'r39-dv-sib', dvRealB39, nowTopo, nowTopo);
        dbHb.prepare(`
          INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, '', ?, 'active', 'topo trigger sib', ?, ?)
        `).run('clm_dv39_sib', 'room_r39-dv-sib', 'src/dv39-sib.mjs', 'dsh', '2027-01-01T00:00:00Z', nowTopo, nowTopo);
        dbHb.exec('COMMIT;');
      }
      return rp;
    };
    try {
      reconcileStaleClaimsInAllRooms(dbReopened);
    } finally {
      fs.realpathSync = origRealpath39;
    }
    assert.equal(injectedSib39, true);
    const dvBClaims39 = fs.readFileSync(path.join(dvRealB39, 'CLAIMS.md'), 'utf8');
    assert.ok(dvBClaims39.includes('src/dv39-sib.mjs'), 'room_dir_topology_rev trigger must invalidate index on real collab_rooms insert');
    dbHb.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 5. R38 P3-2: Ordinary human unterminated EOF note in old ROOM-LOG.md retires log_pending immediately
    // -------------------------------------------------------------------------
    const p32PriorDir = path.join(tmp.ws, 'r39-p32-prior');
    const p32NewDir = path.join(tmp.ws, 'r39-p32-new');
    fs.mkdirSync(p32PriorDir, { recursive: true });
    fs.mkdirSync(p32NewDir, { recursive: true });
    const r32Human = await createCollabRoom(dbReopened, {
      name: 'r39-p32',
      projectDir: p32PriorDir,
      workspaceRoot: tmp.ws,
      goal: 'Human EOF note retire',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    appendRoomLog(dbReopened, { roomId: r32Human.room_id, actor: 'codex', kind: 'note', message: 'before human closing note' });
    const p32LogPath = path.join(fs.realpathSync(p32PriorDir), 'ROOM-LOG.md');
    fs.appendFileSync(p32LogPath, '> Human closing note', 'utf8'); // NO trailing \n

    await createCollabRoom(dbReopened, {
      name: 'r39-p32',
      projectDir: p32NewDir,
      workspaceRoot: tmp.ws,
      goal: 'Moved after human note',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const priorLogAfterHumanMove = fs.readFileSync(p32LogPath, 'utf8');
    assert.ok(priorLogAfterHumanMove.includes('<!-- room_log_archived:'), 'tagged lines before human note must be archived');
    assert.ok(priorLogAfterHumanMove.endsWith('> Human closing note'), 'unterminated human note must be preserved verbatim at EOF');
    assert.equal(
      dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:room_r39-p32%'").get().n,
      0,
      'ordinary human unterminated EOF note must retire room_orphan_cleanup immediately',
    );

    // Also confirm plain '- bullet' without trailing newline retires immediately, while partial managed prefix retains pending
    const p32BulletPrior = path.join(tmp.ws, 'r39-p32-bullet-prior');
    const p32BulletNew = path.join(tmp.ws, 'r39-p32-bullet-new');
    fs.mkdirSync(p32BulletPrior, { recursive: true });
    fs.mkdirSync(p32BulletNew, { recursive: true });
    const r32Bullet = await createCollabRoom(dbReopened, { name: 'r39-p32-bullet', projectDir: p32BulletPrior, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    appendRoomLog(dbReopened, { roomId: r32Bullet.room_id, actor: 'claude', kind: 'note', message: 'before plain bullet' });
    fs.appendFileSync(path.join(fs.realpathSync(p32BulletPrior), 'ROOM-LOG.md'), '- plain human bullet', 'utf8');
    await createCollabRoom(dbReopened, { name: 'r39-p32-bullet', projectDir: p32BulletNew, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    assert.ok(fs.readFileSync(path.join(fs.realpathSync(p32BulletPrior), 'ROOM-LOG.md'), 'utf8').endsWith('- plain human bullet'));
    assert.equal(dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:room_r39-p32-bullet%'").get().n, 0);

    const p32PartPrior = path.join(tmp.ws, 'r39-p32-part-prior');
    const p32PartNew = path.join(tmp.ws, 'r39-p32-part-new');
    fs.mkdirSync(p32PartPrior, { recursive: true });
    fs.mkdirSync(p32PartNew, { recursive: true });
    const r32Part = await createCollabRoom(dbReopened, { name: 'r39-p32-partial', projectDir: p32PartPrior, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    const r32PartRow = appendRoomLog(dbReopened, { roomId: r32Part.room_id, actor: 'codex', kind: 'note', message: 'partial managed prefix row' });
    const p32PartLogPath = path.join(fs.realpathSync(p32PartPrior), 'ROOM-LOG.md');
    const p32PartLines = fs.readFileSync(p32PartLogPath, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const p32PartPrefix = `- \`${r32PartRow.created_at}\` [codex]`;
    fs.writeFileSync(p32PartLogPath, `${p32PartLines.slice(0, -1).join('\n')}\n${p32PartPrefix}`, 'utf8');
    await createCollabRoom(dbReopened, { name: 'r39-p32-partial', projectDir: p32PartNew, workspaceRoot: tmp.ws, confirmed: true, createGitRepo: false, writeAgentPointers: false });
    assert.equal(dbReopened.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:room_r39-p32-partial%'").get().n, 1);

    // -------------------------------------------------------------------------
    // 6. R38 P3-3: immutable room.created + room.scaffolded git_initialized: true + listener-flushed return parity
    // -------------------------------------------------------------------------
    const p33GitDir = path.join(tmp.ws, 'r39-p33-git');
    fs.mkdirSync(p33GitDir, { recursive: true });
    const res33Git = await createCollabRoom(dbReopened, {
      name: 'r39-p33-git',
      projectDir: p33GitDir,
      workspaceRoot: tmp.ws,
      goal: 'Git audit parity',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: true,
    });
    assert.equal(res33Git.git_initialized, true);
    assert.equal(fs.existsSync(path.join(p33GitDir, '.git')), true);
    assert.ok(res33Git.files_written.includes('COLLAB-ROOM.md'));
    assert.ok(res33Git.files_written.includes('CLAIMS.md'));
    assert.ok(res33Git.files_written.includes('ROOM-LOG.md'));
    const ev33Created = dbReopened.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.created' AND json_extract(payload_json, '$.room_id') = ?
      ORDER BY id DESC LIMIT 1
    `).get(res33Git.room_id);
    assert.ok(ev33Created?.payload_json);
    assert.equal(JSON.parse(ev33Created.payload_json).scaffold_status, 'pending');
    const ev33Git = dbReopened.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = ?
      ORDER BY id DESC LIMIT 1
    `).get(res33Git.room_id);
    assert.ok(ev33Git?.payload_json);
    assert.equal(JSON.parse(ev33Git.payload_json).git_initialized, true, 'events room.scaffolded must record git_initialized: true');

    // Commit listener consuming room_pending_scaffold via getRoomStatus before createCollabRoom resumes
    const p33HookDir = path.join(tmp.ws, 'r39-p33-hook');
    fs.mkdirSync(p33HookDir, { recursive: true });
    let listenerFlushed = false;
    busListener = (ev) => {
      if (ev?.type === 'room.created' && ev?.payload?.room_name === 'r39-p33-hook') {
        listenerFlushed = true;
        getRoomStatus(dbReopened, ev.payload.room_id);
      }
    };
    hubBus.on('hub-event', busListener);
    const res33Hook = await createCollabRoom(dbReopened, {
      name: 'r39-p33-hook',
      projectDir: p33HookDir,
      workspaceRoot: tmp.ws,
      goal: 'Listener early flush return parity',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: true,
    });
    assert.equal(listenerFlushed, true);
    assert.equal(res33Hook.git_initialized, true, 'createCollabRoom must still return git_initialized: true when listener flushed scaffold');
    assert.ok(res33Hook.files_written.includes('COLLAB-ROOM.md'));
    assert.ok(res33Hook.files_written.includes('AGENTS.md'));
    assert.ok(res33Hook.files_written.includes('CLAUDE.md'));
    assert.ok(res33Hook.files_written.includes('CLAIMS.md'));
    assert.ok(res33Hook.files_written.includes('ROOM-LOG.md'));
    const ev33Hook = dbReopened.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = ?
      ORDER BY id DESC LIMIT 1
    `).get(res33Hook.room_id);
    assert.equal(JSON.parse(ev33Hook.payload_json).git_initialized, true);

    dbReopened.close();
    openHubDbs.length = 0;
  } finally {
    if (busListener) { try { hubBus.off('hub-event', busListener); } catch {} }
    fs.writeFileSync = origWriteFileSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 39/40 Adversarial Remediations (6 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r40-');
  const openHubDbs = [];
  const origLinkSync = fs.linkSync;
  const origRenameSync = fs.renameSync;
  const memProjectsToClean = [
    'r40-p23-leg',
    'r40-p24-nolink',
    'r40-p25-quote',
    'r40-p26-bus',
    'r40-p37',
  ];
  let busListener = null;

  try {
    // -------------------------------------------------------------------------
    // 1. R39 P2-1: Writable hot backup DB copy must NEVER overwrite original DB's exported Markdown notes
    // -------------------------------------------------------------------------
    const origDbPath = path.join(tmp.root, 'r40-orig.db');
    const copyDbPath = path.join(tmp.root, 'r40-copy.db');
    const origMemDir = path.join(tmp.root, 'mem-orig');
    const copyMemDir = path.join(tmp.root, 'mem-copy');
    const backupDir = path.join(tmp.root, 'backups');

    const dbOrig = openHubDb(origDbPath);
    openHubDbs.push(dbOrig);
    const dbLock = openHubDb(origDbPath);
    openHubDbs.push(dbLock);

    dbOrig.exec('PRAGMA busy_timeout = 40;');
    let unsubAlpha = null;
    unsubAlpha = onDbTransactionSettled(dbOrig, () => {
      if (unsubAlpha) {
        try { unsubAlpha(); } catch {}
        unsubAlpha = null;
      }
      dbLock.exec('BEGIN IMMEDIATE;');
      dbLock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.lock_alpha',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbOrig.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbOrig, {
      project: 'r40-p21',
      slug: 'shared',
      title: 'Alpha Title',
      author: 'codex',
      content: 'alpha-stale-content',
      memoryDir: origMemDir,
    });
    dbOrig.exec('COMMIT;');
    dbLock.exec('COMMIT;');
    dbLock.close();
    openHubDbs.pop();
    dbOrig.exec('PRAGMA busy_timeout = 8000;');

    // Create hot backup BEFORE beta overwrites alpha -> backup contains alpha + pending export
    const bak = createHotBackup(dbOrig, { backupDir });
    // Now original DB moves forward to beta and exports cleanly
    writeMemoryNote(dbOrig, {
      project: 'r40-p21',
      slug: 'shared',
      title: 'Beta Title',
      author: 'claude',
      content: 'beta-authoritative-content',
      memoryDir: origMemDir,
    });
    const origNotePath = path.join(origMemDir, 'r40-p21', 'shared.md');
    assert.ok(fs.readFileSync(origNotePath, 'utf8').includes('beta-authoritative-content'));
    assert.equal(dbOrig.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 0);

    // Copy backup to a writable DB path and open it + list notes
    fs.copyFileSync(bak.backup_path, copyDbPath);
    const dbCopy = openHubDb(copyDbPath);
    openHubDbs.push(dbCopy);
    listMemoryNotes(dbCopy, { project: 'r40-p21' });
    const afterBackupOpenText = fs.readFileSync(origNotePath, 'utf8');
    assert.ok(afterBackupOpenText.includes('beta-authoritative-content'), 'writable backup copy must NOT revert original disk note to alpha');
    assert.equal(afterBackupOpenText.includes('alpha-stale-content'), false);
    assert.ok(fs.readFileSync(origNotePath, 'utf8').includes('Beta Title'));
    // Copy DB can still write and export its own new notes to its own memoryDir
    writeMemoryNote(dbCopy, {
      project: 'r40-p21-copy',
      slug: 'own-note',
      title: 'Copy Own Note',
      author: 'codex',
      content: 'copy-own-content',
      memoryDir: copyMemDir,
    });
    assert.ok(fs.readFileSync(path.join(copyMemDir, 'r40-p21-copy', 'own-note.md'), 'utf8').includes('copy-own-content'));
    dbCopy.close();
    openHubDbs.pop();
    dbOrig.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R39 P2-2: 100 failing pending exports must NOT starve healthy #101 export on reopen
    // -------------------------------------------------------------------------
    const p22DbPath = path.join(tmp.root, 'r40-p22-page.db');
    const blockerFile = path.join(tmp.root, 'r40-not-a-dir');
    fs.writeFileSync(blockerFile, 'regular-file-blocker', 'utf8');
    const badMemDir = path.join(blockerFile, 'sub');
    const goodMemDir = path.join(tmp.root, 'mem-p22-good');

    const candidates = [];
    for (let i = 0; i < 160; i += 1) {
      const proj = `r40-p22-batch-${i}`;
      const slug = `n-${i}`;
      const h = createHash('sha256').update(`${proj}\0${slug}`).digest('hex').slice(0, 24);
      candidates.push({ proj, slug, h });
    }
    candidates.sort((a, b) => a.h.localeCompare(b.h));
    const badItems = candidates.slice(0, 100);
    const healthyItem = candidates[candidates.length - 1]; // strictly > all 100 bad keys!

    const dbP22 = openHubDb(p22DbPath);
    openHubDbs.push(dbP22);
    dbP22.exec('BEGIN IMMEDIATE;');
    for (const item of badItems) {
      writeMemoryNote(dbP22, {
        project: item.proj,
        slug: item.slug,
        title: `Fail ${item.slug}`,
        content: `failing content ${item.slug}`,
        memoryDir: badMemDir,
      });
    }
    dbP22.exec('COMMIT;'); // all 100 fail with ENOTDIR -> 100 pending rows stay

    // Queue healthyItem (#101) under a transient write lock so it sits unexported past row 100
    const dbP22Lock = openHubDb(p22DbPath);
    openHubDbs.push(dbP22Lock);
    dbP22.exec('PRAGMA busy_timeout = 40;');
    let unsubGoodLock = null;
    unsubGoodLock = onDbTransactionSettled(dbP22, () => {
      if (unsubGoodLock) {
        try { unsubGoodLock(); } catch {}
        unsubGoodLock = null;
      }
      dbP22Lock.exec('BEGIN IMMEDIATE;');
      dbP22Lock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.lock_101',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbP22.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbP22, {
      project: healthyItem.proj,
      slug: healthyItem.slug,
      title: 'Healthy 101',
      content: 'healthy-101-content',
      memoryDir: goodMemDir,
    });
    dbP22.exec('COMMIT;');
    dbP22Lock.exec('COMMIT;');
    dbP22Lock.close();
    openHubDbs.pop();

    const healthyPath = path.join(goodMemDir, healthyItem.proj, `${healthyItem.slug}.md`);
    assert.equal(fs.existsSync(healthyPath), false);
    assert.equal(dbP22.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 101);
    dbP22.close();
    openHubDbs.pop();

    const dbP22Reopen = openHubDb(p22DbPath);
    openHubDbs.push(dbP22Reopen);
    assert.equal(fs.existsSync(healthyPath), true, 'keyset pagination must reach and flush healthy row #101 despite 100 failing earlier rows');
    assert.ok(fs.readFileSync(healthyPath, 'utf8').includes('healthy-101-content'));
    assert.equal(dbP22Reopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 100);
    dbP22Reopen.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // Main DB for P2-3 .. P3-7
    // -------------------------------------------------------------------------
    const db = openHubDb(tmp.dbPath);
    openHubDbs.push(db);

    // -------------------------------------------------------------------------
    // 3. R39 P2-3: Legacy R38 non-empty truncated '# Par' charter must NOT be cleared as complete
    // -------------------------------------------------------------------------
    const p23LegDir = path.join(tmp.ws, 'r40-p23-leg');
    fs.mkdirSync(p23LegDir, { recursive: true });
    await createCollabRoom(db, {
      name: 'r40-p23-leg',
      projectDir: p23LegDir,
      workspaceRoot: tmp.ws,
      goal: 'Legacy partial charter protection',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const legCharterPath = path.join(fs.realpathSync(p23LegDir), 'COLLAB-ROOM.md');
    fs.writeFileSync(legCharterPath, '# Par', 'utf8');
    // Inject legacy R38 pending scaffold JSON (omitting had_charter_before)
    const legRoot = fs.realpathSync(tmp.ws);
    const legRealDir = fs.realpathSync(p23LegDir);
    const legToken = 'legtoken123456';
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'room_create_token:room_r40-p23-leg',
      legToken,
      new Date().toISOString(),
    );
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'room_pending_scaffold:room_r40-p23-leg',
      JSON.stringify({
        room_id: 'room_r40-p23-leg',
        room_dir: legRealDir,
        root_abs: legRoot,
        create_op_token: legToken,
        write_agent_pointers: false,
        create_git_repo: false,
        dir_changed: false,
        needs_missing_file_reconcile: false,
        had_claims_before: false,
        had_room_log_before: false,
        prior_sibling_room_ids: [],
        created_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
    const stLeg = getRoomStatus(db, 'r40-p23-leg');
    assert.equal(fs.readFileSync(legCharterPath, 'utf8'), '# Par', 'legacy unknown file must not be overwritten');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r40-p23-leg'").get().n,
      1,
      'legacy non-empty mismatching COLLAB-ROOM.md must keep room_pending_scaffold=1 instead of silent deletion',
    );
    assert.ok(String(stLeg.scaffold_error || '').includes('ROOM_SCAFFOLD_CONFLICT'));

    // -------------------------------------------------------------------------
    // 4. R39 P2-4: linkSync ENOTSUP/EPERM must fail closed and NEVER fall back to overwriting renameSync
    // -------------------------------------------------------------------------
    const p24NoLinkDir = path.join(tmp.ws, 'r40-p24-nolink');
    fs.mkdirSync(p24NoLinkDir, { recursive: true });
    let renameCalledOnTarget = false;
    fs.linkSync = function failUnsupportedLink(src, dst) {
      if (String(dst).startsWith(p24NoLinkDir)) {
        throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
      }
      return origLinkSync.call(fs, src, dst);
    };
    fs.renameSync = function spyRename(src, dst) {
      if (String(dst).startsWith(p24NoLinkDir) && String(dst).endsWith('COLLAB-ROOM.md')) {
        renameCalledOnTarget = true;
      }
      return origRenameSync.call(fs, src, dst);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r40-p24-nolink',
          projectDir: p24NoLinkDir,
          workspaceRoot: tmp.ws,
          confirmed: true,
          createGitRepo: false,
          writeAgentPointers: false,
        }),
        /EXCLUSIVE_PUBLISH_UNSUPPORTED/,
      );
    } finally {
      fs.linkSync = origLinkSync;
      fs.renameSync = origRenameSync;
    }
    assert.equal(renameCalledOnTarget, false, 'writeFileExclusiveAtomic must NEVER fall back to overwriting renameSync');
    assert.equal(fs.existsSync(path.join(p24NoLinkDir, 'COLLAB-ROOM.md')), false);
    assert.equal(fs.readdirSync(p24NoLinkDir).some((n) => n.includes('.tmp.')), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r40-p24-nolink'").get().n, 1);

    // -------------------------------------------------------------------------
    // 5. R39 P2-5: Log line whose message quotes <!-- room_log_archived:... --> retains log_pending until completed
    // -------------------------------------------------------------------------
    const p25PriorDir = path.join(tmp.ws, 'r40-p25-prior');
    const p25NewDir = path.join(tmp.ws, 'r40-p25-new');
    fs.mkdirSync(p25PriorDir, { recursive: true });
    fs.mkdirSync(p25NewDir, { recursive: true });
    const r25 = await createCollabRoom(db, {
      name: 'r40-p25-quote',
      projectDir: p25PriorDir,
      workspaceRoot: tmp.ws,
      goal: 'Quoted archive marker EOF tail check',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const myDbId40 = getDbInstanceId(db);
    const quoteRow = appendRoomLog(db, {
      roomId: r25.room_id,
      actor: 'codex',
      kind: 'note',
      message: `Quoting old line <!-- room_log_archived:${myDbId40}:1 -->`,
    });
    const p25PriorLog = path.join(fs.realpathSync(p25PriorDir), 'ROOM-LOG.md');
    const fullText25 = fs.readFileSync(p25PriorLog, 'utf8');
    const tagSuffix25 = ` <!-- room_log_id:${myDbId40}:${quoteRow.id} -->`;
    const quoteLine25 = fullText25.split(/\r?\n/).find((l) => l.includes(tagSuffix25));
    assert.ok(quoteLine25);
    const prefixLines25 = fullText25.replace(/\r?\n$/, '').split(/\r?\n/).slice(0, -1);
    const partialBodyEndingInArchiveQuote = quoteLine25.slice(0, quoteLine25.indexOf(tagSuffix25));
    fs.writeFileSync(p25PriorLog, `${prefixLines25.join('\n')}\n${partialBodyEndingInArchiveQuote}`, 'utf8');

    // Move room before tagSuffix25 + \n arrives -> orphan cleanup MUST retain log_pending = 1
    await createCollabRoom(db, {
      name: 'r40-p25-quote',
      projectDir: p25NewDir,
      workspaceRoot: tmp.ws,
      goal: 'Moved while quoted archive line truncated',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:room_r40-p25-quote%'").get().n,
      1,
      'unterminated log line quoting room_log_archived: must retain log_pending=1 until own tag completes',
    );
    // Now finish writing the line + newline and trigger cleanup via getRoomStatus
    fs.appendFileSync(p25PriorLog, `${tagSuffix25}\n`, 'utf8');
    getRoomStatus(db, 'r40-p25-quote');
    const archivedLog25 = fs.readFileSync(p25PriorLog, 'utf8');
    assert.ok(archivedLog25.includes(`<!-- room_log_archived:${myDbId40}:${quoteRow.id} -->`), 'completed line must be archived on cleanup retry');
    assert.equal(archivedLog25.includes(tagSuffix25), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:room_r40-p25-quote%'").get().n, 0);

    // -------------------------------------------------------------------------
    // 6. R39 P2-6: Earlier memory.write listener calling getRoomStatus never drops room.created on hubBus
    // -------------------------------------------------------------------------
    const p26BusDir = path.join(tmp.ws, 'r40-p26-bus');
    fs.mkdirSync(p26BusDir, { recursive: true });
    let createdEvCount = 0;
    let scaffoldedEvPayload = null;
    busListener = (ev) => {
      if (ev?.type === 'memory.write' && ev?.payload?.project === 'r40-p26-bus') {
        getRoomStatus(db, 'room_r40-p26-bus');
      } else if (ev?.type === 'room.created' && ev?.payload?.room_name === 'r40-p26-bus') {
        createdEvCount += 1;
      } else if (ev?.type === 'room.scaffolded' && ev?.payload?.room_name === 'r40-p26-bus') {
        scaffoldedEvPayload = ev.payload;
      }
    };
    hubBus.on('hub-event', busListener);
    const res26 = await createCollabRoom(db, {
      name: 'r40-p26-bus',
      projectDir: p26BusDir,
      workspaceRoot: tmp.ws,
      goal: 'Earlier listener commit batch event delivery',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: true,
    });
    hubBus.off('hub-event', busListener);
    busListener = null;

    assert.equal(createdEvCount, 1, 'hubBus subscribers MUST receive room.created even when earlier memory.write listener flushed scaffold');
    assert.ok(scaffoldedEvPayload, 'hubBus subscribers MUST also receive room.scaffolded with final git & files summary');
    assert.equal(scaffoldedEvPayload.git_initialized, true);
    assert.equal(res26.git_initialized, true);
    assert.ok(res26.files_written.includes('COLLAB-ROOM.md'));
    assert.ok(res26.files_written.includes('CLAIMS.md'));
    assert.ok(res26.files_written.includes('ROOM-LOG.md'));

    // -------------------------------------------------------------------------
    // 7. R39 P3-7: Phase 1 rollback after .git + COLLAB-ROOM.md preserves git_initialized=true & files_written on retry
    // -------------------------------------------------------------------------
    const p37Dir = path.join(tmp.ws, 'r40-p37');
    fs.mkdirSync(p37Dir, { recursive: true });
    db.exec(`
      CREATE TRIGGER tmp_fail_p37_result BEFORE INSERT ON hub_meta
      WHEN NEW.key = 'room_create_result:room_r40-p37'
      BEGIN
        SELECT RAISE(ABORT, 'inject phase1 room_create_result fail');
      END;
    `);
    try {
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r40-p37',
          projectDir: p37Dir,
          workspaceRoot: tmp.ws,
          goal: 'Phase 1 rollback git/files tracking recovery',
          confirmed: true,
          createGitRepo: true,
          writeAgentPointers: true,
        }),
        /inject phase1 room_create_result fail/,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS tmp_fail_p37_result;');
    }
    assert.equal(fs.existsSync(path.join(p37Dir, '.git')), true);
    assert.equal(fs.existsSync(path.join(p37Dir, 'COLLAB-ROOM.md')), true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r40-p37'").get().n, 1);

    db.close();
    openHubDbs.pop();
    const dbReopen37 = openHubDb(tmp.dbPath);
    openHubDbs.push(dbReopen37);
    getRoomStatus(dbReopen37, 'r40-p37');

    assert.equal(dbReopen37.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r40-p37'").get().n, 0);
    const savedRes37 = JSON.parse(dbReopen37.prepare("SELECT value FROM hub_meta WHERE key = 'room_create_result:room_r40-p37'").get().value);
    assert.equal(savedRes37.git_initialized, true, 'retry after Phase 1 rollback must preserve git_initialized=true from had_git_before=false');
    assert.ok(savedRes37.files_written.includes('COLLAB-ROOM.md'));
    assert.ok(savedRes37.files_written.includes('AGENTS.md'));
    assert.ok(savedRes37.files_written.includes('CLAUDE.md'));
    assert.ok(savedRes37.files_written.includes('CLAIMS.md'));
    assert.ok(savedRes37.files_written.includes('ROOM-LOG.md'));
    const ev37 = dbReopen37.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r40-p37'
      ORDER BY id DESC LIMIT 1
    `).get();
    const parsedEv37 = JSON.parse(ev37.payload_json);
    assert.equal(parsedEv37.git_initialized, true);
    assert.ok(parsedEv37.files_written.includes('COLLAB-ROOM.md'));

    dbReopen37.close();
    openHubDbs.length = 0;
  } finally {
    if (busListener) { try { hubBus.off('hub-event', busListener); } catch {} }
    fs.linkSync = origLinkSync;
    fs.renameSync = origRenameSync;
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 40/41 Adversarial Remediations (7 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r41-');
  const openHubDbs = [];
  const serversToClose = [];
  const memProjectsToClean = [
    'r41-p21-def',
    'r41-p24-retry',
    'r41-p25-a',
    'r41-p25-b',
    'r41-p26-fail',
    'r41-p27-sse',
    'r41-p32-git',
  ];
  let busListener = null;

  try {
    // -------------------------------------------------------------------------
    // 1. R40 P2-1 + P3-1: Legacy R39 backup lacking owner_db_path/db_canonical_path & cloned copy default MEMORY_DIR + strict throw
    // -------------------------------------------------------------------------
    const p21OrigDbPath = path.join(tmp.root, 'r41-p21-orig.db');
    const p21R39CopyPath = path.join(tmp.root, 'r41-p21-r39copy.db');
    const p21R40CopyPath = path.join(tmp.root, 'r41-p21-r40copy.db');
    const p21MemDir = path.join(tmp.root, 'p21-mem-orig');
    const p21BakDir = path.join(tmp.root, 'p21-backups');

    const dbOrig = openHubDb(p21OrigDbPath);
    openHubDbs.push(dbOrig);
    const dbOrigLock = openHubDb(p21OrigDbPath);
    openHubDbs.push(dbOrigLock);

    dbOrig.exec('PRAGMA busy_timeout = 40;');
    let unsubAlpha = null;
    unsubAlpha = onDbTransactionSettled(dbOrig, () => {
      if (unsubAlpha) {
        try { unsubAlpha(); } catch {}
        unsubAlpha = null;
      }
      dbOrigLock.exec('BEGIN IMMEDIATE;');
      dbOrigLock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.r41_alpha_lock',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbOrig.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbOrig, {
      project: 'r41-p21-explicit',
      slug: 'note1',
      title: 'Alpha Title',
      content: 'alpha-old-content',
      memoryDir: p21MemDir,
    });
    dbOrig.exec('COMMIT;');
    dbOrigLock.exec('COMMIT;');
    dbOrigLock.close();
    openHubDbs.pop();
    dbOrig.exec('PRAGMA busy_timeout = 8000;');

    const r40Bak = createHotBackup(dbOrig, { backupDir: p21BakDir });
    // Now orig exports beta
    writeMemoryNote(dbOrig, {
      project: 'r41-p21-explicit',
      slug: 'note1',
      title: 'Beta Title',
      content: 'beta-live-content',
      memoryDir: p21MemDir,
    });
    const origExplicitPath = path.join(p21MemDir, 'r41-p21-explicit', 'note1.md');
    assert.ok(fs.readFileSync(origExplicitPath, 'utf8').includes('beta-live-content'));

    // Also test default MEMORY_DIR path isolation for cloned copy editing an inherited note
    writeMemoryNote(dbOrig, {
      project: 'r41-p21-def',
      slug: 'inherited',
      title: 'Source Inherited',
      content: 'source-default-dir-beta',
    });
    const defaultNotePath = path.join(MEMORY_DIR, 'r41-p21-def', 'inherited.md');
    assert.ok(fs.readFileSync(defaultNotePath, 'utf8').includes('source-default-dir-beta'));
    dbOrig.close();
    openHubDbs.pop();

    // Synthesize a legacy R39 backup copy: strip db_canonical_path & strip owner_db_path from pending JSON while holding alpha
    fs.copyFileSync(r40Bak.backup_path, p21R39CopyPath);
    const rawR39 = new DatabaseSync(p21R39CopyPath);
    try {
      rawR39.prepare("DELETE FROM hub_meta WHERE key = 'db_canonical_path'").run();
      const legPending = rawR39.prepare("SELECT key, value FROM hub_meta WHERE key >= 'memory_note_pending_export:' AND key < 'memory_note_pending_export;'").all();
      assert.equal(legPending.length, 1);
      for (const r of legPending) {
        const parsed = JSON.parse(r.value);
        delete parsed.owner_db_path;
        rawR39.prepare('UPDATE hub_meta SET value = ? WHERE key = ?').run(JSON.stringify(parsed), r.key);
      }
    } finally {
      rawR39.close();
    }
    const dbR39Copy = openHubDb(p21R39CopyPath);
    openHubDbs.push(dbR39Copy);
    listMemoryNotes(dbR39Copy);
    assert.ok(fs.readFileSync(origExplicitPath, 'utf8').includes('beta-live-content'), 'legacy R39 backup without owner_db_path must NOT overwrite source beta');
    assert.equal(fs.readFileSync(origExplicitPath, 'utf8').includes('alpha-old-content'), false);
    assert.equal(dbR39Copy.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 1);
    // R40 P3-1 strict bestEffort=false must THROW rather than swallow ownership errors
    assert.throws(
      () => flushPendingMemoryExports(dbR39Copy, { bestEffort: false }),
      /LEGACY_EXPORT_OWNERSHIP_UNVERIFIED/,
    );
    dbR39Copy.close();
    openHubDbs.pop();

    // Open R40 backup copy -> check strict throw, cloned copy default MEMORY_DIR isolation, and dir marker guard
    fs.copyFileSync(r40Bak.backup_path, p21R40CopyPath);
    const dbR40Copy = openHubDb(p21R40CopyPath);
    openHubDbs.push(dbR40Copy);
    assert.equal(fs.readFileSync(origExplicitPath, 'utf8').includes('alpha-old-content'), false);
    assert.throws(
      () => flushPendingMemoryExports(dbR40Copy, { bestEffort: false }),
      /CROSS_DB_EXPORT_BLOCKED/,
    );
    // Editing an inherited note on copy WITHOUT explicit memoryDir must write to <copyStem>.memory instead of shared MEMORY_DIR
    writeMemoryNote(dbR40Copy, {
      project: 'r41-p21-def',
      slug: 'inherited',
      title: 'Copy Edited Title',
      content: 'copy-edited-body',
    });
    assert.ok(fs.readFileSync(defaultNotePath, 'utf8').includes('source-default-dir-beta'), 'cloned copy using default memoryDir must not clobber live MEMORY_DIR');
    assert.equal(fs.readFileSync(defaultNotePath, 'utf8').includes('copy-edited-body'), false);
    const copyIsolatedPath = path.join(resolveIsolatedMemoryDir(dbR40Copy), 'r41-p21-def', 'inherited.md');
    assert.ok(copyIsolatedPath.includes('r41-p21-r40copy.db.'));
    assert.ok(fs.readFileSync(copyIsolatedPath, 'utf8').includes('copy-edited-body'));
    // Editing with explicit p21MemDir on copy is blocked by .collab-hub-db-owner.json marker
    assert.equal(
      fs.existsSync(path.join(p21MemDir, 'r41-p21-explicit', '.collab-hub-db-owner.json')),
      true,
    );
    writeMemoryNote(dbR40Copy, {
      project: 'r41-p21-explicit',
      slug: 'note1',
      title: 'Copy Explicit Attempt',
      content: 'copy-clobber-attempt',
      memoryDir: p21MemDir,
    });
    assert.ok(fs.readFileSync(origExplicitPath, 'utf8').includes('beta-live-content'), 'dir ownership marker must block explicit cross-DB overwrite');
    assert.equal(fs.readFileSync(origExplicitPath, 'utf8').includes('copy-clobber-attempt'), false);
    dbR40Copy.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R40 P2-2: Persisted resume cursor prevents starvation past maxScan (120 failing + #121 healthy)
    // -------------------------------------------------------------------------
    const p22DbPath = path.join(tmp.root, 'r41-p22-cursor.db');
    const p22Blocker = path.join(tmp.root, 'r41-p22-fileblocker');
    fs.writeFileSync(p22Blocker, 'blocker', 'utf8');
    const p22BadDir = path.join(p22Blocker, 'bad');
    const p22GoodDir = path.join(tmp.root, 'r41-p22-good');
    const dbCursor = openHubDb(p22DbPath);
    openHubDbs.push(dbCursor);

    const p22Items = [];
    for (let i = 0; i < 160; i += 1) {
      const proj = `r41-p22-c-${i}`;
      const slug = `s-${i}`;
      const h = createHash('sha256').update(`${proj}\0${slug}`).digest('hex').slice(0, 24);
      p22Items.push({ proj, slug, h });
    }
    p22Items.sort((a, b) => a.h.localeCompare(b.h));
    const fail120 = p22Items.slice(0, 120);
    const tailHealthy = p22Items[p22Items.length - 1];

    dbCursor.exec('BEGIN IMMEDIATE;');
    for (const item of fail120) {
      writeMemoryNote(dbCursor, {
        project: item.proj,
        slug: item.slug,
        title: `Fail ${item.slug}`,
        content: `fail body ${item.slug}`,
        memoryDir: p22BadDir,
      });
    }
    dbCursor.exec('COMMIT;');

    const dbCursorLock = openHubDb(p22DbPath);
    openHubDbs.push(dbCursorLock);
    dbCursor.exec('PRAGMA busy_timeout = 40;');
    let unsubTail = null;
    unsubTail = onDbTransactionSettled(dbCursor, () => {
      if (unsubTail) {
        try { unsubTail(); } catch {}
        unsubTail = null;
      }
      dbCursorLock.exec('BEGIN IMMEDIATE;');
      dbCursorLock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.r41_cursor_lock',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbCursor.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbCursor, {
      project: tailHealthy.proj,
      slug: tailHealthy.slug,
      title: 'Healthy 121',
      content: 'healthy-121-exported',
      memoryDir: p22GoodDir,
    });
    dbCursor.exec('COMMIT;');
    dbCursorLock.exec('COMMIT;');
    dbCursorLock.close();
    openHubDbs.pop();
    dbCursor.exec('PRAGMA busy_timeout = 8000;');

    const tailHealthyPath = path.join(p22GoodDir, tailHealthy.proj, `${tailHealthy.slug}.md`);
    assert.equal(fs.existsSync(tailHealthyPath), false);
    assert.equal(dbCursor.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 121);

    // Call 1 with maxScan=100 scans items 1..100 & saves cursor; Call 2 resumes from cursor & flushes #121!
    const sweep1 = flushPendingMemoryExports(dbCursor, { bestEffort: true, maxScan: 100 });
    assert.equal(sweep1.flushed, 0);
    assert.ok(dbCursor.prepare("SELECT value FROM hub_meta WHERE key = 'memory_note_pending_export_cursor'").get()?.value);
    const sweep2 = flushPendingMemoryExports(dbCursor, { bestEffort: true, maxScan: 100 });
    assert.equal(sweep2.flushed, 1, 'persisted resume cursor must prevent starvation past maxScan');
    assert.equal(fs.existsSync(tailHealthyPath), true);
    assert.ok(fs.readFileSync(tailHealthyPath, 'utf8').includes('healthy-121-exported'));
    assert.equal(dbCursor.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 120);
    dbCursor.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 3. R40 P2-3: Path containing 'readonly-archive' is NOT misclassified as SQLITE_READONLY
    // -------------------------------------------------------------------------
    const p23DbPath = path.join(tmp.root, 'r41-p23-readonly-str.db');
    const p23Blocker = path.join(tmp.root, 'r41-p23-blocker');
    fs.writeFileSync(p23Blocker, 'blocker', 'utf8');
    const p23ReadonlyNamedBadDir = path.join(p23Blocker, 'readonly-archive', 'sub');
    const p23GoodDir = path.join(tmp.root, 'r41-p23-good');

    const roPairs = ['aaa', 'bbb'].map((suffix, idx) => {
      const proj = `r41-p23-${suffix}-${idx}`;
      const slug = `n-${suffix}`;
      const h = createHash('sha256').update(`${proj}\0${slug}`).digest('hex').slice(0, 24);
      return { proj, slug, h };
    }).sort((a, b) => a.h.localeCompare(b.h));

    const dbP23 = openHubDb(p23DbPath);
    openHubDbs.push(dbP23);
    dbP23.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbP23, {
      project: roPairs[0].proj,
      slug: roPairs[0].slug,
      title: 'Fail readonly path',
      content: 'blocked enotdir readonly-archive',
      memoryDir: p23ReadonlyNamedBadDir,
    });
    dbP23.exec('COMMIT;');

    const dbP23Lock = openHubDb(p23DbPath);
    openHubDbs.push(dbP23Lock);
    dbP23.exec('PRAGMA busy_timeout = 40;');
    let unsubRo = null;
    unsubRo = onDbTransactionSettled(dbP23, () => {
      if (unsubRo) {
        try { unsubRo(); } catch {}
        unsubRo = null;
      }
      dbP23Lock.exec('BEGIN IMMEDIATE;');
      dbP23Lock.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'test.r41_ro_lock',
        'codex',
        '{}',
        new Date().toISOString(),
      );
    });
    dbP23.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(dbP23, {
      project: roPairs[1].proj,
      slug: roPairs[1].slug,
      title: 'Healthy After Readonly Path',
      content: 'healthy-after-readonly-name',
      memoryDir: p23GoodDir,
    });
    dbP23.exec('COMMIT;');
    dbP23Lock.exec('COMMIT;');
    dbP23Lock.close();
    openHubDbs.pop();
    dbP23.exec('PRAGMA busy_timeout = 8000;');

    const roRes = flushPendingMemoryExports(dbP23, { bestEffort: true });
    assert.equal(roRes.flushed, 1, 'ENOTDIR on readonly-archive path must not abort sweep as SQLITE_READONLY');
    assert.equal(roRes.errors.length, 1);
    assert.ok(fs.readFileSync(path.join(p23GoodDir, roPairs[1].proj, `${roPairs[1].slug}.md`), 'utf8').includes('healthy-after-readonly-name'));
    dbP23.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // Main DB for P2-4 .. P3-2
    // -------------------------------------------------------------------------
    const db = openHubDb(tmp.dbPath);
    openHubDbs.push(db);

    // -------------------------------------------------------------------------
    // 4. R40 P2-4: Retrying createCollabRoom over unresolved ROOM_SCAFFOLD_CONFLICT preserves conflict & pending
    // -------------------------------------------------------------------------
    const p24RetryDir = path.join(tmp.ws, 'r41-p24-retry');
    fs.mkdirSync(p24RetryDir, { recursive: true });
    await createCollabRoom(db, {
      name: 'r41-p24-retry',
      projectDir: p24RetryDir,
      workspaceRoot: tmp.ws,
      goal: 'Conflict retry persistence',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    const p24Charter = path.join(fs.realpathSync(p24RetryDir), 'COLLAB-ROOM.md');
    fs.writeFileSync(p24Charter, '# Par', 'utf8');
    const p24LegacyToken = 'legretry000111';
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'room_create_token:room_r41-p24-retry',
      p24LegacyToken,
      new Date().toISOString(),
    );
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'room_pending_scaffold:room_r41-p24-retry',
      JSON.stringify({
        room_id: 'room_r41-p24-retry',
        room_dir: fs.realpathSync(p24RetryDir),
        root_abs: fs.realpathSync(tmp.ws),
        create_op_token: p24LegacyToken,
        write_agent_pointers: false,
        create_git_repo: false,
        dir_changed: false,
        needs_missing_file_reconcile: false,
        had_claims_before: false,
        had_room_log_before: false,
        prior_sibling_room_ids: [],
        created_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
    await assert.rejects(
      () => createCollabRoom(db, {
        name: 'r41-p24-retry',
        projectDir: p24RetryDir,
        workspaceRoot: tmp.ws,
        goal: 'Conflict retry persistence',
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      }),
      /ROOM_SCAFFOLD_CONFLICT/,
    );
    assert.equal(fs.readFileSync(p24Charter, 'utf8'), '# Par');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r41-p24-retry'").get().n, 1);

    // -------------------------------------------------------------------------
    // 5. R40 P2-5: Two rooms created in same empty dir inside one TX both complete cleanly
    // -------------------------------------------------------------------------
    const p25SharedEmptyDir = path.join(tmp.ws, 'r41-p25-shared');
    fs.mkdirSync(p25SharedEmptyDir, { recursive: true });
    db.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(db, {
      name: 'r41-p25-a',
      projectDir: p25SharedEmptyDir,
      workspaceRoot: tmp.ws,
      goal: 'Shared dir room A',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: true,
    });
    await createCollabRoom(db, {
      name: 'r41-p25-b',
      projectDir: p25SharedEmptyDir,
      workspaceRoot: tmp.ws,
      goal: 'Shared dir room B',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: true,
    });
    db.exec('COMMIT;');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN ('room_r41-p25-a', 'room_r41-p25-b')").get().n, 2);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') IN ('room_r41-p25-a', 'room_r41-p25-b')").get().n,
      2,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key IN ('room_pending_scaffold:room_r41-p25-a', 'room_pending_scaffold:room_r41-p25-b')").get().n, 0);
    assert.equal(fs.existsSync(path.join(p25SharedEmptyDir, 'COLLAB-ROOM.md')), true);
    assert.equal(fs.existsSync(path.join(p25SharedEmptyDir, 'CLAIMS.md')), true);
    assert.equal(fs.existsSync(path.join(p25SharedEmptyDir, 'ROOM-LOG.md')), true);

    // -------------------------------------------------------------------------
    // 6. R40 P2-6: Atomic Phase 3 room.scaffolded insert rolls back room_pending_scaffold deletion on error
    // -------------------------------------------------------------------------
    const p26Dir = path.join(tmp.ws, 'r41-p26-fail');
    fs.mkdirSync(p26Dir, { recursive: true });
    db.exec(`
      CREATE TRIGGER tmp_fail_r41_scaffold_ev BEFORE INSERT ON events
      WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r41-p26-fail'
      BEGIN
        SELECT RAISE(ABORT, 'inject room.scaffolded event insert failure');
      END;
    `);
    try {
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r41-p26-fail',
          projectDir: p26Dir,
          workspaceRoot: tmp.ws,
          goal: 'Atomic scaffolded event gate',
          confirmed: true,
          createGitRepo: true,
          writeAgentPointers: false,
        }),
        /inject room\.scaffolded event insert failure/,
      );
    } finally {
      db.exec('DROP TRIGGER IF EXISTS tmp_fail_r41_scaffold_ev;');
    }
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r41-p26-fail'").get().n,
      0,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r41-p26-fail'").get().n, 1);

    getRoomStatus(db, 'r41-p26-fail');
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r41-p26-fail'").get().n,
      1,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r41-p26-fail'").get().n, 0);

    // -------------------------------------------------------------------------
    // 7. R40 P2-7: Re-entrant memory.write listener calling getRoomStatus preserves strict SSE & hubBus ordering + Last-Event-ID resume
    // -------------------------------------------------------------------------
    const p27Dir = path.join(tmp.ws, 'r41-p27-sse');
    fs.mkdirSync(p27Dir, { recursive: true });
    const sseServer = createDashboardServer(db, {
      host: '127.0.0.1',
      port: 0,
      dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
    });
    serversToClose.push(sseServer);
    await new Promise((r) => sseServer.listen(0, '127.0.0.1', r));
    const ssePort = sseServer.address().port;

    const busObserved = [];
    busListener = (ev) => {
      if (
        (ev?.type === 'memory.write' && ev?.payload?.project === 'r41-p27-sse')
        || ((ev?.type === 'room.created' || ev?.type === 'room.scaffolded') && ev?.payload?.room_name === 'r41-p27-sse')
      ) {
        busObserved.push({ id: ev.id, type: ev.type });
      }
      if (ev?.type === 'memory.write' && ev?.payload?.project === 'r41-p27-sse') {
        getRoomStatus(db, 'room_r41-p27-sse');
      }
    };
    hubBus.on('hub-event', busListener);

    let liveSseText = '';
    const sseStreamPromise = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: ssePort,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${ssePort}` },
      }, (res) => {
        res.on('data', (chunk) => {
          liveSseText += chunk.toString('utf8');
          if (liveSseText.includes('room.scaffolded') && liveSseText.includes('r41-p27-sse')) {
            setTimeout(() => {
              req.destroy();
              resolve();
            }, 30);
          }
        });
      });
      req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      req.end();
    });
    await new Promise((r) => setTimeout(r, 80));

    await createCollabRoom(db, {
      name: 'r41-p27-sse',
      projectDir: p27Dir,
      workspaceRoot: tmp.ws,
      goal: 'SSE monotonic Last-Event-ID resume ordering',
      confirmed: true,
      createGitRepo: true,
      writeAgentPointers: false,
    });
    await sseStreamPromise;
    hubBus.off('hub-event', busListener);
    busListener = null;

    assert.deepEqual(
      busObserved.map((e) => e.type),
      ['memory.write', 'room.created', 'room.scaffolded'],
      'hubBus MUST deliver memory.write -> room.created -> room.scaffolded in strict ascending ID order',
    );
    assert.ok(busObserved[0].id < busObserved[1].id && busObserved[1].id < busObserved[2].id);

    // Parse SSE frames from liveSseText and verify Last-Event-ID resume from memory.write's SSE id replays BOTH room.created and room.scaffolded
    const ssePairs = [...liveSseText.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }))
      .filter((x) => (x.data.type === 'memory.write' && x.data.payload?.project === 'r41-p27-sse')
        || ((x.data.type === 'room.created' || x.data.type === 'room.scaffolded') && x.data.payload?.room_name === 'r41-p27-sse'));
    assert.deepEqual(ssePairs.map((x) => x.data.type), ['memory.write', 'room.created', 'room.scaffolded']);

    const resumeAfterMemId = ssePairs[0].sseId;
    const resumedText = await new Promise((resolve, reject) => {
      let buf = '';
      const req2 = http.request({
        host: '127.0.0.1',
        port: ssePort,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${ssePort}`, 'Last-Event-ID': resumeAfterMemId },
      }, (res) => {
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('room.scaffolded') && buf.includes('r41-p27-sse')) {
            req2.destroy();
            resolve(buf);
          }
        });
      });
      req2.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      req2.end();
    });
    assert.ok(resumedText.includes('room.created'), 'SSE Last-Event-ID resume must never skip room.created');
    assert.ok(resumedText.includes('room.scaffolded'));

    await sseServer.shutdown({ drainMs: 10 });
    serversToClose.pop();

    // -------------------------------------------------------------------------
    // 8. R40 P3-2: Empty pre-existing/concurrent .git directory must NOT report git_initialized=true
    // -------------------------------------------------------------------------
    const p32Dir = path.join(tmp.ws, 'r41-p32-git');
    fs.mkdirSync(p32Dir, { recursive: true });
    let failP32Once = true;
    const origMkdirP32 = fs.mkdirSync;
    fs.mkdirSync = function pauseP32(p, o) {
      if (failP32Once && path.resolve(String(p)) === path.resolve(path.join(p32Dir, 'inbox'))) {
        failP32Once = false;
        throw Object.assign(new Error('EBUSY pause before git'), { code: 'EBUSY' });
      }
      return origMkdirP32.call(fs, p, o);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(db, {
          name: 'r41-p32-git',
          projectDir: p32Dir,
          workspaceRoot: tmp.ws,
          goal: 'Empty .git directory rejection',
          confirmed: true,
          createGitRepo: true,
          writeAgentPointers: false,
        }),
        /EBUSY pause before git/,
      );
    } finally {
      fs.mkdirSync = origMkdirP32;
    }
    // Create an EMPTY invalid .git dir before recovery
    fs.mkdirSync(path.join(p32Dir, '.git'), { recursive: true });
    getRoomStatus(db, 'r41-p32-git');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r41-p32-git'").get().n, 0);
    const res32EmptyGit = JSON.parse(db.prepare("SELECT value FROM hub_meta WHERE key = 'room_create_result:room_r41-p32-git'").get().value);
    assert.equal(res32EmptyGit.git_initialized, false, 'empty .git directory must NOT report git_initialized=true');
    const ev32EmptyGit = db.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r41-p32-git'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(JSON.parse(ev32EmptyGit.payload_json).git_initialized, false);

    db.close();
    openHubDbs.length = 0;
  } finally {
    if (busListener) { try { hubBus.off('hub-event', busListener); } catch {} }
    for (const s of serversToClose) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 41/42 Adversarial Remediations (1 P1 + 5 P2 + 2 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r42-');
  const openHubDbs = [];
  const serversToClose = [];
  const busListeners = [];
  const memProjectsToClean = [
    'r42-cross-sse',
    'r42-leg-def',
    'r42-sib-a',
    'r42-sib-b',
    'r42-ignore',
    'r42-child-room',
  ];
  const origReadFileSync = fs.readFileSync;
  const origMkdirSync = fs.mkdirSync;
  const origRenameSync = fs.renameSync;
  const origLinkSync = fs.linkSync;

  const addBusListener = (fn) => {
    busListeners.push(fn);
    hubBus.on('hub-event', fn);
  };
  const removeBusListener = (fn) => {
    const idx = busListeners.indexOf(fn);
    if (idx !== -1) busListeners.splice(idx, 1);
    try { hubBus.off('hub-event', fn); } catch {}
  };

  try {
    // -------------------------------------------------------------------------
    // 1. R41 P1: Listener opening a new TX must NEVER deliver uncommitted/rolled-back events;
    //    only committed inner TX events deliver in ascending ID order.
    // -------------------------------------------------------------------------
    const p1DbPath = path.join(tmp.root, 'r42-p1-txbus.db');
    const dbP1 = openHubDb(p1DbPath);
    openHubDbs.push(dbP1);

    const p1Observed = [];
    let p1OpenedDraftTx = false;
    const p1Listener = (ev) => {
      if (String(ev?.type || '').startsWith('review.')) {
        p1Observed.push({ type: ev.type, id: ev.id, inTxAtDelivery: dbP1.isTransaction });
      }
      if (ev?.type === 'review.committed' && !p1OpenedDraftTx) {
        p1OpenedDraftTx = true;
        dbP1.exec('BEGIN IMMEDIATE;');
        logEvent(dbP1, { eventType: 'review.draft', actor: 'codex', payload: { rolled_back: true } });
        // Intentionally return WITHOUT committing review.draft!
      }
    };
    addBusListener(p1Listener);

    dbP1.exec('BEGIN IMMEDIATE;');
    logEvent(dbP1, { eventType: 'review.committed', actor: 'codex', payload: { ok: true } });
    dbP1.exec('COMMIT;');

    // Outer transaction ended; listener started a new TX that is STILL OPEN before rollback.
    assert.equal(dbP1.isTransaction, true);
    assert.deepEqual(p1Observed.map((x) => x.type), ['review.committed'], 'subscriber must NEVER receive uncommitted review.draft');
    assert.equal(p1Observed[0].inTxAtDelivery, false);

    dbP1.exec('ROLLBACK;');
    assert.equal(dbP1.isTransaction, false);
    assert.deepEqual(p1Observed.map((x) => x.type), ['review.committed'], 'rolled-back review.draft must NEVER deliver after ROLLBACK');
    assert.equal(dbP1.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'review.committed'").get().n, 1);
    assert.equal(dbP1.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'review.draft'").get().n, 0);
    removeBusListener(p1Listener);

    // Positive counterpart: if listener DOES commit inner TX before returning, followup delivers in order after committed2/3
    const p1PosObserved = [];
    let p1DidCommitFollowup = false;
    const p1PosListener = (ev) => {
      if (String(ev?.type || '').startsWith('review.')) {
        p1PosObserved.push({ type: ev.type, id: ev.id, inTx: dbP1.isTransaction });
      }
      if (ev?.type === 'review.committed2' && !p1DidCommitFollowup) {
        p1DidCommitFollowup = true;
        dbP1.exec('BEGIN IMMEDIATE;');
        logEvent(dbP1, { eventType: 'review.followup', actor: 'claude', payload: { committed: true } });
        dbP1.exec('COMMIT;');
      }
    };
    addBusListener(p1PosListener);
    dbP1.exec('BEGIN IMMEDIATE;');
    logEvent(dbP1, { eventType: 'review.committed2', actor: 'codex', payload: { seq: 1 } });
    logEvent(dbP1, { eventType: 'review.committed3', actor: 'codex', payload: { seq: 2 } });
    dbP1.exec('COMMIT;');
    assert.deepEqual(p1PosObserved.map((x) => x.type), ['review.committed2', 'review.committed3', 'review.followup']);
    assert.ok(p1PosObserved[0].id < p1PosObserved[1].id && p1PosObserved[1].id < p1PosObserved[2].id);
    assert.ok(p1PosObserved.every((x) => x.inTx === false));
    removeBusListener(p1PosListener);
    dbP1.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R41 P2: Two DB connections on same SQLite file serialize committed hubBus + SSE + Last-Event-ID resume
    // -------------------------------------------------------------------------
    const crossDbPath = path.join(tmp.root, 'r42-cross-conn.db');
    const crossDir = path.join(tmp.ws, 'r42-cross-sse');
    fs.mkdirSync(crossDir, { recursive: true });
    const dbConnA = openHubDb(crossDbPath);
    openHubDbs.push(dbConnA);
    const dbConnB = openHubDb(crossDbPath);
    openHubDbs.push(dbConnB);

    const sseServer2 = createDashboardServer(dbConnA, {
      host: '127.0.0.1',
      port: 0,
      dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
    });
    serversToClose.push(sseServer2);
    await new Promise((r) => sseServer2.listen(0, '127.0.0.1', r));
    const ssePort2 = sseServer2.address().port;

    const crossBusObs = [];
    let crossTriggered = false;
    const crossListener = (ev) => {
      const relevant = (ev?.type === 'memory.write' && ev?.payload?.project === 'r42-cross-sse')
        || ((ev?.type === 'room.created' || ev?.type === 'room.scaffolded') && ev?.payload?.room_name === 'r42-cross-sse')
        || ev?.type === 'r42.after_scaffold';
      if (relevant) crossBusObs.push({ id: ev.id, type: ev.type });
      if (ev?.type === 'memory.write' && ev?.payload?.project === 'r42-cross-sse' && !crossTriggered) {
        crossTriggered = true;
        getRoomStatus(dbConnB, 'room_r42-cross-sse');
      }
    };
    addBusListener(crossListener);

    let sseLiveBuf = '';
    let resolveConnected = null;
    const sseConnectedReady = new Promise((r) => { resolveConnected = r; });
    const sseFinished = new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: ssePort2,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${ssePort2}` },
      }, (res) => {
        res.on('data', (chunk) => {
          sseLiveBuf += chunk.toString('utf8');
          if (resolveConnected && sseLiveBuf.includes('"type":"connected"')) {
            const done = resolveConnected;
            resolveConnected = null;
            done();
          }
          if (sseLiveBuf.includes('r42.after_scaffold')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      req.end();
    });
    await sseConnectedReady;

    await createCollabRoom(dbConnA, {
      name: 'r42-cross-sse',
      projectDir: crossDir,
      workspaceRoot: tmp.ws,
      goal: 'Cross-connection SSE ordering gate',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: false,
    });
    logEvent(dbConnB, { eventType: 'r42.after_scaffold', actor: 'codex', payload: { seq: 4 } });
    await sseFinished;
    removeBusListener(crossListener);

    assert.deepEqual(
      crossBusObs.map((x) => x.type),
      ['memory.write', 'room.created', 'room.scaffolded', 'r42.after_scaffold'],
      'cross-connection hubBus must serialize events in strict ascending ID order',
    );
    assert.ok(crossBusObs[0].id < crossBusObs[1].id && crossBusObs[1].id < crossBusObs[2].id && crossBusObs[2].id < crossBusObs[3].id);

    const sseFrames = [...sseLiveBuf.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }))
      .filter((x) => (x.data.type === 'memory.write' && x.data.payload?.project === 'r42-cross-sse')
        || ((x.data.type === 'room.created' || x.data.type === 'room.scaffolded') && x.data.payload?.room_name === 'r42-cross-sse')
        || x.data.type === 'r42.after_scaffold');
    assert.deepEqual(
      sseFrames.map((x) => x.data.type),
      ['memory.write', 'room.created', 'room.scaffolded', 'r42.after_scaffold'],
      'live SSE stream must deliver room.created before room.scaffolded across connections',
    );

    const replayFrom = async (lastEventIdHdr, stopOn) => new Promise((resolve, reject) => {
      let buf = '';
      const r = http.request({
        host: '127.0.0.1',
        port: ssePort2,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${ssePort2}`, 'Last-Event-ID': lastEventIdHdr },
      }, (res) => {
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes(stopOn)) {
            r.destroy();
            resolve(buf);
          }
        });
      });
      r.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      r.end();
    });
    const replayedAfterMem = await replayFrom(sseFrames[0].sseId, 'r42.after_scaffold');
    const idxRoomCreated = replayedAfterMem.indexOf('room.created');
    const idxRoomScaffolded = replayedAfterMem.indexOf('room.scaffolded');
    const idxAfter = replayedAfterMem.indexOf('r42.after_scaffold');
    assert.ok(idxRoomCreated !== -1 && idxRoomScaffolded !== -1 && idxAfter !== -1);
    assert.ok(idxRoomCreated < idxRoomScaffolded && idxRoomScaffolded < idxAfter);

    const replayedAfterScaffold = await replayFrom(sseFrames[2].sseId, 'r42.after_scaffold');
    assert.ok(replayedAfterScaffold.includes('r42.after_scaffold'));

    await sseServer2.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbConnB.close();
    openHubDbs.pop();
    dbConnA.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 3. R41 P2: Legacy unverified backup lacking db_canonical_path & dir marker isolates first edit
    // -------------------------------------------------------------------------
    const legSrcDbPath = path.join(tmp.root, 'r42-leg-src.db');
    const legCopyDbPath = path.join(tmp.root, 'r42-leg-copy.db');
    const legExpDir = path.join(tmp.root, 'r42-leg-exp-mem');

    const dbLegSrc = openHubDb(legSrcDbPath);
    openHubDbs.push(dbLegSrc);
    writeMemoryNote(dbLegSrc, {
      project: 'r42-leg-def',
      slug: 'legacy-note',
      title: 'Source Def Title',
      content: 'source current default',
    });
    writeMemoryNote(dbLegSrc, {
      project: 'r42-leg-exp',
      slug: 'legacy-note',
      title: 'Source Exp Title',
      content: 'source current explicit',
      memoryDir: legExpDir,
    });
    dbLegSrc.close();
    openHubDbs.pop();

    const legDefFile = path.join(MEMORY_DIR, 'r42-leg-def', 'legacy-note.md');
    const legExpFile = path.join(legExpDir, 'r42-leg-exp', 'legacy-note.md');
    assert.ok(origReadFileSync(legDefFile, 'utf8').includes('source current default'));
    assert.ok(origReadFileSync(legExpFile, 'utf8').includes('source current explicit'));

    // Strip db_canonical_path & .collab-hub-db-owner.json to simulate a pre-R40 legacy DB + dir state, then copy
    const rawLeg = new DatabaseSync(legSrcDbPath);
    try {
      rawLeg.prepare("DELETE FROM hub_meta WHERE key = 'db_canonical_path'").run();
    } finally {
      rawLeg.close();
    }
    try { fs.unlinkSync(path.join(MEMORY_DIR, 'r42-leg-def', '.collab-hub-db-owner.json')); } catch {}
    try { fs.unlinkSync(path.join(legExpDir, 'r42-leg-exp', '.collab-hub-db-owner.json')); } catch {}
    fs.copyFileSync(legSrcDbPath, legCopyDbPath);

    const dbLegCopy = openHubDb(legCopyDbPath);
    openHubDbs.push(dbLegCopy);
    assert.equal(dbLegCopy.__collabHubOwnershipUnverified, true);
    writeMemoryNote(dbLegCopy, {
      project: 'r42-leg-def',
      slug: 'legacy-note',
      title: 'Copy Edited Def',
      content: 'edited in copy default',
    });
    assert.ok(origReadFileSync(legDefFile, 'utf8').includes('source current default'), 'legacy copy first edit without memoryDir must NOT overwrite source MEMORY_DIR');
    assert.equal(origReadFileSync(legDefFile, 'utf8').includes('edited in copy default'), false);
    const legCopyIsoFile = path.join(resolveIsolatedMemoryDir(dbLegCopy), 'r42-leg-def', 'legacy-note.md');
    assert.ok(origReadFileSync(legCopyIsoFile, 'utf8').includes('edited in copy default'));

    writeMemoryNote(dbLegCopy, {
      project: 'r42-leg-exp',
      slug: 'legacy-note',
      title: 'Copy Edited Exp',
      content: 'edited in copy explicit',
      memoryDir: legExpDir,
    });
    assert.ok(origReadFileSync(legExpFile, 'utf8').includes('source current explicit'), 'unverified legacy copy must NOT claim populated directory lacking owner marker');
    assert.equal(fs.existsSync(path.join(legExpDir, 'r42-leg-exp', '.collab-hub-db-owner.json')), false);
    assert.throws(
      () => flushPendingMemoryExports(dbLegCopy, { project: 'r42-leg-exp', slug: 'legacy-note', bestEffort: false }),
      /MEMORY_DIR_OWNER_UNVERIFIED/,
    );
    dbLegCopy.close();
    openHubDbs.pop();

    // Source operator can explicitly bind canonical ownership via bindDbCanonicalPath
    const dbLegBound = openHubDb(legSrcDbPath);
    openHubDbs.push(dbLegBound);
    assert.equal(dbLegBound.__collabHubOwnershipUnverified, true);
    bindDbCanonicalPath(dbLegBound);
    assert.equal(dbLegBound.__collabHubOwnershipUnverified, false);
    writeMemoryNote(dbLegBound, {
      project: 'r42-leg-exp',
      slug: 'legacy-note',
      title: 'Source Updated Exp',
      content: 'source authorized update',
      memoryDir: legExpDir,
    });
    assert.ok(origReadFileSync(legExpFile, 'utf8').includes('source authorized update'));
    dbLegBound.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 4. R41 P2: EBUSY & corrupt .collab-hub-db-owner.json must fail closed without rewriting marker
    // -------------------------------------------------------------------------
    const ebusyDbPath = path.join(tmp.root, 'r42-ebusy-owner.db');
    const ebusyMemDir = path.join(tmp.root, 'r42-ebusy-mem');
    const ebusyProjDir = path.join(ebusyMemDir, 'r42-ebusy');
    const ebusyOwnerPath = path.join(ebusyProjDir, '.collab-hub-db-owner.json');
    const ebusyNotePath = path.join(ebusyProjDir, 'n1.md');
    const dbEbusy = openHubDb(ebusyDbPath);
    openHubDbs.push(dbEbusy);

    writeMemoryNote(dbEbusy, {
      project: 'r42-ebusy',
      slug: 'n1',
      title: 'Ebusy V1',
      content: 'ebusy-v1-content',
      memoryDir: ebusyMemDir,
    });
    const origOwnerMarkerRaw = origReadFileSync(ebusyOwnerPath, 'utf8');

    let ebusyReadInterceptCount = 0;
    let ownerWriteAttemptedDuringEbusy = false;
    fs.readFileSync = function interceptOwnerRead(p, opt) {
      if (path.resolve(String(p)) === path.resolve(ebusyOwnerPath) && ebusyReadInterceptCount > 0) {
        ebusyReadInterceptCount -= 1;
        throw Object.assign(new Error('EBUSY: owner marker locked'), { code: 'EBUSY' });
      }
      return origReadFileSync.call(fs, p, opt);
    };
    fs.renameSync = function trackOwnerRename(src, dst) {
      if (ebusyReadInterceptCount >= 0 && path.resolve(String(dst)) === path.resolve(ebusyOwnerPath)) {
        ownerWriteAttemptedDuringEbusy = true;
      }
      return origRenameSync.call(fs, src, dst);
    };
    fs.linkSync = function trackOwnerLink(src, dst) {
      if (ebusyReadInterceptCount >= 0 && path.resolve(String(dst)) === path.resolve(ebusyOwnerPath)) {
        ownerWriteAttemptedDuringEbusy = true;
      }
      return origLinkSync.call(fs, src, dst);
    };
    try {
      ebusyReadInterceptCount = 1;
      writeMemoryNote(dbEbusy, {
        project: 'r42-ebusy',
        slug: 'n1',
        title: 'Ebusy V2',
        content: 'ebusy-v2-content',
        memoryDir: ebusyMemDir,
      });
      assert.equal(ownerWriteAttemptedDuringEbusy, false, 'EBUSY on owner marker read must NOT rewrite marker');
      assert.equal(origReadFileSync(ebusyOwnerPath, 'utf8'), origOwnerMarkerRaw);
      assert.ok(origReadFileSync(ebusyNotePath, 'utf8').includes('ebusy-v1-content'));
      assert.equal(dbEbusy.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 1);

      ebusyReadInterceptCount = 1;
      assert.throws(
        () => flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false }),
        (err) => err?.code === 'EBUSY',
      );
      assert.equal(ownerWriteAttemptedDuringEbusy, false);
    } finally {
      fs.readFileSync = origReadFileSync;
      fs.renameSync = origRenameSync;
      fs.linkSync = origLinkSync;
    }
    flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false });
    assert.ok(origReadFileSync(ebusyNotePath, 'utf8').includes('ebusy-v2-content'));
    assert.equal(dbEbusy.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 0);

    // Corrupt owner marker JSON must also fail closed without being overwritten
    fs.writeFileSync(ebusyOwnerPath, '{"broken":', 'utf8');
    writeMemoryNote(dbEbusy, {
      project: 'r42-ebusy',
      slug: 'n1',
      title: 'Ebusy V3',
      content: 'ebusy-v3-content',
      memoryDir: ebusyMemDir,
    });
    assert.equal(origReadFileSync(ebusyOwnerPath, 'utf8'), '{"broken":', 'corrupt owner marker must NOT be silently overwritten');
    assert.ok(origReadFileSync(ebusyNotePath, 'utf8').includes('ebusy-v2-content'));
    assert.throws(
      () => flushPendingMemoryExports(dbEbusy, { project: 'r42-ebusy', slug: 'n1', bestEffort: false }),
      (err) => err?.code === 'MEMORY_DIR_OWNER_UNREADABLE' && err?.cause instanceof SyntaxError,
    );
    dbEbusy.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 5. R41 P2: Pending sibling room B recovers cleanly after sibling A moves out of shared dir
    // -------------------------------------------------------------------------
    const sibDbPath = path.join(tmp.root, 'r42-sib-moveout.db');
    const sibSharedDir = path.join(tmp.ws, 'r42-sib-shared');
    const sibMovedDir = path.join(tmp.ws, 'r42-sib-moved');
    fs.mkdirSync(sibSharedDir, { recursive: true });
    fs.mkdirSync(sibMovedDir, { recursive: true });

    const dbSib = openHubDb(sibDbPath);
    openHubDbs.push(dbSib);
    dbSib.exec(`
      CREATE TRIGGER tmp_fail_r42_sib_b BEFORE INSERT ON events
      WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r42-sib-b'
      BEGIN
        SELECT RAISE(ABORT, 'inject sib b phase3 fail');
      END;
    `);
    dbSib.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(dbSib, {
      name: 'r42-sib-a',
      projectDir: sibSharedDir,
      workspaceRoot: tmp.ws,
      goal: 'Sibling A primary',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    await createCollabRoom(dbSib, {
      name: 'r42-sib-b',
      projectDir: sibSharedDir,
      workspaceRoot: tmp.ws,
      goal: 'Sibling B delayed recovery',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    dbSib.exec('COMMIT;');

    // A completes while B pauses in Phase 3 leaving B's room_pending_scaffold queued
    getRoomStatus(dbSib, 'room_r42-sib-a');
    assert.equal(dbSib.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r42-sib-a'").get().n, 0);
    assert.equal(dbSib.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r42-sib-b'").get().n, 1);

    dbSib.exec('DROP TRIGGER IF EXISTS tmp_fail_r42_sib_b;');
    // Move A out to a different directory BEFORE B recovers, then reopen DB
    await createCollabRoom(dbSib, {
      name: 'r42-sib-a',
      projectDir: sibMovedDir,
      workspaceRoot: tmp.ws,
      goal: 'Sibling A relocated',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    dbSib.close();
    openHubDbs.pop();

    const dbSibReopen = openHubDb(sibDbPath);
    openHubDbs.push(dbSibReopen);
    const sibBStatus = getRoomStatus(dbSibReopen, 'room_r42-sib-b');
    assert.equal(sibBStatus.scaffold_error, undefined);
    assert.equal(sibBStatus.room_dir, (fs.realpathSync.native || fs.realpathSync)(sibSharedDir));
    assert.equal(dbSibReopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r42-sib-b'").get().n, 0);
    assert.equal(
      dbSibReopen.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r42-sib-b'").get().n,
      1,
    );
    assert.equal(dbSibReopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_accepted_scaffold:%'").get().n, 0);
    dbSibReopen.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 6. R41 P2: RAISE(IGNORE) on room.scaffolded INSERT must fail closed (keep pending + no phantom bus event)
    // -------------------------------------------------------------------------
    const ignoreDbPath = path.join(tmp.root, 'r42-ignore-ev.db');
    const ignoreDir = path.join(tmp.ws, 'r42-ignore-dir');
    fs.mkdirSync(ignoreDir, { recursive: true });
    const dbIgnore = openHubDb(ignoreDbPath);
    openHubDbs.push(dbIgnore);

    const ignoreBusSeen = [];
    const ignoreBusFn = (ev) => {
      if (
        (ev?.type === 'room.scaffolded' && ev?.payload?.room_id === 'room_r42-ignore')
        || ev?.type === 'r42.ignored_ev'
      ) {
        ignoreBusSeen.push(ev);
      }
    };
    addBusListener(ignoreBusFn);

    dbIgnore.exec(`
      CREATE TRIGGER tmp_r42_ignore_scaffold BEFORE INSERT ON events
      WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r42-ignore'
      BEGIN
        SELECT RAISE(IGNORE);
      END;
      CREATE TRIGGER tmp_r42_ignore_custom BEFORE INSERT ON events
      WHEN NEW.event_type = 'r42.ignored_ev'
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);
    const ignoredLogEvId = logEvent(dbIgnore, { eventType: 'r42.ignored_ev', actor: 'codex', payload: { ignored: true } });
    assert.equal(ignoredLogEvId, 0);
    assert.equal(ignoreBusSeen.length, 0);

    await assert.rejects(
      () => createCollabRoom(dbIgnore, {
        name: 'r42-ignore',
        projectDir: ignoreDir,
        workspaceRoot: tmp.ws,
        goal: 'Ignore event insert gate',
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: false,
      }),
      /ROOM_SCAFFOLD_EVENT_NOT_INSERTED/,
    );
    assert.equal(ignoreBusSeen.length, 0, 'RAISE(IGNORE) must NEVER publish phantom room.scaffolded to hubBus');
    assert.equal(
      dbIgnore.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r42-ignore'").get().n,
      0,
    );
    assert.equal(dbIgnore.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r42-ignore'").get().n, 1);

    dbIgnore.exec('DROP TRIGGER IF EXISTS tmp_r42_ignore_scaffold; DROP TRIGGER IF EXISTS tmp_r42_ignore_custom;');
    dbIgnore.close();
    openHubDbs.pop();

    const dbIgnoreReopen = openHubDb(ignoreDbPath);
    openHubDbs.push(dbIgnoreReopen);
    getRoomStatus(dbIgnoreReopen, 'room_r42-ignore');
    assert.equal(
      dbIgnoreReopen.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r42-ignore'").get().n,
      1,
    );
    assert.equal(dbIgnoreReopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r42-ignore'").get().n, 0);
    removeBusListener(ignoreBusFn);
    dbIgnoreReopen.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 7. R41 P3: Empty .git inside an initialized parent git repo must NOT report git_initialized=true
    // -------------------------------------------------------------------------
    const parentGitDbPath = path.join(tmp.root, 'r42-parent-git.db');
    const parentRepoDir = path.join(tmp.ws, 'r42-parent-repo');
    const childRoomDir = path.join(parentRepoDir, 'r42-child-room');
    fs.mkdirSync(childRoomDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: parentRepoDir, encoding: 'utf8', windowsHide: true });

    const dbGit = openHubDb(parentGitDbPath);
    openHubDbs.push(dbGit);
    let pauseChildOnce = true;
    fs.mkdirSync = function pauseChildGit(p, o) {
      if (pauseChildOnce && path.resolve(String(p)) === path.resolve(path.join(childRoomDir, 'inbox'))) {
        pauseChildOnce = false;
        throw Object.assign(new Error('EBUSY child inbox pause'), { code: 'EBUSY' });
      }
      return origMkdirSync.call(fs, p, o);
    };
    try {
      await assert.rejects(
        () => createCollabRoom(dbGit, {
          name: 'r42-child-room',
          projectDir: childRoomDir,
          workspaceRoot: tmp.ws,
          goal: 'Parent repo false-positive guard',
          confirmed: true,
          createGitRepo: true,
          writeAgentPointers: false,
        }),
        /EBUSY child inbox pause/,
      );
    } finally {
      fs.mkdirSync = origMkdirSync;
    }
    origMkdirSync.call(fs, path.join(childRoomDir, '.git'), { recursive: true });
    getRoomStatus(dbGit, 'room_r42-child-room');
    const childResMeta = JSON.parse(dbGit.prepare("SELECT value FROM hub_meta WHERE key = 'room_create_result:room_r42-child-room'").get().value);
    assert.equal(childResMeta.git_initialized, false, 'empty child .git inside parent git repo must report git_initialized=false');
    const childEvRow = dbGit.prepare(`
      SELECT payload_json FROM events
      WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r42-child-room'
      ORDER BY id DESC LIMIT 1
    `).get();
    assert.equal(JSON.parse(childEvRow.payload_json).git_initialized, false);
    dbGit.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 8. R41 P3: Same-stem different-extension cloned copies (analysis.db vs analysis.sqlite) use distinct isolated dirs
    // -------------------------------------------------------------------------
    const extSeedDbPath = path.join(tmp.root, 'r42-ext-seed.db');
    const dbExtSeed = openHubDb(extSeedDbPath);
    openHubDbs.push(dbExtSeed);
    dbExtSeed.close();
    openHubDbs.pop();

    const copyExt1Path = path.join(tmp.root, 'analysis.db');
    const copyExt2Path = path.join(tmp.root, 'analysis.sqlite');
    fs.copyFileSync(extSeedDbPath, copyExt1Path);
    fs.copyFileSync(extSeedDbPath, copyExt2Path);

    const dbAnalysisDb = openHubDb(copyExt1Path);
    openHubDbs.push(dbAnalysisDb);
    const dbAnalysisSqlite = openHubDb(copyExt2Path);
    openHubDbs.push(dbAnalysisSqlite);
    assert.equal(dbAnalysisDb.__collabHubIsClonedCopy, true);
    assert.equal(dbAnalysisSqlite.__collabHubIsClonedCopy, true);
    assert.notEqual(resolveIsolatedMemoryDir(dbAnalysisDb), resolveIsolatedMemoryDir(dbAnalysisSqlite));

    const n1 = writeMemoryNote(dbAnalysisDb, {
      project: 'shared-proj',
      slug: 'note-from-db',
      title: 'Note DB',
      content: 'analysis-db-body',
    });
    const n2 = writeMemoryNote(dbAnalysisSqlite, {
      project: 'shared-proj',
      slug: 'note-from-sqlite',
      title: 'Note SQLite',
      content: 'analysis-sqlite-body',
    });
    assert.ok(origReadFileSync(n1.file_path, 'utf8').includes('analysis-db-body'));
    assert.ok(origReadFileSync(n2.file_path, 'utf8').includes('analysis-sqlite-body'));
    assert.equal(dbAnalysisDb.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 0);
    assert.equal(dbAnalysisSqlite.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'memory_note_pending_export:%'").get().n, 0);
    flushPendingMemoryExports(dbAnalysisDb, { bestEffort: false });
    flushPendingMemoryExports(dbAnalysisSqlite, { bestEffort: false });
    dbAnalysisSqlite.close();
    openHubDbs.pop();
    dbAnalysisDb.close();
    openHubDbs.pop();
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.mkdirSync = origMkdirSync;
    fs.renameSync = origRenameSync;
    fs.linkSync = origLinkSync;
    for (const fn of [...busListeners]) { try { hubBus.off('hub-event', fn); } catch {} }
    for (const s of serversToClose) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 42/43 Adversarial Remediations (2 P1 + 4 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r43-');
  const openHubDbs = [];
  const serversToClose = [];
  const busListeners = [];
  const memProjectsToClean = [
    'r43-bind-upgrade',
    'r43-sib-a',
    'r43-sib-b',
    'r43-ign-created',
    ...Array.from({ length: 18 }, (_, i) => `r43-sib-m${i + 1}`),
  ];
  const origArraySort = Array.prototype.sort;

  const addBusListener = (fn) => {
    busListeners.push(fn);
    hubBus.on('hub-event', fn);
  };
  const removeBusListener = (fn) => {
    const idx = busListeners.indexOf(fn);
    if (idx !== -1) busListeners.splice(idx, 1);
    try { hubBus.off('hub-event', fn); } catch {}
  };

  try {
    // -------------------------------------------------------------------------
    // 1. R42 P1-1: Independent DBs in the same process never cross-talk SSE streams or advance cursors
    // -------------------------------------------------------------------------
    const isoDbAPath = path.join(tmp.root, 'r43-iso-a.db');
    const isoDbBPath = path.join(tmp.root, 'r43-iso-b.db');
    const dbIsoA = openHubDb(isoDbAPath);
    openHubDbs.push(dbIsoA);
    const dbIsoB = openHubDb(isoDbBPath);
    openHubDbs.push(dbIsoB);

    const serverIsoA = createDashboardServer(dbIsoA, {
      host: '127.0.0.1',
      port: 0,
      dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
    });
    serversToClose.push(serverIsoA);
    await new Promise((r) => serverIsoA.listen(0, '127.0.0.1', r));
    const portIsoA = serverIsoA.address().port;

    let bufIsoA = '';
    let reqIsoA = null;
    let resolveConnIsoA = null;
    const readyConnIsoA = new Promise((r) => { resolveConnIsoA = r; });
    reqIsoA = http.request({
      host: '127.0.0.1',
      port: portIsoA,
      path: '/api/events/stream',
      headers: { Host: `127.0.0.1:${portIsoA}` },
    }, (res) => {
      res.on('data', (chunk) => {
        bufIsoA += chunk.toString('utf8');
        if (resolveConnIsoA && bufIsoA.includes('"type":"connected"')) {
          const done = resolveConnIsoA;
          resolveConnIsoA = null;
          done();
        }
      });
    });
    reqIsoA.on('error', () => {});
    reqIsoA.end();
    await readyConnIsoA;

    logEvent(dbIsoB, { eventType: 'r43.b_ev1', actor: 'codex', payload: { b: 1 } });
    logEvent(dbIsoB, { eventType: 'r43.b_ev2', actor: 'codex', payload: { b: 2 } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(bufIsoA.includes('r43.b_ev1'), false, 'DB B events must NEVER leak onto DB A SSE');
    assert.equal(bufIsoA.includes('r43.b_ev2'), false);
    assert.equal(bufIsoA.includes('id: e2-l0'), false);

    reqIsoA.destroy();
    const aFirstId = logEvent(dbIsoA, { eventType: 'r43.a_ev1', actor: 'codex', payload: { a: 1 } });
    assert.equal(aFirstId, 1);

    const aResumeBuf = await new Promise((resolve, reject) => {
      let buf = '';
      const req = http.request({
        host: '127.0.0.1',
        port: portIsoA,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${portIsoA}`, 'Last-Event-ID': 'e0-l0' },
      }, (res) => {
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('r43.a_ev1')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      req.end();
    });
    assert.ok(aResumeBuf.includes('id: e1-l0'));
    assert.equal(aResumeBuf.includes('r43.b_ev'), false);

    await serverIsoA.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbIsoB.close();
    openHubDbs.pop();
    dbIsoA.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R42 P1-2: Rolled-back & RAISE(IGNORE) task.log must NEVER leak to RAM, hubBus, or SSE
    // -------------------------------------------------------------------------
    const tlDbPath = path.join(tmp.root, 'r43-tasklog.db');
    const dbTl = openHubDb(tlDbPath);
    openHubDbs.push(dbTl);
    const tlNow = new Date().toISOString();
    dbTl.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r43_log', ?, 'codex', 'implementer', 'desktop-native', 'Log TX', 'P', 'running', ?, ?)
    `).run(tmp.proj, tlNow, tlNow);

    const serverTl = createDashboardServer(dbTl, {
      host: '127.0.0.1',
      port: 0,
      dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
    });
    serversToClose.push(serverTl);
    await new Promise((r) => serverTl.listen(0, '127.0.0.1', r));
    const portTl = serverTl.address().port;

    const tlBusSeen = [];
    const tlListener = (ev) => {
      if (ev?.type === 'task.log' && ev?.task_id === 't_r43_log') tlBusSeen.push(ev);
    };
    addBusListener(tlListener);

    let tlSseBuf = '';
    let resolveTlConn = null;
    const readyTlConn = new Promise((r) => { resolveTlConn = r; });
    const reqTl = http.request({
      host: '127.0.0.1',
      port: portTl,
      path: '/api/events/stream',
      headers: { Host: `127.0.0.1:${portTl}` },
    }, (res) => {
      res.on('data', (chunk) => {
        tlSseBuf += chunk.toString('utf8');
        if (resolveTlConn && tlSseBuf.includes('"type":"connected"')) {
          const done = resolveTlConn;
          resolveTlConn = null;
          done();
        }
      });
    });
    reqTl.on('error', () => {});
    reqTl.end();
    await readyTlConn;

    dbTl.exec('BEGIN IMMEDIATE;');
    appendTaskLog('t_r43_log', 'stdout', 'rolled-back-secret-line', dbTl);
    dbTl.exec('ROLLBACK;');

    dbTl.exec(`
      CREATE TRIGGER tmp_r43_ignore_tasklog BEFORE INSERT ON task_logs
      WHEN NEW.task_id = 't_r43_log' AND NEW.text = 'ignored-log-line'
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);
    try {
      appendTaskLog('t_r43_log', 'stdout', 'ignored-log-line', dbTl);
    } finally {
      dbTl.exec('DROP TRIGGER IF EXISTS tmp_r43_ignore_tasklog;');
    }

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(tlBusSeen.length, 0, 'rolled-back and ignored task.log must NEVER reach hubBus');
    assert.equal(tlSseBuf.includes('rolled-back-secret-line'), false);
    assert.equal(tlSseBuf.includes('ignored-log-line'), false);
    assert.equal(tlSseBuf.includes('id: e0-l1'), false);
    assert.equal(getTaskLogs('t_r43_log').logs.length, 0);
    assert.equal(dbTl.prepare("SELECT COUNT(*) AS n FROM task_logs WHERE task_id = 't_r43_log'").get().n, 0);

    appendTaskLog('t_r43_log', 'stdout', 'committed-real-log', dbTl);
    const tlWaitDeadline = Date.now() + 2000;
    while (!tlSseBuf.includes('committed-real-log') && Date.now() < tlWaitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    reqTl.destroy();
    assert.equal(tlBusSeen.length, 1);
    assert.equal(tlBusSeen[0].log_id, 1);
    assert.ok(tlSseBuf.includes('id: e0-l1'));
    assert.ok(tlSseBuf.includes('committed-real-log'));

    const tlResumeBuf = await new Promise((resolve, reject) => {
      let buf = '';
      const r2 = http.request({
        host: '127.0.0.1',
        port: portTl,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${portTl}`, 'Last-Event-ID': 'e0-l0' },
      }, (res) => {
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('committed-real-log')) {
            r2.destroy();
            resolve(buf);
          }
        });
      });
      r2.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      r2.end();
    });
    assert.ok(tlResumeBuf.includes('id: e0-l1'));
    assert.ok(tlResumeBuf.includes('committed-real-log'));

    removeBusListener(tlListener);
    await serverTl.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbTl.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 3. R42 P2-1: Cross-process event commit before local event never causes SSE resume gap
    // -------------------------------------------------------------------------
    const crossProcDbPath = path.join(tmp.root, 'r43-cross-proc.db');
    const dbCrossMain = openHubDb(crossProcDbPath);
    openHubDbs.push(dbCrossMain);

    const serverCross = createDashboardServer(dbCrossMain, {
      host: '127.0.0.1',
      port: 0,
      dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] },
    });
    serversToClose.push(serverCross);
    await new Promise((r) => serverCross.listen(0, '127.0.0.1', r));
    const portCross = serverCross.address().port;

    let crossProcSseBuf = '';
    let resolveCrossConn = null;
    const readyCrossConn = new Promise((r) => { resolveCrossConn = r; });
    const crossLiveDone = new Promise((resolve, reject) => {
      const r = http.request({
        host: '127.0.0.1',
        port: portCross,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${portCross}` },
      }, (res) => {
        res.on('data', (chunk) => {
          crossProcSseBuf += chunk.toString('utf8');
          if (resolveCrossConn && crossProcSseBuf.includes('"type":"connected"')) {
            const done = resolveCrossConn;
            resolveCrossConn = null;
            done();
          }
          if (crossProcSseBuf.includes('r43.local_ev2')) {
            r.destroy();
            resolve();
          }
        });
      });
      r.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      r.end();
    });
    await readyCrossConn;

    const dbUrl = pathToFileURL(path.resolve('src/db.mjs')).href;
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb, logEvent } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(crossProcDbPath)}); logEvent(cdb, { eventType: 'r43.child_ev1', actor: 'dsh', payload: { seq: 1 } }); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: crossProcDbPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'child-mem') },
    });

    // Synchronously publish local event id=2 BEFORE 450ms relay timer can run
    logEvent(dbCrossMain, { eventType: 'r43.local_ev2', actor: 'codex', payload: { seq: 2 } });
    await crossLiveDone;

    const crossFrames = [...crossProcSseBuf.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }))
      .filter((x) => x.data.type === 'r43.child_ev1' || x.data.type === 'r43.local_ev2');
    assert.deepEqual(crossFrames.map((x) => x.data.type), ['r43.child_ev1', 'r43.local_ev2']);
    assert.deepEqual(crossFrames.map((x) => x.sseId), ['e1-l0', 'e2-l0']);

    logEvent(dbCrossMain, { eventType: 'r43.local_ev3', actor: 'codex', payload: { seq: 3 } });
    const crossResumeBuf = await new Promise((resolve, reject) => {
      let buf = '';
      const r = http.request({
        host: '127.0.0.1',
        port: portCross,
        path: '/api/events/stream',
        headers: { Host: `127.0.0.1:${portCross}`, 'Last-Event-ID': 'e2-l0' },
      }, (res) => {
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('r43.local_ev3')) {
            r.destroy();
            resolve(buf);
          }
        });
      });
      r.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
      r.end();
    });
    assert.ok(crossResumeBuf.includes('id: e3-l0'));
    assert.ok(crossResumeBuf.includes('r43.local_ev3'));

    await serverCross.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbCrossMain.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 4. R42 P2-2: Explicit bindDbCanonicalPath refreshes sibling connections on same DB
    // -------------------------------------------------------------------------
    const bindDbPath = path.join(tmp.root, 'r43-bind.db');
    const seedBind = openHubDb(bindDbPath);
    seedBind.prepare("DELETE FROM hub_meta WHERE key = 'db_canonical_path'").run();
    seedBind.close();

    const connA = openHubDb(bindDbPath);
    openHubDbs.push(connA);
    const connB = openHubDb(bindDbPath);
    openHubDbs.push(connB);
    assert.equal(connA.__collabHubOwnershipUnverified, true);
    assert.equal(connB.__collabHubOwnershipUnverified, true);

    bindDbCanonicalPath(connA);
    assert.equal(connA.__collabHubOwnershipUnverified, false);

    const bindFirst = writeMemoryNote(connA, {
      project: 'r43-bind-upgrade',
      slug: 'demo',
      title: 'Bind Demo',
      content: 'first-bound-body',
    });
    const bindSecond = writeMemoryNote(connB, {
      project: 'r43-bind-upgrade',
      slug: 'demo',
      title: 'Bind Demo',
      content: 'second-sibling-body',
    });
    assert.equal(connB.__collabHubOwnershipUnverified, false);
    assert.equal(bindFirst.file_path, bindSecond.file_path);
    assert.ok(bindSecond.file_path.startsWith(path.resolve(MEMORY_DIR)));
    assert.ok(fs.readFileSync(bindSecond.file_path, 'utf8').includes('second-sibling-body'));
    assert.equal(connB.prepare("SELECT content FROM memory_notes WHERE project = 'r43-bind-upgrade' AND slug = 'demo'").get().content, 'second-sibling-body');
    connB.close();
    openHubDbs.pop();
    connA.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 5. R42 P2-3: 18+ sibling relocations never evict true on-disk charter fingerprint
    // -------------------------------------------------------------------------
    const sibDbPath = path.join(tmp.root, 'r43-sib18.db');
    const sibSharedDir = path.join(tmp.ws, 'r43-sib18-shared');
    fs.mkdirSync(sibSharedDir, { recursive: true });
    const dbSib18 = openHubDb(sibDbPath);
    openHubDbs.push(dbSib18);
    dbSib18.exec(`
      CREATE TRIGGER tmp_r43_fail_sib_b BEFORE INSERT ON events
      WHEN NEW.event_type = 'room.scaffolded' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r43-sib-b'
      BEGIN
        SELECT RAISE(ABORT, 'inject r43 sib b fail');
      END;
    `);
    dbSib18.exec('BEGIN IMMEDIATE;');
    await createCollabRoom(dbSib18, {
      name: 'r43-sib-a',
      projectDir: sibSharedDir,
      workspaceRoot: tmp.ws,
      goal: 'Original charter creator A',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    await createCollabRoom(dbSib18, {
      name: 'r43-sib-b',
      projectDir: sibSharedDir,
      workspaceRoot: tmp.ws,
      goal: 'Retained pending B',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    dbSib18.exec('COMMIT;');

    getRoomStatus(dbSib18, 'room_r43-sib-a');
    assert.equal(dbSib18.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r43-sib-b'").get().n, 1);

    const movedADir = path.join(tmp.ws, 'r43-sib-moved-a');
    fs.mkdirSync(movedADir, { recursive: true });
    await createCollabRoom(dbSib18, {
      name: 'r43-sib-a',
      projectDir: movedADir,
      workspaceRoot: tmp.ws,
      goal: 'A moved away',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });

    for (let i = 1; i <= 18; i += 1) {
      const mName = `r43-sib-m${i}`;
      await createCollabRoom(dbSib18, {
        name: mName,
        projectDir: sibSharedDir,
        workspaceRoot: tmp.ws,
        goal: `Churn sibling ${i}`,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: true,
      });
      const mMoved = path.join(tmp.ws, `r43-sib-moved-m${i}`);
      fs.mkdirSync(mMoved, { recursive: true });
      await createCollabRoom(dbSib18, {
        name: mName,
        projectDir: mMoved,
        workspaceRoot: tmp.ws,
        goal: `Churn sibling moved ${i}`,
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: true,
      });
    }

    dbSib18.exec('DROP TRIGGER IF EXISTS tmp_r43_fail_sib_b;');
    dbSib18.close();
    openHubDbs.pop();

    const dbSib18Reopen = openHubDb(sibDbPath);
    openHubDbs.push(dbSib18Reopen);
    const bRecovered = getRoomStatus(dbSib18Reopen, 'room_r43-sib-b');
    assert.equal(bRecovered.scaffold_error, undefined);
    assert.equal(dbSib18Reopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r43-sib-b'").get().n, 0);
    assert.equal(
      dbSib18Reopen.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.scaffolded' AND json_extract(payload_json, '$.room_id') = 'room_r43-sib-b'").get().n,
      1,
    );
    assert.equal(dbSib18Reopen.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_accepted_scaffold:room_r43-sib-b:%'").get().n, 0);
    dbSib18Reopen.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 6. R42 P2-4: RAISE(IGNORE) on room.created rolls back room, pending scaffold & files
    // -------------------------------------------------------------------------
    const ignCreatedDbPath = path.join(tmp.root, 'r43-ign-created.db');
    const ignCreatedDir = path.join(tmp.ws, 'r43-ign-created-dir');
    fs.mkdirSync(ignCreatedDir, { recursive: true });
    const dbIgnCreated = openHubDb(ignCreatedDbPath);
    openHubDbs.push(dbIgnCreated);
    dbIgnCreated.exec(`
      CREATE TRIGGER tmp_r43_ign_room_created BEFORE INSERT ON events
      WHEN NEW.event_type = 'room.created' AND json_extract(NEW.payload_json, '$.room_id') = 'room_r43-ign-created'
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);
    await assert.rejects(
      () => createCollabRoom(dbIgnCreated, {
        name: 'r43-ign-created',
        projectDir: ignCreatedDir,
        workspaceRoot: tmp.ws,
        goal: 'Ignore room.created gate',
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: true,
      }),
      /ROOM_CREATED_EVENT_NOT_INSERTED/,
    );
    assert.equal(dbIgnCreated.prepare("SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id = 'room_r43-ign-created'").get().n, 0);
    assert.equal(dbIgnCreated.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key = 'room_pending_scaffold:room_r43-ign-created'").get().n, 0);
    assert.equal(dbIgnCreated.prepare("SELECT COUNT(*) AS n FROM events WHERE json_extract(payload_json, '$.room_id') = 'room_r43-ign-created'").get().n, 0);
    assert.equal(fs.existsSync(path.join(ignCreatedDir, 'COLLAB-ROOM.md')), false);
    dbIgnCreated.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 7. R42 P3: Batch commit of 512 events drains linearly without O(n^2) re-sorting
    // -------------------------------------------------------------------------
    const perfDbPath = path.join(tmp.root, 'r43-perf.db');
    const dbPerf = openHubDb(perfDbPath);
    openHubDbs.push(dbPerf);
    const seenPerfIds = [];
    const perfListener = (ev) => {
      if (ev?.type === 'r43.perf_batch') seenPerfIds.push(Number(ev.id || 0));
    };
    addBusListener(perfListener);

    dbPerf.exec('BEGIN IMMEDIATE;');
    for (let i = 0; i < 512; i += 1) {
      logEvent(dbPerf, { eventType: 'r43.perf_batch', actor: 'codex', payload: { idx: i } });
    }
    let sortCalls = 0;
    let cmpCalls = 0;
    Array.prototype.sort = function instrumentedSort(cmp) {
      sortCalls += 1;
      if (typeof cmp !== 'function') return origArraySort.call(this);
      return origArraySort.call(this, (a, b) => {
        cmpCalls += 1;
        return cmp(a, b);
      });
    };
    try {
      dbPerf.exec('COMMIT;');
    } finally {
      Array.prototype.sort = origArraySort;
    }
    assert.equal(seenPerfIds.length, 512);
    for (let i = 1; i < seenPerfIds.length; i += 1) {
      assert.ok(seenPerfIds[i] > seenPerfIds[i - 1], '512 batch events must deliver strictly ascending');
    }
    assert.ok(cmpCalls < 5000, `expected O(n) drain comparisons < 5000, got ${cmpCalls} across ${sortCalls} sorts`);
    removeBusListener(perfListener);
    dbPerf.close();
    openHubDbs.pop();
  } finally {
    Array.prototype.sort = origArraySort;
    for (const fn of [...busListeners]) { try { hubBus.off('hub-event', fn); } catch {} }
    for (const s of serversToClose) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 43/44 Adversarial Remediations (3 P1 + 3 P2 + 1 P3 Fixes)', async () => {
  const tmp = makeTempWorkspace('collabhub-r44-');
  const openHubDbs = [];
  const serversToClose = [];
  const stopHandles = [];
  const busListeners = [];
  const memProjectsToClean = ['r44-move-a', 'r44-move-b'];
  const origReadFileSync = fs.readFileSync;

  const addBusListener = (fn) => {
    busListeners.push(fn);
    hubBus.on('hub-event', fn);
  };
  const removeBusListener = (fn) => {
    const idx = busListeners.indexOf(fn);
    if (idx !== -1) busListeners.splice(idx, 1);
    try { hubBus.off('hub-event', fn); } catch {}
  };

  const httpGetJson = (port, urlPath) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end();
  });

  const openSseStream = (port, headers = {}) => {
    let buf = '';
    let reqRef = null;
    let resolveConnected = null;
    const connectedPromise = new Promise((r) => { resolveConnected = r; });
    reqRef = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/events/stream',
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (resolveConnected && buf.includes('"type":"connected"')) {
          const done = resolveConnected;
          resolveConnected = null;
          done();
        }
      });
    });
    reqRef.on('error', () => {});
    reqRef.end();
    return {
      ready: connectedPromise,
      getText: () => buf,
      close: () => { try { reqRef.destroy(); } catch {} },
      waitFor: async (substr, timeoutMs = 4000) => {
        const dl = Date.now() + timeoutMs;
        while (!buf.includes(substr) && Date.now() < dl) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(buf.includes(substr), `Timed out waiting for SSE substring: ${substr}`);
        return buf;
      },
    };
  };

  try {
    // -------------------------------------------------------------------------
    // 1. R43 P1-1: getTaskLogs & /api/tasks/logs isolate RAM cache per DB stream
    // -------------------------------------------------------------------------
    const logIsoAPath = path.join(tmp.root, 'r44-log-a.db');
    const logIsoBPath = path.join(tmp.root, 'r44-log-b.db');
    const dbLogA = openHubDb(logIsoAPath);
    openHubDbs.push(dbLogA);
    const dbLogB = openHubDb(logIsoBPath);
    openHubDbs.push(dbLogB);

    const nowIso = new Date().toISOString();
    const insTaskSql = `
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r44_shared', ?, 'codex', 'implementer', 'desktop-native', 'Shared ID', 'P', 'running', ?, ?)
    `;
    dbLogA.prepare(insTaskSql).run(tmp.proj, nowIso, nowIso);
    dbLogB.prepare(insTaskSql).run(tmp.proj, nowIso, nowIso);

    appendTaskLog('t_r44_shared', 'stdout', 'only-in-db-b-secret', dbLogB);
    assert.deepEqual(getTaskLogs('t_r44_shared', dbLogA).logs, [], 'getTaskLogs(id, dbA) must NEVER return DB B RAM logs');
    assert.equal(getTaskLogs('t_r44_shared', dbLogB).logs.length, 1);
    assert.equal(getTaskLogs('t_r44_shared', dbLogB).logs[0].text, 'only-in-db-b-secret');

    const srvLogA = createDashboardServer(dbLogA, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvLogA);
    await new Promise((r) => srvLogA.listen(0, '127.0.0.1', r));
    const portLogA = srvLogA.address().port;
    const httpLogARes = await httpGetJson(portLogA, '/api/tasks/logs?task_id=t_r44_shared');
    assert.equal(httpLogARes.status, 200);
    assert.deepEqual(httpLogARes.data.logs, []);

    await srvLogA.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbLogB.close();
    openHubDbs.pop();
    dbLogA.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 2. R43 P1-2: HTTP /api/tasks/logs & /api/tasks/:id never expose uncommitted/rolled-back logs
    // -------------------------------------------------------------------------
    for (const isMem of [false, true]) {
      const txLogDb = openHubDb(isMem ? ':memory:' : path.join(tmp.root, 'r44-tx-logs.db'));
      openHubDbs.push(txLogDb);
      const tNow = new Date().toISOString();
      txLogDb.prepare(`
        INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
        VALUES ('t_r44_tx_log', ?, 'codex', 'implementer', 'desktop-native', 'TX Log', 'P', 'running', ?, ?)
      `).run(tmp.proj, tNow, tNow);

      const srvTxLog = createDashboardServer(txLogDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
      serversToClose.push(srvTxLog);
      await new Promise((r) => srvTxLog.listen(0, '127.0.0.1', r));
      const portTxLog = srvTxLog.address().port;

      txLogDb.exec('BEGIN IMMEDIATE;');
      appendTaskLog('t_r44_tx_log', 'stdout', 'draft-fixture', txLogDb);

      const midLogs = await httpGetJson(portTxLog, '/api/tasks/logs?task_id=t_r44_tx_log');
      assert.equal(midLogs.status, 200);
      assert.deepEqual(midLogs.data.logs, [], `open TX draft-fixture must NOT leak on isMem=${isMem} /api/tasks/logs`);

      const midDetail = await httpGetJson(portTxLog, '/api/tasks/t_r44_tx_log');
      assert.equal(midDetail.status, 200);
      assert.deepEqual(midDetail.data.live_logs.logs, [], `open TX draft-fixture must NOT leak on isMem=${isMem} /api/tasks/:id`);
      assert.deepEqual(getTaskLogs('t_r44_tx_log', txLogDb).logs, []);

      txLogDb.exec('ROLLBACK;');
      const postRbLogs = await httpGetJson(portTxLog, '/api/tasks/logs?task_id=t_r44_tx_log');
      assert.deepEqual(postRbLogs.data.logs, []);

      appendTaskLog('t_r44_tx_log', 'stdout', 'committed-fixture', txLogDb);
      const postCommitDetail = await httpGetJson(portTxLog, '/api/tasks/t_r44_tx_log');
      assert.equal(postCommitDetail.data.live_logs.logs.length, 1);
      assert.equal(postCommitDetail.data.live_logs.logs[0].text, 'committed-fixture');

      await srvTxLog.shutdown({ drainMs: 10 });
      serversToClose.pop();
      txLogDb.close();
      openHubDbs.pop();
    }

    // -------------------------------------------------------------------------
    // 3. R43 P1-3: Triggers & Webhooks ignore events from other DB streams
    // -------------------------------------------------------------------------
    const autoDbAPath = path.join(tmp.root, 'r44-auto-a.db');
    const autoDbBPath = path.join(tmp.root, 'r44-auto-b.db');
    const dbAutoA = openHubDb(autoDbAPath);
    openHubDbs.push(dbAutoA);
    const dbAutoB = openHubDb(autoDbBPath);
    openHubDbs.push(dbAutoB);

    const trgA = saveTrigger(dbAutoA, {
      triggerId: 'trg_r44_iso',
      name: 'R44 Cross DB Trigger',
      kind: 'event',
      action: 'validate_merge_queue',
      eventMatch: 'r44.auto_match',
      enabled: true,
    });
    await saveWebhook(dbAutoA, {
      webhookId: 'wh_r44_iso',
      name: 'R44 Cross DB Hook',
      url: 'https://example.invalid/r44-hook',
      events: ['r44.auto_match'],
      enabled: true,
    }, { validateUrl: async () => ({ pinnedAddress: '93.184.216.34' }) });

    let webhookQueriesOnA = 0;
    const origPrepA = dbAutoA.prepare.bind(dbAutoA);
    dbAutoA.prepare = function spyPrepA(sql) {
      if (String(sql).includes('FROM webhooks')) webhookQueriesOnA += 1;
      return origPrepA(sql);
    };

    const schedA = startTriggerScheduler(dbAutoA, { workspaceRoot: tmp.ws });
    stopHandles.push(schedA);
    const hookDispA = startWebhookDispatcher(dbAutoA, {});
    stopHandles.push(hookDispA);

    logEvent(dbAutoB, { eventType: 'r44.auto_match', actor: 'codex', payload: { source: 'dbB' } });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      dbAutoA.prepare('SELECT run_count FROM automation_triggers WHERE trigger_id = ?').get(trgA.trigger_id).run_count,
      0,
      'DB B events must NEVER fire DB A triggers',
    );
    assert.equal(webhookQueriesOnA, 0, 'DB B events must NEVER evaluate DB A webhooks');

    logEvent(dbAutoA, { eventType: 'r44.auto_match', actor: 'codex', payload: { source: 'dbA' } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      dbAutoA.prepare('SELECT run_count FROM automation_triggers WHERE trigger_id = ?').get(trgA.trigger_id).run_count,
      1,
    );
    assert.equal(webhookQueriesOnA >= 1, true);

    hookDispA.stop();
    schedA.stop();
    stopHandles.length = 0;
    dbAutoB.close();
    openHubDbs.pop();
    dbAutoA.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 4. R43 P2-1: Cross-process backlog > 2000 emits sync.reset before advancing cursor
    // -------------------------------------------------------------------------
    const capDbPath = path.join(tmp.root, 'r44-cap2001.db');
    const dbCap = openHubDb(capDbPath);
    openHubDbs.push(dbCap);
    const srvCap = createDashboardServer(dbCap, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvCap);
    await new Promise((r) => srvCap.listen(0, '127.0.0.1', r));
    const portCap = srvCap.address().port;

    const sseCap = openSseStream(portCap);
    await sseCap.ready;

    const dbUrl = pathToFileURL(path.resolve('src/db.mjs')).href;
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(capDbPath)}); const now = new Date().toISOString(); cdb.exec('BEGIN IMMEDIATE;'); const ins = cdb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)'); for (let i = 1; i <= 2001; i++) ins.run('r44.child_bulk', 'dsh', JSON.stringify({ i }), now); cdb.exec('COMMIT;'); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: capDbPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'child-cap-mem') },
    });

    const id2002 = logEvent(dbCap, { eventType: 'r44.after_2001', actor: 'codex', payload: { seq: 2002 } });
    assert.equal(id2002, 2002);
    const capSseText = await sseCap.waitFor('r44.after_2001');
    sseCap.close();

    const capFrames = [...capSseText.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }));
    const resetIdx = capFrames.findIndex((f) => f.data.type === 'sync.reset' && f.data.reason === 'catchup_cap_exceeded');
    const afterIdx = capFrames.findIndex((f) => f.data.type === 'r44.after_2001');
    assert.ok(resetIdx !== -1, 'catchup > 2000 must emit sync.reset instead of silently skipping 2001');
    assert.equal(capFrames[resetIdx].sseId, 'e2001-l0');
    assert.ok(resetIdx < afterIdx);
    assert.equal(capFrames[afterIdx].sseId, 'e2002-l0');

    await srvCap.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbCap.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 5. R43 P2-2: Re-entrant local write during startDbRelay remote replay queues behind remote batch
    // -------------------------------------------------------------------------
    const reentDbPath = path.join(tmp.root, 'r44-relay-reent.db');
    const dbReent = openHubDb(reentDbPath);
    openHubDbs.push(dbReent);
    const srvReent = createDashboardServer(dbReent, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvReent);
    await new Promise((r) => srvReent.listen(0, '127.0.0.1', r));
    const portReent = srvReent.address().port;

    const sseReent = openSseStream(portReent);
    await sseReent.ready;

    let didReent3 = false;
    const reentBusFn = (ev) => {
      if (ev?.type === 'r44.rem1' && ev?.remote_replayed && !didReent3) {
        didReent3 = true;
        logEvent(dbReent, { eventType: 'r44.reent3', actor: 'codex', payload: { seq: 3 } });
      }
    };
    addBusListener(reentBusFn);

    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb, logEvent } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(reentDbPath)}); cdb.exec('BEGIN IMMEDIATE;'); logEvent(cdb, { eventType: 'r44.rem1', actor: 'dsh', payload: { s: 1 } }); logEvent(cdb, { eventType: 'r44.rem2', actor: 'dsh', payload: { s: 2 } }); cdb.exec('COMMIT;'); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: reentDbPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'child-reent-mem') },
    });

    const reentText = await sseReent.waitFor('r44.reent3', 5000);
    sseReent.close();
    removeBusListener(reentBusFn);

    const reentFrames = [...reentText.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }))
      .filter((f) => ['r44.rem1', 'r44.rem2', 'r44.reent3'].includes(f.data.type));
    assert.deepEqual(reentFrames.map((f) => f.data.type), ['r44.rem1', 'r44.rem2', 'r44.reent3']);
    assert.deepEqual(reentFrames.map((f) => f.sseId), ['e1-l0', 'e2-l0', 'e3-l0']);

    logEvent(dbReent, { eventType: 'r44.ev4', actor: 'codex', payload: { s: 4 } });
    const sseReentResume = openSseStream(portReent, { 'Last-Event-ID': 'e3-l0' });
    await sseReentResume.waitFor('r44.ev4');
    sseReentResume.close();

    await srvReent.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbReent.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 6. R43 P2-3: Two Dashboards on the same DB never duplicate remote replay
    // -------------------------------------------------------------------------
    const dupDashPath = path.join(tmp.root, 'r44-two-dash.db');
    const dbTwoDash = openHubDb(dupDashPath);
    openHubDbs.push(dbTwoDash);

    const dash1 = createDashboardServer(dbTwoDash, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(dash1);
    const dash2 = createDashboardServer(dbTwoDash, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(dash2);
    await new Promise((r) => dash1.listen(0, '127.0.0.1', r));
    await new Promise((r) => dash2.listen(0, '127.0.0.1', r));
    const portD1 = dash1.address().port;

    const busRemoteSeen = [];
    const twoDashBusFn = (ev) => {
      if (ev?.type === 'r44.ext1' && ev?.remote_replayed) busRemoteSeen.push(ev);
    };
    addBusListener(twoDashBusFn);

    const sseD1 = openSseStream(portD1);
    await sseD1.ready;

    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb, logEvent } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(dupDashPath)}); logEvent(cdb, { eventType: 'r44.ext1', actor: 'dsh', payload: { ext: 1 } }); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: dupDashPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'child-two-dash-mem') },
    });

    logEvent(dbTwoDash, { eventType: 'r44.loc2', actor: 'codex', payload: { loc: 2 } });
    logEvent(dbTwoDash, { eventType: 'r44.loc3', actor: 'codex', payload: { loc: 3 } });
    await sseD1.waitFor('r44.loc3');
    await new Promise((r) => setTimeout(r, 600));
    const d1Text = sseD1.getText();
    sseD1.close();
    removeBusListener(twoDashBusFn);

    const d1Frames = [...d1Text.matchAll(/id: (e\d+-l\d+)\ndata: ([^\n]+)/g)]
      .map((m) => ({ sseId: m[1], data: JSON.parse(m[2]) }))
      .filter((f) => ['r44.ext1', 'r44.loc2', 'r44.loc3'].includes(f.data.type));
    assert.deepEqual(d1Frames.map((f) => f.data.type), ['r44.ext1', 'r44.loc2', 'r44.loc3']);
    assert.deepEqual(d1Frames.map((f) => f.sseId), ['e1-l0', 'e2-l0', 'e3-l0']);
    assert.equal(busRemoteSeen.length, 1, 'two Dashboards on one DB must emit remote event onto hubBus once');

    await dash2.shutdown({ drainMs: 10 });
    serversToClose.pop();
    await dash1.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbTwoDash.close();
    openHubDbs.pop();

    // -------------------------------------------------------------------------
    // 7. R43 P3: Moving completed room out with 0 pending siblings skips reading COLLAB-ROOM.md
    // -------------------------------------------------------------------------
    const moveDbPath = path.join(tmp.root, 'r44-no-pending-read.db');
    const sharedCompletedDir = path.join(tmp.ws, 'r44-completed-shared');
    const movedTargetDir = path.join(tmp.ws, 'r44-moved-target');
    fs.mkdirSync(sharedCompletedDir, { recursive: true });
    fs.mkdirSync(movedTargetDir, { recursive: true });

    const dbMove = openHubDb(moveDbPath);
    openHubDbs.push(dbMove);
    await createCollabRoom(dbMove, {
      name: 'r44-move-a',
      projectDir: sharedCompletedDir,
      workspaceRoot: tmp.ws,
      goal: 'Completed A',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    await createCollabRoom(dbMove, {
      name: 'r44-move-b',
      projectDir: sharedCompletedDir,
      workspaceRoot: tmp.ws,
      goal: 'Completed B',
      confirmed: true,
      createGitRepo: false,
      writeAgentPointers: true,
    });
    assert.equal(dbMove.prepare("SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_pending_scaffold:%'").get().n, 0);

    const charterFile = path.join(sharedCompletedDir, 'COLLAB-ROOM.md');
    fs.writeFileSync(charterFile, `# Custom Large Charter\n${'x'.repeat(65536)}\n`, 'utf8');

    let charterReadCount = 0;
    fs.readFileSync = function spyCharterRead(p, opt) {
      if (path.resolve(String(p)) === path.resolve(charterFile)) {
        charterReadCount += 1;
      }
      return origReadFileSync.call(fs, p, opt);
    };
    try {
      await createCollabRoom(dbMove, {
        name: 'r44-move-a',
        projectDir: movedTargetDir,
        workspaceRoot: tmp.ws,
        goal: 'Moved A',
        confirmed: true,
        createGitRepo: false,
        writeAgentPointers: true,
      });
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    assert.equal(charterReadCount, 0, 'moving completed room when 0 siblings are pending must NOT read source COLLAB-ROOM.md');
    dbMove.close();
    openHubDbs.pop();
  } finally {
    fs.readFileSync = origReadFileSync;
    for (const h of stopHandles) { try { h.stop?.(); } catch {} }
    for (const fn of [...busListeners]) { try { hubBus.off('hub-event', fn); } catch {} }
    for (const s of serversToClose) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    for (const proj of memProjectsToClean) {
      try { fs.rmSync(path.join(MEMORY_DIR, proj), { recursive: true, force: true }); } catch {}
    }
    tmp.cleanup();
  }
});

test('v3.2 Codex Round 44/45 Convergence & Token/Cache Quality Gates', async () => {
  const tmp = makeTempWorkspace('collabhub-r45-');
  const openHubDbs = [];
  const serversToClose = [];
  const busListeners = [];
  const activeCleanups = [];
  const addBusListener = (fn) => {
    busListeners.push(fn);
    hubBus.on('hub-event', fn);
  };
  const removeBusListener = (fn) => {
    const idx = busListeners.indexOf(fn);
    if (idx !== -1) busListeners.splice(idx, 1);
    try { hubBus.off('hub-event', fn); } catch {}
  };

  const httpGetJson = (port, urlPath) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end();
  });

  const openSseStream = (port, headers = {}) => {
    let buf = '';
    let reqRef = null;
    let resolveConnected = null;
    const connectedPromise = new Promise((r) => { resolveConnected = r; });
    reqRef = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/events/stream',
      headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      res.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (resolveConnected && buf.includes('"type":"connected"')) {
          const done = resolveConnected;
          resolveConnected = null;
          done();
        }
      });
    });
    reqRef.on('error', () => {});
    reqRef.end();
    return {
      ready: connectedPromise,
      getText: () => buf,
      close: () => { try { reqRef.destroy(); } catch {} },
      waitFor: async (substr, timeoutMs = 4500) => {
        const dl = Date.now() + timeoutMs;
        while (!buf.includes(substr) && Date.now() < dl) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(buf.includes(substr), `Timed out waiting for SSE substring: ${substr}`);
        return buf;
      },
    };
  };

  try {
    // -------------------------------------------------------------------------
    // 1. R44 P1: ACTIVE_RUNS isolation across DB streams
    // -------------------------------------------------------------------------
    const dbRunA = openHubDb(path.join(tmp.root, 'r45-run-a.db'));
    const dbRunB = openHubDb(path.join(tmp.root, 'r45-run-b.db'));
    openHubDbs.push(dbRunA, dbRunB);

    const cliCfg = {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      prompt_mode: 'stdin',
      timeout_s: 30,
    };
    for (const d of [dbRunA, dbRunB]) {
      registerAgent(d, {
        agentId: 'slow-cli',
        name: 'Slow CLI',
        driver: 'generic-cli',
        roles: ['implementer', 'tester'],
        config: cliCfg,
      });
      upsertMemberStatus(d, { member: 'slow-cli', channel: 'generic-cli', state: 'online', detail: 'ready' });
    }

    const nowIso = new Date().toISOString();
    dbRunA.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r45_shared', ?, 'codex', 'implementer', 'desktop-native', 'DB A Task', 'P', 'running', ?, ?)
    `).run(tmp.proj, nowIso, nowIso);

    await dispatchBackgroundTask(dbRunB, {
      taskId: 't_r45_shared',
      member: 'slow-cli',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'DB B Live Subprocess',
      prompt: 'Hold',
      asyncRun: true,
      waitSec: 0,
    }, { workspaceRoot: tmp.ws });
    activeCleanups.push(() => cancelTask(dbRunB, 't_r45_shared', { reason: 'cleanup B', force: true }));

    assert.equal(getTaskLogs('t_r45_shared', dbRunA).active, false, 'DB B live run must NOT make DB A active=true');
    assert.equal(getTaskLogs('t_r45_shared', dbRunB).active, true);

    await assert.rejects(
      () => cancelTask(dbRunA, 't_r45_shared', { reason: 'cancel A only' }),
      /no live abort handle/,
      'DB A desktop-native task must NEVER hijack DB B ACTIVE_RUNS handle',
    );
    await cancelTask(dbRunA, 't_r45_shared', { reason: 'force A only', force: true });
    assert.equal(dbRunA.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_r45_shared').state, 'cancelled');
    assert.equal(dbRunB.prepare('SELECT state FROM tasks WHERE task_id = ?').get('t_r45_shared').state, 'running');
    assert.equal(getTaskLogs('t_r45_shared', dbRunB).active, true, 'Cancelling DB A must NOT touch DB B ACTIVE_RUNS handle');

    await cancelTask(dbRunB, 't_r45_shared', { reason: 'cleanup B', force: true });
    activeCleanups.length = 0;
    await new Promise((r) => setTimeout(r, 80));
    dbRunB.close();
    dbRunA.close();
    openHubDbs.length = 0;

    // -------------------------------------------------------------------------
    // 2. R44 P2 + P3 + P3: :memory: lazy zero-copy TX, per-task completeness, closed DB fallback
    // -------------------------------------------------------------------------
    const memSnapDb = openHubDb(':memory:');
    openHubDbs.push(memSnapDb);
    const insMemTask = memSnapDb.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES (?, ?, 'codex', 'implementer', 'desktop-native', ?, 'P', 'running', ?, ?)
    `);
    insMemTask.run('t_quiet_mem', tmp.proj, 'Quiet Task', nowIso, nowIso);
    insMemTask.run('t_noisy_mem', tmp.proj, 'Noisy Task', nowIso, nowIso);
    appendTaskLog('t_quiet_mem', 'stdout', 'quiet-committed-log', memSnapDb);
    logEvent(memSnapDb, { taskId: 't_quiet_mem', eventType: 'r45.quiet_ev', actor: 'codex', payload: { ok: true } });

    memSnapDb.exec('BEGIN IMMEDIATE;');
    const insNoisyLog = memSnapDb.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < 2100; i += 1) insNoisyLog.run('t_noisy_mem', 'stdout', `noise-log-${i}`, nowIso);
    const insNoisyEv = memSnapDb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 250; i += 1) insNoisyEv.run('t_noisy_mem', 'r45.noise_ev', 'dsh', '{}', nowIso);
    memSnapDb.exec('COMMIT;');

    // Empty/read-only TX must NOT snapshot/copy the tasks table
    memSnapDb.exec('BEGIN IMMEDIATE;');
    memSnapDb.prepare('SELECT COUNT(*) AS c FROM tasks').get();
    assert.equal(memSnapDb.__memCommittedSnapshot, null, 'read-only/empty :memory: TX must skip snapshot capture');
    const cleanSnap = getCommittedMemorySnapshot(memSnapDb);
    assert.equal(cleanSnap.getTask('t_quiet_mem').task_id, 't_quiet_mem');
    assert.equal(memSnapDb.__memCommittedSnapshot, null, 'read-only :memory: TX stays zero-copy');
    memSnapDb.exec('COMMIT;');

    // Dirty write TX uses per-task window functions -> quiet task keeps its log & event past 2000/200 noisy rows
    const srvMem = createDashboardServer(memSnapDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvMem);
    await new Promise((r) => srvMem.listen(0, '127.0.0.1', r));
    const portMem = srvMem.address().port;

    memSnapDb.exec('BEGIN IMMEDIATE;');
    appendTaskLog('t_quiet_mem', 'stdout', 'quiet-uncommitted-draft', memSnapDb);
    assert.ok(memSnapDb.__memCommittedSnapshot, 'first write inside :memory: TX captures pre-TX committed snapshot');
    const quietDetail = await httpGetJson(portMem, '/api/tasks/t_quiet_mem');
    assert.equal(quietDetail.status, 200);
    assert.equal(quietDetail.data.events.length, 1);
    assert.equal(quietDetail.data.events[0].event_type, 'r45.quiet_ev');
    assert.deepEqual(quietDetail.data.live_logs.logs.map((l) => l.text), ['quiet-committed-log']);
    memSnapDb.exec('ROLLBACK;');

    await srvMem.shutdown({ drainMs: 10 });
    serversToClose.pop();

    // Closed DB fallback: getCommittedMemorySnapshot returns null & getTaskLogs falls back cleanly to stream RAM
    const closedDbPath = path.join(tmp.root, 'r45-closed.db');
    const closedDb = openHubDb(closedDbPath);
    closedDb.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_r45_closed', ?, 'codex', 'implementer', 'desktop-native', 'Closed DB Task', 'P', 'running', ?, ?)
    `).run(tmp.proj, nowIso, nowIso);
    appendTaskLog('t_r45_closed', 'stdout', 'ram-log-before-close', closedDb);
    closedDb.close();
    assert.equal(getCommittedMemorySnapshot(closedDb), null);
    assert.deepEqual(getTaskLogs('t_r45_closed', closedDb).logs.map((l) => l.text), ['ram-log-before-close']);

    // -------------------------------------------------------------------------
    // 3. R44 P2 x 3: 2nd Dashboard init, >2000 hubBus continuity, re-entrant hubBus 1,2,3 order, catchup failure sync.reset
    // -------------------------------------------------------------------------
    const dbUrl = pathToFileURL(path.resolve('src/db.mjs')).href;
    const d2DbPath = path.join(tmp.root, 'r45-d2-init.db');
    const dbD2 = openHubDb(d2DbPath);
    openHubDbs.push(dbD2);
    const dashA = createDashboardServer(dbD2, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(dashA);
    await new Promise((r) => dashA.listen(0, '127.0.0.1', r));
    const sseD2 = openSseStream(dashA.address().port);
    await sseD2.ready;

    const seenExt1Bus = [];
    const d2BusFn = (ev) => {
      if (ev?.type === 'r45.ext1' && ev?.remote_replayed) seenExt1Bus.push(ev.id);
    };
    addBusListener(d2BusFn);

    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb, logEvent } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(d2DbPath)}); logEvent(cdb, { eventType: 'r45.ext1', actor: 'dsh', payload: { ext: 1 } }); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: d2DbPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'r45-d2-mem') },
    });

    // Open 2nd Dashboard AFTER remote ev1 committed, before D1 timer fires
    const dashB = createDashboardServer(dbD2, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(dashB);
    await new Promise((r) => dashB.listen(0, '127.0.0.1', r));
    await sseD2.waitFor('r45.ext1', 5000);
    await new Promise((r) => setTimeout(r, 550));
    sseD2.close();
    removeBusListener(d2BusFn);
    assert.equal(seenExt1Bus.length, 1, '2nd Dashboard init must NEVER suppress D1 hubBus automation delivery of remote ev1');

    await dashB.shutdown({ drainMs: 10 });
    serversToClose.pop();
    await dashA.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbD2.close();
    openHubDbs.pop();

    // >2000 remote events must still publish event #2001 onto hubBus even while SSE emits sync.reset
    const capBusPath = path.join(tmp.root, 'r45-cap-hubbus.db');
    const dbCapBus = openHubDb(capBusPath);
    openHubDbs.push(dbCapBus);
    const srvCapBus = createDashboardServer(dbCapBus, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvCapBus);
    await new Promise((r) => srvCapBus.listen(0, '127.0.0.1', r));
    const sseCapBus = openSseStream(srvCapBus.address().port);
    await sseCapBus.ready;

    const capBusIds = [];
    const capBusFn = (ev) => {
      if (ev?.type === 'r45.cap_ev' && ev?.remote_replayed) capBusIds.push(Number(ev.id));
    };
    addBusListener(capBusFn);

    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(capBusPath)}); const now = new Date().toISOString(); cdb.exec('BEGIN IMMEDIATE;'); const ins = cdb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)'); for (let i = 1; i <= 2001; i++) ins.run('r45.cap_ev', 'dsh', JSON.stringify({ i }), now); cdb.exec('COMMIT;'); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: capBusPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'r45-cap-mem') },
    });

    logEvent(dbCapBus, { eventType: 'r45.after_2001', actor: 'codex', payload: { ok: true } });
    await sseCapBus.waitFor('r45.after_2001', 5000);
    sseCapBus.close();
    removeBusListener(capBusFn);
    assert.equal(capBusIds.length, 2001, 'hubBus automation stream must receive all 2001 remote events without skipping 2001');
    assert.equal(capBusIds[2000], 2001);

    await srvCapBus.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbCapBus.close();
    openHubDbs.pop();

    // Re-entrant local ev3 committed inside ev1 listener must deliver on hubBus strictly in 1, 2, 3 order
    const ordDbPath = path.join(tmp.root, 'r45-hubbus-order.db');
    const dbOrd = openHubDb(ordDbPath);
    openHubDbs.push(dbOrd);
    const srvOrd = createDashboardServer(dbOrd, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvOrd);
    await new Promise((r) => srvOrd.listen(0, '127.0.0.1', r));
    const sseOrd = openSseStream(srvOrd.address().port);
    await sseOrd.ready;

    const hubBusOrder = [];
    let didLocal3 = false;
    const ordBusFn = (ev) => {
      if (['r45.rem1', 'r45.rem2', 'r45.local3'].includes(ev?.type)) {
        hubBusOrder.push(ev.type);
        if (ev.type === 'r45.rem1' && ev?.remote_replayed && !didLocal3) {
          didLocal3 = true;
          logEvent(dbOrd, { eventType: 'r45.local3', actor: 'codex', payload: { seq: 3 } });
        }
      }
    };
    addBusListener(ordBusFn);

    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { openHubDb, logEvent } from ${JSON.stringify(dbUrl)}; const cdb = openHubDb(${JSON.stringify(ordDbPath)}); cdb.exec('BEGIN IMMEDIATE;'); logEvent(cdb, { eventType: 'r45.rem1', actor: 'dsh', payload: { s: 1 } }); logEvent(cdb, { eventType: 'r45.rem2', actor: 'dsh', payload: { s: 2 } }); cdb.exec('COMMIT;'); cdb.close();`,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, COLLAB_HUB_DB_PATH: ordDbPath, COLLAB_HUB_MEMORY_DIR: path.join(tmp.root, 'r45-ord-mem') },
    });

    await sseOrd.waitFor('r45.local3', 5000);
    sseOrd.close();
    removeBusListener(ordBusFn);
    assert.deepEqual(hubBusOrder, ['r45.rem1', 'r45.rem2', 'r45.local3']);

    await srvOrd.shutdown({ drainMs: 10 });
    serversToClose.pop();
    dbOrd.close();
    openHubDbs.pop();

    // Unavailable catchup reader emits explicit sync.reset instead of silently skipping gaps
    const srvMemGap = createDashboardServer(memSnapDb, { host: '127.0.0.1', port: 0, dispatchDeps: { workspaceRoot: tmp.ws } });
    serversToClose.push(srvMemGap);
    await new Promise((r) => srvMemGap.listen(0, '127.0.0.1', r));
    const sseMemGap = openSseStream(srvMemGap.address().port);
    await sseMemGap.ready;
    const gapStreamKey = getBusStreamKey(memSnapDb);
    memSnapDb.exec('BEGIN IMMEDIATE;');
    hubBus.publish('r45.gap_jump', {
      id: 9999,
      type: 'r45.gap_jump',
      actor: 'codex',
      payload: {},
      created_at: nowIso,
      [DB_STREAM_KEY_SYM]: gapStreamKey,
    });
    memSnapDb.exec('ROLLBACK;');
    const gapText = await sseMemGap.waitFor('r45.gap_jump', 3000);
    sseMemGap.close();
    const gapResetIdx = gapText.indexOf('"type":"sync.reset"');
    const gapJumpIdx = gapText.indexOf('"type":"r45.gap_jump"');
    assert.ok(gapResetIdx !== -1 && gapResetIdx < gapJumpIdx, 'failed catchup must emit sync.reset before next event');

    await srvMemGap.shutdown({ drainMs: 10 });
    serversToClose.pop();
    memSnapDb.close();
    openHubDbs.length = 0;

    // -------------------------------------------------------------------------
    // 4. R44 P2: UI public/app.js handles sync.reset for open task drawer
    // -------------------------------------------------------------------------
    const appJsSrc = fs.readFileSync(path.join(process.cwd(), 'public', 'app.js'), 'utf8');
    assert.match(appJsSrc, /if \(type === 'sync\.reset'\)[\s\S]*openTask\(openTaskId\)/);

    // -------------------------------------------------------------------------
    // 5. Track B + C: Fine-grained routing, prompt-cache prefix stability, compact MCP JSON & cache-hit telemetry
    // -------------------------------------------------------------------------
    const cacheDb = openHubDb(':memory:');
    openHubDbs.push(cacheDb);
    saveIncidentLesson(cacheDb, {
      project: path.basename(tmp.proj),
      member: 'dsh',
      role: 'implementer',
      errorCode: 'E_STABLE',
      pattern: 'sample race on shared rows',
      guardrail: 'Use atomic compare-and-set on shared rows.',
    });
    saveIncidentLesson(cacheDb, {
      project: path.basename(tmp.proj),
      member: 'dsh',
      role: 'implementer',
      errorCode: 'E_STABLE_DUP',
      pattern: 'duplicate lesson whitespace variance',
      guardrail: 'Use   atomic compare-and-set on shared rows.',
    });
    writeMemoryNote(cacheDb, { project: path.basename(tmp.proj), slug: 'arch', title: 'Arch Note', content: 'Cache stable rules first.', memoryDir: path.join(tmp.root, 'cache-mem') });
    upsertExplorationNode(cacheDb, { missionId: 'mis_cache', project: path.basename(tmp.proj), kind: 'goal', title: 'Cache Goal' });

    const pack1 = buildHandoffPack(cacheDb, { projectDir: tmp.proj, targetMember: 'codex', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    cacheDb.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
      VALUES ('t_volatile_1', ?, 'codex', 'implementer', 'desktop-native', 'Volatile Task', 'P', 'completed', ?, ?)
    `).run(tmp.proj, nowIso, nowIso);
    const pack2 = buildHandoffPack(cacheDb, { projectDir: tmp.proj, targetMember: 'codex', workspaceRoot: tmp.ws, extraRoots: [tmp.wts] });
    assert.equal(pack1.cache_prefix_sha256, pack2.cache_prefix_sha256, 'volatile task changes must NOT invalidate stable prefix hash');
    assert.ok(pack1.estimated_tokens > 0 && pack1.stable_prefix_tokens > 0);
    assert.ok(pack1.markdown.indexOf('## Key Project Memory Notes') < pack1.markdown.indexOf('## Recent Tasks'));

    // Upstream + Guardrail + Graph ordering inside dispatchBackgroundTask effectivePrompt
    let capturedPrompt = '';
    cacheDb.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at)
      VALUES ('t_up_cache', ?, 'dsh', 'researcher', 'dsh-baton', 'Upstream', 'U', 'completed', 'Line1\n\n\n\nBearer abcdef123456', ?, ?)
    `).run(tmp.proj, nowIso, nowIso);
    upsertMemberStatus(cacheDb, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'ok' });
    await dispatchBackgroundTask(cacheDb, {
      taskId: 't_down_cache',
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'Downstream cached task',
      prompt: 'Execute target verification',
      dependsOn: ['t_up_cache'],
      autoInjectContext: true,
      injectGuardrails: true,
      injectGraphContext: true,
      missionId: 'mis_cache',
    }, {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async (_tool, args) => {
        capturedPrompt = String(args?.message || '');
        return { run_id: 'hrun-cache-order' };
      },
    });
    const idxGuard = capturedPrompt.indexOf('[LEARNED RUNTIME GUARDRAILS');
    const idxGraph = capturedPrompt.indexOf('[Dual-Graph Distilled Context');
    const idxUp = capturedPrompt.indexOf('[Upstream Verified Context]');
    const idxCur = capturedPrompt.indexOf('[Current Task]');
    assert.ok(idxGuard >= 0 && idxGuard < idxGraph && idxGraph < idxUp && idxUp < idxCur, 'prompt blocks must order static-to-volatile for KV cache hits');
    assert.ok(!capturedPrompt.includes('abcdef123456') && capturedPrompt.includes('[REDACTED]'));

    // Compact MCP JSON serialization saves tokens while remaining valid JSON
    const compactMcp = await handleMcpJsonRpcMessage(cacheDb, {
      jsonrpc: '2.0',
      id: 45,
      method: 'tools/call',
      params: { name: 'collab_usage', arguments: { action: 'summary', include_local_scan: false } },
    });
    assert.equal(compactMcp.result.content[0].text.includes('\n'), false, 'MCP tool JSON output defaults to compact single-line serialization');
    assert.equal(JSON.parse(compactMcp.result.content[0].text).privacy_note, 'metadata_only_no_prompts');

    // Accurate cache_hit_rate_pct & est_cache_savings_usd_7d + telemetry instant invalidation
    const fakeHome = path.join(tmp.root, 'fake-home');
    const claudeDir = path.join(fakeHome, '.claude', 'projects', 'demo');
    const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'c.jsonl'), JSON.stringify({
      timestamp: nowIso,
      message: {
        model: 'claude-sonnet-4-20250514',
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000 },
      },
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(codexDir, 'x.jsonl'), JSON.stringify({
      timestamp: nowIso,
      payload: {
        model: 'gpt-5-codex',
        info: { last_token_usage: { input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 900, cached_input_tokens: 1000 } },
      },
    }) + '\n', 'utf8');

    const usageSnap = getLiveAgentUsage(cacheDb, { homedir: fakeHome, includeLocalScan: true, cacheTtlMs: 0 });
    const claudeUsage = usageSnap.agents.find((a) => a.agent_id === 'claude-code');
    const codexUsage = usageSnap.agents.find((a) => a.agent_id === 'codex');
    assert.equal(claudeUsage.cache_hit_rate_pct, 60.0); // 3000 / (1000 + 3000 + 1000)
    assert.equal(codexUsage.cached_tokens, 1000, 'Codex cached_tokens must NOT conflate reasoning_output_tokens');
    assert.equal(codexUsage.cache_hit_rate_pct, 50.0);
    assert.ok(usageSnap.totals.est_cache_savings_usd_7d > 0);

    const telBefore = computeAgentTelemetry(cacheDb, { days: 30 });
    cacheDb.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at)
      VALUES ('t_tel_cache_inv', ?, 'claude', 'reviewer', 'desktop-native', 'T', 'P', 'completed', ?, ?, ?)
    `).run(tmp.proj, JSON.stringify({ usage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 1600 } }), nowIso, nowIso);
    const telAfter = computeAgentTelemetry(cacheDb, { days: 30 });
    assert.equal(telAfter.total_tasks, telBefore.total_tasks + 1, 'computeAgentTelemetry cache must invalidate immediately on write');
    assert.equal(telAfter.agents.claude.cache_hit_rate_pct, 80.0);

    cacheDb.close();
    openHubDbs.length = 0;
  } finally {
    for (const fn of [...activeCleanups]) { try { await fn(); } catch {} }
    for (const fn of [...busListeners]) { try { hubBus.off('hub-event', fn); } catch {} }
    for (const s of serversToClose) { try { await s.shutdown({ drainMs: 10 }); } catch {} }
    for (const d of openHubDbs) { try { d.close(); } catch {} }
    fs.rmSync(tmp.root, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});

test('v3.2 Usage-Driven Extensions, Token/Cache Audit, TOON, A2A, OTLP & Round 45 Hardening', async () => {
  const tmp = makeTempWorkspace('collabhub-r46-');
  const nowIso = new Date().toISOString();
  const db = openHubDb(':memory:');
  let server = null;

  try {
    // 1. R45 P1: :memory: multi-statement SQL inside transaction snapshot + rollback
    db.exec('BEGIN IMMEDIATE;');
    db.exec("SELECT 1; INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at) VALUES ('t_r45_multi', 'p', 'codex', 'implementer', 'desktop-native', 'T', 'P', 'running', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');");
    const midTxSnap = getCommittedMemorySnapshot(db);
    assert.equal(midTxSnap.getTask('t_r45_multi'), null, 'multi-statement SELECT;INSERT inside :memory: tx must snapshot BEFORE write');
    db.exec('ROLLBACK;');
    const rolledBackRow = db.prepare("SELECT task_id FROM tasks WHERE task_id = 't_r45_multi'").get();
    assert.equal(rolledBackRow, undefined, 'multi-statement SELECT;INSERT inside :memory: tx must roll back cleanly');

    // 2. R45 P1+P2: Handoff Pack scoping, memory body fallback + slug dedupe, UTF-8 byte cap & TOON format
    createApprovalRequest(db, {
      actionType: 'task_dispatch',
      actor: 'agy',
      member: 'codex',
      projectDir: tmp.otherProj,
      summary: 'Unrelated project approval must not leak',
      riskLevel: 'high',
    });
    createApprovalRequest(db, {
      actionType: 'task_dispatch',
      actor: 'agy',
      member: 'codex',
      projectDir: null,
      summary: 'Global approval should stay visible',
      riskLevel: 'medium',
    });
    const isoMemDir = path.join(tmp.root, 'iso-mem');
    writeMemoryNote(db, {
      project: path.basename(tmp.proj),
      slug: 'alpha-note',
      title: 'Shared Heading',
      content: 'First distinct body payload A.',
      memoryDir: isoMemDir,
    });
    writeMemoryNote(db, {
      project: path.basename(tmp.proj),
      slug: 'beta-note',
      title: 'Shared Heading',
      content: 'Second distinct body payload B.',
      memoryDir: isoMemDir,
    });

    const mdPack = buildHandoffPack(db, {
      projectDir: tmp.proj,
      targetMember: 'codex',
      maxBytes: 2400,
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
    });
    assert.equal(mdPack.git_branch, null, 'non-git folder returns null branch cleanly');
    assert.equal(mdPack.summary.pending_approvals, 1, 'pendingApprovals must exclude unrelated project approvals');
    assert.ok(mdPack.markdown.includes('Global approval should stay visible'));
    assert.ok(!mdPack.markdown.includes('Unrelated project approval'));
    assert.ok(mdPack.markdown.includes('alpha-note') && mdPack.markdown.includes('beta-note'));
    assert.ok(mdPack.bytes <= 2400, `Handoff pack bytes (${mdPack.bytes}) must stay within maxBytes=2400`);
    assert.ok(mdPack.stable_prefix_tokens <= mdPack.estimated_tokens);

    const toonPack = buildHandoffPack(db, {
      projectDir: tmp.proj,
      targetMember: 'codex',
      format: 'toon',
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
    });
    assert.equal(toonPack.format, 'toon');
    assert.ok(toonPack.toon_savings && typeof toonPack.toon_savings.saved_pct === 'number');
    assert.ok(toonPack.markdown.includes('memory_notes[2]{slug,title,preview}:'));

    // 3. R45 P2: autoInjectContext preserves repeated JSON closing braces without stripping
    upsertMemberStatus(db, { member: 'dsh', channel: 'dsh-baton', state: 'online', detail: 'ok' });
    const jsonUpstream = '{\n  "outer": {\n    "value": 1\n  },\n  "second": {\n    "value": 2\n  }\n}';
    db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, result_text, created_at, updated_at)
      VALUES ('t_json_up', ?, 'dsh', 'researcher', 'dsh-baton', 'JSON Up', 'U', 'completed', ?, ?, ?)
    `).run(tmp.proj, jsonUpstream, nowIso, nowIso);
    let capturedJsonPrompt = '';
    await dispatchBackgroundTask(db, {
      taskId: 't_json_down',
      member: 'dsh',
      role: 'implementer',
      projectDir: tmp.proj,
      title: 'Consume JSON upstream',
      prompt: 'Parse JSON safely',
      dependsOn: ['t_json_up'],
      autoInjectContext: true,
    }, {
      workspaceRoot: tmp.ws,
      extraRoots: [tmp.wts],
      callBaton: async (_tool, args) => {
        capturedJsonPrompt = String(args?.message || '');
        return { run_id: 'hrun-json-preserve' };
      },
    });
    assert.ok(capturedJsonPrompt.includes(jsonUpstream), 'Structured JSON closing braces must not be deduplicated away');

    // 4. R45 P2: Codex duplicate total_token_usage dedupe, unrounded float summation, and per-model task pricing
    const fakeHome = path.join(tmp.root, 'usage-home');
    const claudeDir = path.join(fakeHome, '.claude', 'projects', 'p1');
    const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    const dupCodexEvent = JSON.stringify({
      timestamp: nowIso,
      payload: {
        model: 'gpt-5-codex',
        info: {
          last_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 60, total_tokens: 110 },
          total_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 60, total_tokens: 110 },
        },
      },
    });
    fs.writeFileSync(path.join(codexDir, 'dup.jsonl'), `${dupCodexEvent}\n${dupCodexEvent}\n`, 'utf8');
    // 200 tiny Claude turns where each turn is < $0.00005 (would truncate to 0 under per-line toFixed(4))
    const tinyClaudeTurn = JSON.stringify({
      timestamp: nowIso,
      message: { model: 'claude-haiku-3-5', usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10 } },
    });
    fs.writeFileSync(path.join(claudeDir, 'tiny.jsonl'), `${Array(200).fill(tinyClaudeTurn).join('\n')}\n`, 'utf8');

    db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at)
      VALUES ('t_opus_run', ?, 'codex', 'implementer', 'desktop-native', 'Opus Task', 'PROMPT_SHOULD_NEVER_LEAK', 'completed', ?, ?, ?)
    `).run(tmp.proj, JSON.stringify({ model: 'claude-opus-4', usage: { input_tokens: 10000, output_tokens: 1000 } }), nowIso, nowIso);
    db.prepare(`
      INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, evidence_json, created_at, updated_at)
      VALUES ('t_ollama_run', ?, 'codex', 'implementer', 'desktop-native', 'Local Task', 'P', 'completed', ?, ?, ?)
    `).run(tmp.proj, JSON.stringify({ model: 'ollama/qwen2.5', usage: { input_tokens: 10000, output_tokens: 1000 } }), nowIso, nowIso);

    const liveSnap = getLiveAgentUsage(db, { homedir: fakeHome, includeLocalScan: true, cacheTtlMs: 0 });
    const codexRow = liveSnap.agents.find((a) => a.agent_id === 'codex');
    const claudeCodeRow = liveSnap.agents.find((a) => a.agent_id === 'claude-code');
    assert.equal(codexRow.input_tokens, 20100, 'Codex duplicate cumulative snapshot must count 100 once + 20000 task tokens');
    assert.equal(codexRow.cached_tokens, 60);
    assert.ok(codexRow.est_cost_usd_7d > 0.20, `Task ledger must price Opus run at Opus rates (~0.225), got ${codexRow.est_cost_usd_7d}`);
    assert.ok(claudeCodeRow.est_cost_usd_7d > 0.004, `200 tiny Haiku turns must retain unrounded precision (>0.004), got ${claudeCodeRow.est_cost_usd_7d}`);

    // 5. Role aliases + Channel-Project auth denial persistence & cooldown clear cleanup
    assert.equal(normalizeRole('architect'), 'planner');
    assert.equal(normalizeRole('UX'), 'implementer');
    assert.equal(normalizeRole('copywriter'), 'synthesizer');

    upsertMemberStatus(db, { member: 'claude', channel: 'claude-cli', state: 'online', detail: 'CLI online' });
    recordChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj });
    assert.equal(isChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj }), true);

    const deniedPlan = planDispatch(db, { role: 'architect', projectDir: tmp.proj });
    assert.equal(deniedPlan.role, 'planner');
    assert.ok(deniedPlan.skipped.some((s) => s.member === 'claude' && s.reason === 'channel_project_not_authorized'));

    const allowedOtherProj = planDispatch(db, { role: 'architect', projectDir: tmp.otherProj });
    assert.ok(allowedOtherProj.candidates.some((c) => c.member === 'claude'), 'Auth denial for proj must not block unrelated otherProj');

    clearMemberCooldown(db, 'claude');
    assert.equal(isChannelProjectAuthDenied(db, { member: 'claude', channel: 'claude-cli', projectDir: tmp.proj }), false);

    // 6. Selective planWorkOrder + spec-kit contract
    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'ok' });
    upsertMemberStatus(db, { member: 'agy', channel: 'desktop-native', state: 'online', detail: 'ok' });
    upsertMemberStatus(db, { member: 'muse', channel: 'tailnet-relay', state: 'online', detail: 'ok' });
    const membersNow = db.prepare('SELECT * FROM member_status').all().map((r) => ({ ...r, roles: ['planner', 'implementer', 'reviewer', 'tester', 'researcher', 'synthesizer'] }));

    const focusedWo = planWorkOrder(membersNow, {
      goal: 'Fix SQLite lock contention in db.mjs',
      projectDir: tmp.proj,
      strategy: 'balanced',
    });
    assert.equal(focusedWo.summary.activated_items, 1);
    assert.equal(focusedWo.summary.saved_unneeded_lanes, 4);
    assert.equal(focusedWo.work_items[0].lane, 'backend_core');
    assert.equal(focusedWo.work_items[0].sub_lane, 'concurrency_tx');
    assert.equal(focusedWo.work_items[0].isolation_mode, 'worktree');
    assert.notEqual(focusedWo.work_items[0].adversarial_reviewer, focusedWo.work_items[0].primary_member);
    assert.equal(focusedWo.spec_contract.schema, 'spec-kit/v1');
    assert.equal(focusedWo.spec_contract.execution_waves.length, 3);
    assert.equal(focusedWo.spec_contract.acceptance_checklist.length, 1);

    const broadWo = planWorkOrder(membersNow, {
      goal: 'Build dashboard CSS visual contrast, SQLite DB API endpoint, bilingual copywriting docs, and run Linux WSL test suite',
      projectDir: tmp.proj,
    });
    assert.ok(broadWo.summary.activated_lanes >= 4);

    // 7. Compact collab_roster vs full & profiles + Token Efficiency Audit
    assert.equal(getToolsForProfile('core').length, 16);
    assert.equal(getToolsForProfile('cockpit').length, 36);
    assert.equal(getToolsForProfile('full').length, 57);
    assert.equal(getToolsForProfile('core', []).length, 0);

    const rosterCompact = await handleToolCall(db, 'collab_roster', {});
    const rosterFull = await handleToolCall(db, 'collab_roster', { detail: 'full' });
    assert.equal(rosterCompact.detail, 'compact');
    assert.equal(rosterFull.detail, 'full');
    assert.ok(Buffer.byteLength(JSON.stringify(rosterCompact), 'utf8') < Buffer.byteLength(JSON.stringify(rosterFull), 'utf8'));

    recordMcpClientActivity(db, {
      clientId: 'heavy-full-client',
      clientName: 'Heavy Client',
      profile: 'full',
      toolName: 'collab_roster',
      bytesIn: 400,
      bytesOut: 28000,
    });
    for (let i = 0; i < 12; i += 1) {
      recordMcpClientActivity(db, {
        clientId: 'heavy-full-client',
        clientName: 'Heavy Client',
        profile: 'full',
        toolName: 'collab_graph',
        bytesIn: 400,
        bytesOut: 16000,
        isError: i < 4,
      });
    }
    const auditRes = await handleToolCall(db, 'collab_usage', { action: 'audit', include_local_scan: false });
    assert.ok(['A', 'B', 'C', 'D', 'cold'].includes(auditRes.overall_grade));
    assert.ok(auditRes.mcp_efficiency.avg_tokens_per_mcp_call > 1500);
    assert.ok(auditRes.bloat_alerts.some((b) => b.kind === 'high_mcp_payload_density'));
    assert.ok(auditRes.recommendations.length >= 1);

    // 8. TOON encoder & MCP _format=toon
    const toonSample = {
      tasks: [
        { task_id: 't1', member: 'codex', state: 'completed', tokens: 1200 },
        { task_id: 't2', member: 'claude', state: 'completed', tokens: 900 },
        { task_id: 't3', member: 'dsh', state: 'completed', tokens: 500 },
        { task_id: 't4', member: 'muse', state: 'completed', tokens: 800 },
      ],
    };
    const toonEncoded = encodeToon(toonSample);
    const toonSav = estimateToonSavings(toonSample);
    assert.ok(toonEncoded.includes('tasks[4]{task_id,member,state,tokens}:'));
    assert.ok(toonSav.saved_pct > 20, `Expected >20% byte savings on tabular TOON, got ${toonSav.saved_pct}%`);
    const quotedCheck = encodeToon({ empty: '', spaced: ' a ', numStr: '123', neg: '-flag', colon: 'k:v' });
    assert.ok(quotedCheck.includes('empty: ""') && quotedCheck.includes('numStr: "123"') && quotedCheck.includes('colon: "k:v"'));

    const mcpToonResp = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'collab_tasks', arguments: { limit: 5, _format: 'toon' } },
    });
    assert.ok(mcpToonResp.result.content[0].text.includes('tasks[4]:'));
    assert.equal(Array.isArray(mcpToonResp.result.structuredContent.tasks), true);

    const mcpPlanToonResp = await handleMcpJsonRpcMessage(db, {
      jsonrpc: '2.0',
      id: 100,
      method: 'tools/call',
      params: {
        name: 'collab_plan',
        arguments: { role: 'architect', prompt: 'Fix SQLite lock contention', work_order: true, _format: 'toon' },
      },
    });
    assert.ok(mcpPlanToonResp.result.content[0].text.includes('acceptance_checklist[1]{item_id,lane,owner,reviewer,gate}:'));
    assert.equal(mcpPlanToonResp.result.structuredContent.role, 'planner');

    // 9. A2A Agent Card + OTLP GenAI Traces + HTTP Work-Order TOON + ETag (304) & gzip cache
    const cardUnit = buildA2AAgentCard(db, { baseUrl: 'http://127.0.0.1:5290' });
    assert.equal(cardUnit.protocolVersion, '1.0');
    assert.ok(cardUnit.skills.length >= 6);
    const traceUnit = exportOtlpGenAiTraces(db, { limit: 10 });
    const traceJson = JSON.stringify(traceUnit);
    assert.ok(!traceJson.includes('PROMPT_SHOULD_NEVER_LEAK'), 'OTLP trace export must NEVER include prompts');
    assert.equal(traceUnit.summary.span_count, 4);
    const mcpTraces = await handleToolCall(db, 'collab_usage', { action: 'traces', limit: 10 });
    assert.equal(mcpTraces.summary.span_count, 4);

    server = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const rawHttp = (reqPath, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });

    const a2aRes = await rawHttp('/.well-known/agent-card.json');
    assert.equal(a2aRes.status, 200);
    const a2aParsed = JSON.parse(a2aRes.body.toString('utf8'));
    assert.equal(a2aParsed.protocolVersion, '1.0');
    assert.equal(a2aParsed.supportedInterfaces[0].url, `http://127.0.0.1:${port}/mcp`);
    assert.ok(!a2aRes.body.toString('utf8').includes(tmp.root));

    const legacyA2aRes = await rawHttp('/.well-known/agent.json', { method: 'HEAD' });
    assert.equal(legacyA2aRes.status, 200);
    assert.equal(legacyA2aRes.body.length, 0);

    const otlpHttp = await rawHttp('/api/traces/otlp?limit=5');
    assert.equal(otlpHttp.status, 200);
    const otlpParsed = JSON.parse(otlpHttp.body.toString('utf8'));
    assert.equal(otlpParsed.resourceSpans[0].scopeSpans[0].spans.length, 4);

    const woToonHttp = await rawHttp('/api/route/work-order?goal=Fix%20SQLite%20lock&format=toon');
    assert.equal(woToonHttp.status, 200);
    assert.equal(woToonHttp.headers['x-collabhub-format'], 'toon');

    const auditHttp = await rawHttp('/api/usage/audit?local=0');
    assert.equal(auditHttp.status, 200);
    assert.ok(['A', 'B', 'C', 'D', 'cold'].includes(JSON.parse(auditHttp.body.toString('utf8')).overall_grade));

    const gzRes = await rawHttp('/assets/ops-studio.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.equal(gzRes.headers.vary, 'Accept-Encoding');
    assert.ok(gzRes.headers.etag);
    const diskOpsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'ops-studio.js'), 'utf8');
    assert.equal(zlib.gunzipSync(gzRes.body).toString('utf8'), diskOpsJs);

    const notModRes = await rawHttp('/assets/ops-studio.js', { headers: { 'If-None-Match': gzRes.headers.etag } });
    assert.equal(notModRes.status, 304);
    assert.equal(notModRes.body.length, 0);
  } finally {
    if (server) { try { await server.shutdown({ drainMs: 10 }); } catch {} }
    try { db.close(); } catch {}
    fs.rmSync(tmp.root, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});

test('v3.2 Every-Session Lifecycle Hooks, Workspace Bootstrap & 16 Superpowers/Gstack/GSD Recipes', async () => {
  const tmp = makeTempWorkspace('collabhub-hooks-');
  const db = openHubDb(':memory:');
  let server = null;

  try {
    // 1. Idempotent workspace bootstrap + 16 recipes + default brakes + triggers + isolated repo-map memory
    const isoBootMem = path.join(tmp.root, 'boot-mem');
    const boot1 = bootstrapWorkspace(db, {
      workspaceRoot: tmp.ws,
      projectDirs: [tmp.proj],
      memoryDir: isoBootMem,
    });
    assert.equal(boot1.recipes_total, 20, 'Must seed all 20 built-in Superpowers/Gstack/GSD/Anti-Slop recipes');
    assert.equal(boot1.projects_scanned, 1);
    assert.ok(boot1.total_assets_scanned > 0, 'Must populate Dual-Graph asset_nodes from repo scan');
    assert.equal(boot1.brakes_added, 3);
    assert.equal(boot1.triggers_added, 3);
    assert.equal(boot1.memories_seeded, 1);
    assert.ok(fs.existsSync(path.join(isoBootMem, path.basename(tmp.proj), 'repo-map-index.md')));

    const boot2 = bootstrapWorkspace(db, {
      workspaceRoot: tmp.ws,
      projectDirs: [tmp.proj],
      memoryDir: isoBootMem,
    });
    assert.equal(boot2.brakes_added, 0, 'Repeated bootstrap must be strictly idempotent on brakes');
    assert.equal(boot2.triggers_added, 0, 'Repeated bootstrap must be strictly idempotent on triggers');
    assert.equal(boot2.memories_seeded, 0, 'Repeated bootstrap must not duplicate repo-map-index memory note');

    // 2. buildSessionBrief + Antigravity/Claude SessionStart, PostToolUse & Stop fail-open hooks
    saveIncidentLesson(db, {
      project: path.basename(tmp.proj),
      member: 'dsh',
      role: 'tester',
      errorCode: 'E_HOOK_TEST',
      pattern: 'sample race test',
      guardrail: 'Always isolate temp root in test fixtures.',
    });
    upsertMemberStatus(db, { member: 'codex', channel: 'desktop-native', state: 'online', detail: 'ok' });

    const briefRes = buildSessionBrief(db, { projectDir: tmp.proj, workspaceRoot: tmp.ws, client: 'antigravity' });
    assert.ok(briefRes.chars > 80 && briefRes.chars <= 1100);
    assert.ok(briefRes.brief.includes('[CollabHub Session Brief'));
    assert.ok(briefRes.brief.includes('Core Files (PageRank'));
    assert.ok(briefRes.brief.includes('Active Gotchas/Instincts:'));
    assert.equal(briefRes.brief.includes('·'), false, 'Session brief must contain zero middle-dot separators');

    const agyStart = runLifecycleHook(db, {
      event: 'session-start',
      client: 'antigravity',
      payload: { conversationId: 'conv-hook-1', workspacePaths: [tmp.proj], cwd: tmp.proj },
      workspaceRoot: tmp.ws,
    });
    assert.ok(Array.isArray(agyStart.injectSteps) && agyStart.injectSteps[0]?.systemMessage?.systemMessage?.includes('CollabHub Session Brief'));

    const claudeStart = runLifecycleHook(db, {
      event: 'session-start',
      client: 'claude',
      payload: { session_id: 'claude-hook-1', cwd: tmp.proj },
      workspaceRoot: tmp.ws,
    });
    assert.equal(claudeStart.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(claudeStart.hookSpecificOutput?.additionalContext?.includes('CollabHub Session Brief'));

    const postOk = runLifecycleHook(db, {
      event: 'post-tool',
      client: 'antigravity',
      payload: { toolCall: { name: 'run_command' }, error: 'exit status 1', cwd: tmp.proj },
      workspaceRoot: tmp.ws,
    });
    assert.deepEqual(postOk, {});
    const hookErrItems = db.prepare("SELECT * FROM improvement_items WHERE source = 'hook_tool_error'").all();
    assert.equal(hookErrItems.length, 1, 'PostToolUse hook failure must capture recurring friction into improvement_items');

    assert.deepEqual(runLifecycleHook(db, { event: 'stop', client: 'antigravity', payload: { cwd: tmp.proj }, workspaceRoot: tmp.ws }), { decision: 'allow' });
    assert.deepEqual(runLifecycleHook(db, { event: 'stop', client: 'claude', payload: { cwd: tmp.proj }, workspaceRoot: tmp.ws }), {});
    assert.deepEqual(runLifecycleHook(null, { event: 'session-start', client: 'antigravity', payload: 'malformed' }), { injectSteps: [{ systemMessage: { systemMessage: buildSessionBrief(null).brief } }] });

    // 3. planSetup / applySetup merges Claude hooks + Antigravity hooks.json cleanly with .bak backups
    const fakeHome = path.join(tmp.root, 'home');
    const claudeSettings = path.join(fakeHome, '.claude', 'settings.json');
    const agyPluginDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'collab-hub-default');
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.mkdirSync(agyPluginDir, { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({
      enableWorkflows: true,
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me' }] }] },
    }, null, 2), 'utf8');

    const setupPlan = await planSetup(db, {
      projectDir: tmp.proj,
      clientSpecs: [],
      homedir: fakeHome,
      discoveryDeps: { locateBinary: async () => null, probeLocalEndpoint: async () => ({ reachable: false, models: [] }) },
    });
    assert.equal(setupPlan.lifecycle_hooks.claude.will_write, true);
    assert.equal(setupPlan.lifecycle_hooks.antigravity.will_write, true);

    const setupApplied = await applySetup(db, {
      projectDir: tmp.proj,
      confirmed: true,
      clientSpecs: [],
      homedir: fakeHome,
      discoveryDeps: { locateBinary: async () => null, probeLocalEndpoint: async () => ({ reachable: false, models: [] }) },
    });
    assert.equal(setupApplied.lifecycle_hooks.claude.ok, true);
    assert.equal(setupApplied.lifecycle_hooks.antigravity.ok, true);
    assert.ok(fs.readdirSync(path.dirname(claudeSettings)).some((f) => f.startsWith('settings.json.bak.')));
    const writtenClaude = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
    assert.equal(writtenClaude.hooks.PreToolUse.length, 1, 'Existing unrelated Claude hooks must be preserved');
    assert.equal(writtenClaude.hooks.SessionStart.length, 1);
    assert.equal(writtenClaude.hooks.Stop.length, 1);
    const writtenAgyHooks = JSON.parse(fs.readFileSync(path.join(agyPluginDir, 'hooks.json'), 'utf8'));
    assert.ok(writtenAgyHooks['collab-hub-session'].SessionStart.length === 1);
    assert.ok(writtenAgyHooks['collab-hub-session'].PostToolUse.length === 1);
    assert.ok(writtenAgyHooks['collab-hub-session'].Stop.length === 1);

    // 4. Live HTTP /api/session/brief (JSON + TOON) & POST /api/system/bootstrap
    server = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const briefJsonRes = await fetch(`http://127.0.0.1:${port}/api/session/brief?project_dir=${encodeURIComponent(tmp.proj)}&client=antigravity`);
    assert.equal(briefJsonRes.status, 200);
    const briefJson = await briefJsonRes.json();
    assert.ok(briefJson.brief.includes('[CollabHub Session Brief'));

    const briefToonRes = await fetch(`http://127.0.0.1:${port}/api/session/brief?format=toon`);
    assert.equal(briefToonRes.status, 200);
    assert.equal(briefToonRes.headers.get('x-collabhub-format'), 'toon');

    const bootHttpRes = await fetch(`http://127.0.0.1:${port}/api/system/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1' },
      body: JSON.stringify({ max_repos: 1, seed_project_memory: false }),
    });
    assert.equal(bootHttpRes.status, 200);
    const bootHttp = await bootHttpRes.json();
    assert.equal(bootHttp.recipes_total, 20);
  } finally {
    if (server) { try { await server.shutdown({ drainMs: 10 }); } catch {} }
    try { db.close(); } catch {}
    fs.rmSync(tmp.root, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});

test('v3.2 Deliverable Quality & Anti-Slop Gate, DESIGN.md/SPEC.md Scaffolders, Worktree Overlay, Goldfish Brief & 20 Recipes', async () => {
  const root = (fs.realpathSync.native || fs.realpathSync)(fs.mkdtempSync(path.join(os.tmpdir(), 'collabhub-quality-')));
  const sloppyWs = path.join(root, 'sloppy-ws');
  const sloppyProj = path.join(sloppyWs, 'sloppy-app');
  const cleanWs = path.join(root, 'clean-ws');
  const cleanProj = path.join(cleanWs, 'clean-app');
  const cleanWts = path.join(root, 'clean-wts');
  fs.mkdirSync(path.join(sloppyProj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(cleanProj, 'src'), { recursive: true });
  fs.mkdirSync(path.join(cleanProj, 'public'), { recursive: true });
  fs.mkdirSync(path.join(cleanProj, 'test'), { recursive: true });
  fs.mkdirSync(cleanWts, { recursive: true });

  const db = openHubDb(':memory:');
  let server = null;

  try {
    // 1. Sloppy project -> verdict === 'reject', score < 60, exact rules caught, Goldfish brief generated
    fs.writeFileSync(path.join(sloppyProj, 'styles.css'), [
      '.hero { background: linear-gradient(135deg, #6366f1, #ec4899); }',
      '/* eyebrow pill spam */',
      '.a { @apply rounded-full eyebrow tracking-widest; }',
      '.b { @apply rounded-full eyebrow tracking-widest; }',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sloppyProj, 'index.html'), [
      '<html><head><title>Slop</title></head>',
      '<body><!doctype html>',
      '<img src="hero.png" />',
      '<a href="#">Start</a>',
      '<button onclick="alert(\'Thanks!\')">Submit</button>',
      '<p>Coming soon feature banner</p>',
      '</body></html>',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sloppyProj, 'src', 'app.js'), [
      '// TODO: implement authentication handler',
      'export function run(fn) {',
      '  try { fn(); } catch (err) {}',
      '}',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(sloppyProj, 'README.md'), 'Let us delve into this rich tapestry 🚀 ✨ 💡 🔥 🎯 🌟 🚀 ✨\n', 'utf8');

    const sloppyRes = auditDeliverableQuality(db, { projectDir: sloppyProj, workspaceRoot: sloppyWs });
    assert.equal(sloppyRes.verdict, 'reject');
    assert.ok(sloppyRes.score < 60, `Expected sloppy score < 60, got ${sloppyRes.score}`);
    const sloppyRules = new Set(sloppyRes.findings.map((f) => f.rule));
    for (const expectedRule of [
      'slop-purple-gradient',
      'eyebrow-pill-spam',
      'fake-dead-action',
      'a11y-img-missing-alt',
      'a11y-missing-viewport-or-focus',
      'not-implemented-stub',
      'placeholder-copy',
      'empty-catch-block',
      'ai-prose-cliche',
      'emoji-hype-spam',
    ]) {
      assert.ok(sloppyRules.has(expectedRule), `Missing expected slop rule ${expectedRule}`);
    }
    assert.ok(sloppyRes.goldfish_review_brief.includes('[Goldfish Fresh-Context Review Brief'));
    assert.equal(sloppyRes.goldfish_review_brief.includes('·'), false);

    // 2. Scaffolders (all DESIGN_PRESETS dry-run, write, overwrite refusal & .bak backup, path jail)
    for (const preset of Object.keys(DESIGN_PRESETS)) {
      const dry = scaffoldDesignSystemMd({ preset, projectName: 'CleanApp', write: false });
      assert.equal(dry.written, false);
      assert.equal(dry.dry_run, true);
      assert.ok(dry.markdown.includes(`preset: "${preset}"`));
      assert.equal(dry.markdown.includes('·'), false);
    }
    const dryFile = scaffoldDesignSystemMd({
      projectDir: cleanProj,
      preset: 'precision-obsidian',
      outputPath: 'DRY_DESIGN.md',
      write: false,
      workspaceRoot: cleanWs,
    });
    assert.equal(dryFile.written, false);
    assert.equal(fs.existsSync(path.join(cleanProj, 'DRY_DESIGN.md')), false);

    const writtenDesign = scaffoldDesignSystemMd({
      projectDir: cleanProj,
      projectName: 'CleanApp',
      preset: 'precision-obsidian',
      write: true,
      workspaceRoot: cleanWs,
    });
    assert.equal(writtenDesign.written, true);
    assert.ok(fs.existsSync(path.join(cleanProj, 'DESIGN.md')));
    assert.throws(
      () => scaffoldDesignSystemMd({ projectDir: cleanProj, preset: 'swiss-grid', write: true, workspaceRoot: cleanWs }),
      /Refusing to overwrite/i,
    );
    const overwrittenDesign = scaffoldDesignSystemMd({
      projectDir: cleanProj,
      preset: 'swiss-grid',
      write: true,
      overwrite: true,
      workspaceRoot: cleanWs,
    });
    assert.equal(overwrittenDesign.written, true);
    assert.ok(overwrittenDesign.backup_path && fs.existsSync(overwrittenDesign.backup_path));

    const writtenSpec = scaffoldVibeSpecMd({
      projectDir: cleanProj,
      projectName: 'CleanApp',
      goal: 'Ship a reliable zero-slop telemetry UI.',
      write: true,
      workspaceRoot: cleanWs,
    });
    assert.equal(writtenSpec.written, true);
    assert.ok(fs.existsSync(path.join(cleanProj, 'SPEC.md')));
    fs.writeFileSync(path.join(cleanProj, 'AGENTS.md'), '# CleanApp Rules\nRun tests before shipping.\n', 'utf8');

    // Path jail traversal rejections
    assert.throws(
      () => auditDeliverableQuality(db, { projectDir: cleanProj, files: ['../escape.js'], workspaceRoot: cleanWs }),
      /escapes project root|Invalid relative/i,
    );
    assert.throws(
      () => scaffoldDesignSystemMd({ projectDir: cleanProj, outputPath: '../escape.md', write: true, workspaceRoot: cleanWs }),
      /escapes project root|Invalid relative/i,
    );

    // 3. High-craft clean project -> pass Grade A (>= 90), records quality_audit receipt
    fs.writeFileSync(path.join(cleanProj, 'package.json'), JSON.stringify({ name: 'clean-app', type: 'module' }, null, 2));
    fs.writeFileSync(path.join(cleanProj, 'src', 'styles.css'), [
      ':root { --surface-bg: #FFFFFF; --ink: #111315; --accent: #1D4ED8; }',
      'body { background: var(--surface-bg); color: var(--ink); font-family: system-ui, sans-serif; }',
      'button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }',
      '@media (max-width: 720px) { main { padding: 12px; } }',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(cleanProj, 'public', 'index.html'), [
      '<!doctype html>',
      '<html lang="en"><head>',
      '<meta charset="utf-8" />',
      '<meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      '<title>Clean App</title>',
      '<link rel="stylesheet" href="../src/styles.css" />',
      '</head><body>',
      '<main><img src="arch.png" alt="Architecture diagram" /><button type="button" id="runBtn">Run</button></main>',
      '</body></html>',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(cleanProj, 'src', 'app.js'), [
      'export function runTask(cleanup) {',
      '  try { cleanup?.(); } catch { /* intentional best-effort cleanup */ }',
      '  return { ok: true };',
      '}',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(cleanProj, 'test', 'app.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('clean ok', () => { assert.ok(true); });\n", 'utf8');

    recordEvidenceReceipt(db, { project: 'clean-app', kind: 'test_run', actor: 'tester', summary: 'Clean tests passed', exitCode: 0 });
    const cleanAudit = auditDeliverableQuality(db, {
      projectDir: cleanProj,
      workspaceRoot: cleanWs,
      recordReceipt: true,
      actor: 'tester',
    });
    assert.equal(cleanAudit.verdict, 'pass');
    assert.equal(cleanAudit.grade, 'A');
    assert.ok(cleanAudit.score >= 90, `Expected clean score >= 90, got ${cleanAudit.score}`);
    assert.ok(cleanAudit.receipt_id && cleanAudit.receipt_id.startsWith('rcp_'));
    const storedReceipt = db.prepare('SELECT kind, verified FROM evidence_receipts WHERE receipt_id = ?').get(cleanAudit.receipt_id);
    assert.equal(storedReceipt?.kind, 'quality_audit');
    assert.equal(cleanAudit.warning, null);

    const emptyFilesAudit = auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: cleanWs, files: [] });
    assert.ok(typeof emptyFilesAudit.warning === 'string' && emptyFilesAudit.warning.includes('Empty file list'));
    assert.throws(
      () => auditDeliverableQuality(db, { projectDir: cleanProj, workspaceRoot: cleanWs, files: [123] }),
      /files.*non-empty|non-empty.*string|relative path/i,
    );

    // 4. Worktree verifyWorktree attaches quality_gate overlay (including untracked files)
    const quiet = { cwd: cleanProj, stdio: 'ignore' };
    execFileSync('git', ['init', '-b', 'main'], quiet);
    execFileSync('git', ['add', '-A'], quiet);
    execFileSync('git', ['-c', 'user.email=qa@test.local', '-c', 'user.name=QA', 'commit', '-m', 'init'], quiet);
    const wt = createWorktree(db, { repoDir: cleanProj, taskId: 'wt_qa_overlay', member: 'dsh', worktreeRoot: cleanWts, workspaceRoot: cleanWs });
    const ver = await verifyWorktree(db, { taskId: 'wt_qa_overlay', preset: 'node-test' });
    assert.equal(ver.passed, true);
    assert.ok(ver.quality_gate && typeof ver.quality_gate.score === 'number');
    assert.equal(ver.quality_gate.verdict, 'pass');

    fs.mkdirSync(path.join(wt.worktree_path, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(wt.worktree_path, 'src', 'slop-untracked.js'),
      `// ${'TO'}DO: unimplemented stub\nthrow new Error('not ' + 'implemented');\ntry { a(); } catch (err) {}\ntry { b(); } catch (err) {}\n`,
    );
    const verUntracked = await verifyWorktree(db, { taskId: 'wt_qa_overlay', preset: 'node-test' });
    assert.equal(verUntracked.passed, true);
    assert.equal(verUntracked.quality_gate.verdict, 'reject');
    assert.ok(verUntracked.quality_gate.top_findings.some((f) => f.file === 'src/slop-untracked.js'));
    cleanupWorktree(db, { taskId: 'wt_qa_overlay', force: true, deleteBranch: true });

    // 5. buildSessionBrief includes PageRank coverage + full Contracts + Tip lines without mid-line truncation
    scanProjectAssets(db, { projectDir: cleanProj, workspaceRoot: cleanWs });
    const brief = buildSessionBrief(db, { projectDir: cleanProj, workspaceRoot: cleanWs, client: 'antigravity' });
    assert.ok(brief.chars <= 1100);
    assert.ok(brief.brief.includes('PageRank top of') && brief.brief.includes('explored'));
    assert.ok(brief.brief.includes('Contracts: SPEC=yes, DESIGN=yes, AGENTS=yes'));
    assert.ok(brief.brief.includes('Tip: call collab_plan(work_order=true)'));
    assert.equal(brief.brief.includes('·'), false);

    const recipes = listRecipes(db);
    assert.ok(recipes.length >= 20, `Expected >= 20 recipes, got ${recipes.length}`);
    for (const rid of ['impeccable-ui-craft', 'vibe-coding-openspec', 'humanizer-copy-polish', 'goldfish-fresh-review']) {
      assert.ok(recipes.some((r) => r.recipe_id === rid), `Missing built-in recipe ${rid}`);
    }

    // 6. MCP collab_evidence quality_audit + scaffold actions (profile count preserved at 57)
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    assert.equal(getToolsForProfile('full').length, 57);
    const mcpAudit = await handleToolCall(db, 'collab_evidence', {
      action: 'quality_audit',
      project_dir: repoRoot,
    });
    assert.ok(typeof mcpAudit.score === 'number' && ['pass', 'needs_rework', 'reject'].includes(mcpAudit.verdict));
    const mcpDesign = await handleToolCall(db, 'collab_evidence', {
      action: 'scaffold_design_md',
      preset: 'editorial-broadsheet',
      project: 'DemoUi',
      write: false,
    });
    assert.equal(mcpDesign.written, false);
    const mcpSpec = await handleToolCall(db, 'collab_evidence', {
      action: 'scaffold_vibe_spec',
      goal: 'Zero-slop verification',
      project: 'DemoUi',
      write: false,
    });
    assert.equal(mcpSpec.written, false);

    // 7. HTTP POST /api/quality/audit (JSON + TOON) & POST /api/quality/scaffold
    server = createDashboardServer(db, { host: '127.0.0.1', port: 0, autoPoller: false });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const httpQa = await fetch(`http://127.0.0.1:${port}/api/quality/audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1' },
      body: JSON.stringify({ project_dir: repoRoot }),
    });
    assert.equal(httpQa.status, 200);
    const httpQaJson = await httpQa.json();
    assert.equal(httpQaJson.grade, 'A');
    assert.equal(httpQaJson.verdict, 'pass');

    const httpQaToon = await fetch(`http://127.0.0.1:${port}/api/quality/audit?format=toon`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1' },
      body: JSON.stringify({ project_dir: repoRoot }),
    });
    assert.equal(httpQaToon.status, 200);
    assert.equal(httpQaToon.headers.get('x-collabhub-format'), 'toon');

    const httpScaf = await fetch(`http://127.0.0.1:${port}/api/quality/scaffold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CollabHub-Csrf': '1' },
      body: JSON.stringify({ kind: 'vibe_spec', goal: 'HTTP smoke test', write: false }),
    });
    assert.equal(httpScaf.status, 200);
    const httpScafJson = await httpScaf.json();
    assert.equal(httpScafJson.dry_run, true);
    assert.ok(httpScafJson.markdown.includes('SPEC.md'));

    // 8. CLI quality, design-md & vibe-spec against temp DB & cleanWs
    const cliEnv = {
      ...process.env,
      COLLAB_HUB_APP_ROOT: path.join(root, 'cli-app'),
      COLLAB_HUB_DB_PATH: path.join(root, 'cli-qa.db'),
      COLLAB_HUB_POLICY_PATH: path.join(root, 'cli-policy.json'),
      COLLAB_HUB_WORKSPACE: cleanWs,
    };
    const cliQa = JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', 'quality', '--dir', cleanProj], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' }));
    assert.equal(cliQa.verdict, 'pass');
    const cliDesign = JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', 'design-md', '--preset', 'warm-craft', '--name', 'CliApp'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' }));
    assert.equal(cliDesign.dry_run, true);
    const cliSpec = JSON.parse(execFileSync(process.execPath, ['bin/collab-hub.mjs', 'vibe-spec', '--goal', 'CLI spec check', '--name', 'CliApp'], { cwd: process.cwd(), env: cliEnv, encoding: 'utf8' }));
    assert.equal(cliSpec.dry_run, true);
  } finally {
    if (server) { try { await server.shutdown({ drainMs: 10 }); } catch {} }
    try { db.close(); } catch {}
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});
