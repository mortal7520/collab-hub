export const MAX_SSE_CLIENTS = 20;

export const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;

export function streamFrame(payload, cursor = null) {
  return (cursor ? `id: ${cursor}\n` : '') + `data: ${JSON.stringify(payload)}\n\n`;
}

export function eventStreamPayload(event, remote = false) {
  const { id, event_type, task_id, actor, payload_json, created_at } = event;
  let payload = null;
  try { payload = payload_json ? JSON.parse(payload_json) : null; } catch { /* tolerate older invalid payloads */ }
  return {
    id, type: event_type, ...(remote ? { event_type } : null),
    task_id, actor, payload, created_at, at: created_at,
    ...(remote ? { remote_replayed: true } : null),
  };
}

export function logStreamPayload({ id, task_id, stream, text, created_at }) {
  return { log_id: id, type: 'task.log', task_id, stream, text, at: created_at };
}

export function readStreamRange(prepare, table, after, through, limit) {
  if (after >= through || limit <= 0) return [];
  return prepare(`SELECT * FROM ${table} WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?`).all(after, through, limit);
}
