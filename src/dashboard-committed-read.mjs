import { getCommittedMemorySnapshot, onDbTransactionSettled, openCommittedReadDb } from './db.mjs';

export function createDashboardCommittedReader(db, sendJson) {
  const pendingEventWaiters = new Set();

  function readCommitted(req, res, readFromDb, readFromSnapshot) {
    const respondFromCommitted = () => {
      const handle = openCommittedReadDb(db);
      if (handle) {
        try { readFromDb(handle.reader); } finally { handle.close(); }
        return true;
      }
      const snapshot = getCommittedMemorySnapshot(db);
      if (!snapshot) return false;
      readFromSnapshot(snapshot);
      return true;
    };
    if (!db || db.isOpen === false) {
      if (!res.destroyed && !res.writableEnded) sendJson(res, 503, { error: 'Database closed' });
      return;
    }
    if (respondFromCommitted()) return;
    let settled = false;
    let unsub = () => {};
    let fbTimer = null;
    const cleanup = (abortErr = false) => {
      if (settled) return;
      settled = true;
      unsub();
      unsub = () => {};
      if (fbTimer) { clearInterval(fbTimer); fbTimer = null; }
      pendingEventWaiters.delete(waitEntry);
      if (abortErr && !res.destroyed && !res.writableEnded) {
        sendJson(res, 503, { error: 'Server shutting down' });
      }
    };
    const tryFinish = () => {
      if (settled || res.destroyed || res.writableEnded) {
        cleanup(false);
        return;
      }
      if (respondFromCommitted()) {
        cleanup(false);
      }
    };
    const waitEntry = { cleanup };
    pendingEventWaiters.add(waitEntry);
    req.on('close', () => cleanup(false));
    unsub = onDbTransactionSettled(db, tryFinish);
    fbTimer = setInterval(tryFinish, 50);
    fbTimer.unref();
  }

  function close() {
    for (const waiter of [...pendingEventWaiters]) {
      try { waiter.cleanup(true); } catch {}
    }
    pendingEventWaiters.clear();
  }

  return { readCommitted, close };
}
