import { APP_VERSION, DB_PATH } from './config.mjs';
import { getMemberStatuses } from './db.mjs';
import { buildGlanceState } from './hud.mjs';
import { listMergeQueue } from './merge-queue.mjs';
import { getSelfImproveSummary } from './self-improve.mjs';
import { getToolkitStatus } from './toolkit.mjs';
import { checkExpiredCooldowns } from './triggers.mjs';
import { buildDemoOverview } from './dashboard-demo.mjs';

import { PROBE_MIN_INTERVAL_MS } from './dashboard-probes.mjs';

export function createDashboardStatusRoutes(db, { dispatchDeps, sendJson }, { getCachedDoctor, getCachedMail, mail }) {
  return {
    "GET /api/doctor": async function getDoctor(req, res, url) {
      const forceFresh = url.searchParams.get('fresh') === '1';
      sendJson(res, 200, await getCachedDoctor({ force: forceFresh }));
    },

    "GET /api/health": async function getHealth(req, res, url) {
      const forceProbe = url.searchParams.get('probe') === '1';
      const mail = await getCachedMail(forceProbe, { swr: !forceProbe });
      sendJson(res, 200, { ok: true, version: APP_VERSION, pid: process.pid, uptime_s: Math.round(process.uptime()), db_path: DB_PATH, mail_hub: mail, toolkit: getToolkitStatus() });
    },

    "GET /api/statusline": function getStatusline(req, res) {
      const members = getMemberStatuses(db);
      const tasks = db.prepare('SELECT state FROM tasks ORDER BY updated_at DESC LIMIT 200').all();
      const mq = listMergeQueue(db);
      const si = getSelfImproveSummary(db, { worktreeDir: dispatchDeps.worktreeRoot });
      const mcpCount = Number(db.prepare('SELECT COUNT(*) AS c FROM mcp_servers WHERE enabled = 1').get()?.c || 0);
      const cachedMail = mail.cached();
      const mailFresh = Boolean(cachedMail && mail.age() < PROBE_MIN_INTERVAL_MS * 4);
      if (!mailFresh) getCachedMail().catch(() => {});
      sendJson(res, 200, {
        v: APP_VERSION,
        at: new Date().toISOString(),
        agents_ready: members.filter((m) => ['online', 'idle'].includes(m.state)).length,
        agents_total: members.length,
        fleet: members.map((m) => ({ id: m.member, s: m.state })),
        tasks_active: tasks.filter((t) => ['running', 'dispatching', 'dispatched'].includes(t.state)).length,
        tasks_failed: tasks.filter((t) => ['failed', 'stalled', 'uncertain'].includes(t.state)).length,
        merge_ready: mq.filter((q) => q.status === 'ready').length,
        merge_conflict: mq.filter((q) => q.status === 'conflict').length,
        mcp_registered: mcpCount,
        health: si.health_score,
        mail_ok: mailFresh ? Boolean(cachedMail.ok) : null,
      }, { compact: true });
    },

    "GET /api/glance": function getGlance(req, res, url) {
      if (url.searchParams.get('demo') === '1') {
        sendJson(res, 200, buildDemoOverview().glance);
        return;
      }
      checkExpiredCooldowns(db);
      sendJson(res, 200, buildGlanceState(db));
    },

  };
}
