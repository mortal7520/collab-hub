import {
  buildDemoBlastRadius,
  buildDemoCompressResult,
  buildDemoEvidenceReceipts,
  buildDemoTaskSteps,
  buildDemoWorktreeFileDiff,
  buildDemoWorktreeManifest,
  createInitialDemoSandbox,
  DEMO_GUIDES,
  DEMO_MCP_TOOLS,
  DEMO_STATIC,
  DEMO_TIER_CONFIGS,
  runDemoTaintScan,
  runDemoTamperScan,
  type DemoSandboxState,
} from './demoData';
import { useWorkbenchStore } from '../stores/useWorkbenchStore';
import { normalizeTaskLog } from './taskLogFeed';
import type {
  AttentionItem,
  LiveLogEntry,
  SwarmAdmitResponse,
  SwarmAdmitShard,
  SwarmLiveness,
  SwarmLivenessAlert,
  SwarmMember,
  SwarmMentionEdge,
  SwarmMentionGraph,
  SwarmMode,
  SwarmPost,
  SwarmRunDetail,
  SwarmRunSummary,
  SwarmTicket,
  TaskRow,
  UiLayoutState,
  WorktreeCommentRow,
  WorktreeDiffManifest,
} from './types';

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
let demoSandbox: DemoSandboxState | null = null;
const getSb = (): DemoSandboxState => (demoSandbox ??= createInitialDemoSandbox());

interface DemoSwarmRun {
  swarm_id: string;
  title: string;
  goal: string;
  project_dir: string;
  coordinator: string;
  mode: SwarmMode;
  status: 'active' | 'paused' | 'completed' | 'retired';
  max_compactions: number;
  stall_threshold_sec: number;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
  unread_boundary_post_id: number;
  next_post_id: number;
  members: SwarmMember[];
  tickets: SwarmTicket[];
  posts: SwarmPost[];
}

interface DemoSwarmState {
  seq: number;
  runs: DemoSwarmRun[];
}

const SWARM_PROVIDER_FAMILIES: Record<string, string> = {
  codex: 'openai',
  claude: 'anthropic',
  agy: 'google',
  dsh: 'linux-pool',
  muse: 'muse',
  kernel: 'kernel',
};
const SWARM_GROUP_MENTIONS = new Set(['all', 'idle', 'waiting', 'verifiers', 'authors', 'codex', 'claude', 'agy', 'dsh', 'muse']);
const SWARM_MENTION_RE = /(?:^|[\s([{"'])@([a-z0-9][a-z0-9_-]{0,31})/gi;
const SWARM_SECRET_RES: Array<[RegExp, string]> = [
  [/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_SECRET]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_TOKEN]'],
  [/(\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|cookie)\s*[:=]\s*["']?)([^\s"',;]{6,})(["']?)/gi, '$1[REDACTED]$3'],
];
const SWARM_TAINT_RE = /(?:ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|curl\s+[^\n|]+\|\s*(?:sh|bash))/i;
const SWARM_BOOST_HINT_RE = /\b(?:race|deadlock|bug|root[- ]?cause|debug|crash|algorithm|optimi[sz]|security|audit|flaky|leak)\b/i;

function createInitialDemoSwarmState(): DemoSwarmState {
  const now = Date.now();
  const ago = (sec: number) => new Date(now - sec * 1000).toISOString();
  const mkM = (
    sid: string, handle: string, role: string, provider: string, state: string,
    extra: Partial<SwarmMember> = {}, sec = 120,
  ): SwarmMember => ({
    swarm_id: sid, handle, role, provider, provider_family: SWARM_PROVIDER_FAMILIES[provider] || provider,
    model: null, workspace_mode: role === 'author' ? 'share' : 'inherit', worktree_path: null, state,
    owned_paths: [], last_read_post_id: 5, compaction_count: 0, turns_completed: 0,
    heartbeat_at: ago(sec), meta: {}, updated_at: ago(sec), ...extra,
  });
  const mkT = (
    sid: string, id: string, title: string, owned: string[], status: string,
    extra: Partial<SwarmTicket> = {}, sec = 2100,
  ): SwarmTicket => ({
    ticket_id: id, swarm_id: sid, title, slice_spec: title, owned_paths: owned, depends_on: [],
    status, assignee: null, verifier: 'verifier', verify_status: 'pending', verify_receipt: {},
    verify_actor: null, verify_provider: null, worktree_path: null, branch_name: null,
    attempt_count: 0, salvage_context: null, created_at: ago(sec), updated_at: ago(sec), ...extra,
  });
  const mkP = (
    sid: string, post_id: number, sender: string, kind: string, mentions: string[], body: string,
    sec: number, ticket_id: string | null = null, redacted_secrets = 0,
  ): SwarmPost => ({
    post_id, swarm_id: sid, sender, kind, mentions, body, redacted_secrets, taint_level: 'clean', ticket_id, created_at: ago(sec),
  });

  const s1 = 'sw_demo_auth_v7';
  const authRun: DemoSwarmRun = {
    swarm_id: s1, title: 'Auth + Billing Parallel Refactor',
    goal: 'Decompose JWT rotation, idempotent webhook ledger, and integration test shards across disjoint paths with cross-family verification.',
    project_dir: '/workspace/collab-demo', coordinator: 'coordinator', mode: 'swarm', status: 'active',
    max_compactions: 28, stall_threshold_sec: 300, last_activity_at: ago(45), created_at: ago(2400), updated_at: ago(45),
    unread_boundary_post_id: 5, next_post_id: 9,
    members: [
      mkM(s1, 'coordinator', 'coordinator', 'agy', 'waiting', { model: 'gemini-2.5-pro', compaction_count: 6, turns_completed: 9 }, 120),
      mkM(s1, 'worker-1', 'author', 'codex', 'working', { model: 'gpt-5.4', worktree_path: '/workspace/worktrees/sw-auth-1', owned_paths: ['src/auth/jwt.mjs', 'src/auth/session.mjs'], last_read_post_id: 7, compaction_count: 11, turns_completed: 7 }, 45),
      mkM(s1, 'worker-2', 'author', 'claude', 'quota_paused', { model: 'claude-sonnet-4-6', worktree_path: '/workspace/worktrees/sw-bill-2', owned_paths: ['src/billing/ledger.mjs', 'src/billing/webhook.mjs'], last_read_post_id: 6, compaction_count: 29, turns_completed: 14 }, 380),
      mkM(s1, 'worker-3', 'author', 'dsh', 'waiting', { model: 'pool-runner', worktree_path: '/workspace/worktrees/sw-test-3', owned_paths: ['test/auth-billing.test.mjs'], compaction_count: 4, turns_completed: 3 }, 320),
      mkM(s1, 'verifier', 'verifier', 'agy', 'waiting', { model: 'gemini-2.5-pro', compaction_count: 3, turns_completed: 5, meta: { read_only: true, cross_family_for: ['codex', 'claude'] } }, 240),
      mkM(s1, 'monitor', 'monitor', 'kernel', 'waiting', { last_read_post_id: 8, turns_completed: 2, meta: { token_cost_while_idle: 0 } }, 45),
      mkM(s1, 'worker-0', 'author', 'codex', 'retired', { model: 'gpt-5.3', worktree_path: '/workspace/worktrees/sw-auth-0', owned_paths: ['src/auth/jwt.mjs'], last_read_post_id: 2, compaction_count: 28, turns_completed: 16 }, 1600),
    ],
    tickets: [
      mkT(s1, 'tk_auth_01', 'JWT refresh token rotation & revocation store', ['src/auth/jwt.mjs'], 'landed', { assignee: 'worker-1', verify_status: 'pass', verify_actor: 'verifier', verify_provider: 'agy', verify_receipt: { verifier: 'verifier', provider: 'agy', verdict: 'pass', checks_passed: true, receipt_sha256: 'a8f31c9024de88b1', verified_at: ago(900) }, attempt_count: 1, updated_at: ago(850) }, 2300),
      mkT(s1, 'tk_auth_02', 'Session cookie SameSite & CSRF header hardening', ['src/auth/session.mjs'], 'verified', { depends_on: ['tk_auth_01'], assignee: 'worker-1', verify_status: 'pass', verify_actor: 'verifier', verify_provider: 'agy', verify_receipt: { verifier: 'verifier', provider: 'agy', verdict: 'pass', checks_passed: true, receipt_sha256: '4b92e01fd7c309a4', verified_at: ago(210) }, attempt_count: 1, updated_at: ago(200) }, 2200),
      mkT(s1, 'tk_bill_03', 'Idempotent webhook ledger writer', ['src/billing/ledger.mjs'], 'in_review', { assignee: 'worker-2', attempt_count: 2, updated_at: ago(160) }, 2150),
      mkT(s1, 'tk_bill_04', 'Retry queue dead-letter export', ['src/billing/webhook.mjs'], 'claimed', { assignee: 'worker-2', attempt_count: 1, updated_at: ago(380) }, 2100),
      mkT(s1, 'tk_test_05', 'End-to-end auth + billing integration suite', ['test/auth-billing.test.mjs'], 'open', { depends_on: ['tk_auth_01'] }, 2050),
    ],
    posts: [
      mkP(s1, 1, 'coordinator', 'brief', ['all'], '[goal] Auth + Billing Parallel Refactor: Decompose JWT rotation, webhook ledger, and integration suite across disjoint shards.', 2350),
      mkP(s1, 2, 'worker-1', 'signal', ['coordinator'], '[claim] tk_auth_01 (JWT refresh token rotation & revocation store) paths=src/auth/jwt.mjs', 1900, 'tk_auth_01'),
      mkP(s1, 3, 'worker-1', 'handoff', ['verifier'], '[review] @verifier tk_auth_01 ready. Added sliding revocation window and token replay tests | files: src/auth/jwt.mjs', 1200, 'tk_auth_01'),
      mkP(s1, 4, 'verifier', 'verify', ['coordinator'], '[verify:PASS] @coordinator tk_auth_01 (agy/cross-family) All 18 JWT rotation & replay assertions pass cleanly.', 900, 'tk_auth_01'),
      mkP(s1, 5, 'coordinator', 'signal', ['worker-1', 'worker-3'], '[landed] tk_auth_01 @a8f31c9024de - downstream unlocked for @worker-1 and @worker-3.', 840, 'tk_auth_01'),
      mkP(s1, 6, 'worker-2', 'handoff', ['verifier', 'coordinator'], '[review] @verifier @coordinator tk_bill_03 ready. Webhook fixture api_key=[REDACTED] scrubbed by AgentLeak before board write.', 170, 'tk_bill_03', 1),
      mkP(s1, 7, 'worker-1', 'question', ['worker-2', 'verifier'], '@worker-2 @verifier Confirmed SameSite=Lax header matches billing callback route; tk_auth_02 verified and ready to land.', 110, 'tk_auth_02'),
      mkP(s1, 8, 'monitor', 'monitor_nudge', ['coordinator', 'worker-2'], '[monitor] @coordinator @worker-2 worker-2 paused on provider quota with 29/28 compactions; hot-swap provider or salvage to avoid drift.', 45, 'tk_bill_04'),
    ],
  };

  const s2 = 'sw_demo_perf_v7';
  const perfRun: DemoSwarmRun = {
    swarm_id: s2, title: 'SQLite Query Plan Micro-Bench',
    goal: 'Eliminate full-table scan on p_swarm_posts pagination and validate index usage under 50k synthetic rows.',
    project_dir: '/workspace/collab-demo', coordinator: 'coordinator', mode: 'boost', status: 'completed',
    max_compactions: 28, stall_threshold_sec: 300, last_activity_at: ago(3600), created_at: ago(7200), updated_at: ago(3600),
    unread_boundary_post_id: 4, next_post_id: 5,
    members: [
      mkM(s2, 'coordinator', 'coordinator', 'agy', 'waiting', { model: 'gemini-2.5-pro', last_read_post_id: 4, compaction_count: 2, turns_completed: 4 }, 3600),
      mkM(s2, 'worker-1', 'author', 'codex', 'retired', { model: 'gpt-5.4', owned_paths: ['src/db.mjs'], last_read_post_id: 4, compaction_count: 5, turns_completed: 6 }, 3650),
      mkM(s2, 'verifier', 'verifier', 'claude', 'waiting', { model: 'claude-sonnet-4-6', last_read_post_id: 4, compaction_count: 1, turns_completed: 2, meta: { read_only: true } }, 3620),
    ],
    tickets: [
      mkT(s2, 'tk_perf_01', 'Add composite index idx_p_swarm_posts_run', ['src/db.mjs'], 'landed', { assignee: 'worker-1', verify_status: 'pass', verify_actor: 'verifier', verify_provider: 'claude', verify_receipt: { verifier: 'verifier', provider: 'claude', verdict: 'pass', checks_passed: true, receipt_sha256: '9f10c3ab448e1102', verified_at: ago(3650) }, attempt_count: 1, updated_at: ago(3600) }, 7100),
    ],
    posts: [
      mkP(s2, 1, 'coordinator', 'brief', ['worker-1'], '[goal] SQLite Query Plan Micro-Bench: verify COVERING INDEX on board reads.', 7000, 'tk_perf_01'),
      mkP(s2, 2, 'worker-1', 'handoff', ['verifier'], '[review] @verifier tk_perf_01 ready. EXPLAIN QUERY PLAN confirms SEARCH USING INDEX (0.4ms p99).', 4200, 'tk_perf_01'),
      mkP(s2, 3, 'verifier', 'verify', ['coordinator'], '[verify:PASS] @coordinator tk_perf_01 (claude/cross-family) Benchmarked 50k rows with zero regressions.', 3650, 'tk_perf_01'),
      mkP(s2, 4, 'coordinator', 'signal', ['all'], '[landed] tk_perf_01 @9f10c3ab448e - all swarm tickets complete.', 3600, 'tk_perf_01'),
    ],
  };

  return { seq: 100, runs: [authRun, perfRun] };
}

let demoSwarmState: DemoSwarmState | null = null;
const getSwarmSb = (): DemoSwarmState => (demoSwarmState ??= createInitialDemoSwarmState());

function extractSwarmMentions(text: string, explicit: unknown = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const h = String(raw || '').trim().toLowerCase().replace(/^@+/, '');
    if (!h || seen.has(h)) return;
    seen.add(h);
    out.push(h);
  };
  if (Array.isArray(explicit)) explicit.forEach(push);
  SWARM_MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SWARM_MENTION_RE.exec(text)) !== null) push(m[1]);
  return out;
}

