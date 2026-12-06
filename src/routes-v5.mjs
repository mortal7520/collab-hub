/**
 * CollabHub v5 — Spatial Topology, Decoupled Diff, Structured Steps, Causal Fork & Persistent Layout Routes
 */
import { buildV5Topology, computeWorktreePreflightConflicts, forkFromTraceCheckpoint, getUiLayout, saveUiLayout, updateTaskDependencies } from './collab-v5.mjs';
import { assertValidTaskId } from './config.mjs';
import { getBusStreamKey, getDbSnapshotKey } from './db.mjs';
import { getTaskStepStats, listTaskSteps } from './step-parser.mjs';
import { getWorktreeDiffManifest, getWorktreeFileDiff } from './worktree.mjs';

const preflightCache = new Map();
const PREFLIGHT_TTL_MS = 10000;

export async function handleV5Routes(req, res, url, db, dispatchDeps = {}, { sendJson, readBoundedJson, worktreeWatcher = null }) {
  const q = url.searchParams, key = `${req.method} ${url.pathname}`;
  const run = async (fn, okStatus = 200) => {
    try { sendJson(res, okStatus, await fn()); }
    catch (err) {
      const body = { error: String(err?.message || err) };
      if (err?.code) body.code = err.code;
      if (err?.cycle) body.cycle = err.cycle;
      sendJson(res, err?.statusCode || 400, body);
    }
    return true;
  };
  if (key === 'GET /api/v5/topology') return run(() => buildV5Topology(db, { projectDir: q.get('project_dir') || null, batchId: q.get('batch_id') || null }));
  if (key === 'GET /api/v5/worktrees/diff') {
    const taskId = q.get('task_id') || '';
    if (!taskId) { sendJson(res, 400, { error: 'task_id query parameter is required' }); return true; }
    return run(() => getWorktreeDiffManifest(db, { taskId }));
  }
  if (key === 'GET /api/v5/worktrees/file-diff') {
    const taskId = q.get('task_id') || '', filePath = q.get('path') || '';
    if (!taskId || !filePath) { sendJson(res, 400, { error: 'task_id and path query parameters are required' }); return true; }
    return run(() => getWorktreeFileDiff(db, { taskId, filePath, prevPath: q.get('prev_path') || null }));
  }
  if (key === 'GET /api/v5/tasks/steps') {
    const rawId = q.get('task_id') || '';
    if (!rawId) { sendJson(res, 400, { error: 'task_id query parameter is required' }); return true; }
    return run(() => {
      const taskId = assertValidTaskId(rawId, 'task_id'), steps = listTaskSteps(db, { taskId, limit: Number(q.get('limit') || '200') });
      const stats = getTaskStepStats(db, [taskId]).get(taskId) || { total: steps.length, done: steps.filter((s) => s.status !== 'error').length, errors: steps.filter((s) => s.status === 'error').length, latest_kind: steps.at(-1)?.kind || null, latest_summary: steps.at(-1)?.summary || null };
      return { task_id: taskId, steps, stats };
    });
  }
  if (key === 'GET /api/v5/ui-layout') return run(() => getUiLayout(db, q.get('scope') || ''));
  if (key === 'PUT /api/v5/ui-layout') {
    const p = await readBoundedJson(req);
    return run(() => saveUiLayout(db, { scope: p.scope || q.get('scope') || '', layout: p.layout }));
  }
  if (key === 'POST /api/tasks/dependencies') {
    const p = await readBoundedJson(req);
    return run(() => updateTaskDependencies(db, { taskId: p.task_id, dependsOn: p.depends_on }));
  }
  if (key === 'POST /api/v4/trace-replay/fork') {
    const p = await readBoundedJson(req);
    return run(() => forkFromTraceCheckpoint(db, { sourceTaskId: p.source_task_id || p.task_id, fromStep: p.from_step ?? null, overrideMember: p.override_member || null, overridePrompt: p.override_prompt || null, injectSteering: p.inject_steering || null, reuseWorktreeBase: p.reuse_worktree_base !== false, workspaceRoot: dispatchDeps.workspaceRoot, worktreeRoot: dispatchDeps.worktreeRoot }), 201);
  }
  if (key === 'GET /api/v5/worktrees/preflight') {
    return run(() => {
      const projectDir = q.get('project_dir') || null;
      const maxWorktrees = q.get('max_worktrees') ? Number(q.get('max_worktrees')) : 10;
      const maxPairs = q.get('max_pairs') ? Number(q.get('max_pairs')) : 15;
      const cacheKey = `${getBusStreamKey(db) || 'default'}|${getDbSnapshotKey(db)}|${worktreeWatcher?.getDirtyEpoch ? worktreeWatcher.getDirtyEpoch() : 0}|${projectDir || '*'}|${maxWorktrees}|${maxPairs}`;
      const hit = q.get('fresh') === '1' ? null : preflightCache.get(cacheKey);
      if (hit && (Date.now() - hit.at) < PREFLIGHT_TTL_MS) return { ...hit.data, cache_hit: true };
      const data = computeWorktreePreflightConflicts(db, { projectDir, maxWorktrees, maxPairs });
      if (preflightCache.size > 32) preflightCache.clear();
      preflightCache.set(cacheKey, { at: Date.now(), data });
      return data;
    });
  }
  if (key === 'POST /api/v5/worktrees/preflight') {
    const p = await readBoundedJson(req);
    return run(() => { preflightCache.clear(); return computeWorktreePreflightConflicts(db, { projectDir: p.project_dir || null, maxWorktrees: p.max_worktrees ?? 10, maxPairs: p.max_pairs ?? 15 }); });
  }
  if (key === 'GET /api/v5/worktrees/watcher') {
    sendJson(res, 200, worktreeWatcher ? worktreeWatcher.getStatus() : { enabled: false, started: false, watched_count: 0, watched_task_ids: [] });
    return true;
  }
  return false;
}

export default { handleV5Routes };
