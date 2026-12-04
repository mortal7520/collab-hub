/**
 * CollabHub v3.0 — Real-Time Cross-Agent Usage & Cost Engine (Zero Dependencies)
 *
 * Strictly metadata-only:
 * - Tracks live MCP stdio & Streamable HTTP `/mcp` activity for EVERY connected market client
 *   (Antigravity, Claude Code/Desktop, Codex, Cursor, Windsurf, VS Code, Cline, Roo Code,
 *   OpenCode, Zed, Continue, Kiro, Gemini CLI, custom MCP clients) in `client_usage_telemetry`.
 * - Optionally aggregates read-only numeric token counters & model names from recent local CLI
 *   session logs (`~/.claude/projects/<project>/*.jsonl`, `~/.codex/sessions/<date>/*.jsonl`, `~/.gemini/tmp/<hash>/chats/*.json`)
 *   using bounded reads & a 15s cache. NEVER extracts prompts, code, or environment secrets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeAgentTelemetry } from './telemetry.mjs';

const DEFAULT_CACHE_TTL_MS = 15000;
const SEVEN_DAYS_MS = 7 * 86400 * 1000;
const ONE_DAY_MS = 86400 * 1000;
const scanCacheByHome = new Map();

// API-equivalent pricing estimates (USD per 1M tokens) for transparency; local models cost $0.
const MODEL_RATES_PER_M = [
  { re: /opus/i, input: 15, output: 75, cached: 1.5 },
  { re: /sonnet|claude/i, input: 3, output: 15, cached: 0.3 },
  { re: /haiku/i, input: 0.8, output: 4, cached: 0.08 },
  { re: /gpt-5|o3|o4|codex/i, input: 2.5, output: 10, cached: 0.625 },
  { re: /gpt-4\.1|gpt-4o/i, input: 2, output: 8, cached: 0.5 },
  { re: /gemini.*pro/i, input: 1.25, output: 10, cached: 0.31 },
  { re: /gemini/i, input: 0.35, output: 1.5, cached: 0.09 },
  { re: /deepseek/i, input: 0.55, output: 2.19, cached: 0.14 },
  { re: /qwen|llama|mistral|ollama|gemma|local/i, input: 0, output: 0, cached: 0 },
];

function resolveModelRates(model) {
  const m = String(model || '');
  return MODEL_RATES_PER_M.find((r) => r.re.test(m)) || { input: 2, output: 8, cached: 0.5 };
}

function computeRawCostUsd(model, { inputTokens = 0, outputTokens = 0, cachedTokens = 0, cacheCreationTokens = 0 } = {}) {
  const rate = resolveModelRates(model);
  const billableIn = Math.max(0, Number(inputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const cached = Math.max(0, Number(cachedTokens) || 0);
  const created = Math.max(0, Number(cacheCreationTokens) || 0);
  return ((billableIn * rate.input) + (out * rate.output) + (cached * rate.cached) + (created * rate.input * 1.25)) / 1_000_000;
}

function computeRawCacheSavingsUsd(model, cachedTokens = 0) {
  const rate = resolveModelRates(model);
  const cached = Math.max(0, Number(cachedTokens) || 0);
  const savedPerM = Math.max(0, rate.input - rate.cached);
  return (cached * savedPerM) / 1_000_000;
}

export function estimateCostUsd(model, opts = {}) {
  return Number(computeRawCostUsd(model, opts).toFixed(4));
}

function sumTaskLedgerModelMetrics(bucket, fallbackModel) {
  const modelEntries = Object.entries(bucket?.models || {});
  if (modelEntries.length > 0) {
    let cost = 0;
    let savings = 0;
    for (const [mKey, mu] of modelEntries) {
      const mName = (!mKey || mKey === '__default__') ? fallbackModel : mKey;
      const inM = Number(mu.total_input_tokens || mu.prompt_tokens || 0);
      const cachedM = Number(mu.cached_tokens || 0);
      const createM = Number(mu.cache_creation_tokens || 0);
      const billableIn = Math.max(0, inM - cachedM - createM);
      cost += computeRawCostUsd(mName, {
        inputTokens: billableIn,
        outputTokens: Number(mu.completion_tokens || 0),
        cachedTokens: cachedM,
        cacheCreationTokens: createM,
      });
      savings += computeRawCacheSavingsUsd(mName, cachedM);
    }
    return { cost, savings };
  }
  const inM = Number(bucket?.total_input_tokens || bucket?.prompt_tokens || 0);
  const cachedM = Number(bucket?.cached_tokens || 0);
  const createM = Number(bucket?.cache_creation_tokens || 0);
  return {
    cost: computeRawCostUsd(fallbackModel, {
      inputTokens: Math.max(0, inM - cachedM - createM),
      outputTokens: Number(bucket?.completion_tokens || 0),
      cachedTokens: cachedM,
      cacheCreationTokens: createM,
    }),
    savings: computeRawCacheSavingsUsd(fallbackModel, cachedM),
  };
}

function normalizeClientId(clientName, fallback = 'mcp-client') {
  const raw = String(clientName || fallback).trim().toLowerCase();
  const mapped = raw
    .replace(/claude[-_\s]?code.*/, 'claude-code')
    .replace(/claude[-_\s]?desktop.*/, 'claude-desktop')
    .replace(/codex.*/, 'codex')
    .replace(/^(?:antigravity|agy).*/, 'antigravity')
    .replace(/cursor.*/, 'cursor')
    .replace(/windsurf.*/, 'windsurf')
    .replace(/vscode|visual studio code|copilot.*/, 'vscode')
    .replace(/cline.*/, 'cline')
    .replace(/roo.*/, 'roo-code')
    .replace(/opencode.*/, 'opencode')
    .replace(/zed.*/, 'zed')
    .replace(/continue.*/, 'continue')
    .replace(/kiro.*/, 'kiro')
    .replace(/gemini.*/, 'gemini-cli')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (mapped || 'mcp-client').slice(0, 64);
}

