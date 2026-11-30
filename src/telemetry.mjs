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
    models: {},
  };
}

function accumulateRow(bucket, r, nowMs) {
  bucket.total += 1;
  const createdMs = Date.parse(r.created_at);
  const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
  const decayWeight = Math.pow(0.5, ageMs / HALF_LIFE_MS);

  if (r.evidence_json) {
    try {
      const ev = JSON.parse(r.evidence_json);
      const u = ev?.usage;
      if (u && typeof u === 'object') {
        const pt = Number(u.prompt_tokens || u.input_tokens || 0);
        const ct = Number(u.completion_tokens || u.output_tokens || 0);
        const hasAnthropicCache = u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null;
        const cRead = Math.max(0, Number(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cached_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) || 0);
        const cCreate = Math.max(0, Number(u.cache_creation_input_tokens || 0) || 0);
        const inTotal = hasAnthropicCache
          ? (Math.max(0, pt) + cRead + cCreate)
          : Math.max(0, pt, cRead);
        const tt = Number(u.total_tokens || (inTotal + Math.max(0, ct)));
        const rawModel = String(ev?.model || u?.model || '').trim().slice(0, 64);
        const modelKey = rawModel || '__default__';
        const mBucket = bucket.models[modelKey] || (bucket.models[modelKey] = {
          prompt_tokens: 0,
          completion_tokens: 0,
          cached_tokens: 0,
          cache_creation_tokens: 0,
          total_input_tokens: 0,
          total_tokens: 0,
          runs: 0,
        });
        mBucket.runs += 1;
        const cReadClamped = hasAnthropicCache ? cRead : Math.min(inTotal, cRead);
        if (Number.isFinite(pt) && pt > 0) {
          bucket.prompt_tokens += pt;
          mBucket.prompt_tokens += pt;
        }
        if (Number.isFinite(ct) && ct > 0) {
          bucket.completion_tokens += ct;
          mBucket.completion_tokens += ct;
        }
        if (Number.isFinite(cRead) && cRead > 0) {
          bucket.cached_tokens += cReadClamped;
          mBucket.cached_tokens += cReadClamped;
        }
        if (Number.isFinite(cCreate) && cCreate > 0) {
          bucket.cache_creation_tokens += cCreate;
          mBucket.cache_creation_tokens += cCreate;
        }
        if (Number.isFinite(inTotal) && inTotal > 0) {
          bucket.total_input_tokens += inTotal;
          mBucket.total_input_tokens += inTotal;
        }
        if (Number.isFinite(tt) && tt > 0) {
          bucket.total_tokens += tt;
          mBucket.total_tokens += tt;
        }
      }
    } catch { /* ignore malformed evidence */ }
  }

  const is429 = Boolean(r.error_code && /429|RATE_LIMIT|QUOTA/i.test(r.error_code));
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
    models: m.models || {},
  };
}

function readTelemetryCacheSig(db, nowMs) {
  try {
    if (!db || db.isOpen === false || db.isTransaction) return null;
    const prep = db.__origPrepare || db.prepare.bind(db);
    const dv = Number(prep('PRAGMA data_version').get()?.data_version ?? 0);
    const tc = Number(prep('SELECT total_changes() AS c').get()?.c ?? 0);
    return `${dv}:${tc}:${Math.floor(nowMs / 10000)}`;
  } catch {
    return null;
  }
}

export function computeAgentTelemetry(db, { days = 30 } = {}) {
  const nowMs = Date.now();
  const windowDays = Math.max(1, Math.min(365, Number(days) || 30));
  const sig = readTelemetryCacheSig(db, nowMs);
  if (sig) {
    let byWin = TELEMETRY_CACHE.get(db);
    const hit = byWin?.get(windowDays);
    if (hit && hit.sig === sig) {
      return hit.result;
    }
  }

  const sinceIso = new Date(nowMs - windowDays * 86400 * 1000).toISOString();
  const rows = db.prepare(`
    SELECT member, channel, state, error_code, evidence_json, created_at, completed_at, updated_at
    FROM tasks
    WHERE created_at >= ?
    ORDER BY created_at DESC
  `).all(sinceIso);

  const byMember = new Map();
  const byChannel = new Map();
  let totalTokensAll = 0;
  let totalCachedAll = 0;
  let totalCacheCreateAll = 0;
  let totalInputAll = 0;

  for (const r of rows) {
    if (!byMember.has(r.member)) byMember.set(r.member, makeBucket(r.member));
    const mb = byMember.get(r.member);
    const prevTok = mb.total_tokens;
    const prevCached = mb.cached_tokens;
    const prevCreate = mb.cache_creation_tokens;
    const prevIn = mb.total_input_tokens;
    accumulateRow(mb, r, nowMs);
    totalTokensAll += (mb.total_tokens - prevTok);
    totalCachedAll += (mb.cached_tokens - prevCached);
    totalCacheCreateAll += (mb.cache_creation_tokens - prevCreate);
    totalInputAll += (mb.total_input_tokens - prevIn);

    const chanKey = `${r.member}::${r.channel || 'default'}`;
    if (!byChannel.has(chanKey)) byChannel.set(chanKey, makeBucket(r.member, r.channel || 'default'));
    accumulateRow(byChannel.get(chanKey), r, nowMs);
  }

  const agents = {};
  let totalAll = 0;
  let completedAll = 0;
  for (const [member, m] of byMember.entries()) {
    totalAll += m.total;
    completedAll += m.completed;
    agents[member] = finalizeBucket(m);
  }

  const channels = {};
  for (const [chanKey, b] of byChannel.entries()) {
    channels[chanKey] = finalizeBucket(b);
  }

  const result = {
    window_days: windowDays,
    total_tasks: totalAll,
    completed_tasks: completedAll,
    total_tokens: totalTokensAll,
    cached_tokens: totalCachedAll,
    cache_creation_tokens: totalCacheCreateAll,
    total_input_tokens: totalInputAll,
    cache_hit_rate_pct: totalInputAll > 0 ? Number(Math.min(100, (totalCachedAll / totalInputAll) * 100).toFixed(1)) : 0,
    overall_success_rate: totalAll > 0 ? Number((completedAll / totalAll).toFixed(3)) : null,
    agents,
    channels,
  };
  if (sig) {
    let byWin = TELEMETRY_CACHE.get(db);
    if (!byWin) {
      byWin = new Map();
      TELEMETRY_CACHE.set(db, byWin);
    }
    byWin.set(windowDays, { sig, result });
  }
  return result;
}
