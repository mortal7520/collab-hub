import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import zlib, { brotliCompressSync, gzipSync } from 'node:zlib';
import { expireStaleApprovals, listApprovalRequests } from './approval-gates.mjs';
import {
  APP_VERSION, DASHBOARD_HOST, DASHBOARD_PORT, DATA_DIR, DB_PATH,
  assertValidAgentId, assertValidTaskId, ensureRuntimeDirs,
} from './config.mjs';
import { canonicalFilePath, clearMemberCooldown, getBusStreamKey, getCommittedMemorySnapshot, getDbSnapshotKey, getMemberStatuses, getPreparedStmt, isRegisteredAgent, logEvent, onDbTransactionSettled, openCommittedReadDb, openHubDb, parseTaskRow, pruneRetentionTables, publishRemoteBusEvents, upsertMemberStatus } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, listWorkspaceProjects, runSystemDoctor } from './doctor.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { awaitActiveRuns, cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, reconcileTask, sweepOrphanTasks } from './executors.mjs';
import { buildA2AAgentCard } from './interop.mjs';
import { buildGlanceState } from './hud.mjs';
import { ensureKernelPacksInitialized } from './kernel/index.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { releaseMailPaths } from './mail-sync.mjs';
import { buildChatStripAppHtml, buildCockpitAppHtml } from './mcp-app-ui.mjs';
import {
  buildMcpHubSnapshot, callMcpServerTool, findMcpTools, generateClientSnippet,
  getMcpHubSummary, importDiscoveredMcpServers, probeMcpServer,
  registerMcpServer, removeMcpServer, syncMcpToClient,
} from './mcp-hub.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import {
  addWorktreeComment, dispatchWorktreeRework, enqueueMergeQueue, listMergeQueue,
  listWorktreeComments, processMergeQueue, removeMergeQueueItem,
  resolveWorktreeComment, validateMergeQueue,
} from './merge-queue.mjs';
import { runPlaybook } from './playbooks.mjs';
import { planDispatch, probeAllMembers, probeMailHub } from './prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { getAgent, probeCustomAgent, registerAgent, removeAgent } from './registry.mjs';
import { handleStreamableMcpHttp, handleV3Routes } from './routes-v3.mjs';
import { handleV4Routes } from './routes-v4.mjs';
import { handleV5Routes } from './routes-v5.mjs';
import { handleV6Routes } from './routes-v6.mjs';
import { handleV7Routes } from './routes-v7.mjs';
import {
  applySelfHeal, diagnoseSystem, getSelfImproveSummary, listIncidentLessons, saveIncidentLesson, toggleIncidentLesson,
} from './self-improve.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import {
  convertDocToMd, getCassStats, getToolkitStatus, packRepoRepomix,
  reindexSessionsCass, runBeads, searchAstGrep, searchSessionsCass,
} from './toolkit.mjs';
import { checkExpiredCooldowns, startTriggerScheduler } from './triggers.mjs';
import { startWebhookDispatcher } from './webhooks.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { cleanupWorktree, createWorktree, listWorktrees, mergeWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';
import { createWorktreeWatcher } from './worktree-watcher.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const PROBE_MIN_INTERVAL_MS = 15000;
const CASS_STATS_TTL_MS = 60000;
const AUTO_POLL_INTERVAL_MS = 30000;
const CASS_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const MAX_SSE_CLIENTS = 20;
const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Flat allowlist: the only files the dashboard will ever serve from PUBLIC_DIR.
const STATIC_ASSETS = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['styles.css', 'text/css; charset=utf-8'],
  ['glance-diagrams.css', 'text/css; charset=utf-8'],
  ['glance-diagrams.js', 'text/javascript; charset=utf-8'],
  ['i18n.js', 'text/javascript; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['studios.js', 'text/javascript; charset=utf-8'],
  ['ops-studio.js', 'text/javascript; charset=utf-8'],
  ['graph-studio.js', 'text/javascript; charset=utf-8'],
  ['llms.txt', 'text/plain; charset=utf-8'],
  ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
]);

const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

const PUBLIC_DIST_DIR = path.join(PUBLIC_DIR, 'dist');
const V4_EXT_MIME = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.wasm', 'application/wasm'],
]);

/**
 * Resolve `/v4-assets/*` and `/excalidraw-assets/*` strictly inside `public/dist/`.
 */
function resolveV4DistAsset(rawPathname) {
  if (typeof rawPathname !== 'string') return null;
  if (!rawPathname.startsWith('/v4-assets/') && !rawPathname.startsWith('/excalidraw-assets/')) return null;
  const encodedRel = rawPathname.slice(1);
  let rel;
  try { rel = decodeURIComponent(encodedRel); } catch { return null; }
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.includes('..')) return null;
  const segs = rel.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const ext = path.extname(rel).toLowerCase();
  const contentType = V4_EXT_MIME.get(ext);
  if (!contentType) return null;
  if (!fsSync.existsSync(PUBLIC_DIST_DIR)) return null;
  const realRoot = fsSync.realpathSync(PUBLIC_DIST_DIR);
  const candidate = path.resolve(realRoot, rel);
  if (!candidate.startsWith(realRoot + path.sep)) return null;
  if (!fsSync.existsSync(candidate)) return null;
  const realFile = fsSync.realpathSync(candidate);
  if (!realFile.startsWith(realRoot + path.sep)) return null;
  const st = fsSync.statSync(realFile);
  if (!st.isFile()) return null;
  return { name: rel, filePath: realFile, contentType };
}

/**
 * Resolve a raw request path segment to a served asset.
 * Returns null for anything that is not one of the allowlisted flat files.
 * Defense in depth: allowlist first, then character gate, then path.resolve + dirname check.
 */
function resolveStaticAsset(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/assets/')) return null;
  const encodedName = rawPathname.slice('/assets/'.length);
  if (!encodedName) return null;
  let name;
  try { name = decodeURIComponent(encodedName); } catch { return null; }
  if (!STATIC_ASSETS.has(name)) return null;
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  const filePath = path.resolve(PUBLIC_DIR, name);
  if (path.dirname(filePath) !== PUBLIC_DIR) return null;
  return { name, filePath, contentType: STATIC_ASSETS.get(name) };
}

function buildBatchSummaries(tasks) {
  const byBatch = new Map();
  for (const t of tasks) {
    if (!t.batch_id) continue;
    if (!byBatch.has(t.batch_id)) byBatch.set(t.batch_id, []);
    byBatch.get(t.batch_id).push(t);
  }
  const out = [];
  for (const [batch_id, list] of byBatch.entries()) {
    const counts = {};
    for (const t of list) counts[t.state] = (counts[t.state] || 0) + 1;
    out.push({
      batch_id,
      total: list.length,
      counts,
      all_terminal: list.every((t) => TERMINAL_STATES.has(t.state)),
      all_succeeded: list.every((t) => t.state === 'completed'),
      has_stalled: list.some((t) => t.state === 'stalled' || t.state === 'uncertain'),
      has_failures: list.some((t) => ['failed', 'stalled', 'uncertain', 'needs_input'].includes(t.state)),
      latest_at: list[0]?.updated_at || null,
    });
  }
  return out.slice(0, 10);
}

function buildMetrics(members, tasks, worktrees, notesCount, cassStats) {
  const readyAgents = members.filter((m) => ['online', 'idle'].includes(m.state)).length;
  const completed = tasks.filter((t) => t.state === 'completed').length;
  const failed = tasks.filter((t) => t.state === 'failed').length;
  const active = tasks.filter((t) => ['running', 'dispatching', 'dispatched'].includes(t.state)).length;
  const stalled = tasks.filter((t) => ['stalled', 'uncertain', 'needs_input'].includes(t.state)).length;
  const activeWorktrees = worktrees.filter((w) => w.state === 'active').length;
  return {
    agents_ready: readyAgents,
    agents_total: members.length,
    tasks_total: tasks.length,
    tasks_completed: completed,
    tasks_active: active,
    tasks_stalled: stalled,
    tasks_failed: failed,
    active_worktrees: activeWorktrees,
    memory_notes: notesCount,
    cass_conversations: cassStats?.stats?.conversations ?? null,
    cass_messages: cassStats?.stats?.messages ?? null,
  };
}

