import { normalizeRole } from './config.mjs';
import { approvalRequiredBody } from './http-json-result.mjs';
import { getMemberStatuses } from './db.mjs';
import { getLiveAgentUsage } from './live-usage.mjs';
import { installNativePlugins, planPluginInstall } from './plugin-installer.mjs';
import { planDispatch } from './prober.mjs';
import { TASK_CATEGORIES, buildCapabilityMatrix, decomposeFirstPrinciplesSquad, planWorkOrder } from './router.mjs';
import {
  analyzeEvolutionOpportunities, applyEvolutionTuning, dispatchUpgradeTask,
  getEvolutionSummary, listImprovementItems, recordImprovementItem, resolveImprovementItem, verifyUpgradeTask,
} from './evolution-api.mjs';

export const routingRoutes = {
  "GET /api/system/evolve": function getSystemEvolve({ db, url, res, sendJson }) {
    const status = url.searchParams.get('status') || null;
    const category = url.searchParams.get('category') || null;
    const limit = Number(url.searchParams.get('limit')) || 50;
    sendJson(res, 200, {
      summary: getEvolutionSummary(db),
      items: listImprovementItems(db, { status, category, limit }),
    });
    return true;
  },

  "POST /api/system/evolve": async function postSystemEvolve({ db, req, res, dispatchDeps, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    const act = String(parsed.action || 'analyze').trim();
    try {
      if (act === 'record') {
        sendJson(res, 200, {
          item: recordImprovementItem(db, {
            source: parsed.source || 'manual',
            category: parsed.category || 'reliability',
            severity: parsed.severity || 'medium',
            project: parsed.project || '*',
            component: parsed.component || '*',
            title: parsed.title,
            evidenceSummary: parsed.evidence_summary || '',
            rootCause: parsed.root_cause || '',
            proposedFix: parsed.proposed_fix || '',
          }),
        });
      } else if (act === 'analyze') {
        sendJson(res, 200, await analyzeEvolutionOpportunities(db, { syncBeads: Boolean(parsed.sync_beads), projectDir: parsed.project_dir || undefined }));
      } else if (act === 'apply_tuning') {
        sendJson(res, 200, applyEvolutionTuning(db, { days: parsed.days ?? 30 }));
      } else if (act === 'analyze_and_tune') {
        const analyzed = await analyzeEvolutionOpportunities(db, { syncBeads: Boolean(parsed.sync_beads), projectDir: parsed.project_dir || undefined });
        const tuned = applyEvolutionTuning(db, { days: parsed.days ?? 30 });
        sendJson(res, 200, { analyzed, tuned, summary: getEvolutionSummary(db), items: listImprovementItems(db, { limit: 50 }) });
      } else if (act === 'dispatch_upgrade') {
        sendJson(res, 200, await dispatchUpgradeTask(db, { itemId: parsed.item_id, projectDir: parsed.project_dir || undefined, member: parsed.member || null, approvalId: parsed.approval_id || null }, dispatchDeps));
      } else if (act === 'verify_upgrade') {
        sendJson(res, 200, await verifyUpgradeTask(db, { itemId: parsed.item_id, preset: parsed.preset || 'auto', enqueue: parsed.enqueue !== false }));
      } else if (act === 'resolve') {
        sendJson(res, 200, { item: resolveImprovementItem(db, { itemId: parsed.item_id, status: parsed.status || 'applied', note: parsed.note || '' }) });
      } else {
        sendJson(res, 400, { error: `Unsupported evolve action: ${act}` });
      }
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        sendJson(res, 202, approvalRequiredBody(err));
      } else {
        sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    }
    return true;
  },

  "GET /api/route/squad": function getRouteSquad({ db, url, res, sendJson }) {
    const goal = url.searchParams.get('goal') || url.searchParams.get('prompt') || '';
    sendJson(res, 200, decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal }));
    return true;
  },

  "POST /api/route/squad": async function postRouteSquad({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, decomposeFirstPrinciplesSquad(getMemberStatuses(db), { goal: parsed.goal || parsed.prompt || '' }));
    return true;
  },

  "GET /api/route/work-order": function getRouteWorkOrder({ db, url, sendToonOrJson }) {
    const q = url.searchParams;
    sendToonOrJson(planWorkOrder(getMemberStatuses(db), {
      goal: q.get('goal') || q.get('prompt') || '',
      projectDir: q.get('project_dir') || null,
      strategy: q.get('strategy') || 'balanced',
      sharedCachePrefixSha: q.get('shared_cache_prefix_sha256') || null,
    }));
    return true;
  },

  "POST /api/route/work-order": async function postRouteWorkOrder({ db, req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    sendJson(res, 200, planWorkOrder(getMemberStatuses(db), {
      goal: parsed.goal || parsed.prompt || '',
      projectDir: typeof parsed.project_dir === 'string' && parsed.project_dir.trim() ? parsed.project_dir.trim() : null,
      strategy: parsed.strategy || 'balanced',
      sharedCachePrefixSha: typeof parsed.shared_cache_prefix_sha256 === 'string' && parsed.shared_cache_prefix_sha256.trim()
        ? parsed.shared_cache_prefix_sha256.trim()
        : null,
    }));
    return true;
  },

  "GET /api/route/matrix": function getRouteMatrix({ db, res, sendJson }) {
    const members = getMemberStatuses(db);
    const liveUsage = getLiveAgentUsage(db, { includeLocalScan: true });
    sendJson(res, 200, {
      categories: [...TASK_CATEGORIES],
      strategies: ['balanced', 'quality', 'cost', 'speed'],
      matrix: buildCapabilityMatrix(members, liveUsage),
    });
    return true;
  },

  "GET /api/route/recommend": function getRouteRecommend({ db, url, res, sendJson }) {
    try {
      const q = url.searchParams;
      sendJson(res, 200, planDispatch(db, {
        role: normalizeRole(q.get('role') || 'researcher'),
        prompt: q.get('prompt') || '',
        title: q.get('title') || '',
        taskCategory: q.get('category') || null,
        complexity: q.get('complexity') || null,
        strategy: q.get('strategy') || 'balanced',
        requireLocalFiles: q.get('local_files') === '1',
        requireLinux: q.get('linux') === '1',
        requireBackgroundAuto: q.get('bg') === '1',
        projectDir: q.get('project_dir') || null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },

  "POST /api/route/recommend": function postRouteRecommend({ db, postJson }) {
    return postJson(parsed => planDispatch(db, {
      role: normalizeRole(parsed.role || 'researcher'),
      prefer: Array.isArray(parsed.prefer) ? parsed.prefer : [],
      exclude: Array.isArray(parsed.exclude) ? parsed.exclude : [],
      prompt: parsed.prompt || '',
      title: parsed.title || '',
      taskCategory: parsed.task_category || null,
      complexity: parsed.complexity || null,
      strategy: parsed.strategy || 'balanced',
      requireLocalFiles: Boolean(parsed.require_local_files),
      requireLinux: Boolean(parsed.require_linux),
      requireBackgroundAuto: Boolean(parsed.require_background_auto),
      projectDir: typeof parsed.project_dir === 'string' && parsed.project_dir.trim() ? parsed.project_dir.trim() : null,
    }));
  },

  "GET /api/plugins/plan": function getPluginsPlan({ url, res, sendJson }) {
    const ides = url.searchParams.get('ides') ? url.searchParams.get('ides').split(',').map((s) => s.trim()).filter(Boolean) : null;
    sendJson(res, 200, planPluginInstall({ ides }));
    return true;
  },

  "POST /api/plugins/install": async function postPluginsInstall({ req, res, readBoundedJson, sendJson }) {
    const parsed = await readBoundedJson(req);
    if (parsed.confirmed !== undefined && typeof parsed.confirmed !== 'boolean') {
      sendJson(res, 400, { error: 'confirmed must be a strict boolean' });
      return true;
    }
    try {
      sendJson(res, 200, installNativePlugins({
        confirmed: parsed.confirmed === true,
        ides: Array.isArray(parsed.ides) ? parsed.ides : null,
      }));
    } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    return true;
  },
};
