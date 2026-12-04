import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fsSync from 'node:fs';
import { expireStaleApprovals } from './approval-gates.mjs';
import { APP_VERSION, DASHBOARD_HOST, DASHBOARD_PORT, DATA_DIR, DB_PATH, ensureRuntimeDirs } from './config.mjs';
import { canonicalFilePath, getMemberStatuses, getPreparedStmt, openHubDb, pruneRetentionTables } from './db.mjs';
import { startDashboardProcess } from './dashboard-process.mjs';
import { awaitActiveRuns, pollBackgroundTask, sweepOrphanTasks } from './executors.mjs';
import { ensureKernelPacksInitialized } from './kernel/index.mjs';
import { isAllowedBrowserOrigin } from './http-request-policy.mjs';
import { createStreamableMcpHttp } from './mcp-http.mjs';
import { handleV3Routes } from './routes-v3.mjs';
import { handleV4Routes } from './routes-v4.mjs';
import { handleV5Routes } from './routes-v5.mjs';
import { handleV6Routes } from './routes-v6.mjs';
import { handleV7Routes } from './routes-v7.mjs';
import { reindexSessionsCass } from './toolkit.mjs';
import { checkExpiredCooldowns, startTriggerScheduler } from './triggers.mjs';
import { startWebhookDispatcher } from './webhooks.mjs';
import { createWorktreeWatcher } from './worktree-watcher.mjs';
import { createDashboardHttp, isAllowedHost, isAllowedPostOrigin, readBoundedJson, serveDashboardAsset } from './dashboard-http.mjs';
import { createDashboardCommittedReader } from './dashboard-committed-read.mjs';
import { createDashboardEventStream } from './dashboard-event-stream.mjs';
import { MAX_SSE_BACKPRESSURE_BYTES, MAX_SSE_CLIENTS } from './dashboard-event-frames.mjs';
import { createDashboardReadModel } from './dashboard-read-model.mjs';
import { createDashboardIntegrationsRoutes } from './dashboard-routes-integrations.mjs';
import { createDashboardOperationsRoutes } from './dashboard-routes-operations.mjs';
import { createDashboardWorktreesRoutes } from './dashboard-routes-worktrees.mjs';
import { createDashboardTasksRoutes, handleDashboardTaskRead } from './dashboard-routes-tasks.mjs';

