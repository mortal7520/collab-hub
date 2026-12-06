import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertValidTaskId, resolveProjectDir } from './config.mjs';
import { logEvent, parseTaskRow } from './db.mjs';
import { dispatchBackgroundTask, pollBatchTasks, sha256Hex } from './executors.mjs';
import { clampInt, nowIso, safeJsonParse } from './kernel/util.mjs';
import { writeMemoryNote } from './memory.mjs';
import { sanitizeLessonText, saveIncidentLesson } from './self-improve.mjs';
import { deferQuotaWorkflowStep } from './workflow-quota-resume.mjs';
import { buildWorkflowDispatch, computeWorkflowPlanDigest } from './workflow-step.mjs';

const NON_REPAIRABLE_CODES = /429|QUOTA|RATE_LIMIT|TIMEOUT|UNCERTAIN|NOT_AUTHORIZED|LEASE_CONFLICT|CANCELLED/i;
const MAX_REPAIRS_PER_BATCH = 4;
const TERMINAL_STATES = new Set(['completed', 'failed', 'rerouted', 'cancelled']);

const getBatchTasks = (db, batchId) => db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC').all(batchId).map(parseTaskRow);

function normalizeAutoRepair(raw) {
  if (!raw) return { enabled: false, max_repairs: 0 };
  if (raw === true) return { enabled: true, max_repairs: 1 };
  if (typeof raw === 'object') {
    const enabled = Boolean(raw.enabled ?? (Number(raw.max_repairs) > 0));
    return { enabled, max_repairs: enabled ? clampInt(raw.max_repairs || 1, 1, 2, 1) : 0 };
  }
  return { enabled: false, max_repairs: 0 };
}

const isRepairEligible = (task) => Boolean(task && task.state === 'failed'
  && !NON_REPAIRABLE_CODES.test(String(task.error_code || ''))
  && !NON_REPAIRABLE_CODES.test(String(task.error_message || '').slice(0, 200)));

function buildStructuredRepairPrompt(originalPrompt, failedTask, attemptNo) {
  const code = sanitizeLessonText(failedTask.error_code || 'EXECUTION_FAILED', 64);
  const exitMatch = /_EXIT_(\d+)$/.exec(code);
  const exitCode = exitMatch ? Number(exitMatch[1]) : (failedTask.evidence?.exitCode ?? null);
  const diag = { failure_class: 'confirmed_execution_failure', previous_task_id: failedTask.task_id, attempt: attemptNo, error_code: code, ...(exitCode !== null ? { exit_code: exitCode } : {}) };
  return `${originalPrompt}\n\n[CLOSED-LOOP REPAIR DIAGNOSTIC (allowlisted metadata only)]\n`
    + `${JSON.stringify(diag, null, 2).slice(0, 1800)}\n[/CLOSED-LOOP REPAIR DIAGNOSTIC]\n`
    + 'Inspect workspace/test status, fix the root cause of the confirmed failure above, and verify cleanly.';
}

function canonicalPlanProjectDir(projectDir, deps = {}) {
  try { return resolveProjectDir(projectDir, { requireSubdir: false, workspaceRoot: deps.workspaceRoot, extraRoots: deps.extraRoots }).windows; }
  catch { /* fallback */ return path.resolve(String(projectDir || '')).replace(/[\\/]+$/, ''); }
}

function maybeSaveWorkflowReport(db, { saveReportToMemory, allCompleted, tasks, batchId, projectDir, title, tags, memoryDir }) {
  if (!saveReportToMemory || !allCompleted || !tasks.length) return null;
  const projSlug = String(projectDir || 'workspace').split(/[\\/]/).filter(Boolean).pop() || 'workspace';
  return writeMemoryNote(db, { project: projSlug, slug: `workflow-${batchId}`, title, tags, author: 'collab-hub', content: buildBatchMarkdownReport(db, batchId).markdown, memoryDir });
}

