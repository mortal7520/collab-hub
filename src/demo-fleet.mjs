/** Fictional fleet fixtures used by the local API and the offline workbench. */
export const DEMO_FLEET_MESSAGES = [
  ['demo.task.queue01', 'Scaffold release notes generator', '搭建发版说明生成器'],
  ['demo.task.run01', 'Audit worktree merge gate', '审计 Worktree 合并闸门'],
  ['demo.task.stall01', 'Reconcile flaky SSE reconnect test', '复现并核对 SSE 重连偶发失败'],
  ['demo.task.review01', 'Verify Kanban drag affordances', '核对 Kanban 拖拽可用性'],
  ['demo.task.done01', 'Ship FTS5 memory search', '交付 FTS5 记忆检索'],
  ['demo.task.done02', 'Prototype zero-dependency chart renderer', '零依赖图表渲染原型'],
  ['demo.prompt.queue01', 'Generate release notes from the CHANGELOG sections and write them to docs/release-notes.md.', '从 CHANGELOG 各章节生成发版说明并写入 docs/release-notes.md。'],
  ['demo.prompt.run01', 'Review the merge gate path for missing branch checks and report findings.', '审查合并闸门路径，检查缺失的分支校验并汇报结论。'],
  ['demo.prompt.stall01', 'Reproduce the flaky reconnect test and reconcile the failing assertions.', '复现偶发的重连测试并核对失败断言。'],
  ['demo.prompt.review01', 'Verify keyboard and pointer affordances for moving cards between Kanban columns.', '核对在 Kanban 列之间移动卡片的键盘与指针交互。'],
  ['demo.prompt.done01', 'Implement ranked full-text search over memory notes with highlight snippets.', '为记忆笔记实现带高亮片段的排序全文检索。'],
  ['demo.prompt.done02', 'Prototype a canvas chart renderer with no third-party dependencies.', '原型一个不依赖任何第三方库的 canvas 图表渲染器。'],
  ['demo.result.done01', 'Implemented ranked FTS5 search with highlight snippets.', '已实现带高亮片段的 FTS5 排序检索。'],
  ['demo.err.harness', 'No heartbeat for 180s', '180 秒内未收到心跳'],
  ['demo.err.receipt', ''],
  ['demo.err.scope', 'Scope exceeded: the chart engine is outside the v1.2 range', '范围超限：图表引擎超出 v1.2 边界'],
  ['demo.member.atlas', 'Responding (demo fixture)', '响应正常（演示样本）'],
  ['demo.member.beacon', 'Idle (demo fixture)', '空闲（演示样本）'],
  ['demo.member.cipher', 'Baton attached (demo fixture)', 'Baton 已挂载（演示样本）'],
  ['demo.member.delta', 'Cooling down after harness timeouts (demo fixture)', '因 harness 超时冷却中（演示样本）'],
  ['demo.member.deltaReason', 'Repeated harness timeouts (demo fixture)', 'harness 反复超时（演示样本）'],
];

const english = Object.fromEntries(DEMO_FLEET_MESSAGES);

function translateForApi(key) {
  if (key === 'demo.err.scope') return 'Scope exceeded: chart engine out of v1.1 range';
  return english[key];
}

