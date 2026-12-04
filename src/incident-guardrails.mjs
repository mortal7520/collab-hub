export function selectActiveGuardrails(db, { projectName, member, role, limit }) {
  return db.prepare(`
    SELECT id, member, error_code, guardrail FROM incident_lessons
    WHERE active = 1
      AND (project = '*' OR LOWER(project) = ?)
      AND (member = '*' OR LOWER(member) = ?)
      AND (role = '*' OR LOWER(role) = ?)
    ORDER BY
      (CASE WHEN LOWER(project) = ? THEN 4 ELSE 0 END) +
      (CASE WHEN LOWER(member) = ? THEN 2 ELSE 0 END) +
      (CASE WHEN LOWER(role) = ? THEN 1 ELSE 0 END) DESC,
      hits DESC, updated_at DESC
    LIMIT ?
  `).all(projectName, member, role, projectName, member, role, limit);
}
