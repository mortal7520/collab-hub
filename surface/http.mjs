import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
import { verifyWindowsHelloConsent } from '../core/gates.mjs';
import { startReconciler } from '../core/reconcile.mjs';
import { routeHttpRequest } from './http-routes.mjs';

const MAX_BODY_BYTES = 512 * 1024;
const STARTED_AT = Date.now();

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return reject(Object.assign(new Error('Content-Type must be application/json'), { status_code: 415, code: 'UNSUPPORTED_MEDIA_TYPE' }));
    }
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += bufChunk.length;
      if (bytes > MAX_BODY_BYTES) { reject(Object.assign(new Error('Body too large'), { status_code: 413 })); req.destroy(); return; }
      chunks.push(bufChunk);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks).toString('utf8');
      if (!buf.trim()) return resolve({});
      const parsed = safeJsonParse(buf, null);
      if (parsed === null || typeof parsed !== 'object') return reject(Object.assign(new Error('Invalid JSON body'), { status_code: 400 }));
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const rawVal = part.slice(eq + 1).trim();
      try { out[part.slice(0, eq).trim()] = decodeURIComponent(rawVal); }
      catch { out[part.slice(0, eq).trim()] = rawVal; }
    }
  }
  return out;
}

function safeTokenMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function makePairingCode() {
  const hex = randomBytes(4).toString('hex').toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

/**
 * Hardened loopback HTTP server:
 * - Zero token leakage on GET / or disk (one-time console code or Windows Hello -> HttpOnly cookie)
 * - Strict Host + exact-port Origin + Sec-Fetch-Site: same-origin + X-CollabHub-CSRF: 1 + application/json
 */
export function createHttpServer(db, cfg = resolveRuntimeConfig(), {
  startLoop = true,
  reconcileIntervalMs = 15000,
  verifyHumanPresence = (msg) => verifyWindowsHelloConsent(msg),
  testExecutor = null,
} = {}) {
  const sseClients = new Set();
  const pendingPlans = new Map();
  const humanSessionToken = randomBytes(32).toString('hex');
  let pairingCode = makePairingCode();
  let pairingCodeUsed = false;
  let pairFailures = 0;
  let boundPort = cfg.port;

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) { try { res.write(frame); } catch { sseClients.delete(res); } }
  };

  const allowedHosts = () => new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`, `http://[::1]:${boundPort}`]);
  const isPaired = (req) => safeTokenMatch(parseCookies(req.headers.cookie).ch_human_session, humanSessionToken);

  const guards = {
    assertHost(req) {
      const host = String(req.headers.host || '').toLowerCase();
      if (!allowedHosts().has(host)) throw Object.assign(new Error(`Rejected Host header: ${host}`), { status_code: 403, code: 'HOST_REJECTED' });
    },
    assertPostGuard(req) {
      const origin = req.headers.origin;
      if (origin && !allowedOrigins().has(String(origin).toLowerCase())) {
        throw Object.assign(new Error(`Rejected Origin header: ${origin}`), { status_code: 403, code: 'ORIGIN_REJECTED' });
      }
      if (origin && req.headers['x-collabhub-csrf'] !== '1') {
        throw Object.assign(new Error('Missing X-CollabHub-CSRF: 1 header'), { status_code: 403, code: 'CSRF_REQUIRED' });
      }
    },
    assertStrictBrowserPost(req) {
      const origin = String(req.headers.origin || '').toLowerCase();
      if (!origin) throw Object.assign(new Error('Origin header is required'), { status_code: 403, code: 'ORIGIN_REQUIRED' });
      if (!allowedOrigins().has(origin)) throw Object.assign(new Error(`Rejected Origin header: ${origin}`), { status_code: 403, code: 'ORIGIN_REJECTED' });
      if (String(req.headers['sec-fetch-site'] || '').toLowerCase() !== 'same-origin') {
        throw Object.assign(new Error('Sec-Fetch-Site: same-origin header is required'), { status_code: 403, code: 'SEC_FETCH_SITE_REQUIRED' });
      }
      if (req.headers['x-collabhub-csrf'] !== '1') {
        throw Object.assign(new Error('Missing X-CollabHub-CSRF: 1 header'), { status_code: 403, code: 'CSRF_REQUIRED' });
      }
    },
    assertHumanSessionCookie(req) {
      if (!isPaired(req)) {
        throw Object.assign(new Error('Paired human browser session cookie required (pair via /api/pair first)'), { status_code: 403, code: 'HUMAN_AUTH_REQUIRED' });
      }
    },
  };

  async function pairSession(body) {
    if (body.mode === 'winhello') {
      const presence = await verifyHumanPresence('CollabHub: Pair browser session for Tier-2 approvals');
      if (!presence.available) throw Object.assign(new Error(`Windows Hello unavailable (${presence.reason || 'n/a'})`), { status_code: 400, code: 'WINHELLO_UNAVAILABLE' });
      if (!presence.verified) throw Object.assign(new Error(`Windows Hello verification failed (${presence.reason || 'denied'})`), { status_code: 403, code: 'HUMAN_PRESENCE_FAILED' });
    } else {
      if (pairFailures >= 5) throw Object.assign(new Error('Pairing locked after too many failed attempts'), { status_code: 429, code: 'PAIRING_LOCKED' });
      const supplied = String(body.code || '').trim().toUpperCase();
      if (pairingCodeUsed || !safeTokenMatch(supplied, pairingCode)) {
        pairFailures += 1;
        if (pairFailures >= 5) pairingCode = makePairingCode();
        throw Object.assign(new Error('Invalid or already-consumed one-time pairing code'), { status_code: 403, code: 'INVALID_PAIRING_CODE' });
      }
      pairingCodeUsed = true;
    }
    return `ch_human_session=${humanSessionToken}; HttpOnly; SameSite=Strict; Path=/`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      if (addr && typeof addr === 'object') boundPort = addr.port;
      guards.assertHost(req);
      await routeHttpRequest({
        db, cfg, boundPort, startedAt: STARTED_AT, sseClients, pendingPlans, testExecutor,
        sendJson, readJsonBody, broadcast, isPaired, guards, pairSession, verifyHumanPresence,
      }, req, res);
    } catch (err) {
      const status = err.status_code || (err.code === 'APPROVAL_REQUIRED' ? 403 : 400);
      sendJson(res, status, { ok: false, code: err.code || 'ERROR', error: err.message, ...(err.approval_id ? { approval_id: err.approval_id } : {}) });
    }
  });

  const reconciler = startLoop ? startReconciler(db, cfg, { intervalMs: reconcileIntervalMs }) : null;
  server.on('close', () => {
    reconciler?.stop();
    pendingPlans.clear();
    for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
    sseClients.clear();
  });

  return { server, reconciler, broadcast, getPairingCode: () => (pairingCodeUsed ? null : pairingCode) };
}