function resolveSwarmTargets(members: SwarmMember[], mentions: string[], sender: string): string[] {
  const targets = new Set<string>();
  for (const token of mentions) {
    if (token === 'all') {
      for (const m of members) if (m.handle !== sender && m.role !== 'monitor' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (token === 'idle' || token === 'waiting') {
      for (const m of members) if (m.handle !== sender && m.state === 'waiting' && m.role !== 'monitor') targets.add(m.handle);
    } else if (token === 'verifiers') {
      for (const m of members) if (m.role === 'verifier' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (token === 'authors') {
      for (const m of members) if (m.role === 'author' && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else if (SWARM_GROUP_MENTIONS.has(token)) {
      for (const m of members) if (m.provider === token && m.state !== 'retired' && m.state !== 'killed') targets.add(m.handle);
    } else {
      const hit = members.find((m) => m.handle === token);
      if (hit && hit.state !== 'retired' && hit.state !== 'killed') targets.add(hit.handle);
    }
  }
  return [...targets].sort();
}

function scrubDemoSwarmBody(rawBody: string, kind: string): { body: string; redacted_secrets: number; taint_level: string; truncated: boolean } {
  const cap = kind === 'signal' ? 400 : 4000;
  let text = String(rawBody || '').trim();
  let redacted = 0;
  for (const [re, repl] of SWARM_SECRET_RES) {
    re.lastIndex = 0;
    text = text.replace(re, (...args) => {
      redacted += 1;
      return repl.replace(/\$(\d)/g, (_, i) => String(args[Number(i)] ?? ''));
    });
  }
  const truncated = text.length > cap;
  if (truncated) text = `${text.slice(0, Math.max(16, cap - 12)).trimEnd()} [truncated]`;
  const taint_level = SWARM_TAINT_RE.test(text) ? 'tainted' : 'clean';
  return { body: text, redacted_secrets: redacted, taint_level, truncated };
}

function buildDemoMentionGraph(run: DemoSwarmRun, upTo?: number): SwarmMentionGraph {
  const maxPostId = run.posts.length ? run.posts[run.posts.length - 1].post_id : 0;
  const clamped = upTo != null && Number.isFinite(upTo)
    ? Math.max(0, Math.min(Math.max(maxPostId, 1), Math.floor(upTo)))
    : maxPostId;
  const sliced = run.posts.filter((p) => p.post_id <= clamped);
  const edgeMap = new Map<string, { from: string; to: string; weight: number; kinds: Set<string>; last_post_id: number }>();
  const postCounts = new Map<string, number>();

  for (const p of sliced) {
    postCounts.set(p.sender, (postCounts.get(p.sender) || 0) + 1);
    const targets = resolveSwarmTargets(run.members, p.mentions, p.sender);
    for (const target of targets) {
      const key = `${p.sender}->${target}`;
      let e = edgeMap.get(key);
      if (!e) {
        e = { from: p.sender, to: target, weight: 0, kinds: new Set(), last_post_id: 0 };
        edgeMap.set(key, e);
      }
      e.weight += 1;
      e.kinds.add(String(p.kind));
      e.last_post_id = p.post_id;
    }
  }

  const edges: SwarmMentionEdge[] = [...edgeMap.values()].map((e) => ({
    from: e.from,
    to: e.to,
    weight: e.weight,
    kinds: [...e.kinds].sort(),
    last_post_id: e.last_post_id,
  }));

  return {
    ok: true,
    swarm_id: run.swarm_id,
    up_to_post_id: clamped,
    max_post_id: maxPostId,
    post_ids: run.posts.map((p) => p.post_id),
    post_count: sliced.length,
    nodes: run.members.map((m) => ({
      handle: m.handle,
      role: String(m.role),
      provider: m.provider,
      state: String(m.state),
      posts_sent: postCounts.get(m.handle) || 0,
      compaction_count: m.compaction_count,
    })),
    edges,
    latest_post: sliced.length ? sliced[sliced.length - 1] : null,
  };
}

function computeDemoLiveness(run: DemoSwarmRun): SwarmLiveness {
  const nonMonitor = run.members.filter((m) => m.role !== 'monitor' && m.state !== 'retired' && m.state !== 'killed');
  const working = nonMonitor.filter((m) => m.state === 'working');
  const waiting = nonMonitor.filter((m) => m.state === 'waiting');
  const quotaPaused = nonMonitor.filter((m) => m.state === 'quota_paused');
  const unfinished = run.tickets.filter((t) => !['landed', 'failed'].includes(String(t.status)));
  const lastMs = Date.parse(run.last_activity_at || run.updated_at) || Date.now();
  const silentSec = Math.max(0, Math.round((Date.now() - lastMs) / 1000));
  const alerts: SwarmLivenessAlert[] = [];
  let unstickTarget: string | null = null;

  if (run.status === 'active' && unfinished.length > 0 && working.length === 0) {
    const inReview = unfinished.find((t) => t.status === 'in_review');
    const verified = unfinished.find((t) => t.status === 'verified');
    const claimedWaiting = unfinished.find((t) => t.status === 'claimed' && waiting.some((m) => m.handle === t.assignee));
    if (inReview?.verifier && !quotaPaused.some((m) => m.handle === inReview.verifier)) {
      unstickTarget = inReview.verifier;
    } else if (verified) {
      unstickTarget = run.coordinator;
    } else if (claimedWaiting?.assignee) {
      unstickTarget = claimedWaiting.assignee;
    } else {
      unstickTarget = waiting.find((m) => m.role === 'author')?.handle || run.coordinator;
    }
    if (silentSec >= run.stall_threshold_sec) {
      alerts.push({
        code: 'quiescent_stall',
        severity: 'high',
        silent_sec: silentSec,
        threshold_sec: run.stall_threshold_sec,
        unfinished_tickets: unfinished.length,
        unstick_target: unstickTarget,
        detail: `Swarm quiescent for ${silentSec}s with ${unfinished.length} unfinished ticket(s); nudge @${unstickTarget}.`,
      });
    }
  }

  for (const m of nonMonitor) {
    if (m.compaction_count >= run.max_compactions) {
      alerts.push({
        code: 'compaction_drift_risk',
        severity: 'medium',
        handle: m.handle,
        compaction_count: m.compaction_count,
        max_compactions: run.max_compactions,
        detail: `${m.handle} reached ${m.compaction_count}/${run.max_compactions} compactions; salvage and retire to prevent convention drift.`,
      });
    }
  }

  if (quotaPaused.length > 0) {
    const busy = new Set(quotaPaused.map((m) => m.provider));
    const alts = ['codex', 'claude', 'agy', 'dsh'].filter((p) => !busy.has(p));
    alerts.push({
      code: 'quota_blocked_swarm',
      severity: 'high',
      paused_handles: quotaPaused.map((m) => m.handle),
      suggested_swap_providers: alts,
      detail: `${quotaPaused.length} member(s) paused on provider quota; hot-swap provider instead of retry storming.`,
    });
  }

  return {
    ok: true,
    swarm_id: run.swarm_id,
    status: alerts.length === 0 ? 'healthy' : alerts.some((a) => a.severity === 'high') ? 'stalled' : 'degraded',
    silent_sec: silentSec,
    working_count: working.length,
    waiting_count: waiting.length,
    quota_paused_count: quotaPaused.length,
    unfinished_tickets: unfinished.length,
    unstick_target: unstickTarget,
    alerts,
  };
}

function summarizeDemoSwarm(run: DemoSwarmRun): SwarmRunSummary {
  const memberCounts: Record<string, number> = {};
  for (const m of run.members) {
    if (m.role === 'monitor') continue;
    memberCounts[String(m.state)] = (memberCounts[String(m.state)] || 0) + 1;
  }
  const ticketCounts: Record<string, number> = {};
  for (const t of run.tickets) {
    ticketCounts[String(t.status)] = (ticketCounts[String(t.status)] || 0) + 1;
  }
  return {
    swarm_id: run.swarm_id,
    title: run.title,
    goal: run.goal,
    project_dir: run.project_dir,
    coordinator: run.coordinator,
    mode: run.mode,
    status: run.status,
    max_compactions: run.max_compactions,
    stall_threshold_sec: run.stall_threshold_sec,
    last_activity_at: run.last_activity_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
    member_counts: memberCounts,
    ticket_counts: ticketCounts,
  };
}

function buildDemoSwarmDetail(run: DemoSwarmRun, upTo?: number, reader?: string | null): SwarmRunDetail {
  const readerRow = reader ? run.members.find((m) => m.handle === reader.toLowerCase()) : null;
  const boundary = readerRow ? readerRow.last_read_post_id : run.unread_boundary_post_id;
  const unreadCount = run.posts.filter((p) => p.post_id > boundary).length;
  return {
    swarm_id: run.swarm_id,
    title: run.title,
    goal: run.goal,
    project_dir: run.project_dir,
    coordinator: run.coordinator,
    mode: run.mode,
    status: run.status,
    max_compactions: run.max_compactions,
    stall_threshold_sec: run.stall_threshold_sec,
    last_activity_at: run.last_activity_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
    members: run.members,
    tickets: run.tickets,
    board: {
      ok: true,
      swarm_id: run.swarm_id,
      mode: 'summary',
      unread_boundary_post_id: boundary,
      unread_count: unreadCount,
      posts: run.posts,
    },
    liveness: computeDemoLiveness(run),
    mention_graph: buildDemoMentionGraph(run, upTo),
  };
}

function appendDemoSwarmPost(
  run: DemoSwarmRun,
  opts: { sender: string; kind: string; body: string; mentions?: string[]; ticket_id?: string | null },
  nowIso: string,
) {
  const scrubbed = scrubDemoSwarmBody(opts.body, opts.kind);
  if (!scrubbed.body) throw new Error('Board post body must not be empty');
  const mentions = extractSwarmMentions(scrubbed.body, opts.mentions);
  const targets = resolveSwarmTargets(run.members, mentions, opts.sender);
  const postId = run.next_post_id++;
  const post: SwarmPost = {
    post_id: postId,
    swarm_id: run.swarm_id,
    sender: opts.sender,
    kind: opts.kind,
    mentions,
    body: scrubbed.body,
    redacted_secrets: scrubbed.redacted_secrets,
    taint_level: scrubbed.taint_level,
    ticket_id: opts.ticket_id || null,
    created_at: nowIso,
  };
  run.posts.push(post);
  run.last_activity_at = nowIso;
  run.updated_at = nowIso;
  const senderMember = run.members.find((m) => m.handle === opts.sender);
  if (senderMember) {
    senderMember.last_read_post_id = Math.max(senderMember.last_read_post_id, postId);
    senderMember.heartbeat_at = nowIso;
    senderMember.updated_at = nowIso;
  }
  const woken: string[] = [];
  const skippedQuota: string[] = [];
  for (const h of targets) {
    const m = run.members.find((x) => x.handle === h);
    if (!m) continue;
    if (m.state === 'quota_paused') {
      skippedQuota.push(h);
    } else if (m.state === 'waiting') {
      m.state = 'working';
      m.heartbeat_at = nowIso;
      m.updated_at = nowIso;
      woken.push(h);
    }
  }
  return { ok: true, post, resolved_targets: targets, woken_members: woken, skipped_quota_paused: skippedQuota, truncated: scrubbed.truncated };
}

function pickDemoCrossFamilyVerifier(authorProviders: string[]): string {
  const used = new Set(authorProviders.map((p) => SWARM_PROVIDER_FAMILIES[p] || p));
  for (const cand of ['claude', 'codex', 'agy', 'muse', 'dsh']) {
    if (!used.has(SWARM_PROVIDER_FAMILIES[cand] || cand)) return cand;
  }
  return 'agy';
}

function evaluateDemoSwarmAdmission(body: Record<string, unknown>): SwarmAdmitResponse {
  const rawFiles = Array.isArray(body.candidate_files) ? body.candidate_files : [];
  const files = [...new Set(rawFiles.map((f) => String(f || '').trim().replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean))].sort();
  const maxWorkers = Math.max(2, Math.min(8, Number(body.max_workers || 4)));
  const goal = String(body.goal || '');
  const wantsBoost = SWARM_BOOST_HINT_RE.test(goal);

  if (files.length <= 1) {
    const mode: SwarmMode = wantsBoost ? 'boost' : 'single';
    return {
      ok: true,
      should_swarm: false,
      recommended_mode: mode,
      file_count: files.length,
      edge_count: 0,
      disjoint_clusters: files.length,
      coupling_ratio: 0,
      rationale: `Only ${files.length} target file(s); single-agent or adversarial boost avoids multi-agent coordination tax (-70% risk on sequential tasks).`,
      shards: [],
      verifier: null,
      monitor: null,
    };
  }

  const buckets = new Map<string, string[]>();
  for (const f of files) {
    const parts = f.split('/');
    const key = parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0];
    const list = buckets.get(key) || [];
    list.push(f);
    buckets.set(key, list);
  }
  let groups = [...buckets.values()].map((g) => g.sort()).sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  if (groups.length > maxWorkers) {
    const merged = groups.slice(0, maxWorkers).map((g) => [...g]);
    for (let i = maxWorkers; i < groups.length; i += 1) {
      merged.sort((a, b) => a.length - b.length);
      merged[0].push(...groups[i]);
    }
    groups = merged.map((g) => g.sort());
  }

  const coreCoupled = files.filter((f) => /(?:^|\/)(?:db|dashboard|index|app)\.(?:m?js|tsx?)$/i.test(f));
  const edgeCount = coreCoupled.length > 0 ? Math.max(1, files.length - 1) : Math.max(0, files.length - groups.length);
  const couplingRatio = coreCoupled.length >= 2 || groups.length < 2 ? 0.67 : 0;

  if (groups.length < 2 || couplingRatio > 0.35) {
    const mode: SwarmMode = wantsBoost ? 'boost' : 'single';
    return {
      ok: true,
      should_swarm: false,
      recommended_mode: mode,
      file_count: files.length,
      edge_count: edgeCount,
      disjoint_clusters: groups.length,
      coupling_ratio: couplingRatio,
      rationale: `High import coupling (${groups.length} cluster(s), coupling=${couplingRatio}); recommend ${mode} instead of parallel swarm to prevent merge collisions.`,
      shards: [],
      verifier: null,
      monitor: null,
    };
  }

  const pool = ['codex', 'claude', 'dsh'];
  const shards: SwarmAdmitShard[] = groups.map((ownedPaths, idx) => {
    const provider = pool[idx % pool.length];
    const label = ownedPaths[0].split('/').slice(0, 2).join('-').replace(/[^a-z0-9_-]/gi, '-').toLowerCase().slice(0, 18);
    return {
      handle: `worker-${idx + 1}`,
      title: `Shard ${idx + 1}: ${label || `worker-${idx + 1}`}`,
      provider,
      workspace_mode: 'share',
      owned_paths: ownedPaths,
      forbidden_paths: files.filter((f) => !ownedPaths.includes(f)),
    };
  });
  const verifierProvider = pickDemoCrossFamilyVerifier(shards.map((s) => s.provider));
  const verifier = { handle: 'verifier', role: 'verifier', provider: verifierProvider, workspace_mode: 'inherit', read_only: true };
  return {
    ok: true,
    should_swarm: true,
    recommended_mode: 'swarm',
    file_count: files.length,
    edge_count: edgeCount,
    disjoint_clusters: groups.length,
    coupling_ratio: couplingRatio,
    max_concurrency: shards.length,
    rationale: `Cleanly decomposable into ${groups.length} disjoint cluster(s) (coupling=${couplingRatio}); spawning ${shards.length} isolated worktree worker(s) + cross-family @verifier (${verifierProvider}) + dormant @monitor.`,
    shards,
    verifier,
    verifiers: [verifier],
    monitor: { handle: 'monitor', role: 'monitor', state: 'waiting', token_cost_while_idle: 0 },
  };
}

function resolveDemoSwarmGet(pathOnly: string, qs: URLSearchParams): unknown {
  const ssb = getSwarmSb();
  if (pathOnly === '/api/v7/swarm') {
    return { ok: true, runs: ssb.runs.map(summarizeDemoSwarm) };
  }
  const m = /^\/api\/v7\/swarm\/runs\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathOnly);
  if (!m) return { ok: false, error: 'Not found' };
  const swarmId = decodeURIComponent(m[1]);
  const sub = m[2] || '';
  const run = ssb.runs.find((r) => r.swarm_id === swarmId);
  if (!run) throw new Error(`Swarm run not found: ${swarmId}`);
  const upTo = qs.get('up_to') ? Number(qs.get('up_to')) : undefined;
  const reader = qs.get('reader');
  if (!sub) return { ok: true, swarm: buildDemoSwarmDetail(run, upTo, reader) };
  if (sub === 'replay') return buildDemoMentionGraph(run, upTo);
  if (sub === 'board') return buildDemoSwarmDetail(run, upTo, reader).board;
  return { ok: true };
}

function resolveDemoSwarmPost(sb: DemoSandboxState, pathOnly: string, body: Record<string, unknown>, nowIso: string): unknown {
  const ssb = getSwarmSb();
  if (pathOnly === '/api/v7/swarm/admit') {
    return clone(evaluateDemoSwarmAdmission(body));
  }
  if (pathOnly === '/api/v7/swarm/runs') {
    ssb.seq += 1;
    const swarmId = `sw_demo_${ssb.seq}`;
    const title = String(body.title || `Swarm Run ${ssb.seq}`).trim().slice(0, 140);
    const goal = String(body.goal || 'Coordinate disjoint parallel workers with independent cross-family verification.').trim();
    const mode: SwarmMode = body.mode === 'boost' || body.mode === 'single' ? body.mode : 'swarm';
    const rawShards = Array.isArray(body.shards) ? (body.shards as SwarmAdmitShard[]) : [];
    const members: SwarmMember[] = [
      {
        swarm_id: swarmId, handle: 'coordinator', role: 'coordinator', provider: 'agy', provider_family: 'google',
        model: 'gemini-2.5-pro', workspace_mode: 'inherit', worktree_path: null, state: 'working',
        owned_paths: [], last_read_post_id: 0, compaction_count: 0, turns_completed: 1, heartbeat_at: nowIso, meta: {}, updated_at: nowIso,
      },
      {
        swarm_id: swarmId, handle: 'monitor', role: 'monitor', provider: 'kernel', provider_family: 'kernel',
        model: null, workspace_mode: 'inherit', worktree_path: null, state: 'waiting',
        owned_paths: [], last_read_post_id: 0, compaction_count: 0, turns_completed: 0, heartbeat_at: nowIso, meta: { token_cost_while_idle: 0 }, updated_at: nowIso,
      },
    ];
    const tickets: SwarmTicket[] = [];
    const authorProviders: string[] = [];
    rawShards.forEach((sh, idx) => {
      const handle = String(sh.handle || `worker-${idx + 1}`).toLowerCase();
      const provider = String(sh.provider || 'codex').toLowerCase();
      const owned = Array.isArray(sh.owned_paths) ? sh.owned_paths.map(String) : [];
      authorProviders.push(provider);
      members.push({
        swarm_id: swarmId, handle, role: 'author', provider, provider_family: SWARM_PROVIDER_FAMILIES[provider] || provider,
        model: null, workspace_mode: sh.workspace_mode || 'share', worktree_path: `/workspace/worktrees/${swarmId}-${idx + 1}`,
        state: 'waiting', owned_paths: owned, last_read_post_id: 0, compaction_count: 0, turns_completed: 0, heartbeat_at: nowIso, meta: {}, updated_at: nowIso,
      });
      tickets.push({
        ticket_id: `tk_${ssb.seq}_${idx + 1}`, swarm_id: swarmId, title: sh.title || `Shard ${idx + 1}`,
        slice_spec: sh.slice_spec || sh.title || `Shard ${idx + 1}`, owned_paths: owned, depends_on: [],
        status: 'open', assignee: null, verifier: 'verifier', verify_status: 'pending', verify_receipt: {},
        verify_actor: null, verify_provider: null, worktree_path: null, branch_name: null, attempt_count: 0, salvage_context: null,
        created_at: nowIso, updated_at: nowIso,
      });
    });
    if (rawShards.length > 0) {
      const verProv = pickDemoCrossFamilyVerifier(authorProviders);
      members.push({
        swarm_id: swarmId, handle: 'verifier', role: 'verifier', provider: verProv, provider_family: SWARM_PROVIDER_FAMILIES[verProv] || verProv,
        model: null, workspace_mode: 'inherit', worktree_path: null, state: 'waiting',
        owned_paths: [], last_read_post_id: 0, compaction_count: 0, turns_completed: 0, heartbeat_at: nowIso,
        meta: { read_only: true, cross_family_for: [...new Set(authorProviders)] }, updated_at: nowIso,
      });
    }
    const run: DemoSwarmRun = {
      swarm_id: swarmId, title, goal, project_dir: String(body.project_dir || '/workspace/collab-demo'),
      coordinator: 'coordinator', mode, status: 'active', max_compactions: 28, stall_threshold_sec: 300,
      last_activity_at: nowIso, created_at: nowIso, updated_at: nowIso, unread_boundary_post_id: 0, next_post_id: 1,
      members, tickets, posts: [],
    };
    appendDemoSwarmPost(run, { sender: 'coordinator', kind: 'brief', mentions: [], body: `[goal] ${title}: ${goal}` }, nowIso);
    if (tickets.length > 0) {
      appendDemoSwarmPost(run, {
        sender: 'coordinator',
        kind: 'brief',
        mentions: members.filter((m) => m.role === 'author').map((m) => m.handle),
        body: `[fanout] ${tickets.length} shard(s) ready: ${tickets.map((t) => `${t.ticket_id}(${t.title})`).join(', ')}`,
      }, nowIso);
    }
    ssb.runs.unshift(run);
    recordEvent(sb, 'swarm.created', 'coordinator', `Created swarm ${title} (${swarmId})`);
    return clone({ ok: true, swarm: buildDemoSwarmDetail(run) });
  }

  const m = /^\/api\/v7\/swarm\/runs\/([^/]+)\/([a-z-]+)$/.exec(pathOnly);
  if (!m) throw new Error(`Unknown swarm route: ${pathOnly}`);
  const swarmId = decodeURIComponent(m[1]);
  const sub = m[2];
  const run = ssb.runs.find((r) => r.swarm_id === swarmId);
  if (!run) throw new Error(`Swarm run not found: ${swarmId}`);

  if (sub === 'post') {
    const res = appendDemoSwarmPost(run, {
      sender: String(body.sender || 'coordinator').toLowerCase(),
      kind: String(body.kind || 'signal'),
      body: String(body.body || ''),
      mentions: Array.isArray(body.mentions) ? body.mentions.map(String) : [],
      ticket_id: body.ticket_id ? String(body.ticket_id) : null,
    }, nowIso);
    recordEvent(sb, 'swarm.post', res.post.sender, `Posted #${res.post.post_id} (${res.post.kind}) to ${swarmId}`);
    return clone(res);
  }

  if (sub === 'monitor') {
    const liveness = computeDemoLiveness(run);
    let target = liveness.unstick_target;
    if (!target && body.auto_nudge === true) {
      const inRev = run.tickets.find((t) => t.status === 'in_review');
      target = inRev?.verifier || run.members.find((x) => x.state === 'waiting' && x.role !== 'monitor')?.handle || run.coordinator;
    }
    if (body.auto_nudge === true && target) {
      const postRes = appendDemoSwarmPost(run, {
        sender: 'monitor',
        kind: 'monitor_nudge',
        mentions: [target],
        body: `[monitor] @${target} liveness check triggered (${liveness.unfinished_tickets} unfinished ticket(s)). Resume or escalate.`,
      }, nowIso);
      recordEvent(sb, 'swarm.monitor_nudge', 'monitor', `Monitor nudged @${target} in ${swarmId}`);
      return clone({ ...computeDemoLiveness(run), nudge_sent: true, woken_members: postRes.woken_members });
    }
    return clone({ ...liveness, nudge_sent: false, woken_members: [] });
  }

  if (sub === 'member') {
    const handle = String(body.handle || '').trim().toLowerCase();
    const action = String(body.action || 'swap').trim().toLowerCase();
    const member = run.members.find((x) => x.handle === handle);
    if (!member) throw new Error(`Member ${handle} not found in swarm ${swarmId}`);
    if (action === 'retire') {
      member.state = 'retired';
      member.updated_at = nowIso;
      appendDemoSwarmPost(run, { sender: 'coordinator', kind: 'signal', body: `[retire] ${handle} retired (${String(body.reason || 'completed')})` }, nowIso);
      return clone({ ok: true, action: 'retire', member });
    }
    if (action === 'set_state') {
      member.state = String(body.state || 'waiting');
      member.updated_at = nowIso;
      return clone({ ok: true, action: 'set_state', member });
    }
    if (action === 'swap') {
      if (!['waiting', 'quota_paused'].includes(String(member.state))) {
        throw new Error(`Member ${handle} must be waiting or quota_paused to hot-swap (got ${member.state})`);
      }
      const prev = member.provider;
      const nextProv = String(body.new_provider || prev).toLowerCase();
      member.provider = nextProv;
      member.provider_family = SWARM_PROVIDER_FAMILIES[nextProv] || nextProv;
      if (body.new_model) member.model = String(body.new_model);
      member.state = 'working';
      member.heartbeat_at = nowIso;
      member.updated_at = nowIso;
      appendDemoSwarmPost(run, {
        sender: 'coordinator',
        kind: 'quota_swap',
        mentions: [handle],
        body: `[swap] @${handle} moved ${prev}->${nextProv} keeping worktree (${String(body.reason || 'quota/capacity')})`,
      }, nowIso);
      recordEvent(sb, 'swarm.member_swap', 'coordinator', `Swapped @${handle} ${prev} -> ${nextProv}`);
      return clone({ ok: true, action: 'swap', previous_provider: prev, member });
    }
    if (action === 'salvage') {
      const repHandle = String(body.replacement_handle || `${handle.slice(0, 26)}-v2`).toLowerCase();
      const nextProv = String(body.new_provider || (member.state === 'quota_paused' ? pickDemoCrossFamilyVerifier([member.provider]) : member.provider)).toLowerCase();
      const summary = String(body.progress_summary || 'Salvaged partial worktree progress.');
      member.state = 'retired';
      member.updated_at = nowIso;
      const rep: SwarmMember = {
        swarm_id: swarmId, handle: repHandle, role: member.role, provider: nextProv,
        provider_family: SWARM_PROVIDER_FAMILIES[nextProv] || nextProv, model: body.new_model ? String(body.new_model) : null,
        workspace_mode: member.workspace_mode, worktree_path: member.worktree_path, state: 'working',
        owned_paths: [...member.owned_paths], last_read_post_id: run.next_post_id - 1, compaction_count: 0, turns_completed: 0,
        heartbeat_at: nowIso, meta: { salvaged_from: handle }, updated_at: nowIso,
      };
      const exIdx = run.members.findIndex((x) => x.handle === repHandle);
      if (exIdx >= 0) run.members[exIdx] = rep;
      else run.members.push(rep);
      for (const tk of run.tickets) {
        if (tk.assignee === handle && ['claimed', 'in_review'].includes(String(tk.status))) {
          tk.assignee = repHandle;
          tk.salvage_context = summary;
          tk.attempt_count += 1;
          tk.updated_at = nowIso;
        }
      }
      appendDemoSwarmPost(run, {
        sender: 'coordinator',
        kind: 'salvage',
        mentions: [repHandle],
        body: `[salvage] @${repHandle} replaced ${handle} (${nextProv}). Context: ${summary.slice(0, 200)}`,
      }, nowIso);
      recordEvent(sb, 'swarm.member_salvage', 'coordinator', `Salvaged @${handle} -> @${repHandle}`);
      return clone({ ok: true, action: 'salvage', retired_handle: handle, replacement: rep });
    }
    throw new Error(`Unsupported member lifecycle action: ${action}`);
  }

  if (sub === 'claim') {
    const handle = String(body.handle || '').toLowerCase();
    const member = run.members.find((x) => x.handle === handle);
    if (!member) throw new Error(`Member ${handle} not found in swarm ${swarmId}`);
    if (['retired', 'killed', 'quota_paused'].includes(String(member.state))) {
      throw new Error(`Member ${handle} in state ${member.state} cannot claim tickets`);
    }
    const wanted = body.ticket_id ? String(body.ticket_id) : null;
    const byId = new Map(run.tickets.map((t) => [t.ticket_id, t]));
    const activeOwned = run.tickets
      .filter((t) => ['claimed', 'in_review', 'verified'].includes(String(t.status)))
      .flatMap((t) => (t.owned_paths.length ? t.owned_paths : ['*']));
    const demoOverlap = (a: string[], b: string[]) => a.some((pa) => b.some((pb) => pa === '*' || pb === '*' || pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)));
    const tk = run.tickets.find((t) => {
      if (t.status !== 'open') return false;
      if (wanted && t.ticket_id !== wanted) return false;
      if (!t.depends_on.every((d) => String(byId.get(d)?.status) === 'landed')) return false;
      const eff = t.owned_paths.length ? t.owned_paths : ['*'];
      return !(activeOwned.length && demoOverlap(eff, activeOwned));
    });
    if (!tk) return { ok: true, claimed: false, ticket: null, reason: 'no_ready_conflict_free_ticket' };
    tk.status = 'claimed';
    tk.assignee = handle;
    tk.attempt_count += 1;
    tk.branch_name = `swarm/${swarmId}/${tk.ticket_id}`;
    tk.updated_at = nowIso;
    member.state = 'working';
    member.heartbeat_at = nowIso;
    member.updated_at = nowIso;
    appendDemoSwarmPost(run, { sender: handle, kind: 'signal', ticket_id: tk.ticket_id, body: `[claim] ${tk.ticket_id} (${tk.title}) paths=${tk.owned_paths.join(',') || '*'}` }, nowIso);
    return clone({ ok: true, claimed: true, ticket: tk });
  }

  if (sub === 'submit-review') {
    const ticketId = String(body.ticket_id || '');
    const author = String(body.author || body.handle || '').toLowerCase();
    const tk = run.tickets.find((t) => t.ticket_id === ticketId);
    if (!tk) throw new Error(`Ticket not found: ${ticketId}`);
    if (tk.status !== 'claimed') throw new Error(`Ticket ${ticketId} must be claimed to submit for review (got ${tk.status})`);
    if (tk.assignee && tk.assignee !== author) throw new Error(`Only assignee ${tk.assignee} may submit ${ticketId} for review`);
    const verifier = tk.verifier || 'verifier';
    tk.status = 'in_review';
    tk.verifier = verifier;
    tk.verify_status = 'pending';
    tk.updated_at = nowIso;
    const am = run.members.find((x) => x.handle === author);
    if (am) {
      am.state = 'waiting';
      am.turns_completed += 1;
      am.updated_at = nowIso;
    }
    const postRes = appendDemoSwarmPost(run, {
      sender: author,
      kind: 'handoff',
      mentions: [verifier],
      ticket_id: ticketId,
      body: `[review] @${verifier} ${ticketId} ready. ${String(body.diff_summary || 'Ready for cross-family verification.').slice(0, 220)}`,
    }, nowIso);
    return clone({ ok: true, ticket: tk, woken_members: postRes.woken_members });
  }

  if (sub === 'verify') {
    const ticketId = String(body.ticket_id || '');
    const verifier = String(body.verifier || body.handle || 'verifier').toLowerCase();
    const verdict = String(body.verdict || '').toLowerCase();
    if (!['pass', 'fail'].includes(verdict)) throw new Error('verdict must be "pass" or "fail"');
    const tk = run.tickets.find((t) => t.ticket_id === ticketId);
    if (!tk) throw new Error(`Ticket ${ticketId} not found in swarm ${swarmId}`);
    if (tk.status !== 'in_review') throw new Error(`Ticket ${ticketId} must be in_review to verify (got ${tk.status})`);
    if (tk.assignee && tk.assignee === verifier) throw new Error(`Anti-self-approval gate: author ${verifier} cannot verify own ticket ${ticketId}`);
    const vm = run.members.find((x) => x.handle === verifier);
    const am = tk.assignee ? run.members.find((x) => x.handle === tk.assignee) : null;
    const verProv = vm?.provider || 'claude';
    const authProv = am?.provider || '';
    const crossFamily = !authProv || (SWARM_PROVIDER_FAMILIES[verProv] || verProv) !== (SWARM_PROVIDER_FAMILIES[authProv] || authProv);
    const receipt = {
      swarm_id: swarmId, ticket_id: ticketId, verifier, provider: verProv, verdict,
      summary: String(body.summary || '').slice(0, 400), checks_passed: verdict === 'pass',
      verified_at: nowIso, receipt_sha256: `demo${(ssb.seq++).toString(16)}f4a90c12`,
    };
    tk.status = verdict === 'pass' ? 'verified' : 'claimed';
    tk.verifier = verifier;
    tk.verify_status = verdict;
    tk.verify_receipt = receipt;
    tk.verify_actor = verifier;
    tk.verify_provider = verProv;
    tk.updated_at = nowIso;
    if (vm) {
      vm.state = 'waiting';
      vm.turns_completed += 1;
      vm.updated_at = nowIso;
    }
    const wakeTarget = verdict === 'pass' ? run.coordinator : tk.assignee || run.coordinator;
    const postRes = appendDemoSwarmPost(run, {
      sender: verifier,
      kind: 'verify',
      mentions: [wakeTarget],
      ticket_id: ticketId,
      body: `[verify:${verdict.toUpperCase()}] @${wakeTarget} ${ticketId} (${verProv}${crossFamily ? '/cross-family' : '/same-family'}) ${String(body.summary || '').slice(0, 220)}`,
    }, nowIso);
    return clone({ ok: true, cross_family: crossFamily, receipt, ticket: tk, woken_members: postRes.woken_members });
  }

  if (sub === 'land') {
    const ticketId = String(body.ticket_id || '');
    const actor = String(body.actor || 'coordinator').toLowerCase();
    const tk = run.tickets.find((t) => t.ticket_id === ticketId);
    if (!tk) throw new Error(`Ticket ${ticketId} not found in swarm ${swarmId}`);
    if (tk.status !== 'verified' || tk.verify_status !== 'pass' || !tk.verify_actor || tk.verify_actor === tk.assignee) {
      throw new Error(`Cannot land ${ticketId}: independent verifier PASS receipt is required before merge`);
    }
    if (body.rebased_on_main !== true) {
      throw new Error(`Cannot land ${ticketId}: must rebase on latest main before landing`);
    }
    tk.status = 'landed';
    tk.updated_at = nowIso;
    const allDone = run.tickets.every((t) => ['landed', 'failed'].includes(String(t.status)));
    if (allDone) run.status = 'completed';
    const postRes = appendDemoSwarmPost(run, {
      sender: actor,
      kind: 'signal',
      mentions: allDone ? ['all'] : ['idle'],
      ticket_id: ticketId,
      body: `[landed] ${ticketId}${allDone ? ' - all swarm tickets complete' : ' - downstream unlocked'}`,
    }, nowIso);
    recordEvent(sb, 'swarm.ticket_landed', actor, `Landed verified ticket ${ticketId} in ${swarmId}`);
    return clone({ ok: true, swarm_completed: allDone, ticket: tk, woken_members: postRes.woken_members });
  }

  throw new Error(`Unsupported swarm route: ${pathOnly}`);
}

export const getDemoTaskLogs = (taskId: string): LiveLogEntry[] =>
  (getSb().logsByTask[taskId] || []).map((row) => normalizeTaskLog(taskId, row));

export function seedInitialDemoWorkbenchStore() {
  const store = useWorkbenchStore.getState();
  const sb = getSb();
  store.setSseStatus('demo');
  store.markHelloReceived('e12-l24');
  for (const tid of Object.keys(sb.logsByTask)) {
    const entries = getDemoTaskLogs(tid);
    if (entries.length > 0) store.seedTaskLogs(tid, entries);
  }
  const ev = sb.events[0];
  if (ev) store.pushEvent({ id: `demo-evt-${ev.id}`, cursor: 'e12-l24', type: ev.event_type, task_id: ev.task_id || null, actor: ev.actor, summary: 'Typed handoff contract validated for demo-run-01', at: ev.created_at });
}

export function resetDemoSandbox(): void {
  demoSandbox = createInitialDemoSandbox();
  demoSwarmState = createInitialDemoSwarmState();
  useWorkbenchStore.getState().resetLogsAndEvents();
  seedInitialDemoWorkbenchStore();
}

function recordEvent(sb: DemoSandboxState, type: string, actor: string, summary: string, taskId: string | null = null) {
  sb.seq += 1;
  const nowIso = new Date().toISOString();
  sb.events.unshift({ id: sb.seq, event_type: type, actor, task_id: taskId, created_at: nowIso });
  if (sb.events.length > 40) sb.events.length = 40;
  useWorkbenchStore.getState().pushEvent({ id: `demo-evt-${sb.seq}`, cursor: `e${sb.seq}-l${sb.seq * 2}`, type, task_id: taskId, actor, summary, at: nowIso });
}

function appendLog(sb: DemoSandboxState, taskId: string, text: string, stream = 'stdout') {
  sb.seq += 1;
  const row = { id: sb.seq, ts: new Date().toISOString(), stream, text };
  (sb.logsByTask[taskId] ??= []).push(row);
  useWorkbenchStore.getState().pushTaskLog(normalizeTaskLog(taskId, row));
}

function recomputeMetrics(sb: DemoSandboxState) {
  const { p0, p1, p2 } = sb.reviewInbox;
  sb.reviewInbox.counts = { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length };
  sb.reviewInbox.generated_at = new Date().toISOString();
  const activeWts = sb.overview.worktrees.filter((w) => w.state !== 'cleaned');
  Object.assign(sb.overview.metrics, {
    tasks_total: sb.overview.tasks.length,
    tasks_completed: sb.overview.tasks.filter((t) => t.state === 'completed').length,
    tasks_active: sb.overview.tasks.filter((t) => ['running', 'dispatched', 'dispatching', 'created'].includes(t.state)).length,
    tasks_failed: sb.overview.tasks.filter((t) => t.state === 'failed').length,
    active_worktrees: activeWts.length,
  });
  sb.worktreeCollisions.active_worktrees = activeWts.length;
  sb.worktreeCollisions.worktrees = activeWts.map((w) => ({ ...w }));
  sb.overview.generated_at = new Date().toISOString();
}

function syncManifestComments(sb: DemoSandboxState, taskId: string) {
  const manifest = sb.manifestsByTask[taskId];
  if (!manifest) return;
  const list = sb.commentsByTask[taskId] || [];
  for (const f of manifest.files) {
    const fc = list.filter((c) => c.file_path === f.path);
    f.open_comments = fc.filter((c) => c.status === 'open').length;
    f.sent_comments = fc.filter((c) => c.status === 'sent').length;
    f.resolved_comments = fc.filter((c) => c.status === 'resolved').length;
  }
}

function getOrBuildManifest(sb: DemoSandboxState, taskId: string): WorktreeDiffManifest {
  if (!sb.manifestsByTask[taskId]) {
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    const base = buildDemoWorktreeManifest(taskId);
    if (wt) Object.assign(base, { task_id: wt.task_id, member: wt.member, branch_name: wt.branch_name, verify_status: wt.verify_status });
    sb.manifestsByTask[taskId] = base;
  }
  syncManifestComments(sb, taskId);
  return sb.manifestsByTask[taskId];
}

function pushSteer(sb: DemoSandboxState, taskId: string, actor: string, instruction: string, priority: string, nowIso: string) {
  sb.seq += 1;
  const note = { steering_id: `str_${sb.seq}`, task_id: taskId, priority, actor, instruction, status: 'pending', created_at: nowIso };
  sb.steeringNotes.unshift(note);
  return note;
}

function removeGate(sb: DemoSandboxState, gateId: string) {
  sb.topology.nodes = sb.topology.nodes.filter((n) => n.id !== gateId);
  sb.topology.edges = sb.topology.edges.filter((e) => e.target !== gateId);
}

function completeTask(sb: DemoSandboxState, taskId: string, nowIso: string) {
  const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
  if (wt) wt.state = 'cleaned';
  const task = sb.overview.tasks.find((t) => t.task_id === taskId);
  if (task) Object.assign(task, { state: 'completed', completed_at: nowIso, updated_at: nowIso });
  return wt;
}

function spawnTask(sb: DemoSandboxState, opts: { prefix: string; member: string; title: string; prompt: string; batchId: string; projectDir: string; role?: string; parentId?: string; branch?: string | null; withTopo?: boolean }, nowIso: string) {
  sb.seq += 1;
  const taskId = `${opts.prefix}-${sb.seq}`;
  const branch = opts.branch ?? null;
  const wtPath = branch ? `/workspace/worktrees/${taskId}` : null;
  const task: TaskRow = {
    task_id: taskId, batch_id: opts.batchId, parent_task_id: opts.parentId, depends_on: opts.parentId ? [opts.parentId] : undefined,
    project_dir: opts.projectDir, member: opts.member, role: opts.role || 'implementer', channel: 'desktop-native',
    title: opts.title, prompt: opts.prompt, state: 'running', branch_name: branch, worktree_path: wtPath, created_at: nowIso, updated_at: nowIso,
  };
  sb.overview.tasks.unshift(task);
  if (branch && wtPath) {
    sb.overview.worktrees.unshift({ task_id: taskId, member: opts.member, branch_name: branch, worktree_path: wtPath, state: 'active', isolated_port: 24000 + (sb.seq % 900), verify_status: 'pending', touched_files: ['src/routes-v4.mjs'] });
  }
  if (opts.withTopo && branch) {
    sb.topology.nodes.push(
      { id: `task:${taskId}`, kind: 'task', label: task.title, status: 'running', meta: { task_id: taskId, member: opts.member, branch_name: branch, log_count: 1, steps_total: 4, steps_done: 1, steps_errors: 0 } },
      { id: `worktree:${taskId}`, kind: 'worktree', label: branch, status: 'pending', meta: { task_id: taskId, member: opts.member, branch_name: branch, verify_status: 'pending' } },
    );
    if (opts.parentId) sb.topology.edges.push({ id: `fork:${opts.parentId}:${taskId}`, kind: 'depends_on', source: `task:${opts.parentId}`, target: `task:${taskId}`, label: 'fork', animated: true });
    sb.topology.edges.push({ id: `wt:${taskId}`, kind: 'edits_worktree', source: `task:${taskId}`, target: `worktree:${taskId}`, animated: false });
    Object.assign(sb.topology.summary, { nodes_count: sb.topology.nodes.length, edges_count: sb.topology.edges.length, active_worktrees: sb.overview.worktrees.filter((w) => w.state !== 'cleaned').length });
  }
  return task;
}

function addComment(sb: DemoSandboxState, taskId: string, body: Record<string, unknown>, nowIso: string) {
  sb.seq += 1;
  const comment: WorktreeCommentRow = { id: sb.seq, task_id: taskId, file_path: String(body.file_path || 'src/routes-v4.mjs'), line_no: Math.max(1, Number(body.line_no || 1)), side: body.side === 'old' ? 'old' : 'new', author: String(body.author || 'reviewer'), body: String(body.body || '').trim(), status: 'open', created_at: nowIso };
  (sb.commentsByTask[taskId] ??= []).push(comment);
  syncManifestComments(sb, taskId);
  recordEvent(sb, 'comment.added', comment.author, `Commented on ${comment.file_path}:L${comment.line_no}`, taskId);
  return clone({ ok: true, comment });
}

type PostHandler = (sb: DemoSandboxState, body: Record<string, unknown>, nowIso: string) => unknown;
type GetHandler = (sb: DemoSandboxState, qs: URLSearchParams) => unknown;

const ROUTE_RULES: Array<[RegExp, string, string, string]> = [
  [/ui|css|layout|design|contrast|drawer|theme/, 'claude', 'aesthetics_ui', 'Matched frontend UI, CSS tokens, or visual accessibility scope.'],
  [/test|wsl|linux|cli|bench|regression/, 'dsh', 'grunt_ops', 'Matched Linux test suite or CLI verification lane.'],
  [/research|survey|compare|audit|critique/, 'muse', 'research_critique', 'Matched independent research and adversarial critique lane.'],
  [/readme|doc|copy|zh|bilingual/, 'agy', 'copywriting_docs', 'Matched bilingual copywriting and documentation lane.'],
];

const POST_ROUTES: Record<string, PostHandler> = {
  '/api/graph/blast-radius': (_sb, b) => clone(buildDemoBlastRadius(Array.isArray(b.target_assets) ? String(b.target_assets[0] || '') : '')),
  '/api/context/compress': (_sb, b) => clone(buildDemoCompressResult(String(b.payload ?? b.text ?? ''))),
  '/api/v4/diff/tamper-check': (_sb, b) => runDemoTamperScan(String(b.diff_text || b.diff || '')),
  '/api/v4/tamper-scan': (_sb, b) => runDemoTamperScan(String(b.diff_text || b.diff || '')),
  '/api/graph/scan-assets': () => ({ ok: true, assets_upserted: 5, edges_upserted: 5 }),
  '/api/mcp-hub/import': (sb) => ({ ok: true, imported: sb.mcpServers.length }),
  '/api/setup/apply': () => ({ ok: true, applied: true, synced_clients: ['claude-code', 'codex', 'antigravity'] }),
  '/api/system/bootstrap': (_sb, _b, nowIso) => ({ ok: true, hydrated_at: nowIso, projects_scanned: 2, total_assets_scanned: 148, total_edges_scanned: 312, recipes_total: 20, brakes_added: 3, triggers_added: 3, memories_seeded: 2 }),
  '/api/probe': (sb) => {
    recordEvent(sb, 'member.probed', 'operator', 'Probed all 5 assistants (all healthy)');
    return clone({ ok: true, members: sb.overview.members });
  },
  '/api/v4/trace-replay/fork': (sb, body, nowIso) => {
    const sourceId = String(body.source_task_id || 'demo-run-01');
    const src = sb.overview.tasks.find((t) => t.task_id === sourceId) || sb.overview.tasks[0];
    const member = String(body.override_member || src?.member || 'codex');
    const task = spawnTask(sb, { prefix: 'demo-fork', member, role: src?.role, parentId: sourceId, batchId: src?.batch_id || 'demo-batch-01', projectDir: src?.project_dir || '/workspace/collab-demo', title: `Forked checkpoint: ${src?.title || sourceId}`, prompt: String(body.override_prompt || src?.prompt || 'Explore alternate path from checkpoint.'), branch: `collab/fork/demo-fork-${sb.seq + 1}`, withTopo: true }, nowIso);
    const steerNote = typeof body.inject_steering === 'string' && body.inject_steering.trim() ? pushSteer(sb, task.task_id, 'operator', body.inject_steering.trim(), 'high', nowIso) : null;
    sb.traceReplay.steps.push({ ts: nowIso, kind: 'task_spawn', task_id: task.task_id, actor: member, label: `[${member}] Forked checkpoint from ${sourceId} (${String(body.from_step || 'head')})`, state: 'running', forkable: true });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    sb.traceReplay.tasks_count += 1;
    appendLog(sb, task.task_id, `[${member}] forked isolated checkpoint worktree ${task.branch_name} from ${sourceId}`);
    recomputeMetrics(sb);
    recordEvent(sb, 'task.forked', member, `Forked checkpoint ${task.task_id} from ${sourceId}`, task.task_id);
    return clone({ ok: true, task, worktree: { task_id: task.task_id, branch_name: task.branch_name, worktree_path: task.worktree_path }, checkpoint_ref: 'HEAD', checkpoint_sha: '3c82b1d70e11a8c44521', steering_note: steerNote });
  },
  '/api/tasks/dispatch': (sb, body, nowIso) => {
    const member = String(body.member || 'auto') === 'auto' ? 'codex' : String(body.member);
    const task = spawnTask(sb, { prefix: 'demo-task', member, batchId: typeof body.batch_id === 'string' && body.batch_id ? body.batch_id : 'demo-batch-01', projectDir: String(body.project_dir || '/workspace/collab-demo'), title: String(body.title || String(body.prompt || 'New Task').slice(0, 48)), prompt: String(body.prompt || ''), branch: body.worktree ? `collab/feat/demo-task-${sb.seq + 1}` : null }, nowIso);
    appendLog(sb, task.task_id, `[${member}] dispatched: ${task.title}`);
    recomputeMetrics(sb);
    recordEvent(sb, 'task.dispatched', member, `Dispatched ${task.task_id}: ${task.title}`, task.task_id);
    return clone({ ok: true, task });
  },
  '/api/playbooks/run': (sb, body, nowIso) => {
    const pb = String(body.playbook || 'team-sprint');
    const goal = String(body.goal || 'Multi-agent workflow');
    const task = spawnTask(sb, { prefix: 'demo-pb', member: 'codex', batchId: `batch_${pb}`, projectDir: String(body.project_dir || '/workspace/collab-demo'), title: `[${pb}] ${goal.slice(0, 44)}`, prompt: goal }, nowIso);
    recomputeMetrics(sb);
    recordEvent(sb, 'playbook.started', 'operator', `Started workflow ${pb}`, task.task_id);
    return clone({ ok: true, task });
  },
  '/api/tasks/resolve': (sb, body, nowIso) => {
    const taskId = String(body.task_id || '');
    const res = String(body.resolution || 'completed');
    const nextState = res === 'acknowledged' ? 'completed' : res;
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) Object.assign(task, { state: nextState, updated_at: nowIso, ...(nextState === 'completed' ? { completed_at: nowIso } : {}) });
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.task_id !== taskId && i.id !== taskId);
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((i) => i.task_id !== taskId && i.id !== taskId);
    removeGate(sb, `gate:needs_input:${taskId}`);
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = nextState;
    recomputeMetrics(sb);
    recordEvent(sb, 'task.resolved', 'operator', `Resolved ${taskId} (${nextState})`, taskId);
    return { ok: true, task_id: taskId, state: nextState };
  },
  '/api/tasks/cancel': (sb, body, nowIso) => {
    const taskId = String(body.task_id || '');
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) Object.assign(task, { state: 'cancelled', updated_at: nowIso });
    const tn = sb.topology.nodes.find((n) => n.id === `task:${taskId}`);
    if (tn) tn.status = 'cancelled';
    recomputeMetrics(sb);
    recordEvent(sb, 'task.cancelled', 'operator', `Cancelled task ${taskId}`, taskId);
    return { ok: true, task_id: taskId, state: 'cancelled' };
  },
  '/api/tasks/dependencies': (sb, body) => {
    const taskId = String(body.task_id || '');
    const deps = Array.isArray(body.depends_on) ? body.depends_on.map(String) : [];
    const task = sb.overview.tasks.find((t) => t.task_id === taskId);
    if (task) task.depends_on = deps;
    recordEvent(sb, 'task.dependencies_updated', 'operator', `Updated dependencies on ${taskId}`, taskId);
    return { ok: true, task_id: taskId, depends_on: deps };
  },
  '/api/tasks/steer': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const note = pushSteer(sb, taskId, String(body.actor || 'operator'), String(body.instruction || '').trim(), String(body.priority || 'high'), nowIso);
    sb.traceReplay.steps.push({ ts: nowIso, kind: 'steering', task_id: taskId, actor: note.actor, label: `Mid-flight steer: ${note.instruction.slice(0, 72)}`, state: 'pending', forkable: false });
    sb.traceReplay.steps_count = sb.traceReplay.steps.length;
    appendLog(sb, taskId, `[steer:${note.priority}] ${note.instruction}`);
    recordEvent(sb, 'steering.created', note.actor, `Queued steering note on ${taskId}`, taskId);
    return clone({ ok: true, note });
  },
  '/api/v4/steering/ack': (sb, body) => {
    const id = String(body.steering_id || '');
    const note = sb.steeringNotes.find((n) => n.steering_id === id);
    if (note) note.status = 'acknowledged';
    recordEvent(sb, 'steering.acknowledged', 'operator', `Acknowledged steering ${id}`);
    return { ok: true, steering_id: id, status: 'acknowledged' };
  },
  '/api/v4/inbox/dismiss': (sb, body) => {
    const id = String(body.target_id || '');
    sb.reviewInbox.p1 = sb.reviewInbox.p1.filter((i) => i.id !== id);
    sb.reviewInbox.p2 = sb.reviewInbox.p2.filter((i) => i.id !== id);
    recomputeMetrics(sb);
    return { ok: true, dismissed: id };
  },
  '/api/v4/parallelism/check': (_sb, body) => {
    const files = Array.isArray(body.files) ? body.files.map(String).filter(Boolean) : [];
    const agents = Math.max(1, Number(body.agents_count || 2));
    const core = files.filter((f) => /dashboard\.mjs|db\.mjs|routes-v4\.mjs|App\.tsx/i.test(f));
    const score = Math.min(100, agents <= 1 || files.length <= 1 ? 0 : core.length * 32 + Math.max(0, files.length - 1) * 14);
    const recommendation = score >= 55 ? 'prefer_single_agent' : score >= 22 ? 'caution_shared_core' : 'parallel_safe';
    const reason = recommendation === 'prefer_single_agent' ? `High coupling (${score}/100) across shared core files (${core.join(', ') || files.join(', ')}); sequential single-agent run avoids merge rework.` : recommendation === 'caution_shared_core' ? `Moderate coupling (${score}/100) across ${files.length} files; claim strict file ownership leases before parallel edits.` : `Low coupling (${score}/100); safe to run across isolated Git worktrees.`;
    return { recommendation, coupling_score: score, shared_hubs: core.map((p) => ({ path: p, touched_dependents: 2 })), reason };
  },
  '/api/route/recommend': (_sb, body) => {
    const text = `${String(body.prompt || '')} ${String(body.role || '')}`.toLowerCase();
    const [, recommended_member, lane, reason] = ROUTE_RULES.find(([re]) => re.test(text)) || [null, 'codex', 'backend_core', 'Matched backend, concurrency, or verification scope.'];
    return { ok: true, recommended_member, lane, reason };
  },
  '/api/worktrees/comments/add': (sb, b, nowIso) => addComment(sb, String(b.task_id || 'demo-run-01'), b, nowIso),
  '/api/worktrees/comments/resolve': (sb, body, nowIso) => {
    const id = Number(body.comment_id);
    const status = body.status === 'open' ? 'open' : 'resolved';
    for (const [tid, list] of Object.entries(sb.commentsByTask)) {
      const hit = list.find((c) => c.id === id);
      if (hit) {
        Object.assign(hit, { status, updated_at: nowIso });
        syncManifestComments(sb, tid);
        break;
      }
    }
    return { ok: true, comment_id: id, status };
  },
  '/api/worktrees/verify': (sb, body) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt) wt.verify_status = 'passed';
    const m = getOrBuildManifest(sb, taskId);
    m.verify_status = 'passed';
    m.verified_head_sha = m.head_sha || '3c82b1d70e11a8c44521';
    const wn = sb.topology.nodes.find((n) => n.id === `worktree:${taskId}`);
    if (wn) {
      wn.status = 'passed';
      wn.meta.verify_status = 'passed';
    }
    appendLog(sb, taskId, `[verify] checks passed on ${m.branch_name} (${m.verified_head_sha?.slice(0, 7)})`);
    recomputeMetrics(sb);
    recordEvent(sb, 'worktree.verified', 'verifier', `Branch ${m.branch_name} verified clean`, taskId);
    return { ok: true, task_id: taskId, verify_status: 'passed' };
  },
  '/api/worktrees/review': (sb, body) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const m = getOrBuildManifest(sb, taskId);
    m.review_status = 'reviewed_current';
    m.reviewed_head_sha = m.head_sha || '3c82b1d70e11a8c44521';
    recordEvent(sb, 'worktree.reviewed', 'operator', `Signed off HEAD on ${m.branch_name}`, taskId);
    return { ok: true, task_id: taskId, review_status: 'reviewed_current', reviewed_head_sha: m.reviewed_head_sha };
  },
  '/api/worktrees/rework': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const extra = String(body.extra_note || '').trim();
    let sent = 0;
    for (const c of sb.commentsByTask[taskId] || []) {
      if (c.status === 'open') {
        c.status = 'sent';
        sent += 1;
      }
    }
    syncManifestComments(sb, taskId);
    if (extra) pushSteer(sb, taskId, 'reviewer', extra, 'high', nowIso);
    appendLog(sb, taskId, `[rework] sent ${sent} comment(s)${extra ? ` + note: ${extra}` : ''}`);
    recordEvent(sb, 'worktree.rework_dispatched', 'reviewer', `Sent rework feedback for ${taskId}`, taskId);
    return { ok: true, task_id: taskId, sent_comments: sent };
  },
  '/api/worktrees/merge': (sb, body, nowIso) => {
    const taskId = String(body.task_id || 'demo-run-01');
    const wt = completeTask(sb, taskId, nowIso);
    sb.overview.merge_queue = sb.overview.merge_queue.filter((m) => m.task_id !== taskId);
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.task_id !== taskId);
    recomputeMetrics(sb);
    recordEvent(sb, 'worktree.merged', 'operator', `Verified & merged ${wt?.branch_name || taskId}`, taskId);
    return { ok: true, task_id: taskId, merged: true };
  },
  '/api/merge-queue/enqueue': (sb, body) => {
    const taskId = String(body.task_id || '');
    const wt = sb.overview.worktrees.find((w) => w.task_id === taskId);
    if (wt && !sb.overview.merge_queue.some((m) => m.task_id === taskId)) {
      sb.seq += 1;
      sb.overview.merge_queue.push({ id: sb.seq, task_id: taskId, repo_dir: '/workspace/collab-demo', branch_name: wt.branch_name, status: 'ready', priority: 100, check_summary: wt.verify_status === 'passed' ? 'Verified checks pass' : 'Awaiting verify' });
    }
    recordEvent(sb, 'merge_queue.enqueued', 'operator', `Enqueued ${wt?.branch_name || taskId} into merge queue`, taskId);
    return { ok: true, task_id: taskId };
  },
  '/api/merge-queue/validate': (sb) => ({ ok: true, valid: true, queue_length: sb.overview.merge_queue.length, conflicts: 0 }),
  '/api/merge-queue/process': (sb, _b, nowIso) => {
    const merged = sb.overview.merge_queue.map((m) => ({ task_id: m.task_id, branch_name: m.branch_name }));
    for (const item of merged) completeTask(sb, item.task_id, nowIso);
    sb.overview.merge_queue = [];
    recomputeMetrics(sb);
    recordEvent(sb, 'merge_queue.processed', 'operator', `Merged ${merged.length} verified branch(es)`);
    return { ok: true, merged, failed: [] };
  },
  '/api/rooms/create': (sb, body, nowIso) => {
    sb.seq += 1;
    const raw = String(body.name || `room-${sb.seq}`).trim();
    const room = { room_id: `room_${raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`, name: raw, room_dir: String(body.project_dir || '/workspace/collab-demo'), goal: String(body.goal || 'Coordinate shared edits and file leases across active agents.'), active_claims: [], logs: [{ id: sb.seq, actor: 'operator', kind: 'decision', message: `Created shared room ${raw}.`, created_at: nowIso }] };
    sb.rooms.unshift(room);
    recordEvent(sb, 'room.created', 'operator', `Created shared room ${raw}`);
    return clone({ ok: true, room });
  },
  '/api/rooms/log': (sb, body, nowIso) => {
    sb.seq += 1;
    const room = sb.rooms.find((r) => r.room_id === String(body.room_id || '')) || sb.rooms[0];
    const entry = { id: sb.seq, actor: String(body.actor || 'operator'), kind: String(body.kind || 'decision'), message: String(body.message || '').trim(), created_at: nowIso };
    if (room && entry.message) room.logs.unshift(entry);
    recordEvent(sb, 'room.logged', entry.actor, entry.message);
    return clone({ ok: true, entry });
  },
  '/api/v4/batch-budgets': (sb, body, nowIso) => {
    const batchId = String(body.batch_id || 'batch-new');
    const ex = sb.batchBudgets.find((b) => b.batch_id === batchId);
    const next = { batch_id: batchId, project_dir: String(body.project_dir || '/workspace/collab-demo'), max_tokens: Number(body.max_tokens || 400000), max_cost_usd: Number(body.max_cost_usd || 12), max_loop_steps: 24, status: 'active', spent_tokens: ex ? Number(ex.spent_tokens || 0) : 0, spent_cost_usd: ex ? Number(ex.spent_cost_usd || 0) : 0, paused_reason: null, updated_at: nowIso };
    if (ex) Object.assign(ex, next);
    else sb.batchBudgets.unshift(next);
    return clone({ ok: true, budget: next });
  },
  '/api/mcp-hub/register': (sb, body) => {
    const id = String(body.id || `mcp-${++sb.seq}`);
    const srv = { id, name: id, transport: String(body.transport || 'stdio'), enabled: true, status: 'healthy', tools_count: 4, client_presence: { antigravity: 'present', claude: 'present', codex: 'present' } };
    sb.mcpServers.push(srv);
    return clone({ ok: true, server: srv });
  },
  '/api/memory/write': (sb, body, nowIso) => {
    const slug = String(body.slug || `note-${++sb.seq}`);
    const [title, project, trust_tier] = [String(body.title || slug), String(body.project || 'collab-demo'), String(body.trust_tier || 'observed')];
    sb.memoryResults.unshift({ slug, project, title, trust_tier, preview: String(body.content || '').slice(0, 180), updated_at: nowIso });
    sb.memoryFreshness.notes.unshift({ slug, project, title, trust_tier, updated_at: nowIso, referenced_paths: 0, missing_paths: [], freshness_status: 'fresh' });
    sb.memoryFreshness.total_notes = sb.memoryFreshness.notes.length;
    return { ok: true, slug };
  },
  '/api/toolkit/ast': (_sb, b) => ({ ok: true, engine: 'ast-grep (demo)', pattern: String(b.pattern || ''), matches: [{ file: 'src/routes-v4.mjs', line: 231, snippet: `// matched "${String(b.pattern || '')}" in route handler` }, { file: 'src/collab-v6.mjs', line: 493, snippet: `// matched "${String(b.pattern || '')}" in governance core` }] }),
  '/api/v6/governance/pause': (sb, body) => {
    const paused = Boolean(body.paused);
    Object.assign(sb.v6.governance, { fleet_paused: paused, fleet_pause_reason: String(body.reason || (paused ? 'Global pause triggered' : '')) });
    sb.v6.fleet.totals.paused_workers = paused ? sb.v6.fleet.totals.total_workers : 10;
    sb.v6.fleet.totals.active_workers = paused ? 0 : 184;
    recordEvent(sb, paused ? 'v6.fleet.paused' : 'v6.fleet.resumed', 'operator', paused ? 'Global Fleet Pause engaged' : 'Global Fleet resumed');
    return { ok: true, paused, reason: sb.v6.governance.fleet_pause_reason };
  },
  '/api/v6/governance/tier': (sb, body) => {
    const tier = String(body.tier || 'tier_2_risk_gated');
    const cfg = DEMO_TIER_CONFIGS[tier] || DEMO_TIER_CONFIGS.tier_2_risk_gated;
    Object.assign(sb.v6.governance, { active_tier: tier, tier_config: { ...cfg }, process_tax_pct: Number(cfg.max_process_tax_pct || 15) });
    recordEvent(sb, 'v6.governance.tier_changed', 'operator', `Switched governance tier to ${tier}`);
    return clone({ ok: true, active_tier: tier, tier_config: cfg });
  },
  '/api/v6/governance/taint-check': (sb, body) => {
    const res = runDemoTaintScan(String(body.content ?? body.text ?? ''), String(body.source_kind ?? body.sourceKind ?? 'external_untrusted'));
    if (res.injection_detected) {
      const rule = (sb.v6.governance.charter as Array<Record<string, unknown>>).find((r) => r.rule_id === 'never-tainted-control-exec');
      if (rule) rule.hit_count = Number(rule.hit_count || 0) + 1;
      recordEvent(sb, 'v6.taint.blocked', 'camel-guard', `Blocked ${res.findings.length} control-plane taint finding(s)`);
    }
    return res;
  },
  '/api/v6/escalations/decide': (sb, body) => {
    const key = String(body.cluster_key || '');
    const decision = String(body.decision || 'approve');
    const idx = sb.v6.escalations.clusters.findIndex((c) => c.cluster_key === key);
    const resolved = idx >= 0 ? Number(sb.v6.escalations.clusters.splice(idx, 1)[0].count || 1) : 0;
    sb.v6.escalations.total_open = Math.max(0, sb.v6.escalations.total_open - resolved);
    sb.v6.escalations.cluster_count = sb.v6.escalations.clusters.length;
    const ratio = sb.v6.escalations.cluster_count > 0 ? Number((sb.v6.escalations.total_open / sb.v6.escalations.cluster_count).toFixed(1)) : 1.0;
    sb.v6.escalations.compression_ratio = ratio;
    sb.v6.governance.compression_ratio = ratio;
    for (const fc of sb.v6.fleet.clusters) {
      if ((key === 'auth-middleware-schema' && fc.cluster_key === 'backend-core') || (key === 'external-doc-taint' && fc.cluster_key === 'research-scouts')) fc.open_escalations = 0;
    }
    recordEvent(sb, 'v6.escalation.decided', 'operator', `Batch ${decision} on ${key} (${resolved} items)`);
    return { ok: true, cluster_key: key, decision, resolved_count: resolved };
  },
  '/api/v6/institutions/compile': (sb, body) => {
    sb.seq += 1;
    const item = { institution_id: `inst-${sb.seq}`, tier: String(body.tier || 'L2_automated_check'), title: String(body.title || 'Compiled Invariant').trim(), trigger_pattern: String(body.trigger_pattern || 'operator-compiled'), executable_check: String(body.executable_check || 'npm test'), rationale: String(body.rationale || '').trim(), hit_count: 1, false_positive_count: 0, status: 'active' };
    sb.v6.institutions.items.unshift(item);
    sb.v6.institutions.rot_audit.total_active = sb.v6.institutions.items.length;
    recordEvent(sb, 'v6.institution.compiled', 'operator', `Compiled ${item.tier}: ${item.title}`);
    return clone({ ok: true, institution: item });
  },
  '/api/v6/routines/trigger': (sb, body, nowIso) => {
    const id = String(body.routine_id || '');
    const rt = sb.v6.routines.routines.find((r) => r.routine_id === id);
    if (!rt) return { ok: true, coalesced: false, status: 'triggered' };
    if (Date.now() - (Date.parse(String(rt.last_fired_at || '')) || 0) < Number(rt.coalesce_window_ms || 30000)) {
      rt.coalesced_skips = Number(rt.coalesced_skips || 0) + 1;
      recordEvent(sb, 'v6.routine.coalesced', 'scheduler', `Coalesced routine ${id} inside dedup window`);
      return { ok: true, routine_id: id, coalesced: true, status: 'coalesced' };
    }
    Object.assign(rt, { fire_count: Number(rt.fire_count || 0) + 1, spent_usd: Number((Number(rt.spent_usd || 0) + 0.02).toFixed(2)), last_fired_at: nowIso });
    recordEvent(sb, 'v6.routine.triggered', 'scheduler', `Triggered routine ${id}`);
    return { ok: true, routine_id: id, coalesced: false, status: 'triggered' };
  },
};
POST_ROUTES['/api/v4/steering'] = POST_ROUTES['/api/tasks/steer'];
POST_ROUTES['/api/rooms'] = POST_ROUTES['/api/rooms/create'];
POST_ROUTES['/api/v6/governance/taint-scan'] = POST_ROUTES['/api/v6/governance/taint-check'];

