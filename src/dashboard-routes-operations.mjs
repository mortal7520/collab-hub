import { sendJsonResult, sendJsonResultAsync } from './http-json-result.mjs';
import { assertValidAgentId } from './config.mjs';
import { clearMemberCooldown, getMemberStatuses, isRegisteredAgent, upsertMemberStatus } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, listWorkspaceProjects } from './doctor.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { probeAllMembers, probeMailHub } from './prober.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { getAgent, probeCustomAgent, registerAgent, removeAgent } from './registry.mjs';
import {
  applySelfHeal,
  diagnoseSystem,
  listIncidentLessons,
  saveIncidentLesson,
  toggleIncidentLesson,
} from './self-improve.mjs';
import {
  convertDocToMd,
  packRepoRepomix,
  reindexSessionsCass,
  runBeads,
  searchAstGrep,
  searchSessionsCass,
} from './toolkit.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

import { PROBE_MIN_INTERVAL_MS } from './dashboard-read-model.mjs';

export function createDashboardOperationsRoutes(db, { dispatchDeps, sendJson, getCachedCass }) {
  let lastProbeAt = 0;
  let cachedDiscover = null;
  let cachedDiscoverAt = 0;
  let discoverInFlight = null;
  const DISCOVER_TTL_MS = 30000;

  return {
    "GET /api/workspaces": function getWorkspaces(req, res) {
      sendJson(res, 200, { projects: listWorkspaceProjects(dispatchDeps.workspaceRoot) });
    },

    "GET /api/recipes": function getRecipes(req, res) {
      sendJson(res, 200, { recipes: listRecipes(db) });
    },

    "POST /api/recipes/save": async function postRecipesSave(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({ recipe: saveRecipe(db, { recipeId: parsed.recipe_id, title: parsed.title, role: parsed.role, tags: parsed.tags, prompt: parsed.prompt }) }));
    },

    "POST /api/recipes/delete": async function postRecipesDelete(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => deleteRecipe(db, parsed.recipe_id));
    },

    "GET /api/system/self-check": function getSystemSelfCheck(req, res) {
      sendJson(res, 200, diagnoseSystem(db, { worktreeDir: dispatchDeps.worktreeRoot }));
    },

    "POST /api/system/self-heal": async function postSystemSelfHeal(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        if (parsed.apply !== undefined && typeof parsed.apply !== 'boolean') {
          sendJson(res, 400, { error: 'apply must be a strict boolean (true or false)' });
          return;
        }
        sendJson(res, 200, applySelfHeal(db, {
          apply: parsed.apply === true,
          recordLessons: parsed.record_lessons !== false,
          worktreeDir: dispatchDeps.worktreeRoot,
          memoryDir: dispatchDeps.memoryDir,
        }));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "GET /api/lessons": function getLessons(req, res, url) {
      const member = url.searchParams.get('member') || null;
      const activeOnly = url.searchParams.get('active') === '1';
      sendJson(res, 200, { lessons: listIncidentLessons(db, { member, activeOnly }) });
    },

    "POST /api/lessons/save": async function postLessonsSave(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({
          lesson: saveIncidentLesson(db, {
            project: parsed.project || '*',
            member: parsed.member || '*',
            role: parsed.role || '*',
            errorCode: parsed.error_code || '',
            pattern: parsed.pattern,
            guardrail: parsed.guardrail,
            active: parsed.active !== false,
            autoLearned: false,
          }),
        }));
    },

    "POST /api/lessons/toggle": async function postLessonsToggle(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({ lesson: toggleIncidentLesson(db, parsed.id, Boolean(parsed.active)) }));
    },

    "POST /api/system/backup": async function postSystemBackup(req, res) {
      await readBoundedJson(req);
      try {
        sendJson(res, 200, createHotBackup(db, dispatchDeps.backupDir ? { backupDir: dispatchDeps.backupDir } : {}));
      } catch (err) { sendJson(res, 500, { error: String(err.message || err) }); }
    },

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

    "POST /api/toolkit/ast": async function postToolkitAst(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => searchAstGrep({ projectDir: parsed.project_dir, pattern: parsed.pattern, lang: parsed.lang || null, maxMatches: 60, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
    },

    "POST /api/toolkit/pack": async function postToolkitPack(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => packRepoRepomix({ projectDir: parsed.project_dir, include: parsed.include || null, compress: true, maxChars: 48000, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
    },

    "POST /api/toolkit/doc2md": async function postToolkitDoc2md(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => convertDocToMd({ filePath: parsed.file_path, maxChars: 32000, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
    },

    "POST /api/toolkit/beads": async function postToolkitBeads(req, res) {
      const parsed = await readBoundedJson(req);
      await sendJsonResultAsync(res, sendJson, () => runBeads({ projectDir: parsed.project_dir, action: parsed.action, title: parsed.title || null, issueId: parsed.issue_id || null, workspaceRoot: dispatchDeps.workspaceRoot, extraRoots: dispatchDeps.extraRoots }));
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

    "GET /api/memory": function getMemory(req, res, url) {
      const q = url.searchParams.get('q') || '';
      const project = url.searchParams.get('project') || null;
      const includeSuperseded = url.searchParams.get('include_superseded') === 'true';
      const minTrustTier = url.searchParams.get('min_trust_tier') || null;
      const results = q
        ? searchMemoryNotes(db, { query: q, project, includeSuperseded, minTrustTier })
        : listMemoryNotes(db, { project, limit: 20, includeSuperseded, minTrustTier });
      sendJson(res, 200, { query: q, results });
    },

    "GET /api/memory/note": function getMemoryNote(req, res, url) {
      const project = url.searchParams.get('project') || '';
      const slug = url.searchParams.get('slug') || '';
      if (!project || !slug) { sendJson(res, 400, { error: 'project and slug are required' }); return; }
      const note = db.prepare('SELECT * FROM memory_notes WHERE project = ? AND slug = ?').get(project, slug);
      if (!note) { sendJson(res, 404, { error: 'Note not found' }); return; }
      sendJson(res, 200, { note });
    },

    "POST /api/memory/write": async function postMemoryWrite(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({
          note: writeMemoryNote(db, {
            project: parsed.project, slug: parsed.slug, title: parsed.title, content: parsed.content,
            tags: parsed.tags || [], author: parsed.author || 'cockpit',
            trustTier: parsed.trust_tier || 'observed',
            supersedesSlug: parsed.supersedes_slug || null,
            memoryDir: dispatchDeps.memoryDir,
          }),
        }));
    },

    "GET /api/sessions": async function getSessions(req, res, url) {
      const q = url.searchParams.get('q') || '';
      if (!q.trim()) { sendJson(res, 400, { ok: false, error: 'q is required' }); return; }
      sendJson(res, 200, await searchSessionsCass({ query: q, limit: 8 }));
    },

    "POST /api/sessions/reindex": async function postSessionsReindex(req, res) {
      await readBoundedJson(req);
      const data = await reindexSessionsCass({ full: false });
      await getCachedCass(true);
      sendJson(res, 200, data);
    },
  };
}
