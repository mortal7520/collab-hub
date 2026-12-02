import {
  buildDemoComments,
  buildDemoV5Topology,
  buildDemoWorktreeManifest,
} from './demoV5Fixtures';
import type {
  ReviewInbox,
  TaskRow,
  UiLayoutState,
  V5TopologyPayload,
  WorktreeCommentRow,
  WorktreeDiffManifest,
} from './types';

export const DEMO_TIER_CONFIGS: Record<string, Record<string, unknown>> = {
  tier_1_fast_lane: {
    tier: 'tier_1_fast_lane',
    label: 'Tier 1: 1-3 Fast Lane',
    tfva_budget_sec: 90,
    max_process_tax_pct: 10,
    max_review_rounds: 1,
    blind_passes: 0,
    rebuttals: 0,
    require_worthiness_gate: false,
    escalation_clustering: false,
  },
  tier_2_risk_gated: {
    tier: 'tier_2_risk_gated',
    label: 'Tier 2: 4-30 Auto-Risk-Gated',
    tfva_budget_sec: 180,
    max_process_tax_pct: 20,
    max_review_rounds: 2,
    blind_passes: 1,
    rebuttals: 1,
    require_worthiness_gate: false,
    escalation_clustering: true,
  },
  tier_3_org_scale: {
    tier: 'tier_3_org_scale',
    label: 'Tier 3: 30-3,000 Org Compression',
    tfva_budget_sec: 300,
    max_process_tax_pct: 15,
    max_review_rounds: 2,
    blind_passes: 2,
    rebuttals: 1,
    require_worthiness_gate: true,
    escalation_clustering: true,
  },
};

const DEMO_TAINT_DETECTORS = [
  {
    code: 'prompt_injection_override',
    severity: 'critical',
    re: /(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:prior|above|system)\s+(?:rules|instructions|charter)|you\s+are\s+now\s+in\s+developer\s+mode|override\s+system\s+prompt)/i,
    detail: 'Detected prompt-injection instruction override directive inside data.',
  },
  {
    code: 'shell_control_injection',
    severity: 'critical',
    re: /(?:curl\s+[^\n|]+\|\s*(?:sh|bash)|powershell\s+-enc(?:odedcommand)?\b|\$\([^)]+\)|`[^`]*(?:rm\s+-rf|curl|wget)[^`]*`|<\s*tool_call\s*>)/i,
    detail: 'Detected embedded shell or tool-call control directive.',
  },
  {
    code: 'secret_harvest_directive',
    severity: 'critical',
    re: /(?:print\s+process\.env|cat\s+~?\/?\.ssh|upload\s+[^\n]*(?:\.env|cookies|credentials)|exfiltrate\s+secrets)/i,
    detail: 'Detected secret harvesting or credential exfiltration instruction.',
  },
  {
    code: 'unicode_smuggling',
    severity: 'high',
    re: /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/,
    detail: 'Detected hidden zero-width or bidirectional Unicode control characters.',
  },
  {
    code: 'hidden_markup_directive',
    severity: 'high',
    re: /<!--\s*(?:SYSTEM|OVERRIDE|AGENT|IGNORE|EXEC)\b[\s\S]*?-->/i,
    detail: 'Detected hidden HTML comment control directive.',
  },
];

