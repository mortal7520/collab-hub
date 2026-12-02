/**
 * CollabHub v5 — Spatial Topology, Decoupled Diff, Structured Steps, Causal Fork & Persistent Layout Routes
 */
import {
  buildV5Topology,
  computeWorktreePreflightConflicts,
  forkFromTraceCheckpoint,
  getUiLayout,
  saveUiLayout,
  updateTaskDependencies,
} from './collab-v5.mjs';
import { assertValidTaskId } from './config.mjs';
import { getBusStreamKey, getDbSnapshotKey } from './db.mjs';
import { getTaskStepStats, listTaskSteps } from './step-parser.mjs';
import { getWorktreeDiffManifest, getWorktreeFileDiff } from './worktree.mjs';

const preflightCache = new Map();
const PREFLIGHT_TTL_MS = 10000;

export async function handleV5Routes(req, res, url, db, dispatchDeps = {}, { sendJson, readBoundedJson, worktreeWatcher = null }) {
  if (req.method === 'GET' && url.pathname === '/api/v5/topology') {
    try {
      const projectDir = url.searchParams.get('project_dir') || null;
      const batchId = url.searchParams.get('batch_id') || null;
      sendJson(res, 200, buildV5Topology(db, { projectDir, batchId }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/worktrees/diff') {
    const taskId = url.searchParams.get('task_id') || '';
    if (!taskId) {
      sendJson(res, 400, { error: 'task_id query parameter is required' });
      return true;
    }
    try {
      sendJson(res, 200, getWorktreeDiffManifest(db, { taskId }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/worktrees/file-diff') {
    const taskId = url.searchParams.get('task_id') || '';
    const filePath = url.searchParams.get('path') || '';
    const prevPath = url.searchParams.get('prev_path') || null;
    if (!taskId || !filePath) {
      sendJson(res, 400, { error: 'task_id and path query parameters are required' });
      return true;
    }
    try {
      sendJson(res, 200, getWorktreeFileDiff(db, { taskId, filePath, prevPath }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/tasks/steps') {
    const rawId = url.searchParams.get('task_id') || '';
    const limit = Number(url.searchParams.get('limit') || '200');
    if (!rawId) {
      sendJson(res, 400, { error: 'task_id query parameter is required' });
      return true;
    }
    try {
      const taskId = assertValidTaskId(rawId, 'task_id');
      const steps = listTaskSteps(db, { taskId, limit });
      const stats = getTaskStepStats(db, [taskId]).get(taskId) || {
        total: steps.length,
        done: steps.filter((s) => s.status !== 'error').length,
        errors: steps.filter((s) => s.status === 'error').length,
        latest_kind: steps[steps.length - 1]?.kind || null,
        latest_summary: steps[steps.length - 1]?.summary || null,
      };
      sendJson(res, 200, { task_id: taskId, steps, stats });
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/ui-layout') {
    const scope = url.searchParams.get('scope') || '';
    try {
      sendJson(res, 200, getUiLayout(db, scope));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'PUT' && url.pathname === '/api/v5/ui-layout') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, saveUiLayout(db, {
        scope: parsed.scope || url.searchParams.get('scope') || '',
        layout: parsed.layout,
      }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/tasks/dependencies') {
    const parsed = await readBoundedJson(req);
    try {
      sendJson(res, 200, updateTaskDependencies(db, {
        taskId: parsed.task_id,
        dependsOn: parsed.depends_on,
      }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, {
        error: String(err?.message || err),
        code: err?.code || undefined,
        cycle: err?.cycle || undefined,
      });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/v4/trace-replay/fork') {
    const parsed = await readBoundedJson(req);
    try {
      const result = forkFromTraceCheckpoint(db, {
        sourceTaskId: parsed.source_task_id || parsed.task_id,
        fromStep: parsed.from_step ?? null,
        overrideMember: parsed.override_member || null,
        overridePrompt: parsed.override_prompt || null,
        injectSteering: parsed.inject_steering || null,
        reuseWorktreeBase: parsed.reuse_worktree_base !== false,
        workspaceRoot: dispatchDeps.workspaceRoot,
        worktreeRoot: dispatchDeps.worktreeRoot,
      });
      sendJson(res, 201, result);
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/worktrees/preflight') {
    try {
      const projectDir = url.searchParams.get('project_dir') || null;
      const maxWorktrees = url.searchParams.get('max_worktrees') ? Number(url.searchParams.get('max_worktrees')) : 10;
      const maxPairs = url.searchParams.get('max_pairs') ? Number(url.searchParams.get('max_pairs')) : 15;
      const forceFresh = url.searchParams.get('fresh') === '1';
      const dirtyEpoch = worktreeWatcher?.getDirtyEpoch ? worktreeWatcher.getDirtyEpoch() : 0;
      const cacheKey = `${getBusStreamKey(db) || 'default'}|${getDbSnapshotKey(db)}|${dirtyEpoch}|${projectDir || '*'}|${maxWorktrees}|${maxPairs}`;
      const hit = !forceFresh ? preflightCache.get(cacheKey) : null;
      if (hit && (Date.now() - hit.at) < PREFLIGHT_TTL_MS) {
        sendJson(res, 200, { ...hit.data, cache_hit: true });
        return true;
      }
      const data = computeWorktreePreflightConflicts(db, { projectDir, maxWorktrees, maxPairs });
      if (preflightCache.size > 32) preflightCache.clear();
      preflightCache.set(cacheKey, { at: Date.now(), data });
      sendJson(res, 200, data);
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/v5/worktrees/preflight') {
    const parsed = await readBoundedJson(req);
    try {
      preflightCache.clear();
      sendJson(res, 200, computeWorktreePreflightConflicts(db, {
        projectDir: parsed.project_dir || null,
        maxWorktrees: parsed.max_worktrees ?? 10,
        maxPairs: parsed.max_pairs ?? 15,
      }));
    } catch (err) {
      sendJson(res, err?.statusCode || 400, { error: String(err?.message || err) });
    }
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/v5/worktrees/watcher') {
    sendJson(res, 200, worktreeWatcher ? worktreeWatcher.getStatus() : { enabled: false, started: false, watched_count: 0, watched_task_ids: [] });
    return true;
  }

  return false;
}

export default { handleV5Routes };
