import { APP_VERSION } from './config.mjs';
import { touchPassiveDesktopHeartbeat } from './db.mjs';
import {
  CHAT_STRIP_RESOURCE_URI,
  COCKPIT_RESOURCE_URI,
  MCP_APP_MIME_TYPE,
  buildChatStripAppHtml,
  buildCockpitAppHtml,
} from './mcp-app-ui.mjs';
import { recordMcpClientActivity } from './live-usage.mjs';
import { MCP_APP_RESOURCES, getToolsForProfile } from './mcp-catalog.mjs';
import { invokeMcpTool } from './mcp-tool-invocation.mjs';

const SUPPORTED_MCP_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
function inferDesktopMemberFromClientName(clientName) {
  const s = String(clientName || '').toLowerCase();
  if (/antigravity|agy|gemini/.test(s)) return 'agy';
  if (/codex/.test(s)) return 'codex';
  if (/claude/.test(s)) return 'claude';
  return null;
}

/**
 * Shared protocol-agnostic JSON-RPC 2.0 MCP message dispatcher (used by both stdio and Streamable HTTP `/mcp`).
 */
export async function handleMcpJsonRpcMessage(db, msg, {
  profile = 'full',
  allowlist = null,
  transport = 'stdio',
  signal = null,
  sessionState = {},
  activeControllers = null,
  allowOperatorMutations = false,
  operatorPrincipal = null,
} = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params } = msg;
  const cancelledIds = sessionState.cancelledIds || (sessionState.cancelledIds = new Set());

  if (!hasId) {
    if (method === 'notifications/cancelled' && params?.requestId !== undefined) {
      const key = String(params.requestId);
      cancelledIds.add(key);
      const ctrl = activeControllers?.get(key);
      if (ctrl) {
        try { ctrl.abort(params.reason || 'client_cancelled'); } catch {}
      }
      if (cancelledIds.size > 200) {
        const oldest = cancelledIds.values().next().value;
        if (oldest !== undefined) cancelledIds.delete(oldest);
      }
    }
    return null;
  }

  try {
    if (method === 'initialize') {
      const reqVer = params?.protocolVersion;
      const negotiated = SUPPORTED_MCP_VERSIONS.includes(reqVer) ? reqVer : '2025-06-18';
      sessionState.detectedClientName = String(params?.clientInfo?.name || '');
      sessionState.detectedClientVersion = String(params?.clientInfo?.version || '');
      sessionState.detectedHostMember = inferDesktopMemberFromClientName(sessionState.detectedClientName);
      if (!db?.__collabHubSnapshot) {
        if (sessionState.detectedHostMember) {
          try { touchPassiveDesktopHeartbeat(db, sessionState.detectedHostMember, sessionState.detectedClientName); } catch {}
        }
        recordMcpClientActivity(db, {
          clientId: sessionState.detectedClientName || (transport === 'http' ? 'http-mcp-client' : 'stdio-mcp-client'),
          clientName: sessionState.detectedClientName || (transport === 'http' ? 'HTTP MCP Client' : 'Stdio MCP Client'),
          clientVersion: sessionState.detectedClientVersion,
          transport,
          profile,
        });
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { name: 'collab-hub', version: APP_VERSION },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: getToolsForProfile(profile, allowlist) } };
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: MCP_APP_RESOURCES } };
    }
    if (method === 'resources/read') {
      const uri = params?.uri;
      let html = null;
      if (uri === COCKPIT_RESOURCE_URI) {
        const showTaskLogs = getToolsForProfile(profile, allowlist).some((tool) => tool.name === 'collab_tasks');
        html = buildCockpitAppHtml({ showTaskLogs });
      } else if (uri === CHAT_STRIP_RESOURCE_URI) html = buildChatStripAppHtml();
      if (!html) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          }],
        },
      };
    }
    if (method === 'tools/call') {
      return await invokeMcpTool(db, id, params, {
        profile, allowlist, transport, signal, sessionState, cancelledIds,
        activeControllers, allowOperatorMutations, operatorPrincipal,
      });
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: String(err.message || err) } };
  }
}
