import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { APP_ROOT, APP_VERSION, ensureRuntimeDirs, MAIL_BASE_URL, DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT, normalizeRole } from './config.mjs';
import {
  clearMemberCooldown, getMemberStatuses, openHubDb, parseTaskRow, setMemberCooldown, touchPassiveDesktopHeartbeat,
} from './db.mjs';
import { deleteArtifact, getArtifact, listArtifacts, pruneExpiredArtifacts, putArtifact } from './artifacts.mjs';
import {
  APPROVAL_ACTION_TYPES, BRAKE_EFFECTS, BRAKE_KINDS, RISK_LEVELS,
  createApprovalRequest, decideApprovalRequest, deleteExecutionBrake,
  evaluateExecutionGates, expireStaleApprovals, listApprovalRequests,
  listExecutionBrakes, saveExecutionBrake,
} from './approval-gates.mjs';
import { approveAndResumeWithRuntime } from './approval-resume.mjs';
import { deleteBudgetPolicy, evaluateBudget, listBudgetPolicies, setBudgetPolicy } from './budget.mjs';
import { createConsensusRound, listConsensusRounds, recordConsensusVote, syncConsensusVotesFromTasks, synthesizeConsensus } from './consensus.mjs';
import {
  ANCHOR_ROLES, ASSET_EDGE_RELATIONS, ASSET_KINDS, EXPLORATION_EDGE_RELATIONS,
  EXPLORATION_NODE_KINDS, RECEIPT_KINDS, analyzeArchitectureHealth, anchorNodeToAsset, claimIntent,
  completeIntent, computeAssetCoverage, computeBlastRadius, distillGraphContext, getEvidenceReceipt,
  getMissionGraph, linkAssets, linkExplorationNodes, listAssets, listEvidenceReceipts,
  rankAssetsPageRank, recordEvidenceReceipt, scanProjectAssets, upsertAsset, upsertExplorationNode,
  verifyFindingWithReceipt,
} from './dual-graph.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { buildHandoffPack } from './handoff-pack.mjs';
import {
  cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks, reconcileTask, recordNativeHandoff,
} from './executors.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, listWorkspaceProjects, runSystemDoctor } from './doctor.mjs';
import { buildGlanceState } from './hud.mjs';
import { postMailUpdate, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { CHAT_STRIP_RESOURCE_URI, COCKPIT_RESOURCE_URI, MCP_APP_MIME_TYPE, buildChatStripAppHtml, buildCockpitAppHtml, formatCyberHudCard } from './mcp-app-ui.mjs';
import {
  buildMcpHubSnapshot, callMcpServerTool, findMcpTools, generateClientSnippet,
  getMcpHubSummary, importDiscoveredMcpServers, probeMcpServer, registerMcpServer, removeMcpServer, syncMcpToClient,
} from './mcp-hub.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import {
  addWorktreeComment, dispatchWorktreeRework, enqueueMergeQueue, listMergeQueue,
  listWorktreeComments, processMergeQueue, removeMergeQueueItem, resolveWorktreeComment, validateMergeQueue,
} from './merge-queue.mjs';
import { runPlaybook } from './playbooks.mjs';
import { planDispatch, probeAllMembers } from './prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { decomposeFirstPrinciplesSquad, selectAdversarialReviewer, buildFirstPrinciplesBrief, planWorkOrder } from './router.mjs';
import {
  analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask,
  getEvolutionSummary, listImprovementItems, recordImprovementItem, resolveImprovementItem, verifyUpgradeTask,
} from './evolution-api.mjs';
import {
  applySelfHeal, diagnoseSystem, getSelfImproveSummary, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson,
} from './self-improve.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import {
  convertDocToMd, getToolkitStatus, packRepoRepomix, runBeads, searchAstGrep, searchSessionsCass,
} from './toolkit.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, buildAdversarialReviewBrief, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';
import { runDogfoodAudit } from './dogfood.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsage, recordMcpClientActivity } from './live-usage.mjs';
import { encodeToon } from './toon.mjs';
import { deleteTrigger, listTriggers, runTriggerNow, saveTrigger } from './triggers.mjs';
import { VALID_WEBHOOK_FORMATS, deleteWebhook, deliverWebhook, listWebhooks, saveWebhook } from './webhooks.mjs';
import {
  appendRoomLog, claimRoomPath, createCollabRoom, getRoomStatus, listCollabRooms,
  promoteInboxFile, reconcileStaleClaimsInAllRooms, releaseRoomClaim, renewRoomClaim, stageInboxFile,
} from './workspace-room.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { cleanupWorktree, createWorktree, listWorktrees, mergeWorktree, reconcileWorktreeMerge, reviewWorktree, verifyWorktree } from './worktree.mjs';
import * as v6Core from './collab-v6.mjs';
import { getProtocolConvergenceInfo } from './acp-bridge.mjs';
import { callCapability, callCapabilitySync, ensureKernelPacksBooted, ensureKernelPacksInitialized } from './kernel/index.mjs';

const FROZEN_MICRO_TOOLS = Object.freeze([
  'collab_cockpit',
  'collab_plan',
  'collab_dispatch',
  'collab_poll_batch',
  'collab_mcp_find_tools',
  'collab_mcp_call_tool',
]);

const SAFE_MCP_READONLY_PACK_CAPABILITIES = new Set([
  'review-lens:slice-diff',
  'semantic-merge:three-way',
  'semantic-merge:duplicate-sig-check',
  'ifc-sandbox:evaluate-rule-of-two',
  'mutation-gate:audit-oracle',
  'mutation-gate:generate-mutants',
  'doctor-dst:run-sim',
  'audit-ledger:verify',
]);

// Strict default-DENY read-only allowlist for MCP self-proxy operator gating:
// Any tool/action NOT explicitly enumerated here is classified as mutating and requires operator authority.
const PURE_READONLY_SELF_PROXY_TOOLS = new Set([
  'collab_cockpit',
  'collab_cockpit_state',
  'collab_plan',
  'collab_agent_list',
  'collab_tasks',
  'collab_memory_search',
  'collab_session_search',
  'collab_ast_search',
  'collab_doc_to_md',
  'collab_agent_discover',
  'collab_batch_report',
  'collab_metrics',
  'collab_self_check',
  'collab_mcp_find_tools',
]);

const MIXED_TOOL_READONLY_ACTIONS = Object.freeze({
  collab_recipes: new Set(['list', 'get']),
  collab_cooldown: new Set(['status']),
  collab_beads: new Set(['list', 'show']),
  collab_mcp_hub: new Set(['snapshot', 'snippet']),
  collab_skills_hub: new Set(['snapshot', 'guide']),
  collab_worktree_comments: new Set(['list']),
  collab_merge_queue: new Set(['list']),
  collab_room: new Set(['list']),
  collab_evolve: new Set(['list', 'list_institutions', 'audit_rule_rot']),
  collab_approvals: new Set(['list', 'list_brakes']),
  collab_budget: new Set(['list', 'evaluate']),
  collab_triggers: new Set(['list', 'routine_list', 'war_room_list', 'microapp_list']),
  collab_webhooks: new Set(['list']),
  collab_artifacts: new Set(['get', 'list']),
  collab_consensus: new Set(['list', 'get']),
  collab_lessons: new Set(['list', 'search']),
  collab_usage: new Set(['live', 'audit', 'traces', 'compress_context']),
  collab_graph: new Set(['list_assets', 'blast_radius', 'coverage', 'mission_graph', 'distill_context']),
  collab_evidence: new Set(['list', 'summary', 'goldfish_review_brief']),
});

export function isMutatingToolCall(toolName, toolArgs = {}) {
  const name = String(toolName || '').trim();
  if (PURE_READONLY_SELF_PROXY_TOOLS.has(name)) return false;
  if (name === 'collab_handoff_pack') return Boolean(toolArgs?.save_artifact);
  if (name === 'collab_doctor') return Boolean(toolArgs?.backup);
  if (name === 'collab_graph') {
    const act = String(toolArgs?.action || '').trim().toLowerCase();
    if (act === 'arch_health') return toolArgs?.persist_scan !== false;
    return !MIXED_TOOL_READONLY_ACTIONS.collab_graph.has(act);
  }
  if (Object.prototype.hasOwnProperty.call(MIXED_TOOL_READONLY_ACTIONS, name)) {
    const act = String(toolArgs?.action || '').trim().toLowerCase();
    return !MIXED_TOOL_READONLY_ACTIONS[name].has(act);
  }
  return true;
}


const COCKPIT_TOOL_META = Object.freeze({
  ui: { resourceUri: COCKPIT_RESOURCE_URI },
  'ui/resourceUri': COCKPIT_RESOURCE_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'CollabHub Cockpit' },
      { type: 'global', title: 'CollabHub' },
    ],
  },
});

const INLINE_COCKPIT_META = Object.freeze({
  ui: { resourceUri: COCKPIT_RESOURCE_URI },
  'ui/resourceUri': COCKPIT_RESOURCE_URI,
});

const INLINE_CHAT_STRIP_META = Object.freeze({
  ui: { resourceUri: CHAT_STRIP_RESOURCE_URI },
  'ui/resourceUri': CHAT_STRIP_RESOURCE_URI,
});

