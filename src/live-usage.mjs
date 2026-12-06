import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nowIso } from './kernel/util.mjs';
import { computeTelemetryWindows } from './telemetry.mjs';

const DEFAULT_CACHE_TTL_MS = 15000, SEVEN_DAYS_MS = 7 * 86400 * 1000, ONE_DAY_MS = 86400 * 1000;
const scanCacheByHome = new Map();

const MODEL_RATES = [
  [/opus/i, 15, 75, 1.5], [/sonnet|claude/i, 3, 15, 0.3], [/haiku/i, 0.8, 4, 0.08], [/gpt-5|o3|o4|codex/i, 2.5, 10, 0.625],
  [/gpt-4\.1|gpt-4o/i, 2, 8, 0.5], [/gemini.*pro/i, 1.25, 10, 0.31], [/gemini/i, 0.35, 1.5, 0.09],
  [/deepseek/i, 0.55, 2.19, 0.14], [/qwen|llama|mistral|ollama|gemma|local/i, 0, 0, 0],
];
const CLIENT_ID_RULES = [
  [/claude[-_\s]?code.*/, 'claude-code'], [/claude[-_\s]?desktop.*/, 'claude-desktop'], [/codex.*/, 'codex'],
  [/^(?:antigravity|agy).*/, 'antigravity'], [/cursor.*/, 'cursor'], [/windsurf.*/, 'windsurf'],
  [/vscode|visual studio code|copilot.*/, 'vscode'], [/cline.*/, 'cline'], [/roo.*/, 'roo-code'],
  [/opencode.*/, 'opencode'], [/zed.*/, 'zed'], [/continue.*/, 'continue'], [/kiro.*/, 'kiro'], [/gemini.*/, 'gemini-cli'],
];
const ZERO_METRICS = Object.freeze({
  today_tokens: 0, total_7d_tokens: 0, input_tokens: 0, output_tokens: 0, cached_tokens: 0,
  cache_creation_tokens: 0, est_cost_usd_today: 0, est_cost_usd_7d: 0, est_cache_savings_usd_7d: 0,
});
const LOCAL_SUM_KEYS = ['sessions_7d', ...Object.keys(ZERO_METRICS)];
const TOTAL_SUM_KEYS = [...Object.keys(ZERO_METRICS).filter((k) => k !== 'output_tokens'), 'tokens_per_min', 'mcp_calls'];
const ZERO_AGENT_ROW = Object.freeze({
  status: 'idle', transport: null, profile: null, last_tool: null, last_model: null, mcp_calls: 0, mcp_errors: 0,
  est_mcp_tokens: 0, task_runs: 0, task_active: 0, task_tokens: 0, ...ZERO_METRICS,
  cache_hit_rate_pct: 0, tokens_per_mcp_call: 0, token_efficiency_grade: 'cold', tokens_per_min: 0, sessions_7d: 0, last_seen_at: null,
});

