import { compressContextPayload } from './context-compressor.mjs';
import { analyzeArchitectureHealth, scanProjectAssets } from './dual-graph.mjs';
import { evidenceActions, graphActions } from './graph-actions.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';

const graphNodeMutations = new Map([
  ['link', graphActions.link_nodes], ['anchor', graphActions.anchor],
  ['claim_intent', graphActions.claim_intent], ['complete_intent', graphActions.complete_intent],
]);

const runJsonAction = (fn) => async (ctx) => {
  const parsed = await ctx.readBoundedJson(ctx.req);
  try { ctx.sendJson(ctx.res, 200, fn(ctx, parsed)); }
  catch (err) { ctx.sendJson(ctx.res, 400, { error: String(err.message || err), ...(err.code ? { code: err.code } : {}) }); }
};

export const graphRoutes = {
  'GET /api/graph/overview': ({ db, res, sendJson, graphQuery }) => sendJson(res, 200, graphActions.graph(db, graphQuery())),
  'GET /api/graph/coverage': ({ db, res, sendJson, graphQuery }) => sendJson(res, 200, graphActions.coverage(db, graphQuery())),
  'GET /api/graph/distill': ({ db, url, res, sendJson, graphQuery, graphFocus }) => sendJson(res, 200, graphActions.distill(db, {
    ...graphQuery(), focus_files: graphFocus(), max_chars: Number(url.searchParams.get('max_chars')) || 1800,
  })),
  'GET /api/graph/rank': ({ db, url, res, sendJson, graphFocus }) => sendJson(res, 200, graphActions.rank_assets(db, {
    project: url.searchParams.get('project'), focus_assets: graphFocus(), limit: Number(url.searchParams.get('limit')) || 50,
  })),
  'POST /api/graph/blast-radius': ({ db, postJson }) => postJson((parsed) => graphActions.blast_radius(db, parsed)),
  'GET /api/graph/stuck': ({ db, url, res, sendJson, graphQuery }) => sendJson(res, 200, graphActions.stuck_check(db, {
    ...graphQuery(), batch_id: url.searchParams.get('batch_id'), window_minutes: Number(url.searchParams.get('window_minutes')) || 120,
  })),
  'POST /api/graph/scan-assets': ({ db, dispatchDeps, postJson }) => postJson((parsed) => scanProjectAssets(db, {
    projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || undefined, project: parsed.project || null,
    maxFiles: parsed.max_files ?? 200, workspaceRoot: dispatchDeps.workspaceRoot || undefined, extraRoots: dispatchDeps.extraRoots || undefined,
  })),
  'POST /api/graph/assets': runJsonAction(({ db }, parsed) => (String(parsed.action || 'upsert').trim() === 'link' ? graphActions.link_assets : graphActions.upsert_asset)(db, parsed)),
  'POST /api/graph/nodes': runJsonAction(({ db }, parsed) => (graphNodeMutations.get(String(parsed.action || 'upsert').trim()) || graphActions.upsert_node)(db, parsed)),
  'GET /api/evidence': ({ db, url, res, sendJson, graphQuery }) => sendJson(res, 200, evidenceActions.list(db, {
    ...graphQuery(), node_id: url.searchParams.get('node_id'), asset_id: url.searchParams.get('asset_id'),
    task_id: url.searchParams.get('task_id'), limit: Number(url.searchParams.get('limit')) || 50,
  })),
  'POST /api/evidence': runJsonAction(({ db }, parsed) => (String(parsed.action || 'record').trim() === 'verify_finding' ? evidenceActions.verify_finding : evidenceActions.record)(db, parsed)),
  'POST /api/quality/audit': async ({ db, req, res, dispatchDeps, readBoundedJson, sendJson, sendToonOrJson }) => {
    const parsed = await readBoundedJson(req);
    for (const k of ['strict', 'record_receipt']) {
      if (parsed[k] !== undefined && typeof parsed[k] !== 'boolean') { sendJson(res, 400, { error: `${k} must be a strict boolean` }); return; }
    }
    try {
      sendToonOrJson(auditDeliverableQuality(db, {
        projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || null, files: parsed.files ?? null, project: parsed.project || null,
        maxFiles: parsed.max_files ?? parsed.limit ?? 160, strict: parsed.strict === true, recordReceipt: parsed.record_receipt === true,
        includeArchHealth: Boolean(parsed.include_arch_health), actor: parsed.actor || 'http', taskId: parsed.task_id || null,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined, extraRoots: dispatchDeps?.extraRoots || undefined,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
  },
  'POST /api/quality/scaffold': async ({ req, res, readBoundedJson, sendJson }) => {
    const parsed = await readBoundedJson(req);
    for (const k of ['write', 'overwrite']) {
      if (parsed[k] !== undefined && typeof parsed[k] !== 'boolean') { sendJson(res, 400, { error: `${k} must be a strict boolean` }); return; }
    }
    try {
      const kind = String(parsed.kind || 'design_md').trim().toLowerCase();
      const base = { projectDir: parsed.project_dir || null, projectName: parsed.project_name || null, write: parsed.write === true, overwrite: parsed.overwrite === true };
      let result;
      if (kind === 'design_md') result = scaffoldDesignSystemMd({ ...base, preset: parsed.preset || 'precision-obsidian', outputPath: parsed.output_path || 'DESIGN.md' });
      else if (kind === 'vibe_spec') result = scaffoldVibeSpecMd({ ...base, goal: parsed.goal || '', outputPath: parsed.output_path || 'SPEC.md' });
      else throw new Error(`Unsupported scaffold kind "${parsed.kind}". Use: design_md | vibe_spec`);
      sendJson(res, 200, { ok: true, presets: Object.keys(DESIGN_PRESETS), ...result });
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
  },
  'POST /api/graph/arch-health': async ({ db, req, res, dispatchDeps, readBoundedJson, sendJson, sendToonOrJson }) => {
    const parsed = await readBoundedJson(req);
    try {
      sendToonOrJson(analyzeArchitectureHealth(db, {
        projectDir: parsed.project_dir || null, project: parsed.project || null, maxFiles: parsed.max_files ?? 200,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined, extraRoots: dispatchDeps?.extraRoots || undefined,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
  },
  'POST /api/context/compress': runJsonAction((_ctx, parsed) => compressContextPayload(
    parsed.payload !== undefined ? parsed.payload : (parsed.text ?? ''),
    { mode: parsed.mode || 'auto', maxChars: parsed.max_chars ?? 12000 },
  )),
};
