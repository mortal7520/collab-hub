/**
 * Real telemetry, token usage, per-channel Bayesian-damped recency reliability, & soft circuit-breaker analytics.
 */
import { getGraphReadVersion, getPreparedStmt } from './db.mjs';
import { clampInt } from './kernel/util.mjs';

const HALF_LIFE_MS = 7 * 86400 * 1000;
const CIRCUIT_WINDOW_MS = 6 * 3600 * 1000;
const MAX_SAMPLES_PER_BUCKET = 100;
const MS_PER_DAY = 86400000;
const TELEMETRY_CACHE = new WeakMap();
const READ_TASK_TELEMETRY = `
  SELECT member, channel, state, error_code, evidence_json, created_at, completed_at, updated_at
  FROM tasks WHERE created_at >= ? ORDER BY created_at DESC
`;

const tokenCount = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

function makeBucket(member, channel = null) {
  return {
    member, channel, total: 0, completed: 0, failed: 0, stalled: 0, cancelled: 0, active: 0, rate_limited: 0,
    prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, cache_creation_tokens: 0, total_input_tokens: 0, total_tokens: 0,
    latencies_ms: [], weighted_ok: 0, weighted_fail: 0, recent_streak_bad: 0, streak_broken: false, samples_counted: 0,
    models: Object.create(null),
  };
}

function freezeReport(object) {
  for (const v of Object.values(object)) if (v && typeof v === 'object') freezeReport(v);
  return Object.freeze(object);
}

function parseTaskMetrics(row, nowMs) {
  const createdMs = Date.parse(row.created_at);
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
  const metrics = {
    row, createdMs, ageMs, decayWeight: Math.pow(0.5, ageMs / HALF_LIFE_MS),
    is429: Boolean(row.error_code && /429|RATE_LIMIT|QUOTA/i.test(row.error_code)),
  };
  if (!row.evidence_json) return metrics;
  try {
    const ev = JSON.parse(row.evidence_json);
    const usage = ev?.usage;
    if (!usage || typeof usage !== 'object') return metrics;
    const prompt = tokenCount(usage.prompt_tokens || usage.input_tokens);
    const completion = tokenCount(usage.completion_tokens || usage.output_tokens);
    const cached = tokenCount(usage.cache_read_input_tokens ?? usage.cached_tokens ?? usage.cached_input_tokens ?? usage.prompt_tokens_details?.cached_tokens);
    const cacheCreation = tokenCount(usage.cache_creation_input_tokens);
    const anthropicCache = usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null;
    const input = anthropicCache ? prompt + cached + cacheCreation : Math.max(prompt, cached);
    metrics.model = String(ev.model || usage.model || '').trim().slice(0, 64) || '__default__';
    metrics.tokens = {
      prompt_tokens: prompt, completion_tokens: completion, cached_tokens: cached,
      cache_creation_tokens: cacheCreation, total_input_tokens: input,
      total_tokens: tokenCount(usage.total_tokens) || input + completion,
    };
  } catch { /* ignore malformed evidence */ }
  return metrics;
}

function accumulateRow(bucket, { row: r, createdMs, ageMs, decayWeight, is429, model, tokens }) {
  bucket.total += 1;
  if (tokens) {
    const m = bucket.models[model] ??= {
      prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0,
      cache_creation_tokens: 0, total_input_tokens: 0, total_tokens: 0, runs: 0,
    };
    m.runs += 1;
    for (const [k, v] of Object.entries(tokens)) if (Number.isFinite(v) && v > 0) { bucket[k] += v; m[k] += v; }
  }
  if (is429) bucket.rate_limited += 1;
  const withinCap = bucket.samples_counted < MAX_SAMPLES_PER_BUCKET;

  if (r.state === 'completed') {
    bucket.completed += 1;
    if (withinCap) { bucket.weighted_ok += decayWeight; bucket.samples_counted += 1; }
    bucket.streak_broken = true;
    const end = Date.parse(r.completed_at || r.updated_at);
    if (Number.isFinite(createdMs) && Number.isFinite(end) && end >= createdMs) bucket.latencies_ms.push(end - createdMs);
  } else if (r.state === 'failed') {
    bucket.failed += 1;
    if (!is429 && withinCap) { bucket.weighted_fail += decayWeight; bucket.samples_counted += 1; }
    if (!is429 && !bucket.streak_broken && ageMs <= CIRCUIT_WINDOW_MS) bucket.recent_streak_bad += 1;
  } else if (r.state === 'stalled' || r.state === 'uncertain') {
    bucket.stalled += 1;
    if (withinCap) { bucket.weighted_fail += decayWeight * 0.25; bucket.samples_counted += 1; }
    if (!bucket.streak_broken && ageMs <= CIRCUIT_WINDOW_MS) bucket.recent_streak_bad += 1;
  } else if (r.state === 'needs_input') {
    bucket.stalled += 1;
  } else if (r.state === 'cancelled') {
    bucket.cancelled += 1;
  } else if (r.state === 'running' || r.state === 'dispatching' || r.state === 'dispatched') {
    bucket.active += 1;
  }
}

