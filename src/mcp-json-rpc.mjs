import os from 'node:os';
import { APP_VERSION } from './config.mjs';
import { touchPassiveDesktopHeartbeat } from './db.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';
import { makeError } from './kernel/util.mjs';
import { recordMcpClientActivity } from './live-usage.mjs';
import { CHAT_STRIP_RESOURCE_URI, COCKPIT_RESOURCE_URI, MCP_APP_MIME_TYPE, buildChatStripAppHtml, buildCockpitAppHtml, formatCyberHudCard } from './mcp-app-ui.mjs';
import { MCP_APP_RESOURCES, getToolsForProfile } from './mcp-catalog.mjs';
import { handleToolCall } from './mcp-tool-dispatch.mjs';
import { sanitizeMcpActor } from './mcp-tool-policy.mjs';
import { isIndependentHandoff } from './session-client.mjs';
import { encodeToon } from './toon.mjs';

const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const GATE_ERRORS = new Set([
  'APPROVAL_REQUIRED', 'EXECUTION_BRAKE_DENIED', 'SCOPE_DENIED', 'OUT_OF_SCOPE', 'FANOUT_BRAKE_DENIED',
  'RETRY_BRAKE_DENIED', 'STUCK_BRAKE_DENIED', 'RISK_GATE_DENIED', 'OPERATOR_AUTHORITY_REQUIRED', 'TOOL_NOT_ALLOWED_IN_PROFILE',
]);

const inferDesktopMember = (name) => {
  const s = String(name || '').toLowerCase();
  return /antigravity|agy|gemini/.test(s) ? 'agy' : (/codex/.test(s) ? 'codex' : (/claude/.test(s) ? 'claude' : null));
};
const clientMeta = (ss, transport, profile) => ({
  clientId: ss.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
  clientName: ss.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
  clientVersion: ss.detectedClientVersion || '', transport, profile,
});
const pulseHeartbeat = (db, ss) => {
  if (ss.detectedHostMember) try { touchPassiveDesktopHeartbeat(db, ss.detectedHostMember, ss.detectedClientName); } catch { /* best-effort */ }
};

function recordToolTurn(db, ss, transport, profile, toolName, bytesIn, bytesOut, isError, verifiedMerged) {
  recordMcpClientActivity(db, { ...clientMeta(ss, transport, profile), toolName: isError ? toolName || 'unknown' : toolName, bytesIn, bytesOut, isError });
  try {
    ensureKernelPacksBooted();
    callCapabilitySync('perf-optimizer:token-roi', {
      db, action: 'record_turn', lane: ss.detectedHostMember || transport || 'mcp', pack_id: 'mcp-gateway',
      tool_name: toolName || 'unknown', tool_failed: isError, input_tokens: Math.ceil(bytesIn / 4), cached_tokens: 0,
      output_tokens: Math.ceil(bytesOut / 4), cost_usd: Number((((bytesIn + bytesOut) / 4) * 0.000003).toFixed(6)), verified_merged: verifiedMerged,
    }, { fallback: null });
  } catch { /* best-effort telemetry */ }
}

