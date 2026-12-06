import { randomUUID } from 'node:crypto';
import { APP_VERSION } from './config.mjs';
import { isAllowedBrowserOrigin, isAllowedLoopbackHost } from './http-request-policy.mjs';
import { MCP_PROFILE_NAMES, resolveEffectiveMcpScope } from './mcp-catalog.mjs';
import { handleMcpJsonRpcMessage } from './mcp-json-rpc.mjs';

const SESSION_TTL_MS = 30 * 60 * 1000;
const parseCsv = (v) => (v != null ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : null);
function removeSession(sessions, id, reason) {
  const state = sessions.get(id);
  sessions.delete(id);
  for (const ac of state.activeControllers.values()) ac.abort(reason);
}

export function createStreamableMcpHttp(db, dispatch = handleMcpJsonRpcMessage) {
  const sessions = new Map();
  let closed = false;
  return {
    handle(req, res, url, options) {
      if (url.pathname !== '/mcp') return false;
      if (!isAllowedLoopbackHost(req, options.actualPort)) { options.sendJson(res, 421, { error: 'Misdirected Request: invalid Host header' }); return true; }
      if (closed) { options.sendJson(res, 503, { error: 'Server shutting down' }); return true; }
      return handleRequest(req, res, url, db, sessions, options, () => closed, dispatch);
    },
    close() { closed = true; for (const id of sessions.keys()) removeSession(sessions, id, 'http_server_shutdown'); },
  };
}

const directGateways = new WeakMap(), discoveryGateway = createStreamableMcpHttp(null);
export function handleStreamableMcpHttp(req, res, url, db, options) {
  if (url.pathname !== '/mcp') return Promise.resolve(false);
  const gw = !db ? discoveryGateway : (directGateways.get(db) || directGateways.set(db, createStreamableMcpHttp(db)).get(db));
  return Promise.resolve(gw.handle(req, res, url, options));
}

async function handleRequest(req, res, url, db, sessions, { actualPort, readBoundedJson, baseHeaders, sendJson }, isClosing, dispatch) {
  const reply = (status, body) => { sendJson(res, status, body); return true; };
  if (!isAllowedBrowserOrigin(req, actualPort)) return reply(403, { error: 'Forbidden: cross-origin /mcp request rejected' });
  const now = Date.now(), incomingId = String(req.headers['mcp-session-id'] || '').trim();
  for (const [id, sess] of sessions) if (now - sess.lastUsedAt > SESSION_TTL_MS) removeSession(sessions, id, 'http_session_expired');

  if (req.method === 'DELETE') {
    if (!incomingId || !sessions.has(incomingId)) return reply(404, { error: 'Unknown or expired Mcp-Session-Id' });
    removeSession(sessions, incomingId, 'http_session_closed');
    res.writeHead(204, baseHeaders);
    res.end();
    return true;
  }
  if (req.method === 'GET') {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('text/event-stream') && !accept.includes('application/json')) return reply(405, { error: 'SSE stream on GET /mcp is not supported; use POST /mcp with application/json' });
    return reply(200, { name: 'collab-hub', version: APP_VERSION, transport: 'streamable-http', endpoint: '/mcp', profiles: [...MCP_PROFILE_NAMES] });
  }
  if (req.method !== 'POST') return reply(405, { error: 'Method Not Allowed for /mcp (use POST, GET, or DELETE)' });
  if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) return reply(415, { error: 'Unsupported Media Type: /mcp requires application/json' });

  let parsed, scope;
  try { parsed = await readBoundedJson(req); } catch (err) { return reply(400, { error: String(err.message || 'Invalid JSON body') }); }
  if (isClosing()) return reply(503, { error: 'Server shutting down' });
  try {
    scope = resolveEffectiveMcpScope({
      serverMaxProfile: process.env.COLLAB_HUB_MCP_PROFILE, reqProfile: url.searchParams.get('profile'),
      serverAllowlist: parseCsv(process.env.COLLAB_HUB_MCP_TOOLS), reqAllowlist: parseCsv(url.searchParams.get('tools')),
    });
  } catch (err) { return reply(err?.code === 'INVALID_MCP_PROFILE' ? 400 : 500, { error: String(err.message || err), code: err?.code || 'INVALID_MCP_SERVER_PROFILE' }); }

  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const makeSession = (id) => ({ id, profile: scope.profile, allowlist: scope.allowlist, detectedHostMember: null, detectedClientName: '', activeControllers: new Map(), createdAt: now, lastUsedAt: now });
  let sessState;
  if (incomingId) {
    sessState = sessions.get(incomingId);
    if (!sessState) return reply(404, { error: 'Unknown or expired Mcp-Session-Id' });
    sessState.lastUsedAt = Date.now();
  } else if (messages.some((m) => m?.method === 'initialize')) {
    if (sessions.size >= 100) { const oldest = sessions.keys().next().value; if (oldest) removeSession(sessions, oldest, 'http_session_evicted'); }
    const newId = randomUUID();
    sessions.set(newId, (sessState = makeSession(newId)));
  } else {
    if (messages.some((m) => m?.method === 'tools/call')) return reply(400, { error: 'Missing Mcp-Session-Id header; initialize a session first.' });
    sessState = makeSession(null);
  }

  const profile = sessState.profile || scope.server_max_profile, allowlist = sessState.allowlist !== undefined ? sessState.allowlist : scope.allowlist;
  const sessionEnded = () => Boolean(sessState.id && sessions.get(sessState.id) !== sessState);
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort('http_client_disconnected'); };
  res.once('close', onClose);
  if (res.destroyed) onClose();
  const responses = [];
  try {
    for (const m of messages) {
      if (ac.signal.aborted || isClosing() || sessionEnded()) break;
      const out = await dispatch(db, m, { profile, allowlist, transport: 'http', signal: ac.signal, sessionState: sessState, activeControllers: sessState.activeControllers, allowOperatorMutations: false });
      if (out !== null && out !== undefined) responses.push(out);
    }
  } finally { res.off('close', onClose); }
  if (res.destroyed) return true;
  if (isClosing()) return reply(503, { error: 'Server shutting down' });
  if (sessionEnded()) return reply(404, { error: 'Unknown or expired Mcp-Session-Id' });

  const headers = { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', ...(sessState.id ? { 'Mcp-Session-Id': sessState.id } : {}) };
  res.writeHead(responses.length === 0 ? 202 : 200, headers);
  res.end(responses.length === 0 ? undefined : JSON.stringify(Array.isArray(parsed) ? responses : responses[0]));
  return true;
}