function finalizeBucket(m) {
  const effectiveAttempts = m.completed + m.failed + m.stalled;
  const weightedDenom = m.weighted_ok + m.weighted_fail;
  let reliabilityDelta = 0;
  if (weightedDenom > 0) {
    reliabilityDelta = Math.round(((4 + m.weighted_ok) / (8 + weightedDenom) - 0.5) * 8);
    if (reliabilityDelta === 0 && m.weighted_ok >= 1.5 && m.weighted_fail === 0) reliabilityDelta = 1;
    if (reliabilityDelta === 0 && m.weighted_fail >= 1.5 && m.weighted_ok === 0) reliabilityDelta = -1;
  }
  return {
    member: m.member, ...(m.channel ? { channel: m.channel } : {}),
    total: m.total, completed: m.completed, failed: m.failed, stalled: m.stalled, cancelled: m.cancelled, active: m.active,
    effective_attempts: effectiveAttempts, rate_limited: m.rate_limited,
    prompt_tokens: m.prompt_tokens, completion_tokens: m.completion_tokens, cached_tokens: m.cached_tokens,
    cache_creation_tokens: m.cache_creation_tokens, total_input_tokens: m.total_input_tokens,
    cache_hit_rate_pct: m.total_input_tokens > 0 ? Number(Math.min(100, (m.cached_tokens / m.total_input_tokens) * 100).toFixed(1)) : 0,
    total_tokens: m.total_tokens,
    success_rate: effectiveAttempts > 0 ? Number((m.completed / effectiveAttempts).toFixed(3)) : null,
    weighted_success_rate: weightedDenom > 0 ? Number((m.weighted_ok / weightedDenom).toFixed(3)) : null,
    avg_latency_ms: m.latencies_ms.length > 0 ? Math.round(m.latencies_ms.reduce((a, b) => a + b, 0) / m.latencies_ms.length) : null,
    reliability_delta: reliabilityDelta,
    circuit_state: m.recent_streak_bad >= 3 ? 'open' : (m.recent_streak_bad === 2 ? 'half_open' : 'closed'),
    recent_streak_bad: m.recent_streak_bad,
    models: Object.fromEntries(Object.entries(m.models)),
  };
}

export function computeAgentTelemetry(db, { days = 30 } = {}) {
  return structuredClone(computeTelemetryWindows(db, [days]).values().next().value);
}

export function computeTelemetryWindows(db, daysList) {
  const now = Date.now();
  const version = getGraphReadVersion(db, ['tasks']);
  const sig = version && `${version}:${Math.floor(now / 10000)}`;
  let cached = TELEMETRY_CACHE.get(db);
  if (sig && cached?.sig !== sig) {
    cached = { sig, windows: new Map() };
    TELEMETRY_CACHE.set(db, cached);
  }
  const days = [...new Set(daysList.map((d) => clampInt(d, 1, 365, 30)))];
  const windows = new Map();
  const missing = days.filter((d) => !sig || !cached.windows.has(d));
  if (missing.length) {
    const cutoff = (d) => new Date(now - d * MS_PER_DAY).toISOString();
    const cutoffs = missing.map(cutoff);
    const cols = missing.map((_, i) => `created_at >= ? AS window_${i}`).join(', ');
    const prepare = (sql) => (sig ? getPreparedStmt(db, sql) : db.prepare(sql));
    const shared = missing.length > 1
      ? prepare(READ_TASK_TELEMETRY.replace('updated_at', `updated_at, ${cols}`)).all(...cutoffs, cutoff(Math.max(...missing))).map((r) => parseTaskMetrics(r, now))
      : null;
    for (const [i, day] of missing.entries()) {
      const rows = shared ? shared.filter((m) => m.row[`window_${i}`]) : prepare(READ_TASK_TELEMETRY).all(cutoffs[i]).map((r) => parseTaskMetrics(r, now));
      const result = freezeReport(summarizeTelemetry(rows, day));
      if (sig && cached.windows.size < 32) cached.windows.set(day, result);
      windows.set(day, result);
    }
  }
  return new Map(days.map((d) => [d, windows.get(d) ?? cached.windows.get(d)]));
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
    let mb = byMember.get(r.member);
    if (!mb) byMember.set(r.member, (mb = makeBucket(r.member)));
    const pTok = mb.total_tokens;
    const pCache = mb.cached_tokens;
    const pCreate = mb.cache_creation_tokens;
    const pIn = mb.total_input_tokens;
    accumulateRow(mb, metrics);
    totalTokensAll += mb.total_tokens - pTok;
    totalCachedAll += mb.cached_tokens - pCache;
    totalCacheCreateAll += mb.cache_creation_tokens - pCreate;
    totalInputAll += mb.total_input_tokens - pIn;

    const chanKey = `${r.member}::${r.channel || 'default'}`;
    let cb = byChannel.get(chanKey);
    if (!cb) byChannel.set(chanKey, (cb = makeBucket(r.member, r.channel || 'default')));
    accumulateRow(cb, metrics);
  }

  let totalAll = 0;
  let completedAll = 0;
  const agents = [];
  for (const [member, m] of byMember.entries()) {
    totalAll += m.total;
    completedAll += m.completed;
    agents.push([member, finalizeBucket(m)]);
  }
  return {
    window_days: windowDays, total_tasks: totalAll, completed_tasks: completedAll,
    total_tokens: totalTokensAll, cached_tokens: totalCachedAll,
    cache_creation_tokens: totalCacheCreateAll, total_input_tokens: totalInputAll,
    cache_hit_rate_pct: totalInputAll > 0 ? Number(Math.min(100, (totalCachedAll / totalInputAll) * 100).toFixed(1)) : 0,
    overall_success_rate: totalAll > 0 ? Number((completedAll / totalAll).toFixed(3)) : null,
    agents: Object.fromEntries(agents),
    channels: Object.fromEntries(Array.from(byChannel, ([k, b]) => [k, finalizeBucket(b)])),
  };
}
