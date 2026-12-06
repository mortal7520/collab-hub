import { randomBytes, randomUUID } from 'node:crypto';
import { evaluateConstitutionalGate, tagDataTaint } from './collab-v6.mjs';
import { APP_VERSION } from './config.mjs';
import { logEvent } from './db.mjs';
import { clampInt, isPlainObject, nowIso } from './kernel/util.mjs';

export const ACP_PROTOCOL_VERSION = 'schema-v1.35.0';
export const MCP_PROTOCOL_VERSION = '2026-07-28';
export const AG_UI_PROTOCOL_VERSION = '1.0';
export const A2A_PROTOCOL_VERSION = '1.0.1';
export const ACP_SUPPORTED_METHODS = Object.freeze(['initialize', 'session/new', 'session/prompt', 'session/request_permission', 'session/cancel']);

const MAX_ACP_SESSIONS = 500;
const MAX_ACP_TURNS_PER_SESSION = 200;
const ACP_SESSIONS = new Map();

const escapeJsonPointer = (seg) => String(seg).replace(/~/g, '~0').replace(/\//g, '~1');
const rpcOk = (id, result) => ({ jsonrpc: '2.0', id: id ?? null, result });
const rpcErr = (id, code, message, data = undefined) => ({ jsonrpc: '2.0', id: id ?? null, error: data !== undefined ? { code, message, data } : { code, message } });
const logAcp = (db, eventType, actor, payload) => { if (db) logEvent(db, { eventType, actor, payload }); };

function createAcpSession(sessionId, params, subagentRunId, now, { cwd = null, mode = 'supervised' } = {}) {
  const session = {
    session_id: sessionId, cwd, mode, actor: String(params.actor || 'acp-agent').trim(),
    subagentRunId, status: 'active', cancelled: false, turns: [], created_at: now, updated_at: now,
  };
  if (ACP_SESSIONS.size >= MAX_ACP_SESSIONS && !ACP_SESSIONS.has(sessionId)) {
    const oldestKey = ACP_SESSIONS.keys().next().value;
    if (oldestKey) ACP_SESSIONS.delete(oldestKey);
  }
  ACP_SESSIONS.set(sessionId, session);
  return session;
}

export const getAcpSession = (sessionId) => ACP_SESSIONS.get(String(sessionId || '')) || null;
export const listAcpSessions = (limit = 50) => [...ACP_SESSIONS.values()].slice(-clampInt(limit || 50, 1, 200, 50)).reverse();

export function createAcpJsonRpcRequest(method, params = {}, { id = randomUUID(), subagentRunId = null } = {}) {
  const cleanMethod = String(method || '').trim();
  if (!cleanMethod) throw new Error('ACP JSON-RPC method is required');
  const normalizedParams = isPlainObject(params) ? { ...params } : {};
  const runId = subagentRunId ?? normalizedParams.subagentRunId ?? normalizedParams.subagent_run_id ?? null;
  if (runId !== null && runId !== undefined && String(runId).trim()) normalizedParams.subagentRunId = String(runId).trim();
  return { jsonrpc: '2.0', id, method: cleanMethod, params: normalizedParams };
}

export const formatAcpNdjsonLine = (message) => `${JSON.stringify(message)}\n`;

export function parseAcpNdjsonStream(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/);
  const messages = [];
  const errors = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) errors.push({ line: i + 1, error: 'NDJSON line must be a JSON object', raw_preview: trimmed.slice(0, 120) });
      else messages.push(parsed);
    } catch (err) {
      errors.push({ line: i + 1, error: `Malformed JSON: ${err.message}`, raw_preview: trimmed.slice(0, 120) });
    }
  }
  return { messages, errors, total_lines: lines.length, parsed_count: messages.length, error_count: errors.length };
}

function extractSubagentRunId(msg, params) {
  const raw = params?.subagentRunId ?? params?.subagent_run_id ?? msg?.subagentRunId ?? msg?.subagent_run_id ?? null;
  return raw === null || raw === undefined ? null : (String(raw).trim() || null);
}