function sanitizeLabel(value, maxLen = 80, fallback = '') {
  const cleaned = String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || fallback).slice(0, maxLen);
}

function sanitizeModelName(value, fallback = null) {
  const s = String(value ?? '').trim().slice(0, 64);
  if (!s || !/^[A-Za-z0-9._:/@-]{1,64}$/.test(s)) return fallback;
  return s;
}

/**
 * Persist live MCP client activity (initialize / tools/call) so every connected market agent
 * appears immediately in real-time usage telemetry across HTTP, Cockpit, TUI, and HUD.
 */
export function recordMcpClientActivity(db, {
  clientId = null,
  clientName = 'MCP Client',
  clientVersion = '',
  transport = 'stdio',
  profile = 'full',
  toolName = null,
  bytesIn = 0,
  bytesOut = 0,
  isError = false,
} = {}) {
  if (!db) return null;
  const now = new Date().toISOString();
  const safeId = normalizeClientId(clientId || clientName);
  if (safeId.length <= 1 || safeId === 'v') return null;
  const safeName = sanitizeLabel(clientName, 80, safeId);
  const safeVersion = sanitizeLabel(clientVersion, 40, '');
  const safeTransport = transport === 'http' ? 'http' : 'stdio';
  const safeProfile = sanitizeLabel(profile, 24, 'full');
  const safeTool = toolName ? sanitizeLabel(toolName, 64, '') : null;
  const bIn = Math.max(0, Math.round(Number(bytesIn) || 0));
  const bOut = Math.max(0, Math.round(Number(bytesOut) || 0));
  const estTok = toolName ? Math.max(1, Math.round((bIn + bOut) / 4)) : 0;
  const callDelta = toolName ? 1 : 0;
  const errDelta = toolName && isError ? 1 : 0;

  try {
    db.prepare(`
      INSERT INTO client_usage_telemetry (
        client_id, client_name, client_version, transport, profile,
        mcp_calls, mcp_errors, mcp_bytes_in, mcp_bytes_out, est_mcp_tokens,
        last_tool, last_seen_at, first_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        client_name = CASE WHEN excluded.client_name != '' THEN excluded.client_name ELSE client_usage_telemetry.client_name END,
        client_version = CASE WHEN excluded.client_version != '' THEN excluded.client_version ELSE client_usage_telemetry.client_version END,
        transport = excluded.transport,
        profile = excluded.profile,
        mcp_calls = client_usage_telemetry.mcp_calls + excluded.mcp_calls,
        mcp_errors = client_usage_telemetry.mcp_errors + excluded.mcp_errors,
        mcp_bytes_in = client_usage_telemetry.mcp_bytes_in + excluded.mcp_bytes_in,
        mcp_bytes_out = client_usage_telemetry.mcp_bytes_out + excluded.mcp_bytes_out,
        est_mcp_tokens = client_usage_telemetry.est_mcp_tokens + excluded.est_mcp_tokens,
        last_tool = COALESCE(excluded.last_tool, client_usage_telemetry.last_tool),
        last_seen_at = excluded.last_seen_at
    `).run(
      safeId, safeName, safeVersion, safeTransport, safeProfile,
      callDelta, errDelta, bIn, bOut, estTok,
      toolName ? (safeTool || null) : null, now, now,
    );
    return safeId;
  } catch {
    return null;
  }
}