export const MCP_APP_RESOURCES = Object.freeze([
  {
    uri: COCKPIT_RESOURCE_URI,
    name: 'CollabHub Neural Mission Cockpit',
    description: 'Interactive 60fps animated multi-agent Mission Control UI (Fleet Radar, Kanban & Logs, MCP Hub, Skills & Rules, Merge Queue) for Antigravity, Claude Desktop, and Codex Desktop.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  {
    uri: CHAT_STRIP_RESOURCE_URI,
    name: 'CollabHub Inline In-Chat HUD Strip',
    description: 'Compact embeddable in-conversation usage & smart-router strip with 1-click ui/update-model-context chat-box pill attachment.',
    mimeType: MCP_APP_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
]);

function objectInput(properties, required) {
  return required ? { type: 'object', required, properties } : { type: 'object', properties };
}

export const TOOLS = Object.freeze([
  {
    name: 'collab_cockpit',
    title: 'CollabHub Cockpit',
    description: 'Open the interactive animated CollabHub Neural Mission Control Cockpit natively inside Antigravity (inline / side pane / global sidebar), Claude Desktop, or Codex Desktop — with graceful Cyber-HUD text card fallback for terminal hosts.',
    _meta: COCKPIT_TOOL_META,
    inputSchema: objectInput({
      tab: { type: 'string', enum: ['radar', 'tasks', 'mcp', 'skills', 'queue'], description: 'Optional initial cockpit tab (default radar).' },
      project_dir: { type: 'string', description: 'Optional workspace/project directory for Skills & Rules scan.' },
    }),
  },
  {
    name: 'collab_cockpit_state',
    title: 'CollabHub Cockpit Live State',
    description: 'App-only fast state refresh for the embedded CollabHub MCP App Cockpit (hidden from LLM tool list).',
    _meta: { ui: { visibility: ['app'] } },
    inputSchema: objectInput({
      project_dir: { type: 'string' },
    }),
  },
  {
    name: 'collab_roster',
    _meta: INLINE_COCKPIT_META,
    description: 'Live-probe registered agents, Mail Hub, and toolkit status.',
    inputSchema: objectInput({
      detail: { type: 'string', enum: ['compact', 'full'], description: 'compact (default) summarizes toolkit & built-in metadata; full returns raw objects.' },
      desktop_observations: { type: 'object', description: 'Optional live Desktop snapshots by agent id.' },
    }),
  },
  {
    name: 'collab_plan',
    _meta: INLINE_CHAT_STRIP_META,
    description: 'Recommend best online agent for a role using capability profiles; supports squad decomposition & selective work_order.',
    inputSchema: objectInput({
      role: { type: 'string', enum: ['planner', 'researcher', 'implementer', 'tester', 'reviewer', 'synthesizer'] },
      prefer: { type: 'array', items: { type: 'string' } },
      exclude: { type: 'array', items: { type: 'string' } },
      prompt: { type: 'string' },
      task_category: { type: 'string', enum: ['coding', 'security_audit', 'architecture', 'frontend_ui', 'copywriting', 'long_context', 'linux_ops', 'debugging', 'research', 'fast_cheap'] },
      complexity: { type: 'string', enum: ['low', 'medium', 'high'] },
      strategy: { type: 'string', enum: ['balanced', 'quality', 'cost', 'speed'] },
      project_dir: { type: 'string' },
      require_local_files: { type: 'boolean' },
      require_linux: { type: 'boolean' },
      require_background_auto: { type: 'boolean' },
      decompose_squad: { type: 'boolean' },
      work_order: { type: 'boolean', description: 'Include selective sub-lane work_order blueprint with shared cache key.' },
      adversarial_against: { type: 'string' },
    }, ['role']),
  },
  {
    name: 'collab_agent_register',
    description: 'Register or update custom agents (generic-cli, openai-http with api_key_env, or desktop-native); no plaintext keys.',
    inputSchema: objectInput({
      agent_id: { type: 'string', description: 'Lowercase id, e.g. "gemini-cli", "ollama-qwen".' },
      name: { type: 'string' },
      driver: { type: 'string', enum: ['generic-cli', 'openai-http', 'desktop-native'] },
      roles: { type: 'array', items: { type: 'string' } },
      capabilities: { type: 'array', items: { type: 'string' } },
      config: { type: 'object', description: 'generic-cli {command, args, prompt_mode, timeout_s}; openai-http {base_url, model, api_key_env, ...}.' },
      enabled: { type: 'boolean' },
    }, ['agent_id', 'name', 'driver']),
  },
  {
    name: 'collab_agent_list',
    description: 'Fast local query listing all registered built-in and custom agents (with drivers, roles, capabilities, enabled state) without running slow external probes.',
    inputSchema: {
      type: 'object',
      properties: {
        include_disabled: { type: 'boolean' },
        session_action: { type: 'string', enum: ['providers', 'list', 'get'], description: 'Query CLI sessions or discover native Desktop host actions.' },
        provider: { type: 'string' }, project_dir: { type: 'string' }, session_id: { type: 'string' }, request_id: { type: 'string' },
        runtime: { type: 'string', enum: ['native', 'wsl'] }, surface: { type: 'string', enum: ['cli', 'desktop'] },
      },
    },
  },
  {
    name: 'collab_agent_remove',
    description: 'Remove a custom registered agent (or disable a built-in agent without deleting history).',
    inputSchema: objectInput({
      agent_id: { type: 'string' },
    }, ['agent_id']),
  },
  {
    name: 'collab_dispatch',
    description: 'Idempotently dispatch a bounded background task (supports depends_on, context/graph injection, file leases, worktrees).',
    inputSchema: {
      type: 'object',
      if: { required: ['turn_context'] },
      then: { required: ['session_action'], properties: { session_action: {enum:['create','resume']}, surface: {const:'cli'} } },
      anyOf: [
        { not: { required: ['session_action'] }, required: ['member', 'project_dir', 'prompt'] },
        { required: ['session_action', 'member', 'project_dir', 'review_packet'], properties: { session_action: { const: 'review' } } },
        { required: ['session_action', 'member', 'project_dir', 'prompt'], properties: { session_action: { const: 'create' } } },
        { required: ['session_action', 'member', 'project_dir', 'prompt', 'session_id'], properties: { session_action: { const: 'resume' } } },
        { required: ['session_action'], properties: { session_action: { const: 'providers' } } },
        { required: ['session_action', 'project_dir'], properties: { session_action: { const: 'list' } } },
        { required: ['session_action', 'project_dir', 'member'], properties: { session_action: { const: 'get' } }, anyOf: [{ required: ['session_id'] }, { required: ['request_id'] }] },
      ],
      properties: {
        session_action: { type: 'string', enum: ['providers', 'list', 'get', 'create', 'resume', 'review'], description: 'Discover or inspect CLI sessions, start a session, or send a turn to its exact ID. Submitted turns use the session approval contract.' },
        turn_context: { type: 'object', required: ['stable','dynamic'], additionalProperties: false, properties: {
          stable: {type:'string'}, dynamic: {type:'string'}, reanchor: {type:'boolean'},
        }, description: 'Persistent CLI create/resume. Send both current sections each turn. Empty strings clear sections. reanchor forces a full reminder.' },
        review_packet: { type: 'object', required: ['spec', 'diff', 'evidence'], properties: {
          spec: { type: 'string' }, diff: { type: 'string' }, evidence: { type: 'string' },
        } },
        session_id: { type: 'string' }, request_id: { type: 'string', description: 'Stable identifier for this turn and its retries.' },
        intent: { type: 'string', enum: ['review', 'implement'], description: 'Session turn intent. Writing requires a supported provider, a linked project worktree, and a matching explicit approval.' },
        runtime: { type: 'string', enum: ['native', 'wsl'] }, surface: { type: 'string', enum: ['cli', 'desktop'] },
        task_id: { type: 'string' },
        batch_id: { type: 'string' },
        parent_task_id: { type: 'string' },
        depends_on: { type: 'array', items: { type: 'string' } },
        auto_inject_context: { type: 'boolean' },
        auto_fallback: { type: 'boolean', description: 'Pre-dispatch fallback if requested member is unavailable; never resends sent tasks.' },
        inject_graph_context: { type: 'boolean', description: 'Inject bounded Dual-Graph context.' },
        approval_id: { type: 'string' },
        intent_id: { type: 'string' },
        mission_id: { type: 'string' },
        reserve_paths: { type: 'array', items: { type: 'string' } },
        allow_lease_conflict: { type: 'boolean' },
        member: { type: 'string', description: 'Agent id or "auto".' },
        role: { type: 'string', enum: ['planner', 'researcher', 'implementer', 'tester', 'reviewer', 'synthesizer'] },
        project_dir: { type: 'string' },
        title: { type: 'string' },
        prompt: { type: 'string' },
        worktree_path: { type: 'string' },
        branch_name: { type: 'string' },
        mail_message_id: { type: 'string' },
        wait_sec: { type: 'integer', minimum: 0, maximum: 60 },
      },
    },
  },
  {
    name: 'collab_poll',
    description: 'Inspect or wait on an existing background task receipt without resending.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      wait_sec: { type: 'integer', minimum: 0, maximum: 60 },
    }, ['task_id']),
  },
  {
    name: 'collab_poll_batch',
    description: 'Concurrently poll all active background tasks in a batch_id, explicitly separating all_terminal vs all_succeeded.',
    inputSchema: objectInput({
      batch_id: { type: 'string' },
      wait_sec: { type: 'integer', minimum: 0, maximum: 60 },
    }, ['batch_id']),
  },
  {
    name: 'collab_task_reconcile',
    description: 'Attach a recovered external_id/session_id to a crash-interrupted task or close a stuck stalled/needs_input/uncertain task without ever resending.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      external_id: { type: 'string' },
      session_id: { type: 'string' },
      state: { type: 'string', enum: ['running', 'stalled', 'uncertain', 'failed', 'rerouted', 'completed'] },
      result_text: { type: 'string' },
      note: { type: 'string' },
    }, ['task_id']),
  },
  {
    name: 'collab_record_handoff',
    description: 'Single-call ledger recording strictly for genuine native Desktop bridge handoffs (codex/agy/claude or custom desktop-native agents).',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      batch_id: { type: 'string' },
      parent_task_id: { type: 'string' },
      member: { type: 'string' },
      role: { type: 'string', enum: ['planner', 'researcher', 'implementer', 'tester', 'reviewer', 'synthesizer'] },
      project_dir: { type: 'string' },
      title: { type: 'string' },
      prompt: { type: 'string' },
      request_id: { type: 'string' },
      session_id: { type: 'string' },
      mail_message_id: { type: 'string' },
      state: { type: 'string', enum: ['created', 'dispatched', 'running', 'needs_input', 'uncertain', 'completed', 'failed', 'rerouted'] },
      worktree_path: { type: 'string' },
      branch_name: { type: 'string' },
      result_text: { type: 'string' },
      evidence: { description: 'Verified evidence object or array' },
      error_code: { type: 'string' },
      error_message: { type: 'string' },
    }, ['member', 'state']),
  },
  {
    name: 'collab_tasks',
    description: 'Query tasks in the unified collaboration ledger by batch_id, member, state, or task_id.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      batch_id: { type: 'string' },
      member: { type: 'string' },
      state: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }),
  },
  {
    name: 'collab_cooldown',
    description: 'View, set (channel-scoped), or clear cooldown status for any registered agent.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['status', 'set', 'clear'] },
      member: { type: 'string' },
      channel: { type: 'string' },
      seconds: { type: 'integer', minimum: 10, maximum: 86400 },
      reason: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_worktree_create',
    description: 'Create an isolated Git worktree and branch (auto-syncing `.worktreeinclude` files) and auto-reserve advisory lease in mcp-agent-mail.',
    inputSchema: objectInput({
      repo_dir: { type: 'string' },
      task_id: { type: 'string' },
      member: { type: 'string' },
      base_ref: { type: 'string' },
      reserve_paths: { type: 'array', items: { type: 'string' } },
    }, ['repo_dir', 'task_id', 'member']),
  },
  {
    name: 'collab_worktree_review',
    description: 'Summarize commits, stats, and diff preview for an isolated worktree and bind its reviewed HEAD SHA.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      max_diff_chars: { type: 'integer', minimum: 500, maximum: 50000 },
    }, ['task_id']),
  },
  {
    name: 'collab_worktree_verify',
    description: 'Closed-loop test verification gate inside an isolated worktree using safe allowlisted presets (auto, node-test, npm-test, pytest, cargo-test, go-test; shell: false). Records verified_head_sha and pass/fail status.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      preset: { type: 'string', enum: ['auto', 'node-test', 'npm-test', 'pytest', 'cargo-test', 'go-test'] },
      timeout_sec: { type: 'integer', minimum: 5, maximum: 300 },
    }, ['task_id']),
  },
  {
    name: 'collab_worktree_merge',
    description: 'Merge a clean, reviewed worktree branch into its exact base_ref (verifying reviewed HEAD SHA) and release Mail leases. Requires confirmed=true.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      confirmed: { type: 'boolean' },
      cleanup: { type: 'boolean' },
      approval_id: { type: 'string' },
    }, ['task_id', 'confirmed']),
  },
  {
    name: 'collab_worktree_cleanup',
    description: 'Remove an isolated worktree directory and release Mail leases.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      force: { type: 'boolean' },
      delete_branch: { type: 'boolean' },
    }, ['task_id']),
  },
  {
    name: 'collab_memory_write',
    description: 'Atomically write or update a governed project memory note (trust_tier + supersedes_slug lineage + FTS5 + Markdown) and broadcast summary to mcp-agent-mail.',
    inputSchema: objectInput({
      project: { type: 'string' },
      slug: { type: 'string' },
      title: { type: 'string' },
      content: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      author: { type: 'string' },
      trust_tier: { type: 'string', enum: ['speculative', 'observed', 'verified'] },
      supersedes_slug: { type: 'string', description: 'Optional prior note slug cleanly superseded by this decision.' },
    }, ['project', 'title', 'content']),
  },
  {
    name: 'collab_memory_search',
    description: 'Search governed shared project memory notes in Chinese or English (excludes superseded notes by default).',
    inputSchema: objectInput({
      query: { type: 'string' },
      project: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      include_superseded: { type: 'boolean' },
      min_trust_tier: { type: 'string', enum: ['speculative', 'observed', 'verified'] },
    }, ['query']),
  },
  {
    name: 'collab_memory_list',
    description: 'List active governed project memory notes (excludes superseded notes by default).',
    inputSchema: objectInput({
      project: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      include_superseded: { type: 'boolean' },
      min_trust_tier: { type: 'string', enum: ['speculative', 'observed', 'verified'] },
    }),
  },
  {
    name: 'collab_session_search',
    description: 'Read-only cross-client coding session history search via cass.exe (Codex / Claude Code / Gemini / etc.). Never modifies client accounts or sessions.',
    inputSchema: objectInput({
      query: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 30 },
      agent: { type: 'string', description: 'Optional agent filter (e.g. codex, claude_code).' },
    }, ['query']),
  },
  {
    name: 'collab_repo_pack',
    description: 'Safely pack a project directory into a compressed Markdown/XML context bundle via repomix (ideal for feeding remote Cloud Muse or HTTP reviewers).',
    inputSchema: objectInput({
      project_dir: { type: 'string' },
      include: { type: 'string', description: 'Optional glob pattern, e.g. "src/**/*.mjs".' },
      ignore: { type: 'string' },
      style: { type: 'string', enum: ['markdown', 'xml', 'plain'] },
      compress: { type: 'boolean' },
      max_chars: { type: 'integer', minimum: 2000, maximum: 120000 },
    }, ['project_dir']),
  },
  {
    name: 'collab_ast_search',
    description: 'Run fast read-only AST structural code search via ast-grep (sg/ast-grep.exe) jailed to an allowed project directory.',
    inputSchema: objectInput({
      project_dir: { type: 'string' },
      pattern: { type: 'string', description: 'AST pattern, e.g. "export async function $NAME($$$) { $$$ }".' },
      lang: { type: 'string', description: 'Optional language hint (js, ts, py, rs, go).' },
      max_matches: { type: 'integer', minimum: 1, maximum: 200 },
    }, ['project_dir', 'pattern']),
  },
  {
    name: 'collab_beads',
    description: 'Manage Git-native long-horizon issues & dependency graphs via steveyegge/beads (bd.exe) inside a project directory.',
    inputSchema: objectInput({
      project_dir: { type: 'string' },
      action: { type: 'string', enum: ['init', 'list', 'ready', 'show', 'create', 'close'] },
      title: { type: 'string' },
      description: { type: 'string' },
      issue_id: { type: 'string' },
      status: { type: 'string' },
      priority: { type: 'integer', minimum: 0, maximum: 4 },
    }, ['project_dir', 'action']),
  },
  {
    name: 'collab_doc_to_md',
    description: 'Convert a local PDF, DOCX, XLSX, PPTX, or HTML file inside an allowed project directory to bounded Markdown via microsoft/markitdown.',
    inputSchema: objectInput({
      file_path: { type: 'string' },
      max_chars: { type: 'integer', minimum: 1000, maximum: 120000 },
    }, ['file_path']),
  },
  {
    name: 'collab_playbook_run',
    description: 'Run a multi-agent workflow playbook (team-sprint, code-review-squad, research-and-pack, adversarial-debate, multi-agent-build, dual-graph-mission).',
    inputSchema: objectInput({
      playbook: { type: 'string', enum: ['team-sprint', 'code-review-squad', 'research-and-pack', 'adversarial-debate', 'multi-agent-build', 'dual-graph-mission'] },
      batch_id: { type: 'string', description: 'Isolated batch_id / consensus round_id.' },
      project_dir: { type: 'string' },
      goal: { type: 'string' },
      members: { type: 'array', items: { type: 'string' } },
      include: { type: 'string' },
      ast_pattern: { type: 'string' },
      ast_lang: { type: 'string' },
      doc_path: { type: 'string' },
      session_query: { type: 'string' },
      init_room: { type: 'boolean' },
      open_consensus: { type: 'boolean' },
    }, ['playbook', 'project_dir']),
  },
  {
    name: 'collab_agent_discover',
    description: 'Auto-discover local OpenAI-compatible servers, installed CLIs, and boolean env key readiness (zero secrets).',
    inputSchema: objectInput({}),
  },
  {
    name: 'collab_workflow_run',
    description: 'Run a custom DAG workflow across background agents with wave execution and upstream context injection.',
    inputSchema: objectInput({
      name: { type: 'string' },
      batch_id: { type: 'string' },
      project_dir: { type: 'string' },
      wait_sec: { type: 'integer', minimum: 0, maximum: 45 },
      save_report_to_memory: { type: 'boolean' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'member', 'prompt'],
          properties: {
            id: { type: 'string' },
            member: { type: 'string' },
            role: { type: 'string' },
            title: { type: 'string' },
            prompt: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'string' } },
            auto_inject_context: { type: 'boolean' },
            reserve_paths: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    }, ['project_dir', 'steps']),
  },
  {
    name: 'collab_batch_report',
    description: 'Generate a clean, shareable Markdown synthesis report for any batch_id combining all agent outputs, receipts, and states.',
    inputSchema: objectInput({
      batch_id: { type: 'string' },
    }, ['batch_id']),
  },
  {
    name: 'collab_metrics',
    description: 'Compute real per-agent reliability telemetry (success rate, average latency, 429 cooldowns, active/stalled counts) from the SQLite task ledger.',
    inputSchema: objectInput({
      days: { type: 'integer', minimum: 1, maximum: 365 },
    }),
  },
  {
    name: 'collab_recipes',
    description: 'Manage reusable prompt recipes/templates (built-in security redteam, PR review, perf audit, test coverage, architecture refactor, Chinese docs + custom user recipes).',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['list', 'save', 'delete'] },
      recipe_id: { type: 'string' },
      title: { type: 'string' },
      role: { type: 'string' },
      tags: { type: 'string' },
      prompt: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_doctor',
    description: 'Run an 8-point CollabHub system health & integrity check (SQLite integrity, Mail Hub, 5 GitHub binaries, cass archive, roster, stuck tasks, worktrees, provenance) and optionally take a safe hot SQLite backup snapshot.',
    inputSchema: objectInput({
      backup: { type: 'boolean', description: 'When true, also creates a safe VACUUM INTO hot backup in <APP_ROOT>/backups.' },
    }),
  },
  {
    name: 'collab_cancel',
    description: 'Cancel an active background task: terminates running local CLI process trees, aborts in-flight HTTP requests, sends upstream DSH cancel, and records cancelled state + audit log.',
    inputSchema: objectInput({
      task_id: { type: 'string' },
      reason: { type: 'string', description: 'Optional cancellation reason recorded in the receipt ledger.' },
      force: { type: 'boolean', description: 'Only set true after verifying an out-of-process/remote task has already stopped.' },
    }, ['task_id']),
  },
  {
    name: 'collab_workflow_resume',
    description: 'Resume a partially failed, cancelled, or stalled DAG workflow batch from checkpoint — preserves completed steps and retries only failed/downstream steps with append-only retry task IDs.',
    inputSchema: objectInput({
      batch_id: { type: 'string' },
      wait_sec: { type: 'number', description: 'Optional wait window per wave (0-45s, default 15).' },
      save_report_to_memory: { type: 'boolean', description: 'Save Markdown synthesis report to shared memory when all steps complete (default true).' },
    }, ['batch_id']),
  },
  {
    name: 'collab_self_check',
    description: 'Run CollabHub runtime self-diagnosis (0-100 health score, dead-owner orphans, stuck tasks, expired cooldowns, missing worktrees, repeating error clusters, circuit-breaker alerts, WAL size, learned guardrails, and recent self-heal runs).',
    inputSchema: objectInput({}),
  },
  {
    name: 'collab_self_heal',
    description: 'Dry-run or apply operational self-healing (orphan sweep, cooldown cleanup, worktree reconcile, WAL checkpoint, stale tasks).',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['heal', 'reconcile_stale'] },
      apply: { type: 'boolean' },
      confirmed: { type: 'boolean' },
      task_ids: { type: 'array', items: { type: 'string' } },
      resolution: { type: 'string', enum: ['cancelled', 'completed'] },
      note: { type: 'string' },
      record_lessons: { type: 'boolean' },
    }),
  },
  {
    name: 'collab_lessons',
    description: 'List, save, or toggle bounded runtime incident guardrails.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['list', 'save', 'toggle'] },
      id: { type: 'integer' },
      active: { type: 'boolean' },
      project: { type: 'string' },
      member: { type: 'string' },
      role: { type: 'string' },
      error_code: { type: 'string' },
      pattern: { type: 'string' },
      guardrail: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_mcp_hub',
    description: 'Scan, register, import, probe, snippet-export, or safely dry-run/sync client MCP configs (zero-secret).',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['snapshot', 'register', 'remove', 'import', 'probe', 'snippet', 'sync'] },
      id: { type: 'string' },
      name: { type: 'string' },
      transport: { type: 'string', enum: ['stdio', 'http', 'sse'] },
      command: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } },
      url: { type: 'string' },
      env_keys: { type: 'array', items: { type: 'string' } },
      header_keys: { type: 'array', items: { type: 'string' } },
      tags: { type: 'array', items: { type: 'string' } },
      group_name: { type: 'string' },
      client_id: { type: 'string' },
      server_ids: { type: 'array', items: { type: 'string' } },
      confirmed: { type: 'boolean', description: 'true writes synced client config; default false previews diff.' },
    }, ['action']),
  },
  {
    name: 'collab_mcp_find_tools',
    description: 'Search cached tool catalogs across probed MCP servers by keyword.',
    inputSchema: objectInput({
      query: { type: 'string', description: 'Keyword or substring to match against tool names, descriptions, or server IDs.' },
      server_id: { type: 'string' },
      search_in: { type: 'string', enum: ['both', 'name', 'description'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }),
  },
  {
    name: 'collab_mcp_call_tool',
    description: 'Meta-MCP on-demand tool proxy (adapted from warpdev/mcp-hub-mcp): invoke a specific tool on any registered/probed MCP server lazily with scrubbed env and SSRF protection.',
    inputSchema: objectInput({
      server_id: { type: 'string' },
      tool_name: { type: 'string' },
      arguments: { type: 'object' },
      timeout_ms: { type: 'integer', minimum: 2000, maximum: 30000 },
    }, ['server_id', 'tool_name']),
  },
  {
    name: 'collab_skills_hub',
    description: 'Cross-Agent Skills & Rules Sync Hub (adapted from lbb00/ai-rules-sync & fALECX/shareskills): inspect SKILL.md and AGENTS.md/CLAUDE.md/GEMINI.md/.cursor/rules drift across clients, preview Dry-Run diffs, and apply `.bak`-backed sync when confirmed=true.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['snapshot', 'sync_skill', 'sync_rule', 'guide'] },
      project_dir: { type: 'string' },
      skill_name: { type: 'string' },
      query: { type: 'string', description: 'Optional keyword query for action="guide".' },
      topic: { type: 'string', description: 'Optional topic filter for action="guide".' },
      limit: { type: 'integer', minimum: 1, maximum: 40 },
      source_client: { type: 'string' },
      target_clients: { type: 'array', items: { type: 'string' } },
      source_rule_id: { type: 'string' },
      target_rule_ids: { type: 'array', items: { type: 'string' } },
      confirmed: { type: 'boolean', description: 'Must be true to write synced files (default false = dry-run preview).' },
    }, ['action']),
  },
  {
    name: 'collab_worktree_comments',
    description: 'Worktree inline diff review comments & targeted rework dispatch (inspired by BloopAI/vibe-kanban): list, add, resolve line comments, or dispatch open comments directly back to the owning agent for rework.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['list', 'add', 'resolve', 'dispatch_rework'] },
      task_id: { type: 'string' },
      file_path: { type: 'string' },
      line_no: { type: 'integer' },
      side: { type: 'string', enum: ['new', 'old', 'file'] },
      author: { type: 'string' },
      body: { type: 'string' },
      comment_id: { type: 'integer' },
      status: { type: 'string', enum: ['open', 'sent', 'resolved'] },
      member: { type: 'string' },
      extra_note: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_merge_queue',
    description: 'Serialized Agent Merge Queue: enqueue isolated worktrees, run side-effect-free speculative `git merge-tree` conflict detection across queued branches, and serially merge ready worktrees into base_ref when confirmed=true.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['list', 'enqueue', 'remove', 'validate', 'process'] },
      task_id: { type: 'string' },
      priority: { type: 'integer', minimum: 1, maximum: 999 },
      verify_preset: { type: 'string' },
      confirmed: { type: 'boolean' },
      require_verified: { type: 'boolean' },
      cleanup: { type: 'boolean' },
      stop_on_failure: { type: 'boolean' },
      approval_ids: { type: 'object', description: 'Optional map of task_id -> approved approval_id for gated worktree merges.' },
    }, ['action']),
  },
  {
    name: 'collab_room',
    description: 'Shared Collaboration Room engine: create/attach rooms, acquire/renew/release scoped path leases, log, and stage/promote drafts.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['create', 'list', 'status', 'log', 'claim', 'renew', 'release', 'reconcile_stale', 'stage', 'promote'] },
      room_id: { type: 'string' },
      name: { type: 'string' },
      project_dir: { type: 'string' },
      write_agent_pointers: { type: 'boolean' },
      goal: { type: 'string' },
      agents: { type: 'array', items: { type: 'string' } },
      create_git_repo: { type: 'boolean' },
      auto_register_clis: { type: 'array', items: { type: 'string' } },
      launch_apps: { type: 'array', items: { type: 'string' } },
      confirmed: { type: 'boolean' },
      path_glob: { type: 'string' },
      owner_agent: { type: 'string' },
      task_scope: { type: 'string', description: 'Task/session scope key to isolate concurrent leases per task.' },
      ttl_minutes: { type: 'integer', minimum: 1, maximum: 1440 },
      claim_id: { type: 'string' },
      notes: { type: 'string' },
      actor: { type: 'string' },
      kind: { type: 'string' },
      message: { type: 'string' },
      agent: { type: 'string' },
      rel_path: { type: 'string' },
      dest_rel_path: { type: 'string' },
      content: { type: 'string' },
      overwrite: { type: 'boolean' },
      approval_id: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_handoff_pack',
    description: 'Build sanitized Markdown or TOON context handoff pack (with optional Headroom compression and Artifact Vault save).',
    inputSchema: objectInput({
      project_dir: { type: 'string' },
      room_id: { type: 'string' },
      target_member: { type: 'string' },
      save_artifact: { type: 'boolean' },
      format: { type: 'string', enum: ['markdown', 'toon'] },
      compress: { type: 'boolean' },
      max_bytes: { type: 'integer', minimum: 2048, maximum: 128000 },
    }),
  },
  {
    name: 'collab_consensus',
    description: 'Multi-Agent Consensus & v6 Blind-Room Arena engine: voting rounds, blind candidate isolation, 4-tier Truth Ladder verification, review breaker, and falsification.',
    inputSchema: objectInput({
      action: {
        type: 'string',
        enum: [
          'create', 'vote', 'sync', 'synthesize', 'list',
          'arena_create', 'arena_candidate', 'arena_verify', 'arena_review_round', 'arena_falsify', 'arena_list',
        ],
      },
      round_id: { type: 'string' },
      room_id: { type: 'string' },
      topic: { type: 'string' },
      members: { type: 'array', items: { type: 'string' } },
      project_dir: { type: 'string' },
      auto_dispatch: { type: 'boolean' },
      wait_sec: { type: 'number', minimum: 0, maximum: 45 },
      auto_synthesize: { type: 'boolean' },
      member: { type: 'string' },
      stance: { type: 'string', enum: ['approve', 'reject', 'modify', 'abstain'] },
      confidence: { type: 'number', minimum: 0.1, maximum: 1 },
      rationale: { type: 'string' },
      blockers: { type: 'array', items: { type: 'string' } },
      arena_id: { type: 'string' },
      title: { type: 'string' },
      spec_summary: { type: 'string' },
      context_policy: { type: 'string' },
      risk_level: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
      max_review_rounds: { type: 'integer', minimum: 1, maximum: 5 },
      budget_cap_usd: { type: 'number', minimum: 0 },
      candidate_id: { type: 'string' },
      agent_id: { type: 'string' },
      model: { type: 'string' },
      summary: { type: 'string' },
      patch_ref: { type: 'string' },
      premises: { type: 'array', items: { type: 'string' } },
      premise_hashes: { type: 'array', items: { type: 'string' } },
      cost_usd: { type: 'number', minimum: 0 },
      verifications: { type: 'array', items: { type: 'object' } },
      reviewer_actor: { type: 'string' },
      reviewer_family: { type: 'string' },
      critical_high_found: { type: 'integer', minimum: 0 },
      medium_low_found: { type: 'integer', minimum: 0 },
      notes: { type: 'string' },
      reason: { type: 'string' },
      counter_evidence_ref: { type: 'string' },
      actor: { type: 'string' },
      status: { type: 'string' },
      reveal_blind: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    }, ['action']),
  },
  {
    name: 'collab_artifacts',
    description: 'Shared Artifact Vault (256 KB cap, automatic secret redaction, SHA-256 verification, TTL expiration): put, get, list, delete, or prune cross-agent deliverable artifacts.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['put', 'get', 'list', 'delete', 'prune'] },
      artifact_id: { type: 'string' },
      room_id: { type: 'string' },
      project: { type: 'string' },
      name: { type: 'string' },
      content: { type: 'string' },
      mime_type: { type: 'string' },
      author: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      ttl_hours: { type: 'number', minimum: 0, maximum: 2160 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }, ['action']),
  },
  {
    name: 'collab_budget',
    description: 'Token & Call Budget Guardrail engine: configure daily_call_limit / daily_token_limit policies per global/agent/project scope (warn | downgrade | block), inspect policies, delete policies, or evaluate current 24h utilization.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['set', 'list', 'delete', 'evaluate'] },
      policy_id: { type: 'string' },
      scope_type: { type: 'string', enum: ['global', 'agent', 'project'] },
      scope_id: { type: 'string' },
      daily_token_limit: { type: 'integer', minimum: 100 },
      daily_call_limit: { type: 'integer', minimum: 1 },
      soft_warn_pct: { type: 'integer', minimum: 10, maximum: 99 },
      on_exceed: { type: 'string', enum: ['warn', 'downgrade', 'block'] },
      enabled: { type: 'boolean' },
      member: { type: 'string' },
      project_dir: { type: 'string' },
    }, ['action']),
  },
  {
    name: 'collab_triggers',
    description: 'Safe local automation triggers plus v6 event-first routines, file-handoff War Rooms, and declarative Outcome Microapps.',
    inputSchema: objectInput({
      action: {
        type: 'string',
        enum: [
          'save', 'list', 'delete', 'run',
          'routine_save', 'routine_trigger', 'routine_list',
          'war_room_create', 'war_room_artifact', 'war_room_list',
          'microapp_save', 'microapp_list',
        ],
      },
      trigger_id: { type: 'string' },
      name: { type: 'string' },
      kind: { type: 'string', enum: ['interval', 'event', 'manual'] },
      event_match: { type: 'string', description: 'Event pattern, e.g. "task.completed".' },
      trigger_action: { type: 'string', enum: ['self_check', 'self_heal_preview', 'hot_backup', 'skills_drift_check', 'prune_artifacts', 'reconcile_stale_claims', 'validate_merge_queue', 'sync_open_consensus', 'evolve_analyze', 'expire_stale_approvals', 'stuck_loop_scan'] },
      interval_sec: { type: 'integer', minimum: 60, maximum: 86400 },
      enabled: { type: 'boolean' },
      routine_id: { type: 'string' },
      title: { type: 'string' },
      trigger_mode: { type: 'string', enum: ['event', 'cron'] },
      event_filter: { type: 'string' },
      cron_expr: { type: 'string' },
      coalesce_window_ms: { type: 'integer', minimum: 0 },
      budget_cap_usd: { type: 'number', minimum: 0 },
      action_payload: { type: 'object' },
      paused: { type: 'boolean' },
      event_name: { type: 'string' },
      estimated_cost_usd: { type: 'number', minimum: 0 },
      force: { type: 'boolean' },
      war_room_id: { type: 'string' },
      chief_id: { type: 'string' },
      governance_tier: { type: 'string' },
      context_mode: { type: 'string' },
      participants: { type: 'array', items: { type: 'string' } },
      slot: { type: 'string', enum: ['spec', 'patch', 'test_report', 'audit', 'decision'] },
      author: { type: 'string' },
      file_path: { type: 'string' },
      summary: { type: 'string' },
      slug: { type: 'string' },
      description: { type: 'string' },
      source_sop: { type: 'string' },
      schema: { type: 'object' },
      data: { type: 'array', items: { type: 'object' } },
      status: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    }, ['action']),
  },
  {
    name: 'collab_webhooks',
    description: `SSRF-guarded HMAC-SHA256 webhooks (${[...VALID_WEBHOOK_FORMATS].join(' | ')}): list, save, delete, test.`,
    inputSchema: objectInput({
      action: { type: 'string', enum: ['list', 'save', 'delete', 'test'] },
      webhook_id: { type: 'string' },
      name: { type: 'string' },
      format: { type: 'string', enum: ['generic', 'slack', 'discord', 'feishu', 'dingtalk', 'telegram'] },
      url: { type: 'string' },
      secret_env: { type: 'string', description: 'Env variable name (*_SECRET | *_TOKEN | *_KEY) for HMAC signature.' },
      events: { type: 'array', items: { type: 'string' } },
      enabled: { type: 'boolean' },
    }, ['action']),
  },
  {
    name: 'collab_usage',
    _meta: INLINE_CHAT_STRIP_META,
    description: 'Real-time cross-agent token, cost, cache, MCP audit, OTLP GenAI traces, Headroom compression, plus v6 cache flamegraph, fleet overview, and protocol convergence.',
    inputSchema: objectInput({
      action: {
        type: 'string',
        enum: [
          'live', 'summary', 'audit', 'traces', 'compress_context',
          'cache_flamegraph', 'fleet_overview', 'protocols',
        ],
      },
      include_local_scan: { type: 'boolean' },
      batch_id: { type: 'string' },
      task_id: { type: 'string' },
      text: { type: 'string' },
      payload: { description: 'Optional JSON object or array to compress when action="compress_context".' },
      mode: { type: 'string', enum: ['auto', 'json', 'logs', 'diff', 'text'] },
      max_chars: { type: 'integer', minimum: 256, maximum: 200000 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      _format: { type: 'string', enum: ['json', 'toon'] },
    }),
  },
  {
    name: 'collab_evolve',
    description: 'Self-Evolution & v6 Institution Compiler engine: record issues, tune router, dispatch upgrades, dogfood, compile/list/falsify institutions, and audit rule rot.',
    inputSchema: objectInput({
      action: {
        type: 'string',
        enum: [
          'record', 'list', 'analyze', 'apply_tuning', 'dispatch_upgrade', 'verify_upgrade', 'resolve', 'dogfood',
          'compile_institution', 'list_institutions', 'falsify_institution', 'audit_rule_rot',
        ],
      },
      base_url: { type: 'string', description: 'Optional running dashboard base URL for action="dogfood".' },
      ephemeral: { type: 'boolean', description: 'Boot ephemeral local server on port 0 during action="dogfood".' },
      record_items: { type: 'boolean', description: 'Record dogfood issues into improvement_items (default true).' },
      include_arch_health: { type: 'boolean' },
      item_id: { type: 'string' },
      source: { type: 'string' },
      category: { type: 'string' },
      severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
      project: { type: 'string' },
      component: { type: 'string' },
      title: { type: 'string' },
      evidence_summary: { type: 'string' },
      root_cause: { type: 'string' },
      proposed_fix: { type: 'string' },
      status: { type: 'string', enum: ['open', 'tuned', 'in_progress', 'ready_to_merge', 'applied', 'dismissed', 'active', 'falsified', 'all'] },
      note: { type: 'string' },
      project_dir: { type: 'string' },
      member: { type: 'string' },
      preset: { type: 'string' },
      enqueue: { type: 'boolean' },
      sync_beads: { type: 'boolean' },
      days: { type: 'integer', minimum: 1, maximum: 365 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      approval_id: { type: 'string' },
      institution_id: { type: 'string' },
      tier: { type: 'string', enum: ['L1_hard_constraint', 'L2_automated_check', 'L3_prose_rule'] },
      trigger_pattern: { type: 'string' },
      executable_check: { type: 'string' },
      rationale: { type: 'string' },
      source_decision_id: { type: 'string' },
      reason: { type: 'string' },
      actor: { type: 'string' },
      max_fp_rate: { type: 'number', minimum: 0, maximum: 1 },
      stale_days: { type: 'integer', minimum: 1, maximum: 365 },
    }, ['action']),
  },
  {
    name: 'collab_graph',
    description: 'Dual-Graph engine: scan/rank repo assets, compute blast radius, run arch_health checks, manage exploration nodes/intents, detect stuck loops, distill bounded context.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['scan_assets', 'upsert_asset', 'link_assets', 'list_assets', 'rank_assets', 'blast_radius', 'arch_health', 'stuck_check', 'upsert_node', 'link_nodes', 'anchor', 'claim_intent', 'complete_intent', 'graph', 'coverage', 'distill'] },
      project_dir: { type: 'string' },
      project: { type: 'string' },
      max_files: { type: 'integer', minimum: 1, maximum: 1000 },
      persist_scan: { type: 'boolean' },
      asset_id: { type: 'string' },
      from_asset_id: { type: 'string' },
      to_asset_id: { type: 'string' },
      focus_assets: { type: 'array', items: { type: 'string' } },
      focus_files: { type: 'array', items: { type: 'string' } },
      target_assets: { type: 'array', items: { type: 'string' } },
      max_depth: { type: 'integer', minimum: 1, maximum: 8 },
      window_minutes: { type: 'integer', minimum: 5, maximum: 1440 },
      batch_id: { type: 'string' },
      kind: { type: 'string', description: `Asset (${ASSET_KINDS.join('|')}) or Node (${EXPLORATION_NODE_KINDS.join('|')}).` },
      name: { type: 'string' },
      ref_path: { type: 'string' },
      parent_asset_id: { type: 'string' },
      scope_status: { type: 'string', enum: ['in_scope', 'out_of_scope', 'sensitive'] },
      mission_id: { type: 'string' },
      node_id: { type: 'string' },
      from_node_id: { type: 'string' },
      to_node_id: { type: 'string' },
      relation: { type: 'string', description: `Asset (${ASSET_EDGE_RELATIONS.join('|')}) or Exploration (${EXPLORATION_EDGE_RELATIONS.join('|')}).` },
      anchor_role: { type: 'string', enum: [...ANCHOR_ROLES] },
      title: { type: 'string' },
      detail: { type: 'string' },
      status: { type: 'string' },
      priority: { type: 'integer', minimum: 0, maximum: 100 },
      severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'] },
      owner_agent: { type: 'string' },
      linked_task_id: { type: 'string' },
      verified_receipt_id: { type: 'string' },
      dedupe_key: { type: 'string' },
      ttl_minutes: { type: 'integer', minimum: 1, maximum: 240 },
      outcome_summary: { type: 'string' },
      yielded_nodes: { type: 'array', items: { type: 'object' } },
      receipt: { type: 'object' },
      force: { type: 'boolean' },
      max_chars: { type: 'integer', minimum: 256, maximum: 8000 },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }, ['action']),
  },
  {
    name: 'collab_evidence',
    description: 'Record SHA-256 receipts, proof-gate findings, run deliverable anti-slop quality_audit, or scaffold DESIGN.md / SPEC.md.',
    inputSchema: objectInput({
      action: { type: 'string', enum: ['record', 'list', 'get', 'verify_finding', 'quality_audit', 'adversarial_brief', 'scaffold_design_md', 'scaffold_vibe_spec'] },
      author_family: { type: 'string' },
      reviewer_family: { type: 'string' },
      strict_scope: { type: 'string' },
      receipt_id: { type: 'string' },
      finding_node_id: { type: 'string' },
      mission_id: { type: 'string' },
      project: { type: 'string' },
      task_id: { type: 'string' },
      node_id: { type: 'string' },
      asset_id: { type: 'string' },
      kind: { type: 'string', enum: [...RECEIPT_KINDS] },
      actor: { type: 'string' },
      summary: { type: 'string' },
      command_or_ref: { type: 'string' },
      exit_code: { type: 'integer' },
      payload_text: { type: 'string' },
      note: { type: 'string' },
      project_dir: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      record_receipt: { type: 'boolean' },
      include_arch_health: { type: 'boolean' },
      strict: { type: 'boolean' },
      preset: { type: 'string', enum: [...Object.keys(DESIGN_PRESETS)] },
      goal: { type: 'string' },
      write: { type: 'boolean' },
      overwrite: { type: 'boolean' },
      output_path: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    }, ['action']),
  },
  {
    name: 'collab_approvals',
    description: 'Execution Brakes, Approval Gates & v6 Governance Core: brakes, HITL approvals, constitutional charter, worthiness, CaMeL taint, escalation compression, fleet pause, and revision-bound approval tokens.',
    inputSchema: objectInput({
      action: {
        type: 'string',
        enum: [
          'save_brake', 'list_brakes', 'delete_brake', 'evaluate', 'request', 'list', 'approve', 'reject', 'approve_and_resume', 'expire', 'reconcile_merge',
          'governance_overview', 'worthiness_check', 'taint_check', 'escalation_clusters', 'ingest_escalation',
          'decide_escalation_cluster', 'toggle_fleet_pause', 'set_governance_tier', 'save_charter_rule', 'approval_bind',
        ],
      },
      task_id: { type: 'string' },
      cleanup: { type: 'boolean' },
      allow_already_approved: { type: 'boolean' },
      brake_id: { type: 'string' },
      name: { type: 'string' },
      kind: { type: 'string', description: `Brake kind (${BRAKE_KINDS.join('|')}) or charter rule kind (never_do|guard).` },
      scope_project: { type: 'string' },
      target_pattern: { type: 'string' },
      action_types: { type: 'array', items: { type: 'string' } },
      risk_level: { type: 'string', enum: [...RISK_LEVELS] },
      threshold: { type: 'integer', minimum: 1, maximum: 500 },
      effect: { type: 'string', enum: [...BRAKE_EFFECTS] },
      reason: { type: 'string' },
      enabled: { type: 'boolean' },
      approval_id: { type: 'string' },
      action_type: { type: 'string', description: `Action type (${APPROVAL_ACTION_TYPES.join('|')} or custom revision-bound action).` },
      actor: { type: 'string' },
      member: { type: 'string' },
      role: { type: 'string' },
      project_dir: { type: 'string' },
      title: { type: 'string' },
      prompt: { type: 'string' },
      batch_id: { type: 'string' },
      reserve_paths: { type: 'array', items: { type: 'string' } },
      summary: { type: 'string' },
      payload_sha256: { type: 'string' },
      payload_preview: { type: 'object' },
      matched_brake_id: { type: 'string' },
      ttl_minutes: { type: 'integer', minimum: 1, maximum: 1440 },
      decided_by: { type: 'string' },
      note: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired', 'consumed', 'open', 'decided', 'all'] },
      enabled_only: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      root_cause: { type: 'string' },
      counterfactual_value: { type: 'string' },
      reversibility: { type: 'string', enum: ['reversible', 'partially_reversible', 'irreversible'] },
      estimated_agents: { type: 'integer', minimum: 1 },
      content: { type: 'string' },
      source_kind: { type: 'string', enum: ['trusted', 'workspace_untrusted', 'external_untrusted'] },
      severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
      cluster_key: { type: 'string' },
      category: { type: 'string' },
      worker_id: { type: 'string' },
      chief_id: { type: 'string' },
      detail: { type: 'string' },
      items: { type: 'array', items: { type: 'object' } },
      escalation_ids: { type: 'array', items: { type: 'string' } },
      decision: { type: 'string', enum: ['approve', 'reject', 'defer', 'escalate', 'dismiss'] },
      compile_to_institution: { type: 'boolean' },
      paused: { type: 'boolean' },
      cascade_workers: { type: 'boolean' },
      tier: { type: 'string' },
      rule_id: { type: 'string' },
      scope: { type: 'string' },
      enforcement: { type: 'string', enum: ['closed', 'warn', 'audit'] },
      pattern: { type: 'string' },
      rationale: { type: 'string' },
      plan_revision_sha: { type: 'string' },
      payload: { type: 'object' },
      requester_actor: { type: 'string' },
      ttl_ms: { type: 'integer', minimum: 1000 },
    }, ['action']),
  },
]);

