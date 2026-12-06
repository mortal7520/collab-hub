import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib, { brotliCompressSync, gzipSync } from 'node:zlib';
import { isAllowedBrowserOrigin } from './http-request-policy.mjs';
import { buildA2AAgentCard } from './interop.mjs';
import { makeError, sha256Hex } from './kernel/util.mjs';
import { buildChatStripAppHtml, buildCockpitAppHtml } from './mcp-app-ui.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PUBLIC_DIST_DIR = path.join(PUBLIC_DIR, 'dist');
const BASE_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const INLINE_APP_CSP = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const STATIC_ASSETS = new Map([['i18n.js', 'text/javascript; charset=utf-8'], ['demo-fleet.js', 'text/javascript; charset=utf-8'], ['llms.txt', 'text/plain; charset=utf-8'], ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']]);
const V4_EXT_MIME = Object.freeze({
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
});
let activeBodyReads = 0;

function resolvePublicAsset(rawPathname) {
  if (typeof rawPathname !== 'string') return null;
  const isFlat = rawPathname.startsWith('/assets/');
  if (!isFlat && !rawPathname.startsWith('/v4-assets/') && !rawPathname.startsWith('/excalidraw-assets/')) return null;
  let rel;
  try { rel = decodeURIComponent(rawPathname.slice(isFlat ? '/assets/'.length : 1)); } catch { return null; }
  if (!rel || /[\0\\]|\.\./.test(rel)) return null;
  if (isFlat) {
    if (!STATIC_ASSETS.has(rel) || rel.includes('/')) return null;
    const contentType = STATIC_ASSETS.get(rel);
    if (rel === 'demo-fleet.js') return { name: rel, filePath: fileURLToPath(new URL('./demo-fleet.mjs', import.meta.url)), contentType };
    const filePath = path.resolve(PUBLIC_DIR, rel);
    return path.dirname(filePath) === PUBLIC_DIR ? { name: rel, filePath, contentType } : null;
  }
  if (rel.split('/').some((s) => !s || s === '.' || s === '..')) return null;
  const contentType = V4_EXT_MIME[path.extname(rel).toLowerCase()];
  if (!contentType || !fsSync.existsSync(PUBLIC_DIST_DIR)) return null;
  const realRoot = fsSync.realpathSync(PUBLIC_DIST_DIR);
  const candidate = path.resolve(realRoot, rel);
  if (!candidate.startsWith(realRoot + path.sep) || !fsSync.existsSync(candidate)) return null;
  const realFile = fsSync.realpathSync(candidate);
  return realFile.startsWith(realRoot + path.sep) && fsSync.statSync(realFile).isFile() ? { name: rel, filePath: realFile, contentType } : null;
}

export async function readBoundedJson(req, limitBytes = 64 * 1024) {
  const declaredLen = Number(req?.headers?.['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > limitBytes) throw makeError('PAYLOAD_TOO_LARGE', `Request body exceeded ${limitBytes} bytes`, { statusCode: 413 });
  if (activeBodyReads >= 64) throw makeError('TOO_MANY_BODY_READS', 'Too many concurrent request body reads', { statusCode: 429 });
  activeBodyReads += 1;
  let timer = null;
  try {
    let size = 0;
    const chunks = [];
    const readPromise = (async () => {
      for await (const chunk of req) {
        if ((size += chunk.length) > limitBytes) throw makeError('PAYLOAD_TOO_LARGE', `Request body exceeded ${limitBytes} bytes`, { statusCode: 413 });
        chunks.push(chunk);
      }
    })();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { req?.destroy?.(); } catch { /* ignore */ }
        reject(makeError('BODY_TIMEOUT', 'Request body read timed out', { statusCode: 408 }));
      }, 15000);
      timer.unref?.();
    });
    await Promise.race([readPromise, timeoutPromise]);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { throw makeError('INVALID_JSON', 'Invalid JSON request body', { statusCode: 400 }); }
  } finally {
    clearTimeout(timer);
    activeBodyReads = Math.max(0, activeBodyReads - 1);
  }
}

export const dashboardWeakEtag = (raw) => `W/"${sha256Hex(raw).slice(0, 16)}"`;

