import { randomUUID } from 'node:crypto';
import { assertValidAgentId, assertValidTaskId } from './config.mjs';
import { readBoundedJson } from './dashboard-http.mjs';
import { PROBE_MIN_INTERVAL_MS } from './dashboard-overview-routes.mjs';
import { clearMemberCooldown, getMemberStatuses, isRegisteredAgent, logEvent, parseTaskRow, upsertMemberStatus } from './db.mjs';
import { listWorkspaceProjects } from './doctor.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, reconcileTask } from './executors.mjs';
import { approvalRequiredBody, sendJsonResult, sendJsonResultAsync } from './http-json-result.mjs';
import { buildGlanceState } from './hud.mjs';
import { clampInt, makeError, nowIso, runInTx } from './kernel/util.mjs';
import { wireOps } from './mcp-tool-dispatch.mjs';
import { dispatchWorktreeRework } from './merge-queue.mjs';
import { planDispatch, probeAllMembers, probeMailHub } from './prober.mjs';
import { getAgent, probeCustomAgent } from './registry.mjs';
import { isIndependentHandoff, runSessionClient } from './session-client.mjs';
import { reindexSessionsCass } from './toolkit.mjs';
import { mergeQueueOps, worktreeCommentOps } from './worktree-ops.mjs';

const APEX_ALIASES = new Map([['POST /acp', '/api/v6/acp/rpc'], ['GET /ag-ui', '/api/v6/ag-ui/stream'], ['GET /a2a', '/.well-known/agent-card.json'], ['POST /a2a', '/api/apex/a2a']]);
const A2A_STATES = new Map([
  ['queued', 'SUBMITTED'], ['pending', 'SUBMITTED'], ['dispatching', 'WORKING'], ['dispatched', 'WORKING'], ['running', 'WORKING'],
  ['needs_input', 'INPUT_REQUIRED'], ['needs_approval', 'AUTH_REQUIRED'], ['completed', 'COMPLETED'], ['failed', 'FAILED'], ['rejected', 'REJECTED'], ['cancelled', 'CANCELED'],
]);
const RESOLVABLE_STATES = new Set(['needs_input', 'stalled', 'uncertain', 'failed']);
const requireField = (p, key) => { if (!p[key]) throw new Error(`${key} is required`); return p[key]; };

export function resolveApexRoute(req, url) {
  const alias = APEX_ALIASES.get(`${req.method} ${url.pathname}`);
  if (alias) return alias;
  if (req.method !== 'GET' || url.pathname !== '/api/events') return null;
  const acceptsSse = String(req.headers.accept ?? '').split(',').some((range) => {
    const [type, ...params] = range.trim().toLowerCase().split(';');
    if (type.trim() !== 'text/event-stream') return false;
    const q = params.map((s) => s.trim()).find((s) => s.startsWith('q='));
    return q === undefined || Number(q.slice(2)) > 0;
  });
  return acceptsSse ? '/api/events/stream' : null;
}

