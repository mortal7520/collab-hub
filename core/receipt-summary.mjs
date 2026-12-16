import { recentEvidence } from '../drivers/routing.mjs';
import { REMOTE_ACTIVE_SQL, getActiveCooldown, listAgents } from './db.mjs';
import path from 'node:path';
import { nowIso, safeJsonParse } from './config.mjs';
import { listTasks } from './runtime.mjs';

export const ACTIVE_TASK_SQL = "status IN ('running', 'dispatched', 'finalizing')";

function projectKey(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function agentAvailability(db) {
  const now = nowIso();
  return listAgents(db).map(a => {
    const blocked = recentEvidence(db, a, 'implementer', now).blocked || !!getActiveCooldown(db, a.id, 'default', now);
    return { ...a, transport_status: a.status,
      status: blocked && a.status === 'online' ? 'degraded' : a.status,
      execution_ready: blocked || !a.enabled || a.status !== 'online' ? false : null };
  });
}

export function receiptSummary(db, { project_dir, details } = {}) {
  const scoped = project_dir !== undefined;
  const full = !scoped && details === true;
  const where = scoped ? 'WHERE receipt_project(project_dir) = ?' : '';
  const params = scoped ? [projectKey(project_dir)] : [];
  if (scoped) db.function('receipt_project', projectKey);

  const counts = db.prepare(`SELECT
    COUNT(*) FILTER (WHERE ${ACTIVE_TASK_SQL}) AS active,
    COUNT(*) FILTER (WHERE NOT (${ACTIVE_TASK_SQL}) AND ${REMOTE_ACTIVE_SQL} = 1) AS uncertain
    FROM tasks ${where}`).get(...params);
  const recent_tasks = full ? listTasks(db, { limit: 15 }) : db.prepare(`
    SELECT id, member, status, role, updated_at, ci_round, error_code, ${REMOTE_ACTIVE_SQL} AS remote_active
    FROM tasks ${where} ORDER BY updated_at DESC LIMIT 15`).all(...params);

  // Approvals have no reliable project binding.
  const now = nowIso();
  const pending = "FROM approvals WHERE status = 'pending' AND expires_at > ?";
  counts.pending = scoped ? 0 : db.prepare(`SELECT COUNT(*) AS n ${pending}`).get(now).n;
  const fields = full ? '*' : 'id, action, status, expires_at';
  const approvals = scoped ? [] : db.prepare(`SELECT ${fields} ${pending}
    ORDER BY created_at DESC LIMIT 20`).all(now);
  const pending_approvals = full
    ? approvals.map(row => ({ ...row, payload: safeJsonParse(row.payload_json, {}) }))
    : approvals;
  return { counts, recent_tasks, pending_approvals };
}
