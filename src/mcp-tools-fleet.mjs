import { MAIL_BASE_URL, DASHBOARD_HOST, DASHBOARD_PORT, normalizeRole } from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, setMemberCooldown } from './db.mjs';
import { planDispatch, probeAllMembers } from './prober.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { decomposeFirstPrinciplesSquad, selectAdversarialReviewer, buildFirstPrinciplesBrief, planWorkOrder } from './router.mjs';
import { getToolkitStatus } from './toolkit.mjs';

export const fleetTools = {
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
