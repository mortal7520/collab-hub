import { getBusStreamKey, getCommittedMemorySnapshot, openCommittedReadDb, publishRemoteBusEvents } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import { subscribeDashboardEvents } from './dashboard-event-subscribe.mjs';
import { eventStreamPayload, logStreamPayload, MAX_SSE_BACKPRESSURE_BYTES, MAX_SSE_CLIENTS, readStreamRange, streamFrame } from './dashboard-event-frames.mjs';

// Coordinates remote DB tailing onto shared hubBus across multiple Dashboard instances for one DB stream.
const STREAM_RELAY_STATE = new Map();

export function createDashboardEventStream(db, { sendJson, baseHeaders, isClosing, readCommitted }) {
  const sseClients = new Map(); // res -> { hb, ready, kind, cleanupWaiters }

  const registerSseClient = (res, { onCleanup = null, hb = null, kind = 'ag-ui' } = {}) => {
    if (isClosing() || sseClients.size >= MAX_SSE_CLIENTS) return null;
    const meta = { hb, ready: kind !== 'ag-ui', kind, cleanupWaiters: onCleanup };
    sseClients.set(res, meta);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      sseClients.delete(res);
      if (meta.hb) {
        try { clearInterval(meta.hb); } catch {}
        meta.hb = null;
      }
    };
  };

  const dbStreamKey = getBusStreamKey(db);

  // Cross-process durable SSE cursor: tails SQLite `events` and `task_logs` written by MCP/CLI processes.
  // Tracks locally emitted IDs separately and drains unseen prior rows before advancing SSE cursors!
  let cursorsInitialized = false;
  let lastEventId = 0;
  let lastLogId = 0;
  {
    const initHandle = openCommittedReadDb(db);
    if (initHandle) {
      try {
        lastEventId = Number(initHandle.reader.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
        lastLogId = Number(initHandle.reader.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
        cursorsInitialized = true;
      } catch { /* retry on relay/connect */ } finally {
        initHandle.close();
      }
    } else {
      const snap = getCommittedMemorySnapshot(db);
      if (snap) {
        lastEventId = Number(snap.eventTip || 0);
        lastLogId = Number(snap.logTip || 0);
        cursorsInitialized = true;
      }
    }
  }
  const localEventIds = new Set();
  const localLogIds = new Set();
  let dbTailTimer = null;
  let drainingTail = false;
  const deferredLocalEvents = [];
  let flushingDeferred = false;

  let sharedStreamRelay = null;
  let relayReleased = false;
  if (dbStreamKey) {
    sharedStreamRelay = STREAM_RELAY_STATE.get(dbStreamKey);
    if (!sharedStreamRelay) {
      sharedStreamRelay = {
        refCount: 0,
        automationEvCursor: cursorsInitialized ? lastEventId : null,
        localPublishedEvIds: new Set(),
      };
      STREAM_RELAY_STATE.set(dbStreamKey, sharedStreamRelay);
    } else if (sharedStreamRelay.automationEvCursor === null && cursorsInitialized) {
      sharedStreamRelay.automationEvCursor = lastEventId;
    }
    sharedStreamRelay.refCount += 1;
  }

  const rememberLocalId = (set, id) => {
    if (!id) return;
    set.add(id);
    if (set.size > 400) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };

  const rememberLocalAutomationId = (evId) => {
    if (!sharedStreamRelay || !evId || evId <= 0) return;
    if (sharedStreamRelay.automationEvCursor !== null && evId <= sharedStreamRelay.automationEvCursor) return;
    sharedStreamRelay.localPublishedEvIds.add(evId);
    if (sharedStreamRelay.localPublishedEvIds.size > 2000) {
      const oldest = sharedStreamRelay.localPublishedEvIds.values().next().value;
      if (oldest !== undefined) sharedStreamRelay.localPublishedEvIds.delete(oldest);
    }
  };

  const advanceAutomationCursorContiguously = () => {
    if (!sharedStreamRelay || sharedStreamRelay.automationEvCursor === null) return;
    while (sharedStreamRelay.localPublishedEvIds.delete(sharedStreamRelay.automationEvCursor + 1)) {
      sharedStreamRelay.automationEvCursor += 1;
    }
  };

  const broadcastSse = (evt, sseId = null) => {
    const frame = streamFrame(evt, sseId);
    for (const [res, meta] of sseClients.entries()) {
      if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        try { meta.cleanupWaiters?.(); } catch {}
        if (meta.hb) clearInterval(meta.hb);
        sseClients.delete(res);
        try { res.destroy(); } catch {}
        continue;
      }
      if (meta.kind === 'ag-ui' || !meta.ready) continue;
      try { res.write(frame); } catch {
        try { meta.cleanupWaiters?.(); } catch {}
        if (meta.hb) clearInterval(meta.hb);
        sseClients.delete(res);
      }
    }
  };

  const deliverRemoteEventSseOnly = (ev, ssePayload = null) => {
    if (ev.id <= lastEventId) return;
    lastEventId = Math.max(lastEventId, ev.id);
    if (localEventIds.delete(ev.id)) return;
    const msg = ssePayload || eventStreamPayload(ev, true);
    broadcastSse(msg, `e${lastEventId}-l${lastLogId}`);
  };

  const publishRemoteBatchToHubBus = (evs) => {
    if (!Array.isArray(evs) || evs.length === 0) return;
    const batch = [];
    for (const ev of evs) {
      if (!ev || !(ev.id > 0)) continue;
      if (sharedStreamRelay) {
        const cur = sharedStreamRelay.automationEvCursor ?? 0;
        if (ev.id <= cur) continue;
        if (sharedStreamRelay.localPublishedEvIds.delete(ev.id)) {
          advanceAutomationCursorContiguously();
          continue;
        }
        sharedStreamRelay.automationEvCursor = ev.id;
        advanceAutomationCursorContiguously();
      }
      const ssePayload = eventStreamPayload(ev, true);
      batch.push({
        eventType: ev.event_type,
        payload: {
          ...ssePayload,
          [DB_STREAM_KEY_SYM]: dbStreamKey,
        },
      });
    }
    if (batch.length > 0) {
      publishRemoteBusEvents(db, batch);
    }
  };

  const catchUpRemoteRowsBefore = ({ beforeEventId = null, beforeLogId = null } = {}) => {
    if (drainingTail) return { ok: false, reason: 'catchup_reentrant' };
    if (!db || db.isOpen === false) return { ok: false, reason: 'db_closed' };
    const handle = openCommittedReadDb(db);
    if (!handle) return { ok: false, reason: 'committed_reader_unavailable' };
    drainingTail = true;
    try {
      const prep = handle.reader === db ? (db.__origPrepare || db.prepare.bind(db)) : handle.reader.prepare.bind(handle.reader);
      const MAX_CATCHUP = 2000;
      const MAX_AUTOMATION_CATCHUP = 20000;
      let events = [];
      let logs = [];
      let evCapExceeded = false;
      try {
        if (beforeEventId !== null) {
          const after = Math.min(lastEventId, sharedStreamRelay?.automationEvCursor ?? lastEventId);
          const through = beforeEventId - 1;
          events = readStreamRange(prep, 'events', after, through, MAX_CATCHUP);
          const cursor = events.at(-1)?.id ?? after;
          if (events.length === MAX_CATCHUP && cursor < through) {
            const extra = readStreamRange(prep, 'events', cursor, through, MAX_AUTOMATION_CATCHUP - MAX_CATCHUP);
            evCapExceeded = extra.length > 0;
            events.push(...extra);
          }
        }
        if (beforeLogId !== null) {
          if (sseClients.size > 0) logs = readStreamRange(prep, 'task_logs', lastLogId, beforeLogId - 1, MAX_CATCHUP + 1);
          else lastLogId = Math.max(lastLogId, beforeLogId - 1);
        }
      } finally {
        handle.close();
      }
      const lgCapExceeded = logs.length > MAX_CATCHUP;
      if (lgCapExceeded) logs.pop();
      for (let i = 0; i < Math.min(events.length, MAX_CATCHUP); i++) {
        deliverRemoteEventSseOnly(events[i]);
      }
      if (evCapExceeded) {
        lastEventId = Math.max(lastEventId, beforeEventId - 1);
        broadcastSse({
          type: 'sync.reset',
          reason: 'catchup_cap_exceeded',
          at: new Date().toISOString(),
        }, `e${lastEventId}-l${lastLogId}`);
      }
      for (const lg of logs) {
        lastLogId = Math.max(lastLogId, lg.id);
        if (localLogIds.delete(lg.id)) continue;
        broadcastSse(logStreamPayload(lg), `e${lastEventId}-l${lastLogId}`);
      }
      if (lgCapExceeded) {
        lastLogId = Math.max(lastLogId, beforeLogId - 1);
        broadcastSse({
          type: 'sync.reset',
          reason: 'catchup_cap_exceeded',
          at: new Date().toISOString(),
        }, `e${lastEventId}-l${lastLogId}`);
      }
      publishRemoteBatchToHubBus(events);
      return { ok: true, evCapExceeded, lgCapExceeded };
    } catch (err) {
      return { ok: false, reason: String(err?.code || 'catchup_error') };
    } finally {
      drainingTail = false;
    }
  };

  let flushDeferredLocalEvents = () => {};
  const processLocalHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    const evId = Number(evt.id || 0);
    const lgId = Number(evt.log_id || 0);
    if (evtStreamKey && evId > 0 && evId <= lastEventId) return;
    if (evtStreamKey && lgId > 0 && lgId <= lastLogId) return;
    if (evId > 0) {
      rememberLocalId(localEventIds, evId);
      rememberLocalAutomationId(evId);
      advanceAutomationCursorContiguously();
      if (cursorsInitialized && evId > lastEventId + 1) {
        const catchRes = catchUpRemoteRowsBefore({ beforeEventId: evId });
        if (!catchRes?.ok) {
          lastEventId = Math.max(lastEventId, evId - 1);
          broadcastSse({
            type: 'sync.reset',
            reason: catchRes?.reason || 'catchup_failed',
            missed_before_id: evId,
            at: new Date().toISOString(),
          }, `e${lastEventId}-l${lastLogId}`);
        }
        flushDeferredLocalEvents({ maxEventId: evId - 1 });
      }
      if (cursorsInitialized || evId > lastEventId) {
        lastEventId = Math.max(lastEventId, evId);
      }
    }
    if (lgId > 0) {
      rememberLocalId(localLogIds, lgId);
      if (cursorsInitialized && lgId > lastLogId + 1) {
        const catchLogRes = catchUpRemoteRowsBefore({ beforeLogId: lgId });
        if (!catchLogRes?.ok) {
          lastLogId = Math.max(lastLogId, lgId - 1);
          broadcastSse({
            type: 'sync.reset',
            reason: catchLogRes?.reason || 'catchup_failed',
            missed_before_log_id: lgId,
            at: new Date().toISOString(),
          }, `e${lastEventId}-l${lastLogId}`);
        }
        flushDeferredLocalEvents({ maxEventId: evId > 0 ? evId - 1 : Infinity });
      }
      if (cursorsInitialized || lgId > lastLogId) {
        lastLogId = Math.max(lastLogId, lgId);
      }
    }
    const curEv = Math.max(lastEventId, evId);
    const curLog = Math.max(lastLogId, lgId);
    const sseId = (evId || lgId) ? `e${curEv}-l${curLog}` : null;
    broadcastSse(evt, sseId);
    if (!flushingDeferred && deferredLocalEvents.length > 0 && !drainingTail) {
      flushDeferredLocalEvents();
    }
  };

  flushDeferredLocalEvents = ({ maxEventId = Infinity } = {}) => {
    if (flushingDeferred || drainingTail || deferredLocalEvents.length === 0) return;
    flushingDeferred = true;
    try {
      while (!drainingTail && deferredLocalEvents.length > 0) {
        let nextIdx = -1;
        if (maxEventId === Infinity) {
          nextIdx = 0;
        } else {
          for (let i = 0; i < deferredLocalEvents.length; i += 1) {
            const candidateEvId = Number(deferredLocalEvents[i]?.id || 0);
            if (candidateEvId > 0 && candidateEvId <= maxEventId) {
              nextIdx = i;
              break;
            }
          }
        }
        if (nextIdx === -1) break;
        const [nextEvt] = deferredLocalEvents.splice(nextIdx, 1);
        processLocalHubEvent(nextEvt);
      }
    } finally {
      flushingDeferred = false;
    }
  };

  const startDbRelay = () => {
    if (isClosing() || dbTailTimer) return;
    let lastTickMs = 0;
    dbTailTimer = setInterval(() => {
      if (drainingTail) return;
      try {
        if (db.isOpen === false || db.isTransaction) return;
      } catch {
        return;
      }
      const nowMs = Date.now();
      // Poll rapidly (450ms) when live SSE clients are attached; otherwise poll every 2000ms for cross-process webhooks & event triggers
      const intervalMs = sseClients.size > 0 ? 450 : 2000;
      if (nowMs - lastTickMs < intervalMs) return;
      lastTickMs = nowMs;
      drainingTail = true;
      try {
        if (!cursorsInitialized) {
          lastEventId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
          lastLogId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
          cursorsInitialized = true;
          if (sharedStreamRelay && sharedStreamRelay.automationEvCursor === null) {
            sharedStreamRelay.automationEvCursor = lastEventId;
          }
          return;
        }
        const minEvCursor = (sharedStreamRelay && sharedStreamRelay.automationEvCursor !== null)
          ? Math.min(lastEventId, sharedStreamRelay.automationEvCursor)
          : lastEventId;
        const newEvents = db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 200').all(minEvCursor);
        for (const ev of newEvents) {
          deliverRemoteEventSseOnly(ev);
        }
        if (newEvents.length > 0) {
          publishRemoteBatchToHubBus(newEvents);
        }
        if (sseClients.size > 0) {
          const newLogs = db.prepare('SELECT * FROM task_logs WHERE id > ? ORDER BY id ASC LIMIT 200').all(lastLogId);
          for (const lg of newLogs) {
            lastLogId = Math.max(lastLogId, lg.id);
            if (localLogIds.delete(lg.id)) continue;
            broadcastSse(logStreamPayload(lg), `e${lastEventId}-l${lastLogId}`);
          }
        } else {
          const maxLog = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
          if (maxLog > lastLogId) lastLogId = maxLog;
        }
      } catch { /* best-effort */ } finally {
        drainingTail = false;
        flushDeferredLocalEvents();
      }
    }, 450);
    dbTailTimer.unref();
  };
  startDbRelay();

  const onHubEvent = (evt) => {
    const evtStreamKey = evt?.[DB_STREAM_KEY_SYM] || null;
    if (evtStreamKey && dbStreamKey && evtStreamKey !== dbStreamKey) {
      return;
    }
    if (evt?.remote_replayed) {
      return;
    }
    const evId = Number(evt?.id || 0);
    if (evId > 0) rememberLocalAutomationId(evId);
    if (drainingTail) {
      deferredLocalEvents.push(evt);
      return;
    }
    processLocalHubEvent(evt);
  };
  hubBus.on('hub-event', onHubEvent);


  function onFirstReadyClient(tipEventId, tipLogId) {
    if ([...sseClients.values()].some((meta) => meta.ready)) return;
    lastEventId = Math.max(lastEventId, tipEventId);
    lastLogId = Math.max(lastLogId, tipLogId);
    cursorsInitialized = true;
  }

  const subscriber = { db, isClosing, sendJson, baseHeaders, sseClients, onFirstReadyClient, startDbRelay };
  const subscribe = (req, res) => subscribeDashboardEvents(req, res, subscriber);

  function recentEvents(req, res, url) {
    const lim = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 60));
    const respond = (events) => sendJson(res, 200, { count: events.length, events });
    readCommitted(req, res,
      (reader) => respond(reader.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(lim)),
      (snapshot) => respond(Array.isArray(snapshot.recentEvents) ? snapshot.recentEvents.slice(0, lim) : []));
  }

  function close(closeCommittedReads) {
    hubBus.off('hub-event', onHubEvent);
    if (sharedStreamRelay && !relayReleased) {
      relayReleased = true;
      sharedStreamRelay.refCount -= 1;
      if (sharedStreamRelay.refCount <= 0 && dbStreamKey) {
        STREAM_RELAY_STATE.delete(dbStreamKey);
      }
    }
    if (dbTailTimer) { clearInterval(dbTailTimer); dbTailTimer = null; }
    closeCommittedReads();
    for (const [res, meta] of [...sseClients.entries()]) {
      try { meta.cleanupWaiters?.(); } catch {}
      if (meta.hb) clearInterval(meta.hb);
      try { res.end(); } catch {}
    }
    sseClients.clear();
  }

  return { subscribe, recentEvents, close, registerSseClient };
}