const V6_GET_KEYS: Record<string, keyof DemoSandboxState['v6']> = {
  '/api/v6/governance/overview': 'governance', '/api/v6/escalations': 'escalations', '/api/v6/institutions': 'institutions',
  '/api/v6/fleet/overview': 'fleet', '/api/v6/arena': 'arena', '/api/v6/war-rooms': 'war_rooms',
  '/api/v6/routines': 'routines', '/api/v6/microapps': 'microapps', '/api/v6/finops/cache-flamegraph': 'finops', '/api/v6/protocols': 'protocols',
};

const GET_ROUTES: Record<string, GetHandler> = {
  '/api/overview': (sb) => sb.overview,
  '/api/workspaces': (sb) => ({ projects: sb.overview.workspaces }),
  '/api/glance': (sb) => sb.overview.glance,
  '/api/evidence': (_sb, qs) => ({ receipts: buildDemoEvidenceReceipts(qs.get('task_id') || undefined) }),
  '/api/v4/demo-bundle': (sb) => ({ review_inbox: sb.reviewInbox, worktree_collisions: sb.worktreeCollisions, handoff_contracts: sb.handoffContracts, steering_notes: sb.steeringNotes, trace_replay: sb.traceReplay, memory_freshness: sb.memoryFreshness, rule_parity: sb.ruleParity, batch_budgets: sb.batchBudgets, mcp_token_budget: sb.mcpTokenBudget, deferred_resumes: sb.deferredResumes }),
  '/api/v4/review-inbox': (sb, qs) => {
    const proj = (qs.get('project_dir') || '').trim().toLowerCase();
    if (!proj) return sb.reviewInbox;
    const taskProj = new Map(sb.overview.tasks.map((t) => [t.task_id, (t.project_dir || '').toLowerCase()]));
    const keep = (i: AttentionItem) => !i.task_id || !taskProj.has(i.task_id) || taskProj.get(i.task_id) === proj;
    const [p0, p1, p2] = [sb.reviewInbox.p0.filter(keep), sb.reviewInbox.p1.filter(keep), sb.reviewInbox.p2.filter(keep)];
    return { ...sb.reviewInbox, counts: { p0: p0.length, p1: p1.length, p2: p2.length, total: p0.length + p1.length + p2.length }, p0, p1, p2 };
  },
  '/api/v4/worktrees/collisions': (sb) => sb.worktreeCollisions,
  '/api/v4/handoffs': (sb, qs) => ({ handoffs: qs.get('task_id') ? sb.handoffContracts.filter((h) => h.from_task_id === qs.get('task_id') || h.to_task_id === qs.get('task_id')) : sb.handoffContracts }),
  '/api/v4/steering': (sb, qs) => ({ notes: qs.get('task_id') ? sb.steeringNotes.filter((n) => n.task_id === qs.get('task_id')) : sb.steeringNotes }),
  '/api/v4/trace-replay': (sb, qs) => {
    const tid = qs.get('task_id');
    if (!tid) return sb.traceReplay;
    const steps = sb.traceReplay.steps.some((s) => s.task_id === tid) ? sb.traceReplay.steps.filter((s) => s.task_id === tid) : sb.traceReplay.steps;
    return { batch_id: sb.traceReplay.batch_id, tasks_count: sb.traceReplay.tasks_count, steps_count: steps.length, steps };
  },
  '/api/v4/memory/freshness': (sb) => sb.memoryFreshness,
  '/api/v4/rules/parity': (sb) => sb.ruleParity,
  '/api/v4/batch-budgets': (sb) => ({ budgets: sb.batchBudgets }),
  '/api/v4/mcp/token-budget': (sb) => sb.mcpTokenBudget,
  '/api/v4/deferred-resumes': (sb) => ({ resumes: sb.deferredResumes }),
  '/api/v5/topology': (sb) => sb.topology,
  '/api/v5/worktrees/diff': (sb, qs) => getOrBuildManifest(sb, qs.get('task_id') || 'demo-run-01'),
  '/api/v5/worktrees/file-diff': (sb, qs) => {
    const tid = qs.get('task_id') || 'demo-run-01';
    const fp = qs.get('path') || 'src/routes-v4.mjs';
    const diff = buildDemoWorktreeFileDiff(tid, fp);
    diff.comments = (sb.commentsByTask[tid] || []).filter((c) => c.file_path === fp);
    return diff;
  },
  '/api/worktrees/comments': (sb, qs) => ({ comments: sb.commentsByTask[qs.get('task_id') || 'demo-run-01'] || [] }),
  '/api/v5/tasks/steps': (_sb, qs) => buildDemoTaskSteps(qs.get('task_id') || 'demo-run-01'),
  '/api/v5/ui-layout': (sb, qs) => ({ scope: qs.get('scope') || 'topology:global', layout: sb.uiLayouts[qs.get('scope') || 'topology:global'] || { pinnedNodes: {} }, updated_at: null }),
  '/api/mcp-hub': (sb) => ({ servers: sb.mcpServers }),
  '/api/mcp-hub/tools': (_sb, qs) => {
    const q = (qs.get('q') || '').trim().toLowerCase();
    return { matches: q ? DEMO_MCP_TOOLS.filter((t) => `${t.server} ${t.name} ${t.description}`.toLowerCase().includes(q)) : DEMO_MCP_TOOLS };
  },
  '/api/skills/guides': (_sb, qs) => {
    const q = (qs.get('q') || '').trim().toLowerCase();
    return { local_guides_loaded: true, matches: q ? DEMO_GUIDES.filter((g) => `${g.name} ${g.topic} ${g.when_to_use} ${g.tags.join(' ')}`.toLowerCase().includes(q)) : DEMO_GUIDES };
  },
  '/api/approvals': (sb) => ({ approvals: sb.approvalsList, brakes: sb.brakes }),
  '/api/rooms': (sb, qs) => (qs.get('room_id') ? { room: sb.rooms.find((r) => r.room_id === qs.get('room_id')) || sb.rooms[0] || null } : { rooms: sb.rooms }),
  '/api/tasks/logs': (sb, qs) => ({ logs: sb.logsByTask[qs.get('task_id') || 'demo-run-01'] || [] }),
  '/api/events': (sb) => ({ events: sb.events }),
  '/api/memory': (sb, qs) => {
    const p = (qs.get('project') || '').trim().toLowerCase();
    const matched = p ? sb.memoryResults.filter((m) => m.project.toLowerCase().includes(p) || p === 'collab-hub') : sb.memoryResults;
    return { results: matched.length > 0 ? matched : sb.memoryResults };
  },
};

