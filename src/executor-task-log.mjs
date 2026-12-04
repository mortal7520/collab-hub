import { assertValidTaskId } from './config.mjs';
import {
  getBusStreamKey,
  getCommittedMemorySnapshot,
  isProcessAlive,
  openCommittedReadDb,
  queueCommittedTaskLog,
} from './db.mjs';
import { hubBus } from './event-bus.mjs';
import { classifyLogLineToStep, recordTaskStep } from './step-parser.mjs';
import { ACTIVE_RUNS, activeRunKey } from './executor-live-state.mjs';
import { TERMINAL_STATES } from './executor-task-store.mjs';

const MAX_LOG_TASKS = 100;
const MAX_LOG_ENTRIES_PER_TASK = 200;
const MAX_LOG_BYTES_PER_TASK = 64 * 1024;

const TASK_LOGS = new Map();
const TASK_LOGS_BY_STREAM = new Map();

function hasAnyActiveRunForTask(taskId) {
  const suffix = `\0${taskId}`;
  for (const k of ACTIVE_RUNS.keys()) {
    if (k.endsWith(suffix) || k === taskId) return true;
  }
  return false;
}

function pushEntryToLogMap(map, key, entry) {
  let bucket = map.get(key);
  if (!bucket) {
    if (map.size >= MAX_LOG_TASKS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
    bucket = { bytes: 0, entries: [] };
    map.set(key, bucket);
  }
  bucket.entries.push(entry);
  bucket.bytes += Buffer.byteLength(entry.text, 'utf8');
  while (bucket.entries.length > MAX_LOG_ENTRIES_PER_TASK || bucket.bytes > MAX_LOG_BYTES_PER_TASK) {
    const dropped = bucket.entries.shift();
    if (!dropped) break;
    bucket.bytes -= Buffer.byteLength(dropped.text, 'utf8');
  }
}

export function appendTaskLog(taskId, stream, text, db = null) {
  if (!taskId || !text) return;
  const chunk = String(text).slice(0, 4096);
  if (!chunk) return;
  const now = new Date().toISOString();
  const entry = { ts: now, stream: stream || 'stdout', text: chunk };
  const streamKey = db ? getBusStreamKey(db) : null;
  const pushRamEntry = () => {
    pushEntryToLogMap(TASK_LOGS, taskId, entry);
    if (streamKey) {
      pushEntryToLogMap(TASK_LOGS_BY_STREAM, `${streamKey}\0${taskId}`, entry);
    }
  };
  if (!db) {
    pushRamEntry();
    hubBus.publish('task.log', { log_id: 0, task_id: taskId, stream: entry.stream, text: entry.text, source_pid: process.pid });
    return;
  }
  let logId = 0;
  try {
    const res = db.prepare(`
      INSERT INTO task_logs (task_id, stream, text, created_at)
      VALUES (?, ?, ?, ?)
    `).run(taskId, entry.stream, entry.text, now);
    if (Number(res?.changes || 0) !== 1) return;
    logId = Number(res.lastInsertRowid || 0);
    try {
      recordTaskStep(db, classifyLogLineToStep({ taskId, logId, stream: entry.stream, text: entry.text, createdAt: now }));
    } catch {
      /* best-effort structured step classification */
    }
  } catch {
    return;
  }
  if (logId <= 0) return;
  queueCommittedTaskLog(db, {
    logId,
    taskId,
    stream: entry.stream,
    text: entry.text,
    createdAt: now,
    onCommitted: pushRamEntry,
  });
}

export function getTaskLogs(taskId, db = null) {
  const safeId = assertValidTaskId(taskId, 'task_id');
  let logs = [];
  let ownerPid = null;
  let ownerAlive = false;
  let localActive = false;
  let cancelRequested = false;

  if (db) {
    const streamKey = getBusStreamKey(db);
    let sqlAuthoritative = false;
    let taskRow = null;
    try {
      const handle = openCommittedReadDb(db);
      if (handle) {
        try {
          const prep = handle.reader === db
            ? (db.__origPrepare || db.prepare.bind(db))
            : handle.reader.prepare.bind(handle.reader);
          const rows = prep(`
            SELECT id, stream, text, created_at
            FROM task_logs
            WHERE task_id = ?
            ORDER BY id DESC
            LIMIT ?
          `).all(safeId, MAX_LOG_ENTRIES_PER_TASK).reverse();
          logs = rows.map((r) => ({ id: r.id, ts: r.created_at, stream: r.stream, text: r.text }));
          taskRow = prep('SELECT state, owner_pid, cancel_requested_at FROM tasks WHERE task_id = ?').get(safeId) || null;
          sqlAuthoritative = true;
        } finally {
          handle.close();
        }
      } else {
        const memSnap = getCommittedMemorySnapshot(db);
        if (memSnap) {
          const matching = memSnap.getTaskLogs(safeId, MAX_LOG_ENTRIES_PER_TASK);
          logs = matching.map((r) => ({
            id: r.id, ts: r.created_at, stream: r.stream, text: r.text,
          }));
          taskRow = memSnap.getTask(safeId);
          sqlAuthoritative = true;
        }
      }
    } catch { /* fallback only to stream-scoped RAM below */ }

    if (sqlAuthoritative) {
      if (taskRow) {
        localActive = ACTIVE_RUNS.has(activeRunKey(db, safeId));
        ownerPid = taskRow.owner_pid ?? (localActive ? process.pid : null);
        ownerAlive = localActive || Boolean(taskRow.owner_pid && !TERMINAL_STATES.has(taskRow.state) && isProcessAlive(taskRow.owner_pid));
        cancelRequested = Boolean(taskRow.cancel_requested_at);
      }
    } else if (streamKey) {
      const streamBucket = TASK_LOGS_BY_STREAM.get(`${streamKey}\0${safeId}`);
      logs = streamBucket ? streamBucket.entries.slice() : [];
    }
  } else {
    localActive = hasAnyActiveRunForTask(safeId);
    ownerPid = localActive ? process.pid : null;
    ownerAlive = localActive;
    const bucket = TASK_LOGS.get(safeId);
    logs = bucket ? bucket.entries.slice() : [];
  }
  return {
    task_id: safeId,
    active: localActive || ownerAlive,
    owner_pid: ownerPid,
    owner_alive: ownerAlive,
    cancel_requested: cancelRequested,
    logs,
  };
}