export const MCP_PROFILES = Object.freeze({
  micro: [...FROZEN_MICRO_TOOLS],
  core: [
    'collab_cockpit', 'collab_roster', 'collab_plan', 'collab_dispatch',
    'collab_poll', 'collab_poll_batch', 'collab_record_handoff', 'collab_cancel',
    'collab_tasks', 'collab_room', 'collab_handoff_pack', 'collab_worktree_create',
    'collab_worktree_review', 'collab_worktree_verify', 'collab_worktree_merge', 'collab_usage',
  ],
  cockpit: [
    'collab_cockpit', 'collab_roster', 'collab_plan', 'collab_dispatch',
    'collab_poll', 'collab_poll_batch', 'collab_record_handoff', 'collab_cancel',
    'collab_tasks', 'collab_room', 'collab_handoff_pack', 'collab_worktree_create',
    'collab_worktree_review', 'collab_worktree_verify', 'collab_worktree_merge', 'collab_usage',
    'collab_cockpit_state', 'collab_consensus', 'collab_artifacts', 'collab_budget',
    'collab_triggers', 'collab_webhooks', 'collab_mcp_hub', 'collab_mcp_find_tools',
    'collab_mcp_call_tool', 'collab_skills_hub', 'collab_worktree_comments', 'collab_merge_queue',
    'collab_playbook_run', 'collab_workflow_run', 'collab_self_check', 'collab_self_heal',
    'collab_evolve', 'collab_graph', 'collab_evidence', 'collab_approvals',
  ],
  full: null,
});

