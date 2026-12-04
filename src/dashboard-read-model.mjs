import { dashboardWeakEtag } from './dashboard-http.mjs';
import { listApprovalRequests } from './approval-gates.mjs';
import { APP_VERSION, DB_PATH } from './config.mjs';
import { getDbSnapshotKey, getMemberStatuses, getPreparedStmt, parseTaskRow } from './db.mjs';
import { runSystemDoctor } from './doctor.mjs';
import { computeAssetCoverage } from './dual-graph.mjs';
import { buildGlanceState } from './hud.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { getMcpHubSummary } from './mcp-hub.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { probeMailHub } from './prober.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { getEvolutionSummary } from './evolution-api.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { computeTelemetryWindows } from './telemetry.mjs';
import { getCassStats, getToolkitStatus } from './toolkit.mjs';
import { checkExpiredCooldowns } from './triggers.mjs';
import { listWorktrees } from './worktree.mjs';
import { buildDemoOverview } from './dashboard-demo.mjs';

const PROBE_MIN_INTERVAL_MS = 15000;
const CASS_STATS_TTL_MS = 60000;

const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);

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
function createStaleProbe(fetch, { ttlMs, fallback, pending, onProbeChange }) {
  let value = null;
  let fetchedAt = 0;
  let inFlight = null;

  function refresh() {
    if (inFlight) return inFlight;
    inFlight = fetch().catch(() => fallback).then((next) => {
      const previousSignature = value ? JSON.stringify(value) : '';
      const nextSignature = next ? JSON.stringify(next) : '';
      value = next;
      fetchedAt = Date.now();
      if (previousSignature !== nextSignature) onProbeChange();
      return next;
    }).finally(() => { inFlight = null; });
    return inFlight;
  }

  const cached = () => value;
  const age = () => Date.now() - fetchedAt;
  async function read(force = false, { swr = false } = {}) {
    if (!force && value && age() < ttlMs) return value;
    const refreshPending = refresh();
    return !force && swr ? value || pending() : refreshPending;
  }

  return { read, refresh, cached, age };
}

export function createDashboardReadModel(db, { dispatchDeps, sendJson, sendSnapshotEntry, isClosing }) {
  let cachedMcpSum = null;
  let cachedMcpSumAt = 0;
  let cachedToolkit = null;
  let cachedToolkitAt = 0;
  let cachedDoctor = null;
  let cachedDoctorAt = 0;
  let doctorInFlight = null;
  let probeEpoch = 1;
  const TOOLKIT_TTL_MS = 30000;
  const DOCTOR_TTL_MS = 15000;

  const getCachedToolkitStatus = (force = false) => {
    const now = Date.now();
    if (!force && cachedToolkit && (now - cachedToolkitAt) < TOOLKIT_TTL_MS) return cachedToolkit;
    cachedToolkit = getToolkitStatus();
    cachedToolkitAt = now;
    return cachedToolkit;
  };

  const onProbeChange = () => { probeEpoch += 1; };
  const mail = createStaleProbe(probeMailHub, {
    ttlMs: PROBE_MIN_INTERVAL_MS, fallback: { ok: false }, pending: () => ({ ok: false, pending: true }), onProbeChange,
  });
  const cass = createStaleProbe(getCassStats, {
    ttlMs: CASS_STATS_TTL_MS, fallback: null, pending: () => null, onProbeChange,
  });
  const getCachedMail = mail.read;
  const getCachedCass = cass.read;

  const getCachedMcpSummary = (force = false) => {
    const now = Date.now();
    if (!force && cachedMcpSum && (now - cachedMcpSumAt) < PROBE_MIN_INTERVAL_MS) return cachedMcpSum;
    cachedMcpSum = getMcpHubSummary(db, { clientSpecs: dispatchDeps.mcpClientSpecs });
    cachedMcpSumAt = now;
    return cachedMcpSum;
  };

  const refreshDoctorBackground = ({ force = false } = {}) => {
    if (isClosing() || !db || db.isOpen === false) return Promise.resolve(cachedDoctor || null);
    if (doctorInFlight && !force) return doctorInFlight;
    const p = runSystemDoctor(db, { force })
      .then((res) => {
        if (isClosing() || !res) return cachedDoctor || null;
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
    mail.refresh().catch(() => {});
    cass.refresh().catch(() => {});
    refreshDoctorBackground().catch(() => {});
  }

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

  const routes = {
    "GET /api/doctor": async function getDoctor(req, res, url) {
      const forceFresh = url.searchParams.get('fresh') === '1';
      sendJson(res, 200, await getCachedDoctor({ force: forceFresh }));
    },

    "GET /api/health": async function getHealth(req, res, url) {
      const forceProbe = url.searchParams.get('probe') === '1';
      const mail = await getCachedMail(forceProbe, { swr: !forceProbe });
      sendJson(res, 200, { ok: true, version: APP_VERSION, pid: process.pid, uptime_s: Math.round(process.uptime()), db_path: DB_PATH, mail_hub: mail, toolkit: getToolkitStatus() });
    },

    "GET /api/statusline": function getStatusline(req, res) {
      const members = getMemberStatuses(db);
      const tasks = db.prepare('SELECT state FROM tasks ORDER BY updated_at DESC LIMIT 200').all();
      const mq = listMergeQueue(db);
      const si = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot });
      const mcpCount = Number(db.prepare('SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1').get()?.c || 0);
      const cachedMail = mail.cached();
      const mailFresh = Boolean(cachedMail && mail.age() < PROBE_MIN_INTERVAL_MS * 4);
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
    },

    "GET /api/glance": function getGlance(req, res, url) {
      if (url.searchParams.get('demo') === '1') {
        sendJson(res, 200, buildDemoOverview().glance);
        return;
      }
      checkExpiredCooldowns(db);
      sendJson(res, 200, buildGlanceState(db));
    },

    "GET /api/overview": async function getOverview(req, res, url) {
      if (url.searchParams.get('demo') === '1') {
        // Read-only demo: answered before (and without) the real overview pipeline.
        // No DB query, no mail probe, no cass, no filesystem access.
        sendJson(res, 200, buildDemoOverview());
        return;
      }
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
      const telemetryWindows = computeTelemetryWindows(db, [30, 14, 7, 1]);
      const telemetry = telemetryWindows.get(30);
      const selfImprove = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot, taskTelemetry: telemetryWindows.get(14) });
      const evolution = getEvolutionSummary(db);
      const mcpHubSummary = getCachedMcpSummary();
      const mergeQueue = listMergeQueue(db);
      const openComments = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM worktree_comments WHERE status = 'open'").get()?.c || 0);
      const liveUsage = getLiveAgentUsage(db, { includeLocalScan: true }, telemetryWindows);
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
        etag: dashboardWeakEtag(rawBuf),
        zstd: null,
        br: null,
        gzip: null,
      };
      if (overviewSnapCache.size >= 8) overviewSnapCache.clear();
      overviewSnapCache.set(snapKey, entry);
      sendSnapshotEntry(req, res, entry);
    },
  };
  return { routes, getCachedCass };
}
