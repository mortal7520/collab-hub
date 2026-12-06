/**
 * CollabHub v9.0 — Zero-Dependency Open Standards Interop (A2A Agent Card & OTLP GenAI Traces)
 */
import { APP_VERSION } from './config.mjs';
import { getMemberStatuses } from './db.mjs';
import { clampInt, sha256Hex } from './kernel/util.mjs';
import { SPECIALTY_LANES } from './router.mjs';

const hexId = (seed, len) => sha256Hex(String(seed)).slice(0, len);

function toUnixNano(iso, fallbackMs) {
  const parsed = iso ? Date.parse(iso) : NaN;
  const ms = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : Math.trunc(fallbackMs);
  return (BigInt(Math.max(0, ms)) * 1_000_000n).toString();
}

function otlpAttr(key, value) {
  if (typeof value === 'boolean') return { key, value: { boolValue: value } };
  if (typeof value === 'number' && Number.isInteger(value)) return { key, value: { intValue: String(value) } };
  return { key, value: { stringValue: String(value) } };
}

function sanitizeSafeModel(value) {
  const s = String(value ?? '').trim().slice(0, 64);
  return s && /^[A-Za-z0-9._:/@-]{1,64}$/.test(s) ? s : null;
}

export function buildA2AAgentCard(db, { baseUrl = 'http://127.0.0.1:5290' } = {}) {
  const cleanBase = String(baseUrl || 'http://127.0.0.1:5290').replace(/\/+$/, '');
  let statuses = [];
  if (db) { try { statuses = getMemberStatuses(db) || []; } catch { statuses = []; } }

  return {
    name: 'CollabHub',
    description: 'Zero-dependency multi-agent Mission Control with 5 specialty lanes, Dual-Graph engineering map, proof-gated SHA-256 receipts, runtime approval brakes, MCP, TOON serialization, and OTLP GenAI trace export.',
    version: APP_VERSION,
    protocolVersion: '1.0',
    provider: { organization: 'CollabHub', url: 'https://github.com/mortal7520/collab-hub' },
    supportedInterfaces: [
      { url: `${cleanBase}/mcp`, protocolBinding: 'JSONRPC', protocolVersion: '2025-06-18', transport: 'streamable-http' },
      { url: `${cleanBase}/api/route/work-order`, protocolBinding: 'REST', protocolVersion: '1.0', transport: 'http' },
      { url: `${cleanBase}/api/events/stream`, protocolBinding: 'SSE', protocolVersion: '1.0', transport: 'http' },
    ],
    capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: false },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: [
      ...Object.entries(SPECIALTY_LANES).map(([lane, spec]) => ({
        id: lane, name: lane, description: spec.summary,
        tags: [...(spec.categories || []), ...Object.keys(spec.sub_lanes || {})],
      })),
      {
        id: 'dual_graph_mission', name: 'Dual-Graph Mission & Proof-Gated Approvals',
        description: 'Shared Asset Graph PageRank/Blast-Radius, Exploration Frontier, SHA-256 Receipts, and Interrupt-Resume Brakes.',
        tags: ['dual-graph', 'pagerank', 'blast-radius', 'evidence-receipts', 'approval-gates'],
      },
    ],
    x_collabhub: {
      mcp_profiles: { core: 16, cockpit: 36, full: 57 },
      formats: ['json', 'toon'],
      otlp_traces_url: `${cleanBase}/api/traces/otlp`,
      total_members: statuses.length,
      online_members: statuses.filter((m) => m && (m.state === 'online' || m.state === 'idle')).length,
    },
  };
}

