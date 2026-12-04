import { sendJsonResultAsync } from './http-json-result.mjs';
import { encodeToon, estimateToonSavings } from './toon.mjs';
import { roomsRoutes } from './routes-v3-rooms.mjs';
import { coordinationRoutes } from './routes-v3-coordination.mjs';
import { automationRoutes } from './routes-v3-automation.mjs';
import { operationsRoutes } from './routes-v3-operations.mjs';
import { routingRoutes } from './routes-v3-routing.mjs';
import { graphRoutes } from './routes-v3-graph.mjs';
import { governanceRoutes } from './routes-v3-governance.mjs';

export { approvalRequiredBody } from './http-json-result.mjs';
export { isAllowedBrowserOrigin } from './http-request-policy.mjs';
export { handleStreamableMcpHttp } from './mcp-http.mjs';

const routes = new Map(Object.entries({
  ...roomsRoutes,
  ...coordinationRoutes,
  ...automationRoutes,
  ...operationsRoutes,
  ...routingRoutes,
  ...graphRoutes,
  ...governanceRoutes,
}));

export async function handleV3Routes(req, res, url, db, dispatchDeps, { readBoundedJson, sendJson, baseHeaders = {} }) {
  const handler = routes.get(req.method + ' ' + url.pathname);
  if (!handler) return false;

  async function postJson(action, errorStatus = 400) {
    const parsed = await readBoundedJson(req);
    await sendJsonResultAsync(res, sendJson, () => action(parsed), errorStatus);
    return true;
  }

  const sendToonOrJson = (payload) => {
    if (url.searchParams.get('format') === 'toon') {
      const toon = encodeToon(payload);
      const sav = estimateToonSavings(payload);
      const body = Buffer.from(toon, 'utf8');
      res.writeHead(200, {
        ...baseHeaders,
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'X-CollabHub-Format': 'toon',
        'X-CollabHub-Saved-Pct': String(sav.saved_pct),
      });
      res.end(body);
      return;
    }
    sendJson(res, 200, payload);
  };

  function graphQuery() {
    return { project: url.searchParams.get('project'), mission_id: url.searchParams.get('mission_id') };
  }

  function graphFocus() {
    return (url.searchParams.get('focus') || '').split(',').map(s => s.trim()).filter(Boolean);
  }

  return handler({ db, req, url, res, dispatchDeps, readBoundedJson, sendJson, postJson, sendToonOrJson, graphQuery, graphFocus });
}
