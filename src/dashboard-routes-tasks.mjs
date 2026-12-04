import { randomUUID } from 'node:crypto';
import { assertValidTaskId } from './config.mjs';
import { logEvent, parseTaskRow } from './db.mjs';
import { cancelTask, dispatchBackgroundTask, getTaskLogs, pollBackgroundTask, reconcileTask } from './executors.mjs';
import { buildGlanceState } from './hud.mjs';
import { runPlaybook } from './playbooks.mjs';
import { planDispatch } from './prober.mjs';
import { approvalRequiredBody } from './routes-v3.mjs';
import { buildBatchMarkdownReport, resumeDagWorkflow, runDagWorkflow } from './workflows.mjs';
import { cleanupWorktree, createWorktree } from './worktree.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardTasksRoutes(db, { sendJson, readCommitted, dispatchDeps }) {
  return {
    "GET /api/tasks/logs": function getTasksLogs(req, res, url) {
      const rawId = url.searchParams.get('task_id') || '';
      if (!rawId) { sendJson(res, 400, { error: 'task_id is required' }); return; }
      let safeId;
      try {
        safeId = assertValidTaskId(rawId, 'task_id');
      } catch (err) {
        sendJson(res, 400, { error: String(err.message || err) });
        return;
      }
      const respond = (reader) => sendJson(res, 200, getTaskLogs(safeId, reader));
      readCommitted(req, res, respond, () => respond(db));
    },

    "POST /api/tasks/cancel": async function postTasksCancel(req, res) {
      const parsed = await readBoundedJson(req);
      if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
      try {
        sendJson(res, 200, await cancelTask(db, parsed.task_id, {
          reason: parsed.reason || 'Cancelled from workbench',
          force: Boolean(parsed.force),
        }, dispatchDeps));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/tasks/resolve": async function postTasksResolve(req, res) {
      const parsed = await readBoundedJson(req);
      const taskId = String(parsed.task_id || '').trim();
      if (!taskId) { sendJson(res, 400, { error: 'task_id is required' }); return; }
      try {
        assertValidTaskId(taskId);
        const resolution = String(parsed.resolution || 'completed').trim().toLowerCase();
        if (!['completed', 'cancelled', 'acknowledged'].includes(resolution)) {
          sendJson(res, 400, { error: 'resolution must be completed, cancelled, or acknowledged' });
          return;
        }
        const nowIso = new Date().toISOString();
        const note = String(parsed.note || 'Resolved by operator from workbench').slice(0, 400);
        const RESOLVABLE_STATES = new Set(['needs_input', 'stalled', 'uncertain', 'failed']);
        db.exec('BEGIN IMMEDIATE;');
        let committed = false;
        try {
          const existing = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
          if (!existing) {
            throw Object.assign(new Error(`Task not found: ${taskId}`), { statusCode: 404 });
          }
          if (!RESOLVABLE_STATES.has(existing.state)) {
            throw Object.assign(
              new Error(`Task ${taskId} in state ${existing.state} cannot be resolved`),
              { statusCode: 409 },
            );
          }
          if (resolution === 'completed' && existing.state !== 'needs_input') {
            throw Object.assign(
              new Error(`Only needs_input tasks can be marked completed via resolve; use acknowledged or cancelled for ${existing.state}`),
              { statusCode: 409 },
            );
          }
          const nextState = resolution === 'completed' ? 'completed' : 'cancelled';
          const upd = nextState === 'completed'
            ? db.prepare(`
                UPDATE tasks
                SET state = ?,
                    result_text = COALESCE(NULLIF(TRIM(result_text), ''), ?),
                    error_code = NULL,
                    error_message = NULL,
                    updated_at = ?,
                    completed_at = COALESCE(completed_at, ?)
                WHERE task_id = ? AND state = ?
              `).run(nextState, note, nowIso, nowIso, taskId, existing.state)
            : db.prepare(`
                UPDATE tasks
                SET state = ?,
                    error_code = NULL,
                    error_message = ?,
                    updated_at = ?,
                    completed_at = COALESCE(completed_at, ?)
                WHERE task_id = ? AND state = ?
              `).run(nextState, note, nowIso, nowIso, taskId, existing.state);
          if (Number(upd?.changes || 0) !== 1) {
            throw Object.assign(new Error('Task state changed concurrently'), { statusCode: 409 });
          }
          const eventId = logEvent(db, {
            eventType: 'task.resolved_by_operator',
            actor: 'operator',
            taskId,
            payload: { task_id: taskId, previous_state: existing.state, resolution, state: nextState, note },
          });
          if (!eventId) {
            throw Object.assign(new Error('Failed to persist resolution audit event'), { statusCode: 500 });
          }
          db.exec('COMMIT;');
          committed = true;
        } finally {
          if (!committed) {
            try { db.exec('ROLLBACK;'); } catch {}
          }
        }
        const task = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
        sendJson(res, 200, { ok: true, task, glance: buildGlanceState(db) });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 400, { error: String(err.message || err) });
      }
    },

    "POST /api/tasks/dispatch": async function postTasksDispatch(req, res) {
      const parsed = await readBoundedJson(req);
      let createdWt = null;
      let hadWorktree = false;
      try {
        const isAsync = parsed.async === true;
        const wantsWorktree = parsed.worktree === true;
        const role = parsed.role || 'researcher';
        let effectiveMember = parsed.member;
        let effectiveTaskId = parsed.task_id || null;
        let effectiveProjectDir = parsed.project_dir;
        let worktreePath = parsed.worktree_path || null;
        let branchName = parsed.branch_name || null;

        if (wantsWorktree) {
          if (!effectiveProjectDir) {
            throw new Error('project_dir is required when worktree=true');
          }
          if (!effectiveMember || effectiveMember === 'auto') {
            const plan = planDispatch(db, {
              role,
              prompt: parsed.prompt,
              title: parsed.title,
              requireBackgroundAuto: true,
            });
            if (!plan.recommended) {
              throw new Error(`Auto-routing found no online background agent for worktree role="${role}"`);
            }
            effectiveMember = plan.recommended.member;
          }
          if (!effectiveTaskId) {
            effectiveTaskId = `wt_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
          }
          hadWorktree = Boolean(db.prepare("SELECT task_id FROM worktrees WHERE task_id = ? AND state = 'active'").get(effectiveTaskId));
          createdWt = createWorktree(db, {
            repoDir: effectiveProjectDir,
            taskId: effectiveTaskId,
            member: effectiveMember,
            baseRef: parsed.base_ref || null,
            worktreeRoot: dispatchDeps.worktreeRoot,
            workspaceRoot: dispatchDeps.workspaceRoot,
          });
          effectiveProjectDir = createdWt.repo_dir;
          worktreePath = createdWt.worktree_path;
          branchName = createdWt.branch_name;
        }

        const task = await dispatchBackgroundTask(db, {
          taskId: effectiveTaskId,
          member: effectiveMember,
          role,
          projectDir: effectiveProjectDir,
          title: parsed.title,
          prompt: parsed.prompt,
          batchId: parsed.batch_id || null,
          worktreePath,
          branchName,
          autoFallback: Boolean(parsed.auto_fallback),
          injectGuardrails: parsed.inject_guardrails !== false,
          injectGraphContext: Boolean(parsed.inject_graph_context),
          approvalId: parsed.approval_id || null,
          intentId: parsed.intent_id || null,
          missionId: parsed.mission_id || null,
          asyncRun: isAsync,
          waitSec: 0,
        }, dispatchDeps);
        sendJson(res, isAsync ? 202 : 200, { task, ...(createdWt ? { worktree: createdWt } : {}) });
      } catch (err) {
        if (createdWt && !hadWorktree && err?.code !== 'APPROVAL_REQUIRED') {
          try { cleanupWorktree(db, { taskId: createdWt.task_id, force: true, deleteBranch: true }); } catch {}
        }
        if (err?.code === 'APPROVAL_REQUIRED') {
          sendJson(res, 202, approvalRequiredBody(err));
        } else {
          const status = err?.code === 'BATCH_BUDGET_EXCEEDED' ? 409 : 400;
          sendJson(res, status, {
            error: String(err.message || err),
            code: err.code || undefined,
            ...(err?.budget ? { budget: err.budget } : {}),
          });
        }
      }
    },

    "POST /api/tasks/poll": async function postTasksPoll(req, res) {
      const parsed = await readBoundedJson(req);
      if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
      try {
        const waitSec = Math.max(0, Math.min(15, Number(parsed.wait_sec) || 0));
        const task = await pollBackgroundTask(db, parsed.task_id, { waitSec }, dispatchDeps);
        sendJson(res, 200, { task });
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/playbooks/run": async function postPlaybooksRun(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const result = await runPlaybook(db, {
          playbook: parsed.playbook, projectDir: parsed.project_dir, goal: parsed.goal || '',
          members: parsed.members || null, include: parsed.include || null,
          astPattern: parsed.ast_pattern || null, astLang: parsed.ast_lang || null,
          docPath: parsed.doc_path || null, sessionQuery: parsed.session_query || null,
        }, dispatchDeps);
        sendJson(res, 200, result);
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/workflows/run": async function postWorkflowsRun(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        const result = await runDagWorkflow(db, {
          name: parsed.name || 'ui-dag',
          batchId: parsed.batch_id || null,
          projectDir: parsed.project_dir,
          steps: parsed.steps || [],
          waitSec: Math.max(0, Math.min(30, Number(parsed.wait_sec) || 0)),
          saveReportToMemory: parsed.save_report_to_memory !== false,
        }, dispatchDeps);
        sendJson(res, 200, result);
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/workflows/resume": async function postWorkflowsResume(req, res) {
      const parsed = await readBoundedJson(req);
      if (!parsed.batch_id) { sendJson(res, 400, { error: 'batch_id is required' }); return; }
      try {
        const result = await resumeDagWorkflow(db, {
          batchId: parsed.batch_id,
          waitSec: Math.max(0, Math.min(30, Number(parsed.wait_sec) || 0)),
          saveReportToMemory: parsed.save_report_to_memory !== false,
        }, dispatchDeps);
        sendJson(res, 200, result);
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },

    "POST /api/tasks/reconcile": async function postTasksReconcile(req, res) {
      const parsed = await readBoundedJson(req);
      if (!parsed.task_id) { sendJson(res, 400, { error: 'task_id is required' }); return; }
      if (!['rerouted', 'failed', 'uncertain', 'stalled'].includes(parsed.state)) {
        sendJson(res, 400, { error: 'UI reconcile supports state in [rerouted, failed, uncertain, stalled]' });
        return;
      }
      try {
        sendJson(res, 200, { task: reconcileTask(db, { taskId: parsed.task_id, state: parsed.state, note: parsed.note || 'Updated from dashboard' }) });
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },
  };
}

export function handleDashboardTaskRead(req, res, url, db, { sendJson, readCommitted }) {
  if (req.method !== 'GET') return false;
  if (req.method === 'GET' && url.pathname.startsWith('/api/batches/') && url.pathname.endsWith('/report')) {
    const rawBatch = decodeURIComponent(url.pathname.slice('/api/batches/'.length, -'/report'.length));
    try { sendJson(res, 200, buildBatchMarkdownReport(db, rawBatch)); }
    catch (err) { sendJson(res, 404, { error: String(err.message || err) }); }
    return true;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/tasks/')) {
    const rawId = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
    const safeId = assertValidTaskId(rawId, 'task_id');
    const respond = (rawTask, getEvents, reader) => {
      const task = parseTaskRow(rawTask);
      if (!task) { sendJson(res, 404, { error: 'Task not found' }); return; }
      sendJson(res, 200, { task, events: getEvents(), live_logs: getTaskLogs(safeId, reader) });
    };
    readCommitted(req, res, (reader) => {
      const prep = reader === db ? (db.__origPrepare || db.prepare.bind(db)) : reader.prepare.bind(reader);
      const row = prep('SELECT * FROM tasks WHERE task_id = ?').get(safeId);
      respond(row, () => prep('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT 40').all(safeId), reader);
    }, (snapshot) => respond(snapshot.getTask(safeId), () => snapshot.getTaskEvents(safeId, 40), db));
    return true;
  }
  return false;
}