export function exportOtlpGenAiTraces(db, { batchId = null, taskId = null, limit = 50 } = {}) {
  const boundedLimit = clampInt(limit, 1, 200, 50);
  const clauses = [];
  const params = [];
  if (taskId) { clauses.push('task_id = ?'); params.push(String(taskId)); }
  if (batchId) { clauses.push('batch_id = ?'); params.push(String(batchId)); }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let rows = [];
  if (db) {
    try {
      rows = db.prepare(`
        SELECT task_id, batch_id, parent_task_id, member, role, channel, state, error_code, evidence_json, created_at, updated_at
        FROM tasks ${where} ORDER BY created_at DESC LIMIT ?
      `).all(...params, boundedLimit);
    } catch { rows = []; }
  }

  const nowMs = Date.now();
  const traceIds = new Set();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;

  const spans = rows.map((row) => {
    const traceId = hexId(row.batch_id || row.task_id, 32);
    traceIds.add(traceId);
    const startNanoStr = toUnixNano(row.created_at, nowMs);
    let endNanoStr = toUnixNano(row.updated_at, nowMs);
    if (BigInt(endNanoStr) < BigInt(startNanoStr)) endNanoStr = startNanoStr;

    let modelName = null;
    let inputTok = 0;
    let outputTok = 0;
    let cacheReadTok = 0;
    let cacheCreateTok = 0;
    if (row.evidence_json) {
      try {
        const ev = JSON.parse(row.evidence_json);
        const u = ev?.usage;
        modelName = sanitizeSafeModel(ev?.model || u?.model);
        if (u && typeof u === 'object') {
          const posInt = (v) => Math.max(0, Math.trunc(Number(v || 0) || 0));
          inputTok = posInt(u.input_tokens ?? u.prompt_tokens);
          outputTok = posInt(u.output_tokens ?? u.completion_tokens);
          cacheReadTok = posInt(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cached_input_tokens ?? u.prompt_tokens_details?.cached_tokens);
          cacheCreateTok = posInt(u.cache_creation_input_tokens);
        }
      } catch { /* ignore malformed evidence JSON */ }
    }
    totalInputTokens += inputTok;
    totalOutputTokens += outputTok;
    totalCachedTokens += cacheReadTok;

    return {
      traceId, spanId: hexId(row.task_id, 16), parentSpanId: row.parent_task_id ? hexId(row.parent_task_id, 16) : '',
      name: `invoke_agent ${row.member || 'unknown'}`, kind: 3, startTimeUnixNano: startNanoStr, endTimeUnixNano: endNanoStr,
      attributes: [
        otlpAttr('gen_ai.operation.name', 'invoke_agent'),
        otlpAttr('gen_ai.agent.name', row.member || 'unknown'),
        otlpAttr('gen_ai.agent.id', row.task_id),
        ...(modelName ? [otlpAttr('gen_ai.request.model', modelName)] : []),
        otlpAttr('gen_ai.usage.input_tokens', inputTok),
        otlpAttr('gen_ai.usage.output_tokens', outputTok),
        otlpAttr('gen_ai.usage.cache_read.input_tokens', cacheReadTok),
        otlpAttr('gen_ai.usage.cache_creation.input_tokens', cacheCreateTok),
        otlpAttr('collabhub.role', row.role || 'researcher'),
        otlpAttr('collabhub.channel', row.channel || 'default'),
        otlpAttr('collabhub.state', row.state || 'unknown'),
        ...(row.batch_id ? [otlpAttr('collabhub.batch_id', row.batch_id)] : []),
        ...(row.error_code ? [otlpAttr('error.type', String(row.error_code).slice(0, 64))] : []),
      ],
      status: {
        code: row.state === 'completed' ? 1 : (['failed', 'stalled', 'cancelled'].includes(row.state) ? 2 : 0),
        ...(row.error_code ? { message: String(row.error_code).slice(0, 120) } : {}),
      },
    };
  });

  return {
    resourceSpans: [{
      resource: { attributes: [otlpAttr('service.name', 'collab-hub'), otlpAttr('service.version', APP_VERSION)] },
      scopeSpans: [{ scope: { name: 'collab-hub.telemetry', version: APP_VERSION }, spans }],
    }],
    summary: { trace_count: traceIds.size, span_count: spans.length, total_input_tokens: totalInputTokens, total_output_tokens: totalOutputTokens, total_cached_tokens: totalCachedTokens },
  };
}