const posNum = (v) => Math.max(0, Number(v) || 0);
const round4 = (n) => Number(n.toFixed(4));
const pct1 = (num, den) => (den > 0 ? Number(Math.min(100, (num / den) * 100).toFixed(1)) : 0);
const startOfDayMs = (nowMs) => { const d = new Date(nowMs); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addFields = (dst, src, keys) => { for (const k of keys) dst[k] += Number(src[k] || 0); };
const sanitizeLabel = (v, maxLen = 80, fb = '') => (String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim() || fb).slice(0, maxLen);
const sanitizeModelName = (v, fb = null) => { const s = String(v ?? '').trim().slice(0, 64); return s && /^[A-Za-z0-9._:/@-]{1,64}$/.test(s) ? s : fb; };
const resolveModelRates = (model) => { const h = MODEL_RATES.find(([re]) => re.test(String(model || ''))); return h ? { input: h[1], output: h[2], cached: h[3] } : { input: 2, output: 8, cached: 0.5 }; };

const computeRatedCostUsd = (r, inT, outT, cachedT, createT) =>
  ((posNum(inT) * r.input) + (posNum(outT) * r.output) + (posNum(cachedT) * r.cached) + (posNum(createT) * r.input * 1.25)) / 1_000_000;
const computeRatedCacheSavingsUsd = (r, cachedT) => (posNum(cachedT) * Math.max(0, r.input - r.cached)) / 1_000_000;

export function estimateCostUsd(model, { inputTokens = 0, outputTokens = 0, cachedTokens = 0, cacheCreationTokens = 0 } = {}) {
  return round4(computeRatedCostUsd(resolveModelRates(model), inputTokens, outputTokens, cachedTokens, cacheCreationTokens));
}

function sumTaskLedgerModelMetrics(bucket, fallbackModel) {
  const entries = Object.entries(bucket?.models || {});
  let cost = 0, savings = 0;
  for (const [mKey, mu] of (entries.length ? entries : [['__default__', bucket || {}]])) {
    const rate = resolveModelRates(!mKey || mKey === '__default__' ? fallbackModel : mKey);
    const inM = Number(mu.total_input_tokens || mu.prompt_tokens || 0), cachedM = Number(mu.cached_tokens || 0), createM = Number(mu.cache_creation_tokens || 0);
    cost += computeRatedCostUsd(rate, Math.max(0, inM - cachedM - createM), Number(mu.completion_tokens || 0), cachedM, createM);
    savings += computeRatedCacheSavingsUsd(rate, cachedM);
  }
  return { cost, savings };
}

function normalizeClientId(clientName, fallback = 'mcp-client') {
  let mapped = String(clientName || fallback).trim().toLowerCase();
  for (const [re, rep] of CLIENT_ID_RULES) mapped = mapped.replace(re, rep);
  return (mapped.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'mcp-client').slice(0, 64);
}

const MCP_SUM_COLS = ['mcp_calls', 'mcp_errors', 'mcp_bytes_in', 'mcp_bytes_out', 'est_mcp_tokens'];
const MCP_UPSERT_SQL = `INSERT INTO client_usage_telemetry (
  client_id, client_name, client_version, transport, profile, ${MCP_SUM_COLS.join(', ')}, last_tool, last_seen_at, first_seen_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
  client_name = CASE WHEN excluded.client_name != '' THEN excluded.client_name ELSE client_usage_telemetry.client_name END,
  client_version = CASE WHEN excluded.client_version != '' THEN excluded.client_version ELSE client_usage_telemetry.client_version END,
  transport = excluded.transport, profile = excluded.profile,
  ${MCP_SUM_COLS.map((c) => `${c} = client_usage_telemetry.${c} + excluded.${c}`).join(', ')},
  last_tool = COALESCE(excluded.last_tool, client_usage_telemetry.last_tool), last_seen_at = excluded.last_seen_at`;

export function recordMcpClientActivity(db, {
  clientId = null, clientName = 'MCP Client', clientVersion = '', transport = 'stdio', profile = 'full',
  toolName = null, bytesIn = 0, bytesOut = 0, isError = false,
} = {}) {
  if (!db) return null;
  const safeId = normalizeClientId(clientId || clientName);
  if (safeId.length <= 1 || safeId === 'v') return null;
  const now = nowIso(), bIn = Math.round(posNum(bytesIn)), bOut = Math.round(posNum(bytesOut));
  try {
    db.prepare(MCP_UPSERT_SQL).run(
      safeId, sanitizeLabel(clientName, 80, safeId), sanitizeLabel(clientVersion, 40, ''),
      transport === 'http' ? 'http' : 'stdio', sanitizeLabel(profile, 24, 'full'),
      toolName ? 1 : 0, toolName && isError ? 1 : 0, bIn, bOut,
      toolName ? Math.max(1, Math.round((bIn + bOut) / 4)) : 0,
      toolName ? (sanitizeLabel(toolName, 64, '') || null) : null, now, now,
    );
    return safeId;
  } catch { /* ignore telemetry write failure */ return null; }
}

function isInsideCanonicalRoot(canonicalRoot, targetPath) {
  try {
    const rel = path.relative(canonicalRoot, fs.realpathSync(targetPath));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch { /* ignore */ return false; }
}

function collectRecentFiles(rootDir, { ext = '.jsonl', cutoffMs = 0, maxDepth = 4, maxFiles = 24, maxEntries = 600 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync(rootDir); } catch { /* ignore */ return out; }
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= maxFiles * 3 || visited >= maxEntries) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* ignore */ return; }
    for (const ent of ents) {
      if (visited++ >= maxEntries) break;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(ext)) {
        try {
          const st = fs.lstatSync(full);
          if (st.isFile() && !st.isSymbolicLink() && st.mtimeMs >= cutoffMs && st.size > 0 && isInsideCanonicalRoot(canonicalRoot, full)) {
            out.push({ path: full, root: canonicalRoot, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch { /* ignore unreadable */ }
      }
    }
  };
  walk(canonicalRoot, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

function readBoundedTail(filePath, size, maxBytes, canonicalRoot = null) {
  if (canonicalRoot && !isInsideCanonicalRoot(canonicalRoot, filePath)) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';
    const actualSize = Math.min(size || st.size, st.size), readBytes = Math.min(actualSize, maxBytes);
    if (readBytes <= 0) return '';
    const offset = Math.max(0, actualSize - readBytes), buf = Buffer.allocUnsafe(readBytes);
    let text = buf.subarray(0, fs.readSync(fd, buf, 0, readBytes, offset)).toString('utf8');
    if (offset > 0) { const nl = text.indexOf('\n'); if (nl !== -1) text = text.slice(nl + 1); }
    return text;
  } finally { fs.closeSync(fd); }
}

function readClaudeUsage(obj) {
  const u = obj?.message?.usage || obj?.usage;
  if (!u || typeof u !== 'object') return null;
  const billableInput = posNum(u.input_tokens), output = posNum(u.output_tokens), cached = posNum(u.cache_read_input_tokens), creation = posNum(u.cache_creation_input_tokens);
  const input = billableInput + cached + creation;
  return { model: sanitizeModelName(obj?.message?.model || obj?.model, 'claude-sonnet-4'), input, output, cached, creation, total: input + output, billableInput };
}

const readCodexFields = (u) => ({
  inT: posNum(u?.input_tokens || u?.prompt_tokens), outT: posNum(u?.output_tokens || u?.completion_tokens),
  cachedT: posNum(u?.cached_input_tokens || u?.prompt_tokens_details?.cached_tokens), totT: posNum(u?.total_tokens),
});

function makeCodexUsageReader() {
  let fileModel = 'gpt-5-codex', hasTotalSnap = false, prevLastSig = null;
  const seen = { total: 0, input: 0, output: 0, cached: 0 };
  return (obj) => {
    const rawModel = obj?.payload?.model || obj?.model;
    if (rawModel != null && rawModel !== fileModel) fileModel = sanitizeModelName(rawModel, fileModel);
    const info = obj?.payload?.info || obj?.info || null;
    const lastU = info?.last_token_usage || obj?.payload?.usage || obj?.usage || null;
    const totalU = info?.total_token_usage || null;
    const hasTot = Boolean(totalU && typeof totalU === 'object');
    const cur = hasTot ? readCodexFields(totalU) : { inT: 0, outT: 0, cachedT: 0, totT: 0 };
    if (totalU && cur.totT > 0 && hasTotalSnap && cur.totT <= seen.total) return null;

    let inTok = 0, outTok = 0, cacheTok = 0, tot = 0;
    if (lastU && typeof lastU === 'object') {
      const lu = readCodexFields(lastU);
      inTok = lu.inT; outTok = lu.outT; cacheTok = Math.min(inTok, lu.cachedT);
      tot = Number(lastU.total_tokens || (inTok + outTok));
      if (!totalU || cur.totT <= 0) {
        const sig = obj.timestamp ? `${obj.timestamp}|${inTok}|${outTok}|${cacheTok}|${tot}` : null;
        if (sig && sig === prevLastSig) return null;
        if (sig) prevLastSig = sig;
      }
    } else if (hasTot && cur.totT > seen.total) {
      tot = cur.totT - seen.total;
      if (cur.inT > 0 || cur.outT > 0) {
        inTok = Math.max(0, cur.inT - seen.input); outTok = Math.max(0, cur.outT - seen.output);
        cacheTok = Math.min(inTok, Math.max(0, cur.cachedT - seen.cached));
      } else { inTok = Math.round(tot * 0.7); outTok = tot - inTok; }
    }
    if (!Number.isFinite(tot) || tot <= 0) return null;
    if (totalU && cur.totT > 0) {
      hasTotalSnap = true; seen.total = cur.totT;
      if (cur.inT > 0) seen.input = cur.inT; if (cur.outT > 0) seen.output = cur.outT; if (cur.cachedT > 0) seen.cached = cur.cachedT;
    }
    return { model: fileModel, input: inTok, output: outTok, cached: cacheTok, creation: 0, total: tot, billableInput: Math.max(0, inTok - cacheTok) };
  };
}

const mayContainCodexUsage = (line) => line.includes('model"') || line.includes('usage"') || line.includes('\\u');
const createEmptyBucket = (agent_id, name, source, sessions_7d, extra = {}) =>
  ({ agent_id, name, source, sessions_7d, ...ZERO_METRICS, last_model: null, last_seen_at: null, recent_5m_tokens: 0, ...extra });

function parseUsageFiles(files, agentId, name, createReader, mayContainUsage, { nowMs, todayStartMs, maxBytesPerFile, hourly }) {
  const bucket = createEmptyBucket(agentId, name, 'local-jsonl', files.length);
  const fiveMinAgo = nowMs - 5 * 60000;
  let ratedModel, rate;
  for (const file of files) {
    let text;
    try { text = readBoundedTail(file.path, file.size, maxBytesPerFile, file.root); } catch { /* ignore */ continue; }
    const read = createReader();
    for (const line of text.split(/\r?\n/)) {
      if (!line || !mayContainUsage(line)) continue;
      let usage, tsMs;
      try {
        const obj = JSON.parse(line);
        usage = read(obj);
        if (!usage || !Number.isFinite(usage.total) || usage.total <= 0) continue;
        tsMs = Date.parse(obj.timestamp) || file.mtimeMs;
      } catch { /* skip malformed line */ continue; }
      const { model, input, output, cached, creation, total, billableInput } = usage;
      if (ratedModel !== model) { ratedModel = model; rate = resolveModelRates(model); }
      const cost = computeRatedCostUsd(rate, billableInput, output, cached, creation);
      bucket.input_tokens += input; bucket.output_tokens += output; bucket.cached_tokens += cached;
      bucket.cache_creation_tokens += creation; bucket.total_7d_tokens += total;
      bucket.est_cost_usd_7d += cost; bucket.est_cache_savings_usd_7d += computeRatedCacheSavingsUsd(rate, cached);
      if (tsMs >= todayStartMs) { bucket.today_tokens += total; bucket.est_cost_usd_today += cost; }
      if (tsMs >= fiveMinAgo) bucket.recent_5m_tokens += total;
      bucket.last_model = model;
      const iso = new Date(tsMs).toISOString();
      if (!bucket.last_seen_at || iso > bucket.last_seen_at) bucket.last_seen_at = iso;
      const hr = Math.floor((nowMs - tsMs) / 3600000);
      if (hr >= 0 && hr < 24) hourly[23 - hr] += total;
    }
  }
  return bucket;
}

export function scanLocalAgentUsage({ homedir = os.homedir(), cacheTtlMs = DEFAULT_CACHE_TTL_MS, maxFilesPerAgent = 24, maxBytesPerFile = 512 * 1024 } = {}) {
  const nowMs = Date.now(), todayStartMs = startOfDayMs(nowMs), cached = scanCacheByHome.get(homedir);
  if (cached && cached.maxFilesPerAgent === maxFilesPerAgent && cached.maxBytesPerFile === maxBytesPerFile
    && cached.todayStartMs === todayStartMs && nowMs >= cached.at && nowMs - cached.at < cacheTtlMs) return cached.data;

  const cutoffMs = nowMs - SEVEN_DAYS_MS, hourly = new Array(24).fill(0), localBuckets = [];
  const timing = { nowMs, todayStartMs, maxBytesPerFile, hourly };
  const scanDir = (segs, ext) => collectRecentFiles(path.join(homedir, ...segs), { ext, cutoffMs, maxFiles: maxFilesPerAgent });
  const claudeFiles = scanDir(['.claude', 'projects'], '.jsonl'), codexFiles = scanDir(['.codex', 'sessions'], '.jsonl'), geminiFiles = scanDir(['.gemini', 'tmp'], '.json');
  if (claudeFiles.length) localBuckets.push(parseUsageFiles(claudeFiles, 'claude-code', 'Claude Code', () => readClaudeUsage, (l) => l.includes('"usage"'), timing));
  if (codexFiles.length) localBuckets.push(parseUsageFiles(codexFiles, 'codex', 'Codex', makeCodexUsageReader, mayContainCodexUsage, timing));
  if (geminiFiles.length) {
    const newestMs = geminiFiles.reduce((m, f) => Math.max(m, f.mtimeMs), 0);
    localBuckets.push(createEmptyBucket('gemini-cli', 'Gemini CLI', 'local-sessions', geminiFiles.length, { last_model: 'gemini-2.5-pro', last_seen_at: newestMs ? new Date(newestMs).toISOString() : null }));
  }
  const data = { scanned_at: new Date(nowMs).toISOString(), buckets: localBuckets, hourly_buckets: hourly };
  scanCacheByHome.set(homedir, { at: nowMs, todayStartMs, maxFilesPerAgent, maxBytesPerFile, data });
  return data;
}

export async function probeOllamaActiveModels({ baseUrl = 'http://127.0.0.1:11434/api/ps', timeoutMs = 450 } = {}) {
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return (Array.isArray(data?.models) ? data.models : []).map((m) => ({ name: String(m.name || m.model || 'ollama'), size_vram: Number(m.size_vram || 0), expires_at: m.expires_at || null }));
  } catch { /* ollama optional */ return []; }
}

export function getLiveAgentUsage(db, { homedir = os.homedir(), includeLocalScan = true, cacheTtlMs = DEFAULT_CACHE_TTL_MS, extraOllamaModels = [] } = {}, telemetry = null) {
  const nowMs = Date.now(), activeCutoffMs = nowMs - 5 * 60000, recentCutoffMs = nowMs - ONE_DAY_MS, todayStartMs = startOfDayMs(nowMs), map = new Map();
  const ensureRow = (id, name) => {
    const safeId = normalizeClientId(id, id);
    if (!map.has(safeId)) map.set(safeId, { agent_id: safeId, name: name || safeId, sources: [], ...ZERO_AGENT_ROW });
    return map.get(safeId);
  };
  const addSource = (row, src) => { if (!row.sources.includes(src)) row.sources.push(src); };
  const bumpSeen = (row, iso) => { if (iso && (!row.last_seen_at || iso > row.last_seen_at)) row.last_seen_at = iso; };

  let mcpRows = [];
  try { mcpRows = db.prepare('SELECT * FROM client_usage_telemetry ORDER BY last_seen_at DESC').all(); } catch { /* optional */ }
  for (const r of mcpRows) {
    const row = ensureRow(r.client_id, sanitizeLabel(r.client_name, 80, r.client_id));
    addSource(row, 'mcp');
    row.name = sanitizeLabel(r.client_name, 80, row.name);
    row.transport = r.transport || row.transport; row.profile = r.profile || row.profile; row.last_tool = r.last_tool || row.last_tool;
    row.mcp_calls += Number(r.mcp_calls || 0); row.mcp_errors += Number(r.mcp_errors || 0);
    const est = Number(r.est_mcp_tokens || 0);
    row.est_mcp_tokens += est; row.total_7d_tokens += est;
    if (Date.parse(r.last_seen_at) >= todayStartMs) row.today_tokens += est;
    bumpSeen(row, r.last_seen_at);
  }

  const local = includeLocalScan ? scanLocalAgentUsage({ homedir, cacheTtlMs }) : { scanned_at: null, buckets: [], hourly_buckets: new Array(24).fill(0) };
  for (const b of local.buckets) {
    const row = ensureRow(b.agent_id, b.name);
    addSource(row, b.source);
    addFields(row, b, LOCAL_SUM_KEYS);
    row.tokens_per_min += Math.round((b.recent_5m_tokens || 0) / 5);
    if (b.last_model) row.last_model = b.last_model;
    bumpSeen(row, b.last_seen_at);
  }

  const windows = telemetry?.has(7) && telemetry.has(1) ? telemetry : computeTelemetryWindows(db, [7, 1]);
  const todayAgents = windows.get(1).agents;
  for (const m of Object.values(windows.get(7)?.agents || {})) {
    const row = ensureRow(m.member, m.member), totTok = Number(m.total_tokens || 0), m7d = sumTaskLedgerModelMetrics(m, m.member);
    addSource(row, 'tasks');
    row.task_runs += Number(m.total || 0); row.task_active += Number(m.active || 0); row.task_tokens += totTok; row.total_7d_tokens += totTok;
    row.input_tokens += Number(m.total_input_tokens || m.prompt_tokens || 0); row.output_tokens += Number(m.completion_tokens || 0);
    row.cached_tokens += Number(m.cached_tokens || 0); row.cache_creation_tokens += Number(m.cache_creation_tokens || 0);
    const nonDef = Object.keys(m.models || {}).find((k) => k && k !== '__default__');
    if (nonDef && !row.last_model) row.last_model = nonDef;
    row.est_cost_usd_7d += m7d.cost; row.est_cache_savings_usd_7d += m7d.savings;
    const td = todayAgents[m.member];
    if (td) { row.today_tokens += Number(td.total_tokens || 0); row.est_cost_usd_today += sumTaskLedgerModelMetrics(td, m.member).cost; }
  }

  for (const om of (extraOllamaModels || [])) {
    const safeModel = sanitizeModelName(om.name, 'ollama'), row = ensureRow(`ollama-${safeModel}`, `Ollama (${safeModel})`);
    addSource(row, 'ollama-ps');
    row.last_model = safeModel; row.status = 'active'; row.last_seen_at = new Date(nowMs).toISOString();
  }

  const agents = [], tot = Object.fromEntries(TOTAL_SUM_KEYS.map((k) => [k, 0]));
  let activeCount = 0;
  for (const row of map.values()) {
    const seenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (row.task_active > 0 || row.status === 'active' || (seenMs && seenMs >= activeCutoffMs)) { row.status = 'active'; activeCount += 1; }
    else row.status = (seenMs && seenMs >= recentCutoffMs) ? 'recent' : 'idle';
    row.cache_hit_rate_pct = pct1(row.cached_tokens, row.input_tokens);
    row.tokens_per_mcp_call = row.mcp_calls > 0 ? Math.round(row.est_mcp_tokens / row.mcp_calls) : 0;
    row.token_efficiency_grade = row.input_tokens === 0 ? 'cold' : (row.cache_hit_rate_pct >= 60 ? 'excellent' : (row.cache_hit_rate_pct >= 30 ? 'good' : (row.cache_hit_rate_pct >= 10 ? 'fair' : 'cold')));
    addFields(tot, row, TOTAL_SUM_KEYS);
    row.est_cost_usd_today = round4(row.est_cost_usd_today); row.est_cost_usd_7d = round4(row.est_cost_usd_7d); row.est_cache_savings_usd_7d = round4(row.est_cache_savings_usd_7d);
    agents.push(row);
  }

  const rank = { active: 0, recent: 1, idle: 2 };
  agents.sort((a, b) => rank[a.status] - rank[b.status] || b.total_7d_tokens - a.total_7d_tokens || (b.mcp_calls || 0) - (a.mcp_calls || 0));

  return {
    scanned_at: local.scanned_at || new Date(nowMs).toISOString(), privacy_note: 'metadata_only_no_prompts',
    totals: {
      connected_agents: agents.length, active_agents: activeCount, today_tokens: tot.today_tokens, total_7d_tokens: tot.total_7d_tokens,
      input_tokens: tot.input_tokens, cached_tokens: tot.cached_tokens, cache_creation_tokens: tot.cache_creation_tokens,
      cache_hit_rate_pct: pct1(tot.cached_tokens, tot.input_tokens),
      est_cost_usd_today: round4(tot.est_cost_usd_today), est_cost_usd_7d: round4(tot.est_cost_usd_7d),
      est_cache_savings_usd_7d: round4(tot.est_cache_savings_usd_7d), tokens_per_min: tot.tokens_per_min, mcp_calls_total: tot.mcp_calls,
    },
    hourly_buckets: local.hourly_buckets, agents,
  };
}

export async function getLiveAgentUsageAsync(db, opts = {}) {
  return getLiveAgentUsage(db, { ...opts, extraOllamaModels: opts.includeOllama ? await probeOllamaActiveModels().catch(() => []) : [] });
}

export function auditTokenEfficiency(db, { homedir = os.homedir(), includeLocalScan = true, cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
  const live = getLiveAgentUsage(db, { homedir, includeLocalScan, cacheTtlMs });
  const bloatAlerts = [], recommendations = [], clientProfiles = [];
  const pushAlert = (cond, kind, a, extra, message) => { if (cond) bloatAlerts.push({ kind, severity: 'warn', agent_id: a.agent_id, ...extra, message }); };
  const addRec = (cond, action, target, impact_estimate, detail) => { if (cond) recommendations.push({ action, target, impact_estimate, detail }); };
  let missedCacheUsd = 0, estMcpTokensTotal = 0, mcpErrorsTotal = 0;

  for (const a of (live.agents || [])) {
    const inTok = Number(a.input_tokens || 0), cached = Number(a.cached_tokens || 0);
    const mcpCalls = Number(a.mcp_calls || 0), mcpTokens = Number(a.est_mcp_tokens || 0), mcpErrors = Number(a.mcp_errors || 0);
    estMcpTokensTotal += mcpTokens; mcpErrorsTotal += mcpErrors;
    if (mcpCalls > 0) {
      clientProfiles.push({
        client_id: a.agent_id, profile: a.profile || 'unknown', mcp_calls: mcpCalls,
        mcp_errors: mcpErrors, est_mcp_tokens: mcpTokens, tokens_per_mcp_call: a.tokens_per_mcp_call || 0,
      });
    }
    if (inTok >= 5000 && a.cache_hit_rate_pct < 60) missedCacheUsd += computeRatedCacheSavingsUsd(resolveModelRates(a.last_model || a.agent_id), Math.max(0, Math.round(inTok * 0.6) - cached));
    pushAlert(inTok >= 20000 && a.cache_hit_rate_pct < 25, 'low_prompt_cache_hit', a,
      { cache_hit_rate_pct: a.cache_hit_rate_pct, input_tokens: inTok }, `Prompt cache hit rate is ${a.cache_hit_rate_pct}% across ${inTok} input tokens`);
    pushAlert(mcpCalls >= 10 && (a.tokens_per_mcp_call || 0) > 1500, 'high_mcp_payload_density', a,
      { mcp_calls: mcpCalls, tokens_per_mcp_call: a.tokens_per_mcp_call }, `Average MCP payload is ${a.tokens_per_mcp_call} tokens/call over ${mcpCalls} calls`);
    pushAlert(mcpCalls >= 5 && (mcpErrors / mcpCalls) >= 0.2, 'mcp_error_retry_waste', a,
      { mcp_calls: mcpCalls, mcp_errors: mcpErrors }, `High MCP tool error rate (${mcpErrors}/${mcpCalls}) increases retry token churn`);
  }

  const mcpCallsTotal = Number(live.totals?.mcp_calls_total || 0);
  const avgTokensPerMcpCall = mcpCallsTotal > 0 ? Math.round(estMcpTokensTotal / mcpCallsTotal) : 0;
  const heavyFull = clientProfiles.filter((c) => c.profile === 'full' && c.tokens_per_mcp_call > 1200);
  addRec(heavyFull.length > 0, 'trim_mcp_profile', heavyFull.map((c) => c.client_id).join(', '),
    'Save ~6-7k schema tokens per fresh session init', 'Switch high-volume clients from full (57 tools) to core (16) or cockpit (36) profile');
  addRec(avgTokensPerMcpCall > 1200 || bloatAlerts.some((b) => b.kind === 'high_mcp_payload_density'), 'use_compact_roster_and_packs',
    'collab_roster / collab_handoff_pack', 'Reduce tool-call payload tokens by 40-65%', 'Use collab_roster default compact mode and pass explicit max_bytes on handoff packs');
  addRec(missedCacheUsd >= 0.01 || bloatAlerts.some((b) => b.kind === 'low_prompt_cache_hit'), 'pin_shared_cache_prefix',
    'collab_plan(work_order=true)', `~$${missedCacheUsd.toFixed(2)} potential 7d cache savings at 60% hit rate`,
    'Stabilize shared system prefix headers via shared_cache_prefix_sha256 before parallel dispatch');
  addRec(!recommendations.length, 'maintain_efficiency_discipline', 'fleet', 'Healthy baseline',
    'Current prompt cache retention and compact MCP payload budgets look healthy');

  const hitRate = Number(live.totals?.cache_hit_rate_pct || 0), totalIn = Number(live.totals?.input_tokens || 0);
  const overallGrade = totalIn > 0
    ? (hitRate >= 60 && !bloatAlerts.length ? 'A' : (hitRate >= 35 || (hitRate >= 25 && bloatAlerts.length <= 1) ? 'B' : (hitRate >= 15 || bloatAlerts.length <= 2 ? 'C' : 'D')))
    : (mcpCallsTotal > 0 ? (avgTokensPerMcpCall <= 1000 && !bloatAlerts.length ? 'B' : 'C') : 'cold');

  return {
    audited_at: nowIso(), overall_grade: overallGrade, cache_hit_rate_pct: hitRate,
    est_cost_usd_7d: live.totals.est_cost_usd_7d, est_cache_savings_usd_7d: live.totals.est_cache_savings_usd_7d,
    missed_cache_opportunity_usd_7d: round4(missedCacheUsd),
    mcp_efficiency: {
      mcp_calls_total: mcpCallsTotal, mcp_errors_total: mcpErrorsTotal, mcp_error_rate_pct: pct1(mcpErrorsTotal, mcpCallsTotal),
      est_mcp_tokens_total: estMcpTokensTotal, avg_tokens_per_mcp_call: avgTokensPerMcpCall, client_profiles: clientProfiles,
    },
    bloat_alerts: bloatAlerts, recommendations, totals: live.totals,
  };
}
