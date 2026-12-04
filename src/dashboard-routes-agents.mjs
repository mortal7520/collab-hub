import { sendJsonResult } from './http-json-result.mjs';
import { assertValidAgentId } from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, isRegisteredAgent, upsertMemberStatus } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { probeAllMembers, probeMailHub } from './prober.mjs';
import { getAgent, probeCustomAgent, registerAgent, removeAgent } from './registry.mjs';
import { readBoundedJson } from './dashboard-http.mjs';
import { PROBE_MIN_INTERVAL_MS } from './dashboard-read-model.mjs';

export function createDashboardAgentRoutes(db, { dispatchDeps, sendJson, getCachedCass }) {
  let lastProbeAt = 0;
  let cachedDiscover = null;
  let cachedDiscoverAt = 0;
  let discoverInFlight = null;
  const DISCOVER_TTL_MS = 30000;

  return {
    "GET /api/agents/discover": async function getAgentsDiscover(req, res, url) {
      const now = Date.now();
      const force = url.searchParams.get('force') === '1';
      if (!force && cachedDiscover && (now - cachedDiscoverAt) < DISCOVER_TTL_MS) {
        sendJson(res, 200, { ...cachedDiscover, cached: true });
        return;
      }
      if (!discoverInFlight) {
        discoverInFlight = discoverLocalAgents(db, dispatchDeps)
          .then((data) => { cachedDiscover = data; cachedDiscoverAt = Date.now(); return data; })
          .finally(() => { discoverInFlight = null; });
      }
      sendJson(res, 200, await discoverInFlight);
    },
    "POST /api/agents/test": async function postAgentsTest(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const ag = getAgent(db, parsed.agent_id);
        if (!ag) { sendJson(res, 404, { error: 'Agent not found' }); return; }
        const resProbe = await probeCustomAgent(ag);
        if (resProbe) upsertMemberStatus(db, resProbe);
        sendJson(res, 200, { result: resProbe });
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },
    "POST /api/agents/register": async function postAgentsRegister(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({
          agent: registerAgent(db, {
            agentId: parsed.agent_id, name: parsed.name, driver: parsed.driver,
            roles: parsed.roles || ['researcher', 'reviewer'], capabilities: parsed.capabilities || [], config: parsed.config || {},
          }),
        }));
    },
    "POST /api/agents/remove": async function postAgentsRemove(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => removeAgent(db, parsed.agent_id));
    },
    "POST /api/probe": async function postProbe(req, res) {
      await readBoundedJson(req);
      const now = Date.now();
      if (now - lastProbeAt < PROBE_MIN_INTERVAL_MS) {
        sendJson(res, 200, {
          throttled: true,
          retry_after_s: Math.ceil((PROBE_MIN_INTERVAL_MS - (now - lastProbeAt)) / 1000),
          members: getMemberStatuses(db),
          mail_hub: await probeMailHub(),
        });
        return;
      }
      lastProbeAt = now;
      sendJson(res, 200, await probeAllMembers(db));
    },
    "POST /api/cooldown/clear": async function postCooldownClear(req, res) {
      const parsed = await readBoundedJson(req);
      try { assertValidAgentId(parsed.member); } catch { sendJson(res, 400, { error: 'Invalid member id' }); return; }
      if (!isRegisteredAgent(db, parsed.member)) { sendJson(res, 400, { error: `Unknown agent: ${parsed.member}` }); return; }
      sendJson(res, 200, clearMemberCooldown(db, parsed.member));
    },
  };
}
