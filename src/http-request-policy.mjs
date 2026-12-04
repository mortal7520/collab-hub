export function isAllowedBrowserOrigin(req, actualPort) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) return false;
  const origin = req.headers.origin;
  if (origin) {
    const okOrigins = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://[::1]:${actualPort}`]);
    if (!okOrigins.has(String(origin).toLowerCase())) return false;
  }
  return true;
}
