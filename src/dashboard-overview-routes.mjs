import { listApprovalRequests } from './approval-gates.mjs';
import { APP_VERSION, DB_PATH } from './config.mjs';
import { buildDemoOverview } from './dashboard-demo.mjs';
import { dashboardWeakEtag } from './dashboard-http.mjs';
import { getMemberStatuses, getPreparedStmt, getTableEpochKey, parseTaskRow } from './db.mjs';
import { runSystemDoctor } from './doctor.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';
import { buildGlanceState } from './hud.mjs';
import { nowIso } from './kernel/util.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { getMcpHubSummary } from './mcp-hub.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { probeMailHub } from './prober.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeTelemetryWindows } from './telemetry.mjs';
import { getCassStats, getToolkitStatus } from './toolkit.mjs';
import { checkExpiredCooldowns } from './triggers.mjs';
import { listWorktrees } from './worktree.mjs';

export const PROBE_MIN_INTERVAL_MS = 15000;
const FULL_TASKS_SQL = 'SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 100';
const SLIM_TASKS_SQL = 'SELECT task_id, batch_id, parent_task_id, depends_on_json, project_dir, member, role, channel, title, substr(prompt, 1, 241) AS prompt, state, external_id, session_id, reply_generation, payload_sha256, worktree_path, branch_name, mail_message_id, dispatch_token, attempted_at, owner_pid, owner_token, cancel_requested_at, cancel_reason, substr(result_text, 1, 321) AS result_text, error_code, error_message, meta_json, created_at, updated_at, completed_at FROM tasks ORDER BY updated_at DESC LIMIT 100';
const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);
const OVERVIEW_TABLES = [
  'tasks', 'member_status', 'worktrees', 'memory_notes', 'worktree_comments', 'merge_queue', 'approval_requests',
  'asset_nodes', 'asset_edges', 'exploration_nodes', 'incident_lessons', 'self_improve_runs', 'improvement_items',
  'client_usage_telemetry', 'consensus_rounds', 'collab_rooms', 'events', 'task_logs',
];
const INSIGHT_CACHE = new WeakMap();
const countIn = (list, states) => list.filter((x) => states.includes(x.state)).length;

function cachedSection(db, slot, tables, compute, ttlMs = 15000) {
  const key = getTableEpochKey(db, tables);
  if (!key) return compute();
  const store = INSIGHT_CACHE.get(db) || INSIGHT_CACHE.set(db, new Map()).get(db);
  const now = Date.now(), hit = store.get(slot);
  if (hit && hit.key === key && (now - hit.at) < ttlMs) return hit.value;
  const value = compute();
  store.set(slot, { key, at: now, value });
  return value;
}

function readOverviewInsights(db, { dispatchDeps, getCachedMcpSummary }) {
  const tw = cachedSection(db, 'telemetry', ['tasks'], () => computeTelemetryWindows(db, [30, 14, 7, 1]));
  const out = { telemetry: tw.get(30), mcpHubSummary: getCachedMcpSummary() };
  for (const [slot, tables, fn, ttl] of [
    ['selfImprove', ['incident_lessons', 'self_improve_runs', 'tasks', 'member_status', 'worktrees', 'events', 'task_logs'], () => getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot, taskTelemetry: tw.get(14) }), 15000],
    ['evolution', ['improvement_items', 'tasks', 'client_usage_telemetry', 'worktrees', 'consensus_rounds', 'collab_rooms'], () => getEvolutionSummary(db), 15000],
    ['mergeQueue', ['merge_queue', 'tasks', 'worktrees'], () => listMergeQueue(db), 15000],
    ['openComments', ['worktree_comments', 'worktrees', 'tasks'], () => Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM worktree_comments WHERE status = 'open'").get()?.c || 0), 15000],
    ['liveUsage', ['client_usage_telemetry', 'tasks'], () => getLiveAgentUsage(db, { includeLocalScan: true }, tw), 5000],
    ['dualGraph', ['asset_nodes', 'asset_edges', 'exploration_nodes'], () => computeAssetCoverage(db), 15000],
    ['approvalSummary', ['approval_requests'], () => listApprovalRequests(db, { limit: 10, skipExpire: true }).counts, 5000],
    ['stuckLoops', ['tasks', 'exploration_nodes', 'events', 'task_logs'], () => detectStuckPatterns(db), 5000],
    ['glance', ['tasks', 'approval_requests', 'merge_queue', 'improvement_items', 'events'], () => buildGlanceState(db), 5000],
  ]) out[slot] = cachedSection(db, slot, tables, fn, ttl);
  return out;
}

function createTtlCache(compute, ttlMs) {
  let value = null, at = 0;
  return (force = false) => (!force && value && (Date.now() - at) < ttlMs ? value : ((at = Date.now()), (value = compute())));
}

