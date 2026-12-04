import { sanitizeMcpActor } from './mcp-tool-policy.mjs';
import os from 'node:os';
import { touchPassiveDesktopHeartbeat } from './db.mjs';
import { COCKPIT_RESOURCE_URI, formatCyberHudCard } from './mcp-app-ui.mjs';
import { recordMcpClientActivity } from './live-usage.mjs';
import { encodeToon } from './toon.mjs';
import { callCapabilitySync, ensureKernelPacksBooted } from './kernel/index.mjs';
import { getToolsForProfile } from './mcp-catalog.mjs';
import { handleToolCall } from './mcp-tool-dispatch.mjs';

const GATE_ERROR_CODES = new Set([
  'APPROVAL_REQUIRED', 'EXECUTION_BRAKE_DENIED', 'SCOPE_DENIED', 'OUT_OF_SCOPE',
  'FANOUT_BRAKE_DENIED', 'RETRY_BRAKE_DENIED', 'STUCK_BRAKE_DENIED', 'RISK_GATE_DENIED',
  'OPERATOR_AUTHORITY_REQUIRED', 'TOOL_NOT_ALLOWED_IN_PROFILE',
]);

function recordToolTurn(db, sessionState, transport, profile, toolName, bytesIn, bytesOut, isError, verifiedMerged) {
  recordMcpClientActivity(db, {
    clientId: sessionState.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
    clientName: sessionState.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
    clientVersion: sessionState.detectedClientVersion || '',
    transport,
    profile,
    toolName: isError ? toolName || 'unknown' : toolName,
    bytesIn,
    bytesOut,
    isError,
  });
  try {
    ensureKernelPacksBooted();
    callCapabilitySync('perf-optimizer:token-roi', {
      db,
      action: 'record_turn',
      lane: sessionState.detectedHostMember || transport || 'mcp',
      pack_id: 'mcp-gateway',
      tool_name: toolName || 'unknown',
      tool_failed: isError,
      input_tokens: Math.ceil(bytesIn / 4),
      cached_tokens: 0,
      output_tokens: Math.ceil(bytesOut / 4),
      cost_usd: Number((((bytesIn + bytesOut) / 4) * 0.000003).toFixed(6)),
      verified_merged: verifiedMerged,
    }, { fallback: null });
  } catch (roiErr) { void roiErr; }
}