export function resolveDemoPut(url: string, body: Record<string, unknown>): unknown {
  const sb = getSb();
  const pathOnly = url.split('?')[0];
  const scope = String(body.scope || (pathOnly === '/api/v5/ui-layout' ? 'topology:global' : ''));
  const layout = (body.layout || (pathOnly === '/api/v5/ui-layout' ? { pinnedNodes: {} } : null)) as UiLayoutState | null;
  if (pathOnly === '/api/v5/ui-layout' && layout) sb.uiLayouts[scope] = clone(layout);
  return clone({ ok: true, scope, layout, updated_at: new Date().toISOString() });
}

export function resolveDemoPost(url: string, body: Record<string, unknown>): unknown {
  const sb = getSb();
  const pathOnly = url.split('?')[0];
  const nowIso = new Date().toISOString();
  if (pathOnly.startsWith('/api/v7/swarm')) return resolveDemoSwarmPost(sb, pathOnly, body, nowIso);
  if (POST_ROUTES[pathOnly]) return POST_ROUTES[pathOnly](sb, body, nowIso);
  if (pathOnly in DEMO_STATIC) return clone(DEMO_STATIC[pathOnly]);
  if (pathOnly.startsWith('/api/approvals/')) {
    const id = String(body.approval_id || body.id || 'demo-apr-v4');
    const approved = ['approved', 'approve'].includes(String(body.decision || 'approved').toLowerCase());
    for (const a of sb.approvalsList) if (a.approval_id === id) a.status = approved ? 'approved' : 'rejected';
    sb.reviewInbox.p0 = sb.reviewInbox.p0.filter((i) => i.id !== id);
    const glance = sb.overview.glance as { attention_queue?: AttentionItem[] };
    if (Array.isArray(glance.attention_queue)) glance.attention_queue = glance.attention_queue.filter((i) => i.id !== id);
    sb.overview.approvals.pending = Math.max(0, sb.overview.approvals.pending - 1);
    sb.overview.approvals[approved ? 'approved' : 'rejected'] += 1;
    removeGate(sb, `gate:approval:${id}`);
    sb.topology.summary.blocking_gates = sb.reviewInbox.p0.length;
    recomputeMetrics(sb);
    recordEvent(sb, approved ? 'approval.approved' : 'approval.rejected', 'operator', `${approved ? 'Approved' : 'Rejected'} gate ${id}`);
    return { ok: true, approval_id: id, status: approved ? 'approved' : 'rejected' };
  }
  const m = /^\/api\/worktrees\/([^/]+)\/comments$/.exec(pathOnly);
  return m ? addComment(sb, String(body.task_id || m[1]), body, nowIso) : { ok: true, demo_sandbox: true };
}

export function resolveDemoGet(url: string): unknown {
  const sb = getSb();
  const [pathOnly, qs = ''] = url.split('?');
  if (pathOnly.startsWith('/api/v7/swarm')) return clone(resolveDemoSwarmGet(pathOnly, new URLSearchParams(qs)));
  if (pathOnly in DEMO_STATIC) return clone(DEMO_STATIC[pathOnly]);
  if (pathOnly in V6_GET_KEYS) return clone(sb.v6[V6_GET_KEYS[pathOnly]]);
  if (pathOnly.startsWith('/api/v6/')) return clone(sb.v6);
  const handler = GET_ROUTES[pathOnly];
  return handler ? clone(handler(sb, new URLSearchParams(qs))) : {};
}