export const MCP_PROFILE_NAMES = Object.freeze(Object.keys(MCP_PROFILES));

export function getToolsForProfile(profile = 'full', allowlist = null) {
  let list = TOOLS;
  const pName = String(profile || 'full').trim().toLowerCase();
  if (pName !== 'full') {
    const names = MCP_PROFILES[pName];
    if (!names) throw new Error(`Unknown MCP profile "${profile}". Use: micro | core | cockpit | full`);
    const set = new Set(names);
    list = TOOLS.filter((t) => set.has(t.name));
  }
  if (Array.isArray(allowlist)) {
    const allow = new Set(allowlist.map((s) => String(s).trim()).filter(Boolean));
    list = list.filter((t) => allow.has(t.name));
  }
  return list;
}

/**
 * Shared transport-agnostic MCP profile & allowlist cap resolver.
 * Strictly intersects requested profile/allowlist against serverMaxProfile/serverAllowlist
 * so a client can NEVER widen beyond server policy (including non-nested micro vs core).
 */
export function resolveEffectiveMcpScope({
  serverMaxProfile = undefined,
  reqProfile = null,
  serverAllowlist = null,
  reqAllowlist = null,
} = {}) {
  const norm = (p) => {
    const k = String(p || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(MCP_PROFILES, k) ? k : null;
  };
  let effServer = 'full';
  if (serverMaxProfile !== undefined && serverMaxProfile !== null && String(serverMaxProfile).trim() !== '') {
    const parsedServer = norm(serverMaxProfile);
    if (!parsedServer) {
      throw Object.assign(
        new Error(`INVALID_MCP_SERVER_PROFILE: Unknown COLLAB_HUB_MCP_PROFILE "${serverMaxProfile}". Use: ${MCP_PROFILE_NAMES.join(' | ')}`),
        { code: 'INVALID_MCP_SERVER_PROFILE' },
      );
    }
    effServer = parsedServer;
  }
  let effReq = effServer;
  if (reqProfile !== undefined && reqProfile !== null) {
    const parsedReq = norm(reqProfile);
    if (!parsedReq) {
      throw Object.assign(
        new Error(`INVALID_MCP_PROFILE: Unknown MCP profile "${reqProfile}". Use: ${MCP_PROFILE_NAMES.join(' | ')}`),
        { code: 'INVALID_MCP_PROFILE' },
      );
    }
    effReq = parsedReq;
  }
  const serverAllowedSet = new Set(getToolsForProfile(effServer, serverAllowlist).map((t) => t.name));
  const reqTools = getToolsForProfile(effReq, reqAllowlist).map((t) => t.name);
  const intersected = reqTools.filter((name) => serverAllowedSet.has(name));
  const exactUnfilteredServer = (
    effReq === effServer
    && !Array.isArray(serverAllowlist)
    && !Array.isArray(reqAllowlist)
  );
  return {
    profile: exactUnfilteredServer ? effServer : effReq,
    allowlist: exactUnfilteredServer ? null : intersected,
    server_max_profile: effServer,
  };
}

function buildCockpitSnapshot(db, { tab = 'radar', projectDir = WORKSPACE_ROOT } = {}) {
  const members = getMemberStatuses(db);
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 60').all().map(parseTaskRow);
  const worktrees = listWorktrees(db);
  const merge_queue = listMergeQueue(db);
  const mcp_hub = buildMcpHubSnapshot(db);
  const skills_hub = buildSkillsRulesSnapshot({ projectDir: projectDir || WORKSPACE_ROOT });
  const self_improve = getSelfImproveSummary(db);
  const workspaces = listWorkspaceProjects(WORKSPACE_ROOT).slice(0, 30);
  const rooms = listCollabRooms(db, { skipExpire: true });
  const artifacts = listArtifacts(db, { limit: 20 });
  const budget_summary = evaluateBudget(db, { projectDir: projectDir || WORKSPACE_ROOT });
  const triggers = listTriggers(db);
  const consensus = listConsensusRounds(db, { limit: 12 });
  const webhooks = listWebhooks(db);
  const live_usage = getLiveAgentUsage(db, { includeLocalScan: true });
  const evolution = getEvolutionSummary(db);
  const dual_graph = computeAssetCoverage(db);
  const pending_approvals = listApprovalRequests(db, { status: 'pending', limit: 10, skipExpire: true }).counts;
  const stuck_loops = detectStuckPatterns(db);
  const glance = buildGlanceState(db);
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

export async function handleToolCall(db, name, args = {}, opts = {}) {
  const signal = opts?.signal || null;
  signal?.throwIfAborted?.();
  ensureKernelPacksInitialized({ db });
  switch (name) {
    case 'collab_cockpit':
    case 'collab_cockpit_state':
      return buildCockpitSnapshot(db, { tab: args.tab || 'radar', projectDir: args.project_dir || WORKSPACE_ROOT });
    case 'collab_roster': {
      const probed = await probeAllMembers(db, { desktopObservations: args.desktop_observations, signal });
      signal?.throwIfAborted?.();
      const rawAgents = listAgents(db, { includeDisabled: true });
      const rawToolkit = getToolkitStatus();
      const fullMode = args.detail === 'full';
      const agentsOut = fullMode
        ? rawAgents
        : rawAgents.map((a) => (
          a.builtin
            ? { id: a.id, name: a.name, driver: a.driver, enabled: a.enabled, builtin: true, roles_count: (a.roles || []).length }
            : { id: a.id, name: a.name, driver: a.driver, enabled: a.enabled, builtin: false, roles: a.roles, capabilities: a.capabilities }
        ));
      let toolkitOut = rawToolkit;
      if (!fullMode) {
        const toolEntries = Object.entries(rawToolkit || {}).filter(([k, v]) => k !== 'provenance' && v && typeof v === 'object' && 'installed' in v);
        const installedNames = toolEntries.filter(([, v]) => v.installed).map(([k]) => k);
        const missingNames = toolEntries.filter(([, v]) => !v.installed).map(([k]) => k);
        toolkitOut = {
          ok_count: installedNames.length,
          total_count: toolEntries.length,
          installed: installedNames,
          missing: missingNames,
        };
      }
      return {
        ...probed,
        detail: fullMode ? 'full' : 'compact',
        ...(fullMode ? {} : { hint: 'Pass detail="full" for CLI paths, toolkit provenance, and full built-in capability arrays.' }),
        agents: agentsOut,
        toolkit: toolkitOut,
        dashboard_url: `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`,
        mail_ui_url: `${MAIL_BASE_URL}/mail`,
      };
    }
    case 'collab_plan': {
      const canonicalRole = normalizeRole(args.role);
      const plan = planDispatch(db, {
        role: canonicalRole,
        prefer: args.prefer,
        exclude: args.exclude,
        prompt: args.prompt || '',
        taskCategory: args.task_category || null,
        complexity: args.complexity || null,
        strategy: args.strategy || 'balanced',
        projectDir: args.project_dir || null,
        requireLocalFiles: Boolean(args.require_local_files),
        requireLinux: Boolean(args.require_linux),
        requireBackgroundAuto: Boolean(args.require_background_auto),
      });
      if (args.adversarial_against) {
        plan.adversarial_reviewer = selectAdversarialReviewer(plan.candidates, { authorMember: args.adversarial_against });
        plan.first_principles_brief = buildFirstPrinciplesBrief({
          goal: args.prompt || '',
          role: 'reviewer',
          category: plan.task_classification?.category || 'security_audit',
          adversarialAgainst: args.adversarial_against,
        });
      }
      if (args.decompose_squad) {
        plan.squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: args.prompt || '' });
      }
      if (args.work_order) {
        plan.work_order = planWorkOrder(getMemberStatuses(db), {
          goal: args.prompt || '',
          projectDir: args.project_dir || null,
          strategy: args.strategy || 'balanced',
        });
      }
      return plan;
    }
    case 'collab_agent_register':
      return registerAgent(db, {
        agentId: args.agent_id,
        name: args.name,
        driver: args.driver,
        roles: args.roles || ['researcher', 'reviewer'],
        capabilities: args.capabilities || [],
        config: args.config || {},
        enabled: args.enabled ?? true,
      });
    case 'collab_agent_list':
      if (args.session_action !== undefined) {
        const { runSessionClient } = await import('./session-client.mjs');
        return runSessionClient(db, { action: args.session_action, provider: args.provider, project_dir: args.project_dir,
          session_id: args.session_id, request_id: args.request_id, runtime: args.runtime, surface: args.surface }, 'query');
      }
      return { agents: listAgents(db, { includeDisabled: Boolean(args.include_disabled) }) };
    case 'collab_agent_remove':
      return removeAgent(db, args.agent_id);
    case 'collab_dispatch':
      if (args.turn_context !== undefined && !['create','resume'].includes(args.session_action)) {
        throw Object.assign(new Error('Turn context requires session_action create or resume'),{code:'INVALID_TURN_CONTEXT'});
      }
      if (args.session_action !== undefined) {
        const { runSessionClient } = await import('./session-client.mjs');
        return runSessionClient(db, { action: args.session_action, provider: args.member, project_dir: args.project_dir,
          session_id: args.session_id, prompt: args.prompt, turn_context: args.turn_context, review_packet: args.review_packet, runtime: args.runtime, surface: args.surface,
          request_id: args.request_id, approval_id: args.approval_id, intent: args.intent || 'review' }, 'dispatch');
      }
      return dispatchBackgroundTask(db, {
        taskId: args.task_id,
        batchId: args.batch_id,
        parentTaskId: args.parent_task_id,
        dependsOn: args.depends_on || [],
        autoInjectContext: Boolean(args.auto_inject_context),
        autoFallback: Boolean(args.auto_fallback),
        injectGuardrails: args.inject_guardrails !== false,
        injectGraphContext: Boolean(args.inject_graph_context),
        approvalId: args.approval_id || null,
        intentId: args.intent_id || null,
        missionId: args.mission_id || null,
        reservePaths: args.reserve_paths || [],
        allowLeaseConflict: Boolean(args.allow_lease_conflict),
        member: args.member,
        role: normalizeRole(args.role || 'researcher'),
        projectDir: args.project_dir,
        title: args.title,
        prompt: args.prompt,
        worktreePath: args.worktree_path,
        branchName: args.branch_name,
        mailMessageId: args.mail_message_id || null,
        waitSec: args.wait_sec || 0,
      });
    case 'collab_poll':
      return pollBackgroundTask(db, args.task_id, { waitSec: args.wait_sec ?? 15 });
    case 'collab_poll_batch':
      return pollBatchTasks(db, { batchId: args.batch_id, waitSec: args.wait_sec ?? 15 });
    case 'collab_task_reconcile':
      return reconcileTask(db, {
        taskId: args.task_id,
        externalId: args.external_id || null,
        sessionId: args.session_id || null,
        state: args.state || null,
        resultText: args.result_text || null,
        note: args.note || null,
      });
    case 'collab_record_handoff':
      return recordNativeHandoff(db, {
        taskId: args.task_id,
        batchId: args.batch_id,
        parentTaskId: args.parent_task_id,
        member: args.member,
        role: normalizeRole(args.role || 'implementer'),
        projectDir: args.project_dir,
        title: args.title,
        prompt: args.prompt || '',
        requestId: args.request_id,
        sessionId: args.session_id,
        mailMessageId: args.mail_message_id || null,
        state: args.state,
        worktreePath: args.worktree_path,
        branchName: args.branch_name,
        resultText: args.result_text ?? null,
        evidence: args.evidence ?? null,
        errorCode: args.error_code ?? null,
        errorMessage: args.error_message ?? null,
      });
    case 'collab_tasks': {
      if (args.task_id) {
        const row = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(args.task_id));
        const events = row ? db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 30').all(args.task_id) : [];
        return { task: row, events, live_logs: row ? getTaskLogs(args.task_id, db) : null };
      }
      const clauses = [];
      const params = [];
      if (args.batch_id) { clauses.push('batch_id = ?'); params.push(args.batch_id); }
      if (args.member) { clauses.push('member = ?'); params.push(args.member); }
      if (args.state) { clauses.push('state = ?'); params.push(args.state); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const lim = Math.max(1, Math.min(100, Number(args.limit) || 30));
      const rows = db.prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, lim).map(parseTaskRow);
      return { count: rows.length, tasks: rows, worktrees: listWorktrees(db, { state: 'active' }) };
    }
    case 'collab_cooldown': {
      if (args.action === 'status') return { members: getMemberStatuses(db) };
      if (args.action === 'set') {
        if (!args.member) throw new Error('member is required for set');
        return setMemberCooldown(db, args.member, args.seconds || 1800, args.reason || 'Manual cooldown', args.channel || null);
      }
      if (args.action === 'clear') {
        if (!args.member) throw new Error('member is required for clear');
        return clearMemberCooldown(db, args.member);
      }
      throw new Error(`Unsupported collab_cooldown action: ${args.action}`);
    }
    case 'collab_worktree_create': {
      const wt = createWorktree(db, { repoDir: args.repo_dir, taskId: args.task_id, member: args.member, baseRef: args.base_ref });
      const paths = Array.isArray(args.reserve_paths) && args.reserve_paths.length ? args.reserve_paths : [`worktree:${wt.branch_name}`];
      const mail_lease = await reserveMailPaths({ projectDir: wt.repo_dir, member: wt.member, paths, reason: `Worktree ${wt.branch_name}` });
      return { ...wt, mail_lease };
    }
    case 'collab_worktree_review':
      return reviewWorktree(db, { taskId: args.task_id, maxDiffChars: args.max_diff_chars || 12000 });
    case 'collab_worktree_verify':
      return verifyWorktree(db, { taskId: args.task_id, preset: args.preset || 'auto', timeoutSec: args.timeout_sec || 90 });
    case 'collab_worktree_merge': {
      const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(args.task_id);
      const merged = mergeWorktree(db, { taskId: args.task_id, confirmed: args.confirmed, cleanup: args.cleanup ?? true, approvalId: args.approval_id || null });
      const mail_release = wtBefore ? await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }) : { synced: false };
      return { ...merged, mail_release };
    }
    case 'collab_worktree_cleanup': {
      const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(args.task_id);
      const cleaned = cleanupWorktree(db, { taskId: args.task_id, force: Boolean(args.force), deleteBranch: Boolean(args.delete_branch) });
      const mail_release = wtBefore ? await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }) : { synced: false };
      return { ...cleaned, mail_release };
    }
    case 'collab_memory_write': {
      const note = writeMemoryNote(db, {
        project: args.project, slug: args.slug, title: args.title, content: args.content,
        tags: args.tags || [], author: args.author || 'coordinator',
        trustTier: args.trust_tier || 'observed',
        supersedesSlug: args.supersedes_slug || null,
      });
      const mail_notice = await postMailUpdate({
        projectDir: WORKSPACE_ROOT,
        fromMember: args.author || 'agy',
        threadId: `memory-${note.project}`,
        subject: `[Memory] ${note.title}`,
        bodyMd: `Shared memory updated (${note.project}/${note.slug}, trust=${note.trust_tier}):\n\n${String(args.content).slice(0, 1200)}`,
      });
      return { ...note, mail_notice };
    }
    case 'collab_memory_search':
      return {
        results: searchMemoryNotes(db, {
          query: args.query,
          project: args.project,
          limit: args.limit || 15,
          includeSuperseded: Boolean(args.include_superseded),
          minTrustTier: args.min_trust_tier || null,
        }),
      };
    case 'collab_memory_list':
      return {
        notes: listMemoryNotes(db, {
          project: args.project,
          limit: args.limit || 30,
          includeSuperseded: Boolean(args.include_superseded),
          minTrustTier: args.min_trust_tier || null,
        }),
      };
    case 'collab_session_search':
      return searchSessionsCass({ query: args.query, limit: args.limit || 10, agent: args.agent || null });
    case 'collab_repo_pack':
      return packRepoRepomix({
        projectDir: args.project_dir, include: args.include || null, ignore: args.ignore || null,
        style: args.style || 'markdown', compress: args.compress ?? true, maxChars: args.max_chars || 48000,
      });
    case 'collab_ast_search':
      return searchAstGrep({
        projectDir: args.project_dir, pattern: args.pattern, lang: args.lang || null, maxMatches: args.max_matches || 40,
      });
    case 'collab_beads':
      return runBeads({
        projectDir: args.project_dir, action: args.action, title: args.title || null,
        description: args.description || null, issueId: args.issue_id || null,
        status: args.status || null, priority: args.priority ?? null,
      });
    case 'collab_doc_to_md':
      return convertDocToMd({ filePath: args.file_path, maxChars: args.max_chars || 32000 });
    case 'collab_playbook_run':
      return runPlaybook(db, {
        playbook: args.playbook, batchId: args.batch_id || null, projectDir: args.project_dir, goal: args.goal || '',
        members: args.members || null, include: args.include || null,
        astPattern: args.ast_pattern || null, astLang: args.ast_lang || null,
        docPath: args.doc_path || null, sessionQuery: args.session_query || null,
        initRoom: args.init_room !== false, openConsensus: args.open_consensus !== false,
      });
    case 'collab_agent_discover':
      return discoverLocalAgents(db);
    case 'collab_workflow_run':
      return runDagWorkflow(db, {
        name: args.name || 'custom-dag',
        batchId: args.batch_id || null,
        projectDir: args.project_dir,
        steps: args.steps || [],
        waitSec: args.wait_sec ?? 15,
        saveReportToMemory: args.save_report_to_memory !== false,
      });
    case 'collab_batch_report':
      return buildBatchMarkdownReport(db, args.batch_id);
    case 'collab_metrics':
      return computeAgentTelemetry(db, { days: args.days || 30 });
    case 'collab_recipes':
      if (args.action === 'list') return { recipes: listRecipes(db) };
      if (args.action === 'save') return saveRecipe(db, { recipeId: args.recipe_id, title: args.title, role: args.role || 'researcher', tags: args.tags || '', prompt: args.prompt });
      if (args.action === 'delete') return deleteRecipe(db, args.recipe_id);
      throw new Error(`Invalid recipes action: ${args.action}`);
    case 'collab_doctor': {
      const report = await runSystemDoctor(db);
      if (args.backup) report.backup = createHotBackup(db);
      return report;
    }
    case 'collab_cancel':
      return cancelTask(db, args.task_id, { reason: args.reason || 'Cancelled via MCP', force: Boolean(args.force) });
    case 'collab_workflow_resume':
      return resumeDagWorkflow(db, {
        batchId: args.batch_id,
        waitSec: args.wait_sec ?? 15,
        saveReportToMemory: args.save_report_to_memory !== false,
      });
    case 'collab_self_check':
      return diagnoseSystem(db);
    case 'collab_self_heal': {
      if (args.action === 'reconcile_stale') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') {
          throw new Error('confirmed must be a strict boolean (true or false)');
        }
        return reconcileStaleTasks(db, {
          taskIds: Array.isArray(args.task_ids) ? args.task_ids : null,
          resolution: args.resolution || 'cancelled',
          note: args.note || '',
          confirmed: args.confirmed === true,
        });
      }
      if (args.apply !== undefined && typeof args.apply !== 'boolean') {
        throw new Error('apply must be a strict boolean (true or false)');
      }
      return applySelfHeal(db, {
        apply: args.apply === true,
        recordLessons: args.record_lessons !== false,
      });
    }
    case 'collab_lessons': {
      if (args.action === 'list') {
        return { lessons: listIncidentLessons(db, { member: args.member || null }) };
      }
      if (args.action === 'save') {
        return {
          lesson: saveIncidentLesson(db, {
            project: args.project || '*',
            member: args.member || '*',
            role: args.role || '*',
            errorCode: args.error_code || '',
            pattern: args.pattern,
            guardrail: args.guardrail,
            active: args.active !== false,
            autoLearned: false,
          }),
        };
      }
      if (args.action === 'toggle') {
        return { lesson: toggleIncidentLesson(db, args.id, Boolean(args.active)) };
      }
      throw new Error(`Unsupported collab_lessons action: ${args.action}`);
    }
    case 'collab_mcp_hub': {
      if (args.action === 'snapshot') return buildMcpHubSnapshot(db);
      if (args.action === 'register') return { server: registerMcpServer(db, args) };
      if (args.action === 'remove') return removeMcpServer(db, args.id);
      if (args.action === 'import') return importDiscoveredMcpServers(db, { clientId: args.client_id || null });
      if (args.action === 'probe') return probeMcpServer(db, args.id);
      if (args.action === 'snippet') return generateClientSnippet(db, { clientId: args.client_id || 'antigravity', serverIds: args.server_ids || null });
      if (args.action === 'sync') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') {
          throw new Error('confirmed must be a strict boolean');
        }
        return syncMcpToClient(db, { clientId: args.client_id, serverIds: args.server_ids || null, confirmed: args.confirmed === true });
      }
      throw new Error(`Unsupported collab_mcp_hub action: ${args.action}`);
    }
    case 'collab_mcp_find_tools':
      return findMcpTools(db, { query: args.query || '', serverId: args.server_id || null, searchIn: args.search_in || 'both', limit: args.limit || 30 });
    case 'collab_mcp_call_tool': {
      ensureKernelPacksBooted({ appRoot: APP_ROOT });
      if (args.server_id === 'collab-hub') {
        const metaDepth = Number(opts?._metaDepth || 0);
        const targetTool = String(args.tool_name || '').trim();
        if (targetTool === 'collab_mcp_call_tool' || metaDepth >= 2) {
          throw new Error('MCP_META_RECURSION_BLOCKED: Recursive collab_mcp_call_tool calls are forbidden');
        }
        if (opts?.profile || Array.isArray(opts?.allowlist)) {
          const allowedInProfile = new Set(getToolsForProfile(opts.profile || 'full', opts.allowlist || null).map((t) => t.name));
          if (!allowedInProfile.has(targetTool)) {
            throw Object.assign(
              new Error(`TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${targetTool}" is disabled for profile="${opts.profile || 'custom'}"`),
              { code: 'TOOL_NOT_ALLOWED_IN_PROFILE' },
            );
          }
        }
        const targetArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
        if (opts?.fromMcpProtocol && opts?.allowOperatorMutations !== true && isMutatingToolCall(targetTool, targetArgs)) {
          throw Object.assign(
            new Error(`OPERATOR_AUTHORITY_REQUIRED: Mutating tool call "${targetTool}${targetArgs.action ? `.${targetArgs.action}` : ''}" cannot be self-proxied via collab_mcp_call_tool without operator authority`),
            { code: 'OPERATOR_AUTHORITY_REQUIRED' },
          );
        }
        return handleToolCall(db, targetTool, targetArgs, { ...opts, _metaDepth: metaDepth + 1 });
      }
      if (args.server_id === 'pack') {
        const capName = String(args.tool_name || '').trim();
        if (!SAFE_MCP_READONLY_PACK_CAPABILITIES.has(capName)) {
          throw new Error(`MCP_PACK_CAPABILITY_FORBIDDEN: Capability "${capName}" is privileged or unlisted and cannot be invoked over MCP`);
        }
        const safeArgs = { ...(args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) };
        delete safeArgs.db;
        delete safeArgs.source_db;
        const payload = capName === 'audit-ledger:verify'
          ? { db }
          : (capName === 'ifc-sandbox:evaluate-rule-of-two' ? { ...safeArgs, db } : safeArgs);
        return callCapability(capName, payload, { callerOrigin: 'mcp' });
      }
      return callMcpServerTool(db, { serverId: args.server_id, toolName: args.tool_name, toolArgs: args.arguments || {}, timeoutMs: args.timeout_ms || 15000 });
    }
    case 'collab_skills_hub': {
      if (args.action === 'snapshot') return buildSkillsRulesSnapshot({ projectDir: args.project_dir || WORKSPACE_ROOT });
      if (args.action === 'guide') {
        return recommendSkillsAndGuides({
          query: args.query || '',
          topic: args.topic || '',
          projectDir: args.project_dir || WORKSPACE_ROOT,
          limit: args.limit ?? 10,
        });
      }
      if (args.action === 'sync_skill') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
        return syncSkillAcrossClients(db, { skillName: args.skill_name, sourceClient: args.source_client, targetClients: args.target_clients || [], confirmed: args.confirmed === true });
      }
      if (args.action === 'sync_rule') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
        return syncRuleAcrossTargets(db, { projectDir: args.project_dir || WORKSPACE_ROOT, sourceRuleId: args.source_rule_id || 'agents-md', targetRuleIds: args.target_rule_ids || [], confirmed: args.confirmed === true });
      }
      throw new Error(`Unsupported collab_skills_hub action: ${args.action}`);
    }
    case 'collab_worktree_comments': {
      if (args.action === 'list') return { comments: listWorktreeComments(db, args.task_id || null) };
      if (args.action === 'add') return { comment: addWorktreeComment(db, { taskId: args.task_id, filePath: args.file_path, lineNo: args.line_no ?? null, side: args.side || 'new', author: args.author || 'reviewer', body: args.body }) };
      if (args.action === 'resolve') return { comment: resolveWorktreeComment(db, { commentId: args.comment_id, status: args.status || 'resolved' }) };
      if (args.action === 'dispatch_rework') return dispatchWorktreeRework(db, { taskId: args.task_id, member: args.member || null, extraNote: args.extra_note || '' });
      throw new Error(`Unsupported collab_worktree_comments action: ${args.action}`);
    }
    case 'collab_merge_queue': {
      if (args.action === 'list') return { queue: listMergeQueue(db) };
      if (args.action === 'enqueue') return { item: enqueueMergeQueue(db, { taskId: args.task_id, priority: args.priority ?? 100, verifyPreset: args.verify_preset || 'auto' }) };
      if (args.action === 'remove') return removeMergeQueueItem(db, { taskId: args.task_id });
      if (args.action === 'validate') return validateMergeQueue(db);
      if (args.action === 'process') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
        return processMergeQueue(db, { confirmed: args.confirmed === true, requireVerified: Boolean(args.require_verified), cleanup: args.cleanup !== false, stopOnFailure: args.stop_on_failure !== false, approvalIds: args.approval_ids || null });
      }
      throw new Error(`Unsupported collab_merge_queue action: ${args.action}`);
    }
    case 'collab_room': {
      const act = args.action;
      if (act === 'list') return { rooms: listCollabRooms(db, { skipExpire: true }) };
      if (act === 'status') return { room: getRoomStatus(db, args.room_id || args.name || args.project_dir) };
      if (act === 'reconcile_stale') return reconcileStaleClaimsInAllRooms(db);
      if (act === 'create') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
        return createCollabRoom(db, {
          name: args.name,
          goal: args.goal || '',
          projectDir: args.project_dir || null,
          writeAgentPointers: args.write_agent_pointers !== false,
          agents: args.agents,
          createGitRepo: args.create_git_repo !== false,
          autoRegisterClis: args.auto_register_clis || [],
          launchApps: args.launch_apps || [],
          confirmed: args.confirmed === true,
        });
      }
      if (act === 'stage') {
        return stageInboxFile(db, {
          roomId: args.room_id || args.name || args.project_dir,
          agent: args.agent || args.owner_agent,
          relPath: args.rel_path,
          content: args.content,
          overwrite: args.overwrite !== false,
        });
      }
      if (act === 'log') {
        return { entry: appendRoomLog(db, { roomId: args.room_id || args.name || args.project_dir, actor: args.actor || 'collab-hub', kind: args.kind || 'note', message: args.message }) };
      }
      if (act === 'claim') {
        const claim = claimRoomPath(db, { roomId: args.room_id || args.name || args.project_dir, pathGlob: args.path_glob, ownerAgent: args.owner_agent || args.agent, taskScope: args.task_scope || '', ttlMinutes: args.ttl_minutes ?? 30, notes: args.notes || '' });
        return { ...claim, claim };
      }
      if (act === 'renew') {
        return { claim: renewRoomClaim(db, { claimId: args.claim_id, ownerAgent: args.owner_agent || args.agent || null, taskScope: args.task_scope ?? null, ttlMinutes: args.ttl_minutes ?? 30 }) };
      }
      if (act === 'release') {
        return { claim: releaseRoomClaim(db, { claimId: args.claim_id || null, roomId: args.room_id || args.name || args.project_dir || null, pathGlob: args.path_glob || null, ownerAgent: args.owner_agent || args.agent || null, taskScope: args.task_scope ?? null }) };
      }
      if (act === 'promote') {
        if (args.confirmed !== undefined && typeof args.confirmed !== 'boolean') throw new Error('confirmed must be a strict boolean');
        return promoteInboxFile(db, {
          roomId: args.room_id || args.name || args.project_dir,
          agent: args.agent || args.owner_agent,
          relPath: args.rel_path,
          destRelPath: args.dest_rel_path || null,
          taskScope: args.task_scope || '',
          confirmed: args.confirmed === true,
          approvalId: args.approval_id || null,
        });
      }
      throw new Error(`Unsupported collab_room action: ${act}`);
    }
    case 'collab_handoff_pack':
      return buildHandoffPack(db, {
        projectDir: args.project_dir || WORKSPACE_ROOT,
        roomId: args.room_id || null,
        targetMember: args.target_member || null,
        saveArtifact: Boolean(args.save_artifact),
        format: args.format || 'markdown',
        compress: Boolean(args.compress),
        maxBytes: args.max_bytes ?? 24000,
      });
    case 'collab_consensus': {
      const act = args.action;
      const trustedOperator = opts?.fromMcpProtocol === true
        ? `server:${String(opts.trustedSessionActor || 'mcp-operator').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 56) || 'mcp-operator'}`
        : (args.actor || 'operator');
      if (
        (act === 'arena_falsify' || (act === 'arena_list' && Boolean(args.reveal_blind)))
        && opts?.fromMcpProtocol === true
        && opts?.allowOperatorMutations !== true
      ) {
        throw Object.assign(
          new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_consensus.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
          { code: 'OPERATOR_AUTHORITY_REQUIRED' },
        );
      }
      if (act === 'arena_create') return { arena: v6Core.createArenaRun(db, args) };
      if (act === 'arena_candidate') return v6Core.submitBlindCandidate(db, args);
      if (act === 'arena_verify') return v6Core.verifyTruthLadder(db, args);
      if (act === 'arena_review_round') return v6Core.recordReviewRound(db, args);
      if (act === 'arena_falsify') return v6Core.falsifyArenaConsensus(db, { ...args, actor: trustedOperator });
      if (act === 'arena_list') return { runs: v6Core.listArenaRuns(db, { status: args.status || null, limit: args.limit ?? 30, revealBlind: Boolean(args.reveal_blind) }) };
      if (act === 'list') return { rounds: listConsensusRounds(db, { roomId: args.room_id || null, limit: args.limit ?? 20 }) };
      if (act === 'create') {
        if (args.auto_dispatch !== undefined && typeof args.auto_dispatch !== 'boolean') {
          throw new Error('auto_dispatch must be a strict boolean');
        }
        return createConsensusRound(db, {
          roundId: args.round_id || null,
          roomId: args.room_id || null,
          topic: args.topic,
          members: args.members,
          projectDir: args.project_dir || WORKSPACE_ROOT,
          autoDispatch: args.auto_dispatch === true,
        });
      }
      if (act === 'vote') {
        return {
          round: recordConsensusVote(db, {
            roundId: args.round_id,
            member: args.member,
            stance: args.stance,
            confidence: args.confidence ?? 0.85,
            rationale: args.rationale || '',
            blockers: args.blockers || [],
          }),
        };
      }
      if (act === 'sync') {
        return syncConsensusVotesFromTasks(db, args.round_id, {
          poll: Boolean(args.wait_sec !== undefined),
          waitSec: args.wait_sec ?? 0,
          autoSynthesize: Boolean(args.auto_synthesize),
        });
      }
      if (act === 'synthesize') return { round: synthesizeConsensus(db, args.round_id) };
      throw new Error(`Unsupported collab_consensus action: ${act}`);
    }
    case 'collab_artifacts': {
      const act = args.action;
      if (act === 'list') return { artifacts: listArtifacts(db, { roomId: args.room_id || null, project: args.project || null, limit: args.limit ?? 30 }) };
      if (act === 'get') {
        const artifact = getArtifact(db, args.artifact_id);
        if (!artifact) throw new Error(`Artifact not found or expired: ${args.artifact_id}`);
        return { artifact };
      }
      if (act === 'put') {
        return {
          artifact: putArtifact(db, {
            artifactId: args.artifact_id || null,
            roomId: args.room_id || null,
            project: args.project || null,
            name: args.name,
            content: args.content,
            mimeType: args.mime_type || 'text/markdown',
            author: args.author || 'collab-hub',
            tags: args.tags || [],
            ttlHours: args.ttl_hours ?? 72,
          }),
        };
      }
      if (act === 'delete') return deleteArtifact(db, args.artifact_id);
      if (act === 'prune') return pruneExpiredArtifacts(db);
      throw new Error(`Unsupported collab_artifacts action: ${act}`);
    }
    case 'collab_budget': {
      const act = args.action;
      if (act === 'list') return { policies: listBudgetPolicies(db) };
      if (act === 'evaluate') return evaluateBudget(db, { member: args.member || null, projectDir: args.project_dir || null });
      if (act === 'set') {
        return {
          policy: setBudgetPolicy(db, {
            policyId: args.policy_id || null,
            scopeType: args.scope_type || 'agent',
            scopeId: args.scope_id || '*',
            dailyTokenLimit: args.daily_token_limit ?? null,
            dailyCallLimit: args.daily_call_limit ?? null,
            softWarnPct: args.soft_warn_pct ?? 80,
            onExceed: args.on_exceed || 'warn',
            enabled: args.enabled !== false,
          }),
        };
      }
      if (act === 'delete') return deleteBudgetPolicy(db, args.policy_id);
      throw new Error(`Unsupported collab_budget action: ${act}`);
    }
    case 'collab_triggers': {
      const act = args.action;
      if (act === 'routine_save') return { routine: v6Core.saveRoutine(db, args) };
      if (act === 'routine_trigger') return v6Core.triggerRoutine(db, args);
      if (act === 'routine_list') return { routines: v6Core.listRoutines(db, { triggerMode: args.trigger_mode || null, limit: args.limit ?? 50 }) };
      if (act === 'war_room_create') return { war_room: v6Core.createWarRoom(db, args) };
      if (act === 'war_room_artifact') return v6Core.postWarRoomArtifact(db, args);
      if (act === 'war_room_list') return { war_rooms: v6Core.listWarRooms(db, { status: args.status || null, limit: args.limit ?? 50 }) };
      if (act === 'microapp_save') return { microapp: v6Core.saveMicroapp(db, args) };
      if (act === 'microapp_list') return { microapps: v6Core.listMicroapps(db, { limit: args.limit ?? 50 }) };
      if (act === 'list') return { triggers: listTriggers(db) };
      if (act === 'save') {
        return {
          trigger: saveTrigger(db, {
            triggerId: args.trigger_id || null,
            name: args.name,
            kind: args.kind || 'interval',
            action: args.trigger_action || args.operation,
            intervalSec: args.interval_sec ?? 900,
            eventMatch: args.event_match || null,
            enabled: args.enabled !== false,
          }),
        };
      }
      if (act === 'delete') return deleteTrigger(db, args.trigger_id);
      if (act === 'run') return runTriggerNow(db, args.trigger_id);
      throw new Error(`Unsupported collab_triggers action: ${act}`);
    }
    case 'collab_webhooks': {
      const act = args.action;
      if (act === 'list') return { webhooks: listWebhooks(db), formats: [...VALID_WEBHOOK_FORMATS] };
      if (act === 'save') {
        return {
          webhook: await saveWebhook(db, {
            webhookId: args.webhook_id || null,
            name: args.name,
            format: args.format || 'generic',
            url: args.url,
            secretEnv: args.secret_env || null,
            events: args.events || ['*'],
            enabled: args.enabled !== false,
          }),
        };
      }
      if (act === 'delete') return deleteWebhook(db, args.webhook_id);
      if (act === 'test') {
        return deliverWebhook(db, args.webhook_id, {
          event_type: 'webhook.test',
          actor: 'collab-hub',
          payload: { message: 'CollabHub v3.0 webhook test via MCP' },
        });
      }
      throw new Error(`Unsupported collab_webhooks action: ${act}`);
    }
    case 'collab_usage': {
      if (args.action === 'compress_context') {
        const target = args.payload !== undefined ? args.payload : (args.text ?? '');
        return compressContextPayload(target, {
          mode: args.mode || 'auto',
          maxChars: args.max_chars ?? 12000,
        });
      }
      if (args.action === 'audit') {
        return auditTokenEfficiency(db, { includeLocalScan: args.include_local_scan !== false });
      }
      if (args.action === 'traces') {
        return exportOtlpGenAiTraces(db, {
          batchId: args.batch_id || null,
          taskId: args.task_id || null,
          limit: args.limit ?? 50,
        });
      }
      if (args.action === 'cache_flamegraph') return v6Core.computePromptCacheFlamegraph(db);
      if (args.action === 'fleet_overview') return v6Core.getFleetOverview(db);
      if (args.action === 'protocols') return getProtocolConvergenceInfo(`http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`);
      const snap = getLiveAgentUsage(db, { includeLocalScan: args.include_local_scan !== false });
      return args.action === 'summary' ? { scanned_at: snap.scanned_at, totals: snap.totals, privacy_note: snap.privacy_note } : snap;
    }
    case 'collab_evolve': {
      const act = args.action;
      const trustedOperator = opts?.fromMcpProtocol === true
        ? `server:${String(opts.trustedSessionActor || 'mcp-operator').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 56) || 'mcp-operator'}`
        : (args.actor || 'operator');
      if (
        (act === 'compile_institution' || act === 'falsify_institution')
        && opts?.fromMcpProtocol === true
        && opts?.allowOperatorMutations !== true
      ) {
        throw Object.assign(
          new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_evolve.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
          { code: 'OPERATOR_AUTHORITY_REQUIRED' },
        );
      }
      if (act === 'compile_institution') return { institution: v6Core.compileJudgment(db, { ...args, actor: trustedOperator }) };
      if (act === 'list_institutions') return { institutions: v6Core.listInstitutions(db, { status: args.status || null, tier: args.tier || null, limit: args.limit ?? 50 }) };
      if (act === 'falsify_institution') return { institution: v6Core.falsifyInstitution(db, { ...args, actor: trustedOperator }) };
      if (act === 'audit_rule_rot') return v6Core.auditRuleRot(db, { maxFpRate: args.max_fp_rate ?? 0.25, staleDays: args.stale_days ?? 30 });
      if (act === 'list') return { items: listImprovementItems(db, { status: args.status || null, category: args.category || null, limit: args.limit ?? 50 }), summary: getEvolutionSummary(db) };
      if (act === 'record') {
        ensureKernelPacksBooted();
        const rec = callCapabilitySync('self-evolution:record-item', {
          db,
          source: args.source || 'manual',
          category: args.category || 'reliability',
          severity: args.severity || 'medium',
          project: args.project || '*',
          component: args.component || '*',
          title: args.title,
          evidenceSummary: args.evidence_summary || '',
          rootCause: args.root_cause || '',
          proposedFix: args.proposed_fix || '',
        });
        if (rec?.detached) {
          return { ok: false, detached: true, module: 'self-evolution', item: null };
        }
        return { item: rec };
      }
      if (act === 'analyze') return analyzeEvolutionOpportunities(db, { syncBeads: Boolean(args.sync_beads), projectDir: args.project_dir || WORKSPACE_ROOT });
      if (act === 'apply_tuning') return applyEvolutionTuning(db, { days: args.days ?? 30 });
      if (act === 'dispatch_upgrade') return dispatchUpgradeTask(db, { itemId: args.item_id, projectDir: args.project_dir || null, member: args.member || null, approvalId: args.approval_id || null });
      if (act === 'verify_upgrade') return verifyUpgradeTask(db, { itemId: args.item_id, preset: args.preset || 'auto', enqueue: args.enqueue !== false });
      if (act === 'resolve') return { item: resolveImprovementItem(db, { itemId: args.item_id, status: args.status || 'applied', note: args.note || '' }) };
      if (act === 'dogfood') {
        return runDogfoodAudit(db, {
          projectDir: args.project_dir || WORKSPACE_ROOT,
          baseUrl: args.base_url || null,
          spawnEphemeralServer: args.ephemeral === true || !args.base_url,
          recordItems: args.record_items !== false,
          includeArchHealth: Boolean(args.include_arch_health),
          authorFamily: args.author_family || 'gemini',
          reviewerFamily: args.reviewer_family || 'auto',
        });
      }
      throw new Error(`Unsupported collab_evolve action: ${act}`);
    }
    case 'collab_graph': {
      const act = args.action;
      if (act === 'scan_assets') {
        return scanProjectAssets(db, {
          projectDir: args.project_dir || null,
          project: args.project || null,
          maxFiles: args.max_files ?? 200,
        });
      }
      if (act === 'upsert_asset') {
        return {
          asset: upsertAsset(db, {
            project: args.project || '*',
            kind: args.kind,
            name: args.name,
            refPath: args.ref_path || '',
            parentAssetId: args.parent_asset_id || null,
            scopeStatus: args.scope_status || 'in_scope',
          }),
        };
      }
      if (act === 'link_assets') {
        return { edge: linkAssets(db, { fromAssetId: args.from_asset_id, toAssetId: args.to_asset_id, relation: args.relation || 'contains' }) };
      }
      if (act === 'list_assets') return listAssets(db, { project: args.project || null, kind: args.kind || null, limit: args.limit ?? 200 });
      if (act === 'rank_assets') {
        return rankAssetsPageRank(db, {
          project: args.project || null,
          focusAssets: args.focus_assets || args.focus_files || [],
          limit: args.limit ?? 50,
        });
      }
      if (act === 'blast_radius') {
        return computeBlastRadius(db, {
          project: args.project || null,
          targetAssets: args.target_assets || (args.asset_id ? [args.asset_id] : []),
          maxDepth: args.max_depth ?? 4,
        });
      }
      if (act === 'arch_health') {
        return analyzeArchitectureHealth(db, {
          projectDir: args.project_dir || null,
          project: args.project || null,
          maxFiles: args.max_files ?? 200,
          persistScan: args.persist_scan !== false,
        });
      }
      if (act === 'stuck_check') {
        return detectStuckPatterns(db, {
          windowMinutes: args.window_minutes ?? 120,
          project: args.project || null,
          batchId: args.batch_id || null,
          missionId: args.mission_id || null,
        });
      }
      if (act === 'upsert_node') {
        return {
          node: upsertExplorationNode(db, {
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
          }),
        };
      }
      if (act === 'link_nodes') {
        return { edge: linkExplorationNodes(db, { missionId: args.mission_id || null, fromNodeId: args.from_node_id, toNodeId: args.to_node_id, relation: args.relation || 'spawns' }) };
      }
      if (act === 'anchor') {
        return { anchor: anchorNodeToAsset(db, { missionId: args.mission_id || null, nodeId: args.node_id, assetId: args.asset_id, anchorRole: args.anchor_role || 'targets' }) };
      }
      if (act === 'claim_intent') {
        return { intent: claimIntent(db, { nodeId: args.node_id, ownerAgent: args.owner_agent, ttlMinutes: args.ttl_minutes ?? 30 }) };
      }
      if (act === 'complete_intent') {
        if (args.force !== undefined && typeof args.force !== 'boolean') {
          throw new Error('force must be a strict boolean');
        }
        return completeIntent(db, {
          nodeId: args.node_id,
          ownerAgent: args.owner_agent || null,
          status: args.status || 'completed',
          outcomeSummary: args.outcome_summary || '',
          yieldedNodes: args.yielded_nodes || [],
          receipt: args.receipt || null,
          force: args.force === true,
        });
      }
      if (act === 'graph') return getMissionGraph(db, { missionId: args.mission_id || null, project: args.project || null, limit: args.limit ?? 200 });
      if (act === 'coverage') return computeAssetCoverage(db, { project: args.project || null, missionId: args.mission_id || null });
      if (act === 'distill') {
        return {
          markdown: distillGraphContext(db, {
            missionId: args.mission_id || null,
            project: args.project || null,
            focusFiles: args.focus_files || args.focus_assets || [],
            maxChars: args.max_chars ?? 1800,
          }),
        };
      }
      throw new Error(`Unsupported collab_graph action: ${act}`);
    }
    case 'collab_evidence': {
      const act = args.action;
      if (act === 'record') {
        return {
          receipt: recordEvidenceReceipt(db, {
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
          }),
        };
      }
      if (act === 'list') {
        return {
          receipts: listEvidenceReceipts(db, {
            missionId: args.mission_id || null,
            project: args.project || null,
            nodeId: args.node_id || null,
            assetId: args.asset_id || null,
            taskId: args.task_id || null,
            limit: args.limit ?? 50,
          }),
        };
      }
      if (act === 'get') return { receipt: getEvidenceReceipt(db, args.receipt_id) };
      if (act === 'verify_finding') {
        return verifyFindingWithReceipt(db, {
          findingNodeId: args.finding_node_id,
          receiptId: args.receipt_id,
          actor: args.actor || 'collab-hub',
          note: args.note || '',
        });
      }
      if (act === 'quality_audit') {
        if (args.strict !== undefined && typeof args.strict !== 'boolean') throw new Error('strict must be a strict boolean');
        if (args.record_receipt !== undefined && typeof args.record_receipt !== 'boolean') throw new Error('record_receipt must be a strict boolean');
        return auditDeliverableQuality(db, {
          projectDir: args.project_dir || WORKSPACE_ROOT,
          files: args.files ?? null,
          project: args.project || null,
          maxFiles: args.limit ?? 160,
          strict: args.strict === true,
          recordReceipt: args.record_receipt === true,
          includeArchHealth: Boolean(args.include_arch_health),
          actor: args.actor || 'collab-hub',
          taskId: args.task_id || null,
        });
      }
      if (act === 'adversarial_brief') {
        return buildAdversarialReviewBrief({
          projectDir: args.project_dir || WORKSPACE_ROOT,
          summary: args.summary || '',
          files: args.files || [],
          authorFamily: args.author_family || 'gemini',
          reviewerFamily: args.reviewer_family || 'auto',
          strictScope: args.strict_scope || 'local-tool',
        });
      }
      if (act === 'scaffold_design_md') {
        if (args.write !== undefined && typeof args.write !== 'boolean') throw new Error('write must be a strict boolean');
        if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a strict boolean');
        return scaffoldDesignSystemMd({
          projectDir: args.project_dir || null,
          projectName: args.project || null,
          preset: args.preset || 'precision-obsidian',
          write: args.write === true,
          overwrite: args.overwrite === true,
          outputPath: args.output_path || 'DESIGN.md',
        });
      }
      if (act === 'scaffold_vibe_spec') {
        if (args.write !== undefined && typeof args.write !== 'boolean') throw new Error('write must be a strict boolean');
        if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a strict boolean');
        return scaffoldVibeSpecMd({
          projectDir: args.project_dir || null,
          projectName: args.project || null,
          goal: args.goal || args.summary || '',
          write: args.write === true,
          overwrite: args.overwrite === true,
          outputPath: args.output_path || 'SPEC.md',
        });
      }
      throw new Error(`Unsupported collab_evidence action: ${act}`);
    }
    case 'collab_approvals': {
      const act = args.action;
      const PRIVILEGED_APPROVAL_ACTIONS = new Set([
        'approve', 'reject', 'approve_and_resume', 'save_brake', 'delete_brake', 'reconcile_merge',
        'decide_escalation_cluster', 'toggle_fleet_pause', 'save_charter_rule', 'set_governance_tier', 'approval_bind',
      ]);
      if (PRIVILEGED_APPROVAL_ACTIONS.has(act) && opts?.fromMcpProtocol === true && opts?.allowOperatorMutations !== true) {
        throw Object.assign(
          new Error(`OPERATOR_AUTHORITY_REQUIRED: collab_approvals.${act} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`),
          { code: 'OPERATOR_AUTHORITY_REQUIRED' },
        );
      }
      const trustedDecider = opts?.fromMcpProtocol === true
        ? `server:${String(opts.trustedSessionActor || 'mcp-operator').replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 56) || 'mcp-operator'}`
        : (args.decided_by || args.actor || 'operator');
      if (act === 'governance_overview') return v6Core.getGovernanceOverview(db, { riskLevel: args.risk_level || 'low' });
      if (act === 'worthiness_check') return v6Core.evaluateProblemWorthiness(args);
      if (act === 'taint_check') return v6Core.tagDataTaint(args);
      if (act === 'escalation_clusters') return v6Core.listEscalationClusters(db, { status: args.status || 'open', severity: args.severity || null, limit: args.limit ?? 50 });
      if (act === 'ingest_escalation') return v6Core.ingestEscalation(db, args);
      if (act === 'decide_escalation_cluster') return v6Core.decideEscalationCluster(db, { ...args, decided_by: trustedDecider });
      if (act === 'toggle_fleet_pause') return v6Core.toggleFleetPause(db, { ...args, actor: trustedDecider });
      if (act === 'set_governance_tier') return v6Core.setGovernanceTierOverride(db, { ...args, actor: trustedDecider });
      if (act === 'save_charter_rule') return { rule: v6Core.saveCharterRule(db, { ...args, actor: trustedDecider }) };
      if (act === 'approval_bind') {
        if (args.mode === 'verify' || args.binding) {
          return v6Core.verifyRevisionApprovalBinding(args.binding, {
            db,
            currentPlanRevisionSha: args.current_plan_revision_sha ?? args.currentPlanRevisionSha ?? '',
            approverActor: trustedDecider,
            expectedActionType: args.expected_action_type ?? args.expectedActionType ?? null,
            expectedPayload: args.expected_payload ?? args.expectedPayload,
            consume: Boolean(args.consume),
          });
        }
        return v6Core.computeRevisionApprovalBinding(db, args);
      }
      if (act === 'save_brake') {
        return {
          brake: saveExecutionBrake(db, {
            brakeId: args.brake_id || null,
            name: args.name,
            kind: args.kind,
            scopeProject: args.scope_project || '*',
            targetPattern: args.target_pattern || '*',
            actionTypes: args.action_types || ['*'],
            riskLevel: args.risk_level || 'high',
            threshold: args.threshold ?? null,
            effect: args.effect || null,
            reason: args.reason || '',
            enabled: args.enabled !== false,
          }),
        };
      }
      if (act === 'list_brakes') return { brakes: listExecutionBrakes(db, { enabledOnly: Boolean(args.enabled_only), project: args.project || null }) };
      if (act === 'delete_brake') return deleteExecutionBrake(db, args.brake_id);
      if (act === 'evaluate') {
        return evaluateExecutionGates(db, {
          actionType: args.action_type || 'task_dispatch',
          member: args.member || '',
          role: args.role || '',
          projectDir: args.project_dir || '',
          title: args.title || '',
          prompt: args.prompt || '',
          batchId: args.batch_id || null,
          reservePaths: args.reserve_paths || [],
          approvalId: args.approval_id || null,
        });
      }
      if (act === 'request') {
        return {
          approval: createApprovalRequest(db, {
            actionType: args.action_type || 'task_dispatch',
            riskLevel: args.risk_level || 'high',
            actor: args.actor || 'collab-hub',
            member: args.member || null,
            projectDir: args.project_dir || '',
            batchId: args.batch_id || null,
            summary: args.summary,
            payloadSha256: args.payload_sha256 || '',
            payloadPreview: args.payload_preview || {},
            matchedBrakeId: args.matched_brake_id || null,
            ttlMinutes: args.ttl_minutes ?? 60,
          }),
        };
      }
      if (act === 'list') {
        return {
          ...listApprovalRequests(db, { status: args.status || null, limit: args.limit ?? 50, skipExpire: true }),
          brakes: listExecutionBrakes(db, { enabledOnly: false }),
        };
      }
      if (act === 'approve') {
        return { approval: decideApprovalRequest(db, { approvalId: args.approval_id, decision: 'approve', decidedBy: trustedDecider, note: args.note || '' }) };
      }
      if (act === 'reject') {
        return { approval: decideApprovalRequest(db, { approvalId: args.approval_id, decision: 'reject', decidedBy: trustedDecider, note: args.note || '' }) };
      }
      if (act === 'approve_and_resume') {
        return approveAndResumeWithRuntime(db, {
          approvalId: args.approval_id,
          decidedBy: trustedDecider,
          note: args.note || '',
          allowAlreadyApproved: Boolean(args.allow_already_approved),
        });
      }
      if (act === 'expire') return expireStaleApprovals(db);
      if (act === 'reconcile_merge') {
        if (args.cleanup !== undefined && typeof args.cleanup !== 'boolean') {
          throw new Error('cleanup must be a strict boolean');
        }
        return reconcileWorktreeMerge(db, {
          taskId: args.task_id,
          approvalId: args.approval_id || null,
          cleanup: args.cleanup === true,
        });
      }
      throw new Error(`Unsupported collab_approvals action: ${act}`);
    }
    default:
      throw new Error(`Unknown collab-hub tool: ${name}`);
  }
}

