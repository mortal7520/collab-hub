import {
  APP_VERSION,
  MAIL_BASE_URL,
  DASHBOARD_HOST,
  DASHBOARD_PORT,
  WORKSPACE_ROOT,
  normalizeRole,
} from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, parseTaskRow, setMemberCooldown } from './db.mjs';
import { listArtifacts } from './artifacts.mjs';
import { listApprovalRequests } from './approval-gates.mjs';
import { evaluateBudget } from './budget.mjs';
import { listConsensusRounds } from './consensus.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import {
  dispatchBackgroundTask,
  getTaskLogs,
  pollBackgroundTask,
  pollBatchTasks,
  reconcileTask,
  recordNativeHandoff,
} from './executors.mjs';
import { listWorkspaceProjects } from './doctor.mjs';
import { buildGlanceState } from './hud.mjs';
import { buildMcpHubSnapshot, getMcpHubSummary } from './mcp-hub.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { planDispatch, probeAllMembers } from './prober.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { decomposeFirstPrinciplesSquad, selectAdversarialReviewer, buildFirstPrinciplesBrief, planWorkOrder } from './router.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { buildSkillsRulesSnapshot } from './skills-hub.mjs';
import { getToolkitStatus } from './toolkit.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { listTriggers } from './triggers.mjs';
import { listWebhooks } from './webhooks.mjs';
import { listCollabRooms } from './workspace-room.mjs';
import { listWorktrees } from './worktree.mjs';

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

export const coordinationTools = {
  collab_cockpit_state(db, args) {
    return buildCockpitSnapshot(db, { tab: args.tab || 'radar', projectDir: args.project_dir || WORKSPACE_ROOT });
  },

  collab_cockpit(...args) { return coordinationTools.collab_cockpit_state(...args); },

  async collab_roster(db, args, opts, signal) {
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
  },

  collab_plan(db, args) {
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
  },

  collab_agent_register(db, args) {
    return registerAgent(db, {
      agentId: args.agent_id,
      name: args.name,
      driver: args.driver,
      roles: args.roles || ['researcher', 'reviewer'],
      capabilities: args.capabilities || [],
      config: args.config || {},
      enabled: args.enabled ?? true,
    });
  },

  async collab_agent_list(db, args) {
    if (args.session_action !== undefined) {
      const { runSessionClient } = await import('./session-client.mjs');
      return runSessionClient(db, { action: args.session_action, provider: args.provider, project_dir: args.project_dir,
        session_id: args.session_id, request_id: args.request_id, runtime: args.runtime, surface: args.surface }, 'query');
    }
    return { agents: listAgents(db, { includeDisabled: Boolean(args.include_disabled) }) };
  },

  collab_agent_remove(db, args) {
    return removeAgent(db, args.agent_id);
  },

  async collab_dispatch(db, args) {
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
  },

  collab_poll(db, args) {
    return pollBackgroundTask(db, args.task_id, { waitSec: args.wait_sec ?? 15 });
  },

  collab_poll_batch(db, args) {
    return pollBatchTasks(db, { batchId: args.batch_id, waitSec: args.wait_sec ?? 15 });
  },

  collab_task_reconcile(db, args) {
    return reconcileTask(db, {
      taskId: args.task_id,
      externalId: args.external_id || null,
      sessionId: args.session_id || null,
      state: args.state || null,
      resultText: args.result_text || null,
      note: args.note || null,
    });
  },

  collab_record_handoff(db, args) {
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
  },

  collab_tasks(db, args) {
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
  },

  collab_cooldown(db, args) {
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
  },
};
