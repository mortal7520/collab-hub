import http from 'node:http';
import { resolveRuntimeConfig, safeJsonParse } from '../core/config.mjs';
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

export function createHttpServer(db, cfg = resolveRuntimeConfig(), {
  startLoop = true,
  reconcileIntervalMs = 15000,
  testExecutor = null,
} = {}) {
  const sseClients = new Set();
  const pendingPlans = new Map();
  let boundPort = cfg.port;

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) { try { res.write(frame); } catch { sseClients.delete(res); } }
  };

  const allowedHosts = () => new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`, `http://[::1]:${boundPort}`]);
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
  };

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      if (addr && typeof addr === 'object') boundPort = addr.port;
      guards.assertHost(req);
      await routeHttpRequest({
        db, cfg, boundPort, startedAt: STARTED_AT, sseClients, pendingPlans, testExecutor,
        sendJson, readJsonBody, broadcast, guards,
      }, req, res);
    } catch (err) {
      const status = err.status_code || (err.code === 'DELIVERY_NOT_AUTHORIZED' ? 403 : 400);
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

  return { server, reconciler, broadcast };
}
