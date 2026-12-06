/**
 * CollabHub v6.0 -- HTTP Routes for Governance Core, Fleet, Blind Arena, War Rooms, Routines,
 * Microapps, Prompt Cache FinOps & ACP/AG-UI Protocol Convergence
 */
import { buildAgUiStateDelta, encodeAgUiEvent, getProtocolConvergenceInfo, handleAcpRpcMessage, parseAcpNdjsonStream } from './acp-bridge.mjs';
import { isSseUnwritable, MAX_SSE_BACKPRESSURE_BYTES, SSE_RETRY_FRAME, startSseHeartbeat } from './dashboard-event-frames.mjs';
import {
  DEFAULT_CHARTER_RULES, MAX_LOGICAL_FLEET_SIZE, TRUTH_LADDER_WEIGHTS,
  auditRuleRot, checkoutLogicalTaskAtomic, compileJudgment, computePromptCacheFlamegraph,
  computeRevisionApprovalBinding, createArenaRun, createWarRoom, decideEscalationCluster,
  evaluateConstitutionalGate, evaluateGovernanceTier, evaluateProblemWorthiness, falsifyArenaConsensus,
  falsifyInstitution, getFleetOverview, getGovernanceOverview, heartbeatLogicalWorkersBatch,
  ingestEscalation, listArenaRuns, listEscalationClusters, listInstitutions, listLogicalWorkers,
  listMicroapps, listRoutines, listWarRooms, pauseLogicalWorker, postWarRoomArtifact,
  recordReviewRound, saveCharterRule, saveMicroapp, saveRoutine, setGovernanceTierOverride,
  submitBlindCandidate, tagDataTaint, toggleFleetPause, triggerRoutine, upsertLogicalWorker,
  verifyRevisionApprovalBinding, verifyTruthLadder,
} from './collab-v6.mjs';
import { getBusStreamKey, getDbSnapshotKey } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { getTierAWorktreeCap } from './git-plumbing.mjs';

const resolveBaseUrl = (req, url) => `${url?.protocol ? url.protocol.replace(/:$/, '') : 'http'}://${req?.headers?.host || url?.host || '127.0.0.1:5290'}`;

function sendRouteError(sendJson, res, err) {
  const payload = { error: String(err?.message || err) };
  for (const k of ['code', 'rule_id', 'worker_id', 'current_claim_version', 'expected_claim_version', 'current_task_id', 'cap']) {
    if (err?.[k] !== undefined) payload[k] = err[k];
  }
  sendJson(res, Number(err?.statusCode) || 400, payload);
}

