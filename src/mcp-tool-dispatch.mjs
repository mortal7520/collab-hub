import { buildCockpitSnapshot } from './cockpit-snapshot.mjs';
import { APP_ROOT, DASHBOARD_HOST, DASHBOARD_PORT, MAIL_BASE_URL, WORKSPACE_ROOT, assertStrictBoolean, normalizeRole } from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, parseTaskRow, setMemberCooldown } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, runSystemDoctor } from './doctor.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, pollBatchTasks, reconcileTask, recordNativeHandoff } from './executors.mjs';
import { callCapability, ensureKernelPacksBooted, ensureKernelPacksInitialized } from './kernel/index.mjs';
import { clampInt, makeError } from './kernel/util.mjs';
import { postMailUpdate, releaseMailPaths, reserveMailPaths } from './mail-sync.mjs';
import { getToolsForProfile } from './mcp-catalog.mjs';
import {
  buildMcpHubSnapshot, callMcpServerTool, findMcpTools, generateClientSnippet, importDiscoveredMcpServers,
  probeMcpServer, registerMcpServer, removeMcpServer, syncMcpToClient,
} from './mcp-hub.mjs';
import { assertOptionalBool, dispatchAction, isMutatingToolCall, resolveToolAuthor, wireArgs } from './mcp-tool-policy.mjs';
import { collaborationTools } from './mcp-tools-collaboration.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { runPlaybook } from './playbooks.mjs';
import { planDispatch, probeAllMembers } from './prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { buildFirstPrinciplesBrief, decomposeFirstPrinciplesSquad, planWorkOrder, selectAdversarialReviewer } from './router.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from './self-improve.mjs';
import { isIndependentHandoff, runSessionClient } from './session-client.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import { convertDocToMd, getToolkitStatus, packRepoRepomix, runBeads, searchAstGrep, searchSessionsCass } from './toolkit.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { cleanupWorktree, createWorktree, listWorktrees, mergeWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';

const SAFE_PACK_CAPS = new Set([
  'review-lens:slice-diff', 'semantic-merge:three-way', 'semantic-merge:duplicate-sig-check',
  'ifc-sandbox:evaluate-rule-of-two', 'mutation-gate:audit-oracle', 'mutation-gate:generate-mutants',
  'doctor-dst:run-sim', 'audit-ledger:verify',
]);

const arrOr = (v, fb) => (Array.isArray(v) ? v : fb);
const confirmedSync = (a, fn) => { assertStrictBoolean(a.confirmed); return fn(a.confirmed === true); };
const pickKeys = (obj, keys) => Object.fromEntries(keys.split(' ').map((k) => [k, obj[k]]));

// Shared snake_case wire adapters reused by both MCP tools and Dashboard HTTP routes.
export const wireOps = {
  registerAgent: (db, a) => registerAgent(db, wireArgs(a, { raw: 'agent_id name driver', or: { roles: ['researcher', 'reviewer'], capabilities: [], config: {} }, def: { enabled: true } })),
  saveLesson: (db, a) => saveIncidentLesson(db, wireArgs(a, { raw: 'pattern guardrail', or: { project: '*', member: '*', role: '*', error_code: '' }, notFalse: 'active', extra: { autoLearned: false } })),
  selfHeal: (db, a, extra = {}) => { assertOptionalBool(a.apply, 'apply', ' (true or false)'); return applySelfHeal(db, { apply: a.apply === true, recordLessons: a.record_lessons !== false, ...extra }); },
  saveRecipe: (db, a, defRole) => saveRecipe(db, wireArgs(a, { raw: 'recipe_id title prompt', or: { role: defRole }, def: { tags: '' } })),
  writeMemory: (db, a, { author, memoryDir } = {}) => writeMemoryNote(db, wireArgs(a, { raw: 'project slug title content', or: { tags: [], trust_tier: 'observed', supersedes_slug: null }, extra: { author, ...(memoryDir ? { memoryDir } : {}) } })),
  searchMemory: (db, a, defLimit) => searchMemoryNotes(db, wireArgs(a, { raw: 'query project', or: { min_trust_tier: null }, bool: 'include_superseded', extra: defLimit ? { limit: a.limit || defLimit } : null })),
  listMemory: (db, a, defLimit) => listMemoryNotes(db, wireArgs(a, { raw: 'project', or: { limit: defLimit, min_trust_tier: null }, bool: 'include_superseded' })),
  astSearch: (a, extra = {}) => searchAstGrep(wireArgs(a, { raw: 'project_dir pattern', or: { lang: null, max_matches: extra.maxMatches || 40 }, extra })),
  repoPack: (a, extra = {}) => packRepoRepomix(wireArgs(a, { raw: 'project_dir', or: { include: null, ignore: null, style: 'markdown' }, extra: { compress: extra.compress ?? (a.compress ?? true), maxChars: extra.maxChars || a.max_chars || 48000, ...extra } })),
  doc2md: (a, extra = {}) => convertDocToMd({ filePath: a.file_path, maxChars: extra.maxChars || a.max_chars || 32000, ...extra }),
  beads: (a, extra = {}) => runBeads(wireArgs(a, { raw: 'project_dir action', or: { title: null, description: null, issue_id: null, status: null }, def: { priority: null }, extra })),
  mcpSync: (db, a, clientSpecs) => confirmedSync(a, (confirmed) => syncMcpToClient(db, { clientId: a.client_id, serverIds: arrOr(a.server_ids, null), confirmed, ...(clientSpecs ? { clientSpecs } : {}) })),
  mcpCall: (db, a, clientSpecs) => callMcpServerTool(db, { serverId: a.server_id, toolName: a.tool_name, toolArgs: a.arguments || a.tool_args || {}, timeoutMs: Number(a.timeout_ms) || 15000, ...(clientSpecs ? { clientSpecs } : {}) }),
  syncSkill: (db, a, skillAdapters) => confirmedSync(a, (confirmed) => syncSkillAcrossClients(db, { skillName: a.skill_name, sourceClient: a.source_client, targetClients: arrOr(a.target_clients, []), confirmed, ...(skillAdapters ? { skillAdapters } : {}) })),
  syncRule: (db, a, ws) => confirmedSync(a, (confirmed) => syncRuleAcrossTargets(db, { projectDir: a.project_dir || ws || WORKSPACE_ROOT, sourceRuleId: a.source_rule_id || 'agents-md', targetRuleIds: arrOr(a.target_rule_ids, []), confirmed, ...(ws ? { workspaceRoot: ws } : {}) })),
  withMailRelease: async (db, taskId, run, withResult = false) => {
    const wt = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(taskId);
    const out = run();
    const rel = wt ? await releaseMailPaths({ projectDir: wt.repo_dir, member: wt.member }).catch(() => ({ synced: false })) : { synced: false };
    return withResult ? { ...out, mail_release: rel } : out;
  },
  runPlaybook: (db, a, deps, extra = {}) => runPlaybook(db, wireArgs(a, { raw: 'playbook project_dir', or: { goal: '', members: null, include: null, ast_pattern: null, ast_lang: null, doc_path: null, session_query: null }, extra }), deps),
  runWorkflow: (db, a, deps, { defName, waitSec }) => runDagWorkflow(db, wireArgs(a, { raw: 'project_dir', or: { name: defName, batch_id: null, steps: [] }, notFalse: 'save_report_to_memory', extra: { waitSec } }), deps),
  resumeWorkflow: (db, a, deps, waitSec) => resumeDagWorkflow(db, { batchId: a.batch_id, waitSec, saveReportToMemory: a.save_report_to_memory !== false }, deps),
  reviewWorktree: (db, a, defMax) => reviewWorktree(db, { taskId: a.task_id, maxDiffChars: a.max_diff_chars || defMax }),
  verifyWorktree: (db, a) => verifyWorktree(db, { taskId: a.task_id, preset: a.preset || 'auto', timeoutSec: a.timeout_sec || 90 }),
  cleanupWorktree: (db, a) => cleanupWorktree(db, wireArgs(a, { raw: 'task_id', bool: 'force delete_branch' })),
  removeAgent, toggleIncidentLesson, listIncidentLessons, diagnoseSystem, listRecipes, deleteRecipe,
  searchSessionsCass, buildMcpHubSnapshot, registerMcpServer, removeMcpServer, importDiscoveredMcpServers,
  probeMcpServer, generateClientSnippet, findMcpTools, buildSkillsRulesSnapshot, recommendSkillsAndGuides,
  mergeWorktree, createWorktree, buildBatchMarkdownReport, discoverLocalAgents, createHotBackup,
};

const cockpitState = (db, a) => buildCockpitSnapshot(db, { tab: a.tab || 'radar', projectDir: a.project_dir || WORKSPACE_ROOT });

const coreTools = {
  collab_cockpit_state: cockpitState,
  collab_cockpit: cockpitState,
  async collab_roster(db, a, _opts, signal) {
    const probed = await probeAllMembers(db, { desktopObservations: a.desktop_observations, signal });
    signal?.throwIfAborted?.();
    const rawAgents = listAgents(db, { includeDisabled: true }), rawToolkit = getToolkitStatus(), full = a.detail === 'full';
    const agents = full ? rawAgents : rawAgents.map(({ id, name, driver, enabled, builtin, roles, capabilities }) => (
      builtin ? { id, name, driver, enabled, builtin: true, roles_count: (roles || []).length } : { id, name, driver, enabled, builtin: false, roles, capabilities }
    ));
    let toolkit = rawToolkit;
    if (!full) {
      const entries = Object.entries(rawToolkit || {}).filter(([k, v]) => k !== 'provenance' && v && typeof v === 'object' && 'installed' in v);
      const installed = entries.filter(([, v]) => v.installed).map(([k]) => k);
      toolkit = { ok_count: installed.length, total_count: entries.length, installed, missing: entries.filter(([, v]) => !v.installed).map(([k]) => k) };
    }
    return { ...probed, detail: full ? 'full' : 'compact', ...(full ? {} : { hint: 'Pass detail="full" for CLI paths, toolkit provenance, and full built-in capability arrays.' }), agents, toolkit, dashboard_url: `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`, mail_ui_url: `${MAIL_BASE_URL}/mail` };
  },
  collab_plan(db, a) {
    const plan = planDispatch(db, wireArgs(a, {
      raw: 'prefer exclude', or: { prompt: '', task_category: null, complexity: null, strategy: 'balanced', project_dir: null },
      bool: 'require_local_files require_linux require_background_auto', extra: { role: normalizeRole(a.role) },
    }));
    if (a.adversarial_against) {
      plan.adversarial_reviewer = selectAdversarialReviewer(plan.candidates, { authorMember: a.adversarial_against });
      plan.first_principles_brief = buildFirstPrinciplesBrief({ goal: a.prompt || '', role: 'reviewer', category: plan.task_classification?.category || 'security_audit', adversarialAgainst: a.adversarial_against });
    }
    if (a.decompose_squad) plan.squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: a.prompt || '' });
    if (a.work_order) plan.work_order = planWorkOrder(getMemberStatuses(db), { goal: a.prompt || '', projectDir: a.project_dir || null, strategy: a.strategy || 'balanced' });
    return plan;
  },
  collab_agent_register: wireOps.registerAgent,
  collab_agent_list: (db, a) => (
    a.session_action !== undefined
      ? runSessionClient(db, { action: a.session_action, ...pickKeys(a, 'provider project_dir session_id request_id runtime surface') }, 'query')
      : { agents: listAgents(db, { includeDisabled: Boolean(a.include_disabled) }) }
  ),
  collab_agent_remove: (db, a) => removeAgent(db, a.agent_id),
  collab_cooldown: (db, a) => dispatchAction('collab_cooldown', a.action, {
    status: () => ({ members: getMemberStatuses(db) }),
    set: () => { if (!a.member) throw new Error('member is required for set'); return setMemberCooldown(db, a.member, a.seconds || 1800, a.reason || 'Manual cooldown', a.channel || null); },
    clear: () => { if (!a.member) throw new Error('member is required for clear'); return clearMemberCooldown(db, a.member); },
  }),
  async collab_dispatch(db, a) {
    if (isIndependentHandoff(a)) return runSessionClient(db, { ...a, action: 'handoff', provider: a.member }, 'dispatch');
    if (a.return_to !== undefined) throw makeError('INVALID_SESSION_ACTION', 'return_to requires an independent handoff');
    if (a.turn_context !== undefined && !['create', 'resume'].includes(a.session_action)) {
      throw makeError('INVALID_TURN_CONTEXT', 'Turn context requires session_action create or resume');
    }
    if (a.session_action !== undefined) {
      return runSessionClient(db, {
        action: a.session_action, provider: a.member, intent: a.intent || 'review',
        ...pickKeys(a, 'project_dir session_id prompt turn_context review_packet runtime surface request_id approval_id task_id'),
      }, a.session_action === 'returns' ? 'query' : 'dispatch');
    }
    return dispatchBackgroundTask(db, wireArgs(a, {
      raw: 'task_id batch_id parent_task_id member project_dir title prompt worktree_path branch_name',
      or: { depends_on: [], approval_id: null, intent_id: null, mission_id: null, reserve_paths: [], mail_message_id: null, wait_sec: 0 },
      bool: 'auto_inject_context auto_fallback inject_graph_context allow_lease_conflict',
      notFalse: 'inject_guardrails', extra: { role: normalizeRole(a.role || 'researcher') },
    }));
  },
  collab_poll: (db, a) => pollBackgroundTask(db, a.task_id, { waitSec: a.wait_sec ?? 15 }),
  collab_poll_batch: (db, a) => pollBatchTasks(db, { batchId: a.batch_id, waitSec: a.wait_sec ?? 15 }),
  collab_task_reconcile: (db, a) => reconcileTask(db, wireArgs(a, {
    raw: 'task_id', or: { external_id: null, session_id: null, state: null, result_text: null, note: null },
  })),
  collab_record_handoff: (db, a) => recordNativeHandoff(db, wireArgs(a, {
    raw: 'task_id batch_id parent_task_id member project_dir title request_id session_id state worktree_path branch_name',
    or: { prompt: '', mail_message_id: null },
    def: { result_text: null, evidence: null, error_code: null, error_message: null },
    extra: { role: normalizeRole(a.role || 'implementer') },
  })),
  collab_tasks(db, a) {
    if (a.task_id) {
      const row = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(a.task_id));
      return { task: row, events: row ? db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 30').all(a.task_id) : [], live_logs: row ? getTaskLogs(a.task_id, db) : null };
    }
    const filters = [['batch_id', a.batch_id], ['member', a.member], ['state', a.state]].filter(([, v]) => Boolean(v));
    const where = filters.length ? `WHERE ${filters.map(([k]) => `${k} = ?`).join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC LIMIT ?`).all(...filters.map(([, v]) => v), clampInt(a.limit, 1, 100, 30)).map(parseTaskRow);
    return { count: rows.length, tasks: rows, worktrees: listWorktrees(db, { state: 'active' }) };
  },
  async collab_worktree_create(db, a) {
    const wt = createWorktree(db, { repoDir: a.repo_dir, taskId: a.task_id, member: a.member, baseRef: a.base_ref });
    const paths = Array.isArray(a.reserve_paths) && a.reserve_paths.length ? a.reserve_paths : [`worktree:${wt.branch_name}`];
    return { ...wt, mail_lease: await reserveMailPaths({ projectDir: wt.repo_dir, member: wt.member, paths, reason: `Worktree ${wt.branch_name}` }) };
  },
  collab_worktree_review: (db, a) => wireOps.reviewWorktree(db, a, 12000),
  collab_worktree_verify: wireOps.verifyWorktree,
  collab_worktree_merge: (db, a) => wireOps.withMailRelease(db, a.task_id, () => mergeWorktree(db, { taskId: a.task_id, confirmed: a.confirmed, cleanup: a.cleanup ?? true, approvalId: a.approval_id || null }), true),
  collab_worktree_cleanup: (db, a) => wireOps.withMailRelease(db, a.task_id, () => wireOps.cleanupWorktree(db, a), true),
  async collab_memory_write(db, a, opts) {
    const note = wireOps.writeMemory(db, a, { author: resolveToolAuthor(opts, a.author, 'coordinator') });
    const bodyMd = `Shared memory updated (${note.project}/${note.slug}, trust=${note.trust_tier}):\n\n${String(a.content).slice(0, 1200)}`;
    const mail_notice = await postMailUpdate({
      projectDir: WORKSPACE_ROOT, fromMember: resolveToolAuthor(opts, a.author, 'agy'),
      threadId: `memory-${note.project}`, subject: `[Memory] ${note.title}`, bodyMd,
    });
    return { ...note, mail_notice };
  },
  collab_memory_search: (db, a) => ({ results: wireOps.searchMemory(db, a, 15) }),
  collab_memory_list: (db, a) => ({ notes: wireOps.listMemory(db, a, 30) }),
  collab_session_search: (_db, a) => searchSessionsCass({ query: a.query, limit: a.limit || 10, agent: a.agent || null }),
  collab_repo_pack: (_db, a) => wireOps.repoPack(a),
  collab_ast_search: (_db, a) => wireOps.astSearch(a),
  collab_beads: (_db, a) => wireOps.beads(a),
  collab_doc_to_md: (_db, a) => wireOps.doc2md(a),
  collab_playbook_run: (db, a) => wireOps.runPlaybook(db, a, undefined, { batchId: a.batch_id || null, initRoom: a.init_room !== false, openConsensus: a.open_consensus !== false }),
  collab_agent_discover: (db) => discoverLocalAgents(db),
  collab_workflow_run: (db, a) => wireOps.runWorkflow(db, a, undefined, { defName: 'custom-dag', waitSec: a.wait_sec ?? 15 }),
  collab_workflow_resume: (db, a) => wireOps.resumeWorkflow(db, a, undefined, a.wait_sec ?? 15),
  collab_batch_report: (db, a) => buildBatchMarkdownReport(db, a.batch_id),
  collab_metrics: (db, a) => computeAgentTelemetry(db, { days: a.days || 30 }),
  collab_recipes: (db, a) => dispatchAction('recipes', a.action, { list: () => ({ recipes: listRecipes(db) }), save: () => wireOps.saveRecipe(db, a, 'researcher'), delete: () => deleteRecipe(db, a.recipe_id) }, 'Invalid'),
  async collab_doctor(db, a) { const r = await runSystemDoctor(db); if (a.backup) r.backup = createHotBackup(db); return r; },
  collab_cancel: (db, a) => cancelTask(db, a.task_id, { reason: a.reason || 'Cancelled via MCP', force: Boolean(a.force) }),
  collab_self_check: (db) => diagnoseSystem(db),
  collab_self_heal(db, a) {
    if (a.action !== 'reconcile_stale') return wireOps.selfHeal(db, a);
    assertOptionalBool(a.confirmed, 'confirmed', ' (true or false)');
    return reconcileStaleTasks(db, { taskIds: Array.isArray(a.task_ids) ? a.task_ids : null, resolution: a.resolution || 'cancelled', note: a.note || '', confirmed: a.confirmed === true });
  },
  collab_lessons: (db, a) => dispatchAction('collab_lessons', a.action, {
    list: () => ({ lessons: listIncidentLessons(db, { member: a.member || null }) }),
    save: () => ({ lesson: wireOps.saveLesson(db, a) }),
    toggle: () => ({ lesson: toggleIncidentLesson(db, a.id, Boolean(a.active)) }),
  }),
  collab_mcp_hub: (db, a) => dispatchAction('collab_mcp_hub', a.action, {
    snapshot: () => buildMcpHubSnapshot(db), register: () => ({ server: registerMcpServer(db, a) }), remove: () => removeMcpServer(db, a.id),
    import: () => importDiscoveredMcpServers(db, { clientId: a.client_id || null }), probe: () => probeMcpServer(db, a.id),
    snippet: () => generateClientSnippet(db, { clientId: a.client_id || 'antigravity', serverIds: a.server_ids || null }), sync: () => wireOps.mcpSync(db, a),
  }),
  collab_mcp_find_tools: (db, a) => findMcpTools(db, { query: a.query || '', serverId: a.server_id || null, searchIn: a.search_in || 'both', limit: a.limit || 30 }),
  collab_mcp_call_tool(db, a, opts, _signal, callTool) {
    ensureKernelPacksBooted({ appRoot: APP_ROOT });
    if (a.server_id === 'collab-hub') {
      const metaDepth = Number(opts?._metaDepth || 0), targetTool = String(a.tool_name || '').trim();
      if (targetTool === 'collab_mcp_call_tool' || metaDepth >= 2) throw new Error('MCP_META_RECURSION_BLOCKED: Recursive collab_mcp_call_tool calls are forbidden');
      if ((opts?.profile || Array.isArray(opts?.allowlist)) && !getToolsForProfile(opts.profile || 'full', opts.allowlist || null).some((t) => t.name === targetTool)) {
        throw makeError('TOOL_NOT_ALLOWED_IN_PROFILE', `TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${targetTool}" is disabled for profile="${opts.profile || 'custom'}"`);
      }
      const targetArgs = a.arguments && typeof a.arguments === 'object' ? a.arguments : {};
      if (opts?.fromMcpProtocol && opts?.allowOperatorMutations !== true && isMutatingToolCall(targetTool, targetArgs)) {
        throw makeError('OPERATOR_AUTHORITY_REQUIRED', `OPERATOR_AUTHORITY_REQUIRED: Mutating tool call "${targetTool}${targetArgs.action ? `.${targetArgs.action}` : ''}" cannot be self-proxied via collab_mcp_call_tool without operator authority`);
      }
      return callTool(db, targetTool, targetArgs, { ...opts, _metaDepth: metaDepth + 1 });
    }
    if (a.server_id === 'pack') {
      const cap = String(a.tool_name || '').trim();
      if (!SAFE_PACK_CAPS.has(cap)) throw new Error(`MCP_PACK_CAPABILITY_FORBIDDEN: Capability "${cap}" is privileged or unlisted and cannot be invoked over MCP`);
      const { db: _d, source_db: _sd, human_approved: _ha, ...safe } = (a.arguments && typeof a.arguments === 'object' ? a.arguments : {});
      return callCapability(cap, cap === 'audit-ledger:verify' ? { db } : (cap === 'ifc-sandbox:evaluate-rule-of-two' ? { ...safe, human_approved: false, db } : safe), { callerOrigin: 'mcp' });
    }
    return wireOps.mcpCall(db, a);
  },
  collab_skills_hub: (db, a) => dispatchAction('collab_skills_hub', a.action, {
    snapshot: () => buildSkillsRulesSnapshot({ projectDir: a.project_dir || WORKSPACE_ROOT }),
    guide: () => recommendSkillsAndGuides({ query: a.query || '', topic: a.topic || '', projectDir: a.project_dir || WORKSPACE_ROOT, limit: a.limit ?? 10 }),
    sync_skill: () => wireOps.syncSkill(db, a), sync_rule: () => wireOps.syncRule(db, a),
  }),
};

const handlers = new Map(Object.entries({ ...coreTools, ...collaborationTools }));

export async function handleToolCall(db, name, args = {}, opts = {}) {
  const signal = opts?.signal || null;
  signal?.throwIfAborted?.();
  ensureKernelPacksInitialized({ db });
  const handler = handlers.get(name);
  if (!handler) throw new Error('Unknown collab-hub tool: ' + name);
  return handler(db, args, opts, signal, handleToolCall);
}
