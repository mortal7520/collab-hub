import { installAutostart } from './autostart.mjs';
import { getLiveAgentUsageAsync, auditTokenEfficiency } from './live-usage.mjs';
import { exportOtlpGenAiTraces } from './interop.mjs';
import { bootstrapWorkspace } from './bootstrap.mjs';
import { buildSessionBrief } from './session-hooks.mjs';
import { applySetup, planSetup } from './setup.mjs';

export const operationsRoutes = {
  "GET /api/setup/plan": async function getSetupPlan({ db, url, res, dispatchDeps, sendJson }) {
    sendJson(res, 200, await planSetup(db, {
      profile: url.searchParams.get('profile') || 'cockpit',
      clientSpecs: dispatchDeps.mcpClientSpecs || null,
    }));
    return true;
  },

  "POST /api/setup/apply": async function postSetupApply({ db, req, res, dispatchDeps, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    if (parsed.install_claude_statusline !== undefined && typeof parsed.install_claude_statusline !== 'boolean') {
      sendJson(res, 400, { error: 'install_claude_statusline must be a strict boolean' });
      return true;
    }
    if (parsed.register_local_clis !== undefined && typeof parsed.register_local_clis !== 'boolean') {
      sendJson(res, 400, { error: 'register_local_clis must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await applySetup(db, {
        profile: parsed.profile || 'cockpit',
        clients: Array.isArray(parsed.clients) ? parsed.clients : null,
        installClaudeStatusLine: parsed.install_claude_statusline !== false,
        registerLocalClis: parsed.register_local_clis !== false,
        confirmed: parsed.confirmed === true,
        clientSpecs: dispatchDeps.mcpClientSpecs || null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "GET /api/usage/live": async function getUsageLive({ db, url, sendToonOrJson }) {
    const includeOllama = url.searchParams.get('ollama') === '1';
    const includeLocalScan = url.searchParams.get('local') !== '0';
    sendToonOrJson(await getLiveAgentUsageAsync(db, { includeLocalScan, includeOllama }));
    return true;
  },

  "GET /api/usage/audit": function getUsageAudit({ db, url, sendToonOrJson }) {
    const includeLocalScan = url.searchParams.get('local') !== '0';
    sendToonOrJson(auditTokenEfficiency(db, { includeLocalScan }));
    return true;
  },

  "GET /api/traces/otlp": function getTracesOtlp({ db, url, res, sendJson }) {
    const q = url.searchParams;
    sendJson(res, 200, exportOtlpGenAiTraces(db, {
      batchId: q.get('batch_id') || null,
      taskId: q.get('task_id') || null,
      limit: Number(q.get('limit')) || 50,
    }));
    return true;
  },

  "GET /api/session/brief": function getSessionBrief({ db, url, sendToonOrJson }) {
    const q = url.searchParams;
    sendToonOrJson(buildSessionBrief(db, {
      projectDir: q.get('project_dir') || null,
      client: q.get('client') || 'http',
    }));
    return true;
  },

  "POST /api/system/bootstrap": function postSystemBootstrap({ db, postJson }) {
    return postJson(parsed => bootstrapWorkspace(db, {
      ...(Number.isFinite(Number(parsed.max_repos)) ? { maxRepos: Number(parsed.max_repos) } : {}),
      ...(parsed.install_default_brakes !== undefined ? { installDefaultBrakes: Boolean(parsed.install_default_brakes) } : {}),
      ...(parsed.install_default_triggers !== undefined ? { installDefaultTriggers: Boolean(parsed.install_default_triggers) } : {}),
      ...(parsed.seed_project_memory !== undefined ? { seedProjectMemory: Boolean(parsed.seed_project_memory) } : {}),
    }));
  },

  "GET /api/autostart/status": async function getAutostartStatus({ res, sendJson }) {
    sendJson(res, 200, await getAutostartStatus());
    return true;
  },

  "POST /api/autostart/install": async function postAutostartInstall({ req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    if (parsed.force !== undefined && typeof parsed.force !== 'boolean') {
      sendJson(res, 400, { error: 'force must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, await installAutostart({
        confirmed: parsed.confirmed === true,
        force: parsed.force === true,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },
};
