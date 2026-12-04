import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import zlib, { brotliCompressSync, gzipSync } from 'node:zlib';
import { buildA2AAgentCard } from './interop.mjs';
import { buildChatStripAppHtml, buildCockpitAppHtml } from './mcp-app-ui.mjs';
import { isAllowedBrowserOrigin } from './http-request-policy.mjs';
import { STUDIO_ASSETS } from './studio-assets.mjs';

const MAX_BODY_BYTES = 64 * 1024;

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Flat allowlist for standalone assets; the shared demo module has an explicit source path.
const STATIC_ASSETS = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['styles.css', 'text/css; charset=utf-8'],
  ['glance-diagrams.css', 'text/css; charset=utf-8'],
  ['glance-diagrams.js', 'text/javascript; charset=utf-8'],
  ['i18n.js', 'text/javascript; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['demo-fleet.js', 'text/javascript; charset=utf-8'],
  ['studios.js', 'text/javascript; charset=utf-8'],
  ...STUDIO_ASSETS.map((file) => [file, 'text/javascript; charset=utf-8']),
  ['ops-studio.js', 'text/javascript; charset=utf-8'],
  ['graph-studio.js', 'text/javascript; charset=utf-8'],
  ['llms.txt', 'text/plain; charset=utf-8'],
  ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
]);

const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

const PUBLIC_DIST_DIR = path.join(PUBLIC_DIR, 'dist');
const V4_EXT_MIME = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.wasm', 'application/wasm'],
]);

/**
 * Resolve `/v4-assets/*` and `/excalidraw-assets/*` strictly inside `public/dist/`.
 */
function resolveV4DistAsset(rawPathname) {
  if (typeof rawPathname !== 'string') return null;
  if (!rawPathname.startsWith('/v4-assets/') && !rawPathname.startsWith('/excalidraw-assets/')) return null;
  const encodedRel = rawPathname.slice(1);
  let rel;
  try { rel = decodeURIComponent(encodedRel); } catch { return null; }
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.includes('..')) return null;
  const segs = rel.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const ext = path.extname(rel).toLowerCase();
  const contentType = V4_EXT_MIME.get(ext);
  if (!contentType) return null;
  if (!fsSync.existsSync(PUBLIC_DIST_DIR)) return null;
  const realRoot = fsSync.realpathSync(PUBLIC_DIST_DIR);
  const candidate = path.resolve(realRoot, rel);
  if (!candidate.startsWith(realRoot + path.sep)) return null;
  if (!fsSync.existsSync(candidate)) return null;
  const realFile = fsSync.realpathSync(candidate);
  if (!realFile.startsWith(realRoot + path.sep)) return null;
  const st = fsSync.statSync(realFile);
  if (!st.isFile()) return null;
  return { name: rel, filePath: realFile, contentType };
}

/**
 * Resolve a raw request path segment to a served asset.
 * Returns null for anything that is not one of the allowlisted flat files.
 * Defense in depth: allowlist first, then character gate, then path.resolve + dirname check.
 */
function resolveStaticAsset(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/assets/')) return null;
  const encodedName = rawPathname.slice('/assets/'.length);
  if (!encodedName) return null;
  let name;
  try { name = decodeURIComponent(encodedName); } catch { return null; }
  if (!STATIC_ASSETS.has(name)) return null;
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  if (name === 'demo-fleet.js') {
    return { name, filePath: fileURLToPath(new URL('./demo-fleet.mjs', import.meta.url)), contentType: STATIC_ASSETS.get(name) };
  }
  const filePath = path.resolve(PUBLIC_DIR, name);
  if (path.dirname(filePath) !== PUBLIC_DIR) return null;
  return { name, filePath, contentType: STATIC_ASSETS.get(name) };
}

