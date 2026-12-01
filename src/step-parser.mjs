/**
 * CollabHub v5 — Cleanroom Structured Task Step Classifier & Query Helpers (`BG-2`).
 * Extracts typed execution spans (`thinking`, `tool_call`, `tool_result`, `file_edit`,
 * `test_run`, `token_delta`, `error`) from raw stdout/stderr/JSON log lines so UI telemetry
 * reflects authentic agent progress instead of synthetic modulo pips.
 */

const FILE_PATH_RE = /(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8}/;

export function classifyLogLineToStep({
  taskId,
  logId = null,
  stream = 'stdout',
  text = '',
  createdAt = new Date().toISOString(),
}) {
  const cleanText = String(text || '').trim().slice(0, 1200);
  const lower = cleanText.toLowerCase();
  const isErrStream = String(stream || '').toLowerCase() === 'stderr';

  let kind = 'thinking';
  let toolName = null;
  let filePath = null;
  let status = isErrStream ? 'error' : 'ok';
  let durationMs = null;
  let tokensDelta = null;
  let summary = cleanText.slice(0, 200);

  if (cleanText.startsWith('{') && cleanText.endsWith('}')) {
    try {
      const obj = JSON.parse(cleanText);
      const rawType = String(obj.type || obj.kind || '').toLowerCase();
      if (rawType.includes('tool_use') || rawType === 'tool_call') kind = 'tool_call';
      else if (rawType.includes('tool_result')) kind = 'tool_result';
      else if (rawType.includes('edit') || rawType.includes('write')) kind = 'file_edit';
      else if (rawType.includes('test')) kind = 'test_run';
      else if (rawType.includes('usage') || rawType.includes('token')) kind = 'token_delta';
      else if (rawType.includes('error') || obj.is_error) kind = 'error';
      toolName = typeof (obj.tool_name || obj.name || obj.tool) === 'string'
        ? String(obj.tool_name || obj.name || obj.tool).slice(0, 64)
        : null;
      filePath = typeof (obj.file_path || obj.path) === 'string'
        ? String(obj.file_path || obj.path).slice(0, 200)
        : null;
      durationMs = Number.isFinite(Number(obj.duration_ms)) ? Number(obj.duration_ms) : null;
      tokensDelta = Number.isFinite(Number(obj.tokens_delta || obj.total_tokens))
        ? Number(obj.tokens_delta || obj.total_tokens)
        : null;
      if (obj.status === 'failed' || obj.status === 'error' || obj.is_error || Number(obj.exit_code) > 0) {
        status = 'error';
      }
      summary = String(obj.summary || obj.message || obj.command || toolName || cleanText).slice(0, 200);
      return {
        task_id: taskId,
        log_id: logId,
        kind,
        tool_name: toolName,
        file_path: filePath,
        summary,
        status,
        duration_ms: durationMs,
        tokens_delta: tokensDelta,
        created_at: createdAt,
      };
    } catch {
      /* fall through to plain text classification */
    }
  }

  const matchedFile = cleanText.match(FILE_PATH_RE)?.[0] || null;

  if (
    isErrStream
    || /\b(error:|exception|traceback|assertionerror|enoent|econnrefused|failed\b|exit code [1-9])/i.test(cleanText)
  ) {
    kind = /\b(test|assert|pytest|vitest|node --test)\b/i.test(lower) ? 'test_run' : 'error';
    status = 'error';
    filePath = matchedFile;
  } else if (
    /\[verify\]|\b(node --test|npm test|pytest|vitest|cargo test|go test|playwright)\b|\b\d+\/\d+\s+(?:pass|passed|green|ok)\b/i.test(cleanText)
  ) {
    kind = 'test_run';
    toolName = cleanText.match(/\b(node --test|npm test|pytest|vitest|cargo test|go test|playwright)\b/i)?.[1] || 'test';
    filePath = matchedFile;
    status = /\b(fail|failed|error)\b/i.test(lower) ? 'error' : 'ok';
  } else if (
    /(?:^|\b)(updating|editing|edited|writing|wrote|creating|created|modified|patching|patched|saved)\b/i.test(cleanText)
    && matchedFile
  ) {
    kind = 'file_edit';
    toolName = 'edit_file';
    filePath = matchedFile;
  } else if (
    /(?:\btool:\s*|exec:\s*|\$\s+)(?<name>[a-zA-Z0-9_.-]+)/i.test(cleanText)
  ) {
    const m = cleanText.match(/(?:\btool:\s*|exec:\s*|\$\s+)(?<name>[a-zA-Z0-9_.-]+)/i);
    kind = 'tool_call';
    toolName = m?.groups?.name?.slice(0, 64) || 'shell';
    filePath = matchedFile;
  } else if (/(?:done|completed|finished|ok|passed|applied|result:)/i.test(lower)) {
    kind = matchedFile ? 'file_edit' : 'tool_result';
    filePath = matchedFile;
  } else if (/tokens?=(\d+)/i.test(cleanText)) {
    kind = 'token_delta';
    tokensDelta = Number(cleanText.match(/tokens?=(\d+)/i)?.[1] || 0) || null;
  } else if (matchedFile) {
    kind = 'file_edit';
    filePath = matchedFile;
  }

  return {
    task_id: taskId,
    log_id: logId,
    kind,
    tool_name: toolName,
    file_path: filePath,
    summary,
    status,
    duration_ms: durationMs,
    tokens_delta: tokensDelta,
    created_at: createdAt,
  };
}

