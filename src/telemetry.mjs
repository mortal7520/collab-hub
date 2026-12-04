/**
 * Real telemetry, token usage, per-channel Bayesian-damped recency reliability, & soft circuit-breaker
 * analytics computed directly from SQLite `tasks` ledger.
 *
 * v1.4.0 invariants (verified with Codex Desktop):
 * - Isolates reliability scoring by `(member, channel)` so `claude-cli` 429/errors NEVER penalize
 *   `claude` `desktop-native` sessions!
 * - `stalled` / `uncertain` / `needs_input` count in `effective_attempts` (`0.25w` failure weight
 *   for stalls, `1.0w` for confirmed failures) so chronically stalling agents cannot report 100% success.
 * - Operator `cancelled` tasks and upstream `429` rate-limit errors are excluded from reliability delta
 *   (429 is handled by per-channel cooldown, not permanent reliability starvation).
 * - Bayesian-damped 7-day exponential decay: `Δ = round(8 * ((4 + S) / (8 + S + F) - 0.5))`,
 *   naturally bounded in `[-4..+4]` (preserving the 10-point `online` vs `idle` routing margin)
 *   and zero on cold-start!
 */
import { getGraphReadVersion, getPreparedStmt } from './db.mjs';

const HALF_LIFE_MS = 7 * 86400 * 1000;
const CIRCUIT_WINDOW_MS = 6 * 3600 * 1000;
const MAX_SAMPLES_PER_BUCKET = 100;

const TELEMETRY_CACHE = new WeakMap();

function makeBucket(member, channel = null) {
  return {
    member,
    channel,
    total: 0,
    completed: 0,
    failed: 0,
    stalled: 0,
    cancelled: 0,
    active: 0,
    rate_limited: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    cached_tokens: 0,
    cache_creation_tokens: 0,
    total_input_tokens: 0,
    total_tokens: 0,
    latencies_ms: [],
    weighted_ok: 0,
    weighted_fail: 0,
    recent_streak_bad: 0,
    streak_broken: false,
    samples_counted: 0,
    models: Object.create(null),
  };
}

function tokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function freezeReport(object) {
  for (const value of Object.values(object)) {
    if (value && typeof value === 'object') freezeReport(value);
  }
  return Object.freeze(object);
}

function parseTaskMetrics(row, nowMs) {
  const createdMs = Date.parse(row.created_at);
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
  const decayWeight = Math.pow(0.5, ageMs / HALF_LIFE_MS);
  const is429 = Boolean(row.error_code && /429|RATE_LIMIT|QUOTA/i.test(row.error_code));
  const metrics = { row, createdMs, ageMs, decayWeight, is429 };
  if (!row.evidence_json) return metrics;
  try {
    const ev = JSON.parse(row.evidence_json);
    const usage = ev?.usage;
    if (!usage || typeof usage !== 'object') return metrics;
    const prompt = tokenCount(usage.prompt_tokens || usage.input_tokens);
    const completion = tokenCount(usage.completion_tokens || usage.output_tokens);
    const cached = tokenCount(usage.cache_read_input_tokens ?? usage.cached_tokens
      ?? usage.cached_input_tokens ?? usage.prompt_tokens_details?.cached_tokens);
    const cacheCreation = tokenCount(usage.cache_creation_input_tokens);
    const anthropicCache = usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null;
    const input = anthropicCache ? prompt + cached + cacheCreation : Math.max(prompt, cached);
    const total = tokenCount(usage.total_tokens) || input + completion;
    metrics.model = String(ev.model || usage.model || '').trim().slice(0, 64) || '__default__';
    metrics.tokens = {
      prompt_tokens: prompt,
      completion_tokens: completion,
      cached_tokens: cached,
      cache_creation_tokens: cacheCreation,
      total_input_tokens: input,
      total_tokens: total,
    };
  } catch { /* ignore malformed evidence */ }
  return metrics;
}

