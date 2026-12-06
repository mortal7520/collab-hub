import { APPROVAL_ACTION_TYPES, BRAKE_EFFECTS, BRAKE_KINDS, RISK_LEVELS } from './approval-gates.mjs';
import {
  ANCHOR_ROLES, ASSET_EDGE_RELATIONS, ASSET_KINDS,
  EXPLORATION_EDGE_RELATIONS, EXPLORATION_NODE_KINDS, RECEIPT_KINDS,
} from './dual-graph.mjs';
import { CHAT_STRIP_RESOURCE_URI, COCKPIT_RESOURCE_URI, MCP_APP_MIME_TYPE } from './mcp-app-ui.mjs';
import { DESIGN_PRESETS } from './quality-gate.mjs';
import { VALID_WEBHOOK_FORMATS } from './webhooks.mjs';

const FROZEN_MICRO_TOOLS = Object.freeze([
  'collab_cockpit', 'collab_plan', 'collab_dispatch',
  'collab_poll_batch', 'collab_mcp_find_tools', 'collab_mcp_call_tool',
]);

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
const INLINE_COCKPIT_META = Object.freeze({ ui: { resourceUri: COCKPIT_RESOURCE_URI }, 'ui/resourceUri': COCKPIT_RESOURCE_URI });
const INLINE_CHAT_STRIP_META = Object.freeze({ ui: { resourceUri: CHAT_STRIP_RESOURCE_URI }, 'ui/resourceUri': CHAT_STRIP_RESOURCE_URI });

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

// Compact JSON Schema DSL preserving exact key order & structure
const str = (d) => (d ? { type: 'string', description: d } : { type: 'string' });
const bool = (d) => (d ? { type: 'boolean', description: d } : { type: 'boolean' });
const obj = (d) => (d ? { type: 'object', description: d } : { type: 'object' });
const arr = (it = { type: 'string' }) => ({ type: 'array', items: it });
const en = (vals, d) => (d ? { type: 'string', enum: vals, description: d } : { type: 'string', enum: vals });
const int = (min, max) => ({ type: 'integer', ...(min !== undefined ? { minimum: min } : {}), ...(max !== undefined ? { maximum: max } : {}) });
const num = (min, max, d) => ({ type: 'number', ...(min !== undefined ? { minimum: min } : {}), ...(max !== undefined ? { maximum: max } : {}), ...(d ? { description: d } : {}) });
const ROLES = ['planner', 'researcher', 'implementer', 'tester', 'reviewer', 'synthesizer'];
const TRUST_TIERS = ['speculative', 'observed', 'verified'];

// Build schema properties in exact declaration order from compact tokens:
//   'name' -> string | 'name?' -> boolean | 'name[]' -> string[] | 'name{}' -> object | 'name#o[]' -> object[] | [name, schema] -> custom
function fields(...specs) {
  const out = {};
  for (const s of specs) {
    if (Array.isArray(s)) { out[s[0]] = s[1]; continue; }
    for (const tok of s.split(' ')) {
      if (!tok) continue;
      if (tok.endsWith('#o[]')) out[tok.slice(0, -4)] = arr({ type: 'object' });
      else if (tok.endsWith('[]')) out[tok.slice(0, -2)] = arr();
      else if (tok.endsWith('?')) out[tok.slice(0, -1)] = bool();
      else if (tok.endsWith('{}')) out[tok.slice(0, -2)] = obj();
      else out[tok] = str();
    }
  }
  return out;
}

const objectInput = (properties, required) => (required ? { type: 'object', required, properties } : { type: 'object', properties });
const tool = (name, description, properties, required, extra) => ({
  name,
  ...(extra?.title ? { title: extra.title } : {}),
  ...(extra?._meta && !extra.metaAfterDesc ? { _meta: extra._meta } : {}),
  description,
  ...(extra?._meta && extra.metaAfterDesc ? { _meta: extra._meta } : {}),
  inputSchema: extra?.rawSchema || objectInput(properties, required),
});