async function invokeMcpTool(db, id, params, { profile, allowlist, transport, signal, sessionState, activeControllers, allowOperatorMutations, operatorPrincipal }) {
  const reqKey = String(id);
  if (activeControllers?.has(reqKey)) return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Request ID is already in use in this session' } };
  const rawArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  const proxiedArgs = params?.name === 'collab_mcp_call_tool' && rawArgs.server_id === 'collab-hub' && rawArgs.arguments && typeof rawArgs.arguments === 'object' ? rawArgs.arguments : null;
  const bytesIn = Buffer.byteLength(JSON.stringify(rawArgs), 'utf8');
  const effTool = proxiedArgs ? String(rawArgs.tool_name || '').trim() : params?.name;
  const suppress = rawArgs.persist_scan === false || proxiedArgs?.persist_scan === false
    || (effTool === 'collab_dispatch' && (proxiedArgs ?? rawArgs).session_action === 'returns') || Boolean(db?.__collabHubSnapshot);

  const ac = new AbortController();
  activeControllers?.set(reqKey, ac);
  const onOuterAbort = () => ac.abort('outer_signal_aborted');
  signal?.addEventListener?.('abort', onOuterAbort, { once: true });
  try {
    if (ac.signal.aborted) return null;
    if (!suppress) pulseHeartbeat(db, sessionState);
    const requestedTool = String(params?.name || '');
    if (!getToolsForProfile(profile, allowlist).some((t) => t.name === requestedTool)) {
      throw makeError('TOOL_NOT_ALLOWED_IN_PROFILE', `TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${requestedTool}" is disabled for profile="${profile}"`);
    }
    let osUser = '';
    try { osUser = os.userInfo().username; } catch { /* ignore */ }
    const trustedSessionActor = `${transport}:${sanitizeMcpActor(operatorPrincipal || process.env.COLLAB_HUB_MCP_OPERATOR_PRINCIPAL || osUser || 'local-operator', 48, 'local-operator')}`;
    const result = await handleToolCall(db, params?.name, params?.arguments || {}, {
      signal: signal?.aborted ? signal : ac.signal, fromMcpProtocol: true, profile, allowlist,
      allowOperatorMutations: allowOperatorMutations === true, trustedSessionActor,
    });
    if (ac.signal.aborted) return null;
    const wantToon = params?.arguments?._format === 'toon' || process.env.COLLAB_HUB_MCP_FORMAT === 'toon';
    const textContent = params?.name === 'collab_cockpit'
      ? `${formatCyberHudCard(result)}\n\nTip: Interactive 60fps MCP App Cockpit attached (${COCKPIT_RESOURCE_URI}).`
      : (wantToon ? encodeToon(result) : (process.env.COLLAB_HUB_MCP_PRETTY === '1' ? JSON.stringify(result, null, 2) : JSON.stringify(result)));
    if (!suppress) {
      const merged = (params?.name === 'collab_worktree_merge' && result?.merged === true)
        || (params?.name === 'collab_merge_queue' && params?.arguments?.action === 'process' && Array.isArray(result?.merged) && result.merged.length > 0);
      recordToolTurn(db, sessionState, transport, profile, params?.name, bytesIn, Buffer.byteLength(textContent, 'utf8'), false, merged);
    }
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: textContent }], structuredContent: result } };
  } catch (toolErr) {
    if (ac.signal.aborted) return null;
    const errMsg = String(toolErr.message || toolErr);
    const isGate = toolErr?.code === 'APPROVAL_REQUIRED' || Boolean(toolErr?.gate) || GATE_ERRORS.has(toolErr?.code);
    if (!suppress && params?.name && params.name !== 'collab_evolve' && !GATE_ERRORS.has(toolErr?.code)) {
      try {
        ensureKernelPacksBooted();
        callCapabilitySync('self-evolution:record-item', {
          db, source: 'mcp_tool_error', category: 'tool_ux', severity: 'medium', component: String(params.name).slice(0, 64),
          title: `MCP tool ${params.name} failed`, evidenceSummary: errMsg.slice(0, 220), proposedFix: `Check prerequisites and schema arguments before calling ${params.name}.`,
        }, { fallback: null });
      } catch { /* best-effort */ }
    }
    const sessionErr = (rawArgs.session_action !== undefined || isIndependentHandoff(rawArgs) || toolErr.code === 'INVALID_TURN_CONTEXT') && ['collab_dispatch', 'collab_agent_list'].includes(params?.name);
    const structuredErr = isGate || sessionErr ? {
      ok: false, code: toolErr.code || (sessionErr ? 'SESSION_INPUT_ERROR' : 'EXECUTION_BRAKE_DENIED'), error: errMsg,
      approval: toolErr.approval || null, gate: toolErr.gate || null,
      ...(sessionErr && toolErr.request_id ? { request_id: toolErr.request_id } : {}),
      ...(sessionErr && toolErr.session ? { session: toolErr.session } : {}),
    } : null;
    const errText = structuredErr ? JSON.stringify(structuredErr, null, 2) : errMsg;
    if (!suppress) recordToolTurn(db, sessionState, transport, profile, params?.name, bytesIn, Buffer.byteLength(errText, 'utf8'), true, false);
    return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: errText }], ...(structuredErr ? { structuredContent: structuredErr } : {}) } };
  } finally {
    signal?.removeEventListener?.('abort', onOuterAbort);
    activeControllers?.delete(reqKey);
  }
}

export async function handleMcpJsonRpcMessage(db, msg, opts = {}) {
  const { profile = 'full', allowlist = null, transport = 'stdio', signal = null, sessionState = {}, activeControllers = null, allowOperatorMutations = false, operatorPrincipal = null } = opts;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const { id, method, params } = msg;
  if (!Object.hasOwn(msg, 'id') || id === undefined) {
    if (method === 'notifications/cancelled' && params?.requestId !== undefined) activeControllers?.get(String(params.requestId))?.abort(params.reason || 'client_cancelled');
    return null;
  }
  const ok = (result) => ({ jsonrpc: '2.0', id, result }), fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const methods = {
    initialize: () => {
      sessionState.detectedClientName = String(params?.clientInfo?.name || '');
      sessionState.detectedClientVersion = String(params?.clientInfo?.version || '');
      sessionState.detectedHostMember = inferDesktopMember(sessionState.detectedClientName);
      if (!db?.__collabHubSnapshot) { pulseHeartbeat(db, sessionState); recordMcpClientActivity(db, clientMeta(sessionState, transport, profile)); }
      return ok({
        protocolVersion: SUPPORTED_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {}, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: 'collab-hub', version: APP_VERSION },
      });
    },
    ping: () => ok({}),
    'tools/list': () => ok({ tools: getToolsForProfile(profile, allowlist) }),
    'resources/list': () => ok({ resources: MCP_APP_RESOURCES }),
    'resources/read': () => {
      const uri = params?.uri;
      const html = uri === COCKPIT_RESOURCE_URI ? buildCockpitAppHtml({ showTaskLogs: getToolsForProfile(profile, allowlist).some((t) => t.name === 'collab_tasks') }) : (uri === CHAT_STRIP_RESOURCE_URI ? buildChatStripAppHtml() : null);
      return html ? ok({ contents: [{ uri, mimeType: MCP_APP_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: false } } }] }) : fail(-32602, `Unknown resource URI: ${uri}`);
    },
    'tools/call': () => invokeMcpTool(db, id, params, { profile, allowlist, transport, signal, sessionState, activeControllers, allowOperatorMutations, operatorPrincipal }),
  };
  try {
    return typeof method === 'string' && Object.hasOwn(methods, method) ? await methods[method]() : fail(-32601, `Method not found: ${method}`);
  } catch (err) {
    return fail(-32603, String(err.message || err));
  }
}
