/**
 * CollabHub v9.0 — Cleanroom Structured Task Step Classifier & Query Helpers (`BG-2`).
 */
import { clampInt, nowIso, safeJsonParse } from './kernel/util.mjs';

const FILE_PATH_RE = /(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8}/;
const TEST_CMD_RE = /\b(node --test|npm test|pytest|vitest|cargo test|go test|playwright)\b/i;

export function classifyLogLineToStep({ taskId, logId = null, stream = 'stdout', text = '', createdAt = nowIso() }) {
  const cleanText = String(text || '').trim().slice(0, 1200);
  const lower = cleanText.toLowerCase();
  const isErrStream = String(stream || '').toLowerCase() === 'stderr';
  const make = (kind, tool_name, file_path, summary, status, duration_ms = null, tokens_delta = null) => ({
    task_id: taskId, log_id: logId, kind, tool_name, file_path, summary, status, duration_ms, tokens_delta, created_at: createdAt,
  });

  if (cleanText.startsWith('{') && cleanText.endsWith('}')) {
    const obj = safeJsonParse(cleanText, null);
    if (obj && typeof obj === 'object') {
      const rawType = String(obj.type || obj.kind || '').toLowerCase();
      let kind = 'thinking';
      if (rawType.includes('tool_use') || rawType === 'tool_call') kind = 'tool_call';
      else if (rawType.includes('tool_result')) kind = 'tool_result';
      else if (rawType.includes('edit') || rawType.includes('write')) kind = 'file_edit';
      else if (rawType.includes('test')) kind = 'test_run';
      else if (rawType.includes('usage') || rawType.includes('token')) kind = 'token_delta';
      else if (rawType.includes('error') || obj.is_error) kind = 'error';
      const rawTool = obj.tool_name || obj.name || obj.tool;
      const rawFile = obj.file_path || obj.path;
      const toolName = typeof rawTool === 'string' ? rawTool.slice(0, 64) : null;
      const filePath = typeof rawFile === 'string' ? rawFile.slice(0, 200) : null;
      const status = (isErrStream || obj.status === 'failed' || obj.status === 'error' || obj.is_error || Number(obj.exit_code) > 0) ? 'error' : 'ok';
      return make(
        kind, toolName, filePath,
        String(obj.summary || obj.message || obj.command || toolName || cleanText).slice(0, 200),
        status,
        Number.isFinite(Number(obj.duration_ms)) ? Number(obj.duration_ms) : null,
        Number.isFinite(Number(obj.tokens_delta || obj.total_tokens)) ? Number(obj.tokens_delta || obj.total_tokens) : null,
      );
    }
  }

  const matchedFile = cleanText.match(FILE_PATH_RE)?.[0] || null;
  const summary = cleanText.slice(0, 200);
  if (isErrStream || /\b(error:|exception|traceback|assertionerror|enoent|econnrefused|failed\b|exit code [1-9])/i.test(cleanText)) {
    return make(/\b(test|assert|pytest|vitest|node --test)\b/i.test(lower) ? 'test_run' : 'error', null, matchedFile, summary, 'error');
  }
  if (/\[verify\]|\b\d+\/\d+\s+(?:pass|passed|green|ok)\b/i.test(cleanText) || TEST_CMD_RE.test(cleanText)) {
    return make('test_run', cleanText.match(TEST_CMD_RE)?.[1] || 'test', matchedFile, summary, /\b(fail|failed|error)\b/i.test(lower) ? 'error' : 'ok');
  }
  if (/(?:^|\b)(updating|editing|edited|writing|wrote|creating|created|modified|patching|patched|saved)\b/i.test(cleanText) && matchedFile) {
    return make('file_edit', 'edit_file', matchedFile, summary, 'ok');
  }
  const toolMatch = cleanText.match(/(?:\btool:\s*|exec:\s*|\$\s+)(?<name>[a-zA-Z0-9_.-]+)/i);
  if (toolMatch) return make('tool_call', toolMatch.groups?.name?.slice(0, 64) || 'shell', matchedFile, summary, 'ok');
  if (/(?:done|completed|finished|ok|passed|applied|result:)/i.test(lower)) return make(matchedFile ? 'file_edit' : 'tool_result', null, matchedFile, summary, 'ok');
  const tokMatch = cleanText.match(/tokens?=(\d+)/i);
  if (tokMatch) return make('token_delta', null, null, summary, 'ok', null, Number(tokMatch[1] || 0) || null);
  return make(matchedFile ? 'file_edit' : 'thinking', null, matchedFile, summary, 'ok');
}

export function recordTaskStep(db, step) {
  if (!db || !step?.task_id || !step?.summary) return null;
  const info = db.prepare(`
    INSERT INTO task_steps (task_id, log_id, kind, tool_name, file_path, summary, status, duration_ms, tokens_delta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    step.task_id, step.log_id ?? null, step.kind || 'thinking', step.tool_name || null, step.file_path || null,
    String(step.summary).slice(0, 240), step.status || 'ok', step.duration_ms ?? null, step.tokens_delta ?? null, step.created_at || nowIso(),
  );
  return Number(info?.lastInsertRowid || 0) || null;
}

export function listTaskSteps(db, { taskId, limit = 200 } = {}) {
  if (!db || !taskId) return [];
  return db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY step_id ASC LIMIT ?').all(taskId, clampInt(limit, 1, 500, 200));
}

export function getTaskStepStats(db, taskIds = null) {
  const map = new Map();
  if (!db) return map;
  try {
    const clean = Array.isArray(taskIds) && taskIds.length > 0 ? [...new Set(taskIds.filter(Boolean))] : null;
    const rows = clean
      ? db.prepare(`SELECT task_id, kind, summary, status, step_id FROM task_steps WHERE task_id IN (${clean.map(() => '?').join(',')}) ORDER BY step_id ASC`).all(...clean)
      : db.prepare('SELECT task_id, kind, summary, status, step_id FROM task_steps ORDER BY step_id ASC').all();
    for (const r of rows) {
      let cur = map.get(r.task_id);
      if (!cur) map.set(r.task_id, (cur = { total: 0, done: 0, errors: 0, latest_kind: null, latest_summary: null }));
      cur.total += 1;
      if (r.status === 'error') cur.errors += 1;
      else cur.done += 1;
      cur.latest_kind = r.kind;
      cur.latest_summary = r.summary;
    }
  } catch { /* keep empty map when task_steps is absent in partial test fixtures */ }
  return map;
}