export function buildV6DemoBundle(baseUrl = 'http://127.0.0.1:5290') {
  const now = Date.now(), at = (m) => new Date(now - m * 60000).toISOString();
  const tierPolicy = evaluateGovernanceTier({ agentCount: 1200, riskLevel: 'high' });
  const charterRules = DEFAULT_CHARTER_RULES.map((r, i) => ({ ...r, immutable: true, enabled: true, hit_count: [4, 7, 2, 1, 5][i] || 0, created_at: at(1440), updated_at: at(12 - i) }));
  const escalationClusters = [
    { packet_id: 'pkt_demo_db_01', cluster_key: 'migration:schema-lock-timeout', severity: 'high', category: 'database', status: 'open', count: 42, affected_workers: ['wrk-db-01', 'wrk-db-02', 'wrk-db-14', 'wrk-db-29'], affected_chiefs: ['chief-backend-core'], affected_tasks: ['task-mig-101', 'task-mig-102'], taint_sources: ['trusted'], has_untrusted_taint: false, sample_title: 'SQLite WAL lock exceeded 8s during parallel schema verification', sample_detail: '42 logical verifiers observed identical contention on migration replay; batch-approve serialized replay queue.', oldest_at: at(18), newest_at: at(2), escalation_ids: ['esc_demo_1', 'esc_demo_2', 'esc_demo_3'], sample_items: [{ escalation_id: 'esc_demo_1', worker_id: 'wrk-db-01', task_id: 'task-mig-101', title: 'WAL lock contention', detail: 'Replay queue contention on shard 01', taint_source: 'trusted', created_at: at(2) }] },
    { packet_id: 'pkt_demo_sec_02', cluster_key: 'security:untrusted-readme-injection', severity: 'critical', category: 'security', status: 'open', count: 19, affected_workers: ['wrk-scout-08', 'wrk-scout-12'], affected_chiefs: ['chief-research'], affected_tasks: ['task-oss-204'], taint_sources: ['external_untrusted'], has_untrusted_taint: true, sample_title: 'CaMeL quarantined prompt-injection directive in external repo README', sample_detail: '19 scout workers tripped never-tainted-control-exec on an external repository containing hidden HTML override instructions.', oldest_at: at(11), newest_at: at(1), escalation_ids: ['esc_demo_4', 'esc_demo_5'], sample_items: [{ escalation_id: 'esc_demo_4', worker_id: 'wrk-scout-08', task_id: 'task-oss-204', title: 'Hidden HTML system override', detail: 'Blocked control-plane execution from external_untrusted source', taint_source: 'external_untrusted', created_at: at(1) }] },
  ];
  const escalationMetrics = { total_escalations: 186, distinct_clusters: 4, total_open: 61, distinct_open_clusters: 2, decided_escalations: 125, merged_or_completed_tasks: 284, human_decisions: 3, compression_ratio: 46.5, attention_leverage: 94.67, escalation_decision_leverage: 41.67 };
  const institutions = [
    { institution_id: 'inst_demo_l1_01', tier: 'L1_hard_constraint', precedence_rank: 1, title: 'Reject self-approval on high-risk merges', trigger_pattern: 'merge_queue:high_risk', executable_check: 'gate:verifyRevisionApprovalBinding:distinct_actor', rationale: 'Prevents single-agent compromise from self-approving destructive repository merges.', source_decision_id: 'esc_hist_09', hit_count: 18, false_positive_count: 0, false_positive_rate: 0, status: 'active', falsified_reason: null, created_at: at(720), updated_at: at(25) },
    { institution_id: 'inst_demo_l2_02', tier: 'L2_automated_check', precedence_rank: 2, title: 'Run zero-dep syntax and quality audit before merge', trigger_pattern: 'src/*.mjs', executable_check: 'node --check src/*.mjs && collab-hub quality --strict', rationale: 'Catches empty catch handlers, middle-dot regressions, and syntax errors deterministically.', source_decision_id: 'esc_hist_14', hit_count: 64, false_positive_count: 2, false_positive_rate: 0.0313, status: 'active', falsified_reason: null, created_at: at(1200), updated_at: at(8) },
    { institution_id: 'inst_demo_l3_03', tier: 'L3_prose_rule', precedence_rank: 3, title: 'Prefer file-handoff war rooms over freeform agent chat', trigger_pattern: 'multi_agent_coordination', executable_check: 'manual-review-guidance', rationale: 'Reduces token churn by keeping cross-lane handoffs in typed spec, patch, and test_report slots.', source_decision_id: null, hit_count: 11, false_positive_count: 4, false_positive_rate: 0.3636, status: 'active', falsified_reason: null, created_at: at(2400), updated_at: at(90) },
  ];
  const fleetClusters = [
    ['backend-core', 420, 118, 286, 14, 2, 0.681, 148.2, 1200, 42],
    ['ui-craft', 260, 64, 190, 6, 0, 0.7308, 74.5, 800, 0],
    ['security-research', 310, 92, 205, 12, 1, 0.6613, 91.1, 900, 19],
    ['qa-verifiers', 210, 45, 162, 3, 0, 0.7714, 38.4, 600, 0],
  ].map(([cluster_key, total_workers, active_workers, idle_workers, paused_workers, error_workers, rational_idle_ratio, total_spent_usd, total_budget_usd, open_escalations]) => ({ cluster_key, total_workers, active_workers, idle_workers, paused_workers, error_workers, rational_idle_ratio, total_spent_usd, total_budget_usd, open_escalations, updated_at: at(0) }));

  return {
    version: '6.0.0', demo_mode: true, generated_at: at(0),
    governance_overview: {
      generated_at: at(0), global_pause: { paused: false, reason: '', actor: null, updated_at: null }, tier_override: { tier: null, reason: '', actor: null, updated_at: null },
      tier_policy: tierPolicy, tier_a_worktree_cap: getTierAWorktreeCap(),
      charter_summary: { total: charterRules.length, enabled: charterRules.length, immutable_closed: charterRules.length, total_hits: charterRules.reduce((s, r) => s + r.hit_count, 0) },
      charter_rules: charterRules, escalation_metrics: escalationMetrics,
      institution_summary: { total: 3, active: 3, falsified: 0, by_tier: { L1_hard_constraint: 1, L2_automated_check: 1, L3_prose_rule: 1 } },
      fleet_summary: { logical_workers: 1200, physical_members_online: 5, effective_agent_count: 1200, active_workers: 319, idle_workers: 843, paused_workers: 35 },
    },
    escalations: { generated_at: at(0), status: 'open', clusters: escalationClusters, metrics: escalationMetrics },
    institutions,
    rot_audit: {
      audited_at: at(0), total_active: 3, flagged_count: 1, healthy_count: 2, max_fp_rate: 0.25, stale_days: 30,
      flagged_rules: [{ ...institutions[2], rot_flags: [{ code: 'high_false_positive_rate', severity: 'high', detail: 'False positive rate 36.4% exceeds 25% threshold (4/11).' }] }],
      recommendations: [{ institution_id: 'inst_demo_l3_03', action: 'falsify_or_refine', detail: 'Refine or retire noisy L3 prose rule exceeding 25% FP rate.' }],
    },
    fleet_overview: { generated_at: at(0), query_ms: 0.28, complexity: 'O(clusters)', total_workers: 1200, active_workers: 319, idle_workers: 843, paused_workers: 35, error_workers: 3, rational_idle_ratio: 0.7025, rational_idle_pct: 70.3, tier_a_physical_count: 6, tier_a_worktree_cap: getTierAWorktreeCap(), tier_b_logical_count: 1194, max_logical_fleet_size: MAX_LOGICAL_FLEET_SIZE, total_spent_usd: 352.2, total_budget_usd: 3500.0, budget_utilization_pct: 10.06, open_escalations: 61, cluster_count: 4, governance_tier: tierPolicy, clusters: fleetClusters },
    fleet_workers: {
      total: 1200, limit: 100, offset: 0,
      workers: [
        { worker_id: 'phys-wt-01', pool_tier: 'tier_a_physical', role: 'chief', provider: 'codex', chief_id: null, cluster_key: 'backend-core', state: 'active', current_task_id: 'task-v6-core', claim_version: 3, monthly_budget_usd: 80, monthly_spent_usd: 14.2, paused: false, wakeup_coalesced_count: 4, last_wakeup_at: at(2), last_heartbeat_at: at(0), meta: { worktree: 'wt-v6-core' }, created_at: at(480), updated_at: at(0) },
        { worker_id: 'phys-wt-02', pool_tier: 'tier_a_physical', role: 'chief', provider: 'claude', chief_id: null, cluster_key: 'ui-craft', state: 'idle', current_task_id: null, claim_version: 1, monthly_budget_usd: 80, monthly_spent_usd: 9.8, paused: false, wakeup_coalesced_count: 1, last_wakeup_at: at(15), last_heartbeat_at: at(0), meta: { worktree: 'wt-v6-ui' }, created_at: at(480), updated_at: at(0) },
        { worker_id: 'log-spec-0412', pool_tier: 'tier_b_logical', role: 'specialist', provider: 'gemini', chief_id: 'phys-wt-01', cluster_key: 'backend-core', state: 'active', current_task_id: 'task-arena-verify', claim_version: 2, monthly_budget_usd: 25, monthly_spent_usd: 3.15, paused: false, wakeup_coalesced_count: 7, last_wakeup_at: at(1), last_heartbeat_at: at(0), meta: {}, created_at: at(300), updated_at: at(0) },
      ],
    },
    arena_runs: [{
      arena_id: 'arena_demo_01', title: 'Optimize SQLite Rollup Refresh Under 3,000 Workers', spec_summary: 'Maintain O(clusters) <1ms overview query latency with single-transaction heartbeat batching.',
      context_policy: 'blind_isolated', risk_level: 'high', max_review_rounds: 2, current_round: 1, status: 'ready_to_merge', blind_masked: false, candidate_count: 3,
      candidates: [
        { candidate_id: 'cand_codex', blind_token: 'bld_91f2a4c0', agent_id: 'codex', model: 'gpt-5.4-codex', model_family: 'openai', summary: 'Single BEGIN IMMEDIATE batch transaction with incremental cluster_key rollup refresh.', patch_ref: 'git:a18f2c', premise_hashes: ['p_wal_01'], cost_usd: 0.42, submitted_at: at(28) },
        { candidate_id: 'cand_claude', blind_token: 'bld_34b7e8d1', agent_id: 'claude', model: 'claude-opus-4-6', model_family: 'anthropic', summary: 'Prepared statement cache plus trigger-free rollup upsert per touched cluster.', patch_ref: 'git:b92d4e', premise_hashes: ['p_stmt_02'], cost_usd: 0.56, submitted_at: at(27) },
        { candidate_id: 'cand_gemini', blind_token: 'bld_77c1f9a2', agent_id: 'agy', model: 'gemini-3-pro', model_family: 'google', summary: 'WAL micro-batcher with index-only Tier-A ceiling check.', patch_ref: 'git:c44e9a', premise_hashes: ['p_idx_03'], cost_usd: 0.24, submitted_at: at(26) },
      ],
      verifications: [
        { verification_id: 'ver_01', candidate_id: 'cand_codex', tier: 'T0_deterministic', weight: 100, passed: true, score: 1, weighted_points: 100, judge_model: 'node-test', judge_family: 'deterministic', evidence_ref: 'bench:3000-workers-18ms', detail: '3000 worker batch in 18.4ms, overview 0.31ms', verified_at: at(20) },
        { verification_id: 'ver_02', candidate_id: 'cand_codex', tier: 'T2_cross_family_blind', weight: 50, passed: true, score: 0.94, weighted_points: 47, judge_model: 'claude-opus-4-6', judge_family: 'anthropic', evidence_ref: 'blind-review-01', detail: 'Cross-family blind pass confirmed zero lock leaks', verified_at: at(19) },
      ],
      review_rounds: [{ round: 1, reviewer_actor: 'claude-blind', reviewer_family: 'anthropic', critical_high_found: 0, medium_low_found: 1, notes: 'Zero critical or high defects; breaker tripped to merge_now.', breaker_status: 'stopped_diminishing_returns', breaker_reason: 'zero_critical_high_findings', recommendation: 'merge_now', recorded_at: at(15) }],
      breaker_status: 'stopped_diminishing_returns', winner_candidate_id: 'cand_codex', falsified_reason: null, taint_warnings: [], budget_cap_usd: 5.0, spent_usd: 1.22, created_at: at(35), updated_at: at(15),
    }],
    truth_ladder_weights: TRUTH_LADDER_WEIGHTS,
    war_rooms: [{
      war_room_id: 'wr_demo_v6', title: 'v6.0 Governance Core Release Readiness', chief_id: 'phys-wt-01', governance_tier: 'tier_3_org_scale', status: 'active', context_mode: 'file_handoff',
      participants: ['codex', 'claude', 'agy'], slot_counts: { spec: 1, patch: 1, test_report: 1, audit: 1, decision: 0 },
      artifacts: [
        { artifact_id: 'art_spec_1', slot: 'spec', title: 'v6 Governance Contract', file_path: 'SPEC.md', summary: 'Defines 3->3000 tiers, CaMeL separation, and 4-tier Truth Ladder.', content_sha256: 'e3b0c44298fc1c14', author: 'agy', meta: {}, created_at: at(45) },
        { artifact_id: 'art_patch_1', slot: 'patch', title: 'Zero-Dep Governance Engine', file_path: 'src/collab-v6.mjs', summary: 'Implemented atomic batch heartbeats and Paperclip 409 checkout.', content_sha256: 'a94a8fe5ccb19ba6', author: 'codex', meta: {}, created_at: at(22) },
        { artifact_id: 'art_test_1', slot: 'test_report', title: 'Unit & Load Suite', file_path: 'test/v6-governance.test.mjs', summary: '3000 logical workers verified under 40ms write and <1ms read.', content_sha256: '4b227777d4dd1fc6', author: 'codex', meta: {}, created_at: at(16) },
        { artifact_id: 'art_audit_1', slot: 'audit', title: 'Strict Anti-Slop Gate', file_path: 'quality-audit.json', summary: '0 stubs, 0 empty catches, 0 middle dots, MIT clean-room verified.', content_sha256: 'ef2d127de37b942b', author: 'claude', meta: {}, created_at: at(10) },
      ],
      created_at: at(50), updated_at: at(10),
    }],
    routines: [
      { routine_id: 'rtn_demo_rot', title: 'Nightly Rule-Rot and Stale Institution Audit', trigger_mode: 'cron', event_filter: '', cron_expr: '0 3 * * *', coalesce_window_ms: 60000, budget_cap_usd: 2.5, spent_usd: 0.35, remaining_budget_usd: 2.15, action_payload: { action: 'audit_rule_rot', max_fp_rate: 0.25 }, paused: false, fire_count: 7, coalesced_skips: 2, last_fired_at: at(180), created_at: at(10080), updated_at: at(180) },
      { routine_id: 'rtn_demo_taint', title: 'Event-Driven Untrusted PR Taint Quarantine', trigger_mode: 'event', event_filter: 'pr.opened', cron_expr: '', coalesce_window_ms: 15000, budget_cap_usd: 5.0, spent_usd: 0.85, remaining_budget_usd: 4.15, action_payload: { action: 'camel_taint_scan', quarantine_on_high: true }, paused: false, fire_count: 17, coalesced_skips: 9, last_fired_at: at(4), created_at: at(4320), updated_at: at(4) },
    ],
    microapps: [{
      app_id: 'app_demo_kpi', slug: 'executive-attention-leverage', title: 'Executive Attention Leverage Scorecard', description: 'Declarative zero-HTML outcome microapp tracking 1% escalation compression.', source_sop: 'SOP-V6-ESCALATION-TRIAGE',
      schema: { view: 'kpi_cards', columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Current' }, { key: 'target', label: 'Target' }] },
      data: [{ metric: 'Human Attention Leverage', value: '94.7 tasks/decision', target: '>= 50' }, { metric: 'Escalation Compression', value: '46.5x', target: '>= 20x' }, { metric: 'Rational Idle Ratio', value: '70.3%', target: 'Visible & Respected' }, { metric: 'Cost per Merged Task', value: '$0.21', target: '<= $0.50' }],
      created_by: 'operator', created_at: at(300), updated_at: at(5),
    }],
    finops_flamegraph: {
      generated_at: at(0), overall_grade: 'A', overall_cache_hit_rate_pct: 91.4, prefix_reuse_pct: 84.2, input_tokens: 4820000, cached_tokens: 4405480, cache_creation_tokens: 185000, live_cost_usd_7d: 54.12, arena_spent_usd: 4.85, fleet_spent_usd: 0.0, total_cost_usd: 58.97, est_cache_savings_usd_7d: 264.3, completed_tasks: 284, failed_tasks: 6, cost_per_merged_task_usd: 0.2076, mcp_servers_enabled: 4, mcp_tool_count: 36, est_mcp_schema_tokens: 5040, abandoned_worktrees: 1, abandoned_worktree_waste_tokens: 18500, abandoned_worktree_waste_usd: 0.0555,
      alerts: [{ kind: 'abandoned_worktree_token_waste', severity: 'warn', abandoned_worktrees: 1, est_waste_usd: 0.0555, message: '1 abandoned worktree accounts for ~$0.0555 in unmerged token churn.' }],
      recommendations: [{ action: 'keep_cockpit_mcp_profile', target: 'mcp_servers', impact_estimate: '36 tools keeps shared prefix cache > 90%', detail: 'Avoid enabling full 57-tool schemas on high-frequency workers.' }],
      flamegraph_segments: [
        { segment: 'system_charter_prefix', label: 'System and Charter Prefix', tokens: 3171946, share_pct: 65.5, cache_status: 'hit', stability_score: 0.98 },
        { segment: 'workspace_context_files', label: 'Workspace Repo Map and Context', tokens: 1233534, share_pct: 25.5, cache_status: 'hit', stability_score: 0.87 },
        { segment: 'dynamic_turns_and_arena', label: 'Dynamic Turns and Arena Verification', tokens: 599520, share_pct: 12.4, cache_status: 'miss', stability_score: 0.28 },
        { segment: 'mcp_tool_schemas', label: 'MCP Tool Schema Prefix', tokens: 5040, share_pct: 0.1, cache_status: 'stable', stability_score: 0.92 },
        { segment: 'abandoned_worktree_waste', label: 'Abandoned Worktree Token Waste', tokens: 18500, share_pct: 0.4, cache_status: 'waste', stability_score: 0.0 },
      ],
      agent_breakdown: [
        { agent_id: 'codex', input_tokens: 2140000, cached_tokens: 1990200, cache_hit_rate_pct: 93.0, est_cost_usd_7d: 21.4, mcp_calls: 118 },
        { agent_id: 'claude', input_tokens: 1620000, cached_tokens: 1474200, cache_hit_rate_pct: 91.0, est_cost_usd_7d: 24.8, mcp_calls: 84 },
        { agent_id: 'agy', input_tokens: 1060000, cached_tokens: 941080, cache_hit_rate_pct: 88.8, est_cost_usd_7d: 7.92, mcp_calls: 96 },
      ],
    },
    protocols: getProtocolConvergenceInfo(baseUrl),
  };
}

const agUiSnapshotCache = new WeakMap();
function buildAgUiLiveSnapshot(db, baseUrl) {
  const snapKey = db ? `${getDbSnapshotKey(db)}|${baseUrl}` : null;
  const cached = snapKey ? agUiSnapshotCache.get(db) : null;
  if (cached && cached.key === snapKey) return cached.snapshot;
  const gov = getGovernanceOverview(db), fleet = getFleetOverview(db), esc = listEscalationClusters(db, { status: 'open', limit: 20 }), arenas = listArenaRuns(db, { limit: 20 });
  const snapshot = {
    governance: { tier: gov.tier_policy.tier, global_paused: Boolean(gov.global_pause?.paused), charter_hits: gov.charter_summary.total_hits, active_institutions: gov.institution_summary.active },
    fleet: { total_workers: fleet.total_workers, active_workers: fleet.active_workers, idle_workers: fleet.idle_workers, paused_workers: fleet.paused_workers, rational_idle_ratio: fleet.rational_idle_ratio, cluster_count: fleet.cluster_count },
    escalations: { total_open: esc.metrics.total_open, distinct_open_clusters: esc.metrics.distinct_open_clusters, compression_ratio: esc.metrics.compression_ratio, attention_leverage: esc.metrics.attention_leverage },
    arena: { total_runs: arenas.length, collecting: arenas.filter((a) => a.status === 'collecting').length, verified: arenas.filter((a) => a.status === 'verified' || a.status === 'ready_to_merge').length },
    protocols: getProtocolConvergenceInfo(baseUrl).standards,
  };
  if (snapKey) agUiSnapshotCache.set(db, { key: snapKey, snapshot });
  return snapshot;
}

const queryRoutes = new Map();
const commandRoutes = new Map();
const routes = { get: (p, h) => queryRoutes.set(p, h), post: (p, h) => commandRoutes.set(p, h) };
const checkBatchLimit = (size, kind) => {
  if (size > MAX_LOGICAL_FLEET_SIZE) throw Object.assign(new Error(`${kind} batch size (${size}) exceeds maximum of ${MAX_LOGICAL_FLEET_SIZE}.`), { code: 'BATCH_LIMIT_EXCEEDED', cap: MAX_LOGICAL_FLEET_SIZE });
};

routes.get('/api/v6/governance/overview', { demo: (d) => d.governance_overview, live: (db, q) => getGovernanceOverview(db, { riskLevel: q.get('risk_level') || 'low' }) });
routes.get('/api/v6/escalations', { demo: (d) => d.escalations, live: (db, q) => listEscalationClusters(db, { status: q.get('status') || 'open', severity: q.get('severity') || null, limit: Number(q.get('limit') || '100') }) });
routes.get('/api/v6/institutions', { demo: (d) => ({ institutions: d.institutions }), live: (db, q) => ({ institutions: listInstitutions(db, { status: q.get('status') || null, tier: q.get('tier') || null, limit: Number(q.get('limit') || '100') }) }) });
routes.get('/api/v6/institutions/rot-audit', { demo: (d) => d.rot_audit, live: (db, q) => auditRuleRot(db, { maxFpRate: Number(q.get('max_fp_rate') || '0.25'), staleDays: Number(q.get('stale_days') || '30') }) });
routes.get('/api/v6/fleet/overview', { demo: (d) => d.fleet_overview, live: (db) => getFleetOverview(db) });
routes.get('/api/v6/fleet/workers', { demo: (d) => d.fleet_workers, live: (db, q) => listLogicalWorkers(db, { clusterKey: q.get('cluster_key') || null, poolTier: q.get('pool_tier') || null, state: q.get('state') || null, chiefId: q.get('chief_id') || null, limit: Number(q.get('limit') || '100'), offset: Number(q.get('offset') || '0') }) });
routes.get('/api/v6/arena', { demo: (d) => ({ runs: d.arena_runs, weights: TRUTH_LADDER_WEIGHTS }), live: (db, q, req) => ({ runs: listArenaRuns(db, { status: q.get('status') || null, limit: Number(q.get('limit') || '50'), revealBlind: q.get('reveal') === '1' && req.headers['x-collabhub-csrf'] === '1' }), weights: TRUTH_LADDER_WEIGHTS }) });
routes.get('/api/v6/war-rooms', { demo: (d) => ({ war_rooms: d.war_rooms }), live: (db, q) => ({ war_rooms: listWarRooms(db, { status: q.get('status') || null, limit: Number(q.get('limit') || '50') }) }) });
routes.get('/api/v6/routines', { demo: (d) => ({ routines: d.routines }), live: (db, q) => ({ routines: listRoutines(db, { triggerMode: q.get('trigger_mode') || null, limit: Number(q.get('limit') || '100') }) }) });
routes.get('/api/v6/microapps', { demo: (d) => ({ microapps: d.microapps }), live: (db, q) => ({ microapps: listMicroapps(db, { slug: q.get('slug') || null, limit: Number(q.get('limit') || '50') }) }) });
routes.get('/api/v6/finops/cache-flamegraph', { demo: (d) => d.finops_flamegraph, live: (db, q) => computePromptCacheFlamegraph(db, { includeLocalScan: q.get('local_scan') === '1' }) });

routes.post('/api/v6/governance/charter', (db, b) => b?.mode === 'evaluate' ? evaluateConstitutionalGate(db, b) : { ok: true, rule: saveCharterRule(db, b) });
routes.post('/api/v6/governance/tier', (db, b) => b?.mode === 'evaluate'
  ? evaluateGovernanceTier({ agentCount: b.agent_count ?? b.agentCount ?? 1, riskLevel: b.risk_level ?? b.riskLevel ?? 'low', overrideTier: b.override_tier ?? b.overrideTier ?? null })
  : { ok: true, ...setGovernanceTierOverride(db, { tier: b.tier ?? null, reason: b.reason || '', actor: b.actor || 'operator' }) });
routes.post('/api/v6/governance/pause', (db, b) => ({ ok: true, ...toggleFleetPause(db, { paused: b.paused, reason: b.reason || '', actor: b.actor || 'operator', cascadeWorkers: Boolean(b.cascade_workers ?? b.cascadeWorkers) }) }));
routes.post('/api/v6/governance/worthiness', (_db, b) => evaluateProblemWorthiness(b));
routes.post('/api/v6/governance/taint-check', (_db, b) => tagDataTaint(b));
routes.post('/api/v6/governance/approval-bind', (db, b) => (b?.mode === 'verify' || b?.binding)
  ? verifyRevisionApprovalBinding(b.binding, { db, currentPlanRevisionSha: b.current_plan_revision_sha ?? b.currentPlanRevisionSha ?? '', approverActor: 'operator', expectedActionType: b.expected_action_type ?? b.expectedActionType ?? null, expectedPayload: b.expected_payload ?? b.expectedPayload, consume: Boolean(b.consume) })
  : computeRevisionApprovalBinding(db, { ...b, requesterActor: 'operator', requester_actor: 'operator' }));
routes.post('/api/v6/escalations/ingest', (db, b) => { checkBatchLimit((Array.isArray(b) ? b : (Array.isArray(b?.items) ? b.items : [b])).length, 'Escalation'); return { ok: true, ...ingestEscalation(db, b) }; });
routes.post('/api/v6/escalations/decide', decideEscalationCluster);
routes.post('/api/v6/institutions/compile', (db, b) => ({ ok: true, institution: compileJudgment(db, b) }));
routes.post('/api/v6/institutions/falsify', (db, b) => ({ ok: true, institution: falsifyInstitution(db, b) }));
routes.post('/api/v6/fleet/worker', (db, b) => ({ ok: true, worker: upsertLogicalWorker(db, b) }));
routes.post('/api/v6/fleet/heartbeat-batch', (db, b) => { const items = Array.isArray(b) ? b : (b.workers || b.items || []); if (!Array.isArray(items)) throw new Error('workers or items must be an array'); checkBatchLimit(items.length, 'Heartbeat'); return { ok: true, ...heartbeatLogicalWorkersBatch(db, items) }; });
routes.post('/api/v6/fleet/checkout', checkoutLogicalTaskAtomic);
routes.post('/api/v6/fleet/pause', (db, b) => ({ ok: true, worker: pauseLogicalWorker(db, b) }));
routes.post('/api/v6/arena/create', (db, b) => ({ ok: true, arena: createArenaRun(db, b) }));
routes.post('/api/v6/arena/candidate', (db, b) => ({ ok: true, ...submitBlindCandidate(db, b) }));
routes.post('/api/v6/arena/verify', (db, b) => ({ ok: true, ...verifyTruthLadder(db, b) }));
routes.post('/api/v6/arena/review-round', (db, b) => ({ ok: true, ...recordReviewRound(db, b) }));
routes.post('/api/v6/arena/falsify', (db, b) => ({ ok: true, ...falsifyArenaConsensus(db, b) }));
routes.post('/api/v6/war-rooms/create', (db, b) => ({ ok: true, war_room: createWarRoom(db, b) }));
routes.post('/api/v6/war-rooms/artifact', (db, b) => ({ ok: true, ...postWarRoomArtifact(db, b) }));
routes.post('/api/v6/routines/save', (db, b) => ({ ok: true, routine: saveRoutine(db, b) }));
routes.post('/api/v6/routines/trigger', (db, b) => {
  const safe = { ...(b || {}) };
  delete safe.nowMs; delete safe.now_ms; delete safe.force;
  const rawCost = Number(safe.estimated_cost_usd ?? safe.estimatedCostUsd);
  if (Number.isFinite(rawCost) && rawCost <= 0) { safe.estimated_cost_usd = 0.05; safe.estimatedCostUsd = 0.05; }
  return { ok: true, ...triggerRoutine(db, safe) };
});
routes.post('/api/v6/microapps/save', (db, b) => ({ ok: true, microapp: saveMicroapp(db, b) }));

const largeBatchRoutes = new Set(['/api/v6/escalations/ingest', '/api/v6/fleet/heartbeat-batch']);

export async function handleV6Routes(req, res, url, db, dispatchDeps = {}, helpers = {}) {
  const { sendJson, readBoundedJson, baseHeaders = {} } = helpers;
  if (!url?.pathname?.startsWith('/api/v6/')) return false;
  const isDemo = url.searchParams.get('demo') === '1', baseUrl = resolveBaseUrl(req, url);

  if (req.method === 'GET' && url.pathname === '/api/v6/demo-bundle') { sendJson(res, 200, buildV6DemoBundle(baseUrl)); return true; }
  const query = req.method === 'GET' && queryRoutes.get(url.pathname);
  if (query && isDemo) { sendJson(res, 200, query.demo(buildV6DemoBundle(baseUrl))); return true; }
  const command = req.method === 'POST' && commandRoutes.get(url.pathname);
  if (command || query) {
    const body = command ? await readBoundedJson(req, largeBatchRoutes.has(url.pathname) ? 2 * 1024 * 1024 : undefined) : undefined;
    try { sendJson(res, 200, command ? command(db, body) : query.live(db, url.searchParams, req)); }
    catch (err) { sendRouteError(sendJson, res, err); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v6/protocols') { sendJson(res, 200, getProtocolConvergenceInfo(baseUrl)); return true; }
  if (req.method === 'POST' && url.pathname === '/api/v6/acp/rpc') {
    const parsed = await readBoundedJson(req), MAX_ACP = 64;
    try {
      if (typeof parsed?.ndjson === 'string') {
        const stream = parseAcpNdjsonStream(parsed.ndjson);
        if (stream.messages.length > MAX_ACP) { sendJson(res, 400, { error: `ACP RPC NDJSON batch (${stream.messages.length}) exceeds maximum of ${MAX_ACP} messages per request.`, code: 'ACP_BATCH_LIMIT_EXCEEDED', cap: MAX_ACP }); return true; }
        sendJson(res, 200, { responses: stream.messages.map((m) => handleAcpRpcMessage(db, m)), parse_errors: stream.errors }); return true;
      }
      if (Array.isArray(parsed)) {
        if (parsed.length > MAX_ACP) { sendJson(res, 400, { error: `ACP RPC array batch (${parsed.length}) exceeds maximum of ${MAX_ACP} messages per request.`, code: 'ACP_BATCH_LIMIT_EXCEEDED', cap: MAX_ACP }); return true; }
        sendJson(res, 200, parsed.map((m) => handleAcpRpcMessage(db, m))); return true;
      }
      sendJson(res, 200, handleAcpRpcMessage(db, parsed));
    } catch (err) { sendRouteError(sendJson, res, err); }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/v6/ag-ui/stream') {
    const isOnce = url.searchParams.get('once') === '1' || isDemo;
    const maxBp = Number(helpers.MAX_SSE_BACKPRESSURE_BYTES) || MAX_SSE_BACKPRESSURE_BYTES;
    let prevState;
    try {
      prevState = isDemo ? (({ governance_overview, fleet_overview, escalations }) => ({ governance: governance_overview.tier_policy, fleet: fleet_overview, escalations: escalations.metrics }))(buildV6DemoBundle(baseUrl)) : buildAgUiLiveSnapshot(db, baseUrl);
    } catch (err) { sendRouteError(sendJson, res, err); return true; }

    let closed = false, keepaliveTimer = null, debounceTimer = null, unregisterSse = null, onHubEvent = null;
    const cleanup = () => {
      if (closed) return;
      closed = true; clearTimeout(debounceTimer); clearInterval(keepaliveTimer);
      if (onHubEvent) hubBus.off('hub-event', onHubEvent);
      try { unregisterSse?.(); } catch { /* closing */ }
    };
    if (!isOnce && typeof helpers.registerSseClient === 'function') {
      unregisterSse = helpers.registerSseClient(res, { kind: 'ag-ui', onCleanup: cleanup });
      if (!unregisterSse) { sendJson(res, 503, { error: 'Too many SSE subscribers' }); return true; }
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    const runId = `agui_${Date.now().toString(36)}`;
    let seq = 1;
    const writeSafe = (chunk) => {
      if (closed || isSseUnwritable(res, maxBp)) { cleanup(); try { if (!res.destroyed && !res.writableEnded) res.destroy(); } catch {} return false; }
      try { res.write(chunk); return true; } catch (err) { console.error(`[collab-hub:v6] AG-UI SSE write failed: ${err.message}`); cleanup(); return false; }
    };
    writeSafe(SSE_RETRY_FRAME);
    writeSafe(encodeAgUiEvent('RUN_STARTED', { runId, threadId: 'collab-hub-v6' }, { eventId: `ag-${seq++}` }));
    writeSafe(encodeAgUiEvent('STATE_SNAPSHOT', { snapshot: prevState }, { eventId: `ag-${seq++}` }));
    if (isOnce) { writeSafe(encodeAgUiEvent('RUN_FINISHED', { runId }, { eventId: `ag-${seq++}` })); cleanup(); if (!res.destroyed && !res.writableEnded) res.end(); return true; }
    const dbStreamKey = getBusStreamKey(db);
    onHubEvent = (event) => {
      if (closed || res.destroyed || res.writableEnded) return;
      const evKey = event?.[DB_STREAM_KEY_SYM] || null;
      if (dbStreamKey && evKey && evKey !== dbStreamKey) return;
      if (!debounceTimer) {
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (closed || res.destroyed || res.writableEnded || !db || db.isOpen === false) return;
          try {
            const nextState = buildAgUiLiveSnapshot(db, baseUrl);
            const delta = buildAgUiStateDelta(prevState, nextState, { eventId: `ag-${seq++}` });
            if (delta.op_count > 0) { prevState = nextState; writeSafe(delta.sse); }
          } catch (err) { console.error(`[collab-hub:v6] AG-UI delta build error: ${err.message}`); }
        }, 250);
        debounceTimer.unref?.();
      }
    };
    hubBus.on('hub-event', onHubEvent);
    keepaliveTimer = startSseHeartbeat(writeSafe);
    req.on('close', cleanup); res.on('close', cleanup);
    return true;
  }
  return false;
}

export default { handleV6Routes, buildV6DemoBundle };
