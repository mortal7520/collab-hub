import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureRuntimeDirs } from './config.mjs';
import { openHubDb, pruneRetentionTables } from './db.mjs';
import { startDashboardProcess } from './dashboard-process.mjs';
import { pollBackgroundTask, sweepOrphanTasks } from './executors.mjs';
import { reindexSessionsCass } from './toolkit.mjs';
import { startTriggerScheduler } from './triggers.mjs';
import { startWebhookDispatcher } from './webhooks.mjs';

import { createDashboardServer } from './dashboard-server.mjs';
export { createDashboardServer } from './dashboard-server.mjs';

const AUTO_POLL_INTERVAL_MS = 30000;
const CASS_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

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
