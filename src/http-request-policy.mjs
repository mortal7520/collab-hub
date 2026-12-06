export function isLoopbackAddress(addr) {
  const raw = String(addr || '').trim().toLowerCase();
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1' || raw === 'localhost';
}

export function isAllowedLoopbackHost(req, actualPort) {
  if ((req.headersDistinct?.host?.length ?? 1) !== 1) return false;
  const host = String(req.headers.host || '').toLowerCase();
  return [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`].includes(host);
}

export function isAllowedBrowserOrigin(req, actualPort) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  if ((req.headersDistinct?.origin?.length ?? 1) !== 1) return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const okOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://[::1]:${actualPort}`]);
    if (!okOrigins.has(String(origin).toLowerCase())) return false;
  }
  return true;
}