export const TOOLS = Object.freeze([
  tool('collab_cockpit',
    'Open the interactive animated CollabHub Neural Mission Control Cockpit natively inside Antigravity (inline / side pane / global sidebar), Claude Desktop, or Codex Desktop — with graceful Cyber-HUD text card fallback for terminal hosts.',
    fields(['tab', en(['radar', 'tasks', 'mcp', 'skills', 'queue'], 'Optional initial cockpit tab (default radar).')], ['project_dir', str('Optional workspace/project directory for Skills & Rules scan.')]),
    null, { title: 'CollabHub Cockpit', _meta: COCKPIT_TOOL_META, metaAfterDesc: true }),
  tool('collab_cockpit_state',
    'App-only fast state refresh for the embedded CollabHub MCP App Cockpit (hidden from LLM tool list).',
    fields('project_dir'), null, { title: 'CollabHub Cockpit Live State', _meta: { ui: { visibility: ['app'] } }, metaAfterDesc: true }),
  tool('collab_roster',
    'Live-probe registered agents, Mail Hub, and toolkit status.',
    fields(['detail', en(['compact', 'full'], 'compact (default) summarizes toolkit & built-in metadata; full returns raw objects.')], ['desktop_observations', obj('Optional live Desktop snapshots by agent id.')]),
    null, { _meta: INLINE_COCKPIT_META }),
  tool('collab_plan',
    'Recommend best online agent for a role using capability profiles; supports squad decomposition & selective work_order.',
    fields(['role', en(ROLES)], 'prefer[] exclude[] prompt',
      ['task_category', en(['coding', 'security_audit', 'architecture', 'frontend_ui', 'copywriting', 'long_context', 'linux_ops', 'debugging', 'research', 'fast_cheap'])],
      ['complexity', en(['low', 'medium', 'high'])], ['strategy', en(['balanced', 'quality', 'cost', 'speed'])],
      'project_dir require_local_files? require_linux? require_background_auto? decompose_squad?',
      ['work_order', bool('Include selective sub-lane work_order blueprint with shared cache key.')], 'adversarial_against'),
    ['role'], { _meta: INLINE_CHAT_STRIP_META }),
  tool('collab_agent_register',
    'Register or update custom agents (generic-cli, openai-http with api_key_env, or desktop-native); no plaintext keys.',
    fields(['agent_id', str('Lowercase id, e.g. "gemini-cli", "ollama-qwen".')], 'name',
      ['driver', en(['generic-cli', 'openai-http', 'desktop-native'])], 'roles[] capabilities[]',
      ['config', obj('generic-cli {command, args, prompt_mode, timeout_s}; openai-http {base_url, model, api_key_env, ...}.')], 'enabled?'),
    ['agent_id', 'name', 'driver']),
  tool('collab_agent_list',
    'Fast local query listing all registered built-in and custom agents (with drivers, roles, capabilities, enabled state) without running slow external probes.',
    fields('include_disabled?', ['session_action', en(['providers', 'list', 'get'], 'Query CLI sessions or discover native Desktop host actions.')],
      'provider project_dir session_id request_id', ['runtime', en(['native', 'wsl'])], ['surface', en(['cli', 'desktop'])])),
  tool('collab_agent_remove',
    'Remove a custom registered agent (or disable a built-in agent without deleting history).',
    fields('agent_id'), ['agent_id']),
  tool('collab_dispatch',
    'Route independent CLI handoffs, inspect or return results to their original CLI session, or dispatch tracked background tasks.',
    null, null, {
      rawSchema: {
        type: 'object',
        if: { required: ['turn_context'] },
        then: { required: ['session_action'], properties: { session_action: { enum: ['create', 'resume'] }, surface: { const: 'cli' } } },
        anyOf: [
          { not: { required: ['session_action'] }, required: ['member', 'project_dir', 'prompt'] },
          { required: ['member', 'project_dir', 'prompt', 'request_id'], anyOf: [
            { required: ['session_action'], properties: { session_action: { const: 'handoff' } } },
            { not: { required: ['session_action'] }, required: ['surface'] },
          ] },
          { required: ['session_action', 'member', 'project_dir', 'review_packet'], properties: { session_action: { const: 'review' } } },
          { required: ['session_action', 'member', 'project_dir', 'prompt'], properties: { session_action: { const: 'create' } } },
          { required: ['session_action', 'member', 'project_dir', 'prompt', 'session_id'], properties: { session_action: { const: 'resume' } } },
          { required: ['session_action'], properties: { session_action: { const: 'providers' } } },
          { required: ['session_action'], properties: { session_action: { const: 'routes' } } },
          { required: ['session_action', 'project_dir'], properties: { session_action: { const: 'list' } } },
          { required: ['session_action', 'project_dir', 'member'], properties: { session_action: { const: 'get' } }, anyOf: [{ required: ['session_id'] }, { required: ['request_id'] }] },
          { required: ['session_action', 'project_dir', 'member', 'session_id'], properties: { session_action: { const: 'returns' } } },
          { required: ['session_action', 'project_dir', 'member', 'session_id', 'task_id'], properties: { session_action: { const: 'receive-return' } } },
        ],
        properties: fields(
          ['session_action', en(['providers', 'routes', 'handoff', 'list', 'get', 'create', 'resume', 'review', 'returns', 'receive-return'], 'Use handoff with a stable request_id. Use returns to inspect results for an exact originating CLI session, then receive-return with the original source task_id to resume that session with the stored result.')],
          ['return_to', { type: 'object', required: ['provider', 'project_dir', 'session_id'], additionalProperties: false, properties: fields('provider project_dir', ['runtime', en(['native', 'wsl'])], 'session_id'), description: 'For an independent handoff, the exact existing CLI session that will receive the result. The origin provider can differ from the worker member.' }],
          ['turn_context', { type: 'object', required: ['stable', 'dynamic'], additionalProperties: false, properties: fields('stable dynamic reanchor?'), description: 'Persistent CLI create/resume. Send both current sections each turn. Empty strings clear sections. reanchor forces a full reminder.' }],
          ['review_packet', objectInput(fields('spec diff evidence'), ['spec', 'diff', 'evidence'])],
          'session_id', ['request_id', str('Stable identifier for this turn and its retries.')],
          ['intent', en(['review', 'implement'], 'Session turn intent. Writing requires a supported provider, a linked project worktree, and a matching explicit approval.')],
          ['runtime', en(['native', 'wsl'])], ['surface', en(['auto', 'cli', 'desktop'])],
          'task_id batch_id parent_task_id depends_on[] auto_inject_context?',
          ['auto_fallback', bool('Pre-dispatch fallback if requested member is unavailable; never resends sent tasks.')],
          ['inject_graph_context', bool('Inject bounded Dual-Graph context.')],
          'approval_id intent_id mission_id reserve_paths[] allow_lease_conflict?',
          ['member', str('Agent id or "auto".')], ['role', en(ROLES)],
          'project_dir title prompt worktree_path branch_name mail_message_id', ['wait_sec', int(0, 60)]),
      },
    }),
  tool('collab_poll', 'Inspect or wait on an existing background task receipt without resending.',
    fields('task_id', ['wait_sec', int(0, 60)]), ['task_id']),
  tool('collab_poll_batch', 'Concurrently poll all active background tasks in a batch_id, explicitly separating all_terminal vs all_succeeded.',
    fields('batch_id', ['wait_sec', int(0, 60)]), ['batch_id']),
  tool('collab_task_reconcile', 'Attach a recovered external_id/session_id to a crash-interrupted task or close a stuck stalled/needs_input/uncertain task without ever resending.',
    fields('task_id external_id session_id', ['state', en(['running', 'stalled', 'uncertain', 'failed', 'rerouted', 'completed'])], 'result_text note'), ['task_id']),
  tool('collab_record_handoff', 'Single-call ledger recording strictly for genuine native Desktop bridge handoffs (codex/agy/claude or custom desktop-native agents).',
    fields('task_id batch_id parent_task_id member', ['role', en(ROLES)], 'project_dir title prompt request_id session_id mail_message_id',
      ['state', en(['created', 'dispatched', 'running', 'needs_input', 'uncertain', 'completed', 'failed', 'rerouted'])],
      'worktree_path branch_name result_text', ['evidence', { description: 'Verified evidence object or array' }], 'error_code error_message'), ['member', 'state']),
  tool('collab_tasks', 'Query tasks in the unified collaboration ledger by batch_id, member, state, or task_id.',
    fields('task_id batch_id member state', ['limit', int(1, 100)])),
  tool('collab_cooldown', 'View, set (channel-scoped), or clear cooldown status for any registered agent.',
    fields(['action', en(['status', 'set', 'clear'])], 'member channel', ['seconds', int(10, 86400)], 'reason'), ['action']),
  tool('collab_worktree_create', 'Create an isolated Git worktree and branch (auto-syncing `.worktreeinclude` files) and auto-reserve advisory lease in mcp-agent-mail.',
    fields('repo_dir task_id member base_ref reserve_paths[]'), ['repo_dir', 'task_id', 'member']),
  tool('collab_worktree_review', 'Summarize commits, stats, and diff preview for an isolated worktree and bind its reviewed HEAD SHA.',
    fields('task_id', ['max_diff_chars', int(500, 50000)]), ['task_id']),
  tool('collab_worktree_verify', 'Closed-loop test verification gate inside an isolated worktree using safe allowlisted presets (auto, node-test, npm-test, pytest, cargo-test, go-test; shell: false). Records verified_head_sha and pass/fail status.',
    fields('task_id', ['preset', en(['auto', 'node-test', 'npm-test', 'pytest', 'cargo-test', 'go-test'])], ['timeout_sec', int(5, 300)]), ['task_id']),
  tool('collab_worktree_merge', 'Merge a clean, reviewed worktree branch into its exact base_ref (verifying reviewed HEAD SHA) and release Mail leases. Requires confirmed=true.',
    fields('task_id confirmed? cleanup? approval_id'), ['task_id', 'confirmed']),
  tool('collab_worktree_cleanup', 'Remove an isolated worktree directory and release Mail leases.',
    fields('task_id force? delete_branch?'), ['task_id']),
  tool('collab_memory_write', 'Atomically write or update a governed project memory note (trust_tier + supersedes_slug lineage + FTS5 + Markdown) and broadcast summary to mcp-agent-mail.',
    fields('project slug title content tags[] author', ['trust_tier', en(TRUST_TIERS)], ['supersedes_slug', str('Optional prior note slug cleanly superseded by this decision.')]), ['project', 'title', 'content']),
  tool('collab_memory_search', 'Search governed shared project memory notes in Chinese or English (excludes superseded notes by default).',
    fields('query project', ['limit', int(1, 50)], 'include_superseded?', ['min_trust_tier', en(TRUST_TIERS)]), ['query']),
  tool('collab_memory_list', 'List active governed project memory notes (excludes superseded notes by default).',
    fields('project', ['limit', int(1, 100)], 'include_superseded?', ['min_trust_tier', en(TRUST_TIERS)])),
  tool('collab_session_search', 'Read-only cross-client coding session history search via cass.exe (Codex / Claude Code / Gemini / etc.). Never modifies client accounts or sessions.',
    fields('query', ['limit', int(1, 30)], ['agent', str('Optional agent filter (e.g. codex, claude_code).')]), ['query']),
  tool('collab_repo_pack', 'Safely pack a project directory into a compressed Markdown/XML context bundle via repomix (ideal for feeding remote Cloud Muse or HTTP reviewers).',
    fields('project_dir', ['include', str('Optional glob pattern, e.g. "src/**/*.mjs".')], 'ignore', ['style', en(['markdown', 'xml', 'plain'])], 'compress?', ['max_chars', int(2000, 120000)]), ['project_dir']),
  tool('collab_ast_search', 'Run fast read-only AST structural code search via ast-grep (sg/ast-grep.exe) jailed to an allowed project directory.',
    fields('project_dir', ['pattern', str('AST pattern, e.g. "export async function $NAME($$$) { $$$ }".')], ['lang', str('Optional language hint (js, ts, py, rs, go).')], ['max_matches', int(1, 200)]), ['project_dir', 'pattern']),
  tool('collab_beads', 'Manage Git-native long-horizon issues & dependency graphs via steveyegge/beads (bd.exe) inside a project directory.',
    fields('project_dir', ['action', en(['init', 'list', 'ready', 'show', 'create', 'close'])], 'title description issue_id status', ['priority', int(0, 4)]), ['project_dir', 'action']),
  tool('collab_doc_to_md', 'Convert a local PDF, DOCX, XLSX, PPTX, or HTML file inside an allowed project directory to bounded Markdown via microsoft/markitdown.',
    fields('file_path', ['max_chars', int(1000, 120000)]), ['file_path']),
  tool('collab_playbook_run', 'Run a multi-agent workflow playbook (team-sprint, code-review-squad, research-and-pack, adversarial-debate, multi-agent-build, dual-graph-mission).',
    fields(['playbook', en(['team-sprint', 'code-review-squad', 'research-and-pack', 'adversarial-debate', 'multi-agent-build', 'dual-graph-mission'])],
      ['batch_id', str('Isolated batch_id / consensus round_id.')], 'project_dir goal members[] include ast_pattern ast_lang doc_path session_query init_room? open_consensus?'), ['playbook', 'project_dir']),
  tool('collab_agent_discover', 'Auto-discover local OpenAI-compatible servers, installed CLIs, and boolean env key readiness (zero secrets).', {}),
  tool('collab_workflow_run', 'Run a custom DAG workflow across background agents with wave execution and upstream context injection.',
    fields('name batch_id project_dir', ['wait_sec', int(0, 45)], 'save_report_to_memory?',
      ['steps', arr(objectInput(fields('id member role title prompt depends_on[] auto_inject_context? reserve_paths[]'), ['id', 'member', 'prompt']))]), ['project_dir', 'steps']),
  tool('collab_batch_report', 'Generate a clean, shareable Markdown synthesis report for any batch_id combining all agent outputs, receipts, and states.',
    fields('batch_id'), ['batch_id']),
  tool('collab_metrics', 'Compute real per-agent reliability telemetry (success rate, average latency, 429 cooldowns, active/stalled counts) from the SQLite task ledger.',
    fields(['days', int(1, 365)])),
  tool('collab_recipes', 'Manage reusable prompt recipes/templates (built-in security redteam, PR review, perf audit, test coverage, architecture refactor, Chinese docs + custom user recipes).',
    fields(['action', en(['list', 'save', 'delete'])], 'recipe_id title role tags prompt'), ['action']),
  tool('collab_doctor', 'Run an 8-point CollabHub system health & integrity check (SQLite integrity, Mail Hub, 5 GitHub binaries, cass archive, roster, stuck tasks, worktrees, provenance) and optionally take a safe hot SQLite backup snapshot.',
    fields(['backup', bool('When true, also creates a safe VACUUM INTO hot backup in <APP_ROOT>/backups.')])),
  tool('collab_cancel', 'Cancel an active background task: terminates running local CLI process trees, aborts in-flight HTTP requests, sends upstream DSH cancel, and records cancelled state + audit log.',
    fields('task_id', ['reason', str('Optional cancellation reason recorded in the receipt ledger.')], ['force', bool('Only set true after verifying an out-of-process/remote task has already stopped.')]), ['task_id']),
  tool('collab_workflow_resume', 'Resume a partially failed, cancelled, or stalled DAG workflow batch from checkpoint — preserves completed steps and retries only failed/downstream steps with append-only retry task IDs.',
    fields('batch_id', ['wait_sec', num(undefined, undefined, 'Optional wait window per wave (0-45s, default 15).')], ['save_report_to_memory', bool('Save Markdown synthesis report to shared memory when all steps complete (default true).')]), ['batch_id']),
  tool('collab_self_check', 'Run CollabHub runtime self-diagnosis (0-100 health score, dead-owner orphans, stuck tasks, expired cooldowns, missing worktrees, repeating error clusters, circuit-breaker alerts, WAL size, learned guardrails, and recent self-heal runs).', {}),
  tool('collab_self_heal', 'Dry-run or apply operational self-healing (orphan sweep, cooldown cleanup, worktree reconcile, WAL checkpoint, stale tasks).',
    fields(['action', en(['heal', 'reconcile_stale'])], 'apply? confirmed? task_ids[]', ['resolution', en(['cancelled', 'completed'])], 'note record_lessons?')),
  tool('collab_lessons', 'List, save, or toggle bounded runtime incident guardrails.',
    fields(['action', en(['list', 'save', 'toggle'])], ['id', int()], 'active? project member role error_code pattern guardrail'), ['action']),
  tool('collab_mcp_hub', 'Scan, register, import, probe, snippet-export, or safely dry-run/sync client MCP configs (zero-secret).',
    fields(['action', en(['snapshot', 'register', 'remove', 'import', 'probe', 'snippet', 'sync'])], 'id name', ['transport', en(['stdio', 'http', 'sse'])],
      'command args[] url env_keys[] header_keys[] tags[] group_name client_id server_ids[]', ['confirmed', bool('true writes synced client config; default false previews diff.')]), ['action']),
  tool('collab_mcp_find_tools', 'Search cached tool catalogs across probed MCP servers by keyword.',
    fields(['query', str('Keyword or substring to match against tool names, descriptions, or server IDs.')], 'server_id', ['search_in', en(['both', 'name', 'description'])], ['limit', int(1, 100)])),
  tool('collab_mcp_call_tool', 'Meta-MCP on-demand tool proxy (adapted from warpdev/mcp-hub-mcp): invoke a specific tool on any registered/probed MCP server lazily with scrubbed env and SSRF protection.',
    fields('server_id tool_name arguments{}', ['timeout_ms', int(2000, 30000)]), ['server_id', 'tool_name']),
  tool('collab_skills_hub', 'Cross-Agent Skills & Rules Sync Hub (adapted from lbb00/ai-rules-sync & fALECX/shareskills): inspect SKILL.md and AGENTS.md/CLAUDE.md/GEMINI.md/.cursor/rules drift across clients, preview Dry-Run diffs, and apply `.bak`-backed sync when confirmed=true.',
    fields(['action', en(['snapshot', 'sync_skill', 'sync_rule', 'guide'])], 'project_dir skill_name',
      ['query', str('Optional keyword query for action="guide".')], ['topic', str('Optional topic filter for action="guide".')], ['limit', int(1, 40)],
      'source_client target_clients[] source_rule_id target_rule_ids[]', ['confirmed', bool('Must be true to write synced files (default false = dry-run preview).')]), ['action']),
  tool('collab_worktree_comments', 'Worktree inline diff review comments & targeted rework dispatch (inspired by BloopAI/vibe-kanban): list, add, resolve line comments, or dispatch open comments directly back to the owning agent for rework.',
    fields(['action', en(['list', 'add', 'resolve', 'dispatch_rework'])], 'task_id file_path', ['line_no', int()], ['side', en(['new', 'old', 'file'])],
      'author body', ['comment_id', int()], ['status', en(['open', 'sent', 'resolved'])], 'member extra_note'), ['action']),
  tool('collab_merge_queue', 'Serialized Agent Merge Queue: enqueue isolated worktrees, run side-effect-free speculative `git merge-tree` conflict detection across queued branches, and serially merge ready worktrees into base_ref when confirmed=true.',
    fields(['action', en(['list', 'enqueue', 'remove', 'validate', 'process'])], 'task_id', ['priority', int(1, 999)],
      'verify_preset confirmed? require_verified? cleanup? stop_on_failure?', ['approval_ids', obj('Optional map of task_id -> approved approval_id for gated worktree merges.')]), ['action']),
  tool('collab_room', 'Shared Collaboration Room engine: create/attach rooms, acquire/renew/release scoped path leases, log, and stage/promote drafts.',
    fields(['action', en(['create', 'list', 'status', 'log', 'claim', 'renew', 'release', 'reconcile_stale', 'stage', 'promote'])],
      'room_id name project_dir write_agent_pointers? goal agents[] create_git_repo? auto_register_clis[] launch_apps[] confirmed? path_glob owner_agent',
      ['task_scope', str('Task/session scope key to isolate concurrent leases per task.')], ['ttl_minutes', int(1, 1440)],
      'claim_id notes actor kind message agent rel_path dest_rel_path content overwrite? approval_id'), ['action']),
  tool('collab_handoff_pack', 'Build sanitized Markdown or TOON context handoff pack (with optional Headroom compression and Artifact Vault save).',
    fields('project_dir room_id target_member save_artifact?', ['format', en(['markdown', 'toon'])], 'compress?', ['max_bytes', int(2048, 128000)])),
  tool('collab_consensus', 'Multi-Agent Consensus, Blind-Room Arena & Swarm Cortex engine: voting rounds, blind arenas, and detachable swarm_* admission, @mention board, sharded tickets, verifier gates, @monitor watchdog, and hot-swap/salvage.',
    fields(['action', en([
      'create', 'vote', 'sync', 'synthesize', 'list',
      'arena_create', 'arena_candidate', 'arena_verify', 'arena_review_round', 'arena_falsify', 'arena_list',
      'swarm_admit', 'swarm_create', 'swarm_list', 'swarm_status', 'swarm_fanout', 'swarm_post', 'swarm_board',
      'swarm_claim', 'swarm_submit_review', 'swarm_verify', 'swarm_land', 'swarm_monitor',
      'swarm_swap', 'swarm_salvage', 'swarm_retire', 'swarm_set_state', 'swarm_replay',
    ])],
      'round_id room_id topic members[] project_dir auto_dispatch?', ['wait_sec', num(0, 45)], 'auto_synthesize? member',
      ['stance', en(['approve', 'reject', 'modify', 'abstain'])], ['confidence', num(0.1, 1)], 'rationale blockers[] arena_id title spec_summary context_policy',
      ['risk_level', en(['low', 'medium', 'high', 'critical'])], ['max_review_rounds', int(1, 5)], ['budget_cap_usd', num(0)],
      'candidate_id agent_id model summary patch_ref premises[] premise_hashes[]', ['cost_usd', num(0)],
      'verifications#o[] reviewer_actor reviewer_family', ['critical_high_found', int(0)], ['medium_low_found', int(0)],
      'notes reason counter_evidence_ref actor status reveal_blind?', ['limit', int(1, 200)],
      'swarm_id goal handle sender reader recipient kind body ticket_id mode provider new_provider new_model verdict head_sha author verifier',
      'candidate_files[] mentions[] owned_paths[] files_modified[] mark_read? auto_nudge? rebased_on_main? require_cross_family?',
      ['max_workers', int(1, 16)], ['up_to_post_id', int(1)], ['compaction_count', int(0)]), ['action']),
  tool('collab_artifacts', 'Shared Artifact Vault (256 KB cap, automatic secret redaction, SHA-256 verification, TTL expiration): put, get, list, delete, or prune cross-agent deliverable artifacts.',
    fields(['action', en(['put', 'get', 'list', 'delete', 'prune'])], 'artifact_id room_id project name content mime_type author tags[]', ['ttl_hours', num(0, 2160)], ['limit', int(1, 100)]), ['action']),
  tool('collab_budget', 'Token & Call Budget Guardrail engine: configure daily_call_limit / daily_token_limit policies per global/agent/project scope (warn | downgrade | block), inspect policies, delete policies, or evaluate current 24h utilization.',
    fields(['action', en(['set', 'list', 'delete', 'evaluate'])], 'policy_id', ['scope_type', en(['global', 'agent', 'project'])], 'scope_id',
      ['daily_token_limit', int(100)], ['daily_call_limit', int(1)], ['soft_warn_pct', int(10, 99)], ['on_exceed', en(['warn', 'downgrade', 'block'])],
      'enabled? member project_dir'), ['action']),
  tool('collab_triggers', 'Safe local automation triggers plus v6 event-first routines, file-handoff War Rooms, and declarative Outcome Microapps.',
    fields(['action', en(['save', 'list', 'delete', 'run', 'routine_save', 'routine_trigger', 'routine_list', 'war_room_create', 'war_room_artifact', 'war_room_list', 'microapp_save', 'microapp_list'])],
      'trigger_id name', ['kind', en(['interval', 'event', 'manual'])], ['event_match', str('Event pattern, e.g. "task.completed".')],
      ['trigger_action', en(['self_check', 'self_heal_preview', 'hot_backup', 'skills_drift_check', 'prune_artifacts', 'reconcile_stale_claims', 'validate_merge_queue', 'sync_open_consensus', 'evolve_analyze', 'expire_stale_approvals', 'stuck_loop_scan'])],
      ['interval_sec', int(60, 86400)], 'enabled? routine_id title', ['trigger_mode', en(['event', 'cron'])], 'event_filter cron_expr',
      ['coalesce_window_ms', int(0)], ['budget_cap_usd', num(0)], 'action_payload{} paused? event_name', ['estimated_cost_usd', num(0)],
      'force? war_room_id chief_id governance_tier context_mode participants[]', ['slot', en(['spec', 'patch', 'test_report', 'audit', 'decision'])],
      'author file_path summary slug description source_sop schema{} data#o[] status', ['limit', int(1, 200)]), ['action']),
  tool('collab_webhooks', `SSRF-guarded HMAC-SHA256 webhooks (${[...VALID_WEBHOOK_FORMATS].join(' | ')}): list, save, delete, test.`,
    fields(['action', en(['list', 'save', 'delete', 'test'])], 'webhook_id name', ['format', en(['generic', 'slack', 'discord', 'feishu', 'dingtalk', 'telegram'])],
      'url', ['secret_env', str('Env variable name (*_SECRET | *_TOKEN | *_KEY) for HMAC signature.')], 'events[] enabled?'), ['action']),
  tool('collab_usage', 'Real-time cross-agent token, cost, cache, MCP audit, OTLP GenAI traces, Headroom compression, plus v6 cache flamegraph, fleet overview, and protocol convergence.',
    fields(['action', en(['live', 'summary', 'audit', 'traces', 'compress_context', 'cache_flamegraph', 'fleet_overview', 'protocols'])],
      'include_local_scan? batch_id task_id text', ['payload', { description: 'Optional JSON object or array to compress when action="compress_context".' }],
      ['mode', en(['auto', 'json', 'logs', 'diff', 'text'])], ['max_chars', int(256, 200000)], ['limit', int(1, 200)], ['_format', en(['json', 'toon'])]),
    null, { _meta: INLINE_CHAT_STRIP_META }),
  tool('collab_evolve', 'Self-Evolution & v6 Institution Compiler engine: record issues, tune router, dispatch upgrades, dogfood, compile/list/falsify institutions, and audit rule rot.',
    fields(['action', en(['record', 'list', 'analyze', 'apply_tuning', 'dispatch_upgrade', 'verify_upgrade', 'resolve', 'dogfood', 'compile_institution', 'list_institutions', 'falsify_institution', 'audit_rule_rot'])],
      ['base_url', str('Optional running dashboard base URL for action="dogfood".')],
      ['ephemeral', bool('Boot ephemeral local server on port 0 during action="dogfood".')],
      ['record_items', bool('Record dogfood issues into improvement_items (default true).')],
      'include_arch_health? item_id source category', ['severity', en(['critical', 'high', 'medium', 'low'])], 'project component title evidence_summary root_cause proposed_fix',
      ['status', en(['open', 'tuned', 'in_progress', 'ready_to_merge', 'applied', 'dismissed', 'active', 'falsified', 'all'])],
      'note project_dir member preset enqueue? sync_beads?', ['days', int(1, 365)], ['limit', int(1, 200)], 'approval_id institution_id',
      ['tier', en(['L1_hard_constraint', 'L2_automated_check', 'L3_prose_rule'])], 'trigger_pattern executable_check rationale source_decision_id reason actor',
      ['max_fp_rate', num(0, 1)], ['stale_days', int(1, 365)]), ['action']),
  tool('collab_graph', 'Dual-Graph engine: scan/rank repo assets, compute blast radius, run arch_health checks, manage exploration nodes/intents, detect stuck loops, distill bounded context.',
    fields(['action', en(['scan_assets', 'upsert_asset', 'link_assets', 'list_assets', 'rank_assets', 'blast_radius', 'arch_health', 'stuck_check', 'upsert_node', 'link_nodes', 'anchor', 'claim_intent', 'complete_intent', 'graph', 'coverage', 'distill'])],
      'project_dir project', ['max_files', int(1, 1000)], 'persist_scan? asset_id from_asset_id to_asset_id focus_assets[] focus_files[] target_assets[]',
      ['max_depth', int(1, 8)], ['window_minutes', int(5, 1440)], 'batch_id',
      ['kind', str(`Asset (${ASSET_KINDS.join('|')}) or Node (${EXPLORATION_NODE_KINDS.join('|')}).`)], 'name ref_path parent_asset_id',
      ['scope_status', en(['in_scope', 'out_of_scope', 'sensitive'])], 'mission_id node_id from_node_id to_node_id',
      ['relation', str(`Asset (${ASSET_EDGE_RELATIONS.join('|')}) or Exploration (${EXPLORATION_EDGE_RELATIONS.join('|')}).`)],
      ['anchor_role', en([...ANCHOR_ROLES])], 'title detail status', ['priority', int(0, 100)], ['severity', en(['critical', 'high', 'medium', 'low', 'info'])],
      'owner_agent linked_task_id verified_receipt_id dedupe_key', ['ttl_minutes', int(1, 240)], 'outcome_summary yielded_nodes#o[] receipt{} force?',
      ['max_chars', int(256, 8000)], ['limit', int(1, 500)]), ['action']),
  tool('collab_evidence', 'Record SHA-256 receipts, proof-gate findings, run deliverable anti-slop quality_audit, or scaffold DESIGN.md / SPEC.md.',
    fields(['action', en(['record', 'list', 'get', 'verify_finding', 'quality_audit', 'adversarial_brief', 'scaffold_design_md', 'scaffold_vibe_spec'])],
      'author_family reviewer_family strict_scope receipt_id finding_node_id mission_id project task_id node_id asset_id',
      ['kind', en([...RECEIPT_KINDS])], 'actor summary command_or_ref', ['exit_code', int()],
      'payload_text note project_dir files[] record_receipt? include_arch_health? strict?', ['preset', en([...Object.keys(DESIGN_PRESETS)])],
      'goal write? overwrite? output_path', ['limit', int(1, 200)]), ['action']),
  tool('collab_approvals', 'Execution Brakes, Approval Gates & v6 Governance Core: brakes, HITL approvals, constitutional charter, worthiness, CaMeL taint, escalation compression, fleet pause, and revision-bound approval tokens.',
    fields(['action', en(['save_brake', 'list_brakes', 'delete_brake', 'evaluate', 'request', 'list', 'approve', 'reject', 'approve_and_resume', 'expire', 'reconcile_merge', 'governance_overview', 'worthiness_check', 'taint_check', 'escalation_clusters', 'ingest_escalation', 'decide_escalation_cluster', 'toggle_fleet_pause', 'set_governance_tier', 'save_charter_rule', 'approval_bind'])],
      'task_id cleanup? allow_already_approved? brake_id name', ['kind', str(`Brake kind (${BRAKE_KINDS.join('|')}) or charter rule kind (never_do|guard).`)],
      'scope_project target_pattern action_types[]', ['risk_level', en([...RISK_LEVELS])], ['threshold', int(1, 500)], ['effect', en([...BRAKE_EFFECTS])],
      'reason enabled? approval_id', ['action_type', str(`Action type (${APPROVAL_ACTION_TYPES.join('|')} or custom revision-bound action).`)],
      'actor member role project_dir title prompt batch_id reserve_paths[] summary payload_sha256 payload_preview{} matched_brake_id',
      ['ttl_minutes', int(1, 1440)], 'decided_by note', ['status', en(['pending', 'approved', 'rejected', 'expired', 'consumed', 'open', 'decided', 'all'])],
      'enabled_only?', ['limit', int(1, 200)], 'root_cause counterfactual_value', ['reversibility', en(['reversible', 'partially_reversible', 'irreversible'])],
      ['estimated_agents', int(1)], 'content', ['source_kind', en(['trusted', 'workspace_untrusted', 'external_untrusted'])],
      ['severity', en(['critical', 'high', 'medium', 'low'])], 'cluster_key category worker_id chief_id detail items#o[] escalation_ids[]',
      ['decision', en(['approve', 'reject', 'defer', 'escalate', 'dismiss'])], 'compile_to_institution? paused? cascade_workers? tier rule_id scope',
      ['enforcement', en(['closed', 'warn', 'audit'])], 'pattern rationale plan_revision_sha payload{} requester_actor', ['ttl_ms', int(1000)]), ['action']),
]);

