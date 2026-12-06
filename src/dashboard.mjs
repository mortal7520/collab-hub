import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expireStaleApprovals } from './approval-gates.mjs';
import { APP_VERSION, DASHBOARD_HOST, DASHBOARD_PORT, DATA_DIR, DB_PATH, ensureRuntimeDirs } from './config.mjs';
import { MAX_SSE_BACKPRESSURE_BYTES, MAX_SSE_CLIENTS } from './dashboard-event-frames.mjs';
import { createCommittedReader, createDashboardEventStream } from './dashboard-event-stream.mjs';
import { createDashboardHttp, isAllowedPostOrigin, readBoundedJson, serveDashboardAsset } from './dashboard-http.mjs';
import { createDashboardReadModel } from './dashboard-overview-routes.mjs';
import { startDashboardProcess } from './dashboard-process.mjs';
import { buildDashboardRouteTable, handleDashboardTaskRead, resolveApexRoute } from './dashboard-route-table.mjs';
import { canonicalFilePath, flushPendingMemoryExports, getMemberStatuses, getPreparedStmt, openHubDb, pruneRetentionTables } from './db.mjs';
import { awaitActiveRuns, pollBackgroundTask, sweepOrphanTasks } from './executors.mjs';
import { isAllowedBrowserOrigin, isAllowedLoopbackHost, isLoopbackAddress } from './http-request-policy.mjs';
import { ensureKernelPacksInitialized } from './kernel/index.mjs';
import { makeError } from './kernel/util.mjs';
import { createStreamableMcpHttp } from './mcp-http.mjs';
import { probeAllMembers } from './prober.mjs';
import { handleV3Routes } from './routes-v3.mjs';
import { handleV4Routes } from './routes-v4.mjs';
import { handleV5Routes } from './routes-v5.mjs';
import { handleV6Routes } from './routes-v6.mjs';
import { handleV7Routes } from './routes-v7.mjs';
import { startSessionReturnDrain } from './session-returns.mjs';
import { reindexSessionsCass } from './toolkit.mjs';
import { checkExpiredCooldowns, startTriggerScheduler } from './triggers.mjs';
import { startWebhookDispatcher } from './webhooks.mjs';
import { startQuotaWorkflowResume } from './workflow-quota-resume.mjs';
import { createWorktreeWatcher } from './worktree-watcher.mjs';

function startMaintenance(db, isClosing) {
  const writeStatusline = () => {
    if (isClosing() || !db || db.isOpen === false || db.__collabHubCanonicalPath !== canonicalFilePath(DB_PATH) || !fsSync.existsSync(DATA_DIR)) return;
    let tmp = null;
    try {
      const members = getMemberStatuses(db);
      const ready = members.filter((m) => ['online', 'idle'].includes(m.state)).length;
      const active = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM tasks WHERE state IN ('running', 'dispatching', 'dispatched')").get()?.c || 0);
      const approvals = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending'").get()?.c || 0);
      const dst = path.join(DATA_DIR, 'statusline.txt');
      tmp = `${dst}.tmp.${randomUUID()}`;
      fsSync.writeFileSync(tmp, `CollabHub v${APP_VERSION} | fleet ${ready}/${members.length} | active ${active} | approvals ${approvals}\n`, { encoding: 'utf8', flag: 'wx' });
      fsSync.renameSync(tmp, dst);
      tmp = null;
    } catch { if (tmp) try { fsSync.unlinkSync(tmp); } catch { /* ignore */ } }
  };
  const sweeps = [() => checkExpiredCooldowns(db), () => expireStaleApprovals(db), () => flushPendingMemoryExports(db, { bestEffort: true }), writeStatusline];
  const timer = setInterval(() => { for (const fn of sweeps) try { fn(); } catch { /* best-effort */ } }, 30000);
  timer.unref?.();
  writeStatusline();
  return () => clearInterval(timer);
}

