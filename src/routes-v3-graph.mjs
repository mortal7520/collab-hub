import { analyzeArchitectureHealth, scanProjectAssets } from './dual-graph.mjs';
import { evidenceActions, graphActions } from './graph-actions.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { DESIGN_PRESETS, auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';

const graphNodeMutations = new Map([
  ['link', graphActions.link_nodes],
  ['anchor', graphActions.anchor],
  ['claim_intent', graphActions.claim_intent],
  ['complete_intent', graphActions.complete_intent],
]);

export const graphRoutes = {
  "GET /api/graph/overview": function getGraphOverview({ db, res, sendJson, graphQuery }) {
    sendJson(res, 200, graphActions.graph(db, graphQuery()));
    return true;
  },

  "GET /api/graph/coverage": function getGraphCoverage({ db, res, sendJson, graphQuery }) {
    sendJson(res, 200, graphActions.coverage(db, graphQuery()));
    return true;
  },

  "GET /api/graph/distill": function getGraphDistill({ db, url, res, sendJson, graphQuery, graphFocus }) {
    sendJson(res, 200, graphActions.distill(db, {
      ...graphQuery(), focus_files: graphFocus(), max_chars: Number(url.searchParams.get('max_chars')) || 1800,
    }));
    return true;
  },

  "GET /api/graph/rank": function getGraphRank({ db, url, res, sendJson, graphFocus }) {
    sendJson(res, 200, graphActions.rank_assets(db, {
      project: url.searchParams.get('project'), focus_assets: graphFocus(), limit: Number(url.searchParams.get('limit')) || 50,
    }));
    return true;
  },

  "POST /api/graph/blast-radius": function postGraphBlastRadius({ db, postJson }) {
    return postJson(parsed => graphActions.blast_radius(db, parsed));
  },

  "GET /api/graph/stuck": function getGraphStuck({ db, url, res, sendJson, graphQuery }) {
    sendJson(res, 200, graphActions.stuck_check(db, {
      ...graphQuery(), batch_id: url.searchParams.get('batch_id'), window_minutes: Number(url.searchParams.get('window_minutes')) || 120,
    }));
    return true;
  },

  "POST /api/graph/scan-assets": function postGraphScanAssets({ db, dispatchDeps, postJson }) {
    return postJson(parsed => scanProjectAssets(db, {
      projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || undefined,
      project: parsed.project || null,
      maxFiles: parsed.max_files ?? 200,
      workspaceRoot: dispatchDeps.workspaceRoot || undefined,
      extraRoots: dispatchDeps.extraRoots || undefined,
    }));
  },

  "POST /api/graph/assets": async function postGraphAssets({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'upsert').trim();
    try {
      const run = act === 'link' ? graphActions.link_assets : graphActions.upsert_asset;
      sendJson(res, 200, run(db, parsed));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "POST /api/graph/nodes": async function postGraphNodes({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'upsert').trim();
    try {
      const run = graphNodeMutations.get(act) || graphActions.upsert_node;
      sendJson(res, 200, run(db, parsed));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  },

  "GET /api/evidence": function getEvidence({ db, url, res, sendJson, graphQuery }) {
    sendJson(res, 200, evidenceActions.list(db, {
      ...graphQuery(),
      node_id: url.searchParams.get('node_id'),
      asset_id: url.searchParams.get('asset_id'),
      task_id: url.searchParams.get('task_id'),
      limit: Number(url.searchParams.get('limit')) || 50,
    }));
    return true;
  },

  "POST /api/evidence": async function postEvidence({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'record').trim();
    try {
      const run = act === 'verify_finding' ? evidenceActions.verify_finding : evidenceActions.record;
      sendJson(res, 200, run(db, parsed));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined }); }
    return true;
  },

  "POST /api/quality/audit": async function postQualityAudit({ db, req, res, dispatchDeps, readBoundedJson, sendJson, sendToonOrJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.strict !== undefined && typeof parsed.strict !== 'boolean') {
      sendJson(res, 400, { error: 'strict must be a strict boolean' });
      return true;
    }
    if (parsed.record_receipt !== undefined && typeof parsed.record_receipt !== 'boolean') {
      sendJson(res, 400, { error: 'record_receipt must be a strict boolean' });
      return true;
    }
    try {
      const report = auditDeliverableQuality(db, {
        projectDir: parsed.project_dir || dispatchDeps.workspaceRoot || null,
        files: parsed.files ?? null,
        project: parsed.project || null,
        maxFiles: parsed.max_files ?? parsed.limit ?? 160,
        strict: parsed.strict === true,
        recordReceipt: parsed.record_receipt === true,
        includeArchHealth: Boolean(parsed.include_arch_health),
        actor: parsed.actor || 'http',
        taskId: parsed.task_id || null,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined,
        extraRoots: dispatchDeps?.extraRoots || undefined,
      });
      sendToonOrJson(report);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  },

  "POST /api/quality/scaffold": async function postQualityScaffold({ req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.write !== undefined && typeof parsed.write !== 'boolean') {
      sendJson(res, 400, { error: 'write must be a strict boolean' });
      return true;
    }
    if (parsed.overwrite !== undefined && typeof parsed.overwrite !== 'boolean') {
      sendJson(res, 400, { error: 'overwrite must be a strict boolean' });
      return true;
    }
    try {
      const kind = String(parsed.kind || 'design_md').trim().toLowerCase();
      let result;
      if (kind === 'design_md') {
        result = scaffoldDesignSystemMd({
          projectDir: parsed.project_dir || null,
          projectName: parsed.project_name || null,
          preset: parsed.preset || 'precision-obsidian',
          write: parsed.write === true,
          overwrite: parsed.overwrite === true,
          outputPath: parsed.output_path || 'DESIGN.md',
        });
      } else if (kind === 'vibe_spec') {
        result = scaffoldVibeSpecMd({
          projectDir: parsed.project_dir || null,
          projectName: parsed.project_name || null,
          goal: parsed.goal || '',
          write: parsed.write === true,
          overwrite: parsed.overwrite === true,
          outputPath: parsed.output_path || 'SPEC.md',
        });
      } else {
        throw new Error(`Unsupported scaffold kind "${parsed.kind}". Use: design_md | vibe_spec`);
      }
      sendJson(res, 200, { ok: true, presets: Object.keys(DESIGN_PRESETS), ...result });
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  },

  "POST /api/graph/arch-health": async function postGraphArchHealth({ db, req, res, dispatchDeps, readBoundedJson, sendJson, sendToonOrJson }) {
    const parsed = await readBoundedJson(req);
    try {
      const report = analyzeArchitectureHealth(db, {
        projectDir: parsed.project_dir || null,
        project: parsed.project || null,
        maxFiles: parsed.max_files ?? 200,
        workspaceRoot: dispatchDeps?.workspaceRoot || undefined,
        extraRoots: dispatchDeps?.extraRoots || undefined,
      });
      sendToonOrJson(report);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  },

  "POST /api/context/compress": async function postContextCompress({ req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    try {
      const target = parsed.payload !== undefined ? parsed.payload : (parsed.text ?? '');
      const result = compressContextPayload(target, {
        mode: parsed.mode || 'auto',
        maxChars: parsed.max_chars ?? 12000,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 400, { error: String(err.message || err) });
    }
    return true;
  },
};
