import { safeJsonParse } from './kernel/util.mjs';

export const MAX_SSE_CLIENTS = 20;
export const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;
export const SSE_RETRY_FRAME = 'retry: 3000\n\n';

export function startSseHeartbeat(write) {
  const timer = setInterval(() => write(': keepalive\n\n'), 10_000);
  timer.unref();
  return timer;
}

export const isSseUnwritable = (res, maxBytes = MAX_SSE_BACKPRESSURE_BYTES) => (
  res.destroyed || res.writableEnded || res.writableLength > maxBytes
);

export const streamFrame = (payload, cursor = null) => (
  (cursor ? `id: ${cursor}\n` : '') + `data: ${JSON.stringify(payload)}\n\n`
);

export function eventStreamPayload({ id, event_type, task_id, actor, payload_json, created_at }, remote = false) {
  return {
    id, type: event_type, ...(remote ? { event_type, remote_replayed: true } : null),
    task_id, actor, payload: safeJsonParse(payload_json, null), created_at, at: created_at,
  };
}

export const logStreamPayload = ({ id, task_id, stream, text, created_at }) => (
  { log_id: id, type: 'task.log', task_id, stream, text, at: created_at }
);

export const readStreamRange = (prepare, table, after, through, limit) => (
  after >= through || limit <= 0
    ? []
    : prepare(`SELECT * FROM ${table} WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?`).all(after, through, limit)
);