const AUTO_POLL_INTERVAL_MS = 30000;
const CASS_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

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
  const exactRoutes = new Map(Object.entries({
    ...readModel.routes,
    ...createDashboardIntegrationsRoutes(db, routeOptions),
    ...createDashboardWorktreesRoutes(db, routeOptions),
    ...createDashboardTasksRoutes(db, routeOptions),
    ...createDashboardOperationsRoutes(db, routeOptions),
    'GET /api/events/stream': stream.subscribe,
    'GET /api/events': stream.recentEvents,
  }));
  const apiHttp = { readBoundedJson, sendJson, baseHeaders };
  const mcpHttp = createStreamableMcpHttp(db);

  const writeMaterializedStatusline = () => {
    if (isShuttingDown || !db || db.isOpen === false) return;
    if (db.__collabHubCanonicalPath !== canonicalFilePath(DB_PATH)) return;
    let tmp = null;
    try {
      const members = getMemberStatuses(db);
      const ready = members.filter((m) => ['online', 'idle'].includes(m.state)).length;
      const activeTasks = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM tasks WHERE state IN ('running', 'dispatching', 'dispatched')").get()?.c || 0);
      const pendingApprovals = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending'").get()?.c || 0);
      const line = `CollabHub v${APP_VERSION} | fleet ${ready}/${members.length} | active ${activeTasks} | approvals ${pendingApprovals}`;
      if (fsSync.existsSync(DATA_DIR)) {
        const dst = path.join(DATA_DIR, 'statusline.txt');
        tmp = `${dst}.tmp.${process.pid}`;
        fsSync.writeFileSync(tmp, `${line}\n`, 'utf8');
        fsSync.renameSync(tmp, dst);
        tmp = null;
      }
    } catch {
      if (tmp) {
        try { fsSync.unlinkSync(tmp); } catch {}
      }
    }
  };

  const maintenanceSweepTimer = setInterval(() => {
    try { checkExpiredCooldowns(db); } catch {}
    try { expireStaleApprovals(db); } catch {}
    writeMaterializedStatusline();
  }, 30000);
  maintenanceSweepTimer.unref?.();
  writeMaterializedStatusline();

  const server = http.createServer(async (req, res) => {
    res.__req = req;
    try {
      const addr = server.address();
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

      if (await handleV3Routes(req, res, url, db, dispatchDeps, apiHttp)) return;
      if (await handleV4Routes(req, res, url, db, dispatchDeps, apiHttp)) return;
      if (await handleV5Routes(req, res, url, db, dispatchDeps, { ...apiHttp, worktreeWatcher })) return;
      if (await handleV6Routes(req, res, url, db, dispatchDeps, {
        ...apiHttp,
        registerSseClient,
        MAX_SSE_CLIENTS,
        MAX_SSE_BACKPRESSURE_BYTES,
      })) return;
      if (await handleV7Routes(req, res, url, db, { readBoundedJson, sendJson })) return;
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, err.statusCode || 500, { error: String(err.message || err) });
    }
  });

  const worktreeWatcher = enableWorktreeWatcher === false ? null : createWorktreeWatcher(db);
  worktreeWatcher?.start();
  const cleanupSse = () => {
    isShuttingDown = true;
    try { clearInterval(maintenanceSweepTimer); } catch {}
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

export function startReadOnlyAutoPoller(db) {
  let busy = false;
  let timer = null;
  let stopped = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    let activeCount = 0;
    try {
      sweepOrphanTasks(db);
      const running = db.prepare(`
        SELECT task_id FROM tasks
        WHERE state = 'running' AND channel IN ('dsh-baton', 'muse-tailnet', 'claude-cli')
        ORDER BY updated_at ASC LIMIT 6
      `).all();
      activeCount = running.length;
      for (const r of running) {
        await pollBackgroundTask(db, r.task_id, { waitSec: 0 }).catch(() => {});
      }
    } catch { /* best-effort */ }
    finally {
      busy = false;
      if (!stopped) {
        const delayMs = activeCount > 0 ? 6000 : AUTO_POLL_INTERVAL_MS;
        timer = setTimeout(tick, delayMs);
        timer.unref();
      }
    }
  };
  timer = setTimeout(tick, 6000);
  timer.unref();
  return { stop() { stopped = true; if (timer) clearTimeout(timer); } };
}

function startPeriodicCassRefresh() {
  let busy = false;
  return setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await reindexSessionsCass({ full: false }); } catch {}
    finally { busy = false; }
  }, CASS_REFRESH_INTERVAL_MS).unref();
}

async function openDashboardRuntime({
  dbPath,
  host = '127.0.0.1',
  port = 5290,
  autoPoll = true,
  triggers = true,
  webhooks = true,
} = {}, cassRefresh = false) {
  ensureRuntimeDirs();
  const db = openHubDb(dbPath);
  let server;
  const workers = [];
  let closing;
  async function shutdown() {
    try {
      for (const worker of workers) worker.stop();
      await server?.shutdown();
    } finally {
      if (db.isOpen) db.close();
    }
  }
  try {
    pruneRetentionTables(db);
    sweepOrphanTasks(db);
    server = createDashboardServer(db, { host, port });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    if (autoPoll) workers.push(startReadOnlyAutoPoller(db));
    if (triggers) workers.push(startTriggerScheduler(db));
    if (webhooks) workers.push(startWebhookDispatcher(db));
    if (cassRefresh) {
      const timer = startPeriodicCassRefresh();
      workers.push({ stop: () => clearInterval(timer) });
    }
    const boundPort = server.address().port;
    const urlHost = host.includes(':') ? `[${host}]` : host;
    return { db, server, port: boundPort, url: `http://${urlHost}:${boundPort}`, close: () => closing ??= shutdown() };
  } catch (error) {
    try {
      await shutdown();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], error?.message || 'Dashboard startup failed', { cause: error });
    }
    throw error;
  }
}

export async function createCollabHub(options = {}) {
  return openDashboardRuntime(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await startDashboardProcess(options => openDashboardRuntime(options, true), { json: process.argv.includes('--json') });
}