const mapTaskSummary = (t, includeParent = false) => ({
  task_id: t.task_id, ...(includeParent ? { parent_task_id: t.parent_task_id } : {}),
  member: t.member, role: t.role, state: t.state, external_id: t.external_id,
  result_preview: t.result_text ? t.result_text.slice(0, 300) : null, error_code: t.error_code,
});

function validateDagTopology(normalized) {
  const byStepId = new Map(normalized.map((s) => [s.stepId, s]));
  const indeg = new Map(normalized.map((s) => [s.stepId, 0]));
  const adj = new Map(normalized.map((s) => [s.stepId, []]));
  for (const s of normalized) {
    for (const dep of s.dependsOnSteps) {
      if (!byStepId.has(dep)) throw new Error(`Step "${s.stepId}" depends on unknown step "${dep}"`);
      indeg.set(s.stepId, indeg.get(s.stepId) + 1);
      adj.get(dep).push(s.stepId);
    }
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    visited += 1;
    for (const nxt of adj.get(queue.shift())) {
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  if (visited !== normalized.length) throw new Error('Workflow steps contain a dependency cycle');
  return byStepId;
}

function ensureImmutablePlan(db, { safeBatchId, name, canonicalProjectDir, planSteps, deps }) {
  const planDigest = computeWorkflowPlanDigest(canonicalProjectDir, planSteps);
  const existing = db.prepare('SELECT project_dir, plan_json, plan_sha256 FROM workflow_plans WHERE batch_id = ?').get(safeBatchId);
  if (existing) {
    let existingDigest = existing.plan_sha256;
    if (!existingDigest && existing.plan_json) {
      const parsedOld = safeJsonParse(existing.plan_json, null);
      if (parsedOld) {
        existingDigest = computeWorkflowPlanDigest(canonicalPlanProjectDir(parsedOld.project_dir || existing.project_dir, deps), parsedOld.steps || []);
        db.prepare('UPDATE workflow_plans SET plan_sha256 = ? WHERE batch_id = ? AND plan_sha256 IS NULL').run(existingDigest, safeBatchId);
      }
    }
    if (!existingDigest || existingDigest !== planDigest) {
      throw new Error(`Workflow batch_id "${safeBatchId}" already exists with a different immutable plan digest; choose a new batch_id.`);
    }
    return { effectiveProjectDir: existing.project_dir || canonicalProjectDir, planDigest };
  }
  db.prepare('INSERT INTO workflow_plans (batch_id, name, project_dir, plan_json, plan_sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(safeBatchId, name, canonicalProjectDir, JSON.stringify({ batch_id: safeBatchId, name, project_dir: canonicalProjectDir, steps: planSteps }), planDigest, nowIso());
  return { effectiveProjectDir: canonicalProjectDir, planDigest };
}

export async function runDagWorkflow(db, { name = 'custom-dag', batchId = null, projectDir, steps = [], waitSec = 15, saveReportToMemory = true }, deps = {}) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('Workflow requires a non-empty steps array');
  if (steps.length > 16) throw new Error('Workflow supports at most 16 steps per run');

  const safeBatchId = batchId ? assertValidTaskId(batchId, 'batch_id') : `wf_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;
  const seenStepIds = new Set(), seenTaskIds = new Set();
  const normalized = steps.map((s, idx) => {
    const safeStepId = assertValidTaskId(s.id || `step_${idx + 1}`, 'step.id');
    if (seenStepIds.has(safeStepId)) throw new Error(`Duplicate step id: ${safeStepId}`);
    seenStepIds.add(safeStepId);
    const fullTaskId = `${safeBatchId}_${safeStepId}`;
    if (fullTaskId.length > 60) throw new Error(`Combined batch_id + step.id "${fullTaskId}" exceeds 60-character task_id limit; shorten batch_id or step.id`);
    const taskId = assertValidTaskId(fullTaskId, 'task_id');
    if (seenTaskIds.has(taskId)) throw new Error(`Duplicate generated task_id: ${taskId}`);
    seenTaskIds.add(taskId);
    return {
      stepId: safeStepId, taskId, member: s.member, role: s.role || 'researcher', title: s.title || `[${name}] ${safeStepId}`,
      prompt: s.prompt, dependsOnSteps: Array.isArray(s.depends_on) ? s.depends_on : [],
      autoInjectContext: s.auto_inject_context !== false, reservePaths: Array.isArray(s.reserve_paths) ? s.reserve_paths : [],
      worktreePath: s.worktree_path || null, branchName: s.branch_name || null,
      injectGuardrails: s.inject_guardrails !== false, autoRepair: normalizeAutoRepair(s.auto_repair),
    };
  });

  const byStepId = validateDagTopology(normalized);
  const planSteps = normalized.map((s) => ({
    stepId: s.stepId, taskId: s.taskId, member: s.member, role: s.role, title: s.title, prompt: s.prompt,
    dependsOnTaskIds: s.dependsOnSteps.map((d) => byStepId.get(d).taskId),
    autoInjectContext: s.autoInjectContext, reservePaths: s.reservePaths, worktreePath: s.worktreePath, branchName: s.branchName,
    ...(s.injectGuardrails === false ? { injectGuardrails: false } : {}),
    ...(s.autoRepair?.enabled ? { autoRepair: s.autoRepair } : {}),
  }));

  const { effectiveProjectDir, planDigest } = ensureImmutablePlan(db, { safeBatchId, name, canonicalProjectDir: canonicalPlanProjectDir(projectDir, deps), planSteps, deps });
  logEvent(db, { taskId: null, eventType: 'workflow.plan', actor: 'collab-hub', payload: { batch_id: safeBatchId, name, project_dir: effectiveProjectDir, step_count: planSteps.length, plan_sha256: planDigest } });

  const dispatchedIds = new Set(), stepResults = new Map(), quotaPending = new Map(), lastFailFp = new Map();
  const completedDeps = (s) => s.dependsOnSteps.map((id) => stepResults.get(id)?.task_id || byStepId.get(id).taskId);
  const repairHistory = [], errors = [];
  const clampedWait = clampInt(waitSec, 0, 45, 0);

  for (let wave = 0; wave < normalized.length + 4; wave++) {
    const ready = normalized.filter((s) => !dispatchedIds.has(s.stepId) && s.dependsOnSteps.every((d) => stepResults.get(d)?.state === 'completed'));
    if (ready.length > 0) {
      const settled = await Promise.allSettled(ready.map((s) => {
        dispatchedIds.add(s.stepId);
        return dispatchBackgroundTask(db, buildWorkflowDispatch(s, { taskId: s.taskId, batchId: safeBatchId, projectDir: effectiveProjectDir, dependsOn: completedDeps(s) }), deps);
      }));
      settled.forEach((res, i) => {
        const s = ready[i];
        if (res.status === 'fulfilled') { stepResults.set(s.stepId, res.value); return; }
        const pending = deferQuotaWorkflowStep(db, { error: res.reason, taskId: s.taskId, batchId: safeBatchId, dependsOn: completedDeps(s) });
        if (pending) { quotaPending.set(s.stepId, pending.retry_at); return; }
        const msg = String(res.reason?.message || res.reason);
        errors.push({ step: s.stepId, member: s.member, error: msg });
        const persisted = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(s.taskId));
        stepResults.set(s.stepId, persisted || { task_id: s.taskId, state: 'failed', error_code: 'DISPATCH_REJECTED', _non_repairable: true, error_message: msg });
      });
    }

    if ([...stepResults.values()].some((r) => r && !TERMINAL_STATES.has(r.state)) && clampedWait > 0) {
      for (const t of (await pollBatchTasks(db, { batchId: safeBatchId, waitSec: clampedWait }, deps)).tasks) {
        const match = normalized.find((s) => stepResults.get(s.stepId)?.task_id === t.task_id || s.taskId === t.task_id);
        if (match) stepResults.set(match.stepId, t);
      }
    }

    let triggeredRepair = false;
    for (const s of normalized) {
      const cur = s.autoRepair?.enabled ? stepResults.get(s.stepId) : null;
      if (!cur || cur._non_repairable || !isRepairEligible(cur)) continue;
      const batchRepairs = Number(db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE batch_id = ? AND task_id GLOB '*_r[0-9]*'").get(safeBatchId)?.c || 0);
      const stepRepairs = Number(db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE batch_id = ? AND task_id GLOB ?').get(safeBatchId, `${s.taskId}_r[0-9]*`)?.c || 0);
      if (stepRepairs >= s.autoRepair.max_repairs || batchRepairs >= MAX_REPAIRS_PER_BATCH) continue;
      const persisted = parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(cur.task_id));
      if (!persisted || !isRepairEligible(persisted)) continue;
      const fp = sha256Hex(`${persisted.error_code || ''}|${sanitizeLessonText(persisted.error_message || '', 240)}`);
      if (lastFailFp.get(s.stepId) === fp) continue;
      lastFailFp.set(s.stepId, fp);
      const attemptNo = stepRepairs + 2;
      const retryTaskId = `${s.taskId}_r${attemptNo}`;
      if (retryTaskId.length > 64) continue;
      triggeredRepair = true;
      try {
        const repaired = await dispatchBackgroundTask(db, buildWorkflowDispatch(s, {
          taskId: retryTaskId, batchId: safeBatchId, parentTaskId: persisted.task_id, dependsOn: completedDeps(s),
          projectDir: effectiveProjectDir, title: `${s.title} [auto-repair #${stepRepairs + 1}]`,
          prompt: buildStructuredRepairPrompt(s.prompt, persisted, attemptNo),
        }), deps);
        stepResults.set(s.stepId, repaired);
        repairHistory.push({ step: s.stepId, previous_task_id: persisted.task_id, repair_task_id: repaired.task_id, attempt: attemptNo, state: repaired.state });
        if (repaired.state === 'completed') {
          try {
            saveIncidentLesson(db, {
              project: path.basename(effectiveProjectDir) || '*', member: s.member, role: s.role,
              errorCode: persisted.error_code || 'AUTO_REPAIRED',
              pattern: `Auto-repaired ${persisted.error_code || 'failure'} in ${s.stepId}`,
              guardrail: `Previous failure (${sanitizeLessonText(persisted.error_code || 'EXECUTION_FAILED', 64)}) was resolved on retry; verify prerequisites upfront.`,
              autoLearned: true,
            });
          } catch { /* best-effort lesson */ }
        }
      } catch (repErr) {
        errors.push({ step: s.stepId, member: s.member, repair: true, error: String(repErr?.message || repErr) });
      }
    }
    if (!normalized.some((s) => !dispatchedIds.has(s.stepId) && s.dependsOnSteps.every((d) => stepResults.get(d)?.state === 'completed')) && !triggeredRepair) break;
  }

  const pendingSteps = normalized.filter((s) => !dispatchedIds.has(s.stepId) || quotaPending.has(s.stepId)).map((s) => ({
    step: s.stepId, member: s.member, waiting_for: s.dependsOnSteps.filter((d) => stepResults.get(d)?.state !== 'completed'),
    ...(quotaPending.has(s.stepId) ? { reason: 'provider_cooldown', retry_at: quotaPending.get(s.stepId) } : {}),
  }));
  const tasks = getBatchTasks(db, safeBatchId);
  const allCompleted = normalized.every((s) => stepResults.get(s.stepId)?.state === 'completed');
  const memoryNote = maybeSaveWorkflowReport(db, {
    saveReportToMemory, allCompleted, tasks, batchId: safeBatchId, projectDir,
    title: `Workflow 完成报告：${name} (${safeBatchId})`, tags: ['workflow', name, safeBatchId], memoryDir: deps.memoryDir,
  });

  return {
    workflow: name, batch_id: safeBatchId, total_steps: normalized.length, dispatched_count: dispatchedIds.size - quotaPending.size,
    all_completed: allCompleted, pending_steps: pendingSteps, repairs: repairHistory, errors, memory_note: memoryNote,
    tasks: tasks.map((t) => mapTaskSummary(t)),
  };
}