// ---------------------------------------------------------------------------
// Read-only demo overview
// ---------------------------------------------------------------------------
// Pure in-memory fixture: no DB handle, no probe, no cass, no filesystem.
// Every string is fictional and path-neutral (/workspace/...) — no personal
// paths, no RFC1918/loopback addresses, no hostnames, no os.homedir().
function buildDemoOverview() {
  const nowMs = Date.now();
  const at = (minutesAgo) => new Date(nowMs - minutesAgo * 60000).toISOString();
  const DEMO_PROJECT = '/workspace/collab-demo';

  const demoTasks = [
    {
      task_id: 'demo-queue-01',
      batch_id: 'demo-batch-01',
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'beacon',
      role: 'implementer',
      channel: 'generic-cli',
      title: 'Scaffold release notes generator',
      prompt: 'Generate release notes from the CHANGELOG sections and write them to docs/release-notes.md.',
      state: 'dispatched',
      external_id: null,
      session_id: 'demo-session-01',
      reply_generation: 0,
      payload_sha256: null,
      worktree_path: null,
      branch_name: null,
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(9),
      result_text: null,
      evidence: null,
      error_code: null,
      error_message: null,
      meta: {},
      created_at: at(11),
      updated_at: at(9),
      completed_at: null,
    },
    {
      task_id: 'demo-run-01',
      batch_id: 'demo-batch-01',
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'cipher',
      role: 'reviewer',
      channel: 'dsh-baton',
      title: 'Audit worktree merge gate',
      prompt: 'Review the merge gate path for missing branch checks and report findings.',
      state: 'running',
      external_id: null,
      session_id: 'demo-session-02',
      reply_generation: 0,
      payload_sha256: null,
      worktree_path: '/workspace/worktrees/demo-verify-gate',
      branch_name: 'collab/demo/verify-gate',
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(7),
      result_text: null,
      evidence: null,
      error_code: null,
      error_message: null,
      meta: {},
      created_at: at(8),
      updated_at: at(3),
      completed_at: null,
    },
    {
      task_id: 'demo-stall-01',
      batch_id: 'demo-batch-02',
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'delta',
      role: 'tester',
      channel: 'muse-tailnet',
      title: 'Reconcile flaky SSE reconnect test',
      prompt: 'Reproduce the flaky reconnect test and reconcile the failing assertions.',
      state: 'stalled',
      external_id: null,
      session_id: 'demo-session-03',
      reply_generation: 0,
      payload_sha256: null,
      worktree_path: null,
      branch_name: null,
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(26),
      result_text: null,
      evidence: null,
      error_code: 'harness_down',
      error_message: 'No heartbeat for 180s',
      meta: {},
      created_at: at(30),
      updated_at: at(24),
      completed_at: null,
    },
    {
      task_id: 'demo-review-01',
      batch_id: 'demo-batch-02',
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'atlas',
      role: 'reviewer',
      channel: 'openai-http',
      title: 'Verify Kanban drag affordances',
      prompt: 'Verify keyboard and pointer affordances for moving cards between Kanban columns.',
      state: 'uncertain',
      external_id: null,
      session_id: 'demo-session-04',
      reply_generation: 0,
      payload_sha256: null,
      worktree_path: null,
      branch_name: null,
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(21),
      result_text: null,
      evidence: null,
      error_code: 'receipt_missing',
      error_message: null,
      meta: {},
      created_at: at(23),
      updated_at: at(19),
      completed_at: null,
    },
    {
      task_id: 'demo-done-01',
      batch_id: null,
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'atlas',
      role: 'reviewer',
      channel: 'openai-http',
      title: 'Ship FTS5 memory search',
      prompt: 'Implement ranked full-text search over memory notes with highlight snippets.',
      state: 'completed',
      external_id: 'msg_demo_01',
      session_id: 'demo-session-05',
      reply_generation: 1,
      payload_sha256: null,
      worktree_path: null,
      branch_name: null,
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(95),
      result_text: 'Implemented ranked FTS5 search with highlight snippets.',
      evidence: null,
      error_code: null,
      error_message: null,
      meta: {},
      created_at: at(120),
      updated_at: at(88),
      completed_at: at(88),
    },
    {
      task_id: 'demo-done-02',
      batch_id: null,
      parent_task_id: null,
      depends_on: [],
      project_dir: DEMO_PROJECT,
      member: 'beacon',
      role: 'implementer',
      channel: 'generic-cli',
      title: 'Prototype zero-dependency chart renderer',
      prompt: 'Prototype a canvas chart renderer with no third-party dependencies.',
      state: 'failed',
      external_id: null,
      session_id: 'demo-session-06',
      reply_generation: 0,
      payload_sha256: null,
      worktree_path: null,
      branch_name: null,
      mail_message_id: null,
      dispatch_token: null,
      attempted_at: at(150),
      result_text: null,
      evidence: null,
      error_code: 'scope_rejected',
      error_message: 'Scope exceeded: chart engine out of v1.1 range',
      meta: {},
      created_at: at(160),
      updated_at: at(144),
      completed_at: at(144),
    },
  ];

  const demoMembers = [
    {
      member: 'atlas',
      name: 'Atlas',
      driver: 'openai-http',
      builtin: false,
      channel: 'openai-http',
      state: 'online',
      raw_state: 'online',
      is_stale: false,
      age_s: 12,
      in_cooldown: false,
      cli_in_cooldown: false,
      cooldown_channel: null,
      cooldown_until: null,
      cooldown_remaining_s: 0,
      cooldown_reason: null,
      sessions: [],
      detail: 'Responding (demo fixture)',
      checked_at: at(1),
      roles: ['reviewer', 'coordinator'],
      capabilities: ['review', 'summarize'],
      config: {},
    },
    {
      member: 'beacon',
      name: 'Beacon',
      driver: 'generic-cli',
      builtin: false,
      channel: 'generic-cli',
      state: 'idle',
      raw_state: 'idle',
      is_stale: false,
      age_s: 45,
      in_cooldown: false,
      cli_in_cooldown: false,
      cooldown_channel: null,
      cooldown_until: null,
      cooldown_remaining_s: 0,
      cooldown_reason: null,
      sessions: [],
      detail: 'Idle (demo fixture)',
      checked_at: at(2),
      roles: ['implementer'],
      capabilities: ['implement'],
      config: {},
    },
    {
      member: 'cipher',
      name: 'Cipher',
      driver: 'dsh-baton',
      builtin: true,
      channel: 'dsh-baton',
      state: 'online',
      raw_state: 'online',
      is_stale: false,
      age_s: 8,
      in_cooldown: false,
      cli_in_cooldown: false,
      cooldown_channel: null,
      cooldown_until: null,
      cooldown_remaining_s: 0,
      cooldown_reason: null,
      sessions: [],
      detail: 'Baton attached (demo fixture)',
      checked_at: at(1),
      roles: ['reviewer', 'implementer'],
      capabilities: ['review', 'verify'],
      config: {},
    },
    {
      member: 'delta',
      name: 'Delta',
      driver: 'muse-tailnet',
      builtin: true,
      channel: 'muse-tailnet',
      state: 'cooldown',
      raw_state: 'idle',
      is_stale: false,
      age_s: 300,
      in_cooldown: true,
      cli_in_cooldown: false,
      cooldown_channel: 'muse-tailnet',
      cooldown_until: at(-0.7),
      cooldown_remaining_s: 42,
      cooldown_reason: 'Repeated harness timeouts (demo fixture)',
      sessions: [],
      detail: 'Cooling down after harness timeouts (demo fixture)',
      checked_at: at(5),
      roles: ['tester'],
      capabilities: ['test'],
      config: {},
    },
  ];

  return {
    demo: true,
    generated_at: new Date(nowMs).toISOString(),
    mail_hub: { ok: true, status: 200, server: 'mcp-agent-mail', version: '1.4.2', url: '/mail' },
    toolkit: {
      cass: { installed: true, purpose: 'Cross-agent session search' },
      ast_grep: { installed: true, purpose: 'Structural code search' },
      repomix: { installed: true, purpose: 'Repository context packing' },
      markitdown: { installed: true, purpose: 'Document to Markdown conversion' },
      beads: { installed: false, purpose: 'Task dependency graph (optional)' },
    },
    metrics: {
      agents_ready: 3,
      agents_total: 4,
      tasks_total: 6,
      tasks_completed: 1,
      tasks_active: 1,
      tasks_stalled: 2,
      tasks_failed: 1,
      active_worktrees: 1,
      memory_notes: 2,
      cass_conversations: 128,
      cass_messages: 4310,
    },
    telemetry: {
      agents: {
        atlas: { total: 24, completed: 22, success_rate: 0.917, avg_latency_ms: 5200, total_tokens: 214000, prompt_tokens: 151000, completion_tokens: 63000 },
        beacon: { total: 18, completed: 14, success_rate: 0.778, avg_latency_ms: 7400, total_tokens: 156000, prompt_tokens: 110000, completion_tokens: 46000 },
        cipher: { total: 31, completed: 29, success_rate: 0.935, avg_latency_ms: 3900, total_tokens: 268000, prompt_tokens: 190000, completion_tokens: 78000 },
        delta: { total: 9, completed: 6, success_rate: 0.667, avg_latency_ms: 8100, total_tokens: 88000, prompt_tokens: 61000, completion_tokens: 27000 },
      },
      total_tokens: 726000,
    },
    members: demoMembers,
    batches: [
      {
        batch_id: 'demo-batch-01',
        total: 3,
        counts: { dispatched: 1, running: 1, completed: 1 },
        all_terminal: false,
        all_succeeded: false,
        has_stalled: false,
        has_failures: false,
        latest_at: at(3),
      },
      {
        batch_id: 'demo-batch-02',
        total: 2,
        counts: { stalled: 1, uncertain: 1 },
        all_terminal: false,
        all_succeeded: false,
        has_stalled: true,
        has_failures: true,
        latest_at: at(19),
      },
    ],
    tasks: demoTasks,
    worktrees: [
      {
        task_id: 'demo-run-01',
        branch_name: 'collab/demo/verify-gate',
        member: 'cipher',
        worktree_path: '/workspace/worktrees/demo-verify-gate',
        wsl_path: '/workspace/worktrees/demo-verify-gate',
        repo_dir: DEMO_PROJECT,
        base_ref: 'main',
        state: 'active',
        verify_status: 'passed',
        verified_head_sha: 'a1b2c3d4e5f6',
        verify_summary: 'node-test: passed (4200ms)',
        created_at: at(8),
        updated_at: at(3),
      },
    ],
    notes: [
      {
        project: 'collab-demo',
        slug: 'release-checklist',
        title: 'v1.1 release checklist',
        preview: '- Verify asset allowlist\n- Confirm CSP has no unsafe-inline scripts',
        tags: 'release,checklist',
        author: 'atlas',
        file_path: '/workspace/.collabhub/memory/demo/release-checklist.md',
        updated_at: at(40),
        content: [
          '# v1.1 release checklist',
          '',
          '## Static assets',
          '',
          '- Verify asset allowlist',
          '- Confirm CSP has no unsafe-inline scripts',
          '- Check that every file under `public/` ships with an explicit content type',
          '',
          '## Smoke test',
          '',
          '```bash',
          'node --test test/collab-hub.test.mjs',
          '```',
          '',
          'Finish the checklist before tagging the release.',
        ].join('\n'),
      },
      {
        project: 'collab-demo',
        slug: 'dag-conventions',
        title: 'DAG authoring conventions',
        preview: 'Keep steps idempotent; declare depends_on explicitly.',
        tags: 'dag,conventions',
        author: 'cipher',
        file_path: '/workspace/.collabhub/memory/demo/dag-conventions.md',
        updated_at: at(75),
        content: [
          '# DAG authoring conventions',
          '',
          'Keep steps idempotent; declare depends_on explicitly.',
          '',
          '## Rules',
          '',
          '- One step, one observable outcome.',
          '- Declare `depends_on` explicitly — never rely on declaration order.',
          '- A failed step stops its descendants, not its siblings.',
          '',
          '## Example',
          '',
          '```json',
          '{ "id": "verify", "depends_on": ["build"] }',
          '```',
        ].join('\n'),
      },
    ],
    self_improve: {
      health_score: 84,
      overall: 'degraded',
      findings_count: 2,
      healable_count: 2,
      active_lessons: 2,
      last_heal_at: at(30),
    },
    evolution: {
      counts: { open: 2, tuned: 1, in_progress: 1, ready_to_merge: 0, applied: 2, dismissed: 0 },
      open_total: 3,
      applied_total: 3,
      calibrated_pairs: 4,
      calibrations: [
        { member: 'codex', category: 'security_audit', attempts: 12, completed: 12, failed: 0, delta: 8 },
        { member: 'agy', category: 'frontend_ui', attempts: 10, completed: 9, failed: 1, delta: 5 },
        { member: 'dsh', category: 'linux_ops', attempts: 9, completed: 9, failed: 0, delta: 6 },
        { member: 'muse', category: 'research', attempts: 7, completed: 6, failed: 1, delta: 3 },
      ],
      top_items: [],
    },
    mcp_hub_summary: {
      servers_count: 4,
      registered_count: 3,
      clients_detected: 3,
      synced_pairs: 9,
      drift_count: 1,
      cached_tools_total: 14,
    },
    merge_queue: [
      {
        id: 1,
        task_id: 'demo-wt-01',
        repo_dir: DEMO_PROJECT,
        branch_name: 'collab/demo/verify-gate',
        head_sha: 'a1b2c3d4e5f6',
        base_ref: 'main',
        priority: 10,
        status: 'ready',
        member: 'cipher',
        verify_status: 'passed',
        check_summary: 'Clean speculative merge onto main (HEAD a1b2c3d4e5)',
        conflict_files: [],
        updated_at: at(2),
      },
      {
        id: 2,
        task_id: 'demo-wt-02',
        repo_dir: DEMO_PROJECT,
        branch_name: 'collab/demo/stream-router',
        head_sha: 'f9e8d7c6b5a4',
        base_ref: 'main',
        priority: 20,
        status: 'conflict',
        member: 'beacon',
        verify_status: 'passed',
        check_summary: 'Collides with preceding queued branch on src/router.mjs',
        conflict_files: ['src/router.mjs'],
        updated_at: at(1),
      },
    ],
    worktree_comments_open: 2,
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
    dual_graph: {
      total_assets: 14,
      in_scope_assets: 14,
      covered_assets: 8,
      in_progress_assets: 3,
      flagged_assets: 1,
      unexplored_assets: 2,
      coverage_pct: 64,
    },
    approvals: { pending: 2, approved: 4, rejected: 0, expired: 0, consumed: 3 },
    stuck_loops: { stuck: false, count: 0, critical_count: 0, high_count: 0 },
    glance: {
      generated_at: new Date(nowMs).toISOString(),
      counts: { needs_you: 2, working: 1, idle: 1, offline: 0, queued_merges: 2, open_improvements: 2 },
      attention_queue: [
        {
          kind: 'approval',
          id: 'apr_demo_01',
          task_id: 'demo-review-01',
          agent: 'atlas',
          risk: 'medium',
          one_liner: 'Verify Kanban drag affordances',
          wait_ms: 19 * 60000,
          actions: ['approve', 'reject', 'open'],
        },
        {
          kind: 'stalled_task',
          id: 'demo-stall-01',
          task_id: 'demo-stall-01',
          agent: 'delta',
          risk: 'high',
          one_liner: 'No heartbeat for 180s on reconnect test',
          wait_ms: 24 * 60000,
          actions: ['open', 'resolve'],
        },
      ],
      herd: [
        { member: 'cipher', name: 'Cipher', channel: 'dsh-baton', status: 'working', status_color: 'amber', current_task_id: 'demo-run-01', branch: 'collab/demo/verify-gate', one_liner: 'Run verify gate and SSE test suite', step_pips: { done: 3, total: 5 }, elapsed_ms: 3 * 60000 },
        { member: 'beacon', name: 'Beacon', channel: 'generic-cli', status: 'working', status_color: 'amber', current_task_id: 'demo-queue-01', branch: 'collab/demo/stream-router', one_liner: 'Scaffold release notes generator', step_pips: { done: 2, total: 4 }, elapsed_ms: 9 * 60000 },
        { member: 'atlas', name: 'Atlas', channel: 'openai-http', status: 'needs_you', status_color: 'red', current_task_id: 'demo-review-01', branch: null, one_liner: 'Waiting for approval: Verify Kanban drag affordances', step_pips: { done: 4, total: 5 }, elapsed_ms: 19 * 60000 },
        { member: 'delta', name: 'Delta', channel: 'muse-tailnet', status: 'blocked', status_color: 'red', current_task_id: 'demo-stall-01', branch: null, one_liner: 'Reconcile flaky SSE reconnect test (stalled)', step_pips: { done: 1, total: 3 }, elapsed_ms: 24 * 60000 },
      ],
      compact_text: 'NEEDS YOU: 2 | working 2 | idle 0 | offline 0 | merges 2',
    },
  };
}

