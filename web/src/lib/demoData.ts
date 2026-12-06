import { classifyTaint } from '../../../src/taint-classifier.mjs';
import type { BlastRadiusResponse, EvidenceReceiptRow, ReviewInbox, TaskRow, TaskStepRow, TaskStepStats, UiLayoutState, V5TopologyEdge, V5TopologyNode, V5TopologyPayload, WorktreeCommentRow, WorktreeDiffFile, WorktreeDiffManifest, WorktreeFileDiffPayload } from './types';

function rows<T = Record<string, unknown>>(keys: readonly string[], data: ReadonlyArray<readonly unknown[]>): T[] {
  return data.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i]]))) as T[];
}

export const DEMO_TIER_CONFIGS: Record<string, Record<string, unknown>> = Object.fromEntries(
  rows(['tier', 'label', 'tfva_budget_sec', 'max_process_tax_pct', 'max_review_rounds', 'blind_passes', 'rebuttals', 'require_worthiness_gate', 'escalation_clustering'], [
    ['tier_1_fast_lane', 'Tier 1: 1-3 Fast Lane', 90, 10, 1, 0, 0, false, false],
    ['tier_2_risk_gated', 'Tier 2: 4-30 Auto-Risk-Gated', 180, 20, 2, 1, 1, false, true],
    ['tier_3_org_scale', 'Tier 3: 30-3,000 Org Compression', 300, 15, 2, 2, 1, true, true],
  ]).map((c) => [String(c.tier), c]),
);