function pickBestEncodingName(headerVal, available) {
  const raw = String(headerVal || '').trim().toLowerCase();
  if (!raw) return null;
  const weights = new Map();
  for (const part of raw.split(',')) {
    const [name, ...params] = part.trim().split(';').map((s) => s.trim()).filter(Boolean);
    if (!name) continue;
    const qParam = params.map((p) => /^q\s*=\s*([0-9.]+)$/.exec(p)).find(Boolean);
    weights.set(name, qParam ? (Number.isFinite(Number(qParam[1])) ? Math.max(0, Math.min(1, Number(qParam[1]))) : 0) : 1);
  }
  let best = null, bestQ = 0;
  for (const enc of available) {
    const q = weights.has(enc) ? weights.get(enc) : (weights.get('*') ?? 0);
    if (q > bestQ) { bestQ = q; best = enc; }
  }
  return bestQ > 0 ? best : null;
}

const normEtag = (tag) => String(tag || '').trim().replace(/^W\//i, '');
function matchesIfNoneMatch(headerVal, etag) {
  const raw = String(headerVal || '').trim();
  if (!raw || !etag) return false;
  if (raw === '*') return true;
  const target = normEtag(etag), tokens = raw.match(/(?:W\/)?"(?:[^"\\]|\\.)*"/g);
  return tokens ? tokens.some((t) => normEtag(t) === target) : normEtag(raw) === target;
}

export function createDashboardHttp() {
  const hasZstd = typeof zlib.zstdCompressSync === 'function';
  const compress = {
    zstd: (buf) => { try { return hasZstd ? zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }) : null; } catch { return null; } },
    br: (buf) => { try { return brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }); } catch { return null; } },
    gzip: (buf) => gzipSync(buf, { level: 6 }),
  };
  const availableEncodings = hasZstd ? ['zstd', 'br', 'gzip'] : ['br', 'gzip'];
  const baseHeaders = { 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Security-Policy': BASE_CSP };
  const staticCache = new Map();

  const sendNotModified = (req, res, etag, cacheControl) => {
    if (!matchesIfNoneMatch(req?.headers?.['if-none-match'], etag)) return false;
    res.writeHead(304, { ...baseHeaders, ...(cacheControl ? { 'Cache-Control': cacheControl } : {}), ETag: etag, Vary: 'Accept-Encoding' });
    res.end();
    return true;
  };
  const sendPayload = (res, status, body, { etag, cacheControl, encoding, contentType = 'application/json; charset=utf-8', isHead = false, csp } = {}) => {
    res.writeHead(status, {
      ...baseHeaders, ...(csp ? { 'Content-Security-Policy': csp } : {}), ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
      'Content-Type': contentType, 'Content-Length': body.length,
      ...(etag ? { ETag: etag } : {}), ...(etag || encoding ? { Vary: 'Accept-Encoding' } : {}), ...(encoding ? { 'Content-Encoding': encoding } : {}),
    });
    res.end(isHead ? undefined : body);
  };
  const sendJsonPayload = (req, res, status, raw, { etag, cacheControl, prebuilt }) => {
    const accept = req?.headers?.['accept-encoding'];
    const cand = raw.length >= 1024 && accept ? pickBestEncodingName(accept, availableEncodings) : null;
    const comp = cand && (prebuilt ? (prebuilt[cand] ??= compress[cand](raw)) : compress[cand](raw));
    const encoding = comp && comp.length < raw.length ? cand : null;
    sendPayload(res, status, encoding ? comp : raw, { etag, cacheControl, encoding });
  };
  function sendJson(res, status, obj, { compact = true, etag = null, cacheControl = null } = {}) {
    const req = res.__req, raw = Buffer.from(req?.url?.includes('pretty=1') && compact !== 'force' ? JSON.stringify(obj, null, 2) : JSON.stringify(obj), 'utf8');
    const isGet200 = req?.method === 'GET' && status === 200, computedEtag = etag || (isGet200 && raw.length >= 256 ? dashboardWeakEtag(raw) : null);
    if (isGet200 && computedEtag && sendNotModified(req, res, computedEtag, cacheControl)) return;
    sendJsonPayload(req, res, status, raw, { etag: computedEtag, cacheControl });
  }
  const sendSnapshotEntry = (req, res, entry) => { if (!sendNotModified(req, res, entry.etag)) sendJsonPayload(req, res, 200, entry.raw, { etag: entry.etag, prebuilt: entry }); };
  const readSidecar = async (filePath, srcMtime) => { try { const st = await fs.stat(filePath); return Number.isFinite(srcMtime) && st.mtimeMs < srcMtime ? null : await fs.readFile(filePath); } catch { return null; } };

  async function sendStaticAsset(req, res, assetRef, isHead = false) {
    const asset = typeof assetRef === 'string' ? { name: assetRef, filePath: path.resolve(PUBLIC_DIR, assetRef), contentType: STATIC_ASSETS.get(assetRef) } : assetRef;
    if (!asset?.contentType) return sendJson(res, 404, { error: 'Not found' });
    const immutable = /^v4-assets\/.+-[A-Za-z0-9_-]{8}\.(js|css|woff2|svg|wasm)$/.test(String(asset.name || ''));
    let cached = staticCache.get(asset.filePath);
    try {
      if (!cached || !immutable) {
        const st = await fs.stat(asset.filePath);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          const raw = await fs.readFile(asset.filePath);
          const [zstd, diskBr, diskGz] = raw.length >= 1024 ? await Promise.all(['.zst', '.br', '.gz'].map((ext) => readSidecar(`${asset.filePath}${ext}`, st.mtimeMs))) : [null, null, null];
          staticCache.set(asset.filePath, (cached = { mtimeMs: st.mtimeMs, size: st.size, raw, etag: dashboardWeakEtag(raw), zstd, br: diskBr || (raw.length >= 1024 ? compress.br(raw) : null), gzip: diskGz || (raw.length >= 1024 ? compress.gzip(raw) : null) }));
        }
      }
    } catch (err) { return sendJson(res, 500, { error: `Failed to read static asset ${asset.name}: ${err.code || err.message}` }); }
    const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (sendNotModified(req, res, cached.etag, cacheControl)) return;
    const encoding = pickBestEncodingName(req.headers['accept-encoding'], ['zstd', 'br', 'gzip'].filter((k) => cached[k]));
    sendPayload(res, 200, encoding ? cached[encoding] : cached.raw, { etag: cached.etag, cacheControl, encoding, contentType: asset.contentType, isHead });
  }

  return { baseHeaders, sendJson, sendSnapshotEntry, sendStaticAsset, sendPayload };
}

