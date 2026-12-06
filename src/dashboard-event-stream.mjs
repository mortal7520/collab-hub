import { getBusStreamKey, getCommittedMemorySnapshot, onDbTransactionSettled, openCommittedReadDb, publishRemoteBusEvents } from './db.mjs';
import { DB_STREAM_KEY_SYM, hubBus } from './event-bus.mjs';
import {
  eventStreamPayload, isSseUnwritable, logStreamPayload, MAX_SSE_BACKPRESSURE_BYTES,
  MAX_SSE_CLIENTS, readStreamRange, SSE_RETRY_FRAME, startSseHeartbeat, streamFrame,
} from './dashboard-event-frames.mjs';
import { clampInt, nowIso } from './kernel/util.mjs';

const STREAM_RELAY_STATE = new Map();
const readMaxId = (prep, table) => Number(prep(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`).get()?.m || 0);
const rememberBounded = (set, id, cap) => { if (id) { set.add(id); if (set.size > cap) set.delete(set.values().next().value); } };

function parseReplayCursor(rdb, lastHdr, { tipEventId, tipLogId, deferredOnTx, acceptEvTip, acceptLogTip }) {
  const dual = /^e(\d+)-l(\d+)$/.exec(lastHdr);
  if (dual) return [Number(dual[1]), Number(dual[2])];
  const single = /^(ev|log)-(\d+)$/.exec(lastHdr);
  if (single) {
    if (single[1] === 'log') return [tipEventId, Number(single[2])];
    const sinceEv = Number(single[2]);
    const anchor = rdb.prepare('SELECT created_at FROM events WHERE id = ?').get(sinceEv);
    const sinceLog = anchor?.created_at ? Number(rdb.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs WHERE created_at < ?').get(anchor.created_at)?.m || 0) : tipLogId;
    return [sinceEv, sinceLog];
  }
  return deferredOnTx ? [acceptEvTip ?? tipEventId, acceptLogTip ?? tipLogId] : null;
}

function replayDashboardEvents(res, rdb, lastHdr, tips) {
  const parsed = parseReplayCursor(rdb, lastHdr, tips);
  if (!parsed) return;
  const { tipEventId, tipLogId } = tips;
  let [curEv, curLog] = parsed, frames = '', replayBytes = 0, backpressured = false, resetReason = null;

  const flushFrames = () => {
    const pending = frames;
    frames = '';
    if (!pending || backpressured) return;
    if (isSseUnwritable(res, MAX_SSE_BACKPRESSURE_BYTES) || (!res.write(pending) && isSseUnwritable(res, MAX_SSE_BACKPRESSURE_BYTES))) {
      backpressured = true;
      resetReason = 'replay_backpressure';
    }
  };
  const enqueue = (payload) => {
    if (backpressured) return false;
    const chunk = streamFrame(payload, `e${curEv}-l${curLog}`);
    if ((replayBytes += Buffer.byteLength(chunk, 'utf8')) > 2 * 1024 * 1024) { resetReason = 'replay_byte_budget_exceeded'; return false; }
    frames += chunk;
    if (frames.length >= 16384) flushFrames();
    return !backpressured;
  };
  try {
    const prepare = rdb.prepare.bind(rdb);
    let remaining = 2000;
    const drain = (table, getCur, setCur, tip, toPayload) => {
      while (remaining > 0 && getCur() < tip && !resetReason && !backpressured) {
        const page = readStreamRange(prepare, table, getCur(), tip, Math.min(250, remaining));
        if (page.length === 0) break;
        for (const row of page) { setCur(row.id); remaining -= 1; if (!enqueue(toPayload(row))) break; }
        if (page.length < 250) break;
      }
    };
    drain('events', () => curEv, (v) => { curEv = v; }, tipEventId, (ev) => eventStreamPayload(ev));
    drain('task_logs', () => curLog, (v) => { curLog = v; }, tipLogId, logStreamPayload);
    if (!resetReason && (curEv < tipEventId || curLog < tipLogId)) resetReason = 'replay_cap_exceeded';
  } catch { resetReason = 'replay_read_error'; }
  try {
    flushFrames();
    if (resetReason && !isSseUnwritable(res, MAX_SSE_BACKPRESSURE_BYTES)) res.write(streamFrame({ type: 'sync.reset', reason: resetReason, at: nowIso() }, `e${tipEventId}-l${tipLogId}`));
    else if (backpressured && !res.destroyed && !res.writableEnded) res.destroy();
  } catch { /* client disconnected during replay */ }
}

export function createCommittedReader(db, sendJson) {
  const waiters = new Set();
  function waitUntilSettled(req, tryRun, onAbort = null) {
    let settled = false, unsub = () => { /* noop */ }, timer = null;
    const cleanup = (abort = false) => {
      if (settled) return;
      settled = true; unsub(); unsub = () => { /* noop */ };
      if (timer) { clearInterval(timer); timer = null; }
      waiters.delete(entry);
      if (abort) onAbort?.();
    };
    const tick = () => { if (!settled && tryRun()) cleanup(false); };
    const entry = { cleanup };
    waiters.add(entry);
    req.on('close', () => cleanup(false));
    unsub = onDbTransactionSettled(db, tick);
    timer = setInterval(tick, 50).unref();
    return () => cleanup(false);
  }
  function readCommitted(req, res, readFromDb, readFromSnapshot) {
    const respond = () => {
      const handle = openCommittedReadDb(db);
      if (handle) { try { readFromDb(handle.reader); } finally { handle.close(); } return true; }
      const snap = getCommittedMemorySnapshot(db);
      return snap ? (readFromSnapshot(snap), true) : false;
    };
    if (!db || db.isOpen === false) { if (!res.destroyed && !res.writableEnded) sendJson(res, 503, { error: 'Database closed' }); return; }
    if (!respond()) waitUntilSettled(req, () => res.destroyed || res.writableEnded || respond(), () => { if (!res.destroyed && !res.writableEnded) sendJson(res, 503, { error: 'Server shutting down' }); });
  }
  const close = () => { for (const w of [...waiters]) try { w.cleanup(true); } catch { /* ignore */ } waiters.clear(); };
  return { readCommitted, waitUntilSettled, close };
}

export function createDashboardEventStream(db, { sendJson, baseHeaders, isClosing, committed }) {
  const { readCommitted, waitUntilSettled } = committed;
  const sseClients = new Map(), dbStreamKey = getBusStreamKey(db);
  const localEv = new Set(), localLog = new Set(), deferred = [];
  const st = { init: false, ev: 0, lg: 0, timer: null, draining: false, flushing: false, released: false };

  const readTips = (prep) => [readMaxId(prep, 'events'), readMaxId(prep, 'task_logs')];
  const initFromPrep = (prep) => { [st.ev, st.lg] = readTips(prep); st.init = true; };
  const initHandle = openCommittedReadDb(db);
  if (initHandle) { try { initFromPrep(initHandle.reader.prepare.bind(initHandle.reader)); } catch { /* retry */ } finally { initHandle.close(); } }
  else { const snap = getCommittedMemorySnapshot(db); if (snap) { st.ev = Number(snap.eventTip || 0); st.lg = Number(snap.logTip || 0); st.init = true; } }

  let relay = null;
  if (dbStreamKey) {
    relay = STREAM_RELAY_STATE.get(dbStreamKey) || STREAM_RELAY_STATE.set(dbStreamKey, { refCount: 0, automationEvCursor: st.init ? st.ev : null, localPublishedEvIds: new Set() }).get(dbStreamKey);
    if (relay.automationEvCursor === null && st.init) relay.automationEvCursor = st.ev;
    relay.refCount += 1;
  }

  const cursorTag = (ev = st.ev, lg = st.lg) => `e${ev}-l${lg}`;
  const rememberAuto = (id) => { if (relay && id > 0 && (relay.automationEvCursor === null || id > relay.automationEvCursor)) rememberBounded(relay.localPublishedEvIds, id, 2000); };
  const advanceAuto = () => { while (relay?.automationEvCursor != null && relay.localPublishedEvIds.delete(relay.automationEvCursor + 1)) relay.automationEvCursor += 1; };
  const evictClient = (res, meta, action = null) => {
    try { meta?.cleanupWaiters?.(); } catch { /* release slot */ }
    if (meta?.hb) { clearInterval(meta.hb); meta.hb = null; }
    sseClients.delete(res);
    if (action) try { res[action](); } catch { /* closing */ }
  };
  const broadcastSse = (evt, sseId = null) => {
    const frame = streamFrame(evt, sseId);
    for (const [res, meta] of sseClients.entries()) {
      const drop = isSseUnwritable(res);
      if (!drop) {
        if (meta.kind === 'ag-ui' || !meta.ready) continue;
        try { res.write(frame); continue; } catch { /* fanout disconnect */ }
      }
      evictClient(res, meta, drop ? 'destroy' : null);
    }
  };
  const emitReset = (reason, extra = null) => broadcastSse({ type: 'sync.reset', reason, ...extra, at: nowIso() }, cursorTag());

  const deliverRemoteEvents = (evs, sseLimit = evs.length) => {
    const batch = [];
    for (let i = 0; i < evs.length; i += 1) {
      const ev = evs[i];
      if (!ev || !(ev.id > 0)) continue;
      let payload = null;
      if (i < sseLimit && ev.id > st.ev) { st.ev = ev.id; if (!localEv.delete(ev.id)) { payload = eventStreamPayload(ev, true); broadcastSse(payload, cursorTag()); } }
      if (relay) {
        if (ev.id <= (relay.automationEvCursor ?? 0)) continue;
        if (relay.localPublishedEvIds.delete(ev.id)) { advanceAuto(); continue; }
        relay.automationEvCursor = ev.id;
        advanceAuto();
      }
      batch.push({ eventType: ev.event_type, payload: { ...(payload || eventStreamPayload(ev, true)), [DB_STREAM_KEY_SYM]: dbStreamKey } });
    }
    if (batch.length > 0) publishRemoteBusEvents(db, batch);
  };
  const deliverRemoteLogs = (logs) => { for (const lg of logs) { st.lg = Math.max(st.lg, lg.id); if (!localLog.delete(lg.id)) broadcastSse(logStreamPayload(lg), cursorTag()); } };

  const catchUpBefore = ({ beforeEventId = null, beforeLogId = null } = {}) => {
    if (st.draining) return { ok: false, reason: 'catchup_reentrant' };
    if (!db || db.isOpen === false) return { ok: false, reason: 'db_closed' };
    const handle = openCommittedReadDb(db);
    if (!handle) return { ok: false, reason: 'committed_reader_unavailable' };
    st.draining = true;
    try {
      const prep = handle.reader === db ? (db.__origPrepare || db.prepare.bind(db)) : handle.reader.prepare.bind(handle.reader);
      let events = [], logs = [], evCap = false;
      try {
        if (beforeEventId !== null) {
          const after = Math.min(st.ev, relay?.automationEvCursor ?? st.ev);
          events = readStreamRange(prep, 'events', after, beforeEventId - 1, 2000);
          const cur = events.at(-1)?.id ?? after;
          if (events.length === 2000 && cur < beforeEventId - 1) {
            const extra = readStreamRange(prep, 'events', cur, beforeEventId - 1, 18000);
            evCap = extra.length > 0;
            events.push(...extra);
          }
        }
        if (beforeLogId !== null) {
          if (sseClients.size > 0) logs = readStreamRange(prep, 'task_logs', st.lg, beforeLogId - 1, 2001);
          else st.lg = Math.max(st.lg, beforeLogId - 1);
        }
      } finally { handle.close(); }
      const lgCap = logs.length > 2000;
      if (lgCap) logs.pop();
      deliverRemoteEvents(events, 2000);
      if (evCap) { st.ev = Math.max(st.ev, beforeEventId - 1); emitReset('catchup_cap_exceeded'); }
      deliverRemoteLogs(logs);
      if (lgCap) { st.lg = Math.max(st.lg, beforeLogId - 1); emitReset('catchup_cap_exceeded'); }
      return { ok: true, evCapExceeded: evCap, lgCapExceeded: lgCap };
    } catch (err) { return { ok: false, reason: String(err?.code || 'catchup_error') }; } finally { st.draining = false; }
  };

  let flushDeferred = () => { /* bound below */ };
  const handleGap = (isEv, id, flushCap) => {
    const field = isEv ? 'ev' : 'lg';
    if (st.init && id > st[field] + 1) {
      const res = catchUpBefore(isEv ? { beforeEventId: id } : { beforeLogId: id });
      if (!res?.ok) { st[field] = Math.max(st[field], id - 1); emitReset(res?.reason || 'catchup_failed', isEv ? { missed_before_id: id } : { missed_before_log_id: id }); }
      flushDeferred({ maxEventId: flushCap });
    }
    if (st.init || id > st[field]) st[field] = Math.max(st[field], id);
  };
  const processLocalHubEvent = (evt) => {
    const evtKey = evt?.[DB_STREAM_KEY_SYM] || null, evId = Number(evt.id || 0), lgId = Number(evt.log_id || 0);
    if (evtKey && ((evId > 0 && evId <= st.ev) || (lgId > 0 && lgId <= st.lg))) return;
    if (evId > 0) { rememberBounded(localEv, evId, 400); rememberAuto(evId); advanceAuto(); handleGap(true, evId, evId - 1); }
    if (lgId > 0) { rememberBounded(localLog, lgId, 400); handleGap(false, lgId, evId > 0 ? evId - 1 : Infinity); }
    broadcastSse(evt, (evId || lgId) ? cursorTag(Math.max(st.ev, evId), Math.max(st.lg, lgId)) : null);
    if (!st.flushing && deferred.length > 0 && !st.draining) flushDeferred();
  };
  flushDeferred = ({ maxEventId = Infinity } = {}) => {
    if (st.flushing || st.draining || deferred.length === 0) return;
    st.flushing = true;
    try {
      while (!st.draining && deferred.length > 0) {
        const idx = maxEventId === Infinity ? 0 : deferred.findIndex((e) => Number(e?.id || 0) > 0 && Number(e.id) <= maxEventId);
        if (idx === -1) break;
        processLocalHubEvent(deferred.splice(idx, 1)[0]);
      }
    } finally { st.flushing = false; }
  };

  const startDbRelay = () => {
    if (isClosing() || st.timer) return;
    let lastTick = 0;
    st.timer = setInterval(() => {
      if (st.draining) return;
      try { if (db.isOpen === false || db.isTransaction) return; } catch { return; }
      const nowMs = Date.now();
      if (nowMs - lastTick < (sseClients.size > 0 ? 450 : 2000)) return;
      lastTick = nowMs;
      st.draining = true;
      try {
        const prep = db.prepare.bind(db);
        if (!st.init) { initFromPrep(prep); if (relay && relay.automationEvCursor === null) relay.automationEvCursor = st.ev; return; }
        const minEv = relay?.automationEvCursor != null ? Math.min(st.ev, relay.automationEvCursor) : st.ev;
        deliverRemoteEvents(prep('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 200').all(minEv));
        if (sseClients.size > 0) deliverRemoteLogs(prep('SELECT * FROM task_logs WHERE id > ? ORDER BY id ASC LIMIT 200').all(st.lg));
        else st.lg = Math.max(st.lg, readMaxId(prep, 'task_logs'));
      } catch { /* best-effort */ } finally { st.draining = false; flushDeferred(); }
    }, 450).unref();
  };
  startDbRelay();

  const onHubEvent = (evt) => {
    const evtKey = evt?.[DB_STREAM_KEY_SYM] || null;
    if ((evtKey && dbStreamKey && evtKey !== dbStreamKey) || evt?.remote_replayed) return;
    if (Number(evt?.id || 0) > 0) rememberAuto(Number(evt.id));
    if (st.draining) deferred.push(evt);
    else processLocalHubEvent(evt);
  };
  hubBus.on('hub-event', onHubEvent);

  const registerSseClient = (res, { onCleanup = null, hb = null, kind = 'ag-ui' } = {}) => {
    if (isClosing() || sseClients.size >= MAX_SSE_CLIENTS) return null;
    const meta = { hb, ready: kind !== 'ag-ui', kind, cleanupWaiters: onCleanup };
    sseClients.set(res, meta);
    let released = false;
    return () => { if (!released) { released = true; meta.cleanupWaiters = null; evictClient(res, meta); } };
  };

  function subscribe(req, res) {
    if (isClosing() || sseClients.size >= MAX_SSE_CLIENTS) { sendJson(res, 503, { error: isClosing() ? 'Server shutting down' : 'Too many SSE subscribers' }); return; }
    res.writeHead(200, { ...baseHeaders, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    res.write(streamFrame({ type: 'connected', at: nowIso() }));
    try { res.write(SSE_RETRY_FRAME); } catch { /* prelude disconnect */ }
    const hb = startSseHeartbeat((frame) => {
      if (isSseUnwritable(res, MAX_SSE_BACKPRESSURE_BYTES)) { try { if (!res.destroyed && !res.writableEnded) res.destroy(); } catch { /* ignore */ } }
      else { try { res.write(frame); } catch { /* heartbeat disconnect */ } }
    });
    const lastHdr = String(req.headers['last-event-id'] || '').trim(), memSnap = db.isTransaction ? getCommittedMemorySnapshot(db) : null;
    let deferredOnTx = false, attached = false;
    const meta = { hb, ready: false, cleanupWaiters: () => { /* noop */ } };
    sseClients.set(res, meta);
    const attach = () => {
      if (attached || res.destroyed || res.writableEnded || !sseClients.has(res)) return true;
      const handle = openCommittedReadDb(db);
      if (!handle) { deferredOnTx = true; return false; }
      attached = true;
      try {
        const [tipEventId, tipLogId] = readTips(handle.reader.prepare.bind(handle.reader));
        replayDashboardEvents(res, handle.reader, lastHdr, { tipEventId, tipLogId, deferredOnTx, acceptEvTip: memSnap ? Number(memSnap.eventTip || 0) : null, acceptLogTip: memSnap ? Number(memSnap.logTip || 0) : null });
        if (![...sseClients.values()].some((m) => m.ready)) { st.ev = Math.max(st.ev, tipEventId); st.lg = Math.max(st.lg, tipLogId); st.init = true; }
        meta.ready = true;
        const cursor = cursorTag(tipEventId, tipLogId);
        res.write(streamFrame({ type: 'hello', cursor, event_tip: tipEventId, log_tip: tipLogId, at: nowIso() }, cursor));
        startDbRelay();
      } finally { handle.close(); }
      return true;
    };
    req.on('close', () => evictClient(res, meta));
    if (!attach()) meta.cleanupWaiters = waitUntilSettled(req, attach);
  }

  function recentEvents(req, res, url) {
    const lim = clampInt(url.searchParams.get('limit'), 1, 200, 60);
    const respond = (events) => sendJson(res, 200, { count: events.length, events });
    readCommitted(req, res, (r) => respond(r.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(lim)), (s) => respond(Array.isArray(s.recentEvents) ? s.recentEvents.slice(0, lim) : []));
  }

  function close() {
    hubBus.off('hub-event', onHubEvent);
    if (relay && !st.released) { st.released = true; if ((relay.refCount -= 1) <= 0 && dbStreamKey) STREAM_RELAY_STATE.delete(dbStreamKey); }
    if (st.timer) { clearInterval(st.timer); st.timer = null; }
    committed.close();
    for (const [res, meta] of [...sseClients.entries()]) evictClient(res, meta, 'end');
  }

  return { subscribe, recentEvents, close, registerSseClient };
}
