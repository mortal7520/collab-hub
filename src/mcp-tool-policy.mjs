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

export function sanitizeMcpActor(value, maxLength, fallback) {
  return String(value).replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, maxLength) || fallback;
}

export function resolveToolOperator(opts, args, decision = false) {
  if (opts?.fromMcpProtocol === true) {
    return 'server:' + sanitizeMcpActor(opts.trustedSessionActor || 'mcp-operator', 56, 'mcp-operator');
  }
  return (decision && args.decided_by) || args.actor || 'operator';
}

export function resolveToolAuthor(opts, suppliedAuthor, fallback) {
  return opts?.fromMcpProtocol === true ? resolveToolOperator(opts, {}) : suppliedAuthor || fallback;
}