const ACP_HANDLERS = {
  initialize(db, id, params, subagentRunId) {
    const clientInfo = isPlainObject(params.clientInfo) ? params.clientInfo : null;
    logAcp(db, 'v6.acp.initialize', clientInfo?.name || 'acp-client', { protocol_version: ACP_PROTOCOL_VERSION, subagentRunId });
    return rpcOk(id, {
      protocolVersion: ACP_PROTOCOL_VERSION,
      serverInfo: { name: 'collab-hub-acp-bridge', version: APP_VERSION },
      capabilities: { sessions: true, permissionGate: true, constitutionalCharter: true, subagentRunId: true, ndjsonStreaming: true, agUiDeltaStream: true },
      methods: ACP_SUPPORTED_METHODS,
      subagentRunId,
    });
  },
  'session/new'(db, id, params, subagentRunId) {
    const sessionId = String(params.sessionId || params.session_id || `acp_${randomBytes(8).toString('hex')}`).trim();
    const now = nowIso();
    const session = createAcpSession(sessionId, params, subagentRunId, now, {
      cwd: String(params.cwd || '').trim() || null, mode: String(params.mode || 'supervised').trim(),
    });
    logAcp(db, 'v6.acp.session_new', session.actor, { session_id: sessionId, mode: session.mode, subagentRunId });
    return rpcOk(id, { sessionId, protocolVersion: ACP_PROTOCOL_VERSION, status: session.status, mode: session.mode, subagentRunId, createdAt: now });
  },
  'session/prompt'(db, id, params, subagentRunId) {
    const sessionId = String(params.sessionId || params.session_id || '').trim();
    const promptText = typeof params.prompt === 'string' ? params.prompt : (typeof params.content === 'string' ? params.content : '');
    if (!sessionId) return rpcErr(id, -32602, 'sessionId is required for session/prompt');
    if (!promptText.trim()) return rpcErr(id, -32602, 'prompt or content string is required for session/prompt');

    const session = ACP_SESSIONS.get(sessionId) || createAcpSession(sessionId, params, subagentRunId, nowIso());
    if (session.cancelled) return rpcErr(id, -32002, `ACP session "${sessionId}" has been cancelled`, { sessionId, subagentRunId });

    const effectiveRunId = subagentRunId || session.subagentRunId || null;
    const sourceKind = String(params.sourceKind || params.source_kind || 'trusted').trim();
    const actor = String(params.actor || session.actor || 'acp-agent');
    const taint = tagDataTaint({ content: promptText, sourceKind });
    const gate = db
      ? evaluateConstitutionalGate(db, { actionType: 'acp_session_prompt', command: promptText, payload: params.metadata || {}, actor, sourceKind })
      : { allowed: taint.safe_for_control_plane, decision: taint.safe_for_control_plane ? 'allow' : 'block', blocked_by: [], warnings: [], taint };
    if (!gate.allowed) {
      return rpcErr(id, -32003, 'Blocked by CollabHub Constitutional Never-Do Charter', { sessionId, subagentRunId: effectiveRunId, decision: gate.decision, blocked_by: gate.blocked_by, taint });
    }

    const turnId = `turn_${randomBytes(6).toString('hex')}`;
    const now = nowIso();
    session.turns.push({ turn_id: turnId, subagentRunId: effectiveRunId, prompt_length: promptText.length, taint_level: taint.taint_level, created_at: now });
    if (session.turns.length > MAX_ACP_TURNS_PER_SESSION) session.turns.splice(0, session.turns.length - MAX_ACP_TURNS_PER_SESSION);
    session.updated_at = now;
    logAcp(db, 'v6.acp.session_prompt', actor, { session_id: sessionId, turn_id: turnId, subagentRunId: effectiveRunId, taint_level: taint.taint_level });
    return rpcOk(id, {
      sessionId, turnId, status: 'accepted', stopReason: 'accepted', subagentRunId: effectiveRunId, taint,
      gate: { allowed: gate.allowed, decision: gate.decision, warnings: gate.warnings }, acceptedAt: now,
    });
  },
  'session/request_permission'(db, id, params, subagentRunId, opts) {
    const sessionId = String(params.sessionId || params.session_id || 'acp_default').trim();
    const session = ACP_SESSIONS.get(sessionId) || null;
    const effectiveRunId = subagentRunId || session?.subagentRunId || null;
    const actionType = String(params.actionType ?? params.action_type ?? params.toolCall?.kind ?? params.toolCall?.title ?? 'tool_execution').trim();
    const command = String(params.command ?? params.toolCall?.command ?? params.toolCall?.rawInput ?? '');
    const actor = String(params.actor || session?.actor || 'acp-agent').trim();
    // Never accept untrusted params.approverActor; derive strictly from verified server operator context
    const approverActor = (typeof opts?.verifiedApproverActor === 'string' && opts.verifiedApproverActor.trim()) ? opts.verifiedApproverActor.trim() : null;
    const sourceKind = String(params.sourceKind ?? params.source_kind ?? 'trusted').trim();
    const gate = db
      ? evaluateConstitutionalGate(db, {
        actionType, command, payload: params.payload ?? params.toolCall ?? {}, actor, approverActor, sourceKind,
        approvalBinding: params.approvalBinding ?? params.approval_binding ?? null,
        currentPlanRevisionSha: params.currentPlanRevisionSha ?? params.current_plan_revision_sha ?? '',
      })
      : { allowed: false, decision: 'block', blocked_by: [{ rule_id: 'missing-db-context', title: 'Database handle unavailable for constitutional check' }], warnings: [], taint: tagDataTaint({ content: command, sourceKind }) };

    logAcp(db, 'v6.acp.permission_evaluated', actor, {
      session_id: sessionId, subagentRunId: effectiveRunId, action_type: actionType,
      allowed: gate.allowed, decision: gate.decision, blocked_rules: gate.blocked_by.map((b) => b.rule_id),
    });
    return rpcOk(id, {
      sessionId, subagentRunId: effectiveRunId, actionType, outcome: gate.allowed ? 'allow_once' : 'reject_constitutional',
      allowed: gate.allowed, decision: gate.decision, blocked_by: gate.blocked_by, warnings: gate.warnings,
      taint: gate.taint, approval_verification: gate.approval_verification || null, evaluatedAt: gate.evaluated_at || nowIso(),
    });
  },
  'session/cancel'(db, id, params, subagentRunId) {
    const sessionId = String(params.sessionId || params.session_id || '').trim();
    if (!sessionId) return rpcErr(id, -32602, 'sessionId is required for session/cancel');
    const now = nowIso();
    const session = ACP_SESSIONS.get(sessionId);
    const effectiveRunId = subagentRunId || session?.subagentRunId || null;
    if (session) { session.cancelled = true; session.status = 'cancelled'; session.updated_at = now; }
    logAcp(db, 'v6.acp.session_cancel', String(params.actor || session?.actor || 'operator'), { session_id: sessionId, subagentRunId: effectiveRunId, reason: String(params.reason || '') });
    return rpcOk(id, { sessionId, subagentRunId: effectiveRunId, status: 'cancelled', found: Boolean(session), cancelledAt: now });
  },
};