function isInsideCanonicalRoot(canonicalRoot, targetPath) {
  try {
    const resolved = fs.realpathSync(targetPath);
    const rel = path.relative(canonicalRoot, resolved);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function collectRecentFiles(rootDir, { ext = '.jsonl', cutoffMs = 0, maxDepth = 4, maxFiles = 24, maxEntries = 600 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync(rootDir); } catch { return out; }
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= maxFiles * 3 || visited >= maxEntries) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(ext)) {
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          if (st.mtimeMs >= cutoffMs && st.size > 0 && isInsideCanonicalRoot(canonicalRoot, full)) {
            out.push({ path: full, root: canonicalRoot, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch { /* ignore unreadable */ }
      }
    }
  };
  walk(canonicalRoot, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, maxFiles);
}

function readBoundedTail(filePath, size, maxBytes, canonicalRoot = null) {
  if (canonicalRoot && !isInsideCanonicalRoot(canonicalRoot, filePath)) return '';
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';
    const actualSize = Math.min(size || st.size, st.size);
    const readBytes = Math.min(actualSize, maxBytes);
    if (readBytes <= 0) return '';
    const offset = Math.max(0, actualSize - readBytes);
    const buf = Buffer.allocUnsafe(readBytes);
    const n = fs.readSync(fd, buf, 0, readBytes, offset);
    let text = buf.subarray(0, n).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function parseClaudeUsageFiles(files, { nowMs, todayStartMs, maxBytesPerFile, hourly }) {
  const bucket = {
    agent_id: 'claude-code',
    name: 'Claude Code',
    source: 'local-jsonl',
    sessions_7d: files.length,
    today_tokens: 0,
    total_7d_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    cache_creation_tokens: 0,
    est_cost_usd_7d: 0,
    est_cost_usd_today: 0,
    est_cache_savings_usd_7d: 0,
    last_model: null,
    last_seen_at: null,
    recent_5m_tokens: 0,
  };
  const fiveMinAgo = nowMs - 5 * 60 * 1000;
  for (const f of files) {
    let text = '';
    try { text = readBoundedTail(f.path, f.size, maxBytesPerFile, f.root); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line || !line.includes('"usage"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const usage = obj?.message?.usage || obj?.usage;
      if (!usage || typeof usage !== 'object') continue;
      const inTok = Math.max(0, Number(usage.input_tokens || 0));
      const outTok = Math.max(0, Number(usage.output_tokens || 0));
      const cacheReadTok = Math.max(0, Number(usage.cache_read_input_tokens || 0));
      const cacheCreateTok = Math.max(0, Number(usage.cache_creation_input_tokens || 0));
      const totalIn = inTok + cacheReadTok + cacheCreateTok;
      const tot = totalIn + outTok;
      if (!Number.isFinite(tot) || tot <= 0) continue;
      const model = sanitizeModelName(obj?.message?.model || obj?.model, 'claude-sonnet-4');
      const tsMs = Date.parse(obj.timestamp) || f.mtimeMs;
      const cost = computeRawCostUsd(model, {
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: cacheReadTok,
        cacheCreationTokens: cacheCreateTok,
      });
      bucket.input_tokens += totalIn;
      bucket.output_tokens += outTok;
      bucket.cached_tokens += cacheReadTok;
      bucket.cache_creation_tokens += cacheCreateTok;
      bucket.total_7d_tokens += tot;
      bucket.est_cost_usd_7d += cost;
      bucket.est_cache_savings_usd_7d += computeRawCacheSavingsUsd(model, cacheReadTok);
      if (tsMs >= todayStartMs) {
        bucket.today_tokens += tot;
        bucket.est_cost_usd_today += cost;
      }
      if (tsMs >= fiveMinAgo) bucket.recent_5m_tokens += tot;
      bucket.last_model = model;
      const iso = new Date(tsMs).toISOString();
      if (!bucket.last_seen_at || iso > bucket.last_seen_at) bucket.last_seen_at = iso;
      const hr = Math.floor((nowMs - tsMs) / 3600000);
      if (hr >= 0 && hr < 24) hourly[23 - hr] += tot;
    }
  }
  return bucket;
}

function parseCodexUsageFiles(files, { nowMs, todayStartMs, maxBytesPerFile, hourly }) {
  const bucket = {
    agent_id: 'codex',
    name: 'Codex',
    source: 'local-jsonl',
    sessions_7d: files.length,
    today_tokens: 0,
    total_7d_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    cache_creation_tokens: 0,
    est_cost_usd_7d: 0,
    est_cost_usd_today: 0,
    est_cache_savings_usd_7d: 0,
    last_model: null,
    last_seen_at: null,
    recent_5m_tokens: 0,
  };
  const fiveMinAgo = nowMs - 5 * 60 * 1000;
  for (const f of files) {
    let text = '';
    try { text = readBoundedTail(f.path, f.size, maxBytesPerFile, f.root); } catch { continue; }
    let fileModel = 'gpt-5-codex';
    let hasTotalSnap = false;
    const seenTotalSnap = { total: 0, input: 0, output: 0, cached: 0 };
    let prevLastSig = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const maybeModel = sanitizeModelName(obj?.payload?.model || obj?.model, null);
      if (maybeModel) fileModel = maybeModel;

      const info = obj?.payload?.info || obj?.info || null;
      const lastU = info?.last_token_usage || obj?.payload?.usage || obj?.usage || null;
      const totalU = info?.total_token_usage || null;
      const curTot = totalU && typeof totalU === 'object' ? Math.max(0, Number(totalU.total_tokens || 0)) : 0;
      const curTotIn = totalU && typeof totalU === 'object' ? Math.max(0, Number(totalU.input_tokens || totalU.prompt_tokens || 0)) : 0;
      const curTotOut = totalU && typeof totalU === 'object' ? Math.max(0, Number(totalU.output_tokens || totalU.completion_tokens || 0)) : 0;
      const curTotCached = totalU && typeof totalU === 'object' ? Math.max(0, Number(totalU.cached_input_tokens || totalU.prompt_tokens_details?.cached_tokens || 0)) : 0;

      if (totalU && curTot > 0 && hasTotalSnap && curTot <= seenTotalSnap.total) {
        continue;
      }

      let inTok = 0;
      let outTok = 0;
      let cacheTok = 0;
      let tot = 0;
      if (lastU && typeof lastU === 'object') {
        inTok = Math.max(0, Number(lastU.input_tokens || lastU.prompt_tokens || 0));
        outTok = Math.max(0, Number(lastU.output_tokens || lastU.completion_tokens || 0));
        const rawCacheTok = Math.max(0, Number(lastU.cached_input_tokens || lastU.prompt_tokens_details?.cached_tokens || 0));
        cacheTok = Math.min(inTok, rawCacheTok);
        tot = Number(lastU.total_tokens || (inTok + outTok));
        if (!totalU || curTot <= 0) {
          const sig = obj.timestamp ? `${obj.timestamp}|${inTok}|${outTok}|${cacheTok}|${tot}` : null;
          if (sig && sig === prevLastSig) continue;
          if (sig) prevLastSig = sig;
        }
      } else if (totalU && typeof totalU === 'object' && curTot > seenTotalSnap.total) {
        if (curTotIn > 0 || curTotOut > 0) {
          inTok = Math.max(0, curTotIn - seenTotalSnap.input);
          outTok = Math.max(0, curTotOut - seenTotalSnap.output);
          cacheTok = Math.min(inTok, Math.max(0, curTotCached - seenTotalSnap.cached));
          tot = curTot - seenTotalSnap.total;
        } else {
          tot = curTot - seenTotalSnap.total;
          inTok = Math.round(tot * 0.7);
          outTok = tot - inTok;
        }
      }
      if (!Number.isFinite(tot) || tot <= 0) continue;
      if (totalU && curTot > 0) {
        hasTotalSnap = true;
        seenTotalSnap.total = curTot;
        if (curTotIn > 0) seenTotalSnap.input = curTotIn;
        if (curTotOut > 0) seenTotalSnap.output = curTotOut;
        if (curTotCached > 0) seenTotalSnap.cached = curTotCached;
      }
      const tsMs = Date.parse(obj.timestamp) || f.mtimeMs;
      const cost = computeRawCostUsd(fileModel, { inputTokens: Math.max(0, inTok - cacheTok), outputTokens: outTok, cachedTokens: cacheTok });
      bucket.input_tokens += inTok;
      bucket.output_tokens += outTok;
      bucket.cached_tokens += cacheTok;
      bucket.total_7d_tokens += tot;
      bucket.est_cost_usd_7d += cost;
      bucket.est_cache_savings_usd_7d += computeRawCacheSavingsUsd(fileModel, cacheTok);
      if (tsMs >= todayStartMs) {
        bucket.today_tokens += tot;
        bucket.est_cost_usd_today += cost;
      }
      if (tsMs >= fiveMinAgo) bucket.recent_5m_tokens += tot;
      bucket.last_model = fileModel;
      const iso = new Date(tsMs).toISOString();
      if (!bucket.last_seen_at || iso > bucket.last_seen_at) bucket.last_seen_at = iso;
      const hr = Math.floor((nowMs - tsMs) / 3600000);
      if (hr >= 0 && hr < 24) hourly[23 - hr] += tot;
    }
  }
  return bucket;
}

/**
 * Scan local CLI session telemetry metadata ONLY (tokens, model names, timestamps).
 * Never extracts user prompt text, code diffs, or secrets.
 */
export function scanLocalAgentUsage({
  homedir = os.homedir(),
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxFilesPerAgent = 24,
  maxBytesPerFile = 512 * 1024,
} = {}) {
  const nowMs = Date.now();
  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const cached = scanCacheByHome.get(homedir);
  if (cached && cached.maxFilesPerAgent === maxFilesPerAgent && cached.maxBytesPerFile === maxBytesPerFile
    && cached.todayStartMs === todayStartMs && nowMs >= cached.at && nowMs - cached.at < cacheTtlMs) {
    return cached.data;
  }

  const cutoffMs = nowMs - SEVEN_DAYS_MS;
  const hourly = new Array(24).fill(0);

  const claudeFiles = collectRecentFiles(path.join(homedir, '.claude', 'projects'), { ext: '.jsonl', cutoffMs, maxFiles: maxFilesPerAgent });
  const codexFiles = collectRecentFiles(path.join(homedir, '.codex', 'sessions'), { ext: '.jsonl', cutoffMs, maxFiles: maxFilesPerAgent });
  const geminiFiles = collectRecentFiles(path.join(homedir, '.gemini', 'tmp'), { ext: '.json', cutoffMs, maxFiles: maxFilesPerAgent });

  const localBuckets = [];
  if (claudeFiles.length > 0) {
    localBuckets.push(parseClaudeUsageFiles(claudeFiles, { nowMs, todayStartMs, maxBytesPerFile, hourly }));
  }
  if (codexFiles.length > 0) {
    localBuckets.push(parseCodexUsageFiles(codexFiles, { nowMs, todayStartMs, maxBytesPerFile, hourly }));
  }
  if (geminiFiles.length > 0) {
    let newestMs = 0;
    for (const f of geminiFiles) newestMs = Math.max(newestMs, f.mtimeMs);
    localBuckets.push({
      agent_id: 'gemini-cli',
      name: 'Gemini CLI',
      source: 'local-sessions',
      sessions_7d: geminiFiles.length,
      today_tokens: 0,
      total_7d_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      est_cost_usd_7d: 0,
      est_cost_usd_today: 0,
      last_model: 'gemini-2.5-pro',
      last_seen_at: newestMs ? new Date(newestMs).toISOString() : null,
      recent_5m_tokens: 0,
    });
  }

  const data = {
    scanned_at: new Date(nowMs).toISOString(),
    buckets: localBuckets,
    hourly_buckets: hourly,
  };
  scanCacheByHome.set(homedir, { at: nowMs, todayStartMs, maxFilesPerAgent, maxBytesPerFile, data });
  return data;
}

export async function probeOllamaActiveModels({ baseUrl = 'http://127.0.0.1:11434/api/ps', timeoutMs = 450 } = {}) {
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return (Array.isArray(data?.models) ? data.models : []).map((m) => ({
      name: String(m.name || m.model || 'ollama'),
      size_vram: Number(m.size_vram || 0),
      expires_at: m.expires_at || null,
    }));
  } catch {
    return [];
  }
}

/**
 * Unified synchronous Live Cross-Agent Usage snapshot merging:
 * 1) Live MCP client telemetry (every connected Cursor/Claude/Codex/AGY/Windsurf/Cline/OpenCode/Zed client)
 * 2) Local CLI session metadata scan (7d/today tokens & API-equivalent USD estimates)
 * 3) CollabHub SQLite `tasks` dispatch telemetry (runs, active tasks, latencies)
 */
export function getLiveAgentUsage(db, {
  homedir = os.homedir(),
  includeLocalScan = true,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  extraOllamaModels = [],
} = {}) {
  const nowMs = Date.now();
  const activeCutoffMs = nowMs - 5 * 60 * 1000;
  const recentCutoffMs = nowMs - ONE_DAY_MS;
  const map = new Map();

  const ensureRow = (id, name) => {
    const safeId = normalizeClientId(id, id);
    if (!map.has(safeId)) {
      map.set(safeId, {
        agent_id: safeId,
        name: name || safeId,
        status: 'idle',
        sources: [],
        transport: null,
        profile: null,
        last_tool: null,
        last_model: null,
        mcp_calls: 0,
        mcp_errors: 0,
        est_mcp_tokens: 0,
        task_runs: 0,
        task_active: 0,
        task_tokens: 0,
        today_tokens: 0,
        total_7d_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        cache_creation_tokens: 0,
        cache_hit_rate_pct: 0,
        est_cost_usd_today: 0,
        est_cost_usd_7d: 0,
        est_cache_savings_usd_7d: 0,
        tokens_per_mcp_call: 0,
        token_efficiency_grade: 'cold',
        tokens_per_min: 0,
        sessions_7d: 0,
        last_seen_at: null,
      });
    }
    return map.get(safeId);
  };

  // 1. Live connected MCP clients (`client_usage_telemetry`)
  let mcpRows = [];
  try {
    mcpRows = db.prepare('SELECT * FROM client_usage_telemetry ORDER BY last_seen_at DESC').all();
  } catch { mcpRows = []; }

  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const todayIsoCutoff = todayStart.toISOString();

  for (const r of mcpRows) {
    const row = ensureRow(r.client_id, sanitizeLabel(r.client_name, 80, r.client_id));
    if (!row.sources.includes('mcp')) row.sources.push('mcp');
    row.name = sanitizeLabel(r.client_name, 80, row.name);
    row.transport = r.transport || row.transport;
    row.profile = r.profile || row.profile;
    row.last_tool = r.last_tool || row.last_tool;
    row.mcp_calls += Number(r.mcp_calls || 0);
    row.mcp_errors += Number(r.mcp_errors || 0);
    row.est_mcp_tokens += Number(r.est_mcp_tokens || 0);
    row.total_7d_tokens += Number(r.est_mcp_tokens || 0);
    if (Date.parse(r.last_seen_at) >= todayStartMs) {
      row.today_tokens += Number(r.est_mcp_tokens || 0);
    }
    if (r.last_seen_at && (!row.last_seen_at || r.last_seen_at > row.last_seen_at)) {
      row.last_seen_at = r.last_seen_at;
    }
  }

  // 2. Local CLI session token scan (strictly metadata-only)
  const local = includeLocalScan
    ? scanLocalAgentUsage({ homedir, cacheTtlMs })
    : { scanned_at: null, buckets: [], hourly_buckets: new Array(24).fill(0) };

  for (const b of local.buckets) {
    const row = ensureRow(b.agent_id, b.name);
    if (!row.sources.includes(b.source)) row.sources.push(b.source);
    row.sessions_7d += b.sessions_7d;
    row.input_tokens += b.input_tokens;
    row.output_tokens += b.output_tokens;
    row.cached_tokens += b.cached_tokens;
    row.cache_creation_tokens += Number(b.cache_creation_tokens || 0);
    row.today_tokens += b.today_tokens;
    row.total_7d_tokens += b.total_7d_tokens;
    row.est_cost_usd_today += Number(b.est_cost_usd_today || 0);
    row.est_cost_usd_7d += Number(b.est_cost_usd_7d || 0);
    row.est_cache_savings_usd_7d += Number(b.est_cache_savings_usd_7d || 0);
    row.tokens_per_min += Math.round((b.recent_5m_tokens || 0) / 5);
    if (b.last_model) row.last_model = b.last_model;
    if (b.last_seen_at && (!row.last_seen_at || b.last_seen_at > row.last_seen_at)) {
      row.last_seen_at = b.last_seen_at;
    }
  }

  // 3. Task ledger telemetry (`tasks` table — computeAgentTelemetry returns `{ agents: { [member]: bucket } }`)
  const taskTel = computeAgentTelemetry(db, { days: 7 });
  const taskTelToday = computeAgentTelemetry(db, { days: 1 });
  const todayAgents = taskTelToday?.agents || {};
  for (const m of Object.values(taskTel?.agents || {})) {
    const row = ensureRow(m.member, m.member);
    if (!row.sources.includes('tasks')) row.sources.push('tasks');
    row.task_runs += Number(m.total || 0);
    row.task_active += Number(m.active || 0);
    row.task_tokens += Number(m.total_tokens || 0);
    const totalInM = Number(m.total_input_tokens || m.prompt_tokens || 0);
    const cachedM = Number(m.cached_tokens || 0);
    const cacheCreateM = Number(m.cache_creation_tokens || 0);
    row.input_tokens += totalInM;
    row.output_tokens += Number(m.completion_tokens || 0);
    row.cached_tokens += cachedM;
    row.cache_creation_tokens += cacheCreateM;
    row.total_7d_tokens += Number(m.total_tokens || 0);
    const nonDefaultModel = Object.keys(m.models || {}).find((k) => k && k !== '__default__');
    if (nonDefaultModel && !row.last_model) row.last_model = nonDefaultModel;
    const m7d = sumTaskLedgerModelMetrics(m, m.member);
    row.est_cost_usd_7d += m7d.cost;
    row.est_cache_savings_usd_7d += m7d.savings;
    const td = todayAgents[m.member];
    if (td) {
      row.today_tokens += Number(td.total_tokens || 0);
      const mToday = sumTaskLedgerModelMetrics(td, m.member);
      row.est_cost_usd_today += mToday.cost;
    }
  }

  // 4. Optional active Ollama local models
  for (const om of (extraOllamaModels || [])) {
    const safeModel = sanitizeModelName(om.name, 'ollama');
    const row = ensureRow(`ollama-${safeModel}`, `Ollama (${safeModel})`);
    if (!row.sources.includes('ollama-ps')) row.sources.push('ollama-ps');
    row.last_model = safeModel;
    row.status = 'active';
    row.last_seen_at = new Date(nowMs).toISOString();
  }

  const agents = [];
  let todayTokens = 0;
  let total7dTokens = 0;
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalCacheCreationTokens = 0;
  let costToday = 0;
  let cost7d = 0;
  let cacheSavings7d = 0;
  let tokPerMin = 0;
  let mcpCallsTotal = 0;
  let activeCount = 0;

  for (const row of map.values()) {
    const seenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (row.task_active > 0 || row.status === 'active' || (seenMs && seenMs >= activeCutoffMs)) {
      row.status = 'active';
      activeCount += 1;
    } else if (seenMs && seenMs >= recentCutoffMs) {
      row.status = 'recent';
    } else {
      row.status = 'idle';
    }
    row.cache_hit_rate_pct = row.input_tokens > 0
      ? Number(Math.min(100, (row.cached_tokens / row.input_tokens) * 100).toFixed(1))
      : 0;
    row.tokens_per_mcp_call = row.mcp_calls > 0 ? Math.round(row.est_mcp_tokens / row.mcp_calls) : 0;
    row.token_efficiency_grade = row.input_tokens === 0
      ? 'cold'
      : (row.cache_hit_rate_pct >= 60 ? 'excellent' : (row.cache_hit_rate_pct >= 30 ? 'good' : (row.cache_hit_rate_pct >= 10 ? 'fair' : 'cold')));
    todayTokens += row.today_tokens;
    total7dTokens += row.total_7d_tokens;
    totalInputTokens += row.input_tokens;
    totalCachedTokens += row.cached_tokens;
    totalCacheCreationTokens += row.cache_creation_tokens;
    costToday += row.est_cost_usd_today;
    cost7d += row.est_cost_usd_7d;
    cacheSavings7d += row.est_cache_savings_usd_7d;
    row.est_cost_usd_today = Number(row.est_cost_usd_today.toFixed(4));
    row.est_cost_usd_7d = Number(row.est_cost_usd_7d.toFixed(4));
    row.est_cache_savings_usd_7d = Number(row.est_cache_savings_usd_7d.toFixed(4));
    tokPerMin += row.tokens_per_min;
    mcpCallsTotal += row.mcp_calls;
    agents.push(row);
  }

  agents.sort((a, b) => {
    const rank = { active: 0, recent: 1, idle: 2 };
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    if (b.total_7d_tokens !== a.total_7d_tokens) return b.total_7d_tokens - a.total_7d_tokens;
    return (b.mcp_calls || 0) - (a.mcp_calls || 0);
  });

  const totalsCacheHitRate = totalInputTokens > 0
    ? Number(Math.min(100, (totalCachedTokens / totalInputTokens) * 100).toFixed(1))
    : 0;

  return {
    scanned_at: local.scanned_at || new Date(nowMs).toISOString(),
    privacy_note: 'metadata_only_no_prompts',
    totals: {
      connected_agents: agents.length,
      active_agents: activeCount,
      today_tokens: todayTokens,
      total_7d_tokens: total7dTokens,
      input_tokens: totalInputTokens,
      cached_tokens: totalCachedTokens,
      cache_creation_tokens: totalCacheCreationTokens,
      cache_hit_rate_pct: totalsCacheHitRate,
      est_cost_usd_today: Number(costToday.toFixed(4)),
      est_cost_usd_7d: Number(cost7d.toFixed(4)),
      est_cache_savings_usd_7d: Number(cacheSavings7d.toFixed(4)),
      tokens_per_min: tokPerMin,
      mcp_calls_total: mcpCallsTotal,
    },
    hourly_buckets: local.hourly_buckets,
    agents,
  };
}

export async function getLiveAgentUsageAsync(db, opts = {}) {
  const extraOllamaModels = opts.includeOllama
    ? await probeOllamaActiveModels().catch(() => [])
    : [];
  return getLiveAgentUsage(db, { ...opts, extraOllamaModels });
}

/**
 * Audit real prompt caching hit rates, model pricing efficiency, and MCP response bloat.
 * Helps coordinators diagnose wasted input tokens and oversized tool payloads early.
 */
export function auditTokenEfficiency(db, {
  homedir = os.homedir(),
  includeLocalScan = true,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const live = getLiveAgentUsage(db, { homedir, includeLocalScan, cacheTtlMs });
  const bloatAlerts = [];
  const recommendations = [];
  const clientProfiles = [];

  let missedCacheUsd = 0;
  let estMcpTokensTotal = 0;
  let mcpErrorsTotal = 0;

  for (const a of (live.agents || [])) {
    const inTok = Number(a.input_tokens || 0);
    const cached = Number(a.cached_tokens || 0);
    const mcpCalls = Number(a.mcp_calls || 0);
    const mcpTokens = Number(a.est_mcp_tokens || 0);
    const mcpErrors = Number(a.mcp_errors || 0);

    estMcpTokensTotal += mcpTokens;
    mcpErrorsTotal += mcpErrors;

    if (mcpCalls > 0) {
      clientProfiles.push({
        client_id: a.agent_id,
        profile: a.profile || 'unknown',
        mcp_calls: mcpCalls,
        mcp_errors: mcpErrors,
        est_mcp_tokens: mcpTokens,
        tokens_per_mcp_call: a.tokens_per_mcp_call || 0,
      });
    }

    if (inTok >= 5000 && a.cache_hit_rate_pct < 60) {
      const targetCached = Math.round(inTok * 0.60);
      const recoverable = Math.max(0, targetCached - cached);
      missedCacheUsd += computeRawCacheSavingsUsd(a.last_model || a.agent_id, recoverable);
    }

    if (inTok >= 20000 && a.cache_hit_rate_pct < 25) {
      bloatAlerts.push({
        kind: 'low_prompt_cache_hit',
        severity: 'warn',
        agent_id: a.agent_id,
        cache_hit_rate_pct: a.cache_hit_rate_pct,
        input_tokens: inTok,
        message: `Prompt cache hit rate is ${a.cache_hit_rate_pct}% across ${inTok} input tokens`,
      });
    }
    if (mcpCalls >= 10 && (a.tokens_per_mcp_call || 0) > 1500) {
      bloatAlerts.push({
        kind: 'high_mcp_payload_density',
        severity: 'warn',
        agent_id: a.agent_id,
        mcp_calls: mcpCalls,
        tokens_per_mcp_call: a.tokens_per_mcp_call,
        message: `Average MCP payload is ${a.tokens_per_mcp_call} tokens/call over ${mcpCalls} calls`,
      });
    }
    if (mcpCalls >= 5 && (mcpErrors / mcpCalls) >= 0.2) {
      bloatAlerts.push({
        kind: 'mcp_error_retry_waste',
        severity: 'warn',
        agent_id: a.agent_id,
        mcp_calls: mcpCalls,
        mcp_errors: mcpErrors,
        message: `High MCP tool error rate (${mcpErrors}/${mcpCalls}) increases retry token churn`,
      });
    }
  }

  const mcpCallsTotal = Number(live.totals?.mcp_calls_total || 0);
  const avgTokensPerMcpCall = mcpCallsTotal > 0 ? Math.round(estMcpTokensTotal / mcpCallsTotal) : 0;
  const mcpErrorRatePct = mcpCallsTotal > 0 ? Number(((mcpErrorsTotal / mcpCallsTotal) * 100).toFixed(1)) : 0;

  const heavyFullClients = clientProfiles.filter((c) => c.profile === 'full' && c.tokens_per_mcp_call > 1200);
  if (heavyFullClients.length > 0) {
    recommendations.push({
      action: 'trim_mcp_profile',
      target: heavyFullClients.map((c) => c.client_id).join(', '),
      impact_estimate: 'Save ~6-7k schema tokens per fresh session init',
      detail: 'Switch high-volume clients from full (57 tools) to core (16) or cockpit (36) profile',
    });
  }
  if (avgTokensPerMcpCall > 1200 || bloatAlerts.some((b) => b.kind === 'high_mcp_payload_density')) {
    recommendations.push({
      action: 'use_compact_roster_and_packs',
      target: 'collab_roster / collab_handoff_pack',
      impact_estimate: 'Reduce tool-call payload tokens by 40-65%',
      detail: 'Use collab_roster default compact mode and pass explicit max_bytes on handoff packs',
    });
  }
  if (missedCacheUsd >= 0.01 || bloatAlerts.some((b) => b.kind === 'low_prompt_cache_hit')) {
    recommendations.push({
      action: 'pin_shared_cache_prefix',
      target: 'collab_plan(work_order=true)',
      impact_estimate: `~$${missedCacheUsd.toFixed(2)} potential 7d cache savings at 60% hit rate`,
      detail: 'Stabilize shared system prefix headers via shared_cache_prefix_sha256 before parallel dispatch',
    });
  }
  if (recommendations.length === 0) {
    recommendations.push({
      action: 'maintain_efficiency_discipline',
      target: 'fleet',
      impact_estimate: 'Healthy baseline',
      detail: 'Current prompt cache retention and compact MCP payload budgets look healthy',
    });
  }

  const hitRate = Number(live.totals?.cache_hit_rate_pct || 0);
  const totalIn = Number(live.totals?.input_tokens || 0);
  let overallGrade = 'cold';
  if (totalIn > 0) {
    if (hitRate >= 60 && bloatAlerts.length === 0) overallGrade = 'A';
    else if (hitRate >= 35 || (hitRate >= 25 && bloatAlerts.length <= 1)) overallGrade = 'B';
    else if (hitRate >= 15 || bloatAlerts.length <= 2) overallGrade = 'C';
    else overallGrade = 'D';
  } else if (mcpCallsTotal > 0) {
    overallGrade = (avgTokensPerMcpCall <= 1000 && bloatAlerts.length === 0) ? 'B' : 'C';
  }

  return {
    audited_at: new Date().toISOString(),
    overall_grade: overallGrade,
    cache_hit_rate_pct: hitRate,
    est_cost_usd_7d: live.totals.est_cost_usd_7d,
    est_cache_savings_usd_7d: live.totals.est_cache_savings_usd_7d,
    missed_cache_opportunity_usd_7d: Number(missedCacheUsd.toFixed(4)),
    mcp_efficiency: {
      mcp_calls_total: mcpCallsTotal,
      mcp_errors_total: mcpErrorsTotal,
      mcp_error_rate_pct: mcpErrorRatePct,
      est_mcp_tokens_total: estMcpTokensTotal,
      avg_tokens_per_mcp_call: avgTokensPerMcpCall,
      client_profiles: clientProfiles,
    },
    bloat_alerts: bloatAlerts,
    recommendations,
    totals: live.totals,
  };
}
