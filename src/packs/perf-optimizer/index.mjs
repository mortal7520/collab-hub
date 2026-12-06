import { createHistogram, monitorEventLoopDelay } from 'node:perf_hooks';

const MAX_TRACKED_ROUTES = 256;
const ROUTE_METRICS = new Map();
const DOMAIN_EPOCHS = {
  overview: 1,
  tasks: 1,
  worktrees: 1,
  graph: 1,
  governance: 1,
  logs: 1,
  telemetry: 1,
};

let ELD_MONITOR = null;
function getEldLagMs() {
  if (!ELD_MONITOR) {
    ELD_MONITOR = monitorEventLoopDelay({ resolution: 10 });
    ELD_MONITOR.enable();
    if (typeof ELD_MONITOR.unref === 'function') ELD_MONITOR.unref();
  }
  return Number((ELD_MONITOR.percentile(99) / 1e6).toFixed(2));
}

export function bumpDomainEpoch({ domain = 'tasks' } = {}) {
  const d = String(domain || 'tasks');
  DOMAIN_EPOCHS[d] = (DOMAIN_EPOCHS[d] || 0) + 1;
  if (d !== 'logs' && d !== 'telemetry' && d !== 'overview') {
    DOMAIN_EPOCHS.overview += 1;
  }
  return { ...DOMAIN_EPOCHS };
}

export function recordRouteLatency({ route = 'default', duration_ms = 0, slo_ms = 200, slo_target = 0.99 } = {}) {
  const key = String(route).slice(0, 120);
  let entry = ROUTE_METRICS.get(key);
  if (!entry) {
    if (ROUTE_METRICS.size >= MAX_TRACKED_ROUTES) {
      const oldestKey = ROUTE_METRICS.keys().next().value;
      ROUTE_METRICS.delete(oldestKey);
    }
    entry = {
      hist: createHistogram(),
      total: 0,
      breaches: 0,
      slo_ms,
    };
    ROUTE_METRICS.set(key, entry);
  }
  const ns = Math.max(1, Math.round(Number(duration_ms) * 1e6));
  entry.hist.record(ns);
  entry.total += 1;
  if (Number(duration_ms) > entry.slo_ms) {
    entry.breaches += 1;
  }
  const errorBudget = Math.max(1e-6, 1 - Number(slo_target || 0.99));
  const burnRate = Number(((entry.breaches / entry.total) / errorBudget).toFixed(3));

  return {
    route: key,
    total_calls: entry.total,
    p50_ms: Number((entry.hist.percentile(50) / 1e6).toFixed(2)),
    p99_ms: Number((entry.hist.percentile(99) / 1e6).toFixed(2)),
    burn_rate: burnRate,
    event_loop_p99_ms: getEldLagMs(),
  };
}

export function ensureTokenRoiSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_token_roi_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_utc TEXT NOT NULL,
      lane TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      tool_name TEXT,
      tool_failed INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      verified_merged INTEGER NOT NULL DEFAULT 0,
      pcma_cause TEXT NOT NULL
    ) STRICT;
  `);
}

function classifyPcmaCause(p) {
  if (p.compacted) return 'COMPACTION_CACHE_BUST';
  if (p.prev_sys_hash && p.sys_hash && p.prev_sys_hash !== p.sys_hash) return 'SYSTEM_PROMPT_MUTATED';
  if (p.prev_tools_hash && p.tools_hash && p.prev_tools_hash !== p.tools_hash) return 'TOOL_SCHEMA_REORDERED';
  if (Number(p.idle_gap_sec || 0) > 300 && Number(p.cached_tokens || 0) === 0) return 'TTL_EXPIRED';
  return 'CACHE_HIT';
}

export function hasTokenRoiTable(db) {
  return Boolean(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'p_token_roi_turns'").get());
}

export function requirePackDb(payload, capabilityName = 'perf-optimizer') {
  const db = payload?.db;
  if (!db || typeof db.prepare !== 'function') throw new Error(`db handle is required for ${capabilityName}`);
  return db;
}

export function handleTokenRoi(payload = {}) {
  const db = requirePackDb(payload, 'perf-optimizer:token-roi');
  const { action = 'summary' } = payload;

  if (action === 'record_turn') {
    ensureTokenRoiSchema(db);
    const cause = classifyPcmaCause(payload);
    db.prepare(`
      INSERT INTO p_token_roi_turns (
        ts_utc, lane, pack_id, tool_name, tool_failed,
        input_tokens, cached_tokens, output_tokens, cost_usd, verified_merged, pcma_cause
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      new Date().toISOString(),
      String(payload.lane || 'unknown'),
      String(payload.pack_id || 'kernel'),
      payload.tool_name ? String(payload.tool_name) : null,
      payload.tool_failed ? 1 : 0,
      Math.max(0, Math.trunc(Number(payload.input_tokens || 0))),
      Math.max(0, Math.trunc(Number(payload.cached_tokens || 0))),
      Math.max(0, Math.trunc(Number(payload.output_tokens || 0))),
      Math.max(0, Number(payload.cost_usd || 0)),
      payload.verified_merged ? 1 : 0,
      cause,
    );
    return { ok: true, pcma_cause: cause };
  }

  // Read-only summary: zero DDL writes if table does not exist yet
  if (!hasTokenRoiTable(db)) {
    return {
      ok: true,
      turns: 0,
      total_cost_usd: 0,
      verified_merged_count: 0,
      cpvp_usd: null,
      pcma_counts: {},
      tefi_by_tool: {},
      domain_epochs: { ...DOMAIN_EPOCHS },
    };
  }

  const agg = db.prepare(`
    SELECT
      COUNT(*) AS turns,
      COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
      COALESCE(SUM(verified_merged), 0) AS merged_count
    FROM p_token_roi_turns
  `).get();

  const pcmaCounts = {};
  for (const r of db.prepare('SELECT pcma_cause, COUNT(*) AS cnt FROM p_token_roi_turns GROUP BY pcma_cause').all()) {
    pcmaCounts[r.pcma_cause] = Number(r.cnt);
  }

  const tefiByTool = {};
  const toolRows = db.prepare(`
    SELECT
      tool_name,
      COUNT(*) AS calls,
      SUM(CASE WHEN tool_failed = 1 THEN (input_tokens + output_tokens) ELSE 0 END) AS failed_tokens
    FROM p_token_roi_turns
    WHERE tool_name IS NOT NULL
    GROUP BY tool_name
  `).all();
  for (const tr of toolRows) {
    tefiByTool[tr.tool_name] = Math.round(Number(tr.failed_tokens || 0) / Math.max(1, Number(tr.calls || 1)));
  }

  const totalCost = Number(Number(agg.total_cost_usd || 0).toFixed(6));
  const merged = Number(agg.merged_count || 0);
  return {
    ok: true,
    turns: Number(agg.turns || 0),
    total_cost_usd: totalCost,
    verified_merged_count: merged,
    cpvp_usd: merged > 0 ? Number((totalCost / merged).toFixed(6)) : null,
    pcma_counts: pcmaCounts,
    tefi_by_tool: tefiByTool,
    domain_epochs: { ...DOMAIN_EPOCHS },
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('perf-optimizer:record-latency', recordRouteLatency, { privileged: true });
  registerCapability('perf-optimizer:token-roi', handleTokenRoi, { privileged: false });
  registerCapability('perf-optimizer:dirty-epoch', bumpDomainEpoch, { privileged: true });
}