export function handleAcpRpcMessage(db, msg, opts = {}) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
    return rpcErr(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 ACP request');
  }
  const method = msg.method.trim();
  const handler = Object.hasOwn(ACP_HANDLERS, method) ? ACP_HANDLERS[method] : null;
  if (!handler) return rpcErr(msg.id ?? null, -32601, `Unsupported ACP method "${method}"`, { supported_methods: ACP_SUPPORTED_METHODS });
  const params = isPlainObject(msg.params) ? msg.params : {};
  return handler(db, msg.id ?? null, params, extractSubagentRunId(msg, params), opts);
}

export function encodeAgUiEvent(type, payload = {}, { eventId = null, timestamp = Date.now() } = {}) {
  const cleanType = String(type || 'CUSTOM').trim().toUpperCase().replace(/[^A-Z0-9_:-]/g, '') || 'CUSTOM';
  const envelope = { type: cleanType, timestamp, ...(isPlainObject(payload) ? payload : { value: payload }) };
  const idLine = eventId ? `id: ${String(eventId).replace(/[\r\n]/g, '')}\n` : '';
  return `${idLine}event: ${cleanType}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

export function computeJsonPatch(prevState, nextState, basePath = '') {
  if (Object.is(prevState, nextState)) return [];
  if (Array.isArray(prevState) && Array.isArray(nextState)) {
    const ops = [];
    for (let i = 0; i < Math.min(prevState.length, nextState.length); i += 1) ops.push(...computeJsonPatch(prevState[i], nextState[i], `${basePath}/${i}`));
    for (let i = prevState.length; i < nextState.length; i += 1) ops.push({ op: 'add', path: `${basePath}/${i}`, value: nextState[i] });
    for (let i = prevState.length - 1; i >= nextState.length; i -= 1) ops.push({ op: 'remove', path: `${basePath}/${i}` });
    return ops;
  }
  if (isPlainObject(prevState) && isPlainObject(nextState)) {
    const ops = [];
    const prevKeys = Object.keys(prevState).sort();
    const nextKeys = Object.keys(nextState).sort();
    const nextSet = new Set(nextKeys);
    const prevSet = new Set(prevKeys);
    for (const k of prevKeys) if (!nextSet.has(k)) ops.push({ op: 'remove', path: `${basePath}/${escapeJsonPointer(k)}` });
    for (const k of nextKeys) {
      const ptr = `${basePath}/${escapeJsonPointer(k)}`;
      if (!prevSet.has(k)) ops.push({ op: 'add', path: ptr, value: nextState[k] });
      else ops.push(...computeJsonPatch(prevState[k], nextState[k], ptr));
    }
    return ops;
  }
  return [{ op: 'replace', path: basePath || '', value: nextState }];
}

export function buildAgUiStateDelta(prevState, nextState, { eventId = null, timestamp = Date.now() } = {}) {
  const delta = computeJsonPatch(prevState, nextState);
  return {
    type: 'STATE_DELTA', protocol: `AG-UI/${AG_UI_PROTOCOL_VERSION}`, patch_format: 'RFC-6902',
    op_count: delta.length, delta, timestamp, sse: encodeAgUiEvent('STATE_DELTA', { delta }, { eventId, timestamp }),
  };
}

export function getProtocolConvergenceInfo(baseUrl = 'http://127.0.0.1:5290') {
  const cleanBase = String(baseUrl || 'http://127.0.0.1:5290').replace(/\/+$/, '');
  return {
    version: APP_VERSION, zero_runtime_dependencies: true, architecture: '4-standards-over-2-primitives',
    primitives: ['JSON-RPC 2.0 NDJSON', 'HTTP POST/SSE'],
    standards: {
      acp: {
        name: 'Agent Client Protocol (ACP)', version: `v1 (${ACP_PROTOCOL_VERSION})`, schema_version: ACP_PROTOCOL_VERSION,
        transport: 'jsonrpc-2.0-ndjson + http-post', endpoint: `${cleanBase}/api/v6/acp/rpc`,
        methods: ACP_SUPPORTED_METHODS, features: ['subagentRunId', 'constitutional_permission_gate', 'camel_taint_check'],
      },
      mcp: {
        name: 'Model Context Protocol (MCP)', version: MCP_PROTOCOL_VERSION, transport: 'stdio-ndjson + streamable-http',
        endpoint: `${cleanBase}/mcp`, profiles: { core: 16, cockpit: 36, full: 57 }, features: ['sep-1865-mcp-app', 'tool_profiles', 'toon_encoding'],
      },
      ag_ui: {
        name: 'Agent-User Interaction Protocol (AG-UI)', version: AG_UI_PROTOCOL_VERSION, transport: 'http-sse',
        endpoint: `${cleanBase}/api/v6/ag-ui/stream`, patch_format: 'RFC-6902',
        events: ['RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'RUN_FINISHED', 'CUSTOM'],
      },
      a2a: {
        name: 'Agent-to-Agent Protocol (A2A)', version: `v${A2A_PROTOCOL_VERSION}`, transport: 'http-json',
        endpoint: `${cleanBase}/.well-known/agent-card.json`, features: ['agent_card_discovery', 'specialty_lane_skills', 'otlp_genai_traces'],
      },
    },
    active_acp_sessions: ACP_SESSIONS.size,
  };
}

export default {
  ACP_PROTOCOL_VERSION, MCP_PROTOCOL_VERSION, AG_UI_PROTOCOL_VERSION, A2A_PROTOCOL_VERSION, ACP_SUPPORTED_METHODS,
  getAcpSession, listAcpSessions, createAcpJsonRpcRequest, formatAcpNdjsonLine, parseAcpNdjsonStream,
  handleAcpRpcMessage, encodeAgUiEvent, computeJsonPatch, buildAgUiStateDelta, getProtocolConvergenceInfo,
};