function loadSavedWorkflowPlan(db, safeBatch) {
  const row = db.prepare('SELECT plan_json FROM workflow_plans WHERE batch_id = ?').get(safeBatch);
  const parsed = row?.plan_json ? safeJsonParse(row.plan_json, null) : null;
  if (parsed) return parsed;
  for (const pe of db.prepare("SELECT payload_json FROM events WHERE event_type = 'workflow.plan' ORDER BY id DESC LIMIT 40").all()) {
    const p = safeJsonParse(pe.payload_json || '{}', null);
    if (p?.batch_id === safeBatch && Array.isArray(p.steps)) return p;
  }
  return null;
}

export async function resumeDagWorkflow(db, { batchId, waitSec = 15, saveReportToMemory = true }, deps = {}) {
  const safeBatch = assertValidTaskId(batchId, 'batch_id');
  const allRows = getBatchTasks(db, safeBatch);
  const savedPlan = loadSavedWorkflowPlan(db, safeBatch);
  const planByTaskId = new Map((savedPlan?.steps || []).map((s) => [s.taskId, s]));
  if (!allRows.length && !planByTaskId.size) throw new Error(`No tasks or workflow plan found for batch_id=${safeBatch}`);

  const byId = new Map(allRows.map((t) => [t.task_id, t]));
  const rootOf = (task) => {
    let cur = task;
    const seen = new Set();
    while (cur.parent_task_id && byId.has(cur.parent_task_id)) {
      if (seen.has(cur.task_id)) throw new Error(`Cycle in workflow retry history at task ${cur.task_id}`);
      seen.add(cur.task_id);
      cur = byId.get(cur.parent_task_id);
    }
    return cur.task_id;
  };

  const latestByRoot = new Map(), attemptCount = new Map();
  const parents = new Set(allRows.map((r) => r.parent_task_id).filter(Boolean));
  for (const row of allRows) {
    const rootId = rootOf(row);
    attemptCount.set(rootId, (attemptCount.get(rootId) || 0) + 1);
    if (parents.has(row.task_id)) continue;
    const prev = latestByRoot.get(rootId);
    if (!prev || TERMINAL_STATES.has(prev.state) || !TERMINAL_STATES.has(row.state)) latestByRoot.set(rootId, row);
  }

  const latestTasks = [...latestByRoot.entries()].map(([rootId, row]) => ({ rootId, row }));
  const findTask = db.prepare('SELECT * FROM tasks WHERE task_id = ?');
  const effectiveIdByRoot = new Map(), retryPlan = [];

  const pushRetryStep = (rootId, previousTaskId, newTaskId, src, fallbackRow, depRoots) => retryPlan.push({
    rootId, previousTaskId, newTaskId,
    member: src?.member || fallbackRow?.member, role: src?.role || fallbackRow?.role || 'researcher',
    projectDir: savedPlan?.project_dir || fallbackRow?.project_dir || allRows[0]?.project_dir,
    title: src?.title || fallbackRow?.title || src?.stepId, prompt: src?.prompt ?? fallbackRow?.prompt,
    autoInjectContext: src ? src.autoInjectContext !== false : depRoots.length > 0,
    reservePaths: Array.isArray(src?.reservePaths) ? src.reservePaths : [],
    worktreePath: src?.worktreePath ?? fallbackRow?.worktree_path ?? null,
    branchName: src?.branchName ?? fallbackRow?.branch_name ?? null, depRoots,
  });

  for (const item of latestTasks) {
    if (item.row.state !== 'failed' && item.row.state !== 'cancelled') { effectiveIdByRoot.set(item.rootId, item.row.task_id); continue; }
    const nextAttempt = (attemptCount.get(item.rootId) || 1) + 1;
    const suffix = `_r${nextAttempt}`;
    let candidate = assertValidTaskId(`${item.rootId.slice(0, Math.max(1, 60 - suffix.length))}${suffix}`, 'task_id');
    let owner = findTask.get(candidate), collision = 0;
    while (planByTaskId.has(candidate) || (owner && (owner.batch_id !== safeBatch || owner.parent_task_id !== item.row.task_id))) {
      candidate = assertValidTaskId(`${item.rootId.slice(0, 42)}_${sha256Hex(JSON.stringify([safeBatch, item.row.task_id, nextAttempt, collision++])).slice(0, 16)}`, 'task_id');
      owner = findTask.get(candidate);
    }
    effectiveIdByRoot.set(item.rootId, candidate);
    if (owner) { item.row = parseTaskRow(owner); continue; }
    const orig = planByTaskId.get(item.rootId);
    const depRoots = orig ? (orig.dependsOnTaskIds || []) : (item.row.depends_on || []).map((d) => (byId.has(d) ? rootOf(byId.get(d)) : d));
    pushRetryStep(item.rootId, item.row.task_id, candidate, orig, item.row, depRoots);
  }
  for (const s of (savedPlan?.steps || [])) {
    if (latestByRoot.has(s.taskId) || findTask.get(s.taskId)) continue;
    effectiveIdByRoot.set(s.taskId, s.taskId);
    pushRetryStep(s.taskId, null, s.taskId, s, null, Array.isArray(s.dependsOnTaskIds) ? s.dependsOnTaskIds : []);
  }

  const stateByRoot = new Map(latestTasks.map((x) => [x.rootId, x.row.state]));
  for (const step of retryPlan) stateByRoot.set(step.rootId, 'pending');
  const blockedUncertain = latestTasks.filter((x) => ['uncertain', 'stalled', 'needs_input'].includes(x.row.state)).map((x) => x.row.task_id);
  const skippedCompleted = latestTasks.filter((x) => x.row.state === 'completed').map((x) => x.row.task_id);

  if (!retryPlan.length) {
    return {
      batch_id: safeBatch, resumed: false,
      message: blockedUncertain.length
        ? `Refusing to retry uncertain/stalled/needs_input tasks (${blockedUncertain.join(', ')}); inspect and reconcile them first.`
        : 'No failed, cancelled, or pending workflow steps to resume',
      skipped_completed: skippedCompleted, blocked_uncertain: blockedUncertain, retried_steps: [],
      all_completed: stateByRoot.size > 0 && [...stateByRoot.values()].every((st) => st === 'completed'), tasks: allRows,
    };
  }

  const dispatched = new Set(), retriedSteps = [], errors = [];
  const clampedWait = clampInt(waitSec, 0, 45, 0);
  for (let wave = 0; wave < retryPlan.length + 1; wave++) {
    const ready = retryPlan.filter((s) => !dispatched.has(s.rootId) && s.depRoots.every((dr) => (stateByRoot.has(dr) ? stateByRoot.get(dr) : findTask.get(dr)?.state) === 'completed'));
    if (ready.length > 0) {
      const settled = await Promise.allSettled(ready.map((s) => {
        dispatched.add(s.rootId);
        return dispatchBackgroundTask(db, buildWorkflowDispatch(s, {
          taskId: s.newTaskId, batchId: safeBatch, parentTaskId: s.previousTaskId,
          dependsOn: s.depRoots.map((dr) => effectiveIdByRoot.get(dr) || dr), projectDir: s.projectDir,
        }), deps);
      }));
      settled.forEach((res, i) => {
        const s = ready[i];
        if (res.status === 'fulfilled') {
          stateByRoot.set(s.rootId, res.value.state);
          retriedSteps.push({ previous_task_id: s.previousTaskId, task_id: res.value.task_id, member: res.value.member, state: res.value.state });
        } else {
          const owner = findTask.get(s.newTaskId);
          const sameAttempt = owner?.batch_id === safeBatch && owner.parent_task_id === s.previousTaskId;
          stateByRoot.set(s.rootId, sameAttempt ? owner.state : 'failed');
          const error = String(res.reason?.message || res.reason);
          if (!sameAttempt || !error.startsWith(`Task ${s.newTaskId} already exists in state=`)) errors.push({ previous_task_id: s.previousTaskId, task_id: s.newTaskId, error });
        }
      });
    }
    if (retryPlan.some((s) => dispatched.has(s.rootId) && !TERMINAL_STATES.has(stateByRoot.get(s.rootId))) && clampedWait > 0) {
      const polled = await pollBatchTasks(db, { batchId: safeBatch, waitSec: clampedWait }, deps);
      for (const s of retryPlan) { const found = polled.tasks.find((t) => t.task_id === s.newTaskId); if (found) stateByRoot.set(s.rootId, found.state); }
    }
    if (!retryPlan.some((s) => !dispatched.has(s.rootId) && s.depRoots.every((dr) => stateByRoot.get(dr) === 'completed'))) break;
  }

  const freshTasks = getBatchTasks(db, safeBatch);
  const allCompleted = stateByRoot.size > 0 && [...stateByRoot.values()].every((st) => st === 'completed');
  const memoryNote = maybeSaveWorkflowReport(db, {
    saveReportToMemory, allCompleted, tasks: freshTasks, batchId: safeBatch,
    projectDir: savedPlan?.project_dir || allRows[0]?.project_dir || 'workspace',
    title: `Workflow 恢复完成报告：${safeBatch}`, tags: ['workflow', 'resumed', safeBatch], memoryDir: deps.memoryDir,
  });

  return {
    batch_id: safeBatch, resumed: retriedSteps.length > 0, skipped_completed: skippedCompleted, blocked_uncertain: blockedUncertain,
    retried_steps: retriedSteps, all_completed: allCompleted, errors, memory_note: memoryNote,
    tasks: freshTasks.map((t) => mapTaskSummary(t, true)),
  };
}

