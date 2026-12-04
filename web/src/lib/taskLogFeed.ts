import type { LiveLogEntry } from './types';

export const TASK_LOG_TAIL = 200;
export const TASK_LOG_BUFFER = 500;
const EMPTY_TASK_LOGS: LiveLogEntry[] = [];

export function taskLogsFor(logs: Record<string, LiveLogEntry[]>, taskId: string | null) {
  return taskId && Object.hasOwn(logs, taskId) ? logs[taskId] : EMPTY_TASK_LOGS;
}

export function normalizeTaskLog(taskId: string, row: Record<string, unknown>): LiveLogEntry {
  const logId = row.log_id ?? row.id;
  const at = String(row.ts || row.at || row.created_at || new Date().toISOString());
  const stream = String(row.stream || 'stdout');
  const text = String(row.text ?? '');
  if (typeof logId === 'number' && logId > 0) {
    return { id: 'log:' + logId, log_id: logId, task_id: taskId, at, stream, text };
  }
  return { id: JSON.stringify([taskId, at, stream, text]), task_id: taskId, at, stream, text };
}

export function seedTaskLogFeed(current: LiveLogEntry[], history: LiveLogEntry[]) {
  const entries = new Map(history.map((entry) => [entry.id, entry]));
  for (const entry of current) entries.set(entry.id, entry);
  const merged = [...entries.values()];
  if (merged.every((entry) => entry.log_id !== undefined)) {
    merged.sort((a, b) => a.log_id! - b.log_id!);
  } else {
    merged.sort((a, b) => a.at.localeCompare(b.at));
  }
  const tail = merged.slice(-TASK_LOG_BUFFER);
  return tail.length === current.length && tail.every((entry, i) => entry === current[i]) ? current : tail;
}
