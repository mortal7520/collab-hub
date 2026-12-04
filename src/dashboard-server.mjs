import http from 'node:http';
import { DASHBOARD_HOST, DASHBOARD_PORT } from './config.mjs';
import { awaitActiveRuns } from './executors.mjs';
import { createStreamableMcpHttp } from './mcp-http.mjs';
import { createWorktreeWatcher } from './worktree-watcher.mjs';
import { createDashboardHttp, readBoundedJson } from './dashboard-http.mjs';
import { createDashboardCommittedReader } from './dashboard-committed-read.mjs';
import { createDashboardEventStream } from './dashboard-event-stream.mjs';
import { createDashboardReadModel } from './dashboard-read-model.mjs';
import { startDashboardMaintenance } from './dashboard-maintenance.mjs';
import { buildDashboardRouteTable } from './dashboard-route-table.mjs';

import { createDashboardRequestHandler } from './dashboard-request-handler.mjs';

export function createDashboardServer(db, {
  host = DASHBOARD_HOST,
  port = DASHBOARD_PORT,
  dispatchDeps = {},
  enableWorktreeWatcher = true,
} = {}) {
  let isShuttingDown = false;
  const httpResponse = createDashboardHttp();
  const { baseHeaders, sendJson, sendSnapshotEntry } = httpResponse;
  const isClosing = () => isShuttingDown;
  const committed = createDashboardCommittedReader(db, sendJson);
  const { readCommitted } = committed;
  const stream = createDashboardEventStream(db, { sendJson, baseHeaders, isClosing, readCommitted });
  const { registerSseClient } = stream;
  const readModel = createDashboardReadModel(db, { dispatchDeps, sendJson, sendSnapshotEntry, isClosing });
  const routeOptions = { dispatchDeps, sendJson, readCommitted, getCachedCass: readModel.getCachedCass };
  const exactRoutes = buildDashboardRouteTable(db, readModel, stream, routeOptions);
  const apiHttp = { readBoundedJson, sendJson, baseHeaders };
  const mcpHttp = createStreamableMcpHttp(db);

  const stopMaintenance = startDashboardMaintenance(db, isClosing);

  const server = http.createServer(createDashboardRequestHandler({
    getAddress: () => server.address(), host, port, db, mcpHttp, apiHttp,
    httpResponse, exactRoutes, routeOptions, dispatchDeps,
    getWorktreeWatcher: () => worktreeWatcher, registerSseClient,
  }));

  const worktreeWatcher = enableWorktreeWatcher === false ? null : createWorktreeWatcher(db);
  worktreeWatcher?.start();
  const cleanupSse = () => {
    isShuttingDown = true;
    try { stopMaintenance(); } catch {}
    try { worktreeWatcher?.close(); } catch {}
    mcpHttp.close();
    stream.close(committed.close);
  };

  server.shutdown = async ({ drainMs = 3000 } = {}) => {
    isShuttingDown = true;
    cleanupSse();
    const closePromise = new Promise((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const forceClose = setTimeout(() => server.closeAllConnections(), drainMs).unref();
    try {
      await closePromise;
    } finally {
      clearTimeout(forceClose);
    }
    await awaitActiveRuns(db, { timeoutMs: drainMs });
  };
  server.on('close', cleanupSse);

  return server;
}
