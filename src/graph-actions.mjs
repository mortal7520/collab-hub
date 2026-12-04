import {
  anchorNodeToAsset, claimIntent, completeIntent, computeAssetCoverage, computeBlastRadius,
  distillGraphContext, getMissionGraph, linkAssets, linkExplorationNodes, listEvidenceReceipts,
  rankAssetsPageRank, recordEvidenceReceipt, upsertAsset, upsertExplorationNode, verifyFindingWithReceipt,
} from './dual-graph.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';

// These operations accept the snake_case HTTP and MCP wire fields. Each transport
// still controls which operations it exposes and how it reports a failed request.
export const graphActions = Object.freeze({
  upsert_asset(db, args) {
    return { asset: upsertAsset(db, {
      project: args.project || '*',
      kind: args.kind,
      name: args.name,
      refPath: args.ref_path || '',
      parentAssetId: args.parent_asset_id || null,
      scopeStatus: args.scope_status || 'in_scope',
    }) };
  },
  link_assets(db, args) {
    return { edge: linkAssets(db, { fromAssetId: args.from_asset_id, toAssetId: args.to_asset_id, relation: args.relation || 'contains' }) };
  },
  rank_assets(db, args) {
    return rankAssetsPageRank(db, {
      project: args.project || null,
      focusAssets: args.focus_assets || args.focus_files || [],
      limit: args.limit ?? 50,
    });
  },
  blast_radius(db, args) {
    return computeBlastRadius(db, {
      project: args.project || null,
      targetAssets: args.target_assets || (args.asset_id ? [args.asset_id] : []),
      maxDepth: args.max_depth ?? 4,
    });
  },
  stuck_check(db, args) {
    return detectStuckPatterns(db, {
      windowMinutes: args.window_minutes ?? 120,
      project: args.project || null,
      batchId: args.batch_id || null,
      missionId: args.mission_id || null,
    });
  },
  upsert_node(db, args) {
    return { node: upsertExplorationNode(db, {
      nodeId: args.node_id || null,
      missionId: args.mission_id,
      project: args.project || '*',
      kind: args.kind,
      title: args.title,
      detail: args.detail || '',
      status: args.status || null,
      priority: args.priority ?? 50,
      severity: args.severity || 'info',
      ownerAgent: args.owner_agent || null,
      linkedTaskId: args.linked_task_id || null,
      verifiedReceiptId: args.verified_receipt_id || null,
      dedupeKey: args.dedupe_key || null,
    }) };
  },
  link_nodes(db, args) {
    return { edge: linkExplorationNodes(db, {
      missionId: args.mission_id || null, fromNodeId: args.from_node_id, toNodeId: args.to_node_id, relation: args.relation || 'spawns',
    }) };
  },
  anchor(db, args) {
    return { anchor: anchorNodeToAsset(db, {
      missionId: args.mission_id || null, nodeId: args.node_id, assetId: args.asset_id, anchorRole: args.anchor_role || 'targets',
    }) };
  },
  claim_intent(db, args) {
    return { intent: claimIntent(db, { nodeId: args.node_id, ownerAgent: args.owner_agent, ttlMinutes: args.ttl_minutes ?? 30 }) };
  },
  complete_intent(db, args) {
    if (args.force !== undefined && typeof args.force !== 'boolean') throw new Error('force must be a strict boolean');
    return completeIntent(db, {
      nodeId: args.node_id,
      ownerAgent: args.owner_agent || null,
      status: args.status || 'completed',
      outcomeSummary: args.outcome_summary || '',
      yieldedNodes: args.yielded_nodes || [],
      receipt: args.receipt || null,
      force: args.force === true,
    });
  },
  graph(db, args) {
    return getMissionGraph(db, { missionId: args.mission_id || null, project: args.project || null, limit: args.limit ?? 200 });
  },
  coverage(db, args) {
    return computeAssetCoverage(db, { project: args.project || null, missionId: args.mission_id || null });
  },
  distill(db, args) {
    return { markdown: distillGraphContext(db, {
      missionId: args.mission_id || null,
      project: args.project || null,
      focusFiles: args.focus_files || args.focus_assets || [],
      maxChars: args.max_chars ?? 1800,
    }) };
  },
});

export const evidenceActions = Object.freeze({
  record(db, args) {
    return { receipt: recordEvidenceReceipt(db, {
      missionId: args.mission_id || null,
      project: args.project || '*',
      taskId: args.task_id || null,
      nodeId: args.node_id || null,
      assetId: args.asset_id || null,
      kind: args.kind || 'command_output',
      actor: args.actor || 'collab-hub',
      summary: args.summary,
      commandOrRef: args.command_or_ref || '',
      exitCode: args.exit_code ?? null,
      payloadText: args.payload_text || '',
    }) };
  },
  list(db, args) {
    return { receipts: listEvidenceReceipts(db, {
      missionId: args.mission_id || null,
      project: args.project || null,
      nodeId: args.node_id || null,
      assetId: args.asset_id || null,
      taskId: args.task_id || null,
      limit: args.limit ?? 50,
    }) };
  },
  verify_finding(db, args) {
    return verifyFindingWithReceipt(db, {
      findingNodeId: args.finding_node_id,
      receiptId: args.receipt_id,
      actor: args.actor || 'collab-hub',
      note: args.note || '',
    });
  },
});
