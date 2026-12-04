import { sendJsonResult } from './http-json-result.mjs';
import { listWorkspaceProjects } from './doctor.mjs';
import { listMemoryNotes, searchMemoryNotes, writeMemoryNote } from './memory.mjs';
import { deleteRecipe, listRecipes, saveRecipe } from './recipes.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardProjectRoutes(db, { dispatchDeps, sendJson, getCachedCass }) {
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
  };
}
