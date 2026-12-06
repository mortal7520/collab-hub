import { APP_ROOT, APP_VERSION, DASHBOARD_HOST, DASHBOARD_PORT, WORKSPACE_ROOT } from './config.mjs';
import { probeAllMembers } from './prober.mjs';

export async function startDashboardProcess(openRuntime, { port = DASHBOARD_PORT, json = false, cli = false, probeMembers = true } = {}) {
  const opening = openRuntime({ host: DASHBOARD_HOST, port });
  let stopping = false;
  const gracefulExit = async (exitCode) => {
    if (stopping) process.exit(exitCode);
    stopping = true;
    const runtime = await opening.catch(() => null);
    if (!runtime) return;
    try { await runtime.close(); } catch (error) { console.error('Dashboard shutdown failed:', error); process.exit(1); }
    process.exit(0);
  };
  const onInt = () => gracefulExit(130);
  const onTerm = () => gracefulExit(143);
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  let runtime;
  try { runtime = await opening; } catch (error) { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); throw error; }
  if (stopping) return;
  const { db, url } = runtime;
  if (json || !process.stdout.isTTY) {
    console.log(JSON.stringify({ event: 'dashboard.listening', version: APP_VERSION, url, ...(cli ? { app_root: APP_ROOT, workspace_root: WORKSPACE_ROOT } : {}), pid: process.pid }));
  } else {
    console.log(`CollabHub v${APP_VERSION} Mission Control is live (pid ${process.pid})\n  Web Workbench:    ${url}\n  Interactive Demo: ${url}/?demo=1\n  Quick Setup:      npm run setup  (or: collab-hub setup --confirm)`);
  }
  if (probeMembers) probeAllMembers(db).catch(() => { /* best-effort */ });
}
