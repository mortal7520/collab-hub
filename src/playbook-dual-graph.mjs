import path from 'node:path';
import { listApprovalRequests } from './approval-gates.mjs';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { getMemberStatuses } from './db.mjs';
import { anchorNodeToAsset, computeAssetCoverage, linkExplorationNodes, listAssets, scanProjectAssets, upsertExplorationNode } from './dual-graph.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { decomposeFirstPrinciplesSquad } from './router.mjs';

export function runDualGraphMission(db, { playbook, batchId, projectDir, goal }, deps) {
  const resolved = resolveProjectDir(projectDir, {
    workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
    extraRoots: deps.extraRoots,
  }).windows;
  const projectName = path.basename(resolved) || 'workspace';
  const missionGoal = String(goal || '').trim() || `Explore and verify engineering invariants across ${projectName}`;
  const scan = scanProjectAssets(db, {
    projectDir: resolved,
    project: projectName,
    workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
    extraRoots: deps.extraRoots,
  });
  const goalNode = upsertExplorationNode(db, {
    missionId: batchId,
    project: projectName,
    kind: 'goal',
    title: missionGoal.slice(0, 180),
    detail: `Root Dual-Graph mission for ${projectName} (${scan.scanned_files} files scanned).`,
    priority: 95,
    dedupeKey: 'root_goal',
  });
  if (scan.repo_asset?.asset_id) {
    anchorNodeToAsset(db, {
      missionId: batchId,
      nodeId: goalNode.node_id,
      assetId: scan.repo_asset.asset_id,
      anchorRole: 'targets',
    });
  }

  const squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: missionGoal });
  const { assets: discoveredAssets } = listAssets(db, { project: projectName, limit: 300 });
  const pickAssetsForLane = (lane) => {
    if (lane === 'backend_core') {
      return discoveredAssets.filter((a) => a.kind === 'table' || a.kind === 'endpoint' || (a.kind === 'module' && a.ref_path.startsWith('src/'))).slice(0, 4);
    }
    if (lane === 'aesthetics_ui') {
      return discoveredAssets.filter((a) => a.kind === 'module' && a.ref_path.startsWith('public/')).slice(0, 4);
    }
    if (lane === 'copywriting_docs') {
      return discoveredAssets.filter((a) => a.kind === 'doc' || /i18n|readme/i.test(a.ref_path || a.name)).slice(0, 4);
    }
    if (lane === 'grunt_ops') {
      return discoveredAssets.filter((a) => a.kind === 'test' || a.kind === 'config' || a.kind === 'workflow').slice(0, 4);
    }
    return discoveredAssets.filter((a) => a.kind === 'repo' || a.kind === 'doc').slice(0, 2);
  };

  const LANE_PRIORITY = { backend_core: 90, aesthetics_ui: 80, copywriting_docs: 75, grunt_ops: 70, research_critique: 65 };
  const intents = [];
  for (const laneSpec of squad) {
    const intentNode = upsertExplorationNode(db, {
      missionId: batchId,
      project: projectName,
      kind: 'intent',
      title: `[${laneSpec.lane}] ${laneSpec.summary}`,
      detail: laneSpec.first_principles_brief,
      priority: LANE_PRIORITY[laneSpec.lane] || 65,
      dedupeKey: `lane:${laneSpec.lane}`,
      meta: {
        lane: laneSpec.lane,
        suggested_member: laneSpec.primary_member,
        adversarial_reviewer: laneSpec.adversarial_reviewer,
      },
    });
    linkExplorationNodes(db, {
      missionId: batchId,
      fromNodeId: goalNode.node_id,
      toNodeId: intentNode.node_id,
      relation: 'spawns',
    });
    const matchedAssets = pickAssetsForLane(laneSpec.lane);
    for (const ast of matchedAssets) {
      anchorNodeToAsset(db, {
        missionId: batchId,
        nodeId: intentNode.node_id,
        assetId: ast.asset_id,
        anchorRole: 'targets',
      });
    }
    intents.push({
      ...intentNode,
      suggested_member: laneSpec.primary_member,
      adversarial_reviewer: laneSpec.adversarial_reviewer,
      anchored_assets: matchedAssets.map((a) => a.ref_path || a.name),
    });
  }

  const coverage = computeAssetCoverage(db, { project: projectName, missionId: batchId });
  const pendingApprovals = listApprovalRequests(db, { status: 'pending', limit: 10 });
  const handoff = buildHandoffPack(db, {
    projectDir: resolved,
    saveArtifact: true,
    workspaceRoot: deps.workspaceRoot || WORKSPACE_ROOT,
    extraRoots: deps.extraRoots,
  });

  return {
    playbook,
    batch_id: batchId,
    mission_id: batchId,
    project: projectName,
    scan,
    goal_node: goalNode,
    intents,
    coverage,
    pending_approvals: pendingApprovals.counts.pending,
    handoff_artifact: handoff.artifact,
    next_step: `Workers should claim intents with collab_graph(action="claim_intent", node_id="...", owner_agent="..."), attach proof via collab_evidence(action="record"), and finish via collab_graph(action="complete_intent").`,
  };
}