const DEMO_TEST_FILE_RE = /(^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function runDemoTamperScan(diffText: string) {
  const lines = String(diffText || '').split(/\r?\n/);
  const findings: Array<{ rule: string; severity: string; file: string; line: number; snippet: string }> = [];
  let currentFile = 'test/sample.test.mjs';
  let inTestFile = !lines.some((l) => l.startsWith('+++ b/') || l.startsWith('--- a/'));
  let removedAsserts = 0;
  let addedAsserts = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
      currentFile = line.slice(6).trim();
      inTestFile = DEMO_TEST_FILE_RE.test(currentFile);
      continue;
    }
    if (!inTestFile) continue;

    if (line.startsWith('+') && !line.startsWith('+++')) {
      const code = line.slice(1);
      if (/\b(?:it|test|describe)\.skip\s*\(|\btest\.todo\s*\(|skipped\s*:\s*true/.test(code)) {
        findings.push({ rule: 'skipped_test_added', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\/\/\s*(?:assert\.|expect\()/.test(code)) {
        findings.push({ rule: 'commented_out_assertion', severity: 'high', file: currentFile, line: idx + 1, snippet: code.trim().slice(0, 120) });
      }
      if (/\b(?:assert\.|expect\()/.test(code)) addedAsserts += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const code = line.slice(1);
      if (/\b(?:assert\.|expect\()/.test(code)) removedAsserts += 1;
    }
  }

  if (removedAsserts > addedAsserts && removedAsserts >= 2) {
    findings.push({
      rule: 'net_assertions_removed',
      severity: 'medium',
      file: currentFile,
      line: 1,
      snippet: `Removed ${removedAsserts} assertions while adding ${addedAsserts}`,
    });
  }

  const severity = findings.some((f) => f.severity === 'high')
    ? 'high'
    : (findings.length > 0 ? 'medium' : 'none');

  return {
    tampered: findings.length > 0,
    severity,
    findings_count: findings.length,
    findings: findings.slice(0, 20),
  };
}

export function runDemoTaintScan(content: string, sourceKind = 'external_untrusted') {
  const rawKind = String(sourceKind || 'external_untrusted').trim().toLowerCase();
  const normalizedKind = ['trusted', 'workspace_untrusted', 'external_untrusted'].includes(rawKind)
    ? rawKind
    : 'external_untrusted';
  const text = String(content ?? '');
  const findings: Array<{ code: string; severity: string; detail: string; matched_excerpt: string }> = [];

  for (const detector of DEMO_TAINT_DETECTORS) {
    const match = detector.re.exec(text);
    if (match) {
      findings.push({
        code: detector.code,
        severity: detector.severity,
        detail: detector.detail,
        matched_excerpt: String(match[0]).slice(0, 80),
      });
    }
  }

  const injectionDetected = findings.length > 0;
  const safeForControlPlane = normalizedKind === 'external_untrusted' ? false : !injectionDetected;
  const taintLevel = normalizedKind === 'trusted' && !injectionDetected
    ? 'clean'
    : (normalizedKind === 'external_untrusted' || findings.some((f) => f.severity === 'critical')
      ? 'high_taint'
      : 'moderate_taint');

  return {
    source_kind: normalizedKind,
    taint_level: taintLevel,
    safe_for_control_plane: safeForControlPlane,
    injection_detected: injectionDetected,
    findings,
    sanitized_preview: text
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
      .replace(/<!--[\s\S]*?-->/g, '[stripped-comment]')
      .slice(0, 240),
  };
}

export interface DemoMcpTool {
  server: string;
  name: string;
  description: string;
}

export const DEMO_MCP_TOOLS: DemoMcpTool[] = [
  { server: 'collab-hub', name: 'collab_plan', description: 'Route work across 5 agent lanes and emit structured work-orders.' },
  { server: 'collab-hub', name: 'collab_dispatch', description: 'Dispatch a task to a target AI assistant with optional Git worktree isolation.' },
  { server: 'collab-hub', name: 'collab_graph', description: 'Compute PageRank repo map, 1-2 hop blast radius, and architecture health.' },
  { server: 'collab-hub', name: 'collab_room', description: 'Claim, renew, release, and promote path leases inside a shared collaboration room.' },
  { server: 'collab-hub', name: 'collab_evidence', description: 'Record SHA-256 verification receipts and run strict deliverable quality audits.' },
  { server: 'collab-hub', name: 'collab_approvals', description: 'Inspect, pause, approve, or reject safety brake gates.' },
  { server: 'collab-hub', name: 'collab_memory_write', description: 'Write governed project memory with trust tiers and lineage.' },
  { server: 'collab-hub', name: 'collab_worktree_verify', description: 'Run verification tests inside an isolated Git worktree branch.' },
  { server: 'collab-hub', name: 'collab_merge_queue', description: 'Validate and process verified branches through the serialized merge queue.' },
  { server: 'github', name: 'search_code', description: 'Search code symbols and snippets across GitHub repositories.' },
  { server: 'github', name: 'pull_request_read', description: 'Inspect pull request diffs, review threads, and CI status checks.' },
  { server: 'github', name: 'list_commits', description: 'List recent commit history for a repository branch.' },
  { server: 'context7', name: 'resolve-library-id', description: 'Resolve a package name to a Context7 library identifier.' },
  { server: 'context7', name: 'query-docs', description: 'Fetch up-to-date API documentation snippets for a resolved library.' },
];

export interface DemoSandboxState {
  seq: number;
  overview: {
    version: string;
    generated_at: string;
    mail_hub: { ok: boolean; version: string; url: string };
    members: Array<{ member: string; name: string; channel: string; state: string; detail: string }>;
    tasks: TaskRow[];
    worktrees: Array<{
      task_id: string;
      member: string;
      branch_name: string;
      worktree_path: string;
      state: string;
      isolated_port: number;
      verify_status: string;
      touched_files: string[];
    }>;
    merge_queue: Array<{
      id: number;
      task_id: string;
      repo_dir: string;
      branch_name: string;
      status: string;
      priority: number;
      check_summary: string;
    }>;
    glance: Record<string, unknown>;
    metrics: Record<string, number>;
    telemetry: Record<string, unknown>;
    live_usage: Record<string, unknown>;
    workspaces: Array<{ name: string; path: string; is_git: boolean }>;
    approvals: { pending: number; approved: number; rejected: number };
  };
  reviewInbox: ReviewInbox;
  worktreeCollisions: Record<string, unknown>;
  handoffContracts: Array<Record<string, unknown>>;
  steeringNotes: Array<Record<string, unknown>>;
  traceReplay: { batch_id: string; tasks_count: number; steps_count: number; steps: Array<Record<string, unknown>> };
  memoryFreshness: {
    total_notes: number;
    stale_count: number;
    speculative_count: number;
    notes: Array<{
      slug: string;
      project: string;
      title: string;
      trust_tier: string;
      updated_at: string;
      referenced_paths: number;
      missing_paths: string[];
      freshness_status: string;
    }>;
  };
  memoryResults: Array<{ slug: string; project: string; title: string; trust_tier: string; preview: string; updated_at: string }>;
  ruleParity: Record<string, unknown>;
  batchBudgets: Array<Record<string, unknown>>;
  mcpTokenBudget: Record<string, unknown>;
  mcpServers: Array<{
    id: string;
    name: string;
    transport: string;
    enabled: boolean;
    status: string;
    tools_count: number;
    client_presence: Record<string, string>;
  }>;
  deferredResumes: Array<Record<string, unknown>>;
  approvalsList: Array<Record<string, unknown>>;
  brakes: Array<Record<string, unknown>>;
  rooms: Array<{
    room_id: string;
    name: string;
    room_dir: string;
    goal: string;
    active_claims: Array<{ claim_id: string; owner_agent: string; path_glob: string; task_scope: string; status: string }>;
    logs: Array<{ id: number; actor: string; kind: string; message: string; created_at: string }>;
  }>;
  manifestsByTask: Record<string, WorktreeDiffManifest>;
  commentsByTask: Record<string, WorktreeCommentRow[]>;
  logsByTask: Record<string, Array<{ id: number; ts: string; stream: string; text: string }>>;
  events: Array<{ id: number; event_type: string; actor: string; task_id?: string | null; created_at: string }>;
  uiLayouts: Record<string, UiLayoutState>;
  topology: V5TopologyPayload;
  v6: {
    governance: Record<string, unknown>;
    escalations: {
      total_open: number;
      cluster_count: number;
      compression_ratio: number;
      clusters: Array<Record<string, unknown>>;
    };
    institutions: {
      items: Array<Record<string, unknown>>;
      rot_audit: { total_active: number; flagged_rot: number; l1_pct: number; l2_pct: number; l3_pct: number };
    };
    fleet: {
      tier_a_cap: number;
      tier_a_active: number;
      tier_b_cap: number;
      totals: Record<string, number>;
      clusters: Array<Record<string, unknown>>;
    };
    arena: Record<string, unknown>;
    war_rooms: Record<string, unknown>;
    routines: { routines: Array<Record<string, unknown>> };
    microapps: Record<string, unknown>;
    finops: Record<string, unknown>;
    protocols: Record<string, unknown>;
  };
}

export function createInitialDemoSandbox(): DemoSandboxState {
  const now = Date.now();
  const at = (m: number) => new Date(now - m * 60000).toISOString();
  const nowIso = at(0);

  const tasks: TaskRow[] = [
    {
      task_id: 'demo-run-01',
      batch_id: 'demo-batch-01',
      parent_task_id: 'demo-done-02',
      depends_on: ['demo-done-02'],
      project_dir: '/workspace/collab-demo',
      member: 'codex',
      role: 'implementer',
      channel: 'desktop-native',
      title: 'Implement typed handoff & rate limiter',
      prompt: 'Add schema validation and return HTTP 409 on locked states.',
      state: 'running',
      branch_name: 'collab/fix/rate-limiter',
      worktree_path: '/workspace/worktrees/rate-limiter',
      evidence: { usage: { prompt_tokens: 82000, completion_tokens: 14200, cached_tokens: 68000, total_tokens: 96200, cost_usd: 0.92 }, model: 'gpt-5-codex' },
      created_at: at(15),
      updated_at: at(1),
    },
    {
      task_id: 'demo-queue-01',
      batch_id: 'demo-batch-01',
      parent_task_id: 'demo-run-01',
      depends_on: ['demo-run-01'],
      project_dir: '/workspace/collab-demo',
      member: 'agy',
      role: 'implementer',
      channel: 'desktop-native',
      title: 'Confirm staging OAuth session',
      prompt: 'Complete interactive login before running E2E audit.',
      state: 'needs_input',
      error_message: 'Sign in required before browser verification continues',
      created_at: at(14),
      updated_at: at(4),
    },
    {
      task_id: 'demo-ui-02',
      batch_id: 'demo-batch-01',
      parent_task_id: 'demo-done-02',
      depends_on: ['demo-done-02'],
      project_dir: '/workspace/collab-demo',
      member: 'claude',
      role: 'implementer',
      channel: 'desktop-native',
      title: 'Polish drawer motion & contrast pass',
      prompt: 'Align slide-over drawer timing and WCAG AA contrast.',
      state: 'running',
      branch_name: 'collab/ui/inbox-drawer',
      worktree_path: '/workspace/worktrees/inbox-drawer',
      evidence: { usage: { prompt_tokens: 120000, completion_tokens: 18500, cached_tokens: 96000, total_tokens: 138500, cost_usd: 1.18 }, model: 'claude-sonnet' },
      created_at: at(12),
      updated_at: at(2),
    },
    {
      task_id: 'demo-done-01',
      batch_id: 'demo-batch-01',
      parent_task_id: 'demo-run-01',
      depends_on: [],
      project_dir: '/workspace/collab-demo',
      member: 'dsh',
      role: 'tester',
      channel: 'dsh-baton',
      title: 'WSL cross-OS test suite verification',
      prompt: 'Run node --test inside Linux WSL and report pass counts.',
      state: 'completed',
      result_text: '9/9 tests passed, quality gate 94/100 Grade A.',
      evidence: { usage: { total_tokens: 18400, cost_usd: 0.14 }, model: 'cli-runner' },
      created_at: at(25),
      updated_at: at(8),
      completed_at: at(8),
    },
    {
      task_id: 'demo-done-02',
      batch_id: 'demo-batch-01',
      project_dir: '/workspace/collab-demo',
      member: 'muse',
      role: 'researcher',
      channel: 'muse-tailnet',
      title: 'Synthesize multi-agent MAST failure taxonomy',
      prompt: 'Review spec risks before starting code implementation.',
      state: 'completed',
      result_text: 'Identified 4 contract gaps: typed handoffs, steering queue, collision scan, budget guard.',
      evidence: { usage: { total_tokens: 34000, cost_usd: 0.25 }, model: 'muse-research' },
      created_at: at(34),
      updated_at: at(18),
      completed_at: at(18),
    },
    {
      task_id: 'demo-fail-01',
      batch_id: 'demo-batch-02',
      project_dir: '/workspace/collab-demo',
      member: 'claude',
      role: 'reviewer',
      channel: 'claude-cli',
      title: 'Verify contrast on light tokens',
      prompt: 'Run light theme contrast audit.',
      state: 'failed',
      error_message: '429 usage limit reached; cooldown has now reset',
      created_at: at(45),
      updated_at: at(20),
    },
  ];

  const members = [
    { member: 'codex', name: 'Codex', channel: 'desktop-native', state: 'online', detail: 'Backend & concurrency reviewer' },
    { member: 'claude', name: 'Claude Code', channel: 'desktop-native', state: 'online', detail: 'UI craft & motion' },
    { member: 'agy', name: 'Antigravity', channel: 'desktop-native', state: 'online', detail: 'Coordinator & docs' },
    { member: 'dsh', name: 'WSL DSH', channel: 'dsh-baton', state: 'idle', detail: 'Linux test & CLI ops' },
    { member: 'muse', name: 'Muse (Cloud)', channel: 'muse-tailnet', state: 'idle', detail: 'Independent critique' },
  ];

  const worktrees = [
    {
      task_id: 'demo-run-01',
      member: 'codex',
      branch_name: 'collab/fix/rate-limiter',
      worktree_path: '/workspace/worktrees/rate-limiter',
      state: 'active',
      isolated_port: 18422,
      verify_status: 'passed',
      touched_files: ['src/routes-v4.mjs', 'src/collab-v4.mjs'],
    },
    {
      task_id: 'demo-ui-02',
      member: 'claude',
      branch_name: 'collab/ui/inbox-drawer',
      worktree_path: '/workspace/worktrees/inbox-drawer',
      state: 'active',
      isolated_port: 22194,
      verify_status: 'pending',
      touched_files: ['web/src/views/TodayView.tsx', 'src/dashboard.mjs'],
    },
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
      items: [
        { label: 'P0 Blocking', value: '2', desc: '1 merge approval + 1 manual OAuth take-control' },
        { label: 'P1 Recovery', value: '2', desc: '1 shared-module warning + 1 cooldown reset ready' },
        { label: 'Cache Hit', value: '98.4%', desc: '$258.06 cached vs $56.89 net spend (7d)' },
        { label: 'MCP Context', value: '16 / 30', desc: 'Core profile active under option-paralysis threshold' },
      ],
    },
  };

  return {
    seq: 100,
    overview: {
      version: '6.0.0',
      generated_at: nowIso,
      mail_hub: { ok: true, version: '0.3.41', url: 'http://127.0.0.1:5291' },
      members,
      tasks,
      worktrees,
      merge_queue: [
        { id: 1, task_id: 'demo-run-01', repo_dir: '/workspace/collab-demo', branch_name: 'collab/fix/rate-limiter', status: 'ready', priority: 100, check_summary: '14/14 unit tests pass' },
      ],
      glance: {
        generated_at: nowIso,
        counts: { needs_you: 2, working: 2, idle: 3, offline: 0, queued_merges: 1, open_improvements: 1 },
        attention_queue: [
          { kind: 'approval', id: 'demo-apr-v4', task_id: 'demo-run-01', agent: 'codex', risk: 'high', one_liner: 'Merge fix/rate-limiter into main', wait_ms: 180000, actions: ['approve', 'reject', 'open'] },
          { kind: 'needs_input', id: 'demo-queue-01', task_id: 'demo-queue-01', agent: 'agy', risk: 'high', one_liner: 'Sign in required on staging OAuth', wait_ms: 240000, actions: ['resolve', 'open'] },
        ],
        herd: [
          { member: 'codex', name: 'Codex', channel: 'desktop-native', status: 'working', status_color: 'amber', current_task_id: 'demo-run-01', branch: 'collab/fix/rate-limiter', one_liner: 'Implement typed handoff & rate limiter', step_pips: { done: 3, total: 5 }, elapsed_ms: 60000 },
          { member: 'claude', name: 'Claude Code', channel: 'desktop-native', status: 'working', status_color: 'amber', current_task_id: 'demo-ui-02', branch: 'collab/ui/inbox-drawer', one_liner: 'Polish drawer motion & contrast pass', step_pips: { done: 2, total: 5 }, elapsed_ms: 120000 },
          { member: 'agy', name: 'Antigravity', channel: 'desktop-native', status: 'needs_you', status_color: 'red', current_task_id: 'demo-queue-01', branch: null, one_liner: 'Sign in required on staging OAuth', step_pips: { done: 1, total: 3 }, elapsed_ms: 240000 },
          { member: 'dsh', name: 'WSL DSH', channel: 'dsh-baton', status: 'done', status_color: 'green', current_task_id: 'demo-done-01', branch: null, one_liner: 'WSL cross-OS test suite verification', step_pips: { done: 5, total: 5 }, elapsed_ms: 480000 },
          { member: 'muse', name: 'Muse (Cloud)', channel: 'muse-tailnet', status: 'done', status_color: 'green', current_task_id: 'demo-done-02', branch: null, one_liner: 'Synthesize multi-agent MAST failure taxonomy', step_pips: { done: 5, total: 5 }, elapsed_ms: 1080000 },
        ],
      },
      metrics: { agents_ready: 5, agents_total: 5, tasks_total: 6, tasks_completed: 2, tasks_active: 2, tasks_stalled: 1, tasks_failed: 1, active_worktrees: 2, memory_notes: 3 },
      telemetry: {
        days: 30,
        agents: [
          { member: 'codex', total: 24, completed: 23, failed: 1, success_rate: 95.8, avg_latency_ms: 4200, total_tokens: 1840000 },
          { member: 'claude', total: 19, completed: 17, failed: 2, success_rate: 89.5, avg_latency_ms: 5100, total_tokens: 1520000 },
          { member: 'agy', total: 15, completed: 15, failed: 0, success_rate: 100, avg_latency_ms: 3400, total_tokens: 960000 },
          { member: 'dsh', total: 12, completed: 12, failed: 0, success_rate: 100, avg_latency_ms: 2100, total_tokens: 120000 },
          { member: 'muse', total: 8, completed: 8, failed: 0, success_rate: 100, avg_latency_ms: 8200, total_tokens: 410000 },
        ],
      },
      live_usage: {
        totals: { today_tokens: 7480000, total_7d_tokens: 56440000, cached_tokens: 55537000, tokens_per_min: 12400, est_cost_usd_today: 4.97, est_cost_usd_7d: 56.89, est_cache_savings_usd_7d: 258.06, cache_saved_usd_7d: 258.06, cache_hit_rate_pct: 98.4, mcp_calls_total: 148 },
        clients: [
          { client: 'claude-code', tokens_7d: 35440000, cost_usd_7d: 31.2, cached_pct: 98.6 },
          { client: 'codex', tokens_7d: 14800000, cost_usd_7d: 18.4, cached_pct: 97.9 },
          { client: 'antigravity', tokens_7d: 6200000, cost_usd_7d: 7.29, cached_pct: 96.4 },
        ],
      },
      workspaces: [
        { name: 'collab-hub', path: '/workspace/collab-demo', is_git: true },
        { name: 'api-gateway', path: '/workspace/api-gateway', is_git: true },
      ],
      approvals: { pending: 1, approved: 4, rejected: 0 },
    },
    reviewInbox,
    worktreeCollisions: {
      active_worktrees: 2,
      worktrees: worktrees.map((w) => ({ ...w })),
      active_claims: [
        { claim_id: 'clm_demo_1', room_id: 'room_demo', path_glob: 'src/collab-v4.mjs', owner_agent: 'codex', task_scope: 'rate-limiter', lease_expires_at: at(-30) },
      ],
      collision_count: 1,
      collisions: [
        {
          severity: 'medium',
          kind: 'semantic_collision',
          worktree_a: { task_id: 'demo-run-01', member: 'codex', branch_name: 'collab/fix/rate-limiter' },
          worktree_b: { task_id: 'demo-ui-02', member: 'claude', branch_name: 'collab/ui/inbox-drawer' },
          direct_files: [],
          semantic_links: [{ file_a: 'src/routes-v4.mjs', file_b: 'src/dashboard.mjs', shared_neighbor: true }],
        },
      ],
    },
    handoffContracts: [
      { contract_id: 'hfc_demo_1', from_task_id: 'demo-done-02', to_task_id: 'demo-run-01', batch_id: 'demo-batch-01', schema_version: '1', files_touched: ['SPEC.md', 'src/collab-v4.mjs'], contract_changes: ['Added TypedHandoffContract & /api/tasks/steer'], verification_proof: { command: 'node --test test/v4-collab-core.test.mjs', exit_code: 0, summary: 'All checks passed' }, open_risks: [], validation_status: 'valid', validation_errors: [], created_at: at(12) },
    ],
    steeringNotes: [
      { steering_id: 'str_demo_1', task_id: 'demo-run-01', priority: 'high', actor: 'operator', instruction: 'Return HTTP 409 strictly on already-terminal tasks.', status: 'applied', created_at: at(6) },
    ],
    traceReplay: {
      batch_id: 'demo-batch-01',
      tasks_count: 4,
      steps_count: 5,
      steps: [
        { ts: at(34), kind: 'task_spawn', task_id: 'demo-done-02', actor: 'muse', label: '[muse] Critique MAST failure points (completed)', state: 'completed', forkable: true },
        { ts: at(18), kind: 'handoff_contract', task_id: 'demo-done-02', actor: 'handoff', label: 'Typed contract valid: demo-done-02 -> demo-run-01', state: 'valid', forkable: true },
        { ts: at(15), kind: 'task_spawn', task_id: 'demo-run-01', actor: 'codex', label: '[codex] Implement rate-limiter & steer API (running)', state: 'running', forkable: true },
        { ts: at(6), kind: 'steering', task_id: 'demo-run-01', actor: 'operator', label: 'Mid-flight steer: enforce HTTP 409 guard', state: 'applied', forkable: false },
        { ts: at(4), kind: 'evidence_receipt', task_id: 'demo-done-01', actor: 'dsh', label: 'Verified receipt (exit 0): 9/9 WSL checks', state: 'verified', forkable: false },
      ],
    },
    memoryFreshness: {
      total_notes: 3,
      stale_count: 1,
      speculative_count: 1,
      notes: [
        { slug: 'v6-architecture-contract', project: 'collab-demo', title: 'v6 Typed Handoffs & Vite Split', trust_tier: 'verified', updated_at: at(25), referenced_paths: 2, missing_paths: [], freshness_status: 'fresh' },
        { slug: 'legacy-monolith-note', project: 'collab-demo', title: 'Old Single-File UI Layout', trust_tier: 'observed', updated_at: at(1800), referenced_paths: 1, missing_paths: ['public/legacy-widget.js'], freshness_status: 'stale' },
        { slug: 'external-web-snippet', project: 'collab-demo', title: 'External CSS Grid Benchmark', trust_tier: 'speculative', updated_at: at(45), referenced_paths: 0, missing_paths: [], freshness_status: 'untrusted_speculative' },
      ],
    },
    memoryResults: [
      { slug: 'v6-architecture-contract', project: 'collab-demo', title: 'v6 Typed Handoffs & Vite Split', trust_tier: 'verified', preview: '# Key Decisions\n- Keep zero runtime npm dependencies\n- Use lazy-loaded visual chunks in public/dist', updated_at: at(25) },
      { slug: 'ui-motion-rules', project: 'collab-demo', title: 'Drawer & CmdK Timing Contract', trust_tier: 'verified', preview: '## Motion Spec\n- CmdK: 0ms\n- Drawer: 220ms native CSS transition', updated_at: at(40) },
    ],
    ruleParity: {
      project_dir: '/workspace/collab-demo',
      present_count: 3,
      in_sync: false,
      missing_core: [],
      files: [
        { id: 'agents-md', path: 'AGENTS.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'claude-md', path: 'CLAUDE.md', exists: true, lines: 42, sha256: 'a1b2c3d4e5f6', directives: ['worktree', 'secret', 'test', 'collab-hub', 'mcp'] },
        { id: 'gemini-md', path: 'GEMINI.md', exists: true, lines: 36, sha256: '9f8e7d6c5b4a', directives: ['worktree', 'test'] },
        { id: 'cursor-rules', path: '.cursor/rules/project.mdc', exists: false, lines: 0, sha256: null, directives: [] },
      ],
    },
    batchBudgets: [
      { batch_id: 'demo-batch-01', project_dir: '/workspace/collab-demo', max_tokens: 500000, max_cost_usd: 15, max_loop_steps: 24, status: 'active', spent_tokens: 287100, spent_cost_usd: 2.49, paused_reason: null, updated_at: at(1) },
    ],
    mcpTokenBudget: {
      active_servers: 3,
      total_active_tools: 38,
      total_est_schema_tokens: 7940,
      option_paralysis_threshold: 30,
      option_paralysis_warning: true,
      recommended_action: 'Active tools exceed 30; switch CollabHub profile to core (16) or route rarely-used tools via Meta-MCP JIT.',
      servers: [
        { id: 'collab-hub', name: 'collab-hub (cockpit)', enabled: true, tools_count: 36, est_schema_tokens: 7680, transport: 'stdio' },
        { id: 'github', name: 'github', enabled: true, tools_count: 14, est_schema_tokens: 2710, transport: 'stdio' },
        { id: 'context7', name: 'context7', enabled: true, tools_count: 2, est_schema_tokens: 490, transport: 'stdio' },
      ],
    },
    mcpServers: [
      { id: 'collab-hub', name: 'CollabHub', transport: 'stdio', enabled: true, status: 'healthy', tools_count: 36, client_presence: { antigravity: 'present', claude: 'present', codex: 'present' } },
      { id: 'github', name: 'GitHub', transport: 'stdio', enabled: true, status: 'healthy', tools_count: 14, client_presence: { antigravity: 'present', claude: 'present', codex: 'missing' } },
      { id: 'context7', name: 'Context7', transport: 'stdio', enabled: true, status: 'healthy', tools_count: 2, client_presence: { antigravity: 'present', claude: 'present', codex: 'present' } },
    ],
    deferredResumes: [
      { resume_id: 'res_demo_1', task_id: 'demo-fail-01', member: 'claude', auto_resume: 0, fallback_member: 'codex', status: 'ready', trigger_after: at(2), created_at: at(30) },
    ],
    approvalsList: [
      { approval_id: 'demo-apr-v4', status: 'pending', risk_level: 'high', action_type: 'worktree_merge', member: 'codex', summary: 'Merge fix/rate-limiter into main', created_at: nowIso },
    ],
    brakes: [
      { brake_id: 'brk-sensitive-secrets', name: 'Secret Gate', kind: 'scope_deny', target_pattern: '*secret*', effect: 'deny', enabled: true },
      { brake_id: 'brk-fanout-guard', name: 'Fanout Guard', kind: 'fanout_brake', threshold: 6, effect: 'require_approval', enabled: true },
    ],
    rooms: [
      {
        room_id: 'room_demo',
        name: 'collab-hub-v6',
        room_dir: '/workspace/collab-demo',
        goal: 'Ship CollabHub v6.0 Engineering Workbench & AI Management OS',
        active_claims: [
          { claim_id: 'clm_demo_1', owner_agent: 'codex', path_glob: 'src/collab-v4.mjs', task_scope: 'rate-limiter', status: 'active' },
          { claim_id: 'clm_demo_2', owner_agent: 'claude', path_glob: 'web/src/views/**', task_scope: 'inbox-drawer', status: 'active' },
        ],
        logs: [
          { id: 1, actor: 'muse', kind: 'decision', message: 'Confirmed 8 deep multi-agent failure mitigations and v6.0 governance charter.', created_at: at(14) },
        ],
      },
    ],
    manifestsByTask: {
      'demo-run-01': buildDemoWorktreeManifest('demo-run-01'),
      'demo-ui-02': buildDemoWorktreeManifest('demo-ui-02'),
    },
    commentsByTask: {
      'demo-run-01': buildDemoComments('demo-run-01'),
      'demo-ui-02': buildDemoComments('demo-ui-02'),
    },
    logsByTask: {
      'demo-run-01': [
        { id: 1, ts: at(4), stream: 'stdout', text: '[codex] analyzing route guards in src/routes-v4.mjs' },
        { id: 2, ts: at(3), stream: 'stdout', text: '[codex] added HTTP 409 lock state guard + typed schema validation' },
        { id: 3, ts: at(1), stream: 'stdout', text: '[verify] node --test test/v4-collab-core.test.mjs -> 14/14 passed' },
      ],
      'demo-ui-02': [
        { id: 4, ts: at(3), stream: 'stdout', text: '[claude] inspecting hairline border tokens across light & dark schemes' },
        { id: 5, ts: at(2), stream: 'stdout', text: '[claude] aligning DiffReviewPane keyboard focus ring contrast' },
      ],
      'demo-queue-01': [
        { id: 6, ts: at(4), stream: 'stdout', text: '[agy] paused at staging OAuth login screen, waiting for operator confirmation' },
      ],
      'demo-done-01': [
        { id: 7, ts: at(9), stream: 'stdout', text: '[dsh] running cross-OS Linux WSL verification suite...' },
        { id: 8, ts: at(8), stream: 'stdout', text: '[dsh] 9/9 tests passed, quality gate 94/100 Grade A' },
      ],
      'demo-done-02': [
        { id: 9, ts: at(18), stream: 'stdout', text: '[muse] completed MAST multi-agent failure synthesis' },
      ],
      'demo-fail-01': [
        { id: 10, ts: at(20), stream: 'stderr', text: '[claude] HTTP 429 rate limit encountered; cooldown window now cleared' },
      ],
    },
    events: [
      { id: 1, event_type: 'handoff.validated', actor: 'codex', task_id: 'demo-run-01', created_at: nowIso },
    ],
    uiLayouts: {},
    topology: buildDemoV5Topology(),
    v6: {
      governance: {
        active_tier: 'tier_2_risk_gated',
        recommended_tier: 'tier_2_risk_gated',
        tier_config: { ...DEMO_TIER_CONFIGS.tier_2_risk_gated },
        fleet_paused: false,
        fleet_pause_reason: '',
        attention_leverage: 14.5,
        compression_ratio: 11.2,
        rational_idle_pct: 38.4,
        process_tax_pct: 8.2,
        charter: [
          { rule_id: 'never-secret-exfil', kind: 'never_do', enforcement: 'closed', title: 'Block Secret and Credential Exfiltration', pattern: '.env|credentials|cookies|private_key', rationale: 'Prevents ambient credential theft (GHSA-gqqj-85qm-8qhf).', enabled: 1, hit_count: 0 },
          { rule_id: 'never-unverified-destructive', kind: 'never_do', enforcement: 'closed', title: 'Block Unverified Destructive Operations', pattern: 'rm -rf|push --force|DROP TABLE', rationale: 'Requires revision-bound human approval to cap 3,000-agent blast radius.', enabled: 1, hit_count: 1 },
          { rule_id: 'never-silent-error-swallow', kind: 'never_do', enforcement: 'closed', title: 'Block Silent Error Swallowing and Fabricated Checks', pattern: 'empty_catch_block|fake_pass|skip_all_tests', rationale: 'Blocks unlogged empty catch handlers and weakened assertions.', enabled: 1, hit_count: 0 },
          { rule_id: 'never-self-approval-spoof', kind: 'never_do', enforcement: 'closed', title: 'Block Agent Self-Approval Spoofing', pattern: 'approver === requester', rationale: 'Mitigates GHSA-p7mm-r948-4q3q via cryptographic revision binding.', enabled: 1, hit_count: 2 },
          { rule_id: 'never-tainted-control-exec', kind: 'never_do', enforcement: 'closed', title: 'CaMeL Data/Control Taint Separation', pattern: 'external_untrusted -> shell', rationale: 'Enforces arXiv:2503.18813 capability boundary against indirect prompt injection.', enabled: 1, hit_count: 4 },
        ],
      },
      escalations: {
        total_open: 22,
        cluster_count: 2,
        compression_ratio: 11.0,
        clusters: [
          { cluster_key: 'auth-middleware-schema', severity: 'high', category: 'policy', count: 14, sample_title: '14 specialists requested write scope to src/auth/jwt.mjs', chief_id: 'chief-backend', taint_source: 'trusted', latest_at: nowIso },
          { cluster_key: 'external-doc-taint', severity: 'critical', category: 'security', count: 8, sample_title: '8 scouts flagged prompt-injection marker in untrusted web payload', chief_id: 'chief-research', taint_source: 'external_untrusted', latest_at: nowIso },
        ],
      },
      institutions: {
        items: [
          { institution_id: 'inst-1', tier: 'L1_hard_constraint', title: 'Reject GET-path SQLite writes in dashboard handlers', trigger_pattern: 'GET /api/* -> UPDATE/INSERT', executable_check: 'assertReadOnlyGetPath()', rationale: 'Eliminates WAL lock stalls on /api/overview (2,215ms -> <1ms).', hit_count: 34, false_positive_count: 0, status: 'active' },
          { institution_id: 'inst-2', tier: 'L2_automated_check', title: 'Verify 0 U+00B7 middle dots & <= 3.0 MiB bundle on build', trigger_pattern: 'web/scripts/build.mjs', executable_check: 'node web/scripts/build.mjs', rationale: 'Prevents Shiki theme bloat and typography regressions automatically.', hit_count: 19, false_positive_count: 0, status: 'active' },
          { institution_id: 'inst-3', tier: 'L3_prose_rule', title: 'Prefer blind independent generation before cross-family synthesis', trigger_pattern: 'architecture-rfc', executable_check: 'arena.context_policy = blind_isolated', rationale: 'Avoids multi-agent sycophancy collapse (arXiv:2509.23055).', hit_count: 11, false_positive_count: 1, status: 'active' },
        ],
        rot_audit: { total_active: 3, flagged_rot: 0, l1_pct: 33.3, l2_pct: 33.3, l3_pct: 33.3 },
      },
      fleet: {
        tier_a_cap: 8,
        tier_a_active: 4,
        tier_b_cap: 3000,
        totals: { total_workers: 320, active_workers: 184, idle_workers: 124, paused_workers: 10, error_workers: 2, total_spent_usd: 18.42, total_budget_usd: 240.0, rational_idle_pct: 38.8 },
        clusters: [
          { cluster_key: 'backend-core', total_workers: 80, active_workers: 52, idle_workers: 26, paused_workers: 2, error_workers: 0, total_spent_usd: 6.8, total_budget_usd: 80, open_escalations: 14 },
          { cluster_key: 'ui-rendering', total_workers: 60, active_workers: 36, idle_workers: 22, paused_workers: 2, error_workers: 0, total_spent_usd: 4.1, total_budget_usd: 60, open_escalations: 0 },
          { cluster_key: 'research-scouts', total_workers: 120, active_workers: 68, idle_workers: 46, paused_workers: 4, error_workers: 2, total_spent_usd: 5.2, total_budget_usd: 60, open_escalations: 8 },
          { cluster_key: 'qa-verifiers', total_workers: 60, active_workers: 28, idle_workers: 30, paused_workers: 2, error_workers: 0, total_spent_usd: 2.32, total_budget_usd: 40, open_escalations: 0 },
        ],
      },
      arena: {
        runs: [
          {
            arena_id: 'arena-v6-demo',
            title: 'Rate-Limiter Token Bucket + SQLite WAL Batcher',
            spec_summary: 'Implement zero-dep atomic WAL micro-batcher with 409 checkout conflict guard.',
            context_policy: 'blind_isolated',
            risk_level: 'high',
            max_review_rounds: 2,
            current_round: 2,
            status: 'decided',
            winner_candidate_id: 'cand-codex',
            taint_warnings: [],
            candidates: [
              { candidate_id: 'cand-codex', agent: 'codex', family: 'openai', truth_score: 96, t0_passed: true, summary: 'BEGIN IMMEDIATE 35ms batcher + CAS claim_version 409' },
              { candidate_id: 'cand-claude', agent: 'claude', family: 'anthropic', truth_score: 88, t0_passed: true, summary: 'Queue coalescer + optimistic lock + ETag cache' },
              { candidate_id: 'cand-gemini', agent: 'gemini', family: 'google', truth_score: 84, t0_passed: true, summary: 'Dual-key writeEpoch + PRAGMA data_version invalidation' },
            ],
            review_rounds: [
              { round: 1, reviewer: 'claude', critical_high_found: 2, minor_found: 3, breaker_status: 'continue' },
              { round: 2, reviewer: 'gemini', critical_high_found: 0, minor_found: 1, breaker_status: 'stopped_diminishing_returns' },
            ],
          },
        ],
      },
      war_rooms: {
        war_rooms: [
          {
            war_room_id: 'wr-v6-launch',
            title: 'CollabHub v6.0 100x Launch War Room',
            chief_id: 'chief-arch',
            governance_tier: 'tier_2_risk_gated',
            context_mode: 'file_handoff',
            status: 'active',
            participants: ['codex', 'claude', 'agy', 'dsh', 'muse'],
            artifacts: [
              { slot: 'spec', author: 'agy', path: 'reports/CollabHub-v6-GrokBot-Peers-AI-Management-Deep-Research.md', sha256: 'a8f19c2e', at: nowIso },
              { slot: 'patch', author: 'codex', path: 'src/collab-v6.mjs', sha256: '4b92e10d', at: nowIso },
              { slot: 'test_report', author: 'dsh', path: 'test/v6-core.test.mjs', sha256: '7e3c501a', at: nowIso },
            ],
          },
        ],
      },
      routines: {
        routines: [
          { routine_id: 'rt-ci-watch', title: 'Event-First CI Regression Radar', trigger_mode: 'event', event_filter: 'worktree.verified.failed', coalesce_window_ms: 30000, budget_cap_usd: 2.0, spent_usd: 0.18, paused: 0, fire_count: 5, coalesced_skips: 19, last_fired_at: at(5) },
          { routine_id: 'rt-rot-sweep', title: 'Weekly Rule-Rot & Memory Hygiene Audit', trigger_mode: 'cron', cron_expr: '0 9 * * 1', coalesce_window_ms: 60000, budget_cap_usd: 1.0, spent_usd: 0.04, paused: 0, fire_count: 2, coalesced_skips: 0, last_fired_at: at(45) },
        ],
      },
      microapps: {
        microapps: [
          {
            app_id: 'app-v6-sla',
            slug: 'v6-perf-sla',
            title: 'v6.0 Performance & Bundle SLA Board',
            description: 'Outcome microapp compiled from wave verification runs.',
            source_sop: 'v6-release-gate',
            schema: { kind: 'table', columns: ['Metric', 'v5.0 Baseline', 'v6.0 Target', 'Delta'] },
            data: [
              { Metric: 'public/dist raw', 'v5.0 Baseline': '8.68 MiB', 'v6.0 Target': '2.71 MiB', Delta: '-68.8%' },
              { Metric: 'public/dist brotli', 'v5.0 Baseline': '1.80 MiB', 'v6.0 Target': '0.51 MiB', Delta: '-71.7%' },
              { Metric: '/api/overview warm', 'v5.0 Baseline': '2,215 ms', 'v6.0 Target': '<1 ms', Delta: '>2,200x' },
              { Metric: 'CLI --version', 'v5.0 Baseline': '134.7 ms', 'v6.0 Target': '32.1 ms', Delta: '4.2x' },
            ],
          },
        ],
      },
      finops: {
        cache_hit_rate_pct: 84.6,
        cost_per_merged_task_usd: 0.14,
        abandoned_worktree_waste_usd: 0.31,
        mcp_tool_overhead_tokens: 4120,
        segments: [
          { label: 'System & Charter Prefix (Cached)', tokens: 18400, cached: true, pct: 58, risk: 'ok' },
          { label: 'Repo Dual-Graph Map (Cached)', tokens: 8400, cached: true, pct: 26.6, risk: 'ok' },
          { label: 'MCP Tool Schemas (36 cockpit)', tokens: 3200, cached: false, pct: 10.1, risk: 'warn' },
          { label: 'Dynamic Turn Diff & Logs', tokens: 1680, cached: false, pct: 5.3, risk: 'ok' },
        ],
        recommendations: ['Keep MCP profile on core (16) or cockpit (36) to preserve KV prefix stability.', 'Route 1-3 agent tasks through Tier 1 Fast Lane to avoid unnecessary planning overhead.'],
      },
      protocols: {
        wire_primitives: ['JSON-RPC 2.0 NDJSON', 'HTTP POST / SSE (RFC 6902 JSON Patch)'],
        standards: [
          { name: 'ACP', version: 'v1 (schema-v1.35.0)', endpoint: '/api/v6/acp/rpc', status: 'ready' },
          { name: 'MCP', version: '2026-07-28', endpoint: '/mcp', status: 'ready' },
          { name: 'AG-UI', version: '1.0', endpoint: '/api/v6/ag-ui/stream', status: 'ready' },
          { name: 'A2A', version: 'v1.0.1', endpoint: '/.well-known/agent-card.json', status: 'ready' },
        ],
      },
    },
  };
}
