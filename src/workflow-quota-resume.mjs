import { getMemberStatuses, isChannelProjectAuthDenied, logEvent } from './db.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { buildWorkflowDispatch, computeWorkflowPlanDigest } from './workflow-step.mjs';

export { computeWorkflowPlanDigest } from './workflow-step.mjs';

const sweeping = new WeakSet();
const waitType = 'workflow.quota_wait';
const resolvedType = 'workflow.quota_resolved';

export function deferQuotaWorkflowStep(db, { error, taskId, batchId, dependsOn }) {
  if (error?.code !== 'PROVIDER_COOLDOWN' || !Number.isFinite(Date.parse(error.retry_at))) return null;
  const pending = { batch_id: batchId, member: error.member, channel: error.channel,
    retry_at: error.retry_at, depends_on: dependsOn };
  return logEvent(db, { taskId, eventType: waitType, actor: error.member, payload: pending }) ? pending : null;
}

function resolveDeferred(db, taskId, member, outcome) {
  logEvent(db, { taskId, eventType: resolvedType, actor: member, payload: { outcome } });
}

function readyOnChannel(status, pending) {
  return status?.channel === pending.channel && ['online', 'idle'].includes(status.state) &&
    !status.in_cooldown && Date.parse(status.checked_at) >= Date.parse(pending.retry_at);
}

export async function resumeDeferredQuotaSteps(db, {
  now = new Date(), refresh = null, dispatch = dispatchBackgroundTask,
} = {}) {
  if (sweeping.has(db)) return [];
  sweeping.add(db);
  try {
    const waiting = db.prepare(`
      SELECT e.task_id, e.payload_json FROM events e
      WHERE e.event_type = ? AND json_valid(e.payload_json)
        AND json_extract(e.payload_json, '$.retry_at') <= ?
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.task_id = e.task_id)
        AND NOT EXISTS (SELECT 1 FROM events later
          WHERE later.task_id = e.task_id AND later.id > e.id AND later.event_type IN (?, ?))
      ORDER BY e.id
    `).all(waitType, now.toISOString(), waitType, resolvedType)
      .map(row => ({ taskId: row.task_id, pending: JSON.parse(row.payload_json) }));
    if (!waiting.length) return [];
    const statuses = () => new Map(getMemberStatuses(db).map(status => [status.member, status]));
    let members = statuses();
    if (refresh && waiting.some(({ pending }) => !readyOnChannel(members.get(pending.member), pending))) {
      await refresh(db);
      members = statuses();
    }
    const resumed = [];
    let attempts = 0;
    const findPlan = db.prepare('SELECT project_dir, plan_sha256, plan_json FROM workflow_plans WHERE batch_id = ?');
    const findTask = db.prepare('SELECT batch_id, state FROM tasks WHERE task_id = ?');
    for (const { taskId, pending } of waiting) {
      if (attempts >= 8) break;
      if (!readyOnChannel(members.get(pending.member), pending) || findTask.get(taskId)) continue;
      const saved = findPlan.get(pending.batch_id);
      if (!saved?.plan_sha256) continue;
      let plan;
      try { plan = JSON.parse(saved.plan_json); } catch { continue; }
      if (plan.project_dir !== saved.project_dir ||
          computeWorkflowPlanDigest(saved.project_dir, plan.steps || []) !== saved.plan_sha256) continue;
      const step = plan.steps.find(item => item.taskId === taskId);
      if (!step || (step.member !== 'auto' && step.member !== pending.member) ||
          !Array.isArray(pending.depends_on) || !pending.depends_on.every(id => {
            const dependency = findTask.get(id);
            return dependency?.batch_id === pending.batch_id && dependency.state === 'completed';
          })) continue;
      if (isChannelProjectAuthDenied(db, {
        member: pending.member, channel: pending.channel, projectDir: step.worktreePath || saved.project_dir,
      })) continue;

      // The ordinary task reservation and approval checks still own dispatch.
      // Existing or ambiguous deliveries are never replayed by this sweep.
      attempts += 1;
      try {
        const task = await dispatch(db, buildWorkflowDispatch(step, {
          taskId, batchId: pending.batch_id, member: pending.member, projectDir: saved.project_dir,
          dependsOn: pending.depends_on, injectGuardrails: step.injectGuardrails !== false,
        }));
        resolveDeferred(db, taskId, pending.member, task.state);
        resumed.push(taskId);
      } catch (error) {
        if (deferQuotaWorkflowStep(db, { error, taskId, batchId: pending.batch_id, dependsOn: pending.depends_on })) continue;
        resolveDeferred(db, taskId, pending.member, error.code || 'REQUIRES_REVIEW');
      }
    }
    return resumed;
  } finally {
    sweeping.delete(db);
  }
}

export function startQuotaWorkflowResume(db, refresh) {
  let running = null;
  const timer = setInterval(() => {
    if (running) return;
    running = resumeDeferredQuotaSteps(db, { refresh }).catch((error) => {
      console.warn('Unable to resume quota-deferred workflow steps:', error.message);
    }).finally(() => { running = null; });
  }, 30_000);
  timer.unref();
  return { stop() { clearInterval(timer); return running; } };
}