export function createDashboardServer(db, { host = DASHBOARD_HOST, port = DASHBOARD_PORT, dispatchDeps = {}, enableWorktreeWatcher = true } = {}) {
  let isShuttingDown = false;
  const isClosing = () => isShuttingDown;
  const httpResponse = createDashboardHttp();
  const { baseHeaders, sendJson, sendSnapshotEntry } = httpResponse;
  const committed = createCommittedReader(db, sendJson);
  const stream = createDashboardEventStream(db, { sendJson, baseHeaders, isClosing, committed });
  const readModel = createDashboardReadModel(db, { dispatchDeps, sendJson, sendSnapshotEntry, isClosing });
  const routeOptions = { dispatchDeps, sendJson, readCommitted: committed.readCommitted, readBoundedJson, getCachedCass: readModel.getCachedCass };
  const exactRoutes = buildDashboardRouteTable(db, readModel, stream, routeOptions);
  const apiHttp = { readBoundedJson, sendJson, baseHeaders };
  const mcpHttp = createStreamableMcpHttp(db);
  const stopMaintenance = startMaintenance(db, isClosing);
  const worktreeWatcher = enableWorktreeWatcher === false ? null : createWorktreeWatcher(db);
  const v6Opts = { ...apiHttp, registerSseClient: stream.registerSseClient, MAX_SSE_CLIENTS, MAX_SSE_BACKPRESSURE_BYTES };

  const server = http.createServer(async (req, res) => {
    res.__req = req;
    try {
      const addr = server.address(), actualPort = addr && typeof addr === 'object' ? addr.port : port;
      if (req.socket?.remoteAddress && !isLoopbackAddress(req.socket.remoteAddress)) return sendJson(res, 403, { error: 'Forbidden: non-loopback client address rejected' });
      if (!isAllowedLoopbackHost(req, actualPort)) return sendJson(res, 421, { error: 'Misdirected Request: invalid Host header' });
      const url = new URL(req.url || '/', `http://${host}:${actualPort}`);
      const apexRoute = resolveApexRoute(req, url);
      if (apexRoute) url.pathname = apexRoute;
      if (url.pathname === '/mcp' && await mcpHttp.handle(req, res, url, { actualPort, ...apiHttp })) return;
      if ((apexRoute || url.pathname.startsWith('/api/')) && !isAllowedBrowserOrigin(req, actualPort)) return sendJson(res, 403, { error: 'Forbidden: cross-origin API or SSE access blocked' });
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '') && !isAllowedPostOrigin(req, actualPort)) return sendJson(res, 403, { error: 'Forbidden: cross-origin or missing CSRF/JSON headers' });
      if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/v7/') && url.pathname !== '/api/health') ensureKernelPacksInitialized({ db });
      if (!url.pathname.startsWith('/api/')) {
        const asset = serveDashboardAsset(req, res, url, { db, host, actualPort, ...httpResponse });
        if (asset) { await asset; return; }
      }
      const handler = exactRoutes.get(`${req.method} ${url.pathname}`);
      if (handler) { await handler(req, res, url); return; }
      if (handleDashboardTaskRead(req, res, url, db, routeOptions)) return;
      for (const [fn, opts] of [[handleV3Routes, apiHttp], [handleV4Routes, apiHttp], [handleV5Routes, { ...apiHttp, worktreeWatcher }], [handleV6Routes, v6Opts]]) {
        if (await fn(req, res, url, db, dispatchDeps, opts)) return;
      }
      if (await handleV7Routes(req, res, url, db, { readBoundedJson, sendJson })) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) { sendJson(res, err.statusCode || 500, { error: String(err.message || err) }); }
  });

  worktreeWatcher?.start();
  const cleanup = () => {
    isShuttingDown = true;
    try { stopMaintenance(); } catch { /* ignore */ }
    try { worktreeWatcher?.close(); } catch { /* ignore */ }
    mcpHttp.close();
    stream.close();
  };
  server.shutdown = async ({ drainMs = 3000 } = {}) => {
    cleanup();
    const closePromise = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections();
    const forceClose = setTimeout(() => server.closeAllConnections(), drainMs).unref();
    try { await closePromise; } finally { clearTimeout(forceClose); }
    await awaitActiveRuns(db, { timeoutMs: drainMs });
  };
  server.on('close', cleanup);
  return server;
}

export function startReadOnlyAutoPoller(db) {
  let busy = false, timer = null, stopped = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    let activeCount = 0;
    try {
      sweepOrphanTasks(db);
      const running = db.prepare("SELECT task_id FROM tasks WHERE state = 'running' AND channel IN ('dsh-baton', 'muse-tailnet', 'claude-cli') ORDER BY updated_at ASC LIMIT 6").all();
      activeCount = running.length;
      for (const r of running) await pollBackgroundTask(db, r.task_id, { waitSec: 0 }).catch(() => { /* best-effort */ });
    } catch { /* best-effort */ } finally {
      busy = false;
      if (!stopped) timer = setTimeout(tick, activeCount > 0 ? 6000 : 30000).unref();
    }
  };
  timer = setTimeout(tick, 6000).unref();
  return { stop() { stopped = true; if (timer) clearTimeout(timer); } };
}

export async function createCollabHub({ dbPath, host = '127.0.0.1', port = 5290, autoPoll = true, triggers = true, webhooks = true, cassRefresh = false, enableWorktreeWatcher = true } = {}) {
  if (!isLoopbackAddress(host)) throw makeError('NON_LOOPBACK_BIND_FORBIDDEN', `NON_LOOPBACK_BIND_FORBIDDEN: unauthenticated CollabHub runtime must bind to loopback (got "${host}")`);
  ensureRuntimeDirs();
  const db = openHubDb(dbPath);
  let server, closing;
  const workers = [];
  const shutdown = async () => {
    try { await Promise.all(workers.map((w) => w.stop())); await server?.shutdown(); } finally { if (db.isOpen) db.close(); }
  };
  try {
    pruneRetentionTables(db);
    sweepOrphanTasks(db);
    server = createDashboardServer(db, { host, port, enableWorktreeWatcher });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
    if (autoPoll) workers.push(startReadOnlyAutoPoller(db), startQuotaWorkflowResume(db, probeAllMembers), startSessionReturnDrain(db));
    if (triggers) workers.push(startTriggerScheduler(db));
    if (webhooks) workers.push(startWebhookDispatcher(db));
    if (cassRefresh) {
      let busy = false;
      const timer = setInterval(async () => { if (!busy) { busy = true; try { await reindexSessionsCass({ full: false }); } catch { /* best-effort */ } finally { busy = false; } } }, 30 * 60 * 1000).unref();
      workers.push({ stop: () => clearInterval(timer) });
    }
    const boundPort = server.address().port;
    return { db, server, port: boundPort, url: `http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`, close: () => (closing ??= shutdown()) };
  } catch (error) {
    try { await shutdown(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], error?.message || 'Dashboard startup failed', { cause: error }); }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await startDashboardProcess((options) => createCollabHub({ ...options, cassRefresh: true }), { json: process.argv.includes('--json') });
}
