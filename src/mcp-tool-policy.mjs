import { makeError } from './kernel/util.mjs';

// Strict default-DENY read-only allowlist for MCP self-proxy operator gating.
const PURE_READONLY_TOOLS = new Set(
  'collab_cockpit collab_cockpit_state collab_plan collab_agent_list collab_tasks collab_memory_search collab_session_search collab_ast_search collab_doc_to_md collab_agent_discover collab_batch_report collab_metrics collab_self_check collab_mcp_find_tools'.split(' '),
);
const MIXED_READONLY_ACTIONS = Object.freeze(Object.fromEntries(Object.entries({
  collab_recipes: 'list get', collab_cooldown: 'status', collab_beads: 'list show',
  collab_mcp_hub: 'snapshot snippet', collab_skills_hub: 'snapshot guide',
  collab_worktree_comments: 'list', collab_merge_queue: 'list', collab_room: 'list',
  collab_evolve: 'list list_institutions audit_rule_rot', collab_approvals: 'list list_brakes',
  collab_budget: 'list evaluate', collab_triggers: 'list routine_list war_room_list microapp_list',
  collab_webhooks: 'list', collab_artifacts: 'get list', collab_consensus: 'list get swarm_list swarm_status swarm_admit swarm_replay',
  collab_lessons: 'list search', collab_usage: 'live audit traces compress_context',
  collab_graph: 'list_assets blast_radius coverage mission_graph distill_context',
  collab_evidence: 'list summary goldfish_review_brief',
}).map(([k, v]) => [k, new Set(v.split(' '))])));

export function isMutatingToolCall(toolName, toolArgs = {}) {
  const name = String(toolName || '').trim();
  if (PURE_READONLY_TOOLS.has(name)) return false;
  if (name === 'collab_dispatch' && toolArgs?.session_action === 'returns') return false;
  if (name === 'collab_handoff_pack') return Boolean(toolArgs?.save_artifact);
  if (name === 'collab_doctor') return Boolean(toolArgs?.backup);
  const act = String(toolArgs?.action || '').trim().toLowerCase();
  if (name === 'collab_graph' && act === 'arch_health') return toolArgs?.persist_scan !== false;
  if (name === 'collab_consensus' && act === 'swarm_board') return Boolean(toolArgs?.mark_read);
  if (name === 'collab_consensus' && act === 'swarm_monitor') return Boolean(toolArgs?.auto_nudge);
  return Object.hasOwn(MIXED_READONLY_ACTIONS, name) ? !MIXED_READONLY_ACTIONS[name].has(act) : true;
}

export const sanitizeMcpActor = (value, maxLength, fallback) => (
  String(value).replace(/[^a-zA-Z0-9._:@/-]/g, '').slice(0, maxLength) || fallback
);

export const resolveToolOperator = (opts, args, decision = false) => (
  opts?.fromMcpProtocol === true
    ? `server:${sanitizeMcpActor(opts.trustedSessionActor || 'mcp-operator', 56, 'mcp-operator')}`
    : (decision && args.decided_by) || args.actor || 'operator'
);

export const resolveToolAuthor = (opts, supplied, fallback) => (
  opts?.fromMcpProtocol === true ? resolveToolOperator(opts, {}) : supplied || fallback
);

export function assertOperatorAuthority(opts, toolAction) {
  if (opts?.fromMcpProtocol === true && opts?.allowOperatorMutations !== true) {
    throw makeError('OPERATOR_AUTHORITY_REQUIRED', `OPERATOR_AUTHORITY_REQUIRED: ${toolAction} requires explicit operator authority and cannot be self-authorized by an AI MCP client session (use the HTTP dashboard/CLI or start MCP with --allow-operator-mutations / COLLAB_HUB_MCP_OPERATOR=1).`);
  }
}

export function assertOptionalBool(val, name, suffix = '') {
  if (val !== undefined && typeof val !== 'boolean') throw new Error(`${name} must be a strict boolean${suffix}`);
}

export function dispatchAction(toolName, act, map, prefix = 'Unsupported') {
  if (typeof act === 'string' && Object.hasOwn(map, act)) return map[act]();
  throw new Error(`${prefix} ${toolName} action: ${act}`);
}

const toCamel = (k) => k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

export function wireArgs(a, { raw, or, def, bool, notFalse, extra } = {}) {
  const out = {};
  if (raw) for (const k of raw.split(' ')) out[toCamel(k)] = a[k];
  if (or) for (const [k, v] of Object.entries(or)) out[toCamel(k)] = a[k] || v;
  if (def) for (const [k, v] of Object.entries(def)) out[toCamel(k)] = a[k] ?? v;
  if (bool) for (const k of bool.split(' ')) out[toCamel(k)] = Boolean(a[k]);
  if (notFalse) for (const k of notFalse.split(' ')) out[toCamel(k)] = a[k] !== false;
  return extra ? Object.assign(out, extra) : out;
}