export function serveDashboardAsset(req, res, url, { db, host, actualPort, sendStaticAsset, sendPayload }) {
  const isHead = req.method === 'HEAD';
  if (req.method !== 'GET' && !isHead) return null;
  const p = url.pathname;
  if (p === '/') {
    const v4Entry = path.join(PUBLIC_DIST_DIR, 'index.html');
    return sendStaticAsset(req, res, fsSync.existsSync(v4Entry) ? { name: 'dist/index.html', filePath: v4Entry, contentType: 'text/html; charset=utf-8' } : 'llms.txt', isHead);
  }
  if (p === '/llms.txt' || p === '/manifest.webmanifest') return sendStaticAsset(req, res, p.slice(1), isHead);
  if (p === '/.well-known/agent-card.json' || p === '/.well-known/agent.json') {
    sendPayload(res, 200, Buffer.from(JSON.stringify(buildA2AAgentCard(db, { baseUrl: `http://${host}:${actualPort}` }), null, 2), 'utf8'), { isHead });
    return true;
  }
  if (p.startsWith('/assets/') || p.startsWith('/v4-assets/') || p.startsWith('/excalidraw-assets/')) return sendStaticAsset(req, res, resolvePublicAsset(p), isHead);
  if (p === '/cockpit' || p === '/chat-strip') {
    sendPayload(res, 200, Buffer.from(p === '/chat-strip' ? buildChatStripAppHtml() : buildCockpitAppHtml(), 'utf8'), { contentType: 'text/html; charset=utf-8', csp: INLINE_APP_CSP, isHead });
    return true;
  }
  return null;
}

export const isAllowedPostOrigin = (req, actualPort) => (
  isAllowedBrowserOrigin(req, actualPort) && String(req.headers['content-type'] || '').toLowerCase().includes('application/json') && req.headers['x-collabhub-csrf'] === '1'
);
