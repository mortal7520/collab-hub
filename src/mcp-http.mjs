import { randomUUID } from 'node:crypto';
import { APP_VERSION } from './config.mjs';
import { isAllowedBrowserOrigin } from './http-request-policy.mjs';
import { MCP_PROFILE_NAMES, resolveEffectiveMcpScope } from './mcp-catalog.mjs';
import { handleMcpJsonRpcMessage } from './mcp-json-rpc.mjs';

const SESSION_TTL_MS = 30 * 60 * 1000;

function removeSession(sessions, id, reason) {
  const state = sessions.get(id);
  sessions.delete(id);
  for (const controller of state.activeControllers.values()) controller.abort(reason);
}

function pruneExpiredMcpSessions(sessions, now = Date.now()) {
  for (const [id, session] of sessions) {
    if (now - session.lastUsedAt > SESSION_TTL_MS) removeSession(sessions, id, "http_session_expired");
  }
}

export function createStreamableMcpHttp(db, dispatch = handleMcpJsonRpcMessage) {
  const sessions = new Map();
  let closed = false;
  return {
    handle(req, res, url, options) {
      if (url.pathname !== '/mcp') return false;
      if (closed) {
        options.sendJson(res, 503, { error: 'Server shutting down' });
        return true;
      }
      return handleRequest(req, res, url, db, sessions, options, () => closed, dispatch);
    },
    close() {
      closed = true;
      for (const id of sessions.keys()) removeSession(sessions, id, 'http_server_shutdown');
    },
  };
}

// Preserve the direct adapter used by embedding callers. Dashboard instances own their gateway.
const directGateways = new WeakMap();
const discoveryGateway = createStreamableMcpHttp(null);
export function handleStreamableMcpHttp(req, res, url, db, options) {
  if (url.pathname !== '/mcp') return Promise.resolve(false);
  if (!db) return Promise.resolve(discoveryGateway.handle(req, res, url, options));
  if (!directGateways.has(db)) directGateways.set(db, createStreamableMcpHttp(db));
  return Promise.resolve(directGateways.get(db).handle(req, res, url, options));
}

/**
 * Streamable HTTP MCP endpoint (`/mcp`) reusing the exact shared JSON-RPC 2.0 dispatcher
 * as stdio MCP, with loopback-only Origin verification and optional `?profile=core|cockpit|full`.
 */