export async function invokeMcpTool(db, id, params, {
  profile, allowlist, transport, signal, sessionState, cancelledIds,
  activeControllers, allowOperatorMutations, operatorPrincipal,
}) {
  const reqKey = String(id);
  if (activeControllers?.has(reqKey)) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Request ID is already in use in this session' } };
  }
  const rawCallArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  const proxiedLocalArgs = (
    params?.name === 'collab_mcp_call_tool'
    && rawCallArgs.server_id === 'collab-hub'
    && rawCallArgs.arguments
    && typeof rawCallArgs.arguments === 'object'
  ) ? rawCallArgs.arguments : null;
  const bytesIn = Buffer.byteLength(JSON.stringify(rawCallArgs), 'utf8');
  const suppressWriteTelemetry = rawCallArgs.persist_scan === false
    || proxiedLocalArgs?.persist_scan === false
    || Boolean(db?.__collabHubSnapshot);
  const ac = new AbortController();
  activeControllers?.set(reqKey, ac);
  const onOuterAbort = () => ac.abort('outer_signal_aborted');
  signal?.addEventListener?.('abort', onOuterAbort, { once: true });
  try {
    if (cancelledIds.delete(reqKey)) return null;
    if (!suppressWriteTelemetry && sessionState.detectedHostMember) {
      try { touchPassiveDesktopHeartbeat(db, sessionState.detectedHostMember, sessionState.detectedClientName); } catch {}
    }
    const effectiveSignal = signal?.aborted ? signal : ac.signal;
    const requestedTool = String(params?.name || '');
    if (!getToolsForProfile(profile, allowlist).some((tool) => tool.name === requestedTool)) {
      throw Object.assign(
        new Error(`TOOL_NOT_ALLOWED_IN_PROFILE: Tool "${requestedTool}" is disabled for profile="${profile}"`),
        { code: 'TOOL_NOT_ALLOWED_IN_PROFILE' },
      );
    }
    const operatorAuthorized = allowOperatorMutations === true;
    const rawPrincipal = operatorPrincipal
      || process.env.COLLAB_HUB_MCP_OPERATOR_PRINCIPAL
      || (() => { try { return os.userInfo().username; } catch { return ''; } })()
      || 'local-operator';
    const cleanPrincipal = sanitizeMcpActor(rawPrincipal, 48, 'local-operator');
    const trustedActor = `${transport}:${cleanPrincipal}`;
    const result = await handleToolCall(db, params?.name, params?.arguments || {}, {
      signal: effectiveSignal,
      fromMcpProtocol: true,
      profile,
      allowlist,
      allowOperatorMutations: operatorAuthorized,
      trustedSessionActor: trustedActor,
    });
    if (cancelledIds.delete(reqKey) || ac.signal.aborted) return null;
    const compactJson = process.env.COLLAB_HUB_MCP_PRETTY !== '1';
    const wantToon = params?.arguments?._format === 'toon' || process.env.COLLAB_HUB_MCP_FORMAT === 'toon';
    const textContent = params?.name === 'collab_cockpit'
      ? `${formatCyberHudCard(result)}\n\nTip: Interactive 60fps MCP App Cockpit attached (${COCKPIT_RESOURCE_URI}).`
      : (wantToon ? encodeToon(result) : (compactJson ? JSON.stringify(result) : JSON.stringify(result, null, 2)));
    const bytesOut = Buffer.byteLength(textContent, 'utf8');
    if (!suppressWriteTelemetry) {
      const isVerifiedMerge = (
        (params?.name === 'collab_worktree_merge' && result?.merged === true)
        || (params?.name === 'collab_merge_queue' && params?.arguments?.action === 'process' && Array.isArray(result?.merged) && result.merged.length > 0)
      );
      recordToolTurn(db, sessionState, transport, profile, params?.name, bytesIn, bytesOut, false, isVerifiedMerge);
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: textContent }],
        structuredContent: result,
      },
    };
  } catch (toolErr) {
    if (cancelledIds.delete(reqKey) || ac.signal.aborted) return null;
    const errMsg = String(toolErr.message || toolErr);
    const isGateInterrupt = toolErr?.code === 'APPROVAL_REQUIRED'
      || Boolean(toolErr?.gate)
      || GATE_ERROR_CODES.has(toolErr?.code);
    if (!suppressWriteTelemetry && params?.name && params.name !== 'collab_evolve' && !GATE_ERROR_CODES.has(toolErr?.code)) {
      try {
        ensureKernelPacksBooted();
        callCapabilitySync('self-evolution:record-item', {
          db,
          source: 'mcp_tool_error',
          category: 'tool_ux',
          severity: 'medium',
          component: String(params.name).slice(0, 64),
          title: `MCP tool ${params.name} failed`,
          evidenceSummary: errMsg.slice(0, 220),
          proposedFix: `Check prerequisites and schema arguments before calling ${params.name}.`,
        }, { fallback: null });
      } catch (recErr) { void recErr; }
    }
    const sessionError = (rawCallArgs.session_action !== undefined || toolErr.code === 'INVALID_TURN_CONTEXT') && ['collab_dispatch', 'collab_agent_list'].includes(params?.name);
    const structuredErr = isGateInterrupt || sessionError
      ? {
        ok: false,
        code: toolErr.code || (sessionError ? 'SESSION_INPUT_ERROR' : 'EXECUTION_BRAKE_DENIED'),
        error: errMsg,
        approval: toolErr.approval || null,
        ...(sessionError && toolErr.request_id && { request_id: toolErr.request_id }),
        ...(sessionError && toolErr.session && { session: toolErr.session }),
        gate: toolErr.gate || null,
      }
      : null;
    const errText = structuredErr ? JSON.stringify(structuredErr, null, 2) : errMsg;
    const errBytesOut = Buffer.byteLength(errText, 'utf8');
    if (!suppressWriteTelemetry) {
      recordToolTurn(db, sessionState, transport, profile, params?.name, bytesIn, errBytesOut, true, false);
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: errText }],
        ...(structuredErr ? { structuredContent: structuredErr } : {}),
      },
    };
  } finally {
    signal?.removeEventListener?.('abort', onOuterAbort);
    activeControllers?.delete(reqKey);
  }
}