function accumulateRow(bucket, { row: r, createdMs, ageMs, decayWeight, is429, model, tokens }) {
  bucket.total += 1;
  if (tokens) {
    const m = bucket.models[model] ??= {
      prompt_tokens: 0,
      completion_tokens: 0,
      cached_tokens: 0,
      cache_creation_tokens: 0,
      total_input_tokens: 0,
      total_tokens: 0,
      runs: 0,
    };
    m.runs += 1;
    for (const key of Object.keys(tokens)) {
      const value = tokens[key];
      if (Number.isFinite(value) && value > 0) {
        bucket[key] += value;
        m[key] += value;
      }
    }
  }

  if (is429) bucket.rate_limited += 1;

  const withinCap = bucket.samples_counted < MAX_SAMPLES_PER_BUCKET;

  if (r.state === 'completed') {
    bucket.completed += 1;
    if (withinCap) {
      bucket.weighted_ok += decayWeight;
      bucket.samples_counted += 1;
    }
    bucket.streak_broken = true;
    const end = Date.parse(r.completed_at || r.updated_at);
    if (Number.isFinite(createdMs) && Number.isFinite(end) && end >= createdMs) {
      bucket.latencies_ms.push(end - createdMs);
    }
  } else if (r.state === 'failed') {
    bucket.failed += 1;
    // Exclude 429 quota failures from reliability_delta (already governed by per-channel cooldown)
    if (!is429 && withinCap) {
      bucket.weighted_fail += decayWeight;
      bucket.samples_counted += 1;
    }
    if (!is429 && !bucket.streak_broken && ageMs <= CIRCUIT_WINDOW_MS) {
      bucket.recent_streak_bad += 1;
    }
  } else if (['stalled', 'uncertain'].includes(r.state)) {
    bucket.stalled += 1;
    if (withinCap) {
      bucket.weighted_fail += decayWeight * 0.25;
      bucket.samples_counted += 1;
    }
    if (!bucket.streak_broken && ageMs <= CIRCUIT_WINDOW_MS) {
      bucket.recent_streak_bad += 1;
    }
  } else if (r.state === 'needs_input') {
    // Waiting on human approval/input is NOT an agent reliability failure
    bucket.stalled += 1;
  } else if (r.state === 'cancelled') {
    bucket.cancelled += 1;
  } else if (['running', 'dispatching', 'dispatched'].includes(r.state)) {
    bucket.active += 1;
  }
}

function finalizeBucket(m) {
  const effectiveAttempts = m.completed + m.failed + m.stalled;
  const successRate = effectiveAttempts > 0 ? Number((m.completed / effectiveAttempts).toFixed(3)) : null;
  const weightedDenom = m.weighted_ok + m.weighted_fail;
  const weightedSuccess = weightedDenom > 0 ? Number((m.weighted_ok / weightedDenom).toFixed(3)) : null;
  const avgLatencyMs = m.latencies_ms.length > 0
    ? Math.round(m.latencies_ms.reduce((a, b) => a + b, 0) / m.latencies_ms.length)
    : null;
  const cacheHitRatePct = m.total_input_tokens > 0
    ? Number(Math.min(100, (m.cached_tokens / m.total_input_tokens) * 100).toFixed(1))
    : 0;

  // Bayesian-damped recency delta: Δ = round(8 * ((4 + S) / (8 + S + F) - 0.5))
  // Cold-start => 0; preserves the 10-point online vs idle routing margin.
  let reliabilityDelta = 0;
  if (weightedDenom > 0) {
    const posterior = (4 + m.weighted_ok) / (8 + m.weighted_ok + m.weighted_fail);
    reliabilityDelta = Math.round((posterior - 0.5) * 8);
    // Ensure clean attributable streaks of >=2 successes get >= +1, and attributable failures get <= -1
    if (reliabilityDelta === 0 && m.weighted_ok >= 1.5 && m.weighted_fail === 0) reliabilityDelta = 1;
    if (reliabilityDelta === 0 && m.weighted_fail >= 1.5 && m.weighted_ok === 0) reliabilityDelta = -1;
  }

  const circuitState = m.recent_streak_bad >= 3
    ? 'open'
    : (m.recent_streak_bad === 2 ? 'half_open' : 'closed');

  return {
    member: m.member,
    ...(m.channel ? { channel: m.channel } : {}),
    total: m.total,
    completed: m.completed,
    failed: m.failed,
    stalled: m.stalled,
    cancelled: m.cancelled,
    active: m.active,
    effective_attempts: effectiveAttempts,
    rate_limited: m.rate_limited,
    prompt_tokens: m.prompt_tokens,
    completion_tokens: m.completion_tokens,
    cached_tokens: m.cached_tokens,
    cache_creation_tokens: m.cache_creation_tokens,
    total_input_tokens: m.total_input_tokens,
    cache_hit_rate_pct: cacheHitRatePct,
    total_tokens: m.total_tokens,
    success_rate: successRate,
    weighted_success_rate: weightedSuccess,
    avg_latency_ms: avgLatencyMs,
    reliability_delta: reliabilityDelta,
    circuit_state: circuitState,
    recent_streak_bad: m.recent_streak_bad,
    models: Object.fromEntries(Object.entries(m.models)),
  };
}

