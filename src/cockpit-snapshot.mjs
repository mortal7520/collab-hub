import { APP_VERSION, WORKSPACE_ROOT } from './config.mjs';
import { getMcpHubSummary } from './mcp-hub.mjs';
import { readCockpitFleet } from './cockpit-fleet-read.mjs';
import { readCockpitOperations } from './cockpit-operations-read.mjs';
import { readCockpitGovernance } from './cockpit-governance-read.mjs';

export function buildCockpitSnapshot(db, { tab = 'radar', projectDir = WORKSPACE_ROOT } = {}) {
  const { members, tasks, worktrees, merge_queue, mcp_hub, skills_hub, self_improve, workspaces } = readCockpitFleet(db, projectDir);
  const { rooms, artifacts, budget_summary, triggers, consensus, webhooks, live_usage } = readCockpitOperations(db, projectDir);
  const { evolution, dual_graph, pending_approvals, stuck_loops, glance } = readCockpitGovernance(db);
  return {
    version: APP_VERSION,
    initial_tab: tab || 'radar',
    project_dir: projectDir || WORKSPACE_ROOT,
    workspaces,
    generated_at: new Date().toISOString(),
    members,
    tasks,
    worktrees,
    merge_queue,
    mcp_hub,
    mcp_hub_summary: getMcpHubSummary(db),
    skills_hub,
    self_improve,
    evolution,
    dual_graph,
    pending_approvals,
    stuck_loops,
    glance,
    rooms,
    artifacts,
    budget_summary,
    triggers,
    consensus,
    webhooks,
    live_usage,
  };
}
