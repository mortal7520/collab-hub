import { ensureKernelPacksInitialized } from './kernel/index.mjs';
import { isAllowedBrowserOrigin } from './http-request-policy.mjs';
import { isAllowedHost, isAllowedPostOrigin, serveDashboardAsset } from './dashboard-http.mjs';
import { handleDashboardTaskRead } from './dashboard-route-table.mjs';
import { handleVersionedDashboardRoutes } from './dashboard-versioned-routes.mjs';

export function createDashboardRequestHandler({ getAddress, host, port, db, mcpHttp, apiHttp, httpResponse, exactRoutes, routeOptions, dispatchDeps, getWorktreeWatcher, registerSseClient }) {
  const { sendJson } = httpResponse;
  return async function dashboardRequest(req, res) {
    res.__req = req;
    try {
      const addr = getAddress();
      const actualPort = (addr && typeof addr === 'object') ? addr.port : port;

      if (!isAllowedHost(req.headers.host, actualPort)) {
        sendJson(res, 421, { error: 'Misdirected Request: invalid Host header' });
        return;
      }

      const url = new URL(req.url || '/', `http://${host}:${actualPort}`);

      if (url.pathname === '/mcp') {
        if (await mcpHttp.handle(req, res, url, { actualPort, ...apiHttp })) return;
      }

      if (url.pathname.startsWith('/api/') && !isAllowedBrowserOrigin(req, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin API or SSE access blocked' });
        return;
      }

      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '') && !isAllowedPostOrigin(req, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden: cross-origin or missing CSRF/JSON headers' });
        return;
      }

      // v7 routes initialize their prospective configuration, so a broken pack can still be disabled.
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/v7/') && url.pathname !== '/api/health') {
        ensureKernelPacksInitialized({ db });
      }
      if (!url.pathname.startsWith('/api/')) {
        const asset = serveDashboardAsset(req, res, url, { db, host, actualPort, ...httpResponse });
        if (asset) {
          await asset;
          return;
        }
      }

      const handler = exactRoutes.get(req.method + ' ' + url.pathname);
      if (handler) {
        await handler(req, res, url);
        return;
      }
      if (handleDashboardTaskRead(req, res, url, db, routeOptions)) return;

      if (await handleVersionedDashboardRoutes(req, res, url, db, dispatchDeps, apiHttp, { worktreeWatcher: getWorktreeWatcher(), registerSseClient })) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, err.statusCode || 500, { error: String(err.message || err) });
    }
  };
}
