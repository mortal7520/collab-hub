import { dashboardWeakEtag } from './dashboard-http.mjs';
import { getDbSnapshotKey, getMemberStatuses, getPreparedStmt, parseTaskRow } from './db.mjs';
import { listMemoryNotes } from './memory.mjs';
import { listWorktrees } from './worktree.mjs';
import { buildDemoOverview } from './dashboard-demo.mjs';

import { readOverviewInsights } from './dashboard-overview-insights.mjs';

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

export function createDashboardOverviewRoutes(db, { dispatchDeps, sendJson, sendSnapshotEntry }, probes) {
  const { getCachedToolkitStatus, getCachedMail, getCachedCass, getCachedMcpSummary, getEpoch } = probes;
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

  return {
    "GET /api/overview": async function getOverview(req, res, url) {
      if (url.searchParams.get('demo') === '1') {
        // Read-only demo: answered before (and without) the real overview pipeline.
        // No DB query, no mail probe, no cass, no filesystem access.
        sendJson(res, 200, buildDemoOverview());
        return;
      }
      const wantFull = url.searchParams.get('full') === '1';
      const snapKey = `${getDbSnapshotKey(db)}|${getEpoch()}|${wantFull ? 'full' : 'slim'}`;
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
      const { telemetry, selfImprove, evolution, mcpHubSummary, mergeQueue, openComments, liveUsage, dualGraph, approvalSummary, stuckLoops, glance } = readOverviewInsights(db, { dispatchDeps, getCachedMcpSummary });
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
}
