import { getCommittedMemorySnapshot, onDbTransactionSettled, openCommittedReadDb } from './db.mjs';
import { eventStreamPayload, logStreamPayload, MAX_SSE_CLIENTS, readStreamRange, streamFrame } from './dashboard-event-frames.mjs';

export function subscribeDashboardEvents(req, res, { db, isClosing, sendJson, baseHeaders, sseClients, onFirstReadyClient, startDbRelay }) {
  if (isClosing()) {
    sendJson(res, 503, { error: 'Server shutting down' });
    return;
  }
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    sendJson(res, 503, { error: 'Too many SSE subscribers' });
    return;
  }
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);
  try { res.write('retry: 3000\n\n'); } catch {}
  const hb = setInterval(() => { try { res.write(': keepalive\n\n'); } catch {} }, 10000);
  hb.unref();
  const lastHdr = String(req.headers['last-event-id'] || '').trim();
  const memSnapAtAccept = db.isTransaction ? getCommittedMemorySnapshot(db) : null;
  const acceptEvTip = memSnapAtAccept ? Number(memSnapAtAccept.eventTip || 0) : null;
  const acceptLogTip = memSnapAtAccept ? Number(memSnapAtAccept.logTip || 0) : null;
  let deferredOnTx = false;

  let attached = false;
  let unsubTx = () => {};
  let fallbackTimer = null;
  const cleanupWaiters = () => {
    unsubTx();
    unsubTx = () => {};
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  };
  const clientMeta = { hb, ready: false, cleanupWaiters };
  sseClients.set(res, clientMeta);

  const attachWithCommittedSnapshot = () => {
    if (attached || res.destroyed || res.writableEnded || !sseClients.has(res)) {
      cleanupWaiters();
      return true;
    }
    const handle = openCommittedReadDb(db);
    if (!handle) {
      deferredOnTx = true;
      return false;
    }
    attached = true;
    cleanupWaiters();
    try {
      const rdb = handle.reader;
      // Snapshot committed DB tip so paginated catch-up & live handoff never leak uncommitted rows!
      const tipEventId = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
      const tipLogId = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
      replayDashboardEvents(res, rdb, lastHdr, { tipEventId, tipLogId, deferredOnTx, acceptEvTip, acceptLogTip });
      onFirstReadyClient(tipEventId, tipLogId);
      clientMeta.ready = true;
      res.write(`id: e${tipEventId}-l${tipLogId}\ndata: ${JSON.stringify({ type: 'hello', cursor: `e${tipEventId}-l${tipLogId}`, event_tip: tipEventId, log_tip: tipLogId, at: new Date().toISOString() })}\n\n`);
      startDbRelay();
    } finally {
      handle.close();
    }
    return true;
  };

  req.on('close', () => {
    cleanupWaiters();
    clearInterval(hb);
    sseClients.delete(res);
  });
  if (!attachWithCommittedSnapshot()) {
    unsubTx = onDbTransactionSettled(db, attachWithCommittedSnapshot);
    fallbackTimer = setInterval(attachWithCommittedSnapshot, 50);
    fallbackTimer.unref();
  }
}

function replayDashboardEvents(res, rdb, lastHdr, { tipEventId, tipLogId, deferredOnTx, acceptEvTip, acceptLogTip }) {
  let sinceEv = null;
  let sinceLog = null;
  const dualMatch = /^e(\d+)-l(\d+)$/.exec(lastHdr);
  const singleMatch = /^(ev|log)-(\d+)$/.exec(lastHdr);
  if (dualMatch) {
    sinceEv = Number(dualMatch[1]);
    sinceLog = Number(dualMatch[2]);
  } else if (singleMatch) {
    if (singleMatch[1] === 'ev') {
      sinceEv = Number(singleMatch[2]);
      const evAnchor = rdb.prepare('SELECT created_at FROM events WHERE id = ?').get(sinceEv);
      if (evAnchor?.created_at) {
        sinceLog = Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs WHERE created_at < ?').get(evAnchor.created_at)?.m || 0);
      } else {
        sinceLog = tipLogId;
      }
    } else {
      sinceLog = Number(singleMatch[2]);
      sinceEv = tipEventId;
    }
  }
  if (sinceEv === null && sinceLog === null && deferredOnTx) {
    sinceEv = acceptEvTip !== null ? acceptEvTip : tipEventId;
    sinceLog = acceptLogTip !== null ? acceptLogTip : tipLogId;
  }
  if (sinceEv !== null || sinceLog !== null) {
    const MAX_REPLAY_ROWS = 2000;
    let curEv = sinceEv ?? tipEventId;
    let curLog = sinceLog ?? tipLogId;
    let frames = '';
    let resetReason = null;
    const flushFrames = () => {
      const pending = frames;
      frames = '';
      if (pending) res.write(pending);
    };
    const enqueueFrame = (payload) => {
      frames += streamFrame(payload, `e${curEv}-l${curLog}`);
      if (frames.length >= 16384) flushFrames();
    };
    try {
      const prepare = rdb.prepare.bind(rdb);
      const events = readStreamRange(prepare, 'events', curEv, tipEventId, MAX_REPLAY_ROWS);
      for (const ev of events) {
        curEv = ev.id;
        enqueueFrame(eventStreamPayload(ev));
      }
      for (const lg of readStreamRange(prepare, 'task_logs', curLog, tipLogId, MAX_REPLAY_ROWS - events.length)) {
        curLog = lg.id;
        enqueueFrame(logStreamPayload(lg));
      }
      if (curEv < tipEventId || curLog < tipLogId) resetReason = 'replay_cap_exceeded';
    } catch {
      resetReason = 'replay_read_error';
    }
    try {
      flushFrames();
      if (resetReason) {
        res.write(streamFrame({ type: 'sync.reset', reason: resetReason, at: new Date().toISOString() },
          `e${tipEventId}-l${tipLogId}`));
      }
    } catch { /* client disconnected during replay */ }
  }
}
