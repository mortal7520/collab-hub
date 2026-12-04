import { listApprovalRequests } from './approval-gates.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { buildGlanceState } from './hud.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';

export function readCockpitGovernance(db) {
  const evolution = getEvolutionSummary(db);
  const dual_graph = computeAssetCoverage(db);
  const pending_approvals = listApprovalRequests(db, { status: 'pending', limit: 10, skipExpire: true }).counts;
  const stuck_loops = detectStuckPatterns(db);
  const glance = buildGlanceState(db);
  return { evolution, dual_graph, pending_approvals, stuck_loops, glance };
}