export async function readBoundedJson(req, limitBytes = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) {
      throw Object.assign(new Error(`Request body exceeded ${limitBytes} bytes`), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

export function dashboardWeakEtag(raw) {
  return `W/"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
}

export function createDashboardHttp() {
  const hasZstd = typeof zlib.zstdCompressSync === 'function';
  const compressZstd = (buf, level = 3) => {
    if (!hasZstd) return null;
    try {
      return zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
    } catch {
      return null;
    }
  };
  const compressBrotli = (buf, quality = 4) => {
    try {
      return brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality } });
    } catch {
      return null;
    }
  };

  const baseHeaders = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  };

  const parseAcceptEncoding = (headerVal) => {
    const raw = String(headerVal || '').trim().toLowerCase();
    const weights = new Map();
    if (!raw) return weights;
    for (const part of raw.split(',')) {
      const segs = part.trim().split(';').map((s) => s.trim()).filter(Boolean);
      if (segs.length === 0) continue;
      const name = segs[0];
      let q = 1;
      for (let i = 1; i < segs.length; i += 1) {
        const m = /^q\s*=\s*([0-9.]+)$/.exec(segs[i]);
        if (m) {
          const parsed = Number(m[1]);
          q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
        }
      }
      weights.set(name, q);
    }
    return weights;
  };

  const pickBestEncodingName = (headerVal, available) => {
    const weights = parseAcceptEncoding(headerVal);
    if (weights.size === 0) return null;
    let bestName = null;
    let bestQ = 0;
    for (const enc of available) {
      const q = weights.has(enc) ? weights.get(enc) : (weights.has('*') ? weights.get('*') : 0);
      if (q > bestQ) {
        bestQ = q;
        bestName = enc;
      }
    }
    return bestQ > 0 ? bestName : null;
  };

  const normalizeWeakEtag = (tag) => String(tag || '').trim().replace(/^W\//i, '');
  const matchesIfNoneMatch = (headerVal, etag) => {
    const raw = String(headerVal || '').trim();
    if (!raw || !etag) return false;
    if (raw === '*') return true;
    const target = normalizeWeakEtag(etag);
    const tokens = raw.match(/(?:W\/)?"(?:[^"\\]|\\.)*"/g);
    if (!tokens) return normalizeWeakEtag(raw) === target;
    return tokens.some((tok) => normalizeWeakEtag(tok) === target);
  };

  const compress = { zstd: compressZstd, br: compressBrotli, gzip: (buf) => gzipSync(buf, { level: 6 }) };
  const availableEncodings = hasZstd ? ['zstd', 'br', 'gzip'] : ['br', 'gzip'];

  function sendNotModified(req, res, etag, cacheControl) {
    if (!matchesIfNoneMatch(req?.headers?.['if-none-match'], etag)) return false;
    res.writeHead(304, { ...baseHeaders, ...(cacheControl ? { 'Cache-Control': cacheControl } : {}), ETag: etag, Vary: 'Accept-Encoding' });
    res.end();
    return true;
  }

  function sendPayload(res, status, body, { etag, cacheControl, encoding, contentType = 'application/json; charset=utf-8', isHead = false }) {
    res.writeHead(status, {
      ...baseHeaders,
      ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
      'Content-Type': contentType,
      'Content-Length': body.length,
      ...(etag ? { ETag: etag } : {}),
      ...(etag || encoding ? { Vary: 'Accept-Encoding' } : {}),
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
    });
    res.end(isHead ? undefined : body);
  }

  function sendJsonPayload(req, res, status, raw, { etag, cacheControl, prebuilt }) {
    const accept = req?.headers?.['accept-encoding'];
    const candidate = raw.length >= 1024 && accept ? pickBestEncodingName(accept, availableEncodings) : null;
    const compressed = candidate && (prebuilt ? (prebuilt[candidate] ??= compress[candidate](raw)) : compress[candidate](raw));
    const encoding = compressed && compressed.length < raw.length ? candidate : null;
    sendPayload(res, status, encoding ? compressed : raw, { etag, cacheControl, encoding });
  }

  function sendJson(res, status, obj, { compact = true, etag = null, cacheControl = null } = {}) {
    const req = res.__req;
    const pretty = req?.url?.includes('pretty=1') && compact !== 'force';
    const raw = Buffer.from(pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj), 'utf8');
    const isGet200 = req?.method === 'GET' && status === 200;
    const computedEtag = etag || (isGet200 && raw.length >= 256 ? dashboardWeakEtag(raw) : null);
    if (isGet200 && computedEtag && sendNotModified(req, res, computedEtag, cacheControl)) return;
    sendJsonPayload(req, res, status, raw, { etag: computedEtag, cacheControl });
  }

  function sendSnapshotEntry(req, res, entry) {
    if (sendNotModified(req, res, entry.etag)) return;
    sendJsonPayload(req, res, 200, entry.raw, { etag: entry.etag, prebuilt: entry });
  }

  const staticAssetCache = new Map();
  const isImmutableHashedAsset = (name) => /^v4-assets\/.+-[A-Za-z0-9_-]{8}\.(js|css|woff2|svg|wasm)$/.test(String(name || ''));

  const readOptionalSidecar = async (filePath, sourceMtimeMs) => {
    try {
      const st = await fs.stat(filePath);
      if (Number.isFinite(sourceMtimeMs) && st.mtimeMs < sourceMtimeMs) return null;
      return await fs.readFile(filePath);
    } catch {
      return null;
    }
  };

  const sendStaticAsset = async (req, res, assetRef, isHead = false) => {
    const asset = typeof assetRef === 'string'
      ? { name: assetRef, filePath: path.resolve(PUBLIC_DIR, assetRef), contentType: STATIC_ASSETS.get(assetRef) }
      : assetRef;
    if (!asset || !asset.contentType) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const immutable = isImmutableHashedAsset(asset.name);
    let cached = staticAssetCache.get(asset.filePath);
    try {
      if (!cached || !immutable) {
        const st = await fs.stat(asset.filePath);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          const raw = await fs.readFile(asset.filePath);
          const etag = dashboardWeakEtag(raw);
          const [diskZst, diskBr, diskGz] = raw.length >= 1024
            ? await Promise.all([
              readOptionalSidecar(`${asset.filePath}.zst`, st.mtimeMs),
              readOptionalSidecar(`${asset.filePath}.br`, st.mtimeMs),
              readOptionalSidecar(`${asset.filePath}.gz`, st.mtimeMs),
            ])
            : [null, null, null];
          const gzip = diskGz || (raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : null);
          const br = diskBr || (raw.length >= 1024 ? compressBrotli(raw, 4) : null);
          const zstd = diskZst || null;
          cached = { mtimeMs: st.mtimeMs, size: st.size, raw, zstd, br, gzip, etag };
          staticAssetCache.set(asset.filePath, cached);
        }
      }
    } catch (err) {
      sendJson(res, 500, { error: `Failed to read static asset ${asset.name}: ${err.code || err.message}` });
      return;
    }
    const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (sendNotModified(req, res, cached.etag, cacheControl)) return;
    const avail = [];
    if (cached.zstd) avail.push('zstd');
    if (cached.br) avail.push('br');
    if (cached.gzip) avail.push('gzip');
    const encoding = pickBestEncodingName(req.headers['accept-encoding'], avail);
    sendPayload(res, 200, encoding ? cached[encoding] : cached.raw, {
      etag: cached.etag, cacheControl, encoding, contentType: asset.contentType, isHead,
    });
  };

  return { baseHeaders, sendJson, sendSnapshotEntry, sendStaticAsset };
}

export function serveDashboardAsset(req, res, url, { db, host, actualPort, baseHeaders, sendStaticAsset }) {
  const isHead = req.method === "HEAD";
  if (req.method !== "GET" && !isHead) return null;
  if (url.pathname === '/') {
    const v4Entry = path.join(PUBLIC_DIST_DIR, 'index.html');
    if (url.searchParams.get('legacy') !== '1' && fsSync.existsSync(v4Entry)) {
      return sendStaticAsset(req, res, { name: 'dist/index.html', filePath: v4Entry, contentType: 'text/html; charset=utf-8' }, isHead);
    }
    return sendStaticAsset(req, res, 'index.html', isHead);
  }
  if (url.pathname === '/llms.txt') {
    return sendStaticAsset(req, res, 'llms.txt', isHead);
  }
  if (url.pathname === '/manifest.webmanifest') {
    return sendStaticAsset(req, res, 'manifest.webmanifest', isHead);
  }
  if ((url.pathname === '/.well-known/agent-card.json' || url.pathname === '/.well-known/agent.json')) {
    const card = buildA2AAgentCard(db, { baseUrl: `http://${host}:${actualPort}` });
    const body = Buffer.from(JSON.stringify(card, null, 2), 'utf8');
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
    });
    res.end(isHead ? undefined : body);
    return true;
  }
  if (url.pathname.startsWith('/assets/')) {
    return sendStaticAsset(req, res, resolveStaticAsset(url.pathname), isHead);
  }
  if ((url.pathname.startsWith('/v4-assets/') || url.pathname.startsWith('/excalidraw-assets/'))) {
    return sendStaticAsset(req, res, resolveV4DistAsset(url.pathname), isHead);
  }
  if (req.method === 'GET' && (url.pathname === '/cockpit' || url.pathname === '/chat-strip')) {
    const html = url.pathname === '/chat-strip' ? buildChatStripAppHtml() : buildCockpitAppHtml();
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.end(html);
    return true;
  }
  return null;
}

export const isAllowedHost = (hostHeader, actualPort) => {
  if (!hostHeader) return false;
  const h = String(hostHeader).toLowerCase();
  return h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}` || h === `[::1]:${actualPort}`;
};

export const isAllowedPostOrigin = (req, actualPort) => {
  if (!isAllowedBrowserOrigin(req, actualPort)) return false;
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) return false;
  if (req.headers['x-collabhub-csrf'] !== '1') return false;
  return true;
};
