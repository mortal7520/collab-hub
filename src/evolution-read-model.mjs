// Shared read-only projections for the workbench, hooks and the optional evolution module.
export const VALID_STATUSES = new Set(['open', 'tuned', 'in_progress', 'ready_to_merge', 'applied', 'dismissed']);
export const VALID_CATEGORIES = new Set([
  'reliability', 'routing', 'security', 'tool_ux', 'workflow_gap',
  'performance', 'merge_conflict', 'documentation', 'architecture', 'testing',
]);

export function parseJsonSafe(raw, fallback = null) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function parseImprovementRow(r) {
  if (!r) return null;
  return {
    item_id: r.item_id,
    fingerprint: r.fingerprint,
    source: r.source,
    category: r.category,
    severity: r.severity,
    project: r.project || '*',
    component: r.component || '*',
    title: r.title,
    evidence_summary: r.evidence_summary || '',
    root_cause: r.root_cause || '',
    proposed_fix: r.proposed_fix || '',
    occurrences: Number(r.occurrences || 1),
    status: r.status,
    linked_lesson_id: r.linked_lesson_id ?? null,
    linked_worktree_id: r.linked_worktree_id || null,
    linked_task_id: r.linked_task_id || null,
    before_metric: parseJsonSafe(r.before_metric_json, null),
    after_metric: parseJsonSafe(r.after_metric_json, null),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function listImprovementItems(db, { status = null, category = null, limit = 50 } = {}) {
  try {
    const clauses = [];
    const params = [];
    if (status && VALID_STATUSES.has(String(status))) {
      clauses.push('status = ?');
      params.push(String(status));
    }
    if (category && VALID_CATEGORIES.has(String(category))) {
      clauses.push('category = ?');
      params.push(String(category));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = db.prepare(`
      SELECT * FROM improvement_items ${where}
      ORDER BY
        CASE status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'ready_to_merge' THEN 2 WHEN 'tuned' THEN 3 WHEN 'applied' THEN 4 ELSE 5 END,
        CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        occurrences DESC, updated_at DESC
      LIMIT ?
    `).all(...params, cap);
    return rows.map(parseImprovementRow);
  } catch {
    return [];
  }
}

export function getSkillCalibrationMap(db) {
  const map = new Map();
  try {
    const rows = db.prepare('SELECT member, category, attempts, completed, failed, delta FROM agent_skill_calibration').all();
    for (const r of rows) {
      map.set(`${r.member}::${r.category}`, {
        attempts: Number(r.attempts || 0),
        completed: Number(r.completed || 0),
        failed: Number(r.failed || 0),
        delta: Math.max(-12, Math.min(12, Number(r.delta || 0))),
      });
    }
  } catch { /* table optional in old mocks */ }
  return map;
}

export function getEvolutionSummary(db) {
  try {
    const counts = { open: 0, tuned: 0, in_progress: 0, ready_to_merge: 0, applied: 0, dismissed: 0 };
    for (const r of db.prepare('SELECT status, COUNT(*) AS c FROM improvement_items GROUP BY status').all()) {
      counts[r.status] = Number(r.c || 0);
    }
    const calibratedPairs = Number(db.prepare('SELECT COUNT(*) AS c FROM agent_skill_calibration WHERE attempts >= 2').get()?.c || 0);
    const topItems = listImprovementItems(db, { limit: 8 });
    const calibrations = db.prepare('SELECT * FROM agent_skill_calibration WHERE attempts >= 2 ORDER BY ABS(delta) DESC, attempts DESC LIMIT 12').all();
    return {
      counts,
      open_total: counts.open + counts.in_progress + counts.ready_to_merge,
      applied_total: counts.applied + counts.tuned,
      calibrated_pairs: calibratedPairs,
      calibrations,
      top_items: topItems,
    };
  } catch {
    return { counts: {}, open_total: 0, applied_total: 0, calibrated_pairs: 0, calibrations: [], top_items: [] };
  }
}
