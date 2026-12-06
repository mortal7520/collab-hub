import { buildDemoFleet } from './demo-fleet.mjs';

const demoTel = (total, completed, avg_latency_ms, prompt_tokens, completion_tokens) => ({
  total, completed, success_rate: Number((completed / total).toFixed(3)), avg_latency_ms, total_tokens: prompt_tokens + completion_tokens, prompt_tokens, completion_tokens,
});
const demoHerd = (member, name, channel, status, status_color, current_task_id, branch, one_liner, done, total, mins) => ({
  member, name, channel, status, status_color, current_task_id, branch, one_liner, step_pips: { done, total }, elapsed_ms: mins * 60000,
});
const demoCal = (member, category, attempts, completed, failed, delta) => ({ member, category, attempts, completed, failed, delta });
const demoNote = (slug, title, author, tags, preview, updated_at, content) => ({
  project: 'collab-demo', slug, title, author, tags, preview, file_path: `/workspace/.collabhub/memory/demo/${slug}.md`, updated_at, content,
});
const demoMq = (id, task_id, branch_name, head_sha, priority, status, member, check_summary, conflict_files, updated_at) => ({
  id, task_id, repo_dir: '/workspace/collab-demo', branch_name, head_sha, base_ref: 'main', priority, status, member, verify_status: 'passed', check_summary, conflict_files, updated_at,
});

// Pure in-memory fixture: no DB, no probe, no filesystem, path-neutral (/workspace/...).
export function buildDemoOverview() {
  const nowMs = Date.now(), at = (mins) => new Date(nowMs - mins * 60000).toISOString(), DEMO_PROJECT = '/workspace/collab-demo';
  return {
    demo: true, generated_at: new Date(nowMs).toISOString(), ...buildDemoFleet(at, DEMO_PROJECT),
    telemetry: {
      agents: {
        atlas: demoTel(24, 22, 5200, 151000, 63000), beacon: demoTel(18, 14, 7400, 110000, 46000),
        cipher: demoTel(31, 29, 3900, 190000, 78000), delta: demoTel(9, 6, 8100, 61000, 27000),
      },
      total_tokens: 726000,
    },
    notes: [
      demoNote('release-checklist', 'v1.1 release checklist', 'atlas', 'release,checklist', '- Verify asset allowlist\n- Confirm CSP has no unsafe-inline scripts', at(40),
        '# v1.1 release checklist\n\n## Static assets\n\n- Verify asset allowlist\n- Confirm CSP has no unsafe-inline scripts\n- Check that every file under `public/` ships with an explicit content type\n\n## Smoke test\n\n```bash\nnode --test test/collab-hub.test.mjs\n```\n\nFinish the checklist before tagging the release.'),
      demoNote('dag-conventions', 'DAG authoring conventions', 'cipher', 'dag,conventions', 'Keep steps idempotent; declare depends_on explicitly.', at(75),
        '# DAG authoring conventions\n\nKeep steps idempotent; declare depends_on explicitly.\n\n## Rules\n\n- One step, one observable outcome.\n- Declare `depends_on` explicitly — never rely on declaration order.\n- A failed step stops its descendants, not its siblings.\n\n## Example\n\n```json\n{ "id": "verify", "depends_on": ["build"] }\n```'),
    ],
    self_improve: { health_score: 84, overall: 'degraded', findings_count: 2, healable_count: 2, active_lessons: 2, last_heal_at: at(30) },
    evolution: {
      counts: { open: 2, tuned: 1, in_progress: 1, ready_to_merge: 0, applied: 2, dismissed: 0 }, open_total: 3, applied_total: 3, calibrated_pairs: 4, top_items: [],
      calibrations: [demoCal('codex', 'security_audit', 12, 12, 0, 8), demoCal('agy', 'frontend_ui', 10, 9, 1, 5), demoCal('dsh', 'linux_ops', 9, 9, 0, 6), demoCal('muse', 'research', 7, 6, 1, 3)],
    },
    mcp_hub_summary: { servers_count: 4, registered_count: 3, clients_detected: 3, synced_pairs: 9, drift_count: 1, cached_tools_total: 14 },
    merge_queue: [
      demoMq(1, 'demo-wt-01', 'collab/demo/verify-gate', 'a1b2c3d4e5f6', 10, 'ready', 'cipher', 'Clean speculative merge onto main (HEAD a1b2c3d4e5)', [], at(2)),
      demoMq(2, 'demo-wt-02', 'collab/demo/stream-router', 'f9e8d7c6b5a4', 20, 'conflict', 'beacon', 'Collides with preceding queued branch on src/router.mjs', ['src/router.mjs'], at(1)),
    ],
    worktree_comments_open: 2,
    dual_graph: { total_assets: 14, in_scope_assets: 14, covered_assets: 8, in_progress_assets: 3, flagged_assets: 1, unexplored_assets: 2, coverage_pct: 64 },
    approvals: { pending: 2, approved: 4, rejected: 0, expired: 0, consumed: 3 },
    stuck_loops: { stuck: false, count: 0, critical_count: 0, high_count: 0 },
    glance: {
      generated_at: new Date(nowMs).toISOString(),
      counts: { needs_you: 2, working: 1, idle: 1, offline: 0, queued_merges: 2, open_improvements: 2 },
      attention_queue: [
        { kind: 'approval', id: 'apr_demo_01', task_id: 'demo-review-01', agent: 'atlas', risk: 'medium', one_liner: 'Verify Kanban drag affordances', wait_ms: 19 * 60000, actions: ['approve', 'reject', 'open'] },
        { kind: 'stalled_task', id: 'demo-stall-01', task_id: 'demo-stall-01', agent: 'delta', risk: 'high', one_liner: 'No heartbeat for 180s on reconnect test', wait_ms: 24 * 60000, actions: ['open', 'resolve'] },
      ],
      herd: [
        demoHerd('cipher', 'Cipher', 'dsh-baton', 'working', 'amber', 'demo-run-01', 'collab/demo/verify-gate', 'Run verify gate and SSE test suite', 3, 5, 3),
        demoHerd('beacon', 'Beacon', 'generic-cli', 'working', 'amber', 'demo-queue-01', 'collab/demo/stream-router', 'Scaffold release notes generator', 2, 4, 9),
        demoHerd('atlas', 'Atlas', 'openai-http', 'needs_you', 'red', 'demo-review-01', null, 'Waiting for approval: Verify Kanban drag affordances', 4, 5, 19),
        demoHerd('delta', 'Delta', 'muse-tailnet', 'blocked', 'red', 'demo-stall-01', null, 'Reconcile flaky SSE reconnect test (stalled)', 1, 3, 24),
      ],
      compact_text: 'NEEDS YOU: 2 | working 2 | idle 0 | offline 0 | merges 2',
    },
  };
}