const SUPPORTED_MCP_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const GATE_ERROR_CODES = new Set([
  'APPROVAL_REQUIRED', 'EXECUTION_BRAKE_DENIED', 'SCOPE_DENIED', 'OUT_OF_SCOPE',
  'FANOUT_BRAKE_DENIED', 'RETRY_BRAKE_DENIED', 'STUCK_BRAKE_DENIED', 'RISK_GATE_DENIED',
  'OPERATOR_AUTHORITY_REQUIRED', 'TOOL_NOT_ALLOWED_IN_PROFILE',
]);

function inferDesktopMemberFromClientName(clientName) {
  const s = String(clientName || '').toLowerCase();
  if (/antigravity|agy|gemini/.test(s)) return 'agy';
  if (/codex/.test(s)) return 'codex';
  if (/claude/.test(s)) return 'claude';
  return null;
}

/**
 * Shared protocol-agnostic JSON-RPC 2.0 MCP message dispatcher (used by both stdio and Streamable HTTP `/mcp`).
 */
export async function handleMcpJsonRpcMessage(db, msg, {
  profile = 'full',
  allowlist = null,
  transport = 'stdio',
  signal = null,
  sessionState = {},
  activeControllers = null,
  allowOperatorMutations = false,
  operatorPrincipal = null,
} = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params } = msg;
  const cancelledIds = sessionState.cancelledIds || (sessionState.cancelledIds = new Set());

  if (!hasId) {
    if (method === 'notifications/cancelled' && params?.requestId !== undefined) {
      const key = String(params.requestId);
      cancelledIds.add(key);
      const ctrl = activeControllers?.get(key);
      if (ctrl) {
        try { ctrl.abort(params.reason || 'client_cancelled'); } catch {}
      }
      if (cancelledIds.size > 200) {
        const oldest = cancelledIds.values().next().value;
        if (oldest !== undefined) cancelledIds.delete(oldest);
      }
    }
    return null;
  }

  try {
    if (method === 'initialize') {
      const reqVer = params?.protocolVersion;
      const negotiated = SUPPORTED_MCP_VERSIONS.includes(reqVer) ? reqVer : '2025-06-18';
      sessionState.detectedClientName = String(params?.clientInfo?.name || '');
      sessionState.detectedClientVersion = String(params?.clientInfo?.version || '');
      sessionState.detectedHostMember = inferDesktopMemberFromClientName(sessionState.detectedClientName);
      if (!db?.__collabHubSnapshot) {
        if (sessionState.detectedHostMember) {
          try { touchPassiveDesktopHeartbeat(db, sessionState.detectedHostMember, sessionState.detectedClientName); } catch {}
        }
        recordMcpClientActivity(db, {
          clientId: sessionState.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
          clientName: sessionState.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
          clientVersion: sessionState.detectedClientVersion,
          transport,
          profile,
        });
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { name: 'collab-hub', version: APP_VERSION },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: getToolsForProfile(profile, allowlist) } };
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: MCP_APP_RESOURCES } };
    }
    if (method === 'resources/read') {
      const uri = params?.uri;
      let html = null;
      if (uri === COCKPIT_RESOURCE_URI) html = buildCockpitAppHtml();
      else if (uri === CHAT_STRIP_RESOURCE_URI) html = buildChatStripAppHtml();
      if (!html) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          }],
        },
      };
    }
    if (method === 'tools/call') {
      const reqKey = String(id);
      const ac = new AbortController();
      activeControllers?.set(reqKey, ac);
      const onOuterAbort = () => {
        try { ac.abort('outer_signal_aborted'); } catch {}
      };
      signal?.addEventListener?.('abort', onOuterAbort, { once: true });
      const rawCallArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const proxiedLocalArgs = (
        params?.name === 'collab_mcp_call_tool'
        && rawCallArgs.server_id === 'collab-hub'
        && rawCallArgs.arguments
        && typeof rawCallArgs.arguments === 'object'
      ) ? rawCallArgs.arguments : null;
      const bytesIn = Buffer.byteLength(JSON.stringify(rawCallArgs), 'utf8');
      const suppressWriteTelemetry = rawCallArgs.persist_scan === false
        || proxiedLocalArgs?.persist_scan === false
        || Boolean(db?.__collabHubSnapshot);
      try {
        if (cancelledIds.delete(reqKey)) return null;
        if (!suppressWriteTelemetry && sessionState.detectedHostMember) {
          try { touchPassiveDesktopHeartbeat(db, sessionState.detectedHostMember, sessionState.detectedClientName); } catch {}
        }
        const effectiveSignal = signal?.aborted ? signal : ac.signal;
        const allowedToolNames = new Set(getToolsForProfile(profile, allowlist).map((t) => t.name));
        const requestedTool = String(params?.name || '');
        if (!allowedToolNames.has(requestedTool)) {
          throw Object.assign(
            new Error(`TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${requestedTool}" is disabled for profile="${profile}"`),
            { code: 'TOOL_NOT_ALLOWED_IN_PROFILE' },
          );
        }
        const operatorAuthorized = allowOperatorMutations === true;
        const rawPrincipal = operatorPrincipal
          || process.env.COLLAB_HUB_MCP_OPERATOR_PRINCIPAL
          || (() => { try { return os.userInfo().username; } catch { return ''; } })()
          || 'local-operator';
        const cleanPrincipal = String(rawPrincipal).replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, 48) || 'local-operator';
        const trustedActor = `${transport}:${cleanPrincipal}`;
        const result = await handleToolCall(db, params?.name, params?.arguments || {}, {
          signal: effectiveSignal,
          fromMcpProtocol: true,
          profile,
          allowlist,
          allowOperatorMutations: operatorAuthorized,
          trustedSessionActor: trustedActor,
        });
        if (ac.signal.aborted || cancelledIds.delete(reqKey)) return null;
        const compactJson = process.env.COLLAB_HUB_MCP_PRETTY !== '1';
        const wantToon = params?.arguments?._format === 'toon' || process.env.COLLAB_HUB_MCP_FORMAT === 'toon';
        const textContent = params?.name === 'collab_cockpit'
          ? `${formatCyberHudCard(result)}\n\nTip: Interactive 60fps MCP App Cockpit attached (${COCKPIT_RESOURCE_URI}).`
          : (wantToon ? encodeToon(result) : (compactJson ? JSON.stringify(result) : JSON.stringify(result, null, 2)));
        const bytesOut = Buffer.byteLength(textContent, 'utf8');
        if (!suppressWriteTelemetry) {
          recordMcpClientActivity(db, {
            clientId: sessionState.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
            clientName: sessionState.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
            clientVersion: sessionState.detectedClientVersion || '',
            transport,
            profile,
            toolName: params?.name,
            bytesIn,
            bytesOut,
            isError: false,
          });
          try {
            const isVerifiedMerge = (
              (params?.name === 'collab_worktree_merge' && result?.merged === true)
              || (params?.name === 'collab_merge_queue' && params?.arguments?.action === 'process' && Array.isArray(result?.merged) && result.merged.length > 0)
            );
            ensureKernelPacksBooted();
            callCapabilitySync('perf-optimizer:token-roi', {
              db,
              action: 'record_turn',
              lane: sessionState.detectedHostMember || transport || 'mcp',
              pack_id: 'mcp-gateway',
              tool_name: params?.name || 'unknown',
              tool_failed: false,
              input_tokens: Math.ceil(bytesIn / 4),
              cached_tokens: 0,
              output_tokens: Math.ceil(bytesOut / 4),
              cost_usd: Number((((bytesIn + bytesOut) / 4) * 0.000003).toFixed(6)),
              verified_merged: isVerifiedMerge,
            }, { fallback: null });
          } catch (roiErr) { void roiErr; }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: textContent }],
            structuredContent: result,
          },
        };
      } catch (toolErr) {
        if (ac.signal.aborted || cancelledIds.delete(reqKey)) return null;
        const errMsg = String(toolErr.message || toolErr);
        const isGateInterrupt = toolErr?.code === 'APPROVAL_REQUIRED'
          || Boolean(toolErr?.gate)
          || GATE_ERROR_CODES.has(toolErr?.code);
        if (!suppressWriteTelemetry && params?.name && params.name !== 'collab_evolve' && !GATE_ERROR_CODES.has(toolErr?.code)) {
          try {
            ensureKernelPacksBooted();
            callCapabilitySync('self-evolution:record-item', {
              db,
              source: 'mcp_tool_error',
              category: 'tool_ux',
              severity: 'medium',
              component: String(params.name).slice(0, 64),
              title: `MCP tool ${params.name} failed`,
              evidenceSummary: errMsg.slice(0, 220),
              proposedFix: `Check prerequisites and schema arguments before calling ${params.name}.`,
            }, { fallback: null });
          } catch (recErr) { void recErr; }
        }
        const sessionError = (rawCallArgs.session_action !== undefined || toolErr.code === 'INVALID_TURN_CONTEXT') && ['collab_dispatch', 'collab_agent_list'].includes(params?.name);
        const structuredErr = isGateInterrupt || sessionError
          ? {
            ok: false,
            code: toolErr.code || (sessionError ? 'SESSION_INPUT_ERROR' : 'EXECUTION_BRAKE_DENIED'),
            error: errMsg,
            approval: toolErr.approval || null,
            ...(sessionError && toolErr.request_id && { request_id: toolErr.request_id }),
            ...(sessionError && toolErr.session && { session: toolErr.session }),
            gate: toolErr.gate || null,
          }
          : null;
        const errText = structuredErr ? JSON.stringify(structuredErr, null, 2) : errMsg;
        const errBytesOut = Buffer.byteLength(errText, 'utf8');
        if (!suppressWriteTelemetry) {
          recordMcpClientActivity(db, {
            clientId: sessionState.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
            clientName: sessionState.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
            clientVersion: sessionState.detectedClientVersion || '',
            transport,
            profile,
            toolName: params?.name || 'unknown',
            bytesIn,
            bytesOut: errBytesOut,
            isError: true,
          });
          try {
            ensureKernelPacksBooted();
            callCapabilitySync('perf-optimizer:token-roi', {
              db,
              action: 'record_turn',
              lane: sessionState.detectedHostMember || transport || 'mcp',
              pack_id: 'mcp-gateway',
              tool_name: params?.name || 'unknown',
              tool_failed: true,
              input_tokens: Math.ceil(bytesIn / 4),
              cached_tokens: 0,
              output_tokens: Math.ceil(errBytesOut / 4),
              cost_usd: Number((((bytesIn + errBytesOut) / 4) * 0.000003).toFixed(6)),
              verified_merged: false,
            }, { fallback: null });
          } catch (roiErr) { void roiErr; }
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errText }],
            ...(structuredErr ? { structuredContent: structuredErr } : {}),
          },
        };
      } finally {
        signal?.removeEventListener?.('abort', onOuterAbort);
        activeControllers?.delete(reqKey);
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: String(err.message || err) } };
  }
}

