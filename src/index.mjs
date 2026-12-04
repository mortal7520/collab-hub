/**
 * CollabHub v3.0 — Programmatic Zero-Dependency ESM SDK Entrypoint
 */
import { ensureRuntimeDirs } from './config.mjs';
import { createDashboardServer, startReadOnlyAutoPoller } from './dashboard.mjs';
import { openHubDb, openHubDbReadOnly, pruneRetentionTables } from './db.mjs';
import { sweepOrphanTasks } from './executors.mjs';
import { startTriggerScheduler } from './triggers.mjs';
import { startWebhookDispatcher } from './webhooks.mjs';

export { APP_VERSION, APP_ROOT, WORKSPACE_ROOT, DASHBOARD_HOST, DASHBOARD_PORT, ROLE_ALIASES, normalizeRole } from './config.mjs';
export { openHubDb, openHubDbReadOnly, getMemberStatuses, touchPassiveDesktopHeartbeat } from './db.mjs';
export { createDashboardServer, startReadOnlyAutoPoller } from './dashboard.mjs';
export {
  MCP_APP_RESOURCES, MCP_PROFILES, TOOLS, getToolsForProfile,
  handleMcpJsonRpcMessage, handleToolCall, startMcpStdioServer,
} from './mcp-server.mjs';
export { dispatchBackgroundTask, pollBackgroundTask, cancelTask, getTaskLogs, reconcilePreSendDispatchRollbacks } from './executors.mjs';
export {
  createCollabRoom, listCollabRooms, getRoomStatus, appendRoomLog,
  claimRoomPath, renewRoomClaim, releaseRoomClaim, promoteInboxFile,
  stageInboxFile, findRoomForProjectDir, tryLogProjectRoom,
} from './workspace-room.mjs';
export { putArtifact, getArtifact, listArtifacts, deleteArtifact, pruneExpiredArtifacts } from './artifacts.mjs';
export { buildHandoffPack } from './handoff-pack.mjs';
export {
  computeVerdict, createConsensusRound, recordConsensusVote, synthesizeConsensus,
  listConsensusRounds, extractVoteFromText, syncConsensusVotesFromTasks, syncAllOpenConsensusRounds,
} from './consensus.mjs';
export { setBudgetPolicy, listBudgetPolicies, deleteBudgetPolicy, evaluateBudget } from './budget.mjs';
export { saveTrigger, listTriggers, deleteTrigger, runTriggerNow, fireEventTriggers, startTriggerScheduler } from './triggers.mjs';
export { VALID_WEBHOOK_FORMATS, saveWebhook, listWebhooks, deleteWebhook, deliverWebhook, formatWebhookPayload, startWebhookDispatcher } from './webhooks.mjs';
export { auditTokenEfficiency, getLiveAgentUsage, getLiveAgentUsageAsync, recordMcpClientActivity, estimateCostUsd } from './live-usage.mjs';
export { buildA2AAgentCard, exportOtlpGenAiTraces } from './interop.mjs';
export { bootstrapWorkspace } from './bootstrap.mjs';
export { buildSessionBrief, runLifecycleHook } from './session-hooks.mjs';
export { encodeToon, estimateToonSavings } from './toon.mjs';
export { planAutostart, getAutostartStatus, installAutostart, removeAutostart } from './autostart.mjs';
export {
  TASK_CATEGORIES, SPECIALTY_LANES, TASK_SUB_LANES, classifyTaskIntent, resolveTaskLane,
  getAgentCapabilityProfile, scoreAgentForTask, buildCapabilityMatrix,
  buildFirstPrinciplesBrief, selectAdversarialReviewer, decomposeFirstPrinciplesSquad, planWorkOrder,
} from './router.mjs';
export { getIdeExtensionTargets, planPluginInstall, installNativePlugins } from './plugin-installer.mjs';
export { planSetup, applySetup } from './setup.mjs';
export { applySelfHeal, diagnoseSystem, reconcileStaleTasks } from './self-improve.mjs';
export {
  recordImprovementItem, listImprovementItems, resolveImprovementItem,
  computeAndSaveSkillCalibration, getSkillCalibrationMap, analyzeEvolutionOpportunities,
  applyEvolutionTuning, dispatchUpgradeTask, verifyUpgradeTask,
  markUpgradesAppliedForWorktree, getEvolutionSummary,
} from './evolution-api.mjs';
export {
  ASSET_KINDS, ASSET_EDGE_RELATIONS, ASSET_SCOPE_STATUSES,
  EXPLORATION_NODE_KINDS, EXPLORATION_EDGE_RELATIONS, ANCHOR_ROLES, RECEIPT_KINDS,
  canonicalAssetKey, upsertAsset, linkAssets, listAssets, scanProjectAssets,
  rankAssetsPageRank, computeBlastRadius, analyzeArchitectureHealth, rollupGoalProgress,
  upsertExplorationNode, linkExplorationNodes, anchorNodeToAsset, expireStaleIntentLeases,
  claimIntent, completeIntent, recordEvidenceReceipt, getEvidenceReceipt,
  listEvidenceReceipts, verifyFindingWithReceipt, computeAssetCoverage, getMissionGraph, distillGraphContext,
} from './dual-graph.mjs';
export { compressContextPayload, compressLogLines } from './context-compressor.mjs';
export { MEMORY_TRUST_TIERS, writeMemoryNote, listMemoryNotes, searchMemoryNotes } from './memory.mjs';
export {
  BRAKE_KINDS, BRAKE_EFFECTS, APPROVAL_STATUSES, APPROVAL_ACTION_TYPES, RISK_LEVELS,
  matchSafeWildcard, computeApprovalPayloadHash, saveExecutionBrake, listExecutionBrakes,
  deleteExecutionBrake, expireStaleApprovals, createApprovalRequest, listApprovalRequests,
  decideApprovalRequest, consumeApprovalTx, claimApprovalForExecutionTx,
  finalizeApprovalExecutionTx, releaseClaimedApprovalTx, evaluateExecutionGates, approveAndResume,
} from './approval-gates.mjs';
export { approveAndResumeWithRuntime } from './approval-resume.mjs';
export { STUCK_PATTERN_TYPES, detectStuckPatterns } from './stuck-detector.mjs';
export { allocateIsolatedPort, reconcileWorktreeMerge } from './worktree.mjs';
export {
  DESIGN_PRESETS, detectProjectContracts, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd,
} from './quality-gate.mjs';

export async function createCollabHub({
  dbPath,
  host = '127.0.0.1',
  port = 5290,
  autoPoll = true,
  triggers = true,
  webhooks = true,
} = {}) {
  ensureRuntimeDirs();
  const db = openHubDb(dbPath);
  let server;
  const workers = [];
  let closing;
  async function shutdown() {
    try {
      for (const worker of workers) worker.stop();
      await server?.shutdown();
    } finally {
      if (db.isOpen) db.close();
    }
  }
  try {
    pruneRetentionTables(db);
    sweepOrphanTasks(db);
    server = createDashboardServer(db, { host, port });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (autoPoll) workers.push(startReadOnlyAutoPoller(db));
    if (triggers) workers.push(startTriggerScheduler(db));
    if (webhooks) workers.push(startWebhookDispatcher(db));
    const boundPort = server.address().port;
    const urlHost = host.includes(':') ? `[${host}]` : host;
    return { db, server, port: boundPort, url: `http://${urlHost}:${boundPort}`, close: () => closing ??= shutdown() };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