function createStaleProbe(fetch, { ttlMs, fallback, pending = () => fallback, onChange = null, shouldSkip = null, keepPreviousOnNull = false }) {
  let value = null, fetchedAt = 0, inFlight = null, inFlightForced = false;
  const refresh = (force = false) => {
    if (shouldSkip?.()) return Promise.resolve(value);
    if (inFlight) return !force || inFlightForced ? inFlight : inFlight.catch(() => { /* retry */ }).then(() => refresh(true));
    inFlightForced = force;
    const p = fetch(force).catch(() => fallback).then((next) => {
      if (shouldSkip?.() || (keepPreviousOnNull && !next)) return value;
      if (onChange && (value ? JSON.stringify(value) : '') !== (next ? JSON.stringify(next) : '')) onChange();
      fetchedAt = Date.now();
      return (value = next);
    }).finally(() => { if (inFlight === p) inFlight = null; });
    return (inFlight = p);
  };
  const age = () => Date.now() - fetchedAt;
  const read = async (force = false, { swr = false } = {}) => (
    !force && fetchedAt && age() < ttlMs ? value : (!force && swr ? (refresh(false), value || pending()) : refresh(force))
  );
  return { read, refresh, cached: () => value, age };
}

function buildBatchSummaries(tasks) {
  const byBatch = new Map();
  for (const t of tasks) if (t.batch_id) (byBatch.get(t.batch_id) || byBatch.set(t.batch_id, []).get(t.batch_id)).push(t);
  return [...byBatch.entries()].slice(0, 10).map(([batch_id, list]) => {
    const counts = {};
    for (const t of list) counts[t.state] = (counts[t.state] || 0) + 1;
    return {
      batch_id, total: list.length, counts,
      all_terminal: list.every((t) => TERMINAL_STATES.has(t.state)), all_succeeded: list.every((t) => t.state === 'completed'),
      has_stalled: list.some((t) => t.state === 'stalled' || t.state === 'uncertain'),
      has_failures: list.some((t) => ['failed', 'stalled', 'uncertain', 'needs_input'].includes(t.state)), latest_at: list[0]?.updated_at || null,
    };
  });
}

const slimTask = (t) => {
  const p = typeof t.prompt === 'string' ? t.prompt : '', r = typeof t.result_text === 'string' ? t.result_text : '';
  return { ...t, prompt: p.length > 240 ? `${p.slice(0, 240)}...` : p, result_text: r.length > 320 ? `${r.slice(0, 320)}...` : r, truncated: p.length > 240 || r.length > 320 };
};