const TEST_FILE_RE = /(^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function runDemoTamperScan(diffText: string) {
  const lines = String(diffText || '').split(/\r?\n/);
  const findings: Array<{ rule: string; severity: string; file: string; line: number; snippet: string }> = [];
  let file = 'test/sample.test.mjs';
  let inTest = !lines.some((l) => l.startsWith('+++ b/') || l.startsWith('--- a/'));
  let removed = 0;
  let added = 0;
  lines.forEach((line, idx) => {
    if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
      file = line.slice(6).trim();
      inTest = TEST_FILE_RE.test(file);
      return;
    }
    if (!inTest) return;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      if (/\b(?:it|test|describe)\.skip\s*\(|\btest\.todo\s*\(|skipped\s*:\s*true/.test(code)) findings.push({ rule: 'skipped_test_added', severity: 'high', file, line: idx + 1, snippet: code.trim().slice(0, 120) });
      if (/\/\/\s*(?:assert\.|expect\()/.test(code)) findings.push({ rule: 'commented_out_assertion', severity: 'high', file, line: idx + 1, snippet: code.trim().slice(0, 120) });
      if (/\b(?:assert\.|expect\()/.test(code)) added += 1;
    } else if (line.startsWith('-') && !line.startsWith('---') && /\b(?:assert\.|expect\()/.test(line.slice(1))) {
      removed += 1;
    }
  });
  if (removed > added && removed >= 2) findings.push({ rule: 'net_assertions_removed', severity: 'medium', file, line: 1, snippet: `Removed ${removed} assertions while adding ${added}` });
  const severity = findings.some((f) => f.severity === 'high') ? 'high' : findings.length > 0 ? 'medium' : 'none';
  return { tampered: findings.length > 0, severity, findings_count: findings.length, findings: findings.slice(0, 20) };
}

export const runDemoTaintScan = (content: string, sourceKind = 'external_untrusted') => classifyTaint(String(content ?? ''), sourceKind || 'external_untrusted');

export const DEMO_MCP_TOOLS = rows<{ server: string; name: string; description: string }>(['server', 'name', 'description'], [
  ['collab-hub', 'collab_plan', 'Route work across 5 agent lanes and emit structured work-orders.'],
  ['collab-hub', 'collab_dispatch', 'Dispatch a task to a target AI assistant with optional Git worktree isolation.'],
  ['collab-hub', 'collab_graph', 'Compute PageRank repo map, 1-2 hop blast radius, and architecture health.'],
  ['collab-hub', 'collab_room', 'Claim, renew, release, and promote path leases inside a shared collaboration room.'],
  ['collab-hub', 'collab_evidence', 'Record SHA-256 verification receipts and run strict deliverable quality audits.'],
  ['collab-hub', 'collab_approvals', 'Inspect, pause, approve, or reject safety brake gates.'],
  ['collab-hub', 'collab_memory_write', 'Write governed project memory with trust tiers and lineage.'],
  ['collab-hub', 'collab_worktree_verify', 'Run verification tests inside an isolated Git worktree branch.'],
  ['collab-hub', 'collab_merge_queue', 'Validate and process verified branches through the serialized merge queue.'],
  ['github', 'search_code', 'Search code symbols and snippets across GitHub repositories.'],
  ['github', 'pull_request_read', 'Inspect pull request diffs, review threads, and CI status checks.'],
  ['github', 'list_commits', 'List recent commit history for a repository branch.'],
  ['context7', 'resolve-library-id', 'Resolve a package name to a Context7 library identifier.'],
  ['context7', 'query-docs', 'Fetch up-to-date API documentation snippets for a resolved library.'],
]);

export const DEMO_GUIDES = rows<{ id: string; name: string; topic: string; tags: string[]; when_to_use: string; path: string }>(['id', 'name', 'topic', 'tags', 'when_to_use', 'path'], [
  ['ui-tokens', 'Monochrome Design Tokens', 'ui-design', ['linear', 'vercel'], 'Obsidian dark & crisp hairline card tokens', 'DESIGN.md'],
  ['motion-rules', 'Spring Drawer & Motion Budget', 'motion-ui', ['motion', 'accessibility'], 'Sub-260ms drawer springs and 0ms cmdk', 'web/src/styles/app.css'],
  ['copy-craft', 'Bilingual Engineering Copy Craft', 'copywriting', ['docs', 'i18n'], 'Direct technical prose across EN and ZH', 'README.md'],
]);

const GRAPH_ASSETS = rows<{ asset_id: string; name: string; ref_path: string; pagerank: number }>(['asset_id', 'name', 'ref_path', 'pagerank'], [
  ['ast_1', 'dashboard.mjs', 'src/dashboard.mjs', 0.94],
  ['ast_2', 'collab-v4.mjs', 'src/collab-v4.mjs', 0.86],
  ['ast_3', 'routes-v4.mjs', 'src/routes-v4.mjs', 0.78],
  ['ast_4', 'db.mjs', 'src/db.mjs', 0.98],
  ['ast_5', 'TodayView.tsx', 'web/src/views/TodayView.tsx', 0.72],
]).map((a) => ({ ...a, kind: 'module', scope_status: 'in_scope' }));

const GRAPH_EDGES = rows(['from_asset_id', 'to_asset_id', 'relation'], [
  ['ast_1', 'ast_3', 'calls'],
  ['ast_3', 'ast_2', 'depends_on'],
  ['ast_2', 'ast_4', 'queries'],
  ['ast_1', 'ast_4', 'queries'],
  ['ast_5', 'ast_1', 'fetches'],
]);

const DEMO_GRAPH = { assets: GRAPH_ASSETS, edges: GRAPH_EDGES, asset_edges: GRAPH_EDGES };

export const DEMO_STATIC: Record<string, unknown> = {
  '/api/health': { ok: true, version: '8.0.0', uptime_sec: 1420, db: 'demo' },
  '/api/artifacts': { artifacts: [] },
  '/api/webhooks': { webhooks: [] },
  '/api/triggers': { triggers: [{ trigger_id: 'trg_1', name: 'quiet-self-check', kind: 'interval', action: 'self_check', interval_sec: 900, enabled: true }] },
  '/api/recipes': { recipes: [{ recipe_id: 'team-sprint', name: 'Team Sprint', description: '5-lane squad build + cross-family review', template: 'Plan -> Build -> Verify -> Review' }] },
  '/api/doctor': { overall: 'healthy', pass_count: 8, total_checks: 8, checks: rows(['id', 'status', 'detail'], [['sqlite_integrity', 'pass', 'integrity=ok'], ['agent_mail_hub', 'pass', 'mcp-agent-mail v0.3.41 online'], ['agent_roster', 'pass', '5/5 ready']]) },
  '/api/setup/plan': { ok: true, dry_run: true, profile: 'cockpit', detected_clients: rows(['id', 'name', 'exists', 'server_count', 'will_sync'], [['claude-code', 'Claude Code', true, 3, true], ['codex', 'Codex', true, 2, true], ['antigravity', 'Antigravity', true, 3, true], ['cursor', 'Cursor', false, 0, false]]), target_clients: ['claude-code', 'codex', 'antigravity'] },
  '/api/skills-hub': { skills: rows(['name', 'title', 'description', 'canonical_client', 'secret_inline'], [['anti-slop-ui-craft', 'Anti-Slop UI Craft', 'DESIGN.md tokens and pre-delivery visual gates', 'claude', false], ['vibe-coding-engineering-spec', 'Engineering Spec Loop', 'OpenSpec contract and verification checklist', 'antigravity', false], ['humanizer-copy-craft', 'Humanizer Copy', 'Direct plain prose without AI cliches', 'codex', false]]) },
  '/api/graph/assets': DEMO_GRAPH,
  '/api/graph/overview': DEMO_GRAPH,
  '/api/graph/rank': { ranked: [...GRAPH_ASSETS].sort((a, b) => Number(b.pagerank) - Number(a.pagerank)).map((a) => ({ asset_id: a.asset_id, rank_score: a.pagerank })) },
  '/api/graph/arch-health': { circular_count: 0, cycles: [], hotspots: [{ file: 'src/dashboard.mjs', name: 'createDashboardServer', complexity: 32, lines: 1840 }, { file: 'src/worktree.mjs', name: 'mergeWorktree', complexity: 18, lines: 190 }], god_modules: [{ file: 'src/db.mjs', name: 'db.mjs', fan_out: 22 }, { file: 'src/collab-v4.mjs', name: 'collab-v4.mjs', fan_out: 14 }], duplicates: [] },
  '/api/v5/worktrees/preflight': { checked_at: new Date().toISOString(), worktrees_checked: 2, pairs_checked: 1, base_conflicts: [], pair_conflicts: [{ worktree_a: { task_id: 'demo-run-01', branch_name: 'collab/fix/rate-limiter', member: 'codex' }, worktree_b: { task_id: 'demo-ui-02', branch_name: 'collab/ui/inbox-drawer', member: 'claude' }, kind: 'merge_tree_conflict', conflict_files: ['src/dashboard.mjs'], error: null }], total_conflicts: 1, status: 'conflict' },
  '/api/quality/audit': { project: 'collab-demo', scanned_files: 148, score: 96, grade: 'A', verdict: 'pass', strict: true, summary: 'Quality pass (96/100, grade A) across 148 files: 0 critical, 0 high, 0 medium, 1 low.', counts: { critical: 0, high: 0, medium: 0, low: 1, total: 1 }, dimensions: { engineering_completeness: { score: 98, findings: 0 }, ui_anti_slop: { score: 100, findings: 0 }, copy_humanizer: { score: 100, findings: 0 }, proof_and_review: { has_tests: true, recent_receipts_count: 6 } } },
  '/api/system/evolve': { summary: { counts: { open: 1, tuned: 1, in_progress: 0, ready_to_merge: 0, applied: 2, dismissed: 0 }, open_total: 1, applied_total: 3, calibrated_pairs: 4 }, items: [{ item_id: 'imp_demo_1', source: 'merge_conflict', category: 'merge_conflict', severity: 'medium', component: 'src/dashboard.mjs', title: 'Run speculative merge-tree preflight before queuing dashboard edits', status: 'open', proposed_fix: 'Claim path lease in room before starting parallel branch edits.', created_at: new Date().toISOString() }, { item_id: 'imp_demo_2', source: 'verify_gate', category: 'reliability', severity: 'low', component: 'test/v5-wave3-core.test.mjs', title: 'Ignore transient directory metadata ticks inside Windows fs.watch', status: 'applied', proposed_fix: 'Guard directory stats inside createWorktreeWatcher.', created_at: new Date().toISOString() }] },
};

const mkFile = (path: string, additions: number, deletions: number, risk: WorktreeDiffFile['risk'], risk_reason: string, open_comments = 0, resolved_comments = 0): WorktreeDiffFile => ({
  path, prev_path: null, status: 'modified', additions, deletions, binary: false, risk, risk_reason, open_comments, sent_comments: 0, resolved_comments,
});

export function buildDemoComments(taskId: string): WorktreeCommentRow[] {
  const now = new Date().toISOString();
  return taskId === 'demo-ui-02'
    ? [{ id: 201, task_id: taskId, file_path: 'web/src/components/DiffReviewPane.tsx', line_no: 8, side: 'new', author: 'reviewer', body: 'Verify WCAG AA contrast for muted tokens in light theme.', status: 'open', created_at: now }]
    : [
        { id: 101, task_id: taskId, file_path: 'src/routes-v4.mjs', line_no: 12, side: 'new', author: 'reviewer', body: 'Confirm HTTP 409 response includes lock reason code for UI retry state.', status: 'open', created_at: now },
        { id: 102, task_id: taskId, file_path: 'test/v4-collab-core.test.mjs', line_no: 6, side: 'new', author: 'muse', body: 'Checked assertions remain strict without test skip flags.', status: 'resolved', created_at: now },
      ];
}

export function buildDemoWorktreeManifest(taskId: string): WorktreeDiffManifest {
  const isUi = taskId === 'demo-ui-02';
  const files = isUi
    ? [mkFile('web/src/components/DiffReviewPane.tsx', 9, 2, 'medium', 'UI interaction component', 1), mkFile('src/dashboard.mjs', 5, 2, 'high', 'HTTP security & SSE surface')]
    : [mkFile('src/routes-v4.mjs', 11, 4, 'high', 'HTTP route & lock guard surface', 1), mkFile('test/v4-collab-core.test.mjs', 7, 1, 'high', 'Test suite file (auto tamper check)', 0, 1), mkFile('src/collab-v4.mjs', 4, 2, 'medium', 'Core coordination module')];
  return {
    task_id: taskId || 'demo-run-01', member: isUi ? 'claude' : 'codex', branch_name: isUi ? 'collab/ui/inbox-drawer' : 'collab/fix/rate-limiter',
    base_ref: 'main', head_sha: isUi ? '9f4a21c8e70b4d12aa90' : '3c82b1d70e11a8c44521', reviewed_head_sha: null,
    verified_head_sha: isUi ? null : '3c82b1d70e11a8c44521', verify_status: isUi ? 'pending' : 'passed', review_status: 'unreviewed',
    exists: true, dirty: isUi, files_count: files.length, total_additions: isUi ? 14 : 22, total_deletions: isUi ? 4 : 7, files,
    commits: isUi ? ['9f4a21c refine contrast borders and focus rings'] : ['3c82b1d enforce HTTP 409 lock guard on terminal tasks', 'a91c040 add typed handoff schema contract assertions'],
    tamper_scan: { tampered: false, severity: 'none', findings_count: 0, findings: [], files_checked: isUi ? 0 : 1 },
  };
}

const FILE_SNIPPETS: Array<[string, string, string]> = [
  ['test/v4-collab-core.test.mjs', `test('steer guard accepts active tasks', async () => {\n  const res = await steerTask(db, { taskId: 't_1', instruction: 'focus' });\n  assert.equal(res.status, 'pending');\n});\n`, `test('steer guard returns HTTP 409 on locked terminal state', async () => {\n  const res = await apiSteer(db, { taskId: 't_done', instruction: 'focus' });\n  assert.equal(res.statusCode, 409);\n  assert.equal(res.code, 'TASK_LOCKED');\n  assert.equal(res.retryable, false);\n});\n`],
  ['DiffReviewPane.tsx', `export function ReviewBanner({ status }: { status: string }) {\n  return <span className="text-zinc-500">{status}</span>;\n}\n`, `export function ReviewBanner({ status }: { status: string }) {\n  const tone = status === 'reviewed_current'\n    ? 'text-emerald-700 dark:text-emerald-300'\n    : 'text-amber-700 dark:text-amber-300';\n  return <span className={\`font-mono text-xs \${tone}\`}>{status}</span>;\n}\n`],
  ['', `export async function handleSteerRoute(req, res, db, parsed) {\n  const note = await steerTask(db, { taskId: parsed.task_id, instruction: parsed.instruction });\n  return sendJson(res, 200, { ok: true, note });\n}\n`, `const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled']);\n\nexport async function handleSteerRoute(req, res, db, parsed) {\n  const task = getTask(db, parsed.task_id);\n  if (!task) return sendJson(res, 404, { error: 'Task not found' });\n  if (TERMINAL_STATES.has(task.state)) {\n    return sendJson(res, 409, { error: 'Task is already terminal and locked for steering', code: 'TASK_LOCKED', state: task.state });\n  }\n  const note = await steerTask(db, { taskId: parsed.task_id, instruction: parsed.instruction });\n  return sendJson(res, 200, { ok: true, note });\n}\n`],
];

export function buildDemoWorktreeFileDiff(taskId: string, filePath: string): WorktreeFileDiffPayload {
  const [, oldContent, newContent] = FILE_SNIPPETS.find(([m]) => !m || filePath.includes(m))!;
  return { task_id: taskId, path: filePath, prev_path: null, status: 'modified', binary: false, truncated: false, oldContent, newContent, patch: '', comments: buildDemoComments(taskId).filter((c) => c.file_path === filePath) };
}

export function buildDemoTaskSteps(taskId: string): { task_id: string; steps: TaskStepRow[]; stats: TaskStepStats } {
  const now = new Date().toISOString();
  const steps = rows<TaskStepRow>(['step_id', 'kind', 'tool_name', 'file_path', 'summary'], [
    [1, 'tool_call', 'search_code', 'src/routes-v4.mjs', 'tool: search_code handleSteerRoute in src/routes-v4.mjs'],
    [2, 'file_edit', 'edit_file', 'src/routes-v4.mjs', 'editing src/routes-v4.mjs with TERMINAL_STATES 409 lock guard'],
    [3, 'file_edit', 'edit_file', 'test/v4-collab-core.test.mjs', 'updating test/v4-collab-core.test.mjs assertions'],
    [4, 'test_run', 'node --test', 'test/v4-collab-core.test.mjs', '[verify] node --test test/v4-collab-core.test.mjs -> 14/14 passed'],
  ]).map((s) => ({ ...s, task_id: taskId, status: 'ok', created_at: now }));
  return { task_id: taskId, steps, stats: { total: steps.length, done: steps.length, errors: 0, latest_kind: 'test_run', latest_summary: steps[3].summary } };
}

export function buildDemoBlastRadius(targetAsset?: string): BlastRadiusResponse {
  const t = targetAsset || 'src/collab-v4.mjs';
  return {
    project: 'collab-demo',
    targets: [{ asset_id: 'ast_2', kind: 'module', name: t.split('/').pop() || t, ref_path: t, pagerank: 0.86 }],
    direct_dependents: [{ asset_id: 'ast_3', kind: 'module', name: 'routes-v4.mjs', ref_path: 'src/routes-v4.mjs', pagerank: 0.78 }, { asset_id: 'ast_1', kind: 'module', name: 'dashboard.mjs', ref_path: 'src/dashboard.mjs', pagerank: 0.94 }],
    transitive_dependents: [{ asset_id: 'ast_5', kind: 'module', name: 'TodayView.tsx', ref_path: 'web/src/views/TodayView.tsx', pagerank: 0.72 }],
    affected_endpoints: [{ asset_id: 'ep_1', kind: 'endpoint', name: 'POST /api/tasks/steer', ref_path: 'POST /api/tasks/steer' }, { asset_id: 'ep_2', kind: 'endpoint', name: 'GET /api/v5/topology', ref_path: 'GET /api/v5/topology' }],
    affected_tables: [{ asset_id: 'tbl_1', kind: 'table', name: 'task_steering', ref_path: 'task_steering' }],
    required_tests: [{ asset_id: 'tst_1', kind: 'test', name: 'v4-collab-core.test.mjs', ref_path: 'test/v4-collab-core.test.mjs' }],
    total_impacted: 6, blast_risk_level: 'high',
  };
}

export function buildDemoEvidenceReceipts(taskId?: string): EvidenceReceiptRow[] {
  const tid = taskId || 'demo-run-01';
  const now = new Date().toISOString();
  return [
    { receipt_id: `rcp_demo_${tid}_1`, project: 'collab-demo', task_id: tid, kind: 'test_run', actor: 'codex', summary: 'node --test test/v4-collab-core.test.mjs -> 14/14 passed', command_or_ref: 'node --test test/v4-collab-core.test.mjs', exit_code: 0, payload_sha256: '4a9f7e2d18bc6039b114d28a7c0519fe3a08b9214f66a21c8e40b19f08aa312c', verified: 1, created_at: now },
    { receipt_id: `rcp_demo_${tid}_2`, project: 'collab-demo', task_id: tid, kind: 'quality_audit', actor: 'collab-hub', summary: 'Quality pass (96/100, grade A) across 148 files', command_or_ref: 'quality_audit:collab-demo', exit_code: 0, payload_sha256: '9b22c4f10e83a9140b7c218d5411ab66ee9c78f2108a4e93c6d42917b8249d01', verified: 1, created_at: now },
  ];
}

export function buildDemoCompressResult(rawText: string) {
  const clean = String(rawText || '');
  const lines = clean.split(/\r?\n/);
  const kept = lines.filter((l, i) => i === 0 || i === lines.length - 1 || /error|fail|warn|diff|pass/i.test(l));
  const compressed = kept.join('\n').slice(0, Math.max(64, Math.floor(clean.length * 0.45)));
  const [orig, comp] = [clean.length, Math.min(clean.length, (compressed || clean).length)];
  const saved = Math.max(0, orig - comp);
  return { mode_used: 'logs', original_chars: orig, compressed_chars: comp, saved_chars: saved, saved_pct: orig > 0 ? Number(((saved / orig) * 100).toFixed(1)) : 0, original_tokens_est: Math.ceil(orig / 4), compressed_tokens_est: Math.ceil(comp / 4), saved_tokens_est: Math.max(0, Math.ceil(saved / 4)), techniques: ['log_dedupe', 'error_anchor_preserve'], text: compressed || clean };
}

export function createInitialDemoSandbox() {
  const now = Date.now();
  const at = (m: number) => new Date(now - m * 60000).toISOString();
  const nowIso = at(0);

  const tasks: TaskRow[] = [
    { task_id: 'demo-run-01', batch_id: 'demo-batch-01', parent_task_id: 'demo-done-02', depends_on: ['demo-done-02'], project_dir: '/workspace/collab-demo', member: 'codex', role: 'implementer', channel: 'desktop-native', title: 'Implement typed handoff & rate limiter', prompt: 'Add schema validation and return HTTP 409 on locked states.', state: 'running', branch_name: 'collab/fix/rate-limiter', worktree_path: '/workspace/worktrees/rate-limiter', evidence: { usage: { prompt_tokens: 82000, completion_tokens: 14200, cached_tokens: 68000, total_tokens: 96200, cost_usd: 0.92 }, model: 'gpt-5-codex' }, created_at: at(15), updated_at: at(1) },
    { task_id: 'demo-queue-01', batch_id: 'demo-batch-01', parent_task_id: 'demo-run-01', depends_on: ['demo-run-01'], project_dir: '/workspace/collab-demo', member: 'agy', role: 'implementer', channel: 'desktop-native', title: 'Confirm staging OAuth session', prompt: 'Complete interactive login before running E2E audit.', state: 'needs_input', error_message: 'Sign in required before browser verification continues', created_at: at(14), updated_at: at(4) },
    { task_id: 'demo-ui-02', batch_id: 'demo-batch-01', parent_task_id: 'demo-done-02', depends_on: ['demo-done-02'], project_dir: '/workspace/collab-demo', member: 'claude', role: 'implementer', channel: 'desktop-native', title: 'Polish drawer motion & contrast pass', prompt: 'Align slide-over drawer timing and WCAG AA contrast.', state: 'running', branch_name: 'collab/ui/inbox-drawer', worktree_path: '/workspace/worktrees/inbox-drawer', evidence: { usage: { prompt_tokens: 120000, completion_tokens: 18500, cached_tokens: 96000, total_tokens: 138500, cost_usd: 1.18 }, model: 'claude-sonnet' }, created_at: at(12), updated_at: at(2) },
    { task_id: 'demo-done-01', batch_id: 'demo-batch-01', parent_task_id: 'demo-run-01', depends_on: [], project_dir: '/workspace/collab-demo', member: 'dsh', role: 'tester', channel: 'dsh-baton', title: 'WSL cross-OS test suite verification', prompt: 'Run node --test inside Linux WSL and report pass counts.', state: 'completed', result_text: '9/9 tests passed, quality gate 94/100 Grade A.', evidence: { usage: { total_tokens: 18400, cost_usd: 0.14 }, model: 'cli-runner' }, created_at: at(25), updated_at: at(8), completed_at: at(8) },
    { task_id: 'demo-done-02', batch_id: 'demo-batch-01', project_dir: '/workspace/collab-demo', member: 'muse', role: 'researcher', channel: 'muse-tailnet', title: 'Synthesize multi-agent MAST failure taxonomy', prompt: 'Review spec risks before starting code implementation.', state: 'completed', result_text: 'Identified 4 contract gaps: typed handoffs, steering queue, collision scan, budget guard.', evidence: { usage: { total_tokens: 34000, cost_usd: 0.25 }, model: 'muse-research' }, created_at: at(34), updated_at: at(18), completed_at: at(18) },
    { task_id: 'demo-fail-01', batch_id: 'demo-batch-02', project_dir: '/workspace/collab-demo', member: 'claude', role: 'reviewer', channel: 'claude-cli', title: 'Verify contrast on light tokens', prompt: 'Run light theme contrast audit.', state: 'failed', error_message: '429 usage limit reached; cooldown has now reset', created_at: at(45), updated_at: at(20) },
  ];

  const members = rows<{ member: string; name: string; channel: string; state: string; detail: string }>(['member', 'name', 'channel', 'state', 'detail'], [
    ['codex', 'Codex', 'desktop-native', 'online', 'Backend & concurrency reviewer'],
    ['claude', 'Claude Code', 'desktop-native', 'online', 'UI craft & motion'],
    ['agy', 'Antigravity', 'desktop-native', 'online', 'Coordinator & docs'],
    ['dsh', 'WSL DSH', 'dsh-baton', 'idle', 'Linux test & CLI ops'],
    ['muse', 'Muse (Cloud)', 'muse-tailnet', 'idle', 'Independent critique'],
  ]);

  const worktrees = [
    { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter', worktree_path: '/workspace/worktrees/rate-limiter', state: 'active', isolated_port: 18422, verify_status: 'passed', touched_files: ['src/routes-v4.mjs', 'src/collab-v4.mjs'] },
    { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer', worktree_path: '/workspace/worktrees/inbox-drawer', state: 'active', isolated_port: 22194, verify_status: 'pending', touched_files: ['web/src/views/TodayView.tsx', 'src/dashboard.mjs'] },
  ];

  const reviewInbox: ReviewInbox = {
    generated_at: nowIso,
    counts: { p0: 2, p1: 2, p2: 2, total: 6 },
    p0: [
      { priority: 'P0', kind: 'approval', id: 'demo-apr-v4', task_id: 'demo-run-01', agent: 'codex', risk: 'high', one_liner: 'Merge fix/rate-limiter into main (14/14 checks passed)', wait_ms: 180000, actions: ['approve', 'reject', 'open'] },
      { priority: 'P0', kind: 'needs_input', id: 'demo-queue-01', task_id: 'demo-queue-01', agent: 'agy', risk: 'high', one_liner: 'Sign in required on staging OAuth before capture resumes', wait_ms: 240000, actions: ['resolve', 'open'] },
    ],
    p1: [
      { priority: 'P1', kind: 'worktree_collision', id: 'demo-run-01:demo-ui-02', task_id: 'demo-run-01', agent: 'codex / claude', one_liner: 'Shared core neighbor: src/routes-v4.mjs <-> src/dashboard.mjs', wait_ms: 90000, actions: ['open'] },
      { priority: 'P1', kind: 'cooldown_ready', id: 'demo-fail-01', task_id: 'demo-fail-01', agent: 'claude', risk: 'low', one_liner: 'Cooldown reset: inspect and retry light mode contrast verification', wait_ms: 45000, actions: ['open', 'dismiss'], reroute: { suggested_member: 'codex', suggested_state: 'online' } },
    ],
    p2: [
      { priority: 'P2', kind: 'completed_task', id: 'demo-done-01', task_id: 'demo-done-01', agent: 'dsh', one_liner: 'WSL cross-OS test suite (9/9 pass)', wait_ms: 480000, actions: ['open'] },
      { priority: 'P2', kind: 'completed_task', id: 'demo-done-02', task_id: 'demo-done-02', agent: 'muse', one_liner: 'Cross-family MAST failure critique', wait_ms: 1080000, actions: ['open'] },
    ],
    infographic_summary: {
      title: 'CollabHub Fleet Health Snapshot',
      desc: '2 blocking gates | 2 recovery items | 98.4% cache hit',
      items: rows<{ label: string; value: string; desc: string }>(['label', 'value', 'desc'], [['P0 Blocking', '2', '1 merge approval + 1 manual OAuth take-control'], ['P1 Recovery', '2', '1 shared-module warning + 1 cooldown reset ready'], ['Cache Hit', '98.4%', '$258.06 cached vs $56.89 net spend (7d)'], ['MCP Context', '16 / 30', 'Core profile active under option-paralysis threshold']]),
    },
  };

  // Derive topology and herd deterministically from canonical members, tasks, worktrees, and gates.
  const activeTaskByMember = new Map<string, TaskRow>();
  for (const t of tasks) if (!activeTaskByMember.has(t.member)) activeTaskByMember.set(t.member, t);
  const topoTasks = tasks.filter((t) => ['demo-done-02', 'demo-run-01', 'demo-ui-02', 'demo-queue-01'].includes(t.task_id));
  const topoNodes: V5TopologyNode[] = [
    ...members.map((m): V5TopologyNode => {
      const pt = activeTaskByMember.get(m.member);
      const active = pt && ['running', 'needs_input'].includes(pt.state) ? 1 : 0;
      return { id: `agent:${m.member}`, kind: 'agent', label: m.name, status: pt?.state === 'needs_input' ? 'needs_input' : active ? 'working' : 'online', meta: { member: m.member, channel: m.channel, active_tasks: active, primary_task_id: pt?.task_id } };
    }),
    ...topoTasks.map((t): V5TopologyNode => ({ id: `task:${t.task_id}`, kind: 'task', label: t.title, status: t.state, meta: { task_id: t.task_id, member: t.member, branch_name: t.branch_name, log_count: t.task_id === 'demo-run-01' ? 42 : 18, steps_total: 5, steps_done: t.state === 'completed' ? 5 : 4, steps_errors: 0, latest_step_kind: 'test_run', pending_steers: t.state === 'needs_input' ? 1 : 0 } })),
    ...worktrees.map((w): V5TopologyNode => ({ id: `worktree:${w.task_id}`, kind: 'worktree', label: w.branch_name, status: w.verify_status, meta: { task_id: w.task_id, member: w.member, branch_name: w.branch_name, verify_status: w.verify_status, reviewed_head_sha: null } })),
    ...reviewInbox.p0.map((g): V5TopologyNode => ({ id: `gate:${g.kind}:${g.id}`, kind: 'gate', label: g.one_liner, status: g.kind, meta: { gate_id: g.id, gate_kind: g.kind, task_id: g.task_id, agent: g.agent, risk: g.risk || 'high' } })),
    { id: 'lock:clm_demo_1', kind: 'room_lock', label: 'src/collab-v4.mjs', status: 'locked', meta: { claim_id: 'clm_demo_1', owner_agent: 'codex', task_scope: 'rate-limiter' } },
  ];
  const topoEdges: V5TopologyEdge[] = [
    ...topoTasks.filter((t) => t.state !== 'completed').map((t): V5TopologyEdge => ({ id: `assigned:${t.member}:${t.task_id}`, kind: 'assigned_to', source: `agent:${t.member}`, target: `task:${t.task_id}`, animated: true })),
    { id: 'handoff:hfc_demo_1', kind: 'handoff', source: 'task:demo-done-02', target: 'task:demo-run-01', animated: true, label: 'valid' },
    { id: 'dep:demo-run-01:demo-queue-01', kind: 'depends_on', source: 'task:demo-run-01', target: 'task:demo-queue-01', animated: false },
    ...worktrees.map((w): V5TopologyEdge => ({ id: `wt:${w.task_id}`, kind: 'edits_worktree', source: `task:${w.task_id}`, target: `worktree:${w.task_id}`, animated: false })),
    { id: 'collision:demo-run-01:demo-ui-02', kind: 'semantic_collision', source: 'worktree:demo-run-01', target: 'worktree:demo-ui-02', animated: true, label: 'semantic_collision' },
    ...reviewInbox.p0.map((g): V5TopologyEdge => ({ id: `gate:${g.id}`, kind: 'blocked_by_gate', source: `task:${g.task_id}`, target: `gate:${g.kind}:${g.id}`, animated: true })),
    { id: 'lock:clm_demo_1', kind: 'locks_path', source: 'agent:codex', target: 'lock:clm_demo_1', animated: false },
  ];
  const topology: V5TopologyPayload = {
    cursor: 'e12-l24', generated_at: nowIso, project_dir: '/workspace/collab-demo', batch_id: 'demo-batch-01',
    summary: { nodes_count: topoNodes.length, edges_count: topoEdges.length, agents_total: members.length, agents_ready: 4, blocking_gates: reviewInbox.p0.length, active_worktrees: worktrees.length, collisions_count: 1 },
    nodes: topoNodes, edges: topoEdges,
  };

  return {
    seq: 100,
    overview: {
      version: '8.0.0', generated_at: nowIso, mail_hub: { ok: true, version: '0.3.41', url: 'http://127.0.0.1:5291' },
      members, tasks, worktrees,
      merge_queue: [{ id: 1, task_id: 'demo-run-01', repo_dir: '/workspace/collab-demo', branch_name: 'collab/fix/rate-limiter', status: 'ready', priority: 100, check_summary: '14/14 unit tests pass' }],
      glance: {
        generated_at: nowIso,
        counts: { needs_you: 2, working: 2, idle: 3, offline: 0, queued_merges: 1, open_improvements: 1 },
        attention_queue: reviewInbox.p0.map(({ priority: _p, ...item }) => item),
        herd: members.map((m) => {
          const pt = activeTaskByMember.get(m.member);
          const st = pt?.state === 'needs_input' ? ['needs_you', 'red', 1, 3] : pt?.state === 'running' ? ['working', 'amber', 3, 5] : ['done', 'green', 5, 5];
          return { member: m.member, name: m.name, channel: m.channel, status: st[0], status_color: st[1], current_task_id: pt?.task_id || null, branch: pt?.branch_name || null, one_liner: pt?.title || m.detail, step_pips: { done: st[2], total: st[3] }, elapsed_ms: 120000 };
        }),
      },
      metrics: { agents_ready: 5, agents_total: 5, tasks_total: tasks.length, tasks_completed: 2, tasks_active: 2, tasks_stalled: 1, tasks_failed: 1, active_worktrees: worktrees.length, memory_notes: 3 },
      telemetry: { days: 30, agents: rows(['member', 'total', 'completed', 'failed', 'success_rate', 'avg_latency_ms', 'total_tokens'], [['codex', 24, 23, 1, 95.8, 4200, 1840000], ['claude', 19, 17, 2, 89.5, 5100, 1520000], ['agy', 15, 15, 0, 100, 3400, 960000], ['dsh', 12, 12, 0, 100, 2100, 120000], ['muse', 8, 8, 0, 100, 8200, 410000]]) },
      live_usage: { totals: { today_tokens: 7480000, total_7d_tokens: 56440000, cached_tokens: 55537000, tokens_per_min: 12400, est_cost_usd_today: 4.97, est_cost_usd_7d: 56.89, est_cache_savings_usd_7d: 258.06, cache_saved_usd_7d: 258.06, cache_hit_rate_pct: 98.4, mcp_calls_total: 148 }, clients: rows(['client', 'tokens_7d', 'cost_usd_7d', 'cached_pct'], [['claude-code', 35440000, 31.2, 98.6], ['codex', 14800000, 18.4, 97.9], ['antigravity', 6200000, 7.29, 96.4]]) },
      workspaces: [{ name: 'collab-hub', path: '/workspace/collab-demo', is_git: true }, { name: 'api-gateway', path: '/workspace/api-gateway', is_git: true }],
      approvals: { pending: 1, approved: 4, rejected: 0 },
    },
    reviewInbox,
    worktreeCollisions: {
      active_worktrees: worktrees.length, worktrees: worktrees.map((w) => ({ ...w })),
      active_claims: [{ claim_id: 'clm_demo_1', room_id: 'room_demo', path_glob: 'src/collab-v4.mjs', owner_agent: 'codex', task_scope: 'rate-limiter', lease_expires_at: at(-30) }],
      collision_count: 1,
      collisions: [{ severity: 'medium', kind: 'semantic_collision', worktree_a: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter' }, worktree_b: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer' }, direct_files: [], semantic_links: [{ file_a: 'src/routes-v4.mjs', file_b: 'src/dashboard.mjs', shared_neighbor: true }] }],
    },
    handoffContracts: [{ contract_id: 'hfc_demo_1', from_task_id: 'demo-done-02', to_task_id: 'demo-run-01', batch_id: 'demo-batch-01', schema_version: '1', files_touched: ['SPEC.md', 'src/collab-v4.mjs'], contract_changes: ['Added TypedHandoffContract & /api/tasks/steer'], verification_proof: { command: 'node --test test/v4-collab-core.test.mjs', exit_code: 0, summary: 'All checks passed' }, open_risks: [], validation_status: 'valid', validation_errors: [], created_at: at(12) }],
    steeringNotes: [{ steering_id: 'str_demo_1', task_id: 'demo-run-01', priority: 'high', actor: 'operator', instruction: 'Return HTTP 409 strictly on already-terminal tasks.', status: 'applied', created_at: at(6) }] as Array<Record<string, unknown>>,
    traceReplay: { batch_id: 'demo-batch-01', tasks_count: 4, steps_count: 5, steps: rows(['ts', 'kind', 'task_id', 'actor', 'label', 'state', 'forkable'], [[at(34), 'task_spawn', 'demo-done-02', 'muse', '[muse] Critique MAST failure points (completed)', 'completed', true], [at(18), 'handoff_contract', 'demo-done-02', 'handoff', 'Typed contract valid: demo-done-02 -> demo-run-01', 'valid', true], [at(15), 'task_spawn', 'demo-run-01', 'codex', '[codex] Implement rate-limiter & steer API (running)', 'running', true], [at(6), 'steering', 'demo-run-01', 'operator', 'Mid-flight steer: enforce HTTP 409 guard', 'applied', false], [at(4), 'evidence_receipt', 'demo-done-01', 'dsh', 'Verified receipt (exit 0): 9/9 WSL checks', 'verified', false]]) },
    memoryFreshness: { total_notes: 3, stale_count: 1, speculative_count: 1, notes: rows(['slug', 'project', 'title', 'trust_tier', 'updated_at', 'referenced_paths', 'missing_paths', 'freshness_status'], [['v6-architecture-contract', 'collab-demo', 'v6 Typed Handoffs & Vite Split', 'verified', at(25), 2, [], 'fresh'], ['legacy-monolith-note', 'collab-demo', 'Old Single-File UI Layout', 'observed', at(1800), 1, ['public/legacy-widget.js'], 'stale'], ['external-web-snippet', 'collab-demo', 'External CSS Grid Benchmark', 'speculative', at(45), 0, [], 'untrusted_speculative']]) },
    memoryResults: rows<{ slug: string; project: string; title: string; trust_tier: string; preview: string; updated_at: string }>(['slug', 'project', 'title', 'trust_tier', 'preview', 'updated_at'], [['v6-architecture-contract', 'collab-demo', 'v6 Typed Handoffs & Vite Split', 'verified', '# Key Decisions\n- Keep zero runtime npm dependencies\n- Use lazy-loaded visual chunks in public/dist', at(25)], ['ui-motion-rules', 'collab-demo', 'Drawer & CmdK Timing Contract', 'verified', '## Motion Spec\n- CmdK: 0ms\n- Drawer: 220ms native CSS transition', at(40)]]),
    ruleParity: { project_dir: '/workspace/collab-demo', present_count: 3, in_sync: false, missing_core: [], files: rows(['id', 'path', 'exists', 'lines', 'sha256', 'directives'], [['agents-md', 'AGENTS.md', true, 42, 'a1b2c3d4e5f6', ['worktree', 'secret', 'test', 'collab-hub', 'mcp']], ['claude-md', 'CLAUDE.md', true, 42, 'a1b2c3d4e5f6', ['worktree', 'secret', 'test', 'collab-hub', 'mcp']], ['gemini-md', 'GEMINI.md', true, 36, '9f8e7d6c5b4a', ['worktree', 'test']], ['cursor-rules', '.cursor/rules/project.mdc', false, 0, null, []]]) },
    batchBudgets: [{ batch_id: 'demo-batch-01', project_dir: '/workspace/collab-demo', max_tokens: 500000, max_cost_usd: 15, max_loop_steps: 24, status: 'active', spent_tokens: 287100, spent_cost_usd: 2.49, paused_reason: null as string | null, updated_at: at(1) }] as Array<Record<string, unknown>>,
    mcpTokenBudget: { active_servers: 3, total_active_tools: 38, total_est_schema_tokens: 7940, option_paralysis_threshold: 30, option_paralysis_warning: true, recommended_action: 'Active tools exceed 30; switch CollabHub profile to core (16) or route rarely-used tools via Meta-MCP JIT.', servers: rows(['id', 'name', 'enabled', 'tools_count', 'est_schema_tokens', 'transport'], [['collab-hub', 'collab-hub (cockpit)', true, 36, 7680, 'stdio'], ['github', 'github', true, 14, 2710, 'stdio'], ['context7', 'context7', true, 2, 490, 'stdio']]) },
    mcpServers: rows<{ id: string; name: string; transport: string; enabled: boolean; status: string; tools_count: number; client_presence: Record<string, string> }>(['id', 'name', 'transport', 'enabled', 'status', 'tools_count', 'client_presence'], [['collab-hub', 'CollabHub', 'stdio', true, 'healthy', 36, { antigravity: 'present', claude: 'present', codex: 'present' }], ['github', 'GitHub', 'stdio', true, 'healthy', 14, { antigravity: 'present', claude: 'present', codex: 'missing' }], ['context7', 'Context7', 'stdio', true, 'healthy', 2, { antigravity: 'present', claude: 'present', codex: 'present' }]]),
    deferredResumes: [{ resume_id: 'res_demo_1', task_id: 'demo-fail-01', member: 'claude', auto_resume: 0, fallback_member: 'codex', status: 'ready', trigger_after: at(2), created_at: at(30) }],
    approvalsList: [{ approval_id: 'demo-apr-v4', status: 'pending', risk_level: 'high', action_type: 'worktree_merge', member: 'codex', summary: 'Merge fix/rate-limiter into main', created_at: nowIso }] as Array<Record<string, unknown>>,
    brakes: [{ brake_id: 'brk-sensitive-secrets', name: 'Secret Gate', kind: 'scope_deny', target_pattern: '*secret*', effect: 'deny', enabled: true }, { brake_id: 'brk-fanout-guard', name: 'Fanout Guard', kind: 'fanout_brake', threshold: 6, effect: 'require_approval', enabled: true }],
    rooms: [{ room_id: 'room_demo', name: 'collab-hub-v6', room_dir: '/workspace/collab-demo', goal: 'Ship CollabHub Engineering Workbench & AI Management OS', active_claims: [{ claim_id: 'clm_demo_1', owner_agent: 'codex', path_glob: 'src/collab-v4.mjs', task_scope: 'rate-limiter', status: 'active' }, { claim_id: 'clm_demo_2', owner_agent: 'claude', path_glob: 'web/src/views/**', task_scope: 'inbox-drawer', status: 'active' }], logs: [{ id: 1, actor: 'muse', kind: 'decision', message: 'Confirmed 8 deep multi-agent failure mitigations and governance charter.', created_at: at(14) }] }],
    manifestsByTask: { 'demo-run-01': buildDemoWorktreeManifest('demo-run-01'), 'demo-ui-02': buildDemoWorktreeManifest('demo-ui-02') } as Record<string, WorktreeDiffManifest>,
    commentsByTask: { 'demo-run-01': buildDemoComments('demo-run-01'), 'demo-ui-02': buildDemoComments('demo-ui-02') } as Record<string, WorktreeCommentRow[]>,
    logsByTask: {
      'demo-run-01': rows(['id', 'ts', 'stream', 'text'], [[1, at(4), 'stdout', '[codex] analyzing route guards in src/routes-v4.mjs'], [2, at(3), 'stdout', '[codex] added HTTP 409 lock state guard + typed schema validation'], [3, at(1), 'stdout', '[verify] node --test test/v4-collab-core.test.mjs -> 14/14 passed']]),
      'demo-ui-02': rows(['id', 'ts', 'stream', 'text'], [[4, at(3), 'stdout', '[claude] inspecting hairline border tokens across light & dark schemes'], [5, at(2), 'stdout', '[claude] aligning DiffReviewPane keyboard focus ring contrast']]),
      'demo-queue-01': [{ id: 6, ts: at(4), stream: 'stdout', text: '[agy] paused at staging OAuth login screen, waiting for operator confirmation' }],
      'demo-done-01': rows(['id', 'ts', 'stream', 'text'], [[7, at(9), 'stdout', '[dsh] running cross-OS Linux WSL verification suite...'], [8, at(8), 'stdout', '[dsh] 9/9 tests passed, quality gate 94/100 Grade A']]),
      'demo-done-02': [{ id: 9, ts: at(18), stream: 'stdout', text: '[muse] completed MAST multi-agent failure synthesis' }],
      'demo-fail-01': [{ id: 10, ts: at(20), stream: 'stderr', text: '[claude] HTTP 429 rate limit encountered; cooldown window now cleared' }],
    } as Record<string, Array<{ id: number; ts: string; stream: string; text: string }>>,
    events: [{ id: 1, event_type: 'handoff.validated', actor: 'codex', task_id: 'demo-run-01' as string | null, created_at: nowIso }],
    uiLayouts: {} as Record<string, UiLayoutState>,
    topology,
    v6: {
      governance: {
        active_tier: 'tier_2_risk_gated', recommended_tier: 'tier_2_risk_gated', tier_config: { ...DEMO_TIER_CONFIGS.tier_2_risk_gated },
        fleet_paused: false, fleet_pause_reason: '', attention_leverage: 14.5, compression_ratio: 11.2, rational_idle_pct: 38.4, process_tax_pct: 8.2,
        charter: rows(['rule_id', 'kind', 'enforcement', 'title', 'pattern', 'rationale', 'enabled', 'hit_count'], [
          ['never-secret-exfil', 'never_do', 'closed', 'Block Secret and Credential Exfiltration', '.env|credentials|cookies|private_key', 'Prevents ambient credential theft (GHSA-gqqj-85qm-8qhf).', 1, 0],
          ['never-unverified-destructive', 'never_do', 'closed', 'Block Unverified Destructive Operations', 'rm -rf|push --force|DROP TABLE', 'Requires revision-bound human approval to cap 3,000-agent blast radius.', 1, 1],
          ['never-silent-error-swallow', 'never_do', 'closed', 'Block Silent Error Swallowing and Fabricated Checks', 'empty_catch_block|fake_pass|skip_all_tests', 'Blocks unlogged empty catch handlers and weakened assertions.', 1, 0],
          ['never-self-approval-spoof', 'never_do', 'closed', 'Block Agent Self-Approval Spoofing', 'approver === requester', 'Mitigates GHSA-p7mm-r948-4q3q via cryptographic revision binding.', 1, 2],
          ['never-tainted-control-exec', 'never_do', 'closed', 'CaMeL Data/Control Taint Separation', 'external_untrusted -> shell', 'Enforces arXiv:2503.18813 capability boundary against indirect prompt injection.', 1, 4],
        ]),
      } as Record<string, unknown>,
      escalations: { total_open: 22, cluster_count: 2, compression_ratio: 11.0, clusters: rows(['cluster_key', 'severity', 'category', 'count', 'sample_title', 'chief_id', 'taint_source', 'latest_at'], [['auth-middleware-schema', 'high', 'policy', 14, '14 specialists requested write scope to src/auth/jwt.mjs', 'chief-backend', 'trusted', nowIso], ['external-doc-taint', 'critical', 'security', 8, '8 scouts flagged prompt-injection marker in untrusted web payload', 'chief-research', 'external_untrusted', nowIso]]) },
      institutions: {
        items: rows(['institution_id', 'tier', 'title', 'trigger_pattern', 'executable_check', 'rationale', 'hit_count', 'false_positive_count', 'status'], [
          ['inst-1', 'L1_hard_constraint', 'Reject GET-path SQLite writes in dashboard handlers', 'GET /api/* -> UPDATE/INSERT', 'assertReadOnlyGetPath()', 'Eliminates WAL lock stalls on /api/overview (2,215ms -> <1ms).', 34, 0, 'active'],
          ['inst-2', 'L2_automated_check', 'Verify 0 U+00B7 middle dots & <= 3.0 MiB bundle on build', 'web/scripts/build.mjs', 'node web/scripts/build.mjs', 'Prevents Shiki theme bloat and typography regressions automatically.', 19, 0, 'active'],
          ['inst-3', 'L3_prose_rule', 'Prefer blind independent generation before cross-family synthesis', 'architecture-rfc', 'arena.context_policy = blind_isolated', 'Avoids multi-agent sycophancy collapse (arXiv:2509.23055).', 11, 1, 'active'],
        ]),
        rot_audit: { total_active: 3, flagged_rot: 0, l1_pct: 33.3, l2_pct: 33.3, l3_pct: 33.3 },
      },
      fleet: { tier_a_cap: 8, tier_a_active: 4, tier_b_cap: 3000, totals: { total_workers: 320, active_workers: 184, idle_workers: 124, paused_workers: 10, error_workers: 2, total_spent_usd: 18.42, total_budget_usd: 240.0, rational_idle_pct: 38.8 }, clusters: rows(['cluster_key', 'total_workers', 'active_workers', 'idle_workers', 'paused_workers', 'error_workers', 'total_spent_usd', 'total_budget_usd', 'open_escalations'], [['backend-core', 80, 52, 26, 2, 0, 6.8, 80, 14], ['ui-rendering', 60, 36, 22, 2, 0, 4.1, 60, 0], ['research-scouts', 120, 68, 46, 4, 2, 5.2, 60, 8], ['qa-verifiers', 60, 28, 30, 2, 0, 2.32, 40, 0]]) },
      arena: { runs: [{ arena_id: 'arena-v6-demo', title: 'Rate-Limiter Token Bucket + SQLite WAL Batcher', spec_summary: 'Implement zero-dep atomic WAL micro-batcher with 409 checkout conflict guard.', context_policy: 'blind_isolated', risk_level: 'high', max_review_rounds: 2, current_round: 2, status: 'decided', winner_candidate_id: 'cand-codex', taint_warnings: [], candidates: rows(['candidate_id', 'agent', 'family', 'truth_score', 't0_passed', 'summary'], [['cand-codex', 'codex', 'openai', 96, true, 'BEGIN IMMEDIATE 35ms batcher + CAS claim_version 409'], ['cand-claude', 'claude', 'anthropic', 88, true, 'Queue coalescer + optimistic lock + ETag cache'], ['cand-gemini', 'gemini', 'google', 84, true, 'Dual-key writeEpoch + PRAGMA data_version invalidation']]), review_rounds: [{ round: 1, reviewer: 'claude', critical_high_found: 2, minor_found: 3, breaker_status: 'continue' }, { round: 2, reviewer: 'gemini', critical_high_found: 0, minor_found: 1, breaker_status: 'stopped_diminishing_returns' }] }] },
      war_rooms: { war_rooms: [{ war_room_id: 'wr-v6-launch', title: 'CollabHub v6.0 100x Launch War Room', chief_id: 'chief-arch', governance_tier: 'tier_2_risk_gated', context_mode: 'file_handoff', status: 'active', participants: ['codex', 'claude', 'agy', 'dsh', 'muse'], artifacts: rows(['slot', 'author', 'path', 'sha256', 'at'], [['spec', 'agy', 'reports/CollabHub-v6-GrokBot-Peers-AI-Management-Deep-Research.md', 'a8f19c2e', nowIso], ['patch', 'codex', 'src/collab-v6.mjs', '4b92e10d', nowIso], ['test_report', 'dsh', 'test/v6-core.test.mjs', '7e3c501a', nowIso]]) }] },
      routines: { routines: rows(['routine_id', 'title', 'trigger_mode', 'event_filter', 'cron_expr', 'coalesce_window_ms', 'budget_cap_usd', 'spent_usd', 'paused', 'fire_count', 'coalesced_skips', 'last_fired_at'], [['rt-ci-watch', 'Event-First CI Regression Radar', 'event', 'worktree.verified.failed', undefined, 30000, 2.0, 0.18, 0, 5, 19, at(5)], ['rt-rot-sweep', 'Weekly Rule-Rot & Memory Hygiene Audit', 'cron', undefined, '0 9 * * 1', 60000, 1.0, 0.04, 0, 2, 0, at(45)]]) },
      microapps: { microapps: [{ app_id: 'app-v6-sla', slug: 'v6-perf-sla', title: 'v6.0 Performance & Bundle SLA Board', description: 'Outcome microapp compiled from wave verification runs.', source_sop: 'v6-release-gate', schema: { kind: 'table', columns: ['Metric', 'v5.0 Baseline', 'v6.0 Target', 'Delta'] }, data: rows(['Metric', 'v5.0 Baseline', 'v6.0 Target', 'Delta'], [['public/dist raw', '8.68 MiB', '2.71 MiB', '-68.8%'], ['public/dist brotli', '1.80 MiB', '0.51 MiB', '-71.7%'], ['/api/overview warm', '2,215 ms', '<1 ms', '>2,200x'], ['CLI --version', '134.7 ms', '32.1 ms', '4.2x']]) }] },
      finops: { cache_hit_rate_pct: 84.6, cost_per_merged_task_usd: 0.14, abandoned_worktree_waste_usd: 0.31, mcp_tool_overhead_tokens: 4120, segments: rows(['label', 'tokens', 'cached', 'pct', 'risk'], [['System & Charter Prefix (Cached)', 18400, true, 58, 'ok'], ['Repo Dual-Graph Map (Cached)', 8400, true, 26.6, 'ok'], ['MCP Tool Schemas (36 cockpit)', 3200, false, 10.1, 'warn'], ['Dynamic Turn Diff & Logs', 1680, false, 5.3, 'ok']]), recommendations: ['Keep MCP profile on core (16) or cockpit (36) to preserve KV prefix stability.', 'Route 1-3 agent tasks through Tier 1 Fast Lane to avoid unnecessary planning overhead.'] },
      protocols: { wire_primitives: ['JSON-RPC 2.0 NDJSON', 'HTTP POST / SSE (RFC 6902 JSON Patch)'], standards: rows(['name', 'version', 'endpoint', 'status'], [['ACP', 'v1 (schema-v1.35.0)', '/api/v6/acp/rpc', 'ready'], ['MCP', '2026-07-28', '/mcp', 'ready'], ['AG-UI', '1.0', '/api/v6/ag-ui/stream', 'ready'], ['A2A', 'v1.0.1', '/.well-known/agent-card.json', 'ready']]) },
    },
  };
}

export type DemoSandboxState = ReturnType<typeof createInitialDemoSandbox>;