export function startMcpStdioServer({ profile = null, allowlist = null, allowOperatorMutations = false, operatorPrincipal = null } = {}) {
  const argv = process.argv.slice(2);
  let resolvedProfile = profile;
  let resolvedAllow = allowlist;
  let resolvedAllowOperator = Boolean(allowOperatorMutations || process.env.COLLAB_HUB_MCP_OPERATOR === '1');
  let resolvedPrincipal = operatorPrincipal;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile') {
      resolvedProfile = i + 1 < argv.length ? argv[++i] : '';
    } else if (arg.startsWith('--profile=')) {
      resolvedProfile = arg.slice('--profile='.length);
    } else if (arg === '--tools' && i + 1 < argv.length) {
      resolvedAllow = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--tools=')) {
      resolvedAllow = arg.slice('--tools='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--allow-operator-mutations') {
      resolvedAllowOperator = true;
    } else if (arg === '--operator-principal' && i + 1 < argv.length) {
      resolvedPrincipal = argv[++i];
    } else if (arg.startsWith('--operator-principal=')) {
      resolvedPrincipal = arg.slice('--operator-principal='.length);
    }
  }
  const envTools = process.env.COLLAB_HUB_MCP_TOOLS !== undefined
    ? process.env.COLLAB_HUB_MCP_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const effectiveScope = resolveEffectiveMcpScope({
    serverMaxProfile: process.env.COLLAB_HUB_MCP_PROFILE,
    reqProfile: resolvedProfile,
    serverAllowlist: envTools,
    reqAllowlist: resolvedAllow,
  });
  resolvedProfile = effectiveScope.profile;
  resolvedAllow = effectiveScope.allowlist;

  ensureRuntimeDirs();
  const db = openHubDb();
  const sessionState = { detectedHostMember: null, detectedClientName: '', cancelledIds: new Set() };
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const activeControllers = new Map();

  const shutdown = () => {
    for (const ac of activeControllers.values()) {
      try { ac.abort('server_shutdown'); } catch {}
    }
    activeControllers.clear();
    try { db.close(); } catch {}
  };
  rl.on('close', shutdown);
  process.on('SIGINT', () => { shutdown(); process.exit(0); });
  process.on('SIGTERM', () => { shutdown(); process.exit(0); });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const resp = await handleMcpJsonRpcMessage(db, msg, {
      profile: resolvedProfile,
      allowlist: resolvedAllow,
      sessionState,
      activeControllers,
      allowOperatorMutations: resolvedAllowOperator,
      operatorPrincipal: resolvedPrincipal,
    });
    if (resp !== null && resp !== undefined) send(resp);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startMcpStdioServer();
}
