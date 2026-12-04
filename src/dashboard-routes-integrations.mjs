import { sendJsonResult, sendJsonResultAsync } from './http-json-result.mjs';
import {
  buildMcpHubSnapshot,
  callMcpServerTool,
  findMcpTools,
  generateClientSnippet,
  importDiscoveredMcpServers,
  probeMcpServer,
  registerMcpServer,
  removeMcpServer,
  syncMcpToClient,
} from './mcp-hub.mjs';
import { buildSkillsRulesSnapshot, recommendSkillsAndGuides, syncRuleAcrossTargets, syncSkillAcrossClients } from './skills-hub.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardIntegrationsRoutes(db, { dispatchDeps, sendJson }) {
  return {
    "GET /api/mcp-hub": function getMcpHub(req, res) {
      sendJson(res, 200, buildMcpHubSnapshot(db, { clientSpecs: dispatchDeps.mcpClientSpecs }));
    },

    "POST /api/mcp-hub/register": async function postMcpHubRegister(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({ server: registerMcpServer(db, parsed, { source: 'registered' }) }));
    },

    "POST /api/mcp-hub/remove": async function postMcpHubRemove(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => removeMcpServer(db, parsed.id || parsed.server_id));
    },

    "POST /api/mcp-hub/import": async function postMcpHubImport(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => importDiscoveredMcpServers(db, {
          clientId: parsed.client_id || null,
          clientSpecs: dispatchDeps.mcpClientSpecs,
        }));
    },

    "POST /api/mcp-hub/probe": async function postMcpHubProbe(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => probeMcpServer(db, parsed.id || parsed.server_id, {
          clientSpecs: dispatchDeps.mcpClientSpecs,
          timeoutMs: Math.max(2000, Math.min(20000, Number(parsed.timeout_ms) || 8000)),
        }));
    },

    "GET /api/mcp-hub/snippet": function getMcpHubSnippet(req, res, url) {
      const clientId = url.searchParams.get('client_id') || 'antigravity';
      const rawIds = url.searchParams.get('server_ids') || '';
      const serverIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
      sendJson(res, 200, generateClientSnippet(db, { clientId, serverIds, clientSpecs: dispatchDeps.mcpClientSpecs }));
    },

    "POST /api/mcp-hub/sync": async function postMcpHubSync(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
          sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
          return;
        }
        sendJson(res, 200, syncMcpToClient(db, {
          clientId: parsed.client_id,
          serverIds: Array.isArray(parsed.server_ids) ? parsed.server_ids : null,
          confirmed: parsed.confirmed === true,
          clientSpecs: dispatchDeps.mcpClientSpecs,
        }));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "GET /api/mcp-hub/tools": function getMcpHubTools(req, res, url) {
      const query = url.searchParams.get('q') || '';
      const serverId = url.searchParams.get('server_id') || null;
      const searchIn = url.searchParams.get('search_in') || 'both';
      const limit = Number(url.searchParams.get('limit')) || 40;
      sendJson(res, 200, findMcpTools(db, { query, serverId, searchIn, limit }));
    },

    "POST /api/mcp-hub/call": async function postMcpHubCall(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => callMcpServerTool(db, {
          serverId: parsed.server_id,
          toolName: parsed.tool_name,
          toolArgs: parsed.arguments || parsed.tool_args || {},
          clientSpecs: dispatchDeps.mcpClientSpecs,
          timeoutMs: Number(parsed.timeout_ms) || 15000,
        }));
    },

    "GET /api/skills-hub": function getSkillsHub(req, res, url) {
      const projectDir = url.searchParams.get('project_dir') || dispatchDeps.workspaceRoot;
      sendJson(res, 200, buildSkillsRulesSnapshot({
        projectDir,
        skillAdapters: dispatchDeps.skillAdapters,
        workspaceRoot: dispatchDeps.workspaceRoot,
      }));
    },

    "GET /api/skills/guides": function getSkillsGuides(req, res, url) {
      const query = url.searchParams.get('q') || '';
      const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') || 8)));
      sendJson(res, 200, recommendSkillsAndGuides({ query, limit }));
    },

    "POST /api/skills-hub/sync-skill": async function postSkillsHubSyncSkill(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
          sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
          return;
        }
        sendJson(res, 200, syncSkillAcrossClients(db, {
          skillName: parsed.skill_name,
          sourceClient: parsed.source_client,
          targetClients: Array.isArray(parsed.target_clients) ? parsed.target_clients : [],
          confirmed: parsed.confirmed === true,
          skillAdapters: dispatchDeps.skillAdapters,
        }));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/skills-hub/sync-rule": async function postSkillsHubSyncRule(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
          sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
          return;
        }
        sendJson(res, 200, syncRuleAcrossTargets(db, {
          projectDir: parsed.project_dir || dispatchDeps.workspaceRoot,
          sourceRuleId: parsed.source_rule_id || 'agents-md',
          targetRuleIds: Array.isArray(parsed.target_rule_ids) ? parsed.target_rule_ids : [],
          confirmed: parsed.confirmed === true,
          workspaceRoot: dispatchDeps.workspaceRoot,
        }));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },
  };
}
