import { sendJsonResultAsync } from './http-json-result.mjs';
import { convertDocToMd, packRepoRepomix, reindexSessionsCass, runBeads, searchAstGrep, searchSessionsCass } from './toolkit.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardToolkitRoutes(db, { dispatchDeps, sendJson, getCachedCass }) {
  return {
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