async function readBoundedJson(req, limitBytes = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      throw Object.assign(new Error(`Request body exceeded ${limitBytes} bytes`), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

// Coordinates remote DB tailing onto shared hubBus across multiple Dashboard instances for one DB stream.
const STREAM_RELAY_STATE = new Map();

export function createDashboardServer(db, {
  host = DASHBOARD_HOST,
  port = DASHBOARD_PORT,
  dispatchDeps = {},
  enableWorktreeWatcher = true,
} = {}) {
  let lastProbeAt = 0;
  let cachedCassStats = null;
  let cachedCassAt = 0;
  let cachedDiscover = null;
  let cachedDiscoverAt = 0;
  let discoverInFlight = null;
  const DISCOVER_TTL_MS = 30000;
  let isShuttingDown = false;
  const sseClients = new Map(); // res -> { hb, ready, kind, cleanupWaiters }
  const pendingEventWaiters = new Set(); // waiters deferred while waiting for :memory: TX settle
  const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;

  const registerSseClient = (res, { onCleanup = null, hb = null, kind = 'ag-ui' } = {}) => {
    if (isShuttingDown || sseClients.size >= MAX_SSE_CLIENTS) return null;
    const meta = { hb, ready: kind !== 'ag-ui', kind, cleanupWaiters: onCleanup };
    sseClients.set(res, meta);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      sseClients.delete(res);
      if (meta.hb) {
        try { clearInterval(meta.hb); } catch {}
        meta.hb = null;
      }
    };
  };

  const dbStreamKey = getBusStreamKey(db);

  // Cross-process durable SSE cursor: tails SQLite `events` and `task_logs` written by MCP/CLI processes.
  // Tracks locally emitted IDs separately and drains unseen prior rows before advancing SSE cursors!
  let cursorsInitialized = false;
  let lastEventId = 0;
  let lastLogId = 0;
  {
    const initHandle = openCommittedReadDb(db);
    if (initHandle) {
      try {
        lastEventId = Number(initHandle.reader.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
        lastLogId = Number(initHandle.reader.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
        cursorsInitialized = true;
      } catch { /* retry on relay/connect */ } finally {
        initHandle.close();
      }
    } else {
      const snap = getCommittedMemorySnapshot(db);
      if (snap) {
        lastEventId = Number(snap.eventTip || 0);
        lastLogId = Number(snap.logTip || 0);
        cursorsInitialized = true;
      }
    }
  }
  const localEventIds = new Set();
  const localLogIds = new Set();
  let dbTailTimer = null;
  let drainingTail = false;
  const deferredLocalEvents = [];
  let flushingDeferred = false;

  let sharedStreamRelay = null;
  let relayReleased = false;
  if (dbStreamKey) {
    sharedStreamRelay = STREAM_RELAY_STATE.get(dbStreamKey);
    if (!sharedStreamRelay) {
      sharedStreamRelay = {
        refCount: 0,
        automationEvCursor: cursorsInitialized ? lastEventId : null,
        localPublishedEvIds: new Set(),
      };
      STREAM_RELAY_STATE.set(dbStreamKey, sharedStreamRelay);
    } else if (sharedStreamRelay.automationEvCursor === null && cursorsInitialized) {
      sharedStreamRelay.automationEvCursor = lastEventId;
    }
    sharedStreamRelay.refCount += 1;
  }

  const rememberLocalId = (set, id) => {
    if (!id) return;
    set.add(id);
    if (set.size > 400) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };

  const rememberLocalAutomationId = (evId) => {
    if (!sharedStreamRelay || !evId || evId <= 0) return;
    if (sharedStreamRelay.automationEvCursor !== null && evId <= sharedStreamRelay.automationEvCursor) return;
    sharedStreamRelay.localPublishedEvIds.add(evId);
    if (sharedStreamRelay.localPublishedEvIds.size > 2000) {
      const oldest = sharedStreamRelay.localPublishedEvIds.values().next().value;
      if (oldest !== undefined) sharedStreamRelay.localPublishedEvIds.delete(oldest);
    }
  };

  const advanceAutomationCursorContiguously = () => {
    if (!sharedStreamRelay || sharedStreamRelay.automationEvCursor === null) return;
    while (sharedStreamRelay.localPublishedEvIds.delete(sharedStreamRelay.automationEvCursor + 1)) {
      sharedStreamRelay.automationEvCursor += 1;
    }
  };

  const broadcastSse = (evt, sseId = null) => {
    const idLine = sseId ? `id: ${sseId}\n` : '';
    const frame = `${idLine}data: ${JSON.stringify(evt)}\n\n`;
    for (const [res, meta] of sseClients.entries()) {
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        try { meta.cleanupWaiters?.(); } catch {}
        if (meta.hb) clearInterval(meta.hb);
        sseClients.delete(res);
        try { res.destroy(); } catch {}
        continue;
      }
      if (meta.kind === 'ag-ui' || !meta.ready) continue;
      try { res.write(frame); } catch {
        try { meta.cleanupWaiters?.(); } catch {}
        if (meta.hb) clearInterval(meta.hb);
        sseClients.delete(res);
      }
    }
  };

  const buildRemoteEventPayload = (ev) => {
    let payload = null;
    try { payload = ev.payload_json ? JSON.parse(ev.payload_json) : null; } catch {}
    return {
      id: ev.id,
      type: ev.event_type,
      event_type: ev.event_type,
      task_id: ev.task_id,
      actor: ev.actor,
      payload,
      created_at: ev.created_at,
      at: ev.created_at,
      remote_replayed: true,
    };
  };

  const deliverRemoteEventSseOnly = (ev, ssePayload = null) => {
    if (ev.id <= lastEventId) return;
    lastEventId = Math.max(lastEventId, ev.id);
    if (localEventIds.delete(ev.id)) return;
    const msg = ssePayload || buildRemoteEventPayload(ev);
    broadcastSse(msg, `e${lastEventId}-l${lastLogId}`);
  };

  const publishRemoteBatchToHubBus = (evs) => {
    if (!Array.isArray(evs) || evs.length === 0) return;
    const batch = [];
    for (const ev of evs) {
      if (!ev || !(ev.id > 0)) continue;
      if (sharedStreamRelay) {
        const cur = sharedStreamRelay.automationEvCursor ?? 0;
        if (ev.id <= cur) continue;
        if (sharedStreamRelay.localPublishedEvIds.delete(ev.id)) {
          advanceAutomationCursorContiguously();
          continue;
        }
        sharedStreamRelay.automationEvCursor = ev.id;
        advanceAutomationCursorContiguously();
      }
      const ssePayload = buildRemoteEventPayload(ev);
      batch.push({
        eventType: ev.event_type,
        payload: {
          ...ssePayload,
          [DB_STREAM_KEY_SYM]: dbStreamKey,
        },
      });
    }
    if (batch.length > 0) {
      publishRemoteBusEvents(db, batch);
    }
  };

  const catchUpRemoteRowsBefore = ({ beforeEventId = null, beforeLogId = null } = {}) => {
    if (drainingTail) return { ok: false, reason: 'catchup_reentrant' };
    if (!db || db.isOpen === false) return { ok: false, reason: 'db_closed' };
    const handle = openCommittedReadDb(db);
    if (!handle) return { ok: false, reason: 'committed_reader_unavailable' };
    drainingTail = true;
    const pendingEvs = [];
    const extraAutomationEvs = [];
    const pendingLogs = [];
    let evCapExceeded = false;
    let lgCapExceeded = false;
    try {
      const prep = handle.reader === db ? (db.__origPrepare || db.prepare.bind(db)) : handle.reader.prepare.bind(handle.reader);
      const MAX_CATCHUP = 2000;
      const MAX_AUTOMATION_CATCHUP = 20000;
      try {
        if (beforeEventId !== null) {
          const minNeededEv = (sharedStreamRelay && sharedStreamRelay.automationEvCursor !== null)
            ? Math.min(lastEventId, sharedStreamRelay.automationEvCursor)
            : lastEventId;
          if (beforeEventId > minNeededEv + 1) {
            let evCursor = minNeededEv;
            while (evCursor < beforeEventId - 1 && pendingEvs.length < MAX_CATCHUP) {
              const takeLimit = Math.min(200, MAX_CATCHUP - pendingEvs.length);
              const chunk = prep('SELECT * FROM events WHERE id > ? AND id < ? ORDER BY id ASC LIMIT ?').all(evCursor, beforeEventId, takeLimit);
              if (!chunk.length) break;
              for (const ev of chunk) {
                pendingEvs.push(ev);
                evCursor = ev.id;
              }
            }
            if (evCursor < beforeEventId - 1 && pendingEvs.length >= MAX_CATCHUP) {
              evCapExceeded = Boolean(prep('SELECT 1 FROM events WHERE id > ? AND id < ? LIMIT 1').get(evCursor, beforeEventId));
              while (evCursor < beforeEventId - 1 && (pendingEvs.length + extraAutomationEvs.length) < MAX_AUTOMATION_CATCHUP) {
                const takeLimit = Math.min(500, MAX_AUTOMATION_CATCHUP - pendingEvs.length - extraAutomationEvs.length);
                const chunk = prep('SELECT * FROM events WHERE id > ? AND id < ? ORDER BY id ASC LIMIT ?').all(evCursor, beforeEventId, takeLimit);
                if (!chunk.length) break;
                for (const ev of chunk) {
                  extraAutomationEvs.push(ev);
                  evCursor = ev.id;
                }
              }
            }
          }
        }
        if (beforeLogId !== null && beforeLogId > lastLogId + 1) {
          if (sseClients.size > 0) {
            let lgCursor = lastLogId;
            while (lgCursor < beforeLogId - 1 && pendingLogs.length < MAX_CATCHUP) {
              const takeLimit = Math.min(200, MAX_CATCHUP - pendingLogs.length);
              const chunk = prep('SELECT * FROM task_logs WHERE id > ? AND id < ? ORDER BY id ASC LIMIT ?').all(lgCursor, beforeLogId, takeLimit);
              if (!chunk.length) break;
              for (const lg of chunk) {
                pendingLogs.push(lg);
                lgCursor = lg.id;
              }
            }
            if (lgCursor < beforeLogId - 1 && pendingLogs.length >= MAX_CATCHUP) {
              lgCapExceeded = Boolean(prep('SELECT 1 FROM task_logs WHERE id > ? AND id < ? LIMIT 1').get(lgCursor, beforeLogId));
            }
          } else {
            lastLogId = Math.max(lastLogId, beforeLogId - 1);
          }
        }
      } finally {
        handle.close();
      }
      for (const ev of pendingEvs) {
        deliverRemoteEventSseOnly(ev);
      }
      if (evCapExceeded) {
        lastEventId = Math.max(lastEventId, beforeEventId - 1);
        broadcastSse({
          type: 'sync.reset',
          reason: 'catchup_cap_exceeded',
          at: new Date().toISOString(),
        }, `e${lastEventId}-l${lastLogId}`);
      }
      for (const lg of pendingLogs) {
        lastLogId = Math.max(lastLogId, lg.id);
        if (localLogIds.delete(lg.id)) continue;
        broadcastSse({
          log_id: lg.id,
          type: 'task.log',
          task_id: lg.task_id,
          stream: lg.stream,
          text: lg.text,
          at: lg.created_at,
        }, `e${lastEventId}-l${lastLogId}`);
      }
      if (lgCapExceeded) {
        lastLogId = Math.max(lastLogId, beforeLogId - 1);
        broadcastSse({
          type: 'sync.reset',
          reason: 'catchup_cap_exceeded',
          at: new Date().toISOString(),
        }, `e${lastEventId}-l${lastLogId}`);
      }
      if (pendingEvs.length > 0 || extraAutomationEvs.length > 0) {
        publishRemoteBatchToHubBus(extraAutomationEvs.length > 0 ? [...pendingEvs, ...extraAutomationEvs] : pendingEvs);
      }
      return { ok: true, evCapExceeded, lgCapExceeded };
    } catch (err) {
      return { ok: false, reason: String(err?.code || 'catchup_error') };
    } finally {
      drainingTail = false;
    }
  };

  let flushDeferredLocalEvents = () => {};
  const processLocalHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    const evId = Number(evt.id || 0);
    const lgId = Number(evt.log_id || 0);
    if (evtStreamKey && evId > 0 && evId <= lastEventId) return;
    if (evtStreamKey && lgId > 0 && lgId <= lastLogId) return;
    if (evId > 0) {
      rememberLocalId(localEventIds, evId);
      rememberLocalAutomationId(evId);
      advanceAutomationCursorContiguously();
      if (cursorsInitialized && evId > lastEventId + 1) {
        const catchRes = catchUpRemoteRowsBefore({ beforeEventId: evId });
        if (!catchRes?.ok) {
          lastEventId = Math.max(lastEventId, evId - 1);
          broadcastSse({
            type: 'sync.reset',
            reason: catchRes?.reason || 'catchup_failed',
            missed_before_id: evId,
            at: new Date().toISOString(),
          }, `e${lastEventId}-l${lastLogId}`);
        }
        flushDeferredLocalEvents({ maxEventId: evId - 1 });
      }
      if (cursorsInitialized || evId > lastEventId) {
        lastEventId = Math.max(lastEventId, evId);
      }
    }
    if (lgId > 0) {
      rememberLocalId(localLogIds, lgId);
      if (cursorsInitialized && lgId > lastLogId + 1) {
        const catchLogRes = catchUpRemoteRowsBefore({ beforeLogId: lgId });
        if (!catchLogRes?.ok) {
          lastLogId = Math.max(lastLogId, lgId - 1);
          broadcastSse({
            type: 'sync.reset',
            reason: catchLogRes?.reason || 'catchup_failed',
            missed_before_log_id: lgId,
            at: new Date().toISOString(),
          }, `e${lastEventId}-l${lastLogId}`);
        }
        flushDeferredLocalEvents({ maxEventId: evId > 0 ? evId - 1 : Infinity });
      }
      if (cursorsInitialized || lgId > lastLogId) {
        lastLogId = Math.max(lastLogId, lgId);
      }
    }
    const curEv = Math.max(lastEventId, evId);
    const curLog = Math.max(lastLogId, lgId);
    const sseId = (evId || lgId) ? `e${curEv}-l${curLog}` : null;
    broadcastSse(evt, sseId);
    if (!flushingDeferred && deferredLocalEvents.length > 0 && !drainingTail) {
      flushDeferredLocalEvents();
    }
  };

  flushDeferredLocalEvents = ({ maxEventId = Infinity } = {}) => {
    if (flushingDeferred || drainingTail || deferredLocalEvents.length === 0) return;
    flushingDeferred = true;
    try {
      while (!drainingTail && deferredLocalEvents.length > 0) {
        let nextIdx = -1;
        if (maxEventId === Infinity) {
          nextIdx = 0;
        } else {
          for (let i = 0; i < deferredLocalEvents.length; i += 1) {
            const candidateEvId = Number(deferredLocalEvents[i]?.id || 0);
            if (candidateEvId > 0 && candidateEvId <= maxEventId) {
              nextIdx = i;
              break;
            }
          }
        }
        if (nextIdx === -1) break;
        const [nextEvt] = deferredLocalEvents.splice(nextIdx, 1);
        processLocalHubEvent(nextEvt);
      }
    } finally {
      flushingDeferred = false;
    }
  };

  const startDbRelay = () => {
    if (dbTailTimer) return;
    let lastTickMs = 0;
    dbTailTimer = setInterval(() => {
      if (drainingTail) return;
      try {
        if (db.isOpen === false || db.isTransaction) return;
      } catch {
        return;
      }
      const nowMs = Date.now();
      // Poll rapidly (450ms) when live SSE clients are attached; otherwise poll every 2000ms for cross-process webhooks & event triggers
      const intervalMs = sseClients.size > 0 ? 450 : 2000;
      if (nowMs - lastTickMs < intervalMs) return;
      lastTickMs = nowMs;
      drainingTail = true;
      try {
        if (!cursorsInitialized) {
          lastEventId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
          lastLogId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
          cursorsInitialized = true;
          if (sharedStreamRelay && sharedStreamRelay.automationEvCursor === null) {
            sharedStreamRelay.automationEvCursor = lastEventId;
          }
          return;
        }
        const minEvCursor = (sharedStreamRelay && sharedStreamRelay.automationEvCursor !== null)
          ? Math.min(lastEventId, sharedStreamRelay.automationEvCursor)
          : lastEventId;
        const newEvents = db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 200').all(minEvCursor);
        for (const ev of newEvents) {
          deliverRemoteEventSseOnly(ev);
        }
        if (newEvents.length > 0) {
          publishRemoteBatchToHubBus(newEvents);
        }
        if (sseClients.size > 0) {
          const newLogs = db.prepare('SELECT * FROM task_logs WHERE id > ? ORDER BY id ASC LIMIT 200').all(lastLogId);
          for (const lg of newLogs) {
            lastLogId = Math.max(lastLogId, lg.id);
            if (localLogIds.delete(lg.id)) continue;
            broadcastSse({
              log_id: lg.id,
              type: 'task.log',
              task_id: lg.task_id,
              stream: lg.stream,
              text: lg.text,
              at: lg.created_at,
            }, `e${lastEventId}-l${lastLogId}`);
          }
        } else {
          const maxLog = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
          if (maxLog > lastLogId) lastLogId = maxLog;
        }
      } catch { /* best-effort */ } finally {
        drainingTail = false;
        flushDeferredLocalEvents();
      }
    }, 450);
    dbTailTimer.unref();
  };
  startDbRelay();

  const onHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) {
      return;
    }
    if (evt?.remote_replayed) {
      return;
    }
    const evId = Number(evt?.id || 0);
    if (evId > 0) rememberLocalAutomationId(evId);
    if (drainingTail) {
      deferredLocalEvents.push(evt);
      return;
    }
    processLocalHubEvent(evt);
  };
  hubBus.on('hub-event', onHubEvent);

  const waitForCommittedHttp = (req, res, respondFromCommitted) => {
    if (!db || db.isOpen === false) {
      if (!res.destroyed && !res.writableEnded) sendJson(res, 503, { error: 'Database closed' });
      return;
    }
    if (respondFromCommitted()) return;
    let settled = false;
    let unsub = () => {};
    let fbTimer = null;
    const cleanup = (abortErr = false) => {
      if (settled) return;
      settled = true;
      unsub();
      unsub = () => {};
      if (fbTimer) { clearInterval(fbTimer); fbTimer = null; }
      pendingEventWaiters.delete(waitEntry);
      if (abortErr && !res.destroyed && !res.writableEnded) {
        sendJson(res, 503, { error: 'Server shutting down' });
      }
    };
    const tryFinish = () => {
      if (settled || res.destroyed || res.writableEnded) {
        cleanup(false);
        return;
      }
      if (respondFromCommitted()) {
        cleanup(false);
      }
    };
    const waitEntry = { cleanup };
    pendingEventWaiters.add(waitEntry);
    req.on('close', () => cleanup(false));
    unsub = onDbTransactionSettled(db, tryFinish);
    fbTimer = setInterval(tryFinish, 50);
    fbTimer.unref();
  };

  let cachedMail = null;
  let cachedMailAt = 0;
  let mailInFlight = null;
  let cachedMcpSum = null;
  let cachedMcpSumAt = 0;
  let cachedToolkit = null;
  let cachedToolkitAt = 0;
  let cachedCassInFlight = null;
  let cachedDoctor = null;
  let cachedDoctorAt = 0;
  let doctorInFlight = null;
  let probeEpoch = 1;
  const TOOLKIT_TTL_MS = 30000;
  const DOCTOR_TTL_MS = 15000;

  const hasZstd = typeof zlib.zstdCompressSync === 'function';
  const compressZstd = (buf, level = 3) => {
    if (!hasZstd) return null;
    try {
      return zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
    } catch {
      return null;
    }
  };
  const compressBrotli = (buf, quality = 4) => {
    try {
      return brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } });
    } catch {
      return null;
    }
  };

  const getCachedToolkitStatus = (force = false) => {
    const now = Date.now();
    if (!force && cachedToolkit && (now - cachedToolkitAt) < TOOLKIT_TTL_MS) return cachedToolkit;
    cachedToolkit = getToolkitStatus();
    cachedToolkitAt = now;
    return cachedToolkit;
  };

  const refreshMailBackground = () => {
    if (mailInFlight) return mailInFlight;
    mailInFlight = probeMailHub()
      .catch(() => ({ ok: false }))
      .then((res) => {
        const prevSig = cachedMail ? JSON.stringify(cachedMail) : '';
        const nextSig = JSON.stringify(res);
        cachedMail = res;
        cachedMailAt = Date.now();
        if (prevSig !== nextSig) probeEpoch += 1;
        return res;
      })
      .finally(() => { mailInFlight = null; });
    return mailInFlight;
  };

  const getCachedMail = async (force = false, { swr = false } = {}) => {
    const now = Date.now();
    const fresh = cachedMail && (now - cachedMailAt) < PROBE_MIN_INTERVAL_MS;
    if (!force && fresh) return cachedMail;
    if (!force && swr) {
      refreshMailBackground();
      return cachedMail || { ok: false, pending: true };
    }
    return refreshMailBackground();
  };

  const getCachedMcpSummary = (force = false) => {
    const now = Date.now();
    if (!force && cachedMcpSum && (now - cachedMcpSumAt) < PROBE_MIN_INTERVAL_MS) return cachedMcpSum;
    cachedMcpSum = getMcpHubSummary(db, { clientSpecs: dispatchDeps.mcpClientSpecs });
    cachedMcpSumAt = now;
    return cachedMcpSum;
  };

  const refreshCassBackground = () => {
    if (cachedCassInFlight) return cachedCassInFlight;
    cachedCassInFlight = getCassStats()
      .catch(() => null)
      .then((res) => {
        const prevSig = cachedCassStats ? JSON.stringify(cachedCassStats) : '';
        const nextSig = res ? JSON.stringify(res) : '';
        cachedCassStats = res;
        cachedCassAt = Date.now();
        if (prevSig !== nextSig) probeEpoch += 1;
        return res;
      })
      .finally(() => { cachedCassInFlight = null; });
    return cachedCassInFlight;
  };

  const getCachedCass = async (force = false, { swr = false } = {}) => {
    const now = Date.now();
    const fresh = cachedCassStats && (now - cachedCassAt) < CASS_STATS_TTL_MS;
    if (!force && fresh) return cachedCassStats;
    if (!force && swr) {
      refreshCassBackground();
      return cachedCassStats || null;
    }
    return refreshCassBackground();
  };

  const refreshDoctorBackground = ({ force = false } = {}) => {
    if (isShuttingDown || !db || db.isOpen === false) return Promise.resolve(cachedDoctor || null);
    if (doctorInFlight && !force) return doctorInFlight;
    const p = runSystemDoctor(db, { force })
      .then((res) => {
        if (isShuttingDown || !res) return cachedDoctor || null;
        cachedDoctor = res;
        cachedDoctorAt = Date.now();
        return res;
      })
      .finally(() => { if (doctorInFlight === p) doctorInFlight = null; });
    doctorInFlight = p;
    return p;
  };

  const getCachedDoctor = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && cachedDoctor && (now - cachedDoctorAt) < DOCTOR_TTL_MS) return cachedDoctor;
    if (!force && cachedDoctor) {
      refreshDoctorBackground().catch(() => {});
      return cachedDoctor;
    }
    return refreshDoctorBackground({ force });
  };

  // Pre-warm slow external probes asynchronously off the HTTP request critical path
  if (process.env.NODE_ENV !== 'test') {
    refreshMailBackground().catch(() => {});
    refreshCassBackground().catch(() => {});
    refreshDoctorBackground().catch(() => {});
  }

  const baseHeaders = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  };

  const parseAcceptEncoding = (headerVal) => {
    const raw = String(headerVal || '').trim().toLowerCase();
    const weights = new Map();
    if (!raw) return weights;
    for (const part of raw.split(',')) {
      const segs = part.trim().split(';').map((s) => s.trim()).filter(Boolean);
      if (segs.length === 0) continue;
      const name = segs[0];
      let q = 1;
      for (let i = 1; i < segs.length; i += 1) {
        const m = /^q\s*=\s*([0-9.]+)$/.exec(segs[i]);
        if (m) {
          const parsed = Number(m[1]);
          q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
        }
      }
      weights.set(name, q);
    }
    return weights;
  };

  const pickBestEncodingName = (headerVal, available) => {
    const weights = parseAcceptEncoding(headerVal);
    if (weights.size === 0) return null;
    let bestName = null;
    let bestQ = 0;
    for (const enc of available) {
      const q = weights.has(enc) ? weights.get(enc) : (weights.has('*') ? weights.get('*') : 0);
      if (q > bestQ) {
        bestQ = q;
        bestName = enc;
      }
    }
    return bestQ > 0 ? bestName : null;
  };

  const normalizeWeakEtag = (tag) => String(tag || '').trim().replace(/^W\//i, '');
  const matchesIfNoneMatch = (headerVal, etag) => {
    const raw = String(headerVal || '').trim();
    if (!raw || !etag) return false;
    if (raw === '*') return true;
    const target = normalizeWeakEtag(etag);
    const tokens = raw.match(/(?:W\/)?"(?:[^"\\]|\\.)*"/g);
    if (!tokens) return normalizeWeakEtag(raw) === target;
    return tokens.some((tok) => normalizeWeakEtag(tok) === target);
  };

  const pickNegotiatedPayload = (req, rawBuf, prebuilt = null) => {
    const ae = req?.headers?.['accept-encoding'];
    if (rawBuf.length < 1024 || !ae) return { buf: rawBuf, encoding: null };
    const available = hasZstd ? ['zstd', 'br', 'gzip'] : ['br', 'gzip'];
    const best = pickBestEncodingName(ae, available);
    if (best === 'zstd') {
      const z = prebuilt ? (prebuilt.zstd ??= compressZstd(rawBuf, 3)) : compressZstd(rawBuf, 3);
      if (z && z.length < rawBuf.length) return { buf: z, encoding: 'zstd' };
    } else if (best === 'br') {
      const b = prebuilt ? (prebuilt.br ??= compressBrotli(rawBuf, 4)) : compressBrotli(rawBuf, 4);
      if (b && b.length < rawBuf.length) return { buf: b, encoding: 'br' };
    } else if (best === 'gzip') {
      const g = prebuilt ? (prebuilt.gzip ??= gzipSync(rawBuf, { level: 6 })) : gzipSync(rawBuf, { level: 6 });
      if (g && g.length < rawBuf.length) return { buf: g, encoding: 'gzip' };
    }
    return { buf: rawBuf, encoding: null };
  };

  const sendJson = (res, status, obj, { compact = true, etag = null, cacheControl = null } = {}) => {
    const req = res.__req;
    const pretty = req?.url?.includes('pretty=1') && compact !== 'force';
    const rawStr = pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj);
    const rawBuf = Buffer.from(rawStr, 'utf8');
    const isGet200 = req && req.method === 'GET' && status === 200;
    const computedEtag = etag || (isGet200 && rawBuf.length >= 256
      ? `W/"${createHash('sha256').update(rawBuf).digest('hex').slice(0, 16)}"`
      : null);
    if (isGet200 && computedEtag && matchesIfNoneMatch(req.headers['if-none-match'], computedEtag)) {
      res.writeHead(304, {
        ...baseHeaders,
        ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
        ETag: computedEtag,
        Vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }
    const { buf, encoding } = pickNegotiatedPayload(req, rawBuf);
    res.writeHead(status, {
      ...baseHeaders,
      ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      ...(computedEtag ? { ETag: computedEtag, Vary: 'Accept-Encoding' } : {}),
      ...(encoding ? { 'Content-Encoding': encoding, Vary: 'Accept-Encoding' } : {}),
    });
    res.end(buf);
  };

  const sendSnapshotEntry = (req, res, entry) => {
    if (matchesIfNoneMatch(req?.headers?.['if-none-match'], entry.etag)) {
      res.writeHead(304, {
        ...baseHeaders,
        ETag: entry.etag,
        Vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }
    const { buf, encoding } = pickNegotiatedPayload(req, entry.raw, entry);
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      ETag: entry.etag,
      Vary: 'Accept-Encoding',
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
    });
    res.end(buf);
  };

  const staticAssetCache = new Map();
  const isImmutableHashedAsset = (name) => /^v4-assets\/.+-[A-Za-z0-9_-]{8}\.(js|css|woff2|svg|wasm)$/.test(String(name || ''));

  const readOptionalSidecar = async (filePath, sourceMtimeMs) => {
    try {
      const st = await fs.stat(filePath);
      if (Number.isFinite(sourceMtimeMs) && st.mtimeMs < sourceMtimeMs) return null;
      return await fs.readFile(filePath);
    } catch {
      return null;
    }
  };

  const sendStaticAsset = async (req, res, assetRef, isHead = false) => {
    const asset = typeof assetRef === 'string'
      ? { name: assetRef, filePath: path.resolve(PUBLIC_DIR, assetRef), contentType: STATIC_ASSETS.get(assetRef) }
      : assetRef;
    if (!asset || !asset.contentType) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const immutable = isImmutableHashedAsset(asset.name);
    let cached = staticAssetCache.get(asset.filePath);
    try {
      if (!cached || !immutable) {
        const st = await fs.stat(asset.filePath);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          const raw = await fs.readFile(asset.filePath);
          const etag = `W/"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
          const [diskZst, diskBr, diskGz] = raw.length >= 1024
            ? await Promise.all([
              readOptionalSidecar(`${asset.filePath}.zst`, st.mtimeMs),
              readOptionalSidecar(`${asset.filePath}.br`, st.mtimeMs),
              readOptionalSidecar(`${asset.filePath}.gz`, st.mtimeMs),
            ])
            : [null, null, null];
          const gzip = diskGz || (raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : null);
          const br = diskBr || (raw.length >= 1024 ? compressBrotli(raw, 4) : null);
          const zstd = diskZst || null;
          cached = { mtimeMs: st.mtimeMs, size: st.size, raw, zstd, br, gzip, etag };
          staticAssetCache.set(asset.filePath, cached);
        }
      }
    } catch (err) {
      sendJson(res, 500, { error: `Failed to read static asset ${asset.name}: ${err.code || err.message}` });
      return;
    }
    const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (matchesIfNoneMatch(req.headers['if-none-match'], cached.etag)) {
      res.writeHead(304, {
        ...baseHeaders,
        'Cache-Control': cacheControl,
        ETag: cached.etag,
        Vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }
    const avail = [];
    if (cached.zstd) avail.push('zstd');
    if (cached.br) avail.push('br');
    if (cached.gzip) avail.push('gzip');
    const bestEnc = pickBestEncodingName(req.headers['accept-encoding'], avail);
    let payload = cached.raw;
    let enc = null;
    if (bestEnc === 'zstd' && cached.zstd) {
      payload = cached.zstd; enc = 'zstd';
    } else if (bestEnc === 'br' && cached.br) {
      payload = cached.br; enc = 'br';
    } else if (bestEnc === 'gzip' && cached.gzip) {
      payload = cached.gzip; enc = 'gzip';
    }
    res.writeHead(200, {
      ...baseHeaders,
      'Cache-Control': cacheControl,
      'Content-Type': asset.contentType,
      'Content-Length': payload.length,
      ETag: cached.etag,
      Vary: 'Accept-Encoding',
      ...(enc ? { 'Content-Encoding': enc } : {}),
    });
    res.end(isHead ? undefined : payload);
  };

  const isAllowedHost = (hostHeader, actualPort) => {
    if (!hostHeader) return false;
    const h = String(hostHeader).toLowerCase();
    return h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}` || h === `[::1]:${actualPort}`;
  };

  const isAllowedBrowserOrigin = (req, actualPort) => {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
    const origin = req.headers.origin;
    if (origin) {
      const okOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://[::1]:${actualPort}`]);
      if (!okOrigins.has(String(origin).toLowerCase())) return false;
    }
    return true;
  };

  const isAllowedPostOrigin = (req, actualPort) => {
    if (!isAllowedBrowserOrigin(req, actualPort)) return false;
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) return false;
    if (req.headers['x-collabhub-csrf'] !== '1') return false;
    return true;
  };

  const overviewSnapCache = new Map();
  const slimTaskForOverview = (t) => {
    const promptStr = typeof t.prompt === 'string' ? t.prompt : '';
    const resultStr = typeof t.result_text === 'string' ? t.result_text : '';
    return {
      ...t,
      prompt: promptStr.length > 240 ? `${promptStr.slice(0, 240)}...` : promptStr,
      result_text: resultStr.length > 320 ? `${resultStr.slice(0, 320)}...` : resultStr,
      evidence: null,
      evidence_json: undefined,
      meta_json: undefined,
      truncated: promptStr.length > 240 || resultStr.length > 320,
    };
  };

  const writeMaterializedStatusline = () => {
    if (isShuttingDown || !db || db.isOpen === false) return;
    if (db.__collabHubCanonicalPath !== canonicalFilePath(DB_PATH)) return;
    let tmp = null;
    try {
      const members = getMemberStatuses(db);
      const ready = members.filter((m) => ['online', 'idle'].includes(m.state)).length;
      const activeTasks = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM tasks WHERE state IN ('running', 'dispatching', 'dispatched')").get()?.c || 0);
      const pendingApprovals = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending'").get()?.c || 0);
      const line = `CollabHub v${APP_VERSION} | fleet ${ready}/${members.length} | active ${activeTasks} | approvals ${pendingApprovals}`;
      if (fsSync.existsSync(DATA_DIR)) {
        const dst = path.join(DATA_DIR, 'statusline.txt');
        tmp = `${dst}.tmp.${process.pid}`;
        fsSync.writeFileSync(tmp, `${line}\n`, 'utf8');
        fsSync.renameSync(tmp, dst);
        tmp = null;
      }
    } catch {
      if (tmp) {
        try { fsSync.unlinkSync(tmp); } catch {}
      }
    }
  };

  const maintenanceSweepTimer = setInterval(() => {
    try { checkExpiredCooldowns(db); } catch {}
    try { expireStaleApprovals(db); } catch {}
    writeMaterializedStatusline();
  }, 30000);
  maintenanceSweepTimer.unref?.();
  writeMaterializedStatusline();

  const server = http.createServer(async (req, res) => {
    res.__req = req;
    try {
      const addr = server.address();
      const actualPort = (addr && typeof addr === 'object') ? addr.port : port;

      if (!isAllowedHost(req.headers.host, actualPort)) {
        sendJson(res, 421, { error: 'Misdirected Request: invalid Host header' });
        return;
      }

      const url = new URL(req.url || '/', `http://${host}:${actualPort}`);

      if (url.pathname === '/mcp') {
        if (await handleStreamableMcpHttp(req, res, url, db, { actualPort, readBoundedJson, baseHeaders, sendJson })) return;
      }

      if (url.pathname.startsWith('/api/') && !isAllowedBrowserOrigin(req, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin API or SSE access blocked' });
        return;
      }

      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '') && !isAllowedPostOrigin(req, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin or missing CSRF/JSON headers' });
        return;
      }

      // v7 routes initialize their prospective configuration, so a broken pack can still be disabled.
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/v7/') && url.pathname !== '/api/health') {
        ensureKernelPacksInitialized({ db });
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/') {
        const v4Entry = path.join(PUBLIC_DIST_DIR, 'index.html');
        if (url.searchParams.get('legacy') !== '1' && fsSync.existsSync(v4Entry)) {
          await sendStaticAsset(req, res, { name: 'dist/index.html', filePath: v4Entry, contentType: 'text/html; charset=utf-8' }, req.method === 'HEAD');
          return;
        }
        await sendStaticAsset(req, res, 'index.html', req.method === 'HEAD');
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/llms.txt') {
        await sendStaticAsset(req, res, 'llms.txt', req.method === 'HEAD');
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/manifest.webmanifest') {
        await sendStaticAsset(req, res, 'manifest.webmanifest', req.method === 'HEAD');
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/.well-known/agent-card.json' || url.pathname === '/.well-known/agent.json')) {
        const card = buildA2AAgentCard(db, { baseUrl: `http://${host}:${actualPort}` });
        const body = Buffer.from(JSON.stringify(card, null, 2), 'utf8');
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/assets/')) {
        await sendStaticAsset(req, res, resolveStaticAsset(url.pathname), req.method === 'HEAD');
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname.startsWith('/v4-assets/') || url.pathname.startsWith('/excalidraw-assets/'))) {
        await sendStaticAsset(req, res, resolveV4DistAsset(url.pathname), req.method === 'HEAD');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events/stream') {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 503, { error: 'Too many SSE subscribers' });
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
        try { res.write('retry: 3000\n\n'); } catch {}
        const hb = setInterval(() => { try { res.write(': keepalive\n\n'); } catch {} }, 10000);
        hb.unref();
        const lastHdr = String(req.headers['last-event-id'] || '').trim();
        const memSnapAtAccept = db.isTransaction ? getCommittedMemorySnapshot(db) : null;
        const acceptEvTip = memSnapAtAccept ? Number(memSnapAtAccept.eventTip || 0) : null;
        const acceptLogTip = memSnapAtAccept ? Number(memSnapAtAccept.logTip || 0) : null;
        let deferredOnTx = false;

        let attached = false;
        let unsubTx = () => {};
        let fallbackTimer = null;
        const cleanupWaiters = () => {
          unsubTx();
          unsubTx = () => {};
          if (fallbackTimer) {
            clearInterval(fallbackTimer);
            fallbackTimer = null;
          }
        };
        const clientMeta = { hb, ready: false, cleanupWaiters };
        sseClients.set(res, clientMeta);

        const attachWithCommittedSnapshot = () => {
          if (attached || res.destroyed || res.writableEnded || !sseClients.has(res)) {
            cleanupWaiters();
            return true;
          }
          const handle = openCommittedReadDb(db);
          if (!handle) {
            deferredOnTx = true;
            return false;
          }
          attached = true;
          cleanupWaiters();
          try {
            const rdb = handle.reader;
            // Snapshot committed DB tip so paginated catch-up & live handoff never leak uncommitted rows!
            const tipEventId = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
            const tipLogId = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
            let sinceEv = null;
            let sinceLog = null;
            const dualMatch = /^e(\d+)-l(\d+)$/.exec(lastHdr);
            const singleMatch = /^(ev|log)-(\d+)$/.exec(lastHdr);
            if (dualMatch) {
              sinceEv = Number(dualMatch[1]);
              sinceLog = Number(dualMatch[2]);
            } else if (singleMatch) {
              if (singleMatch[1] === 'ev') {
                sinceEv = Number(singleMatch[2]);
                const evAnchor = rdb.prepare('SELECT created_at FROM events WHERE id = ?').get(sinceEv);
                if (evAnchor?.created_at) {
                  sinceLog = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs WHERE created_at < ?').get(evAnchor.created_at)?.m || 0);
                } else {
                  sinceLog = tipLogId;
                }
              } else {
                sinceLog = Number(singleMatch[2]);
                sinceEv = tipEventId;
              }
            }
            if (sinceEv === null && sinceLog === null && deferredOnTx) {
              sinceEv = acceptEvTip !== null ? acceptEvTip : tipEventId;
              sinceLog = acceptLogTip !== null ? acceptLogTip : tipLogId;
            }
            if (sinceEv !== null || sinceLog !== null) {
              const MAX_REPLAY_ROWS = 2000;
              let replayed = 0;
              let curEv = sinceEv ?? tipEventId;
              let curLog = sinceLog ?? tipLogId;
              try {
                while (curEv < tipEventId && replayed < MAX_REPLAY_ROWS) {
                  const chunk = rdb.prepare('SELECT * FROM events WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT 100').all(curEv, tipEventId);
                  if (!chunk.length) break;
                  for (const ev of chunk) {
                    curEv = ev.id;
                    replayed += 1;
                    let payload = null;
                    try { payload = ev.payload_json ? JSON.parse(ev.payload_json) : null; } catch {}
                    res.write(`id: e${curEv}-l${curLog}\ndata: ${JSON.stringify({ id: ev.id, type: ev.event_type, task_id: ev.task_id, actor: ev.actor, payload, created_at: ev.created_at, at: ev.created_at })}\n\n`);
                  }
                }
                while (curLog < tipLogId && replayed < MAX_REPLAY_ROWS) {
                  const chunk = rdb.prepare('SELECT * FROM task_logs WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT 100').all(curLog, tipLogId);
                  if (!chunk.length) break;
                  for (const lg of chunk) {
                    curLog = lg.id;
                    replayed += 1;
                    res.write(`id: e${curEv}-l${curLog}\ndata: ${JSON.stringify({ log_id: lg.id, type: 'task.log', task_id: lg.task_id, stream: lg.stream, text: lg.text, at: lg.created_at })}\n\n`);
                  }
                }
                if (curEv < tipEventId || curLog < tipLogId) {
                  res.write(`id: e${tipEventId}-l${tipLogId}\ndata: ${JSON.stringify({ type: 'sync.reset', reason: 'replay_cap_exceeded', at: new Date().toISOString() })}\n\n`);
                }
              } catch { /* best-effort replay */ }
            }
            // Align tail cursor to exact committed tip snapshot when first subscriber becomes ready after idle
            const hasReadyClients = [...sseClients.values()].some((m) => m.ready);
            if (!hasReadyClients) {
              lastEventId = Math.max(lastEventId, tipEventId);
              lastLogId = Math.max(lastLogId, tipLogId);
              cursorsInitialized = true;
            }
            clientMeta.ready = true;
            res.write(`id: e${tipEventId}-l${tipLogId}\ndata: ${JSON.stringify({ type: 'hello', cursor: `e${tipEventId}-l${tipLogId}`, event_tip: tipEventId, log_tip: tipLogId, at: new Date().toISOString() })}\n\n`);
            startDbRelay();
          } finally {
            handle.close();
          }
          return true;
        };

        req.on('close', () => {
          cleanupWaiters();
          clearInterval(hb);
          sseClients.delete(res);
        });
        if (!attachWithCommittedSnapshot()) {
          unsubTx = onDbTransactionSettled(db, attachWithCommittedSnapshot);
          fallbackTimer = setInterval(attachWithCommittedSnapshot, 50);
          fallbackTimer.unref();
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const lim = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 60));
        const respondFromCommitted = () => {
          const handle = openCommittedReadDb(db);
          if (handle) {
            try {
              const events = handle.reader.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(lim);
              sendJson(res, 200, { count: events.length, events });
            } finally {
              handle.close();
            }
            return true;
          }
          const memSnap = getCommittedMemorySnapshot(db);
          if (memSnap) {
            const events = Array.isArray(memSnap.recentEvents) ? memSnap.recentEvents.slice(0, lim) : [];
            sendJson(res, 200, { count: events.length, events });
            return true;
          }
          return false;
        };
        waitForCommittedHttp(req, res, respondFromCommitted);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/workspaces') {
        sendJson(res, 200, { projects: listWorkspaceProjects(dispatchDeps.workspaceRoot) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/recipes') {
        sendJson(res, 200, { recipes: listRecipes(db) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/recipes/save') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, { recipe: saveRecipe(db, { recipeId: parsed.recipe_id, title: parsed.title, role: parsed.role, tags: parsed.tags, prompt: parsed.prompt }) });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/recipes/delete') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, deleteRecipe(db, parsed.recipe_id));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/doctor') {
        const forceFresh = url.searchParams.get('fresh') === '1';
        sendJson(res, 200, await getCachedDoctor({ force: forceFresh }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/system/self-check') {
        sendJson(res, 200, diagnoseSystem(db, { worktreeDir: dispatchDeps.worktreeRoot }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/system/self-heal') {
        const parsed = await readBoundedJson(req);
        try {
          if (parsed.apply !== undefined && typeof parsed.apply !== 'boolean') {
            sendJson(res, 400, { error: 'apply must be a strict boolean (true or false)' });
            return;
          }
          sendJson(res, 200, applySelfHeal(db, {
            apply: parsed.apply === true,
            recordLessons: parsed.record_lessons !== false,
            worktreeDir: dispatchDeps.worktreeRoot,
            memoryDir: dispatchDeps.memoryDir,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/lessons') {
        const member = url.searchParams.get('member') || null;
        const activeOnly = url.searchParams.get('active') === '1';
        sendJson(res, 200, { lessons: listIncidentLessons(db, { member, activeOnly }) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/lessons/save') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            lesson: saveIncidentLesson(db, {
              project: parsed.project || '*',
              member: parsed.member || '*',
              role: parsed.role || '*',
              errorCode: parsed.error_code || '',
              pattern: parsed.pattern,
              guardrail: parsed.guardrail,
              active: parsed.active !== false,
              autoLearned: false,
            }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/lessons/toggle') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, { lesson: toggleIncidentLesson(db, parsed.id, Boolean(parsed.active)) });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/system/backup') {
        await readBoundedJson(req);
        try {
          sendJson(res, 200, createHotBackup(db, dispatchDeps.backupDir ? { backupDir: dispatchDeps.backupDir } : {}));
        } catch (err) { sendJson(res, 500, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        const forceProbe = url.searchParams.get('probe') === '1';
        const mail = await getCachedMail(forceProbe, { swr: !forceProbe });
        sendJson(res, 200, { ok: true, version: APP_VERSION, pid: process.pid, uptime_s: Math.round(process.uptime()), db_path: DB_PATH, mail_hub: mail, toolkit: getToolkitStatus() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/overview' && url.searchParams.get('demo') === '1') {
        // Read-only demo: answered before (and without) the real overview pipeline.
        // No DB query, no mail probe, no cass, no filesystem access.
        sendJson(res, 200, buildDemoOverview());
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/cockpit' || url.pathname === '/chat-strip')) {
        const html = url.pathname === '/chat-strip' ? buildChatStripAppHtml() : buildCockpitAppHtml();
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
          'Content-Type': 'text/html; charset=utf-8',
        });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/statusline') {
        const members = getMemberStatuses(db);
        const tasks = db.prepare('SELECT state FROM tasks ORDER BY updated_at DESC LIMIT 200').all();
        const mq = listMergeQueue(db);
        const si = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot });
        const mcpCount = Number(db.prepare('SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1').get()?.c || 0);
        const mailAge = Date.now() - cachedMailAt;
        const mailFresh = Boolean(cachedMail && mailAge < PROBE_MIN_INTERVAL_MS * 4);
        if (!mailFresh) getCachedMail().catch(() => {});
        sendJson(res, 200, {
          v: APP_VERSION,
          at: new Date().toISOString(),
          agents_ready: members.filter((m) => ['online', 'idle'].includes(m.state)).length,
          agents_total: members.length,
          fleet: members.map((m) => ({ id: m.member, s: m.state })),
          tasks_active: tasks.filter((t) => ['running', 'dispatching', 'dispatched'].includes(t.state)).length,
          tasks_failed: tasks.filter((t) => ['failed', 'stalled', 'uncertain'].includes(t.state)).length,
          merge_ready: mq.filter((q) => q.status === 'ready').length,
          merge_conflict: mq.filter((q) => q.status === 'conflict').length,
          mcp_registered: mcpCount,
          health: si.health_score,
          mail_ok: mailFresh ? Boolean(cachedMail.ok) : null,
        }, { compact: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/glance') {
        if (url.searchParams.get('demo') === '1') {
          sendJson(res, 200, buildDemoOverview().glance);
          return;
        }
        checkExpiredCooldowns(db);
        sendJson(res, 200, buildGlanceState(db));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') {
        const wantFull = url.searchParams.get('full') === '1';
        const snapKey = `${getDbSnapshotKey(db)}|${probeEpoch}|${wantFull ? 'full' : 'slim'}`;
        const cachedSnap = overviewSnapCache.get(snapKey);
        if (cachedSnap && (Date.now() - cachedSnap.at) < 15000) {
          // Trigger non-blocking SWR background refresh if probes aged past TTL
          getCachedMail(false, { swr: true }).catch(() => {});
          getCachedCass(false, { swr: true }).catch(() => {});
          sendSnapshotEntry(req, res, cachedSnap);
          return;
        }
        const [mail, cassStats] = await Promise.all([
          getCachedMail(false, { swr: true }),
          getCachedCass(false, { swr: true }),
        ]);
        const members = getMemberStatuses(db);
        const rawTasks = getPreparedStmt(db, 'SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 100').all().map(parseTaskRow);
        const tasks = wantFull ? rawTasks : rawTasks.map(slimTaskForOverview);
        const batches = buildBatchSummaries(rawTasks);
        const worktrees = listWorktrees(db);
        const notes = listMemoryNotes(db, { limit: 12 });
        const notesCount = Number(getPreparedStmt(db, 'SELECT COUNT(*) AS c FROM memory_notes').get()?.c || notes.length);
        const metrics = buildMetrics(members, rawTasks, worktrees, notesCount, cassStats);
        const telemetry = computeAgentTelemetry(db, { days: 30 });
        const selfImprove = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot });
        const evolution = getEvolutionSummary(db);
        const mcpHubSummary = getCachedMcpSummary();
        const mergeQueue = listMergeQueue(db);
        const openComments = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM worktree_comments WHERE status = 'open'").get()?.c || 0);
        const liveUsage = getLiveAgentUsage(db, { includeLocalScan: true });
        const dualGraph = computeAssetCoverage(db);
        const approvalSummary = listApprovalRequests(db, { limit: 10, skipExpire: true }).counts;
        const stuckLoops = detectStuckPatterns(db);
        const glance = buildGlanceState(db);
        const payloadObj = {
          generated_at: new Date().toISOString(),
          mail_hub: mail,
          toolkit: getCachedToolkitStatus(),
          metrics,
          telemetry,
          live_usage: liveUsage,
          dual_graph: {
            total_assets: dualGraph.total_assets,
            in_scope_assets: dualGraph.in_scope_assets,
            covered_assets: dualGraph.covered_assets,
            in_progress_assets: dualGraph.in_progress_assets,
            flagged_assets: dualGraph.flagged_assets,
            unexplored_assets: dualGraph.unexplored_assets,
            coverage_pct: dualGraph.coverage_pct,
          },
          approvals: approvalSummary,
          stuck_loops: {
            stuck: stuckLoops.stuck,
            count: stuckLoops.count,
            critical_count: stuckLoops.critical_count,
            high_count: stuckLoops.high_count,
          },
          glance,
          self_improve: selfImprove,
          evolution,
          mcp_hub_summary: mcpHubSummary,
          merge_queue: mergeQueue,
          worktree_comments_open: openComments,
          members,
          batches,
          tasks,
          worktrees,
          notes,
        };
        const rawBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
        const entry = {
          at: Date.now(),
          raw: rawBuf,
          etag: `W/"${createHash('sha256').update(rawBuf).digest('hex').slice(0, 16)}"`,
          zstd: null,
          br: null,
          gzip: null,
        };
        if (overviewSnapCache.size >= 8) overviewSnapCache.clear();
        overviewSnapCache.set(snapKey, entry);
        sendSnapshotEntry(req, res, entry);
        return;
      }
      // ---- Pillar 1: All-Agent MCP Hub & Meta-MCP Lazy Tool Proxy ----
      if (req.method === 'GET' && url.pathname === '/api/mcp-hub') {
        sendJson(res, 200, buildMcpHubSnapshot(db, { clientSpecs: dispatchDeps.mcpClientSpecs }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/register') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, { server: registerMcpServer(db, parsed, { source: 'registered' }) });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/remove') {
        const parsed = await readBoundedJson(req);
        try { sendJson(res, 200, removeMcpServer(db, parsed.id || parsed.server_id)); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/import') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, importDiscoveredMcpServers(db, {
            clientId: parsed.client_id || null,
            clientSpecs: dispatchDeps.mcpClientSpecs,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/probe') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await probeMcpServer(db, parsed.id || parsed.server_id, {
            clientSpecs: dispatchDeps.mcpClientSpecs,
            timeoutMs: Math.max(2000, Math.min(20000, Number(parsed.timeout_ms) || 8000)),
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/mcp-hub/snippet') {
        const clientId = url.searchParams.get('client_id') || 'antigravity';
        const rawIds = url.searchParams.get('server_ids') || '';
        const serverIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
        sendJson(res, 200, generateClientSnippet(db, { clientId, serverIds, clientSpecs: dispatchDeps.mcpClientSpecs }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/sync') {
        const parsed = await readBoundedJson(req);
        try {
          if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
            sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
            return;
          }
          sendJson(res, 200, syncMcpToClient(db, {
            clientId: parsed.client_id,
            serverIds: Array.isArray(parsed.server_ids) ? parsed.server_ids : null,
            confirmed: parsed.confirmed === true,
            clientSpecs: dispatchDeps.mcpClientSpecs,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/mcp-hub/tools') {
        const query = url.searchParams.get('q') || '';
        const serverId = url.searchParams.get('server_id') || null;
        const searchIn = url.searchParams.get('search_in') || 'both';
        const limit = Number(url.searchParams.get('limit')) || 40;
        sendJson(res, 200, findMcpTools(db, { query, serverId, searchIn, limit }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/mcp-hub/call') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await callMcpServerTool(db, {
            serverId: parsed.server_id,
            toolName: parsed.tool_name,
            toolArgs: parsed.arguments || parsed.tool_args || {},
            clientSpecs: dispatchDeps.mcpClientSpecs,
            timeoutMs: Number(parsed.timeout_ms) || 15000,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      // ---- Pillar 2: Cross-Agent Skills & Rules Sync Hub ----
      if (req.method === 'GET' && url.pathname === '/api/skills-hub') {
        const projectDir = url.searchParams.get('project_dir') || dispatchDeps.workspaceRoot;
        sendJson(res, 200, buildSkillsRulesSnapshot({
          projectDir,
          skillAdapters: dispatchDeps.skillAdapters,
          workspaceRoot: dispatchDeps.workspaceRoot,
        }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/skills/guides') {
        const query = url.searchParams.get('q') || '';
        const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') || 8)));
        sendJson(res, 200, recommendSkillsAndGuides({ query, limit }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/skills-hub/sync-skill') {
        const parsed = await readBoundedJson(req);
        try {
          if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
            sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
            return;
          }
          sendJson(res, 200, syncSkillAcrossClients(db, {
            skillName: parsed.skill_name,
            sourceClient: parsed.source_client,
            targetClients: Array.isArray(parsed.target_clients) ? parsed.target_clients : [],
            confirmed: parsed.confirmed === true,
            skillAdapters: dispatchDeps.skillAdapters,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/skills-hub/sync-rule') {
        const parsed = await readBoundedJson(req);
        try {
          if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
            sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
            return;
          }
          sendJson(res, 200, syncRuleAcrossTargets(db, {
            projectDir: parsed.project_dir || dispatchDeps.workspaceRoot,
            sourceRuleId: parsed.source_rule_id || 'agents-md',
            targetRuleIds: Array.isArray(parsed.target_rule_ids) ? parsed.target_rule_ids : [],
            confirmed: parsed.confirmed === true,
            workspaceRoot: dispatchDeps.workspaceRoot,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      // ---- Pillar 3: Worktree Inline Diff Comments + Serialized Merge Queue ----
      if (req.method === 'GET' && url.pathname === '/api/worktrees/comments') {
        const taskId = url.searchParams.get('task_id') || null;
        try { sendJson(res, 200, { comments: listWorktreeComments(db, taskId) }); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/comments/add') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            comment: addWorktreeComment(db, {
              taskId: parsed.task_id,
              filePath: parsed.file_path,
              lineNo: parsed.line_no ?? null,
              side: parsed.side || 'new',
              author: parsed.author || 'reviewer',
              body: parsed.body,
            }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/comments/resolve') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            comment: resolveWorktreeComment(db, { commentId: parsed.comment_id, status: parsed.status || 'resolved' }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/rework') {
        const parsed = await readBoundedJson(req);
        try {
          const result = await dispatchWorktreeRework(db, {
            taskId: parsed.task_id,
            member: parsed.member || null,
            extraNote: parsed.extra_note || '',
            asyncRun: parsed.async !== false,
          }, dispatchDeps);
          sendJson(res, 202, result);
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/merge-queue') {
        sendJson(res, 200, { queue: listMergeQueue(db) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/merge-queue/enqueue') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            item: enqueueMergeQueue(db, {
              taskId: parsed.task_id,
              priority: parsed.priority ?? 100,
              verifyPreset: parsed.verify_preset || 'auto',
            }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/merge-queue/remove') {
        const parsed = await readBoundedJson(req);
        try { sendJson(res, 200, removeMergeQueueItem(db, { taskId: parsed.task_id })); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/merge-queue/validate') {
        await readBoundedJson(req);
        try { sendJson(res, 200, validateMergeQueue(db)); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/merge-queue/process') {
        const parsed = await readBoundedJson(req);
        try {
          if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
            sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
            return;
          }
          sendJson(res, 200, processMergeQueue(db, {
            confirmed: parsed.confirmed === true,
            requireVerified: Boolean(parsed.require_verified),
            cleanup: parsed.cleanup !== false,
            stopOnFailure: parsed.stop_on_failure !== false,
            approvalIds: parsed.approval_ids || null,
          }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/agents/discover') {
        const now = Date.now();
        const force = url.searchParams.get('force') === '1';
        if (!force && cachedDiscover && (now - cachedDiscoverAt) < DISCOVER_TTL_MS) {
          sendJson(res, 200, { ...cachedDiscover, cached: true });
          return;
        }
        if (!discoverInFlight) {
          discoverInFlight = discoverLocalAgents(db, dispatchDeps)
            .then((data) => { cachedDiscover = data; cachedDiscoverAt = Date.now(); return data; })
            .finally(() => { discoverInFlight = null; });
        }
        sendJson(res, 200, await discoverInFlight);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agents/test') {
        const parsed = await readBoundedJson(req);
        try {
          const ag = getAgent(db, parsed.agent_id);
          if (!ag) { sendJson(res, 404, { error: 'Agent not found' }); return; }
          const resProbe = await probeCustomAgent(ag);
          if (resProbe) upsertMemberStatus(db, resProbe);
          sendJson(res, 200, { result: resProbe });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/batches/') && url.pathname.endsWith('/report')) {
        const rawBatch = decodeURIComponent(url.pathname.slice('/api/batches/'.length, -'/report'.length));
        try { sendJson(res, 200, buildBatchMarkdownReport(db, rawBatch)); }
        catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/tasks/logs') {
        const rawId = url.searchParams.get('task_id') || '';
        if (!rawId) { sendJson(res, 400, { error: 'task_id is required' }); return; }
        let safeId;
        try {
          safeId = assertValidTaskId(rawId, 'task_id');
        } catch (err) {
          sendJson(res, 400, { error: String(err.message || err) });
          return;
        }
        const respondLogs = () => {
          const handle = openCommittedReadDb(db);
          if (handle) {
            try {
              sendJson(res, 200, getTaskLogs(safeId, handle.reader));
            } finally {
              handle.close();
            }
            return true;
          }
          if (getCommittedMemorySnapshot(db)) {
            sendJson(res, 200, getTaskLogs(safeId, db));
            return true;
          }
          return false;
        };
        waitForCommittedHttp(req, res, respondLogs);
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/tasks/')) {
        const rawId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
        const safeId = assertValidTaskId(rawId, 'task_id');
        const respondTaskDetail = () => {
          const handle = openCommittedReadDb(db);
          if (handle) {
            try {
              const prep = handle.reader === db
                ? (db.__origPrepare || db.prepare.bind(db))
                : handle.reader.prepare.bind(handle.reader);
              const task = parseTaskRow(prep('SELECT * FROM tasks WHERE task_id = ?').get(safeId));
              if (!task) { sendJson(res, 404, { error: 'Task not found' }); return true; }
              const events = prep('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 40').all(safeId);
              sendJson(res, 200, { task, events, live_logs: getTaskLogs(safeId, handle.reader) });
            } finally {
              handle.close();
            }
            return true;
          }
          const memSnap = getCommittedMemorySnapshot(db);
          if (memSnap) {
            const rawTask = memSnap.getTask(safeId);
            const task = parseTaskRow(rawTask);
            if (!task) { sendJson(res, 404, { error: 'Task not found' }); return true; }
            const events = memSnap.getTaskEvents(safeId, 40);
            sendJson(res, 200, { task, events, live_logs: getTaskLogs(safeId, db) });
            return true;
          }
          return false;
        };
        waitForCommittedHttp(req, res, respondTaskDetail);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/cancel') {
        const parsed = await readBoundedJson(req);
        if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
        try {
          sendJson(res, 200, await cancelTask(db, parsed.task_id, {
            reason: parsed.reason || 'Cancelled from workbench',
            force: Boolean(parsed.force),
          }, dispatchDeps));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/resolve') {
        const parsed = await readBoundedJson(req);
        const taskId = String(parsed.task_id || '').trim();
        if (!taskId) { sendJson(res, 400, { error: 'task_id is required' }); return; }
        try {
          assertValidTaskId(taskId);
          const resolution = String(parsed.resolution || 'completed').trim().toLowerCase();
          if (!['completed', 'cancelled', 'acknowledged'].includes(resolution)) {
            sendJson(res, 400, { error: 'resolution must be completed, cancelled, or acknowledged' });
            return;
          }
          const nowIso = new Date().toISOString();
          const note = String(parsed.note || 'Resolved by operator from workbench').slice(0, 400);
          const RESOLVABLE_STATES = new Set(['needs_input', 'stalled', 'uncertain', 'failed']);
          db.exec('BEGIN IMMEDIATE;');
          let committed = false;
          try {
            const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
            if (!existing) {
              throw Object.assign(new Error(`Task not found: ${taskId}`), { statusCode: 404 });
            }
            if (!RESOLVABLE_STATES.has(existing.state)) {
              throw Object.assign(
                new Error(`Task ${taskId} in state ${existing.state} cannot be resolved`),
                { statusCode: 409 },
              );
            }
            if (resolution === 'completed' && existing.state !== 'needs_input') {
              throw Object.assign(
                new Error(`Only needs_input tasks can be marked completed via resolve; use acknowledged or cancelled for ${existing.state}`),
                { statusCode: 409 },
              );
            }
            const nextState = resolution === 'completed' ? 'completed' : 'cancelled';
            const upd = nextState === 'completed'
              ? db.prepare(`
                  UPDATE tasks
                  SET state = ?,
                      result_text = COALESCE(NULLIF(TRIM(result_text), ''), ?),
                      error_code = NULL,
                      error_message = NULL,
                      updated_at = ?,
                      completed_at = COALESCE(completed_at, ?)
                  WHERE task_id = ? AND state = ?
                `).run(nextState, note, nowIso, nowIso, taskId, existing.state)
              : db.prepare(`
                  UPDATE tasks
                  SET state = ?,
                      error_code = NULL,
                      error_message = ?,
                      updated_at = ?,
                      completed_at = COALESCE(completed_at, ?)
                  WHERE task_id = ? AND state = ?
                `).run(nextState, note, nowIso, nowIso, taskId, existing.state);
            if (Number(upd?.changes || 0) !== 1) {
              throw Object.assign(new Error('Task state changed concurrently'), { statusCode: 409 });
            }
            const eventId = logEvent(db, {
              eventType: 'task.resolved_by_operator',
              actor: 'operator',
              taskId,
              payload: { task_id: taskId, previous_state: existing.state, resolution, state: nextState, note },
            });
            if (!eventId) {
              throw Object.assign(new Error('Failed to persist resolution audit event'), { statusCode: 500 });
            }
            db.exec('COMMIT;');
            committed = true;
          } finally {
            if (!committed) {
              try { db.exec('ROLLBACK;'); } catch {}
            }
          }
          const task = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
          sendJson(res, 200, { ok: true, task, glance: buildGlanceState(db) });
        } catch (err) {
          sendJson(res, Number(err?.statusCode) || 400, { error: String(err.message || err) });
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/dispatch') {
        const parsed = await readBoundedJson(req);
        let createdWt = null;
        let hadWorktree = false;
        try {
          const isAsync = parsed.async === true;
          const wantsWorktree = parsed.worktree === true;
          const role = parsed.role || 'researcher';
          let effectiveMember = parsed.member;
          let effectiveTaskId = parsed.task_id || null;
          let effectiveProjectDir = parsed.project_dir;
          let worktreePath = parsed.worktree_path || null;
          let branchName = parsed.branch_name || null;

          if (wantsWorktree) {
            if (!effectiveProjectDir) {
              throw new Error('project_dir is required when worktree=true');
            }
            if (!effectiveMember || effectiveMember === 'auto') {
              const plan = planDispatch(db, {
                role,
                prompt: parsed.prompt,
                title: parsed.title,
                requireBackgroundAuto: true,
              });
              if (!plan.recommended) {
                throw new Error(`Auto-routing found no online background agent for worktree role="${role}"`);
              }
              effectiveMember = plan.recommended.member;
            }
            if (!effectiveTaskId) {
              effectiveTaskId = `wt_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
            }
            hadWorktree = Boolean(db.prepare("SELECT task_id FROM worktrees WHERE task_id = ? AND state = 'active'").get(effectiveTaskId));
            createdWt = createWorktree(db, {
              repoDir: effectiveProjectDir,
              taskId: effectiveTaskId,
              member: effectiveMember,
              baseRef: parsed.base_ref || null,
              worktreeRoot: dispatchDeps.worktreeRoot,
              workspaceRoot: dispatchDeps.workspaceRoot,
            });
            effectiveProjectDir = createdWt.repo_dir;
            worktreePath = createdWt.worktree_path;
            branchName = createdWt.branch_name;
          }

          const task = await dispatchBackgroundTask(db, {
            taskId: effectiveTaskId,
            member: effectiveMember,
            role,
            projectDir: effectiveProjectDir,
            title: parsed.title,
            prompt: parsed.prompt,
            batchId: parsed.batch_id || null,
            worktreePath,
            branchName,
            autoFallback: Boolean(parsed.auto_fallback),
            injectGuardrails: parsed.inject_guardrails !== false,
            injectGraphContext: Boolean(parsed.inject_graph_context),
            approvalId: parsed.approval_id || null,
            intentId: parsed.intent_id || null,
            missionId: parsed.mission_id || null,
            asyncRun: isAsync,
            waitSec: 0,
          }, dispatchDeps);
          sendJson(res, isAsync ? 202 : 200, { task, ...(createdWt ? { worktree: createdWt } : {}) });
        } catch (err) {
          if (createdWt && !hadWorktree && err?.code !== 'APPROVAL_REQUIRED') {
            try { cleanupWorktree(db, { taskId: createdWt.task_id, force: true, deleteBranch: true }); } catch {}
          }
          if (err?.code === 'APPROVAL_REQUIRED') {
            sendJson(res, 202, {
              ok: false,
              code: err.code,
              error: String(err.message || err),
              approval: err.approval || null,
              gate: err.gate || null,
            });
          } else {
            const status = err?.code === 'BATCH_BUDGET_EXCEEDED' ? 409 : 400;
            sendJson(res, status, {
              error: String(err.message || err),
              code: err.code || undefined,
              ...(err?.budget ? { budget: err.budget } : {}),
            });
          }
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/poll') {
        const parsed = await readBoundedJson(req);
        if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
        try {
          const waitSec = Math.max(0, Math.min(15, Number(parsed.wait_sec) || 0));
          const task = await pollBackgroundTask(db, parsed.task_id, { waitSec }, dispatchDeps);
          sendJson(res, 200, { task });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/playbooks/run') {
        const parsed = await readBoundedJson(req);
        try {
          const result = await runPlaybook(db, {
            playbook: parsed.playbook, projectDir: parsed.project_dir, goal: parsed.goal || '',
            members: parsed.members || null, include: parsed.include || null,
            astPattern: parsed.ast_pattern || null, astLang: parsed.ast_lang || null,
            docPath: parsed.doc_path || null, sessionQuery: parsed.session_query || null,
          }, dispatchDeps);
          sendJson(res, 200, result);
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/workflows/run') {
        const parsed = await readBoundedJson(req);
        try {
          const result = await runDagWorkflow(db, {
            name: parsed.name || 'ui-dag',
            batchId: parsed.batch_id || null,
            projectDir: parsed.project_dir,
            steps: parsed.steps || [],
            waitSec: Math.max(0, Math.min(30, Number(parsed.wait_sec) || 0)),
            saveReportToMemory: parsed.save_report_to_memory !== false,
          }, dispatchDeps);
          sendJson(res, 200, result);
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/workflows/resume') {
        const parsed = await readBoundedJson(req);
        if (!parsed.batch_id) { sendJson(res, 400, { error: 'batch_id is required' }); return; }
        try {
          const result = await resumeDagWorkflow(db, {
            batchId: parsed.batch_id,
            waitSec: Math.max(0, Math.min(30, Number(parsed.wait_sec) || 0)),
            saveReportToMemory: parsed.save_report_to_memory !== false,
          }, dispatchDeps);
          sendJson(res, 200, result);
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/toolkit/ast') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await searchAstGrep({ projectDir: parsed.project_dir, pattern: parsed.pattern, lang: parsed.lang || null, maxMatches: 60, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/toolkit/pack') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await packRepoRepomix({ projectDir: parsed.project_dir, include: parsed.include || null, compress: true, maxChars: 48000, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/toolkit/doc2md') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await convertDocToMd({ filePath: parsed.file_path, maxChars: 32000, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/toolkit/beads') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, await runBeads({ projectDir: parsed.project_dir, action: parsed.action, title: parsed.title || null, issueId: parsed.issue_id || null, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/review') {
        const parsed = await readBoundedJson(req);
        try { sendJson(res, 200, reviewWorktree(db, { taskId: parsed.task_id, maxDiffChars: 16000 })); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/verify') {
        const parsed = await readBoundedJson(req);
        try { sendJson(res, 200, await verifyWorktree(db, { taskId: parsed.task_id, preset: parsed.preset || 'auto', timeoutSec: parsed.timeout_sec || 90 })); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/merge') {
        const parsed = await readBoundedJson(req);
        try {
          const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(parsed.task_id);
          const merged = mergeWorktree(db, {
            taskId: parsed.task_id,
            confirmed: parsed.confirmed === true,
            cleanup: parsed.cleanup !== false,
            requireVerified: Boolean(parsed.require_verified),
            approvalId: parsed.approval_id || null,
          });
          if (wtBefore) await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }).catch(() => {});
          sendJson(res, 200, merged);
        } catch (err) {
          if (err?.code === 'APPROVAL_REQUIRED') {
            sendJson(res, 202, {
              ok: false,
              code: err.code,
              error: String(err.message || err),
              approval: err.approval || null,
              gate: err.gate || null,
            });
          } else {
            sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
          }
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktrees/cleanup') {
        const parsed = await readBoundedJson(req);
        try {
          const wtBefore = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(parsed.task_id);
          const cleaned = cleanupWorktree(db, { taskId: parsed.task_id, force: Boolean(parsed.force), deleteBranch: Boolean(parsed.delete_branch) });
          if (wtBefore) await releaseMailPaths({ projectDir: wtBefore.repo_dir, member: wtBefore.member }).catch(() => {});
          sendJson(res, 200, cleaned);
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/tasks/reconcile') {
        const parsed = await readBoundedJson(req);
        if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
        if (!['rerouted', 'failed', 'uncertain', 'stalled'].includes(parsed.state)) {
          sendJson(res, 400, { error: 'UI reconcile supports state in [rerouted, failed, uncertain, stalled]' });
          return;
        }
        try {
          sendJson(res, 200, { task: reconcileTask(db, { taskId: parsed.task_id, state: parsed.state, note: parsed.note || 'Updated from dashboard' }) });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agents/register') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            agent: registerAgent(db, {
              agentId: parsed.agent_id, name: parsed.name, driver: parsed.driver,
              roles: parsed.roles || ['researcher', 'reviewer'], capabilities: parsed.capabilities || [], config: parsed.config || {},
            }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agents/remove') {
        const parsed = await readBoundedJson(req);
        try { sendJson(res, 200, removeAgent(db, parsed.agent_id)); }
        catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/probe') {
        await readBoundedJson(req);
        const now = Date.now();
        if (now - lastProbeAt < PROBE_MIN_INTERVAL_MS) {
          sendJson(res, 200, {
            throttled: true,
            retry_after_s: Math.ceil((PROBE_MIN_INTERVAL_MS - (now - lastProbeAt)) / 1000),
            members: getMemberStatuses(db),
            mail_hub: await probeMailHub(),
          });
          return;
        }
        lastProbeAt = now;
        sendJson(res, 200, await probeAllMembers(db));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/cooldown/clear') {
        const parsed = await readBoundedJson(req);
        try { assertValidAgentId(parsed.member); } catch { sendJson(res, 400, { error: 'Invalid member id' }); return; }
        if (!isRegisteredAgent(db, parsed.member)) { sendJson(res, 400, { error: `Unknown agent: ${parsed.member}` }); return; }
        sendJson(res, 200, clearMemberCooldown(db, parsed.member));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/memory') {
        const q = url.searchParams.get('q') || '';
        const project = url.searchParams.get('project') || null;
        const includeSuperseded = url.searchParams.get('include_superseded') === 'true';
        const minTrustTier = url.searchParams.get('min_trust_tier') || null;
        const results = q
          ? searchMemoryNotes(db, { query: q, project, includeSuperseded, minTrustTier })
          : listMemoryNotes(db, { project, limit: 20, includeSuperseded, minTrustTier });
        sendJson(res, 200, { query: q, results });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/memory/note') {
        const project = url.searchParams.get('project') || '';
        const slug = url.searchParams.get('slug') || '';
        if (!project || !slug) { sendJson(res, 400, { error: 'project and slug are required' }); return; }
        const note = db.prepare('SELECT * FROM memory_notes WHERE project = ? AND slug = ?').get(project, slug);
        if (!note) { sendJson(res, 404, { error: 'Note not found' }); return; }
        sendJson(res, 200, { note });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/memory/write') {
        const parsed = await readBoundedJson(req);
        try {
          sendJson(res, 200, {
            note: writeMemoryNote(db, {
              project: parsed.project, slug: parsed.slug, title: parsed.title, content: parsed.content,
              tags: parsed.tags || [], author: parsed.author || 'cockpit',
              trustTier: parsed.trust_tier || 'observed',
              supersedesSlug: parsed.supersedes_slug || null,
              memoryDir: dispatchDeps.memoryDir,
            }),
          });
        } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        const q = url.searchParams.get('q') || '';
        if (!q.trim()) { sendJson(res, 400, { ok: false, error: 'q is required' }); return; }
        sendJson(res, 200, await searchSessionsCass({ query: q, limit: 8 }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/reindex') {
        await readBoundedJson(req);
        const data = await reindexSessionsCass({ full: false });
        await getCachedCass(true);
        sendJson(res, 200, data);
        return;
      }
      if (await handleV3Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson, baseHeaders })) return;
      if (await handleV4Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson, baseHeaders })) return;
      if (await handleV5Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson, baseHeaders, worktreeWatcher })) return;
      if (await handleV6Routes(req, res, url, db, dispatchDeps, {
        readBoundedJson,
        sendJson,
        baseHeaders,
        registerSseClient,
        MAX_SSE_CLIENTS,
        MAX_SSE_BACKPRESSURE_BYTES,
      })) return;
      if (await handleV7Routes(req, res, url, db, { readBoundedJson, sendJson })) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, err.statusCode || 500, { error: String(err.message || err) });
    }
  });

  const worktreeWatcher = enableWorktreeWatcher === false ? null : createWorktreeWatcher(db);
  worktreeWatcher?.start();

  const cleanupSse = () => {
    isShuttingDown = true;
    try { clearInterval(maintenanceSweepTimer); } catch {}
    try { worktreeWatcher?.close(); } catch {}
    hubBus.off('hub-event', onHubEvent);
    if (sharedStreamRelay && !relayReleased) {
      relayReleased = true;
      sharedStreamRelay.refCount -= 1;
      if (sharedStreamRelay.refCount <= 0 && dbStreamKey) {
        STREAM_RELAY_STATE.delete(dbStreamKey);
      }
    }
    if (dbTailTimer) { clearInterval(dbTailTimer); dbTailTimer = null; }
    for (const w of [...pendingEventWaiters]) {
      try { w.cleanup(true); } catch {}
    }
    pendingEventWaiters.clear();
    for (const [res, meta] of [...sseClients.entries()]) {
      try { meta.cleanupWaiters?.(); } catch {}
      if (meta.hb) clearInterval(meta.hb);
      try { res.end(); } catch {}
    }
    sseClients.clear();
  };

  server.shutdown = async ({ drainMs = 3000 } = {}) => {
    isShuttingDown = true;
    cleanupSse();
    const closePromise = new Promise((resolve) => server.close(() => resolve()));
    try { server.closeIdleConnections?.(); } catch {}
    await closePromise;
    await awaitActiveRuns(db, { timeoutMs: drainMs });
  };
  server.on('close', cleanupSse);

  return server;
}

export function startReadOnlyAutoPoller(db) {
  let busy = false;
  let timer = null;
  let stopped = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    let activeCount = 0;
    try {
      sweepOrphanTasks(db);
      const running = db.prepare(`
        SELECT task_id FROM tasks
        WHERE state = 'running' AND channel IN ('dsh-baton', 'muse-tailnet', 'claude-cli')
        ORDER BY updated_at ASC LIMIT 6
      `).all();
      activeCount = running.length;
      for (const r of running) {
        await pollBackgroundTask(db, r.task_id, { waitSec: 0 }).catch(() => {});
      }
    } catch { /* best-effort */ }
    finally {
      busy = false;
      if (!stopped) {
        const delayMs = activeCount > 0 ? 6000 : AUTO_POLL_INTERVAL_MS;
        timer = setTimeout(tick, delayMs);
        timer.unref();
      }
    }
  };
  timer = setTimeout(tick, 6000);
  timer.unref();
  return { stop() { stopped = true; if (timer) clearTimeout(timer); } };
}

function startPeriodicCassRefresh() {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await reindexSessionsCass({ full: false }); } catch {}
    finally { busy = false; }
  }, CASS_REFRESH_INTERVAL_MS).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  ensureRuntimeDirs();
  const db = openHubDb();
  pruneRetentionTables(db);
  sweepOrphanTasks(db);
  const server = createDashboardServer(db);
  let poller = null;
  let triggerSched = null;
  let webhookDisp = null;
  let cassTimer = null;
  const gracefulExit = async () => {
    poller?.stop();
    triggerSched?.stop();
    webhookDisp?.stop();
    if (cassTimer) clearInterval(cassTimer);
    await server.shutdown();
    try { db.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', gracefulExit);
  process.on('SIGTERM', gracefulExit);
  server.listen(DASHBOARD_PORT, DASHBOARD_HOST, () => {
    const baseUrl = `http://${DASHBOARD_HOST}:${DASHBOARD_PORT}`;
    const wantsJson = process.argv.includes('--json') || !process.stdout.isTTY;
    if (wantsJson) {
      console.log(JSON.stringify({ event: 'dashboard.listening', version: APP_VERSION, url: baseUrl, pid: process.pid }));
    } else {
      console.log([
        `CollabHub v${APP_VERSION} Mission Control is live (pid ${process.pid})`,
        `  Web Workbench:    ${baseUrl}`,
        `  Interactive Demo: ${baseUrl}/?demo=1`,
        `  Quick Setup:      npm run setup  (or: collab-hub setup --confirm)`,
      ].join('\n'));
    }
    probeAllMembers(db).catch(() => {});
    poller = startReadOnlyAutoPoller(db);
    triggerSched = startTriggerScheduler(db);
    webhookDisp = startWebhookDispatcher(db);
    cassTimer = startPeriodicCassRefresh();
  });
}