async function handleRequest(req, res, url, db, sessions, { actualPort, readBoundedJson, baseHeaders, sendJson }, isClosing, dispatch) {
  if (!isAllowedBrowserOrigin(req, actualPort)) {
    sendJson(res, 403, { error: 'Forbidden: cross-origin /mcp request rejected' });
    return true;
  }

  pruneExpiredMcpSessions(sessions);
  const incomingSessionId = String(req.headers['mcp-session-id'] || '').trim();

  if (req.method === 'DELETE') {
    if (!incomingSessionId || !sessions.has(incomingSessionId)) {
      sendJson(res, 404, { error: 'Unknown or expired Mcp-Session-Id' });
      return true;
    }
    removeSession(sessions, incomingSessionId, 'http_session_closed');
    res.writeHead(204, baseHeaders);
    res.end();
    return true;
  }

  if (req.method === 'GET') {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
      sendJson(res, 405, { error: 'SSE stream on GET /mcp is not supported; use POST /mcp with application/json' });
      return true;
    }
    sendJson(res, 200, {
      name: 'collab-hub',
      version: APP_VERSION,
      transport: 'streamable-http',
      endpoint: '/mcp',
      profiles: [...MCP_PROFILE_NAMES],
    });
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method Not Allowed for /mcp (use POST, GET, or DELETE)' });
    return true;
  }

  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    sendJson(res, 415, { error: 'Unsupported Media Type: /mcp requires application/json' });
    return true;
  }

  let parsed;
  try {
    parsed = await readBoundedJson(req);
  } catch (err) {
    sendJson(res, 400, { error: String(err.message || 'Invalid JSON body') });
    return true;
  }
  if (isClosing()) {
    sendJson(res, 503, { error: 'Server shutting down' });
    return true;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const hasInitialize = messages.some((m) => m && m.method === 'initialize');

  const serverMaxTools = process.env.COLLAB_HUB_MCP_TOOLS !== undefined
    ? process.env.COLLAB_HUB_MCP_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const toolsParam = url.searchParams.get('tools');
  const parsedReqTools = toolsParam !== null
    ? toolsParam.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  let scope;
  try {
    scope = resolveEffectiveMcpScope({
      serverMaxProfile: process.env.COLLAB_HUB_MCP_PROFILE,
      reqProfile: url.searchParams.get('profile'),
      serverAllowlist: serverMaxTools,
      reqAllowlist: parsedReqTools,
    });
  } catch (scopeErr) {
    const status = scopeErr?.code === 'INVALID_MCP_PROFILE' ? 400 : 500;
    sendJson(res, status, { error: String(scopeErr.message || scopeErr), code: scopeErr?.code || 'INVALID_MCP_SERVER_PROFILE' });
    return true;
  }
  const serverMaxProfile = scope.server_max_profile;
  const reqProfile = scope.profile;
  const reqAllowlist = scope.allowlist;

  let sessState;
  if (incomingSessionId) {
    sessState = sessions.get(incomingSessionId);
    if (!sessState) {
      sendJson(res, 404, { error: 'Unknown or expired Mcp-Session-Id' });
      return true;
    }
    sessState.lastUsedAt = Date.now();
  } else if (hasInitialize) {
    const newId = randomUUID();
    sessState = {
      id: newId,
      profile: reqProfile,
      allowlist: reqAllowlist,
      detectedHostMember: null,
      detectedClientName: '',
      activeControllers: new Map(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    if (sessions.size >= 100) {
      const oldest = sessions.keys().next().value;
      if (oldest) removeSession(sessions, oldest, 'http_session_evicted');
    }
    sessions.set(newId, sessState);
  } else {
    const requiresSession = messages.some((m) => m && m.method === 'tools/call');
    if (requiresSession) {
      sendJson(res, 400, { error: 'Missing Mcp-Session-Id header; initialize a session first.' });
      return true;
    }
    sessState = {
      id: null,
      profile: reqProfile,
      allowlist: reqAllowlist,
      detectedHostMember: null,
      detectedClientName: '',
      activeControllers: new Map(),
    };
  }

  const profile = sessState.profile || serverMaxProfile;
  const allowlist = sessState.allowlist !== undefined ? sessState.allowlist : reqAllowlist;

  const sessionEnded = () => Boolean(sessState.id && sessions.get(sessState.id) !== sessState);
  const ac = new AbortController();
  const handleClose = () => {
    if (!res.writableEnded) ac.abort('http_client_disconnected');
  };
  res.once('close', handleClose);
  if (res.destroyed) handleClose();
  const responses = [];
  try {
    for (const m of messages) {
      if (ac.signal.aborted || isClosing() || sessionEnded()) break;
      const out = await dispatch(db, m, {
        profile,
        allowlist,
        transport: 'http',
        signal: ac.signal,
        sessionState: sessState,
        activeControllers: sessState.activeControllers,
        allowOperatorMutations: false,
      });
      if (out !== null && out !== undefined) responses.push(out);
    }
  } finally {
    res.off('close', handleClose);
  }
  if (res.destroyed) return true;
  if (isClosing()) {
    sendJson(res, 503, { error: 'Server shutting down' });
    return true;
  }
  if (sessionEnded()) {
    sendJson(res, 404, { error: 'Unknown or expired Mcp-Session-Id' });
    return true;
  }

  const headers = {
    ...baseHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    ...(sessState.id ? { 'Mcp-Session-Id': sessState.id } : {}),
  };
  if (responses.length === 0) {
    res.writeHead(202, headers);
    res.end();
    return true;
  }
  const body = Array.isArray(parsed) ? responses : responses[0];
  res.writeHead(200, headers);
  res.end(JSON.stringify(body));
  return true;
}