export function buildDemoFleet(at, PROJECT, t = translateForApi) {
  const demoTasks = [
    {
      task_id: 'demo-queue-01', batch_id: 'demo-batch-01', parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'beacon', role: 'implementer', channel: 'generic-cli',
      title: t('demo.task.queue01'), prompt: t('demo.prompt.queue01'),
      state: 'dispatched', external_id: null, session_id: 'demo-session-01', reply_generation: 0,
      payload_sha256: null, worktree_path: null, branch_name: null, mail_message_id: null, dispatch_token: null,
      attempted_at: at(9), result_text: null, evidence: null, error_code: null, error_message: null, meta: {},
      created_at: at(11), updated_at: at(9), completed_at: null,
    },
    {
      task_id: 'demo-run-01', batch_id: 'demo-batch-01', parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'cipher', role: 'reviewer', channel: 'dsh-baton',
      title: t('demo.task.run01'), prompt: t('demo.prompt.run01'),
      state: 'running', external_id: null, session_id: 'demo-session-02', reply_generation: 0,
      payload_sha256: null, worktree_path: '/workspace/worktrees/demo-verify-gate', branch_name: 'collab/demo/verify-gate',
      mail_message_id: null, dispatch_token: null, attempted_at: at(7), result_text: null, evidence: null,
      error_code: null, error_message: null, meta: {}, created_at: at(8), updated_at: at(3), completed_at: null,
    },
    {
      task_id: 'demo-stall-01', batch_id: 'demo-batch-02', parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'delta', role: 'tester', channel: 'muse-tailnet',
      title: t('demo.task.stall01'), prompt: t('demo.prompt.stall01'),
      state: 'stalled', external_id: null, session_id: 'demo-session-03', reply_generation: 0,
      payload_sha256: null, worktree_path: null, branch_name: null, mail_message_id: null, dispatch_token: null,
      attempted_at: at(26), result_text: null, evidence: null, error_code: 'harness_down',
      error_message: t('demo.err.harness'), meta: {}, created_at: at(30), updated_at: at(24), completed_at: null,
    },
    {
      task_id: 'demo-review-01', batch_id: 'demo-batch-02', parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'atlas', role: 'reviewer', channel: 'openai-http',
      title: t('demo.task.review01'), prompt: t('demo.prompt.review01'),
      state: 'uncertain', external_id: null, session_id: 'demo-session-04', reply_generation: 0,
      payload_sha256: null, worktree_path: null, branch_name: null, mail_message_id: null, dispatch_token: null,
      attempted_at: at(21), result_text: null, evidence: null, error_code: 'receipt_missing',
      error_message: null, meta: {}, created_at: at(23), updated_at: at(19), completed_at: null,
    },
    {
      task_id: 'demo-done-01', batch_id: null, parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'atlas', role: 'reviewer', channel: 'openai-http',
      title: t('demo.task.done01'), prompt: t('demo.prompt.done01'),
      state: 'completed', external_id: 'msg_demo_01', session_id: 'demo-session-05', reply_generation: 1,
      payload_sha256: null, worktree_path: null, branch_name: null, mail_message_id: null, dispatch_token: null,
      attempted_at: at(95), result_text: t('demo.result.done01'), evidence: null, error_code: null,
      error_message: null, meta: {}, created_at: at(120), updated_at: at(88), completed_at: at(88),
    },
    {
      task_id: 'demo-done-02', batch_id: null, parent_task_id: null, depends_on: [],
      project_dir: PROJECT, member: 'beacon', role: 'implementer', channel: 'generic-cli',
      title: t('demo.task.done02'), prompt: t('demo.prompt.done02'),
      state: 'failed', external_id: null, session_id: 'demo-session-06', reply_generation: 0,
      payload_sha256: null, worktree_path: null, branch_name: null, mail_message_id: null, dispatch_token: null,
      attempted_at: at(150), result_text: null, evidence: null, error_code: 'scope_rejected',
      error_message: t('demo.err.scope'), meta: {}, created_at: at(160), updated_at: at(144), completed_at: at(144),
    },
  ];

  const member = (spec) => ({
    member: spec.member, name: spec.name, driver: spec.driver, builtin: spec.builtin,
    channel: spec.channel, state: spec.state, raw_state: spec.raw, is_stale: false, age_s: spec.age,
    in_cooldown: Boolean(spec.cooldown), cli_in_cooldown: false,
    cooldown_channel: spec.cooldown ? spec.channel : null, cooldown_until: spec.cooldown ? at(-0.7) : null,
    cooldown_remaining_s: spec.cooldown || 0, cooldown_reason: spec.cooldown ? t('demo.member.deltaReason') : null,
    sessions: [], detail: t(spec.detailKey), checked_at: at(spec.checked), roles: spec.roles,
    capabilities: spec.capabilities, config: {},
  });

  const demoMembers = [
    member({ member: 'atlas', name: 'Atlas', driver: 'openai-http', builtin: false, channel: 'openai-http', state: 'online', raw: 'online', age: 12, checked: 1, detailKey: 'demo.member.atlas', roles: ['reviewer', 'coordinator'], capabilities: ['review', 'summarize'] }),
    member({ member: 'beacon', name: 'Beacon', driver: 'generic-cli', builtin: false, channel: 'generic-cli', state: 'idle', raw: 'idle', age: 45, checked: 2, detailKey: 'demo.member.beacon', roles: ['implementer'], capabilities: ['implement'] }),
    member({ member: 'cipher', name: 'Cipher', driver: 'dsh-baton', builtin: true, channel: 'dsh-baton', state: 'online', raw: 'online', age: 8, checked: 1, detailKey: 'demo.member.cipher', roles: ['reviewer', 'implementer'], capabilities: ['review', 'verify'] }),
    member({ member: 'delta', name: 'Delta', driver: 'muse-tailnet', builtin: true, channel: 'muse-tailnet', state: 'cooldown', raw: 'idle', age: 300, checked: 5, detailKey: 'demo.member.delta', cooldown: 42, roles: ['tester'], capabilities: ['test'] }),
  ];

  return {
    mail_hub: { ok: true, status: 200, server: 'mcp-agent-mail', version: '1.4.2', url: '/mail' },
    toolkit: {
      cass: { installed: true, purpose: 'Cross-agent session search' },
      ast_grep: { installed: true, purpose: 'Structural code search' },
      repomix: { installed: true, purpose: 'Repository context packing' },
      markitdown: { installed: true, purpose: 'Document to Markdown conversion' },
      beads: { installed: false, purpose: 'Task dependency graph (optional)' },
    },
    metrics: {
      agents_ready: 3, agents_total: 4, tasks_total: 6, tasks_completed: 1, tasks_active: 1,
      tasks_stalled: 2, tasks_failed: 1, active_worktrees: 1, memory_notes: 2,
      cass_conversations: 128, cass_messages: 4310,
    },
    members: demoMembers,
    batches: [
      { batch_id: 'demo-batch-01', total: 3, counts: { dispatched: 1, running: 1, completed: 1 }, all_terminal: false, all_succeeded: false, has_stalled: false, has_failures: false, latest_at: at(3) },
      { batch_id: 'demo-batch-02', total: 2, counts: { stalled: 1, uncertain: 1 }, all_terminal: false, all_succeeded: false, has_stalled: true, has_failures: true, latest_at: at(19) },
    ],
    tasks: demoTasks,
    worktrees: [{
      task_id: 'demo-run-01', branch_name: 'collab/demo/verify-gate', member: 'cipher',
      worktree_path: '/workspace/worktrees/demo-verify-gate', wsl_path: '/workspace/worktrees/demo-verify-gate',
      repo_dir: PROJECT, base_ref: 'main', state: 'active', verify_status: 'passed',
      verified_head_sha: 'a1b2c3d4e5f6', verify_summary: 'node-test: passed (4200ms)',
      created_at: at(8), updated_at: at(3),
    }],
    live_usage: {
      scanned_at: at(0),
      privacy_note: 'metadata_only_no_prompts',
      totals: {
        connected_agents: 6,
        active_agents: 4,
        today_tokens: 412800,
        total_7d_tokens: 1894500,
        est_cost_usd_today: 2.18,
        est_cost_usd_7d: 9.84,
        tokens_per_min: 1420,
        mcp_calls_total: 186,
      },
      hourly_buckets: [14, 18, 9, 4, 2, 1, 3, 12, 34, 48, 62, 55, 42, 51, 68, 74, 82, 91, 64, 58, 77, 89, 104, 118].map((v) => v * 1200),
      agents: [
        { agent_id: 'claude-code', name: 'Claude Code', status: 'active', sources: ['mcp', 'local-jsonl'], transport: 'stdio', profile: 'cockpit', last_tool: 'collab_cockpit', last_model: 'claude-sonnet-4', mcp_calls: 64, today_tokens: 168400, total_7d_tokens: 742000, est_cost_usd_today: 0.92, est_cost_usd_7d: 4.15, tokens_per_min: 620, last_seen_at: at(0) },
        { agent_id: 'codex', name: 'Codex', status: 'active', sources: ['mcp', 'local-jsonl', 'tasks'], transport: 'stdio', profile: 'full', last_tool: 'collab_worktree_verify', last_model: 'gpt-5-codex', mcp_calls: 49, today_tokens: 124600, total_7d_tokens: 589000, est_cost_usd_today: 0.74, est_cost_usd_7d: 3.42, tokens_per_min: 480, last_seen_at: at(1) },
        { agent_id: 'antigravity', name: 'Antigravity', status: 'active', sources: ['mcp', 'tasks'], transport: 'stdio', profile: 'full', last_tool: 'collab_room', last_model: 'gemini-2.5-pro', mcp_calls: 38, today_tokens: 68200, total_7d_tokens: 312000, est_cost_usd_today: 0.31, est_cost_usd_7d: 1.48, tokens_per_min: 210, last_seen_at: at(1) },
        { agent_id: 'cursor', name: 'Cursor', status: 'active', sources: ['mcp'], transport: 'http', profile: 'core', last_tool: 'collab_handoff_pack', last_model: 'claude-sonnet-4', mcp_calls: 21, today_tokens: 29400, total_7d_tokens: 141000, est_cost_usd_today: 0.14, est_cost_usd_7d: 0.56, tokens_per_min: 110, last_seen_at: at(2) },
        { agent_id: 'windsurf', name: 'Windsurf', status: 'recent', sources: ['mcp'], transport: 'http', profile: 'cockpit', last_tool: 'collab_skills_hub', last_model: 'swe-1', mcp_calls: 9, today_tokens: 14800, total_7d_tokens: 71500, est_cost_usd_today: 0.05, est_cost_usd_7d: 0.19, tokens_per_min: 0, last_seen_at: at(28) },
        { agent_id: 'cline', name: 'Cline', status: 'recent', sources: ['mcp'], transport: 'stdio', profile: 'core', last_tool: 'collab_usage', last_model: 'deepseek-r1', mcp_calls: 5, today_tokens: 7400, total_7d_tokens: 39000, est_cost_usd_today: 0.02, est_cost_usd_7d: 0.04, tokens_per_min: 0, last_seen_at: at(95) },
      ],
    },
  };
}