const READ_TASK_TELEMETRY = `
  SELECT member, channel, state, error_code, evidence_json, created_at, completed_at, updated_at
  FROM tasks
  WHERE created_at >= ?
  ORDER BY created_at DESC
`;
const MS_PER_DAY = 86400000;

export function computeAgentTelemetry(db, { days = 30 } = {}) {
  return structuredClone(computeTelemetryWindows(db, [days]).values().next().value);
}

// Report keys use the normalized day count, and the report values are read-only.
export function computeTelemetryWindows(db, daysList) {
  const now = Date.now();
  const version = getGraphReadVersion(db);
  const sig = version && version + ':' + Math.floor(now / 10000);
  let cached = TELEMETRY_CACHE.get(db);
  if (sig && cached?.sig !== sig) {
    cached = { sig, windows: new Map() };
    TELEMETRY_CACHE.set(db, cached);
  }
  const days = [...new Set(daysList.map(day => Math.max(1, Math.min(365, Number(day) || 30))))];
  const windows = new Map();
  const missing = days.filter(day => !sig || !cached.windows.has(day));
  if (missing.length) {
    const cutoff = day => new Date(now - day * MS_PER_DAY).toISOString();
    const cutoffs = missing.map(cutoff);
    const columns = missing.map((_, index) => `created_at >= ? AS window_${index}`).join(', ');
    // Let SQLite retain the ledger's comparison rules for every window.
    const prepare = sql => sig ? getPreparedStmt(db, sql) : db.prepare(sql);
    const shared = missing.length > 1
      ? prepare(READ_TASK_TELEMETRY.replace('updated_at', 'updated_at, ' + columns))
        .all(...cutoffs, cutoff(Math.max(...missing))).map(row => parseTaskMetrics(row, now))
      : null;
    for (const [index, day] of missing.entries()) {
      const rows = shared ? shared.filter(metrics => metrics.row['window_' + index])
        : prepare(READ_TASK_TELEMETRY).all(cutoffs[index]).map(row => parseTaskMetrics(row, now));
      const result = freezeReport(summarizeTelemetry(rows, day));
      if (sig && cached.windows.size < 32) cached.windows.set(day, result);
      windows.set(day, result);
    }
  }
  return new Map(days.map(day => [day, windows.get(day) ?? cached.windows.get(day)]));
}

function summarizeTelemetry(rows, windowDays) {
  const byMember = new Map();
  const byChannel = new Map();
  let totalTokensAll = 0;
  let totalCachedAll = 0;
  let totalCacheCreateAll = 0;
  let totalInputAll = 0;

  for (const metrics of rows) {
    const r = metrics.row;
    if (!byMember.has(r.member)) byMember.set(r.member, makeBucket(r.member));
    const mb = byMember.get(r.member);
    const prevTok = mb.total_tokens;
    const prevCached = mb.cached_tokens;
    const prevCreate = mb.cache_creation_tokens;
    const prevIn = mb.total_input_tokens;
    accumulateRow(mb, metrics);
    totalTokensAll += (mb.total_tokens - prevTok);
    totalCachedAll += (mb.cached_tokens - prevCached);
    totalCacheCreateAll += (mb.cache_creation_tokens - prevCreate);
    totalInputAll += (mb.total_input_tokens - prevIn);

    const chanKey = `${r.member}::${r.channel || 'default'}`;
    if (!byChannel.has(chanKey)) byChannel.set(chanKey, makeBucket(r.member, r.channel || 'default'));
    accumulateRow(byChannel.get(chanKey), metrics);
  }

  const agents = [];
  let totalAll = 0;
  let completedAll = 0;
  for (const [member, m] of byMember.entries()) {
    totalAll += m.total;
    completedAll += m.completed;
    agents.push([member, finalizeBucket(m)]);
  }

  return {
    window_days: windowDays,
    total_tasks: totalAll,
    completed_tasks: completedAll,
    total_tokens: totalTokensAll,
    cached_tokens: totalCachedAll,
    cache_creation_tokens: totalCacheCreateAll,
    total_input_tokens: totalInputAll,
    cache_hit_rate_pct: totalInputAll > 0 ? Number(Math.min(100, (totalCachedAll / totalInputAll) * 100).toFixed(1)) : 0,
    overall_success_rate: totalAll > 0 ? Number((completedAll / totalAll).toFixed(3)) : null,
    agents: Object.fromEntries(agents),
    channels: Object.fromEntries(Array.from(byChannel, ([key, bucket]) => [key, finalizeBucket(bucket)])),
  };
}