export function createDashboardReadModel(db, { dispatchDeps, sendJson, sendSnapshotEntry, isClosing }) {
  let probeEpoch = 1;
  const onChange = () => { probeEpoch += 1; };
  const getCachedToolkitStatus = createTtlCache(getToolkitStatus, 30000);
  const rawMcpSummaryCache = createTtlCache(() => getMcpHubSummary(db, { clientSpecs: dispatchDeps.mcpClientSpecs }), PROBE_MIN_INTERVAL_MS);
  const getCachedMcpSummary = (force = false) => (db?.isTransaction ? getMcpHubSummary(db, { clientSpecs: dispatchDeps.mcpClientSpecs }) : rawMcpSummaryCache(force));
  const mail = createStaleProbe(probeMailHub, { ttlMs: PROBE_MIN_INTERVAL_MS, fallback: { ok: false }, pending: () => ({ ok: false, pending: true }), onChange });
  const cass = createStaleProbe(getCassStats, { ttlMs: 60000, fallback: null, onChange });
  const doctor = createStaleProbe((force) => runSystemDoctor(db, { force }), {
    ttlMs: PROBE_MIN_INTERVAL_MS, fallback: null, shouldSkip: () => isClosing() || !db || db.isOpen === false, keepPreviousOnNull: true,
  });
  if (process.env.NODE_ENV !== 'test') for (const p of [mail, cass, doctor]) p.refresh().catch(() => { /* warm */ });

  const variants = [{}, {}];
  const dbKey = () => getTableEpochKey(db, OVERVIEW_TABLES);

  async function buildSnapshot(wantFull) {
    const [mailHub, cassStats] = await Promise.all([mail.read(false, { swr: true }), cass.read(false, { swr: true })]);
    const members = getMemberStatuses(db), worktrees = listWorktrees(db);
    const tasks = getPreparedStmt(db, wantFull ? FULL_TASKS_SQL : SLIM_TASKS_SQL).all().map(parseTaskRow);
    const notes = listMemoryNotes(db, { limit: 12, flushPending: false });
    const notesCount = Number(getPreparedStmt(db, 'SELECT COUNT(*) AS c FROM memory_notes').get()?.c || notes.length);
    const ins = readOverviewInsights(db, { dispatchDeps, getCachedMcpSummary });
    const { total_assets, in_scope_assets, covered_assets, in_progress_assets, flagged_assets, unexplored_assets, coverage_pct } = ins.dualGraph;
    const { stuck, count, critical_count, high_count } = ins.stuckLoops;
    const raw = Buffer.from(JSON.stringify({
      generated_at: nowIso(), mail_hub: mailHub, toolkit: getCachedToolkitStatus(),
      metrics: {
        agents_ready: countIn(members, ['online', 'idle']), agents_total: members.length, tasks_total: tasks.length,
        tasks_completed: countIn(tasks, ['completed']), tasks_active: countIn(tasks, ['running', 'dispatching', 'dispatched']),
        tasks_stalled: countIn(tasks, ['stalled', 'uncertain', 'needs_input']), tasks_failed: countIn(tasks, ['failed']),
        active_worktrees: countIn(worktrees, ['active']), memory_notes: notesCount,
        cass_conversations: cassStats?.stats?.conversations ?? null, cass_messages: cassStats?.stats?.messages ?? null,
      },
      telemetry: ins.telemetry, live_usage: ins.liveUsage,
      dual_graph: { total_assets, in_scope_assets, covered_assets, in_progress_assets, flagged_assets, unexplored_assets, coverage_pct },
      approvals: ins.approvalSummary, stuck_loops: { stuck, count, critical_count, high_count },
      glance: ins.glance, self_improve: ins.selfImprove, evolution: ins.evolution, mcp_hub_summary: ins.mcpHubSummary,
      merge_queue: ins.mergeQueue, worktree_comments_open: ins.openComments, members, batches: buildBatchSummaries(tasks),
      tasks: wantFull ? tasks : tasks.map(slimTask), worktrees, notes,
    }), 'utf8');
    return { at: Date.now(), raw, etag: dashboardWeakEtag(raw), zstd: null, br: null, gzip: null };
  }

  function refresh(variant, wantFull, version, epoch) {
    const key = `${version}|${epoch}`;
    if (variant.pending?.key === key) return variant.pending.result;
    const pending = { key };
    pending.result = buildSnapshot(wantFull).then((entry) => {
      if (variant.pending === pending && dbKey() === version) variant.snapshot = { version, epoch, entry };
      return entry;
    }).finally(() => { if (variant.pending === pending) variant.pending = null; });
    return (variant.pending = pending).result;
  }

  return {
    getCachedCass: cass.read,
    routes: {
      'GET /api/doctor': async (_req, res, url) => {
        const force = url.searchParams.get('fresh') === '1';
        sendJson(res, 200, await doctor.read(force, { swr: Boolean(!force && doctor.cached()) }));
      },
      'GET /api/health': async (_req, res, url) => {
        const force = url.searchParams.get('probe') === '1';
        sendJson(res, 200, { ok: true, version: APP_VERSION, pid: process.pid, uptime_s: Math.round(process.uptime()), db_path: DB_PATH, mail_hub: await mail.read(force, { swr: !force }), toolkit: getToolkitStatus() });
      },
      'GET /api/statusline': (_req, res) => {
        const members = getMemberStatuses(db), tasks = db.prepare('SELECT state FROM tasks ORDER BY updated_at DESC LIMIT 200').all();
        const mq = listMergeQueue(db), si = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot });
        const mcpCount = Number(db.prepare('SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1').get()?.c || 0);
        const cachedMail = mail.cached(), mailFresh = Boolean(cachedMail && mail.age() < PROBE_MIN_INTERVAL_MS * 4);
        if (!mailFresh) mail.read().catch(() => { /* best-effort */ });
        sendJson(res, 200, {
          v: APP_VERSION, at: nowIso(), agents_ready: countIn(members, ['online', 'idle']), agents_total: members.length,
          fleet: members.map((m) => ({ id: m.member, s: m.state })),
          tasks_active: countIn(tasks, ['running', 'dispatching', 'dispatched']), tasks_failed: countIn(tasks, ['failed', 'stalled', 'uncertain']),
          merge_ready: mq.filter((q) => q.status === 'ready').length, merge_conflict: mq.filter((q) => q.status === 'conflict').length,
          mcp_registered: mcpCount, health: si.health_score, mail_ok: mailFresh ? Boolean(cachedMail.ok) : null,
        }, { compact: true });
      },
      'GET /api/glance': (_req, res, url) => {
        if (url.searchParams.get('demo') === '1') return sendJson(res, 200, buildDemoOverview().glance);
        checkExpiredCooldowns(db);
        sendJson(res, 200, buildGlanceState(db));
      },
      'GET /api/overview': async (req, res, url) => {
        if (url.searchParams.get('demo') === '1') return sendJson(res, 200, buildDemoOverview());
        const wantFull = url.searchParams.get('full') === '1', variant = variants[Number(wantFull)], version = dbKey();
        if (!version) return sendSnapshotEntry(req, res, await buildSnapshot(wantFull));
        const snap = variant.snapshot;
        if (snap?.version === version && snap.epoch === probeEpoch) {
          const age = Date.now() - snap.entry.at;
          if (age < 15000) return sendSnapshotEntry(req, res, snap.entry);
          if (age < 30000) { refresh(variant, wantFull, version, probeEpoch).catch(() => { /* swr */ }); return sendSnapshotEntry(req, res, snap.entry); }
        }
        sendSnapshotEntry(req, res, await refresh(variant, wantFull, version, probeEpoch));
      },
    },
  };
}
