import { getBusStreamKey } from './db.mjs';

export const ACTIVE_DISPATCHES = new Set();
export const ACTIVE_SEND_TOKENS = new Set();
export const ACTIVE_PRE_SEND_TOKENS = new Set();

export const ACTIVE_RUNS = new Map();

export function activeRunKey(db, taskId) {
  const sk = db ? getBusStreamKey(db) : null;
  return sk ? `${sk}\0${taskId}` : `\0${taskId}`;
}

let cancelWatcherTimer = null;
let cancelWatcherDb = null;

export function trackBackgroundPromise(promise) {
  ACTIVE_DISPATCHES.add(promise);
  promise.finally(() => { ACTIVE_DISPATCHES.delete(promise); }).catch(() => {});
  return promise;
}

export function ensureCancelWatcher(db) {
  if (!db) return;
  cancelWatcherDb = db;
  if (cancelWatcherTimer) return;
  cancelWatcherTimer = setInterval(() => {
    if (ACTIVE_RUNS.size === 0) {
      clearInterval(cancelWatcherTimer);
      cancelWatcherTimer = null;
      return;
    }
    try {
      for (const [key, handle] of ACTIVE_RUNS.entries()) {
        const targetDb = handle?.db || cancelWatcherDb;
        const tid = handle?.taskId || key;
        if (!targetDb || targetDb.isOpen === false || targetDb.isTransaction) continue;
        const row = targetDb.prepare('SELECT cancel_requested_at, cancel_reason, state FROM tasks WHERE task_id = ?').get(tid);
        if (row && (row.cancel_requested_at || row.state === 'cancelled')) {
          Promise.resolve(handle.cancel(row.cancel_reason || 'Cancelled via cross-process signal')).catch(() => {});
        }
      }
    } catch { /* best-effort */ }
  }, 250);
  cancelWatcherTimer.unref();
}
