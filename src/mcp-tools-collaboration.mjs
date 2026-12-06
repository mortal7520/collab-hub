import { getProtocolConvergenceInfo } from './acp-bridge.mjs';
import { createApprovalRequest, decideApprovalRequest, deleteExecutionBrake, evaluateExecutionGates, expireStaleApprovals, listApprovalRequests, listExecutionBrakes, saveExecutionBrake } from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import * as v6Core from './collab-v6.mjs';
import { DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { runDogfoodAudit } from './dogfood.mjs';
import { analyzeArchitectureHealth, getEvidenceReceipt, listAssets, scanProjectAssets } from './dual-graph.mjs';
import { analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask, getEvolutionSummary, listImprovementItems, resolveImprovementItem, verifyUpgradeTask } from './evolution-api.mjs';
import { evidenceActions, graphActions } from './graph-actions.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';
import { auditTokenEfficiency, getLiveAgentUsage } from './live-usage.mjs';
import { assertOperatorAuthority, assertOptionalBool, dispatchAction, resolveToolAuthor, resolveToolOperator, wireArgs } from './mcp-tool-policy.mjs';
import { dispatchWorktreeRework } from './merge-queue.mjs';
import { auditDeliverableQuality, buildAdversarialReviewBrief, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';
import { roomOps } from './room-ops.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';
import { mergeQueueOps, worktreeCommentOps } from './worktree-ops.mjs';
import { reconcileWorktreeMerge } from './worktree.mjs';

const MERGE_QUEUE_ACTIONS = new Set(['list', 'enqueue', 'remove', 'validate', 'process']);
const PRIVILEGED_APPROVAL_ACTIONS = new Set([
  'approve', 'reject', 'approve_and_resume', 'save_brake', 'delete_brake', 'reconcile_merge',
  'decide_escalation_cluster', 'toggle_fleet_pause', 'save_charter_rule', 'set_governance_tier', 'approval_bind',
]);

function scaffoldOpts(a, defaultOut) {
  assertOptionalBool(a.write, 'write');
  assertOptionalBool(a.overwrite, 'overwrite');
  return { projectDir: a.project_dir || null, projectName: a.project || null, write: a.write === true, overwrite: a.overwrite === true, outputPath: a.output_path || defaultOut };
}

const SWARM_DETACHED = Object.freeze({ ok: true, detached: true, status: 'detached', module_id: 'swarm-cortex' });
const PRIVILEGED_SWARM_ACTIONS = new Set([
  'swarm_verify', 'swarm_land', 'swarm_swap', 'swarm_salvage', 'swarm_retire', 'swarm_set_state',
]);

function dispatchSwarmConsensus(db, act, a, opts) {
  if (PRIVILEGED_SWARM_ACTIONS.has(act)) assertOperatorAuthority(opts, `collab_consensus.${act}`);
  ensureKernelPacksBooted({ db });
  const callerOrigin = opts?.fromMcpProtocol ? 'mcp' : 'internal';
  const call = (cap, payload) => callCapabilitySync(cap, payload, { fallback: SWARM_DETACHED, callerOrigin });
  const { db: _d, onEvent: _e, ...safeA } = (a && typeof a === 'object' ? a : {});
  const swarmId = safeA.swarm_id || safeA.room_id || null;
  if (act === 'swarm_admit') return call('swarm-cortex:admit', { ...safeA, db });
  if (act === 'swarm_create') return call('swarm-cortex:create', { ...safeA, db });
  if (act === 'swarm_list') return call('swarm-cortex:lifecycle', { action: 'list', db });
  if (act === 'swarm_status') return call('swarm-cortex:lifecycle', { ...safeA, action: 'status', swarm_id: swarmId, db });
  if (act === 'swarm_fanout') return call('swarm-cortex:fanout', { ...safeA, swarm_id: swarmId, db });
  if (act === 'swarm_post') return call('swarm-cortex:post', { ...safeA, swarm_id: swarmId, db });
  if (act === 'swarm_board') return call('swarm-cortex:board', { ...safeA, swarm_id: swarmId, db });
  if (act === 'swarm_claim') return call('swarm-cortex:claim-next', { ...safeA, swarm_id: swarmId, db });
  if (act === 'swarm_submit_review') return call('swarm-cortex:verify-ticket', { ...safeA, action: 'submit_review', swarm_id: swarmId, db });
  if (act === 'swarm_verify') return call('swarm-cortex:verify-ticket', { ...safeA, action: 'verify', swarm_id: swarmId, db });
  if (act === 'swarm_land') return call('swarm-cortex:land-ticket', { ...safeA, swarm_id: swarmId, db });
  if (act === 'swarm_monitor') return call('swarm-cortex:monitor', { ...safeA, swarm_id: swarmId, db });
  if (['swarm_swap', 'swarm_salvage', 'swarm_retire', 'swarm_set_state', 'swarm_replay'].includes(act)) {
    return call('swarm-cortex:lifecycle', { ...safeA, action: act.slice('swarm_'.length), swarm_id: swarmId, db });
  }
  return null;
}

export const collaborationTools = {
  collab_worktree_comments: (db, a, opts) => dispatchAction('collab_worktree_comments', a.action, {
    list: () => worktreeCommentOps.list(db, a.task_id),
    add: () => worktreeCommentOps.add(db, a, { author: resolveToolAuthor(opts, a.author, 'reviewer') }),
    resolve: () => worktreeCommentOps.resolve(db, a),
    dispatch_rework: () => dispatchWorktreeRework(db, { taskId: a.task_id, member: a.member || null, extraNote: a.extra_note || '' }),
  }),
  collab_merge_queue(db, a) {
    if (MERGE_QUEUE_ACTIONS.has(a.action)) return mergeQueueOps[a.action](db, a);
    throw new Error(`Unsupported collab_merge_queue action: ${a.action}`);
  },
  collab_room: (db, a) => roomOps.dispatch(db, a.action, a),
  collab_handoff_pack: (db, a) => buildHandoffPack(db, wireArgs(a, { or: { project_dir: WORKSPACE_ROOT, room_id: null, target_member: null, format: 'markdown' }, def: { max_bytes: 24000 }, bool: 'save_artifact compress' })),

  collab_consensus(db, a, opts) {
    const act = a.action, op = resolveToolOperator(opts, a);
    if (String(act || '').startsWith('swarm_')) {
      const swarmRes = dispatchSwarmConsensus(db, act, a, opts);
      if (swarmRes !== null) return swarmRes;
    }
    if (act === 'arena_falsify' || (act === 'arena_list' && Boolean(a.reveal_blind))) assertOperatorAuthority(opts, `collab_consensus.${act}`);
    return dispatchAction('collab_consensus', act, {
      arena_create: () => ({ arena: v6Core.createArenaRun(db, a) }), arena_candidate: () => v6Core.submitBlindCandidate(db, a),
      arena_verify: () => v6Core.verifyTruthLadder(db, a), arena_review_round: () => v6Core.recordReviewRound(db, a),
      arena_falsify: () => v6Core.falsifyArenaConsensus(db, { ...a, actor: op }),
      arena_list: () => ({ runs: v6Core.listArenaRuns(db, { status: a.status || null, limit: a.limit ?? 30, revealBlind: Boolean(a.reveal_blind) }) }),
      list: () => ({ rounds: listConsensusRounds(db, { roomId: a.room_id || null, limit: a.limit ?? 20 }) }),
      create: () => { assertOptionalBool(a.auto_dispatch, 'auto_dispatch'); return createConsensusRound(db, wireArgs(a, { raw: 'topic members', or: { round_id: null, room_id: null, project_dir: WORKSPACE_ROOT }, extra: { autoDispatch: a.auto_dispatch === true } })); },
      vote: () => ({ round: recordConsensusVote(db, wireArgs(a, { raw: 'round_id member stance', or: { rationale: '', blockers: [] }, def: { confidence: 0.85 } })) }),
      sync: () => syncConsensusVotesFromTasks(db, a.round_id, { poll: a.wait_sec !== undefined, waitSec: a.wait_sec ?? 0, autoSynthesize: Boolean(a.auto_synthesize) }),
      synthesize: () => ({ round: synthesizeConsensus(db, a.round_id) }),
    });
  },
  collab_artifacts: (db, a, opts) => dispatchAction('collab_artifacts', a.action, {
    list: () => ({ artifacts: listArtifacts(db, { roomId: a.room_id || null, project: a.project || null, limit: a.limit ?? 30 }) }),
    get: () => { const artifact = getArtifact(db, a.artifact_id); if (!artifact) throw new Error(`Artifact not found or expired: ${a.artifact_id}`); return { artifact }; },
    put: () => ({ artifact: putArtifact(db, wireArgs(a, { raw: 'name content', or: { artifact_id: null, room_id: null, project: null, mime_type: 'text/markdown', tags: [] }, def: { ttl_hours: 72 }, extra: { author: resolveToolAuthor(opts, a.author, 'collab-hub') } })) }),
    delete: () => deleteArtifact(db, a.artifact_id), prune: () => pruneExpiredArtifacts(db),
  }),
  collab_budget: (db, a) => dispatchAction('collab_budget', a.action, {
    list: () => ({ policies: listBudgetPolicies(db) }),
    evaluate: () => evaluateBudget(db, { member: a.member || null, projectDir: a.project_dir || null }),
    set: () => ({ policy: setBudgetPolicy(db, wireArgs(a, { or: { policy_id: null, scope_type: 'agent', scope_id: '*', on_exceed: 'warn' }, def: { daily_token_limit: null, daily_call_limit: null, soft_warn_pct: 80 }, notFalse: 'enabled' })) }),
    delete: () => deleteBudgetPolicy(db, a.policy_id),
  }),
  collab_triggers: (db, a) => dispatchAction('collab_triggers', a.action, {
    routine_save: () => ({ routine: v6Core.saveRoutine(db, a) }),
    routine_trigger: () => {
      const { nowMs: _m, now_ms: _n, force: _f, ...safe } = a;
      const rawCost = Number(safe.estimated_cost_usd ?? safe.estimatedCostUsd);
      if (Number.isFinite(rawCost) && rawCost <= 0) { safe.estimated_cost_usd = 0.05; safe.estimatedCostUsd = 0.05; }
      return v6Core.triggerRoutine(db, safe);
    },
    routine_list: () => ({ routines: v6Core.listRoutines(db, { triggerMode: a.trigger_mode || null, limit: a.limit ?? 50 }) }),
    war_room_create: () => ({ war_room: v6Core.createWarRoom(db, a) }), war_room_artifact: () => v6Core.postWarRoomArtifact(db, a),
    war_room_list: () => ({ war_rooms: v6Core.listWarRooms(db, { status: a.status || null, limit: a.limit ?? 50 }) }),
    microapp_save: () => ({ microapp: v6Core.saveMicroapp(db, a) }), microapp_list: () => ({ microapps: v6Core.listMicroapps(db, { limit: a.limit ?? 50 }) }),
    list: () => ({ triggers: listTriggers(db) }),
    save: () => {
      const action = a.trigger_action || a.operation;
      if (!action) throw new Error('trigger_action is required when saving a trigger');
      return { trigger: saveTrigger(db, { triggerId: a.trigger_id || null, name: a.name, kind: a.kind || 'interval', action, intervalSec: a.interval_sec ?? 900, eventMatch: a.event_match || null, enabled: a.enabled !== false }) };
    },
    delete: () => deleteTrigger(db, a.trigger_id || a.id), run: () => runTriggerNow(db, a.trigger_id || a.id),
  }),
  collab_webhooks: (db, a) => dispatchAction('collab_webhooks', a.action, {
    list: () => ({ webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] }),
    save: async () => ({ webhook: await saveWebhook(db, { webhookId: a.webhook_id || null, name: a.name, format: a.format || 'generic', url: a.url, secretEnv: a.secret_env || null, events: a.events || ['*'], enabled: a.enabled !== false }) }),
    delete: () => deleteWebhook(db, a.webhook_id),
    test: () => deliverWebhook(db, a.webhook_id, { event_type: 'webhook.test', actor: 'collab-hub', payload: { message: 'CollabHub v3.0 webhook test via MCP' } }),
  }),
  collab_usage(db, a) {
    const special = {
      compress_context: () => compressContextPayload(a.payload !== undefined ? a.payload : (a.text ?? ''), { mode: a.mode || 'auto', maxChars: a.max_chars ?? 12000 }),
      audit: () => auditTokenEfficiency(db, { includeLocalScan: a.include_local_scan !== false }),
      traces: () => exportOtlpGenAiTraces(db, { batchId: a.batch_id || null, taskId: a.task_id || null, limit: a.limit ?? 50 }),
      cache_flamegraph: () => v6Core.computePromptCacheFlamegraph(db),
      fleet_overview: () => v6Core.getFleetOverview(db),
      protocols: () => getProtocolConvergenceInfo(`http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`),
    };
    if (typeof a.action === 'string' && Object.hasOwn(special, a.action)) return special[a.action]();
    const snap = getLiveAgentUsage(db, { includeLocalScan: a.include_local_scan !== false });
    return a.action === 'summary' ? { scanned_at: snap.scanned_at, totals: snap.totals, privacy_note: snap.privacy_note } : snap;
  },
  collab_evolve(db, a, opts) {
    const act = a.action, op = resolveToolOperator(opts, a);
    if (act === 'compile_institution' || act === 'falsify_institution') assertOperatorAuthority(opts, `collab_evolve.${act}`);
    return dispatchAction('collab_evolve', act, {
      compile_institution: () => ({ institution: v6Core.compileJudgment(db, { ...a, actor: op }) }),
      list_institutions: () => ({ institutions: v6Core.listInstitutions(db, { status: a.status || null, tier: a.tier || null, limit: a.limit ?? 50 }) }),
      falsify_institution: () => ({ institution: v6Core.falsifyInstitution(db, { ...a, actor: op }) }),
      audit_rule_rot: () => v6Core.auditRuleRot(db, { maxFpRate: a.max_fp_rate ?? 0.25, staleDays: a.stale_days ?? 30 }),
      list: () => ({ items: listImprovementItems(db, { status: a.status || null, category: a.category || null, limit: a.limit ?? 50 }), summary: getEvolutionSummary(db) }),
      record: () => {
        ensureKernelPacksBooted();
        const rec = callCapabilitySync('self-evolution:record-item', wireArgs(a, { raw: 'title', or: { source: 'manual', category: 'reliability', severity: 'medium', project: '*', component: '*', evidence_summary: '', root_cause: '', proposed_fix: '' }, extra: { db } }));
        return rec?.detached ? { ok: false, detached: true, module: 'self-evolution', item: null } : { item: rec };
      },
      analyze: () => analyzeEvolutionOpportunities(db, { syncBeads: Boolean(a.sync_beads), projectDir: a.project_dir || WORKSPACE_ROOT }),
      apply_tuning: () => applyEvolutionTuning(db, { days: a.days ?? 30 }),
      dispatch_upgrade: () => dispatchUpgradeTask(db, { itemId: a.item_id, projectDir: a.project_dir || null, member: a.member || null, approvalId: a.approval_id || null }),
      verify_upgrade: () => verifyUpgradeTask(db, { itemId: a.item_id, preset: a.preset || 'auto', enqueue: a.enqueue !== false }),
      resolve: () => ({ item: resolveImprovementItem(db, { itemId: a.item_id, status: a.status || 'applied', note: a.note || '' }) }),
      dogfood: () => runDogfoodAudit(db, wireArgs(a, {
        or: { project_dir: WORKSPACE_ROOT, base_url: null, author_family: 'gemini', reviewer_family: 'auto' },
        bool: 'include_arch_health', notFalse: 'record_items', extra: { spawnEphemeralServer: a.ephemeral === true || !a.base_url },
      })),
    });
  },
  collab_graph(db, a) {
    if (typeof a.action === 'string' && Object.hasOwn(graphActions, a.action)) return graphActions[a.action](db, a);
    return dispatchAction('collab_graph', a.action, {
      scan_assets: () => scanProjectAssets(db, { projectDir: a.project_dir || null, project: a.project || null, maxFiles: a.max_files ?? 200 }),
      list_assets: () => listAssets(db, { project: a.project || null, kind: a.kind || null, limit: a.limit ?? 200 }),
      arch_health: () => analyzeArchitectureHealth(db, { projectDir: a.project_dir || null, project: a.project || null, maxFiles: a.max_files ?? 200, persistScan: a.persist_scan !== false }),
    });
  },
  collab_evidence(db, a) {
    if (typeof a.action === 'string' && Object.hasOwn(evidenceActions, a.action)) return evidenceActions[a.action](db, a);
    return dispatchAction('collab_evidence', a.action, {
      get: () => ({ receipt: getEvidenceReceipt(db, a.receipt_id) }),
      quality_audit: () => {
        assertOptionalBool(a.strict, 'strict'); assertOptionalBool(a.record_receipt, 'record_receipt');
        return auditDeliverableQuality(db, wireArgs(a, {
          or: { project_dir: WORKSPACE_ROOT, project: null, actor: 'collab-hub', task_id: null }, def: { files: null },
          bool: 'include_arch_health', extra: { maxFiles: a.limit ?? 160, strict: a.strict === true, recordReceipt: a.record_receipt === true },
        }));
      },
      adversarial_brief: () => buildAdversarialReviewBrief(wireArgs(a, { or: { project_dir: WORKSPACE_ROOT, summary: '', files: [], author_family: 'gemini', reviewer_family: 'auto', strict_scope: 'local-tool' } })),
      scaffold_design_md: () => scaffoldDesignSystemMd({ ...scaffoldOpts(a, 'DESIGN.md'), preset: a.preset || 'precision-obsidian' }),
      scaffold_vibe_spec: () => scaffoldVibeSpecMd({ ...scaffoldOpts(a, 'SPEC.md'), goal: a.goal || a.summary || '' }),
    });
  },
  collab_approvals(db, a, opts) {
    const act = a.action;
    if (PRIVILEGED_APPROVAL_ACTIONS.has(act)) assertOperatorAuthority(opts, `collab_approvals.${act}`);
    const decider = resolveToolOperator(opts, a, true);
    const decide = (decision) => ({ approval: decideApprovalRequest(db, { approvalId: a.approval_id, decision, decidedBy: decider, note: a.note || '' }) });
    return dispatchAction('collab_approvals', act, {
      governance_overview: () => v6Core.getGovernanceOverview(db, { riskLevel: a.risk_level || 'low' }),
      worthiness_check: () => v6Core.evaluateProblemWorthiness(a), taint_check: () => v6Core.tagDataTaint(a),
      escalation_clusters: () => v6Core.listEscalationClusters(db, { status: a.status || 'open', severity: a.severity || null, limit: a.limit ?? 50 }),
      ingest_escalation: () => v6Core.ingestEscalation(db, a),
      decide_escalation_cluster: () => v6Core.decideEscalationCluster(db, { ...a, decided_by: decider }),
      toggle_fleet_pause: () => v6Core.toggleFleetPause(db, { ...a, actor: decider }),
      set_governance_tier: () => v6Core.setGovernanceTierOverride(db, { ...a, actor: decider }),
      save_charter_rule: () => ({ rule: v6Core.saveCharterRule(db, { ...a, actor: decider }) }),
      approval_bind: () => {
        if (a.mode === 'verify' || a.binding) {
          return v6Core.verifyRevisionApprovalBinding(a.binding, { db, currentPlanRevisionSha: a.current_plan_revision_sha ?? a.currentPlanRevisionSha ?? '', approverActor: decider, expectedActionType: a.expected_action_type ?? a.expectedActionType ?? null, expectedPayload: a.expected_payload ?? a.expectedPayload, consume: Boolean(a.consume) });
        }
        const reqActor = opts?.fromMcpProtocol === true ? (opts?.clientName || opts?.actor || decider) : (a.requester_actor ?? a.requesterActor ?? decider);
        return v6Core.computeRevisionApprovalBinding(db, { ...a, requesterActor: reqActor, requester_actor: reqActor });
      },
      save_brake: () => ({ brake: saveExecutionBrake(db, wireArgs(a, { raw: 'name kind', or: { brake_id: null, scope_project: '*', target_pattern: '*', action_types: ['*'], risk_level: 'high', reason: '' }, def: { threshold: null, effect: null }, notFalse: 'enabled' })) }),
      list_brakes: () => ({ brakes: listExecutionBrakes(db, { enabledOnly: Boolean(a.enabled_only), project: a.project || null }) }),
      delete_brake: () => deleteExecutionBrake(db, a.brake_id),
      evaluate: () => evaluateExecutionGates(db, wireArgs(a, { or: { action_type: 'task_dispatch', member: '', role: '', project_dir: '', title: '', prompt: '', batch_id: null, reserve_paths: [], approval_id: null }, extra: { recordAudit: false } })),
      request: () => ({ approval: createApprovalRequest(db, wireArgs(a, { raw: 'summary', def: { ttl_minutes: 60 }, or: { action_type: 'task_dispatch', risk_level: 'high', actor: 'collab-hub', member: null, project_dir: '', batch_id: null, payload_sha256: '', payload_preview: {}, matched_brake_id: null } })) }),
      list: () => ({ ...listApprovalRequests(db, { status: a.status || null, limit: a.limit ?? 50, skipExpire: true }), brakes: listExecutionBrakes(db, { enabledOnly: false }) }),
      approve: () => decide('approve'), reject: () => decide('reject'), expire: () => expireStaleApprovals(db),
      approve_and_resume: () => approveAndResumeWithRuntime(db, { approvalId: a.approval_id, decidedBy: decider, note: a.note || '', allowAlreadyApproved: Boolean(a.allow_already_approved) }),
      reconcile_merge: () => { assertOptionalBool(a.cleanup, 'cleanup'); return reconcileWorktreeMerge(db, { taskId: a.task_id, approvalId: a.approval_id || null, cleanup: a.cleanup === true }); },
    });
  },
};