export function handleDashboardTaskRead(req, res, url, db, { sendJson, readCommitted }) {
  if (req.method !== 'GET') return false;
  if (url.pathname.startsWith('/api/batches/') && url.pathname.endsWith('/report')) {
    try { sendJson(res, 200, wireOps.buildBatchMarkdownReport(db, decodeURIComponent(url.pathname.slice('/api/batches/'.length, -'/report'.length)))); } catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (!url.pathname.startsWith('/api/tasks/')) return false;
  const safeId = assertValidTaskId(decodeURIComponent(url.pathname.slice('/api/tasks/'.length)), 'task_id');
  const respond = (rawTask, getEvents, reader) => {
    const task = parseTaskRow(rawTask);
    sendJson(res, task ? 200 : 404, task ? { task, events: getEvents(), live_logs: getTaskLogs(safeId, reader) } : { error: 'Task not found' });
  };
  readCommitted(req, res, (r) => {
    const prep = r === db ? (db.__origPrepare || db.prepare.bind(db)) : r.prepare.bind(r);
    respond(prep('SELECT * FROM tasks WHERE task_id = ?').get(safeId), () => prep('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 40').all(safeId), r);
  }, (s) => respond(s.getTask(safeId), () => s.getTaskEvents(safeId, 40), db));
  return true;
}

export function buildDashboardRouteTable(db, readModel, stream, { dispatchDeps, sendJson, readCommitted, getCachedCass }) {
  const { worktreeRoot, memoryDir, backupDir, workspaceRoot, extraRoots, mcpClientSpecs, skillAdapters } = dispatchDeps;
  const getJson = (fn) => (_req, res, url) => sendJson(res, 200, fn(url));
  const postSync = (fn) => async (req, res) => { const p = await readBoundedJson(req); sendJsonResult(res, sendJson, () => fn(p)); };
  const postAsync = (fn, errStatus = 400) => async (req, res) => sendJsonResultAsync(res, sendJson, async () => fn(await readBoundedJson(req)), errStatus);
  const postStatus = (fn, okStatus = 200) => async (req, res) => {
    try { sendJson(res, okStatus, await fn(await readBoundedJson(req))); } catch (err) { sendJson(res, Number(err?.statusCode) || 400, { error: String(err.message || err) }); }
  };
  const wsOpts = { workspaceRoot, extraRoots };
  let lastProbeAt = 0, cachedDiscover = null, cachedDiscoverAt = 0, discoverInFlight = null;

  return new Map(Object.entries({
    ...readModel.routes,
    'GET /api/events/stream': stream.subscribe,
    'GET /api/events': stream.recentEvents,
    'GET /api/apex/health': getJson(() => ({ ok: true, compatibility: 1, schema_version: db.prepare('PRAGMA user_version').get().user_version, persistent: Boolean(db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file) })),
    'POST /api/apex/a2a': async (req, res) => {
      const reply = (id, payload) => sendJson(res, 200, { jsonrpc: '2.0', id, ...payload });
      const err = (id, code, message) => reply(id, { error: { code, message } });
      const input = await readBoundedJson(req);
      if (input?.jsonrpc !== '2.0' || typeof input?.method !== 'string' || (input.id !== null && typeof input.id !== 'string' && typeof input.id !== 'number')) return err(null, -32600, 'Invalid Request');
      if (input.method !== 'GetTask' && input.method !== 'tasks/get') return err(input.id, -32601, 'Method not found');
      let taskId;
      try { if (typeof input.params?.id !== 'string') throw new TypeError('Expected task identifier'); taskId = assertValidTaskId(input.params.id); } catch { return err(input.id, -32602, 'Invalid task identifier'); }
      const respond = (row) => (!row ? err(input.id, -32001, 'Task not found') : reply(input.id, { result: { id: row.task_id, contextId: row.batch_id || row.task_id, status: { state: `TASK_STATE_${A2A_STATES.get(row.state) ?? 'UNSPECIFIED'}`, timestamp: row.updated_at } } }));
      readCommitted(req, res, (r) => respond(r.prepare('SELECT task_id, batch_id, state, updated_at FROM tasks WHERE task_id = ?').get(taskId)), (s) => respond(s.getTask(taskId)));
    },
    'GET /api/tasks/logs': (req, res, url) => {
      const rawId = url.searchParams.get('task_id') || '';
      let safeId;
      try { safeId = assertValidTaskId(requireField({ task_id: rawId }, 'task_id'), 'task_id'); } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); return; }
      const respond = (r) => sendJson(res, 200, getTaskLogs(safeId, r));
      readCommitted(req, res, respond, () => respond(db));
    },
    'POST /api/tasks/cancel': postAsync((p) => cancelTask(db, requireField(p, 'task_id'), { reason: p.reason || 'Cancelled from workbench', force: Boolean(p.force) }, dispatchDeps)),
    'POST /api/tasks/resolve': postStatus((p) => {
      const taskId = assertValidTaskId(requireField({ task_id: String(p.task_id || '').trim() }, 'task_id'));
      const resolution = String(p.resolution || 'completed').trim().toLowerCase();
      if (!['completed', 'cancelled', 'acknowledged'].includes(resolution)) throw new Error('resolution must be completed, cancelled, or acknowledged');
      const ts = nowIso(), note = String(p.note || 'Resolved by operator from workbench').slice(0, 400);
      runInTx(db, () => {
        const cur = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
        if (!cur) throw makeError('NOT_FOUND', `Task not found: ${taskId}`, { statusCode: 404 });
        if (cur.channel?.startsWith('cli-session/')) throw makeError('CONFLICT', 'Inspect or reconcile the original CLI request before resolving this turn', { statusCode: 409 });
        if (!RESOLVABLE_STATES.has(cur.state)) throw makeError('CONFLICT', `Task ${taskId} in state ${cur.state} cannot be resolved`, { statusCode: 409 });
        if (resolution === 'completed' && cur.state !== 'needs_input') throw makeError('CONFLICT', `Only needs_input tasks can be marked completed via resolve; use acknowledged or cancelled for ${cur.state}`, { statusCode: 409 });
        const next = resolution === 'completed' ? 'completed' : 'cancelled';
        const setClause = next === 'completed' ? "result_text = COALESCE(NULLIF(TRIM(result_text), ''), ?), error_message = NULL" : 'error_message = ?';
        if (Number(db.prepare(`UPDATE tasks SET state = ?, ${setClause}, error_code = NULL, updated_at = ?, completed_at = COALESCE(completed_at, ?) WHERE task_id = ? AND state = ?`).run(next, note, ts, ts, taskId, cur.state)?.changes || 0) !== 1) {
          throw makeError('CONFLICT', 'Task state changed concurrently', { statusCode: 409 });
        }
        if (!logEvent(db, { eventType: 'task.resolved_by_operator', actor: 'operator', taskId, payload: { task_id: taskId, previous_state: cur.state, resolution, state: next, note } })) {
          throw makeError('AUDIT_ERROR', 'Failed to persist resolution audit event', { statusCode: 500 });
        }
      });
      return { ok: true, task: parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId)), glance: buildGlanceState(db) };
    }),
    'POST /api/tasks/dispatch': async (req, res) => {
      const p = await readBoundedJson(req);
      let createdWt = null, hadWorktree = false;
      try {
        if (isIndependentHandoff(p)) { sendJson(res, 200, { handoff: await runSessionClient(db, { ...p, action: 'handoff', provider: p.member }, 'dispatch') }); return; }
        const isAsync = p.async === true, role = p.role || 'researcher';
        let { member, task_id: taskId = null, project_dir: projectDir, worktree_path: worktreePath = null, branch_name: branchName = null } = p;
        if (p.worktree === true) {
          if (!projectDir) throw new Error('project_dir is required when worktree=true');
          if (!member || member === 'auto') {
            const plan = planDispatch(db, { role, prompt: p.prompt, title: p.title, requireBackgroundAuto: true });
            if (!plan.recommended) throw new Error(`Auto-routing found no online background agent for worktree role="${role}"`);
            member = plan.recommended.member;
          }
          taskId ||= `wt_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
          hadWorktree = Boolean(db.prepare("SELECT task_id FROM worktrees WHERE task_id = ? AND state = 'active'").get(taskId));
          createdWt = wireOps.createWorktree(db, { repoDir: projectDir, taskId, member, baseRef: p.base_ref || null, worktreeRoot: dispatchDeps.worktreeRoot, workspaceRoot: dispatchDeps.workspaceRoot });
          ({ repo_dir: projectDir, worktree_path: worktreePath, branch_name: branchName } = createdWt);
        }
        const task = await dispatchBackgroundTask(db, {
          taskId, member, role, projectDir, title: p.title, prompt: p.prompt, batchId: p.batch_id || null, worktreePath, branchName,
          autoFallback: Boolean(p.auto_fallback), injectGuardrails: p.inject_guardrails !== false, injectGraphContext: Boolean(p.inject_graph_context),
          approvalId: p.approval_id || null, intentId: p.intent_id || null, missionId: p.mission_id || null, asyncRun: isAsync, waitSec: 0,
        }, dispatchDeps);
        sendJson(res, isAsync ? 202 : 200, { task, ...(createdWt ? { worktree: createdWt } : {}) });
      } catch (err) {
        if (createdWt && !hadWorktree && err?.code !== 'APPROVAL_REQUIRED') try { wireOps.cleanupWorktree(db, { task_id: createdWt.task_id, force: true, delete_branch: true }); } catch { /* ignore */ }
        if (err?.code === 'APPROVAL_REQUIRED') sendJson(res, 202, approvalRequiredBody(err));
        else sendJson(res, err?.code === 'BATCH_BUDGET_EXCEEDED' ? 409 : 400, { error: String(err.message || err), code: err.code || undefined, ...(err?.budget ? { budget: err.budget } : {}) });
      }
    },
    'POST /api/tasks/poll': postAsync(async (p) => ({ task: await pollBackgroundTask(db, requireField(p, 'task_id'), { waitSec: clampInt(p.wait_sec, 0, 15, 0) }, dispatchDeps) })),
    'POST /api/playbooks/run': postAsync((p) => wireOps.runPlaybook(db, p, dispatchDeps)),
    'POST /api/workflows/run': postAsync((p) => wireOps.runWorkflow(db, p, dispatchDeps, { defName: 'ui-dag', waitSec: clampInt(p.wait_sec, 0, 30, 0) })),
    'POST /api/workflows/resume': postAsync((p) => { requireField(p, 'batch_id'); return wireOps.resumeWorkflow(db, p, dispatchDeps, clampInt(p.wait_sec, 0, 30, 0)); }),
    'POST /api/tasks/reconcile': postAsync((p) => {
      requireField(p, 'task_id');
      if (!['rerouted', 'failed', 'uncertain', 'stalled'].includes(p.state)) throw new Error('UI reconcile supports state in [rerouted, failed, uncertain, stalled]');
      return { task: reconcileTask(db, { taskId: p.task_id, state: p.state, note: p.note || 'Updated from dashboard' }) };
    }),
    'GET /api/agents/discover': async (_req, res, url) => {
      if (url.searchParams.get('force') !== '1' && cachedDiscover && (Date.now() - cachedDiscoverAt) < 30000) { sendJson(res, 200, { ...cachedDiscover, cached: true }); return; }
      discoverInFlight ||= wireOps.discoverLocalAgents(db, dispatchDeps).then((d) => { cachedDiscover = d; cachedDiscoverAt = Date.now(); return d; }).finally(() => { discoverInFlight = null; });
      sendJson(res, 200, await discoverInFlight);
    },
    'POST /api/agents/test': postStatus(async (p) => {
      const ag = getAgent(db, p.agent_id);
      if (!ag) throw makeError('NOT_FOUND', 'Agent not found', { statusCode: 404 });
      const resProbe = await probeCustomAgent(ag);
      if (resProbe) upsertMemberStatus(db, resProbe);
      return { result: resProbe };
    }),
    'POST /api/agents/register': postSync((p) => ({ agent: wireOps.registerAgent(db, p) })),
    'POST /api/agents/remove': postSync((p) => wireOps.removeAgent(db, p.agent_id)),
    'POST /api/probe': async (req, res) => {
      await readBoundedJson(req);
      const now = Date.now();
      if (now - lastProbeAt < PROBE_MIN_INTERVAL_MS) { sendJson(res, 200, { throttled: true, retry_after_s: Math.ceil((PROBE_MIN_INTERVAL_MS - (now - lastProbeAt)) / 1000), members: getMemberStatuses(db), mail_hub: await probeMailHub() }); return; }
      lastProbeAt = now;
      sendJson(res, 200, await probeAllMembers(db));
    },
    'POST /api/cooldown/clear': postStatus((p) => {
      try { assertValidAgentId(p.member); } catch { throw new Error('Invalid member id'); }
      if (!isRegisteredAgent(db, p.member)) throw new Error(`Unknown agent: ${p.member}`);
      return clearMemberCooldown(db, p.member);
    }),
    'GET /api/system/self-check': getJson(() => wireOps.diagnoseSystem(db, { worktreeDir: worktreeRoot })),
    'POST /api/system/self-heal': postSync((p) => wireOps.selfHeal(db, p, { worktreeDir: worktreeRoot, memoryDir })),
    'GET /api/lessons': getJson((url) => ({ lessons: wireOps.listIncidentLessons(db, { member: url.searchParams.get('member') || null, activeOnly: url.searchParams.get('active') === '1' }) })),
    'POST /api/lessons/save': postSync((p) => ({ lesson: wireOps.saveLesson(db, p) })),
    'POST /api/lessons/toggle': postSync((p) => ({ lesson: wireOps.toggleIncidentLesson(db, p.id, Boolean(p.active)) })),
    'POST /api/system/backup': postAsync(() => wireOps.createHotBackup(db, backupDir ? { backupDir } : {}), 500),
    'GET /api/workspaces': getJson(() => ({ projects: listWorkspaceProjects(workspaceRoot) })),
    'GET /api/recipes': getJson(() => ({ recipes: wireOps.listRecipes(db) })),
    'POST /api/recipes/save': postSync((p) => ({ recipe: wireOps.saveRecipe(db, p) })),
    'POST /api/recipes/delete': postSync((p) => wireOps.deleteRecipe(db, p.recipe_id)),
    'GET /api/memory': getJson((url) => {
      const q = url.searchParams.get('q') || '';
      const a = { query: q, project: url.searchParams.get('project') || null, include_superseded: url.searchParams.get('include_superseded') === 'true', min_trust_tier: url.searchParams.get('min_trust_tier') || null };
      return { query: q, results: q ? wireOps.searchMemory(db, a) : wireOps.listMemory(db, a, 20) };
    }),
    'GET /api/memory/note': (_req, res, url) => {
      const project = url.searchParams.get('project') || '', slug = url.searchParams.get('slug') || '';
      if (!project || !slug) { sendJson(res, 400, { error: 'project and slug are required' }); return; }
      const note = db.prepare('SELECT * FROM memory_notes WHERE project = ? AND slug = ?').get(project, slug);
      sendJson(res, note ? 200 : 404, note ? { note } : { error: 'Note not found' });
    },
    'POST /api/memory/write': postSync((p) => ({ note: wireOps.writeMemory(db, p, { author: p.author || 'cockpit', memoryDir }) })),
    'POST /api/toolkit/ast': postAsync((p) => wireOps.astSearch(p, { maxMatches: 60, ...wsOpts })),
    'POST /api/toolkit/pack': postAsync((p) => wireOps.repoPack(p, { compress: true, maxChars: 48000, ...wsOpts })),
    'POST /api/toolkit/doc2md': postAsync((p) => wireOps.doc2md(p, { maxChars: 32000, ...wsOpts })),
    'POST /api/toolkit/beads': postAsync((p) => wireOps.beads(p, wsOpts)),
    'GET /api/sessions': async (_req, res, url) => {
      const q = url.searchParams.get('q') || '';
      sendJson(res, q.trim() ? 200 : 400, q.trim() ? await wireOps.searchSessionsCass({ query: q, limit: 8 }) : { ok: false, error: 'q is required' });
    },
    'POST /api/sessions/reindex': postAsync(async () => { const data = await reindexSessionsCass({ full: false }); await getCachedCass(true); return data; }),
    'GET /api/mcp-hub': getJson(() => wireOps.buildMcpHubSnapshot(db, { clientSpecs: mcpClientSpecs })),
    'POST /api/mcp-hub/register': postSync((p) => ({ server: wireOps.registerMcpServer(db, p, { source: 'registered' }) })),
    'POST /api/mcp-hub/remove': postSync((p) => wireOps.removeMcpServer(db, p.id || p.server_id)),
    'POST /api/mcp-hub/import': postSync((p) => wireOps.importDiscoveredMcpServers(db, { clientId: p.client_id || null, clientSpecs: mcpClientSpecs })),
    'POST /api/mcp-hub/probe': postAsync((p) => wireOps.probeMcpServer(db, p.id || p.server_id, { clientSpecs: mcpClientSpecs, timeoutMs: clampInt(p.timeout_ms, 2000, 20000, 8000) })),
    'GET /api/mcp-hub/snippet': getJson((url) => wireOps.generateClientSnippet(db, {
      clientId: url.searchParams.get('client_id') || 'antigravity',
      serverIds: url.searchParams.get('server_ids')?.split(',').map((s) => s.trim()).filter(Boolean) || null, clientSpecs: mcpClientSpecs,
    })),
    'POST /api/mcp-hub/sync': postSync((p) => wireOps.mcpSync(db, p, mcpClientSpecs)),
    'GET /api/mcp-hub/tools': getJson((url) => wireOps.findMcpTools(db, { query: url.searchParams.get('q') || '', serverId: url.searchParams.get('server_id') || null, searchIn: url.searchParams.get('search_in') || 'both', limit: Number(url.searchParams.get('limit')) || 40 })),
    'POST /api/mcp-hub/call': postAsync((p) => wireOps.mcpCall(db, p, mcpClientSpecs)),
    'GET /api/skills-hub': getJson((url) => wireOps.buildSkillsRulesSnapshot({ projectDir: url.searchParams.get('project_dir') || workspaceRoot, skillAdapters, workspaceRoot })),
    'GET /api/skills/guides': getJson((url) => wireOps.recommendSkillsAndGuides({ query: url.searchParams.get('q') || '', limit: clampInt(url.searchParams.get('limit'), 1, 20, 8) })),
    'POST /api/skills-hub/sync-skill': postSync((p) => wireOps.syncSkill(db, p, skillAdapters)),
    'POST /api/skills-hub/sync-rule': postSync((p) => wireOps.syncRule(db, p, workspaceRoot)),
    'GET /api/worktrees/comments': (_req, res, url) => sendJsonResult(res, sendJson, () => worktreeCommentOps.list(db, url.searchParams.get('task_id'))),
    ...Object.fromEntries(['add', 'resolve'].map((op) => [`POST /api/worktrees/comments/${op}`, postSync((p) => worktreeCommentOps[op](db, p))])),
    'POST /api/worktrees/rework': postStatus((p) => dispatchWorktreeRework(db, { taskId: p.task_id, member: p.member || null, extraNote: p.extra_note || '', asyncRun: p.async !== false }, dispatchDeps), 202),
    'GET /api/merge-queue': getJson(() => mergeQueueOps.list(db)),
    ...Object.fromEntries(['enqueue', 'remove', 'validate', 'process'].map((op) => [`POST /api/merge-queue/${op}`, postSync((p) => mergeQueueOps[op](db, p))])),
    'POST /api/worktrees/review': postSync((p) => wireOps.reviewWorktree(db, p, 16000)),
    'POST /api/worktrees/verify': postAsync((p) => wireOps.verifyWorktree(db, p)),
    'POST /api/worktrees/merge': async (req, res) => {
      const p = await readBoundedJson(req);
      try {
        sendJson(res, 200, await wireOps.withMailRelease(db, p.task_id, () => wireOps.mergeWorktree(db, { taskId: p.task_id, confirmed: p.confirmed === true, cleanup: p.cleanup !== false, requireVerified: Boolean(p.require_verified), approvalId: p.approval_id || null })));
      } catch (err) {
        if (err?.code === 'APPROVAL_REQUIRED') sendJson(res, 202, approvalRequiredBody(err));
        else sendJson(res, 400, { error: String(err.message || err), code: err.code || undefined });
      }
    },
    'POST /api/worktrees/cleanup': postAsync((p) => wireOps.withMailRelease(db, p.task_id, () => wireOps.cleanupWorktree(db, p))),
  }));
}