export function buildBatchMarkdownReport(db, batchId) {
  const safeBatch = assertValidTaskId(batchId, 'batch_id');
  const tasks = getBatchTasks(db, safeBatch);
  if (!tasks.length) throw new Error(`No tasks found for batch_id=${safeBatch}`);
  const counts = {};
  for (const t of tasks) counts[t.state] = (counts[t.state] || 0) + 1;
  const lines = [
    `# CollabHub Batch Report | \`${safeBatch}\``, '',
    `- **Generated**: ${nowIso()}`,
    `- **Total Tasks**: ${tasks.length} (${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(', ')})`,
    `- **Participants**: ${[...new Set(tasks.map((t) => `${t.member} (${t.role})`))].join(', ')}`,
    '', '## Summary Table', '', '| Task ID | Agent | Role | State | Receipt | Updated |', '| --- | --- | --- | --- | --- | --- |',
    ...tasks.map((t) => `| \`${t.task_id}\` | ${t.member} | ${t.role} | **${t.state}** | \`${t.external_id || '-'}\` | ${t.updated_at} |`),
    '', '## Detailed Outputs', '',
  ];
  for (const t of tasks) {
    lines.push(`### ${t.title} (\`${t.task_id}\` | ${t.member}/${t.role} | ${t.state})`, '');
    if (t.depends_on?.length) lines.push(`- **Depends on**: ${t.depends_on.map((d) => `\`${d}\``).join(', ')}`);
    if (t.worktree_path) lines.push(`- **Worktree**: \`${t.worktree_path}\` (\`${t.branch_name || ''}\`)`);
    lines.push('', t.result_text || (t.error_message ? `> **Diagnostic (${t.error_code || t.state})**: ${t.error_message}` : '_No final output recorded yet._'), '');
  }
  return { batch_id: safeBatch, task_count: tasks.length, counts, markdown: lines.join('\n') };
}