export function recordTaskStep(db, step) {
  if (!db || !step?.task_id || !step?.summary) return null;
  const info = db.prepare(`
    INSERT INTO task_steps (task_id, log_id, kind, tool_name, file_path, summary, status, duration_ms, tokens_delta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    step.task_id,
    step.log_id ?? null,
    step.kind || 'thinking',
    step.tool_name || null,
    step.file_path || null,
    String(step.summary).slice(0, 240),
    step.status || 'ok',
    step.duration_ms ?? null,
    step.tokens_delta ?? null,
    step.created_at || new Date().toISOString(),
  );
  return Number(info?.lastInsertRowid || 0) || null;
}

export function listTaskSteps(db, { taskId, limit = 200 } = {}) {
  const cap = Math.max(1, Math.min(500, Number(limit) || 200));
  if (!db || !taskId) return [];
  return db.prepare(`
    SELECT * FROM task_steps
    WHERE task_id = ?
    ORDER BY step_id ASC
    LIMIT ?
  `).all(taskId, cap);
}

export function getTaskStepStats(db, taskIds = null) {
  const map = new Map();
  if (!db) return map;
  try {
    let rows;
    if (Array.isArray(taskIds) && taskIds.length > 0) {
      const clean = [...new Set(taskIds.filter(Boolean))];
      const ph = clean.map(() => '?').join(',');
      rows = db.prepare(`
        SELECT task_id, kind, summary, status, step_id
        FROM task_steps
        WHERE task_id IN (${ph})
        ORDER BY step_id ASC
      `).all(...clean);
    } else {
      rows = db.prepare(`
        SELECT task_id, kind, summary, status, step_id
        FROM task_steps
        ORDER BY step_id ASC
      `).all();
    }
    for (const r of rows) {
      const cur = map.get(r.task_id) || {
        total: 0,
        done: 0,
        errors: 0,
        latest_kind: null,
        latest_summary: null,
      };
      cur.total += 1;
      if (r.status === 'error') cur.errors += 1;
      else cur.done += 1;
      cur.latest_kind = r.kind;
      cur.latest_summary = r.summary;
      map.set(r.task_id, cur);
    }
  } catch {
    /* keep empty map when task_steps is absent in partial test fixtures */
  }
  return map;
}