const coreToolNames = [
  'collab_cockpit', 'collab_roster', 'collab_plan', 'collab_dispatch',
  'collab_poll', 'collab_poll_batch', 'collab_record_handoff', 'collab_cancel',
  'collab_tasks', 'collab_room', 'collab_handoff_pack', 'collab_worktree_create',
  'collab_worktree_review', 'collab_worktree_verify', 'collab_worktree_merge', 'collab_usage',
];

export const MCP_PROFILES = Object.freeze({
  micro: [...FROZEN_MICRO_TOOLS],
  core: coreToolNames,
  cockpit: [
    ...coreToolNames,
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
    const names = Object.hasOwn(MCP_PROFILES, pName) ? MCP_PROFILES[pName] : null;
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

export function resolveEffectiveMcpScope({
  serverMaxProfile = undefined,
  reqProfile = null,
  serverAllowlist = null,
  reqAllowlist = null,
} = {}) {
  const norm = (p) => {
    const k = String(p || '').trim().toLowerCase();
    return Object.hasOwn(MCP_PROFILES, k) ? k : null;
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
  if (effReq === effServer && !Array.isArray(serverAllowlist) && !Array.isArray(reqAllowlist)) {
    return { profile: effServer, allowlist: null, server_max_profile: effServer };
  }
  const serverAllowedSet = new Set(getToolsForProfile(effServer, serverAllowlist).map((t) => t.name));
  return {
    profile: effReq,
    allowlist: getToolsForProfile(effReq, reqAllowlist).map((t) => t.name).filter((name) => serverAllowedSet.has(name)),
    server_max_profile: effServer,
  };
}
