import { listApprovalRequests } from './approval-gates.mjs';
import { getPreparedStmt } from './db.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { buildGlanceState } from './hud.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeTelemetryWindows } from './telemetry.mjs';

export function readOverviewInsights(db, { dispatchDeps, getCachedMcpSummary }) {
  const telemetryWindows = computeTelemetryWindows(db, [30, 14, 7, 1]);
  const telemetry = telemetryWindows.get(30);
  const selfImprove = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot, taskTelemetry: telemetryWindows.get(14) });
  const evolution = getEvolutionSummary(db);
  const mcpHubSummary = getCachedMcpSummary();
  const mergeQueue = listMergeQueue(db);
  const openComments = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM worktree_comments WHERE status = 'open'").get()?.c || 0);
  const liveUsage = getLiveAgentUsage(db, { includeLocalScan: true }, telemetryWindows);
  const dualGraph = computeAssetCoverage(db);
  const approvalSummary = listApprovalRequests(db, { limit: 10, skipExpire: true }).counts;
  const stuckLoops = detectStuckPatterns(db);
  const glance = buildGlanceState(db);
  return { telemetry, selfImprove, evolution, mcpHubSummary, mergeQueue, openComments, liveUsage, dualGraph, approvalSummary, stuckLoops, glance };
}
