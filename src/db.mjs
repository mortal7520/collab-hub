import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { DB_PATH, DESKTOP_FRESHNESS_TTL_MS, MEMBERS, assertValidAgentId } from './config.mjs';
import { DB_STREAM_KEY_SYM, hubBus, setAuditEventLogger } from './event-bus.mjs';
import { ensureRecipesTable } from './recipes.mjs';
import { ensureAgentsTable, listAgents } from './registry.mjs';
import { createWslNativeDbSnapshot } from './native-db-snapshot.mjs';
import { canonicalCasePath, isSqliteMemoryTarget, listRestoreJournalEntries, parseSqliteTarget, validateRestoreJournalMetadata } from './kernel/contracts.mjs';

const PENDING_TX_EVENTS = new WeakMap();
const PENDING_TX_LOGS = new WeakMap();
const DB_TX_SETTLED_LISTENERS = new WeakMap();
const QUERY_CACHE_CONTEXTS = new WeakMap();
// Per-persistent-DB-stream serialized bus state (shared across connections to the same SQLite file;
// isolated per handle for :memory: DBs). Holds ONLY verified committed events and task logs.
const STREAM_BUS_STATE = new Map();
let nextBusSeq = 0;

export function getBusStreamKey(db) {
  if (!db) return null;
  if (!isMemoryDbPath(db.__collabHubPath) && db.__collabHubCanonicalPath && db.__collabHubCanonicalPath !== ':memory:') {
    return `file:${db.__collabHubCanonicalPath}`;
  }
  if (!db.__collabHubMemStreamKey) {
    db.__collabHubMemStreamKey = `mem:${randomUUID()}`;
  }
  return db.__collabHubMemStreamKey;
}

function getOrCreateStreamBusState(streamKey) {
  let state = STREAM_BUS_STATE.get(streamKey);
  if (!state) {
    state = {
      flushing: false,
      events: [],
      eventHead: 0,
      eventsDirty: false,
      logs: [],
      logHead: 0,
      logsDirty: false,
    };
    STREAM_BUS_STATE.set(streamKey, state);
  }
  return state;
}

function isStreamBusStateIdle(state) {
  return !state || (state.eventHead >= state.events.length && state.logHead >= state.logs.length);
}

function compareEventItems(a, b) {
  const ida = Number(a.payload?.id || 0);
  const idb = Number(b.payload?.id || 0);
  if (ida > 0 && idb > 0 && ida !== idb) return ida - idb;
  return a._seq - b._seq;
}

function compareLogItems(a, b) {
  const ida = Number(a.payload?.log_id || 0);
  const idb = Number(b.payload?.log_id || 0);
  if (ida > 0 && idb > 0 && ida !== idb) return ida - idb;
  return a._seq - b._seq;
}

function pushStreamEvent(state, item) {
  const entry = { eventType: item.eventType, payload: item.payload, _seq: ++nextBusSeq };
  if (state.events.length > state.eventHead) {
    const prevId = Number(state.events[state.events.length - 1].payload?.id || 0);
    const nextId = Number(entry.payload?.id || 0);
    if (prevId > 0 && nextId > 0 && nextId < prevId) {
      state.eventsDirty = true;
    }
  }
  state.events.push(entry);
}

function pushStreamLog(state, item) {
  const entry = { eventType: 'task.log', payload: item.payload, _seq: ++nextBusSeq };
  if (state.logs.length > state.logHead) {
    const prevId = Number(state.logs[state.logs.length - 1].payload?.log_id || 0);
    const nextId = Number(entry.payload?.log_id || 0);
    if (prevId > 0 && nextId > 0 && nextId < prevId) {
      state.logsDirty = true;
    }
  }
  state.logs.push(entry);
}

const SQL_WS_OR_COMMENT = String.raw`(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)`;
const SQL_LEADING_TRIVIA = String.raw`(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)`;
const TX_START_RE = new RegExp(`^${SQL_LEADING_TRIVIA}*(?:BEGIN|SAVEPOINT)\\b`, 'i');
const TX_END_RE = new RegExp(`^${SQL_LEADING_TRIVIA}*(?:COMMIT|END(?:${SQL_WS_OR_COMMENT}+TRANSACTION)?|ROLLBACK|RELEASE)\\b`, 'i');
const DEFINITELY_READ_ONLY_RE = new RegExp(
  `^${SQL_LEADING_TRIVIA}*(?:(?:SELECT|EXPLAIN|VALUES)\\b|PRAGMA${SQL_WS_OR_COMMENT}+(?:data_version|table_info|user_version|quick_check|integrity_check)\\b(?!${SQL_WS_OR_COMMENT}*=))`,
  'i',
);

function isTxStartSql(sql) {
  return TX_START_RE.test(String(sql || ''));
}

function isTxEndSql(sql) {
  return TX_END_RE.test(String(sql || ''));
}

function isTxControlSql(sql) {
  return isTxStartSql(sql) || isTxEndSql(sql);
}

function isDefinitelyReadOnlySql(sql) {
  const raw = String(sql || '');
  if (raw === 'PRAGMA temp.schema_version') return true;
  const stmts = raw.includes(';') ? splitSqlStatements(raw, { requireTxKeyword: false }) : [raw];
  const nonEmpty = stmts.filter((s) => hasNonTriviaSql(s));
  if (nonEmpty.length === 0) return true;
  return nonEmpty.every((s) => DEFINITELY_READ_ONLY_RE.test(s));
}

const TRIGGER_BODY_START_WORDS = new Set(['SELECT', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'WITH', 'VALUES']);

function peekNextSqlWord(s, fromIdx) {
  let k = fromIdx;
  while (k < s.length) {
    const c = s[k];
    if (/\s/.test(c)) {
      k += 1;
      continue;
    }
    if (c === '-' && s[k + 1] === '-') {
      const nl = s.indexOf('\n', k + 2);
      k = nl === -1 ? s.length : nl + 1;
      continue;
    }
    if (c === '/' && s[k + 1] === '*') {
      const endC = s.indexOf('*/', k + 2);
      k = endC === -1 ? s.length : endC + 2;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let m = k + 1;
      while (m < s.length && /[A-Za-z0-9_$]/.test(s[m])) m += 1;
      return s.slice(k, m).toUpperCase();
    }
    return '';
  }
  return '';
}

function hasNonTriviaSql(piece) {
  return String(piece || '')
    .replace(/--[^\n]*(?:\n|$)/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/;/g, '')
    .trim().length > 0;
}

function splitSqlForTxBoundaries(sql) {
  return splitSqlStatements(sql, { requireTxKeyword: true });
}

function splitSqlStatements(sql, { requireTxKeyword = true } = {}) {
  const s = String(sql || '');
  if (!s.includes(';') || (requireTxKeyword && !/\b(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END)\b/i.test(s))) {
    return [s];
  }
  const chunks = [];
  let start = 0;
  let inTrigger = false;
  let triggerHasBegin = false;
  let seenTriggerOn = false;
  let parenDepth = 0;
  let prevToken = '';
  let stmtHeaderWords = [];
  let bodyTokenCount = 0;
  let bodyFirstWord = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && s[i + 1] === '-') {
      const nl = s.indexOf('\n', i + 2);
      i = nl === -1 ? s.length : nl + 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const endC = s.indexOf('*/', i + 2);
      i = endC === -1 ? s.length : endC + 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < s.length) {
        if (s[i] === q) {
          if (s[i + 1] === q) { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      if (stmtHeaderWords.length < 3) stmtHeaderWords.push('<QUOTED>');
      if (inTrigger && triggerHasBegin) {
        bodyTokenCount += 1;
        bodyFirstWord = '';
      }
      prevToken = '<QUOTED>';
      continue;
    }
    if (ch === '[') {
      const endB = s.indexOf(']', i + 1);
      i = endB === -1 ? s.length : endB + 1;
      if (stmtHeaderWords.length < 3) stmtHeaderWords.push('<QUOTED>');
      if (inTrigger && triggerHasBegin) {
        bodyTokenCount += 1;
        bodyFirstWord = '';
      }
      prevToken = '<QUOTED>';
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j += 1;
      const word = s.slice(i, j).toUpperCase();
      if (stmtHeaderWords.length < 3) {
        stmtHeaderWords.push(word);
        if (
          stmtHeaderWords[0] === 'CREATE'
          && (
            stmtHeaderWords[1] === 'TRIGGER'
            || ((stmtHeaderWords[1] === 'TEMP' || stmtHeaderWords[1] === 'TEMPORARY') && stmtHeaderWords[2] === 'TRIGGER')
          )
        ) {
          inTrigger = true;
          triggerHasBegin = false;
          seenTriggerOn = false;
          bodyTokenCount = 0;
          bodyFirstWord = '';
        }
      }
      if (inTrigger) {
        if (!triggerHasBegin) {
          if (word === 'ON' && parenDepth === 0 && prevToken !== '.') {
            seenTriggerOn = true;
          } else if (
            word === 'BEGIN'
            && seenTriggerOn
            && parenDepth === 0
            && prevToken !== '.'
            && TRIGGER_BODY_START_WORDS.has(peekNextSqlWord(s, j))
          ) {
            triggerHasBegin = true;
            bodyTokenCount = 0;
            bodyFirstWord = '';
          }
        } else {
          bodyTokenCount += 1;
          bodyFirstWord = bodyTokenCount === 1 ? word : '';
        }
      }
      prevToken = word;
      i = j;
      continue;
    }
    if (ch === ';') {
      const isTriggerClosingEnd = inTrigger && triggerHasBegin && parenDepth === 0 && bodyTokenCount === 1 && bodyFirstWord === 'END';
      if (!inTrigger || isTriggerClosingEnd) {
        const piece = s.slice(start, i).trim();
        if (hasNonTriviaSql(piece)) chunks.push(piece);
        start = i + 1;
        inTrigger = false;
        triggerHasBegin = false;
        seenTriggerOn = false;
        parenDepth = 0;
        prevToken = '';
        stmtHeaderWords = [];
        bodyTokenCount = 0;
        bodyFirstWord = '';
      } else {
        bodyTokenCount = 0;
        bodyFirstWord = '';
        prevToken = ';';
      }
      i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    if (stmtHeaderWords.length < 3) stmtHeaderWords.push(ch);
    if (inTrigger && triggerHasBegin) {
      bodyTokenCount += 1;
      bodyFirstWord = '';
    }
    prevToken = ch;
    i += 1;
  }
  const tail = s.slice(start).trim();
  if (hasNonTriviaSql(tail)) chunks.push(tail);
  return chunks.length > 0 ? chunks : [s];
}

function isMemoryDbPath(dbPath) {
  return !dbPath || isSqliteMemoryTarget(dbPath);
}

export function canonicalFilePath(filePath) {
  if (!filePath) return ':memory:';
  const parsed = parseSqliteTarget(filePath);
  if (parsed.isMemory || !parsed.backingPath) return ':memory:';
  return canonicalCasePath(parsed.backingPath);
}

function readMemoryTotalChanges(db) {
  try {
    if (!db || db.isOpen === false) return -1;
    const prep = db.__origPrepare || db.prepare.bind(db);
    return Number(prep('SELECT total_changes() AS c').get()?.c ?? -1);
  } catch {
    return -1;
  }
}

function refreshCommittedTips(db) {
  try {
    if (!db || db.isOpen === false || db.isTransaction) return;
    const prep = db.__origPrepare || db.prepare.bind(db);
    db.__committedEventTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
    db.__committedLogTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
  } catch { /* ignore before tables initialized */ }
}

function captureMemoryCommittedSnapshot(db) {
  try {
    const prep = db.__origPrepare || db.prepare.bind(db);
    const totalChanges = readMemoryTotalChanges(db);
    const eventTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
    const logTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
    const recentEvents = prep('SELECT * FROM events ORDER BY id DESC LIMIT 200').all().map((r) => ({ ...r }));
    const eventsByTask = new Map();
    const taskEventRows = prep(`
      SELECT id, task_id, event_type, actor, payload_json, created_at
      FROM (
        SELECT id, task_id, event_type, actor, payload_json, created_at,
               ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY id DESC) AS __rn
        FROM events
        WHERE task_id IS NOT NULL
      )
      WHERE __rn <= 40
      ORDER BY id DESC
    `).all();
    for (const r of taskEventRows) {
      let arr = eventsByTask.get(r.task_id);
      if (!arr) {
        arr = [];
        eventsByTask.set(r.task_id, arr);
      }
      arr.push({
        id: r.id,
        task_id: r.task_id,
        event_type: r.event_type,
        actor: r.actor,
        payload_json: r.payload_json,
        created_at: r.created_at,
      });
    }
    const logsByTask = new Map();
    const taskLogRows = prep(`
      SELECT id, task_id, stream, text, created_at
      FROM (
        SELECT id, task_id, stream, text, created_at,
               ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY id DESC) AS __rn
        FROM task_logs
      )
      WHERE __rn <= 200
      ORDER BY id ASC
    `).all();
    for (const r of taskLogRows) {
      let arr = logsByTask.get(r.task_id);
      if (!arr) {
        arr = [];
        logsByTask.set(r.task_id, arr);
      }
      arr.push({ id: r.id, task_id: r.task_id, stream: r.stream, text: r.text, created_at: r.created_at });
    }
    const committedTasks = new Map(prep('SELECT * FROM tasks').all().map((r) => [r.task_id, { ...r }]));
    db.__committedEventTip = eventTip;
    db.__committedLogTip = logTip;
    db.__memCommittedSnapshot = {
      totalChanges,
      eventTip,
      logTip,
      recentEvents,
      committedTasks,
      getTask(taskId) {
        return committedTasks.get(taskId) || null;
      },
      getTaskEvents(taskId, limit = 40) {
        return (eventsByTask.get(taskId) || []).slice(0, Math.max(0, Number(limit) || 40));
      },
      getTaskLogs(taskId, limit = 200) {
        const arr = logsByTask.get(taskId) || [];
        const lim = Math.max(0, Number(limit) || 200);
        return lim >= arr.length ? arr.slice() : arr.slice(-lim);
      },
    };
    return db.__memCommittedSnapshot;
  } catch {
    db.__memCommittedSnapshot = null;
    return null;
  }
}

export function getCommittedMemorySnapshot(db) {
  if (!db || db.isOpen === false) {
    return null;
  }
  if (db.isTransaction && db.__memTxDirty) {
    return db.__memCommittedSnapshot || null;
  }
  try {
    if (!db.isTransaction || !db.__memTxDirty) {
      const prep = db.__origPrepare || db.prepare.bind(db);
      const eventTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM events').get()?.m || 0);
      const logTip = Number(prep('SELECT COALESCE(MAX(id), 0) AS m FROM task_logs').get()?.m || 0);
      return {
        eventTip,
        logTip,
        get recentEvents() {
          return prep('SELECT * FROM events ORDER BY id DESC LIMIT 200').all();
        },
        getTask(taskId) {
          return prep('SELECT * FROM tasks WHERE task_id = ?').get(taskId) || null;
        },
        getTaskEvents(taskId, limit = 40) {
          return prep('SELECT * FROM events WHERE task_id = ? ORDER BY id DESC LIMIT ?')
            .all(taskId, Math.max(0, Number(limit) || 40));
        },
        getTaskLogs(taskId, limit = 200) {
          return prep('SELECT id, task_id, stream, text, created_at FROM task_logs WHERE task_id = ? ORDER BY id DESC LIMIT ?')
            .all(taskId, Math.max(0, Number(limit) || 200))
            .reverse();
        },
      };
    }
  } catch { /* fall through to null */ }
  return null;
}

export function openCommittedReadDb(db) {
  try {
    if (!db || db.isOpen === false) return null;
    if (!db.isTransaction) return { reader: db, close: () => {} };
  } catch {
    return null;
  }
  const dbPath = db.__collabHubPath;
  if (!dbPath || isMemoryDbPath(dbPath)) {
    return null;
  }
  try {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    ro.exec('PRAGMA busy_timeout = 1000;');
    ro.__collabHubPath = dbPath;
    ro.__collabHubCanonicalPath = db.__collabHubCanonicalPath || canonicalFilePath(dbPath);
    return {
      reader: ro,
      close: () => { try { ro.close(); } catch {} },
    };
  } catch {
    return null;
  }
}

export function getDbInstanceId(db) {
  if (!db) return '';
  if (db.__collabHubInstanceId) return db.__collabHubInstanceId;
  try {
    const prep = db.__origPrepare || db.prepare.bind(db);
    const row = prep("SELECT value FROM hub_meta WHERE key = 'db_instance_id'").get();
    if (row?.value) {
      db.__collabHubInstanceId = String(row.value);
      return db.__collabHubInstanceId;
    }
  } catch {}
  return '';
}

export function bindDbCanonicalPath(db) {
  if (!db || db.isOpen === false || db.isTransaction || db.__collabHubSnapshot) {
    throw new Error('bindDbCanonicalPath requires an open non-transaction writable DB handle');
  }
  if (isMemoryDbPath(db.__collabHubPath) || !db.__collabHubCanonicalPath || db.__collabHubCanonicalPath === ':memory:') {
    throw new Error('bindDbCanonicalPath requires a file-backed DB handle');
  }
  const prep = db.__origPrepare || db.prepare.bind(db);
  prep(`
    INSERT INTO hub_meta (key, value, updated_at) VALUES ('db_canonical_path', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(db.__collabHubCanonicalPath, new Date().toISOString());
  db.__collabHubIsClonedCopy = false;
  db.__collabHubOwnershipUnverified = false;
  return {
    db_canonical_path: db.__collabHubCanonicalPath,
    db_instance_id: getDbInstanceId(db),
  };
}

export function refreshDbOwnershipFlags(db) {
  if (!db || db.isOpen === false) {
    return {
      isClonedCopy: Boolean(db?.__collabHubIsClonedCopy),
      ownershipUnverified: Boolean(db?.__collabHubOwnershipUnverified),
    };
  }
  const curCanon = db.__collabHubCanonicalPath || canonicalFilePath(db.__collabHubPath);
  if (isMemoryDbPath(db.__collabHubPath) || !curCanon || curCanon === ':memory:') {
    db.__collabHubIsClonedCopy = false;
    db.__collabHubOwnershipUnverified = false;
    return { isClonedCopy: false, ownershipUnverified: false };
  }
  try {
    const prep = db.__origPrepare || db.prepare.bind(db);
    const row = prep("SELECT value FROM hub_meta WHERE key = 'db_canonical_path'").get();
    if (row?.value) {
      db.__collabHubIsClonedCopy = String(row.value) !== curCanon;
      db.__collabHubOwnershipUnverified = false;
    } else if (!db.__collabHubIsClonedCopy && !db.__collabHubOwnershipUnverified) {
      db.__collabHubOwnershipUnverified = true;
    }
  } catch { /* best-effort */ }
  return {
    isClonedCopy: Boolean(db.__collabHubIsClonedCopy),
    ownershipUnverified: Boolean(db.__collabHubOwnershipUnverified),
  };
}

export function onDbTransactionSettled(db, listener) {
  if (!db || typeof listener !== 'function') return () => {};
  let set = DB_TX_SETTLED_LISTENERS.get(db);
  if (!set) {
    set = new Set();
    DB_TX_SETTLED_LISTENERS.set(db, set);
  }
  set.add(listener);
  return () => { set.delete(listener); };
}

function verifyEventPersistedWithStmt(verifyStmt, ev) {
  try {
    const eventId = Number(ev?.payload?.id || 0);
    if (eventId <= 0) return null;
    const persisted = verifyStmt.get(eventId);
    if (
      !persisted
      || persisted.event_type !== ev.eventType
      || persisted.actor !== ev.payload.actor
      || persisted.created_at !== ev.payload.created_at
      || (persisted.payload_json ?? null) !== (ev.rawPayloadJson ?? null)
    ) {
      return null;
    }
    return {
      eventType: ev.eventType,
      payload: {
        ...ev.payload,
        payload: persisted.payload_json != null ? JSON.parse(persisted.payload_json) : null,
      },
    };
  } catch {
    return null;
  }
}

function verifyEventPersisted(db, ev) {
  if (!db || db.isOpen === false || db.isTransaction) return null;
  try {
    const stmt = (db.__origPrepare || db.prepare.bind(db))(
      'SELECT event_type, actor, payload_json, created_at FROM events WHERE id = ?',
    );
    return verifyEventPersistedWithStmt(stmt, ev);
  } catch {
    return null;
  }
}

function verifyTaskLogPersistedWithStmt(verifyStmt, lg) {
  try {
    const logId = Number(lg?.logId || 0);
    if (logId <= 0) return null;
    const persisted = verifyStmt.get(logId);
    if (
      !persisted
      || persisted.task_id !== lg.taskId
      || persisted.stream !== lg.stream
      || persisted.text !== lg.text
      || persisted.created_at !== lg.createdAt
    ) {
      return null;
    }
    return { payload: lg.payload, onCommitted: lg.onCommitted };
  } catch {
    return null;
  }
}

function enqueueVerifiedPendingEvents(db, state) {
  if (!db || db.isOpen === false || db.isTransaction || !state) return;
  const prep = db.__origPrepare || db.prepare.bind(db);

  const pendingMap = PENDING_TX_EVENTS.get(db);
  if (pendingMap && pendingMap.size > 0) {
    const items = [...pendingMap.values()];
    pendingMap.clear();
    let ordered = true;
    for (let i = 1; i < items.length; i += 1) {
      if (!(Number(items[i].payload?.id || 0) > Number(items[i - 1].payload?.id || 0))) {
        ordered = false;
        break;
      }
    }
    if (!ordered) items.sort((a, b) => Number(a.payload?.id || 0) - Number(b.payload?.id || 0));
    try {
      const verifyStmt = prep('SELECT event_type, actor, payload_json, created_at FROM events WHERE id = ?');
      for (const ev of items) {
        const verified = verifyEventPersistedWithStmt(verifyStmt, ev);
        if (verified) {
          pushStreamEvent(state, verified);
        }
      }
    } catch { /* closed or uninitialized */ }
  }

  const pendingLogs = PENDING_TX_LOGS.get(db);
  if (pendingLogs && pendingLogs.size > 0) {
    const logItems = [...pendingLogs.values()];
    pendingLogs.clear();
    let logsOrdered = true;
    for (let i = 1; i < logItems.length; i += 1) {
      if (!(Number(logItems[i].logId || 0) > Number(logItems[i - 1].logId || 0))) {
        logsOrdered = false;
        break;
      }
    }
    if (!logsOrdered) logItems.sort((a, b) => Number(a.logId || 0) - Number(b.logId || 0));
    try {
      const verifyLogStmt = prep('SELECT task_id, stream, text, created_at FROM task_logs WHERE id = ?');
      for (const lg of logItems) {
        const verified = verifyTaskLogPersistedWithStmt(verifyLogStmt, lg);
        if (verified) {
          db.__committedLogTip = Math.max(Number(db.__committedLogTip || 0), lg.logId);
          try { verified.onCommitted?.(); } catch {}
          pushStreamLog(state, verified);
        }
      }
    } catch { /* closed or uninitialized */ }
  }
}

function drainStreamBusQueue(streamKey, state) {
  if (!state || state.flushing) return;
  state.flushing = true;
  try {
    while (state.eventHead < state.events.length || state.logHead < state.logs.length) {
      if (state.eventsDirty) {
        if (state.events.length - state.eventHead > 1) {
          const remaining = state.eventHead > 0 ? state.events.slice(state.eventHead) : state.events;
          remaining.sort(compareEventItems);
          state.events = remaining;
          state.eventHead = 0;
        }
        state.eventsDirty = false;
      }
      if (state.logsDirty) {
        if (state.logs.length - state.logHead > 1) {
          const remaining = state.logHead > 0 ? state.logs.slice(state.logHead) : state.logs;
          remaining.sort(compareLogItems);
          state.logs = remaining;
          state.logHead = 0;
        }
        state.logsDirty = false;
      }
      const hasEv = state.eventHead < state.events.length;
      const hasLg = state.logHead < state.logs.length;
      let ev;
      if (hasEv && hasLg) {
        ev = state.events[state.eventHead]._seq <= state.logs[state.logHead]._seq
          ? state.events[state.eventHead++]
          : state.logs[state.logHead++];
      } else if (hasEv) {
        ev = state.events[state.eventHead++];
      } else {
        ev = state.logs[state.logHead++];
      }
      try {
        hubBus.publish(ev.eventType, { ...ev.payload, [DB_STREAM_KEY_SYM]: streamKey });
      } catch (pubErr) {
        console.error(`[collab-hub] hubBus subscriber error (${ev.eventType}): ${pubErr?.message || pubErr}`);
      }
    }
  } finally {
    state.flushing = false;
    if (state.eventHead >= state.events.length) {
      state.events = [];
      state.eventHead = 0;
      state.eventsDirty = false;
    }
    if (state.logHead >= state.logs.length) {
      state.logs = [];
      state.logHead = 0;
      state.logsDirty = false;
    }
    if (isStreamBusStateIdle(state)) {
      STREAM_BUS_STATE.delete(streamKey);
    }
  }
}

function flushCommittedBusEvents(db) {
  if (!db || db.isOpen === false || db.isTransaction) return;
  const streamKey = getBusStreamKey(db);
  if (!streamKey) return;
  const pendingMap = PENDING_TX_EVENTS.get(db);
  const pendingLogs = PENDING_TX_LOGS.get(db);
  const existingState = STREAM_BUS_STATE.get(streamKey);
  if (
    (!pendingMap || pendingMap.size === 0)
    && (!pendingLogs || pendingLogs.size === 0)
    && isStreamBusStateIdle(existingState)
  ) {
    return;
  }
  const state = existingState || getOrCreateStreamBusState(streamKey);
  enqueueVerifiedPendingEvents(db, state);
  if (state.flushing) return;
  if (isStreamBusStateIdle(state)) {
    STREAM_BUS_STATE.delete(streamKey);
    return;
  }
  drainStreamBusQueue(streamKey, state);
}

/**
 * Queue or publish a committed `task.log` row onto `hubBus`, deferring RAM log bucket and SSE
 * publication until after SQLite transaction commit so rolled-back logs never leak to subscribers.
 */
export function queueCommittedTaskLog(db, { logId, taskId, stream, text, createdAt, onCommitted = null } = {}) {
  const numLogId = Number(logId || 0);
  if (!db || numLogId <= 0) return;
  const payload = { log_id: numLogId, task_id: taskId, stream, text, at: createdAt, source_pid: process.pid };
  if (db.isTransaction) {
    const txLogs = PENDING_TX_LOGS.get(db);
    if (txLogs) {
      txLogs.set(numLogId, { logId: numLogId, taskId, stream, text, createdAt, payload, onCommitted });
    }
    return;
  }
  db.__committedLogTip = Math.max(Number(db.__committedLogTip || 0), numLogId);
  try { onCommitted?.(); } catch {}
  const streamKey = getBusStreamKey(db);
  if (!streamKey) return;
  const state = getOrCreateStreamBusState(streamKey);
  enqueueVerifiedPendingEvents(db, state);
  pushStreamLog(state, { payload });
  if (state.flushing) return;
  if (isStreamBusStateIdle(state)) {
    STREAM_BUS_STATE.delete(streamKey);
    return;
  }
  drainStreamBusQueue(streamKey, state);
}

/**
 * Publish a committed event onto `hubBus`, serializing across all connections to the same SQLite
 * database file and strictly excluding uncommitted or rolled-back events from re-entrant listener transactions.
 */
export function publishCommittedBusEvent(db, { eventType, payload, rawPayloadJson = null, verifyPersisted = false }) {
  if (!db) {
    try {
      hubBus.publish(eventType, payload);
    } catch (pubErr) {
      console.error(`[collab-hub] hubBus subscriber error (${eventType}): ${pubErr?.message || pubErr}`);
    }
    return;
  }
  if (db.isTransaction) {
    const txQueue = PENDING_TX_EVENTS.get(db);
    const evId = Number(payload?.id || 0);
    if (txQueue && evId > 0) {
      txQueue.set(evId, { eventType, payload, rawPayloadJson });
    }
    return;
  }
  const streamKey = getBusStreamKey(db);
  if (!streamKey) return;
  const state = getOrCreateStreamBusState(streamKey);
  enqueueVerifiedPendingEvents(db, state);
  if (verifyPersisted) {
    const verified = verifyEventPersisted(db, { eventType, payload, rawPayloadJson });
    if (verified) {
      pushStreamEvent(state, verified);
    }
  } else {
    pushStreamEvent(state, { eventType, payload });
  }
  if (state.flushing) return;
  if (isStreamBusStateIdle(state)) {
    STREAM_BUS_STATE.delete(streamKey);
    return;
  }
  drainStreamBusQueue(streamKey, state);
}

/**
 * Publish one or more committed remote events (tailed from another process sharing the SQLite DB)
 * through `STREAM_BUS_STATE` so re-entrant local commits serialize strictly in ascending order behind the batch.
 */
export function publishRemoteBusEvents(db, items = []) {
  if (!Array.isArray(items) || items.length === 0) return;
  if (!db) {
    for (const item of items) {
      if (!item?.eventType) continue;
      try {
        hubBus.publish(item.eventType, item.payload);
      } catch (pubErr) {
        console.error(`[collab-hub] hubBus subscriber error (${item.eventType}): ${pubErr?.message || pubErr}`);
      }
    }
    return;
  }
  const streamKey = getBusStreamKey(db);
  if (!streamKey) return;
  const state = getOrCreateStreamBusState(streamKey);
  enqueueVerifiedPendingEvents(db, state);
  for (const item of items) {
    if (!item?.eventType) continue;
    pushStreamEvent(state, { eventType: item.eventType, payload: item.payload });
  }
  if (state.flushing) return;
  if (isStreamBusStateIdle(state)) {
    STREAM_BUS_STATE.delete(streamKey);
    return;
  }
  drainStreamBusQueue(streamKey, state);
}

function assertNoActiveRestoreLock(dbPath) {
  if (!dbPath) return;
  const parsed = parseSqliteTarget(dbPath);
  if (parsed.isMemory || !parsed.backingPath) return;
  const targetPaths = [...new Set([parsed.backingPath, canonicalCasePath(parsed.backingPath)])];
  for (const tp of targetPaths) {
    const lockPath = `${tp}.restore.lock`;
    let lockStat = null;
    try { lockStat = fs.lstatSync(lockPath); } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw Object.assign(
          new Error(`DB_RESTORE_INSPECTION_FAILED: cannot inspect restore lock "${lockPath}" (${err.message})`),
          { code: 'DB_RESTORE_INSPECTION_FAILED' },
        );
      }
    }
    if (lockStat) {
      let rawLock = '';
      try { rawLock = fs.readFileSync(lockPath, 'utf8'); } catch (err) {
        if (err?.code !== 'ENOENT') {
          throw Object.assign(
            new Error(`DB_RESTORE_INSPECTION_FAILED: cannot read restore lock "${lockPath}" (${err.message})`),
            { code: 'DB_RESTORE_INSPECTION_FAILED' },
          );
        }
      }
      let meta = null;
      try { meta = JSON.parse(rawLock); } catch { meta = null; }
      const ownerPid = Number(meta?.pid);
      const hasValidPid = Number.isInteger(ownerPid) && ownerPid > 0;
      let isActive = false;
      if (meta?.released === true) {
        isActive = false;
      } else if (hasValidPid) {
        isActive = isProcessAlive(ownerPid);
      } else {
        isActive = (Date.now() - lockStat.mtimeMs) <= 30_000;
      }
      if (isActive) {
        throw Object.assign(
          new Error(`DB_RESTORE_IN_PROGRESS: database "${dbPath}" is locked for atomic restore cutover (owner pid=${meta?.pid || 'unknown'})`),
          { code: 'DB_RESTORE_IN_PROGRESS' },
        );
      }
    }
    const dir = path.dirname(tp);
    let journalEntries = [];
    try {
      journalEntries = listRestoreJournalEntries(tp);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw Object.assign(
          new Error(`DB_RESTORE_INSPECTION_FAILED: cannot enumerate restore journals in "${dir}" (${err.message})`),
          { code: 'DB_RESTORE_INSPECTION_FAILED' },
        );
      }
    }
    for (const entry of journalEntries) {
      let rec = null;
      if (entry.validName) {
        try { rec = JSON.parse(fs.readFileSync(entry.fullPath, 'utf8')); } catch { rec = null; }
      }
      const validVerified = Boolean(entry.validName && validateRestoreJournalMetadata(rec, entry.nonce) && rec.phase === 'verified' && fs.existsSync(tp));
      if (!validVerified) {
        throw Object.assign(
          new Error(`DB_RESTORE_RECOVERY_REQUIRED: interrupted or invalid restore journal (${rec?.phase || 'corrupt'}) present for "${dbPath}"; recover before opening`),
          { code: 'DB_RESTORE_RECOVERY_REQUIRED' },
        );
      }
    }
  }
}

export function openHubDb(dbPath = DB_PATH) {
  assertNoActiveRestoreLock(dbPath);
  const parsed = parseSqliteTarget(dbPath);
  const isMemoryDb = parsed.isMemory;
  if (!isMemoryDb && parsed.backingPath) fs.mkdirSync(path.dirname(parsed.backingPath), { recursive: true });
  const db = new DatabaseSync(parsed.openSpec);
  db.__collabHubPath = dbPath;
  db.__collabHubCanonicalPath = canonicalFilePath(dbPath);
  db.__committedEventTip = 0;
  db.__committedLogTip = 0;
  db.__memCommittedSnapshot = null;
  db.__memTxDirty = false;
  db.__collabHubSchemaReady = false;
  const pendingBusEvents = new Map();
  const pendingBusLogs = new Map();
  PENDING_TX_EVENTS.set(db, pendingBusEvents);
  PENDING_TX_LOGS.set(db, pendingBusLogs);
  const origExec = db.exec.bind(db);
  const origPrepare = db.prepare.bind(db);
  let activeWriteStatements = 0;
  db.__origExec = origExec;
  db.__origPrepare = origPrepare;

  const ensureMemorySnapshotBeforeWrite = () => {
    if (isMemoryDb && db.__collabHubSchemaReady && db.isTransaction && !db.__memTxDirty) {
      captureMemoryCommittedSnapshot(db);
      db.__memTxDirty = true;
    }
  };

  const settleAfterStatement = () => {
    if (!db.isTransaction) {
      db.__memTxDirty = false;
      if (isMemoryDb && db.__memCommittedSnapshot && readMemoryTotalChanges(db) !== db.__memCommittedSnapshot.totalChanges) {
        db.__memCommittedSnapshot = null;
      }
      refreshCommittedTips(db);
      if (pendingBusEvents.size > 0 || pendingBusLogs.size > 0) {
        flushCommittedBusEvents(db);
      }
      if (!db.isTransaction) {
        const settledSet = DB_TX_SETTLED_LISTENERS.get(db);
        if (settledSet && settledSet.size > 0) {
          for (const cb of [...settledSet]) {
            if (db.isTransaction) break;
            try { cb(); } catch {}
          }
        }
      }
    }
  };

  const execSingle = (stmtSql) => {
    const startTx = isTxStartSql(stmtSql);
    const txCtrl = isTxControlSql(stmtSql);
    const maybeWrite = !txCtrl && !isDefinitelyReadOnlySql(stmtSql);
    if (isMemoryDb && !db.isTransaction && startTx) {
      db.__memTxDirty = false;
    } else if (maybeWrite) {
      ensureMemorySnapshotBeforeWrite();
    }
    if (maybeWrite || txCtrl) activeWriteStatements++;
    try {
      return origExec(stmtSql);
    } finally {
      if (maybeWrite || txCtrl) {
        activeWriteStatements--;
        db.__writeEpoch = (db.__writeEpoch || 1) + 1;
      }
      settleAfterStatement();
    }
  };

  db.exec = (sql) => {
    const rawSql = String(sql || '');
    const stmts = splitSqlForTxBoundaries(rawSql);
    if (stmts.length > 1 && stmts.some((s) => isTxControlSql(s))) {
      let lastRes;
      for (const s of stmts) {
        lastRes = execSingle(s);
      }
      return lastRes;
    }
    return execSingle(rawSql);
  };

  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    const effectiveSql = (typeof stmt?.sourceSQL === 'string' && stmt.sourceSQL) ? stmt.sourceSQL : String(sql || '');
    const txCtrl = isTxControlSql(effectiveSql);
    const definitelyRead = !txCtrl && isDefinitelyReadOnlySql(effectiveSql);
    if (definitelyRead) return stmt;
    const startTx = txCtrl && isTxStartSql(effectiveSql);
    const markMemDirtyOnWrite = isMemoryDb && !txCtrl;
    const beforeRun = () => {
      if (txCtrl) {
        if (isMemoryDb && !db.isTransaction && startTx) {
          db.__memTxDirty = false;
        }
      } else if (markMemDirtyOnWrite) {
        ensureMemorySnapshotBeforeWrite();
      }
      activeWriteStatements++;
    };
    const afterRun = () => {
      activeWriteStatements--;
      db.__writeEpoch = (db.__writeEpoch || 1) + 1;
      if (txCtrl) {
        settleAfterStatement();
      } else if (markMemDirtyOnWrite && !db.isTransaction && db.__memCommittedSnapshot) {
        if (readMemoryTotalChanges(db) !== db.__memCommittedSnapshot.totalChanges) {
          db.__memCommittedSnapshot = null;
        }
      }
    };
    for (const mName of ['run', 'get', 'all']) {
      if (typeof stmt[mName] !== 'function') continue;
      const origMethod = stmt[mName].bind(stmt);
      stmt[mName] = (...args) => {
        beforeRun();
        try {
          return origMethod(...args);
        } finally {
          afterRun();
        }
      };
    }
    if (typeof stmt.iterate === 'function') {
      const origIterate = stmt.iterate.bind(stmt);
      stmt.iterate = (...args) => {
        const iter = origIterate(...args);
        if (!iter || typeof iter.next !== 'function') return iter;
        let started = false;
        let finished = false;
        const finish = () => {
          if (started && !finished) afterRun();
          finished = true;
        };
        const origNext = iter.next.bind(iter);
        iter.next = (...stepArgs) => {
          if (!started && !finished) {
            beforeRun();
            started = true;
          }
          try {
            const res = origNext(...stepArgs);
            if (res?.done) finish();
            return res;
          } catch (err) {
            finish();
            throw err;
          }
        };
        if (typeof iter.return === 'function') {
          const origReturn = iter.return.bind(iter);
          iter.return = (...rArgs) => {
            try { return origReturn(...rArgs); } finally { finish(); }
          };
        }
        if (typeof iter.throw === 'function') {
          const origThrow = iter.throw.bind(iter);
          iter.throw = (...tArgs) => {
            try { return origThrow(...tArgs); } finally { finish(); }
          };
        }
        return iter;
      };
    }
    return stmt;
  };

  const origClose = db.close.bind(db);
  db.close = () => {
    try {
      db.__memCommittedSnapshot = null;
      db.__memTxDirty = false;
      db.__stmtCache?.clear();
      DB_TX_SETTLED_LISTENERS.get(db)?.clear();
      if (pendingBusEvents.size > 0 || pendingBusLogs.size > 0) {
        if (db.isTransaction) {
          try { origExec('ROLLBACK;'); } catch {}
        }
        if (!db.isTransaction) {
          flushCommittedBusEvents(db);
        }
      }
    } catch { /* best-effort before close */ }
    return origClose();
  };

  db.__writeEpoch = 1;
  db.__stmtCache = new Map();

  try {
    db.exec('PRAGMA busy_timeout = 8000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -32000;');
    try { db.exec('PRAGMA mmap_size = 67108864;'); } catch { /* mmap optional on constrained FS */ }
    db.exec('PRAGMA foreign_keys = ON;');
    initSchema(db);
    try { db.exec('PRAGMA optimize = 0x10002;'); } catch {
      try { db.exec('PRAGMA optimize;'); } catch { /* best-effort */ }
    }
    db.__collabHubSchemaReady = true;
    refreshCommittedTips(db);
    try { flushPendingMemoryExports(db, { bestEffort: true }); } catch {}
  } catch (initErr) {
    try { db.close(); } catch {}
    throw initErr;
  }
  return enableQueryCache(db, () => activeWriteStatements !== 0);
}

// Only handles opened here have a known authorization history. A cache hit
// must never replay unrestricted data under a subsequently installed guard.
function enableQueryCache(db, writing = null) {
  const context = { guarded: false, epoch: 0, writing };
  QUERY_CACHE_CONTEXTS.set(db, context);
  if (typeof db.setAuthorizer === 'function') {
    const set = db.setAuthorizer.bind(db);
    db.setAuthorizer = fn => {
      const result = set(fn);
      context.guarded = fn != null;
      context.epoch++;
      return result;
    };
  }
  const close = db.close.bind(db);
  db.close = () => {
    QUERY_CACHE_CONTEXTS.delete(db);
    return close();
  };
  return db;
}

export function getGraphReadVersion(db) {
  const context = QUERY_CACHE_CONTEXTS.get(db);
  if (!context || context.guarded || db.isTransaction || context.writing?.()) return null;
  // DDL on this connection does not increment total_changes(). A temp table
  // can shadow a main-schema table, so both schema cookies matter.
  try {
    const row = getPreparedStmt(db, `SELECT total_changes() AS changes, d.data_version, s.schema_version, q.query_only
      FROM main.pragma_data_version AS d, main.pragma_schema_version AS s, main.pragma_query_only AS q`).get();
    if (!row || (!context.writing && !row.query_only)) return null;
    const temp = getPreparedStmt(db, 'PRAGMA temp.schema_version').get().schema_version;
    return `${row.changes}:${row.data_version}:${row.schema_version}:${temp}:${context.epoch}:${db.__manualEpoch || 0}`;
  } catch {
    // The counters are an optimization. Run the original queries if unavailable.
    return null;
  }
}

/**
 * Dual-key O(1) cache invalidation token: pairs SQLite native `total_changes()` (catches every
 * same-connection DML write with zero false positives from PRAGMA/CTE reads) with `PRAGMA data_version`
 * (catches cross-process commits from CLI/MCP/other workers) plus explicit manual DDL epoch.
 */
export function getDbSnapshotKey(db) {
  let dv = 0;
  let tc = 0;
  try {
    dv = Number(getPreparedStmt(db, 'PRAGMA data_version').get()?.data_version || 0);
    tc = Number(getPreparedStmt(db, 'SELECT total_changes() AS tc').get()?.tc || 0);
  } catch { /* fallback to manual epoch only */ }
  return `${tc}:${dv}:${Number(db?.__manualEpoch || 0)}`;
}

export function bumpDbWriteEpoch(db) {
  if (db) db.__manualEpoch = (db.__manualEpoch || 1) + 1;
  return db?.__manualEpoch || 0;
}

/**
 * Bounded LRU prepared-statement cache per DatabaseSync connection (avoids re-parsing hot SELECTs).
 */
export function getPreparedStmt(db, sql) {
  if (!db.__stmtCache) db.__stmtCache = new Map();
  const cache = db.__stmtCache;
  let stmt = cache.get(sql);
  if (stmt) {
    cache.delete(sql);
    cache.set(sql, stmt);
    return stmt;
  }
  stmt = db.prepare(sql);
  if (cache.size >= 160) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(sql, stmt);
  return stmt;
}

/**
 * Single-writer `BEGIN IMMEDIATE` WAL micro-batcher for high-throughput logical fleet
 * heartbeats, events, and escalation ingestion (batches 25-50ms windows into 20-40 commits/sec).
 */
export function createWalMicroBatcher(db, { flushMs = 35, maxBatch = 256, onFlush = null } = {}) {
  const queue = [];
  let timer = null;
  let closed = false;
  let totalFlushes = 0;
  let totalOps = 0;
  let lastFlushMs = 0;
  let savepointSeq = 0;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleFlush = (delayMs = flushMs) => {
    if (timer || queue.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      try { flushNow(); } catch { /* rejected per-item */ }
    }, Math.max(1, Number(delayMs) || 1));
  };

  const runBatchInsideSavepoints = (batch) => {
    const succeeded = [];
    const failed = [];
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i];
      const sp = `sp_mb_${++savepointSeq}_${i}`;
      db.exec(`SAVEPOINT ${sp};`);
      try {
        item.result = item.fn(db);
        db.exec(`RELEASE SAVEPOINT ${sp};`);
        succeeded.push(item);
      } catch (itemErr) {
        try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`); } catch {}
        item.error = itemErr;
        failed.push(item);
      }
    }
    return { succeeded, failed };
  };

  const flushNow = ({ allowInsideTx = false } = {}) => {
    clearTimer();
    if (queue.length === 0) return { flushed: 0, ms: 0 };
    if (!db || db.isOpen === false) {
      const batch = queue.splice(0, queue.length);
      const closedErr = new Error('WAL micro-batcher DB handle is closed');
      for (const item of batch) item.reject(closedErr);
      return { flushed: 0, ms: 0 };
    }

    // Never collide with or roll back an unrelated active transaction
    if (db.isTransaction) {
      if (!allowInsideTx && !closed) {
        scheduleFlush(Math.min(10, Math.max(2, flushMs)));
        return { flushed: 0, deferred: true, ms: 0 };
      }
      const batch = queue.splice(0, maxBatch);
      const t0 = performance.now();
      const { succeeded, failed } = runBatchInsideSavepoints(batch);
      if (succeeded.length > 0 && typeof onFlush === 'function') {
        const sp = `sp_mb_onflush_${++savepointSeq}`;
        db.exec(`SAVEPOINT ${sp};`);
        try {
          onFlush(db, succeeded.length);
          db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch (cbErr) {
          try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`); } catch {}
          console.error(`[collab-hub] WAL micro-batcher onFlush error: ${cbErr?.message || cbErr}`);
        }
      }
      const ms = +(performance.now() - t0).toFixed(2);
      totalFlushes += 1;
      totalOps += succeeded.length;
      lastFlushMs = ms;
      for (const item of succeeded) item.resolve(item.result);
      for (const item of failed) item.reject(item.error);
      if (queue.length > 0 && !closed) scheduleFlush(Math.min(10, Math.max(2, flushMs)));
      return { flushed: succeeded.length, failed: failed.length, ms };
    }

    const batch = queue.splice(0, maxBatch);
    const t0 = performance.now();
    let txStarted = false;
    try {
      db.exec('BEGIN IMMEDIATE;');
      txStarted = true;
      const { succeeded, failed } = runBatchInsideSavepoints(batch);
      if (succeeded.length > 0 && typeof onFlush === 'function') {
        const sp = `sp_mb_onflush_${++savepointSeq}`;
        db.exec(`SAVEPOINT ${sp};`);
        try {
          onFlush(db, succeeded.length);
          db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch (cbErr) {
          try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`); } catch {}
          console.error(`[collab-hub] WAL micro-batcher onFlush error: ${cbErr?.message || cbErr}`);
        }
      }
      db.exec('COMMIT;');
      txStarted = false;
      const ms = +(performance.now() - t0).toFixed(2);
      totalFlushes += 1;
      totalOps += succeeded.length;
      lastFlushMs = ms;
      for (const item of succeeded) item.resolve(item.result);
      for (const item of failed) item.reject(item.error);
      if (queue.length > 0 && !closed) scheduleFlush(flushMs);
      return { flushed: succeeded.length, failed: failed.length, ms };
    } catch (err) {
      if (txStarted && db.isTransaction) {
        try { db.exec('ROLLBACK;'); } catch {}
      }
      for (const item of batch) item.reject(err);
      throw err;
    }
  };

  const enqueue = (fn) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error('WAL micro-batcher is closed'));
      return;
    }
    queue.push({ fn, resolve, reject, result: undefined, error: undefined });
    if (queue.length >= maxBatch) {
      try { flushNow(); } catch { /* rejected per-item */ }
      return;
    }
    scheduleFlush(flushMs);
  });

  const stats = () => ({
    pending: queue.length,
    total_flushes: totalFlushes,
    total_ops: totalOps,
    last_flush_ms: lastFlushMs,
    flush_ms: flushMs,
    max_batch: maxBatch,
  });

  const close = () => {
    closed = true;
    clearTimer();
    while (queue.length > 0) {
      try {
        flushNow({ allowInsideTx: true });
      } catch {
        break;
      }
    }
    clearTimer();
  };

  return { enqueue, flushNow, stats, close };
}

const READONLY_FALLBACK_CODES = new Set([5, 8, 10, 14]); // SQLITE_BUSY, SQLITE_READONLY, SQLITE_IOERR, SQLITE_CANTOPEN

function openReadOnlyHandle(spec, dbPath) {
  const db = new DatabaseSync(spec, { readOnly: true });
  try {
    db.__collabHubPath = dbPath;
    db.__collabHubCanonicalPath = canonicalFilePath(dbPath);
    db.exec('PRAGMA query_only = ON;');
    db.exec('PRAGMA busy_timeout = 2000;');
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    return enableQueryCache(db);
  } catch (err) {
    db.close();
    throw err;
  }
}

function openCheckpointDb(dbPath, backingPath) {
  const snapshotAt = fs.statSync(backingPath).mtime.toISOString();
  const db = openReadOnlyHandle(pathToFileURL(backingPath).href + '?immutable=1', dbPath);
  db.__collabHubSnapshot = true;
  db.__collabHubSnapshotMode = 'checkpoint';
  db.__collabHubSnapshotAt = snapshotAt;
  return db;
}

function openReadOnlyDb(dbPath, onLock) {
  assertNoActiveRestoreLock(dbPath);
  const { openSpec, backingPath, isMemory } = parseSqliteTarget(dbPath);
  if (!isMemory && (!backingPath || !fs.existsSync(backingPath))) return null;
  try {
    const db = openReadOnlyHandle(openSpec, dbPath);
    db.__collabHubSnapshot = false;
    return db;
  } catch (err) {
    const primaryCode = Number(err?.errcode || 0) & 0xff;
    if (isMemory || err?.code !== 'ERR_SQLITE_ERROR' || !READONLY_FALLBACK_CODES.has(primaryCode)) throw err;
    return onLock(dbPath, backingPath);
  }
}

export function openHubDbReadOnly(dbPath = DB_PATH) {
  return openReadOnlyDb(dbPath, openCheckpointDb);
}

async function openNativeTerminalSnapshot(dbPath, backingPath) {
  let backupError;
  try {
    const snapshot = await createWslNativeDbSnapshot(backingPath);
    if (!snapshot) return openCheckpointDb(dbPath, backingPath);
    let db;
    try {
      db = openReadOnlyHandle(pathToFileURL(snapshot.file).href + '?immutable=1', dbPath);
      db.__collabHubSnapshot = true;
      db.__collabHubSnapshotMode = 'windows-backup';
      db.__collabHubSnapshotAt = new Date().toISOString();
      const close = db.close.bind(db);
      db.close = () => {
        if (db.isOpen) close();
        snapshot.dispose();
      };
      return db;
    } catch (error) {
      if (db?.isOpen) db.close();
      snapshot.dispose();
      throw error;
    }
  } catch (error) {
    backupError = error;
  }
  try {
    const checkpoint = openCheckpointDb(dbPath, backingPath);
    checkpoint.__collabHubSnapshotError = backupError.message;
    return checkpoint;
  } catch (error) {
    throw new AggregateError([backupError, error], 'Could not open the Windows backup or the checkpoint view: ' + error.message);
  }
}

export async function openTerminalDbReadOnly(dbPath = DB_PATH) {
  return openReadOnlyDb(dbPath, openNativeTerminalSnapshot);
}

export function canReplaceTerminalReader(current, next) {
  return next?.__collabHubSnapshotMode !== 'checkpoint' || !current || current.isOpen === false
    || current?.__collabHubSnapshotMode === 'checkpoint';
}

/**
 * Cross-platform PID liveness probe (treats EPERM as alive, ESRCH as dead).
 */
export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
        const closeIdx = stat.lastIndexOf(')');
        if (closeIdx >= 0) {
          const state = stat.slice(closeIdx + 1).trim().charAt(0);
          if (state === 'Z' || state === 'X') return false;
        }
      } catch { /* ignore /proc unavailable or exit race */ }
    }
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    return true;
  }
  return false;
}

const SCHEMA_VERSION = 320;

function initSchema(db) {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      task_id TEXT PRIMARY KEY,
      batch_id TEXT,
      parent_task_id TEXT,
      project_dir TEXT NOT NULL,
      member TEXT NOT NULL,
      role TEXT NOT NULL,
      channel TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      state TEXT NOT NULL,
      external_id TEXT,
      session_id TEXT,
      reply_generation INTEGER,
      payload_sha256 TEXT,
      worktree_path TEXT,
      branch_name TEXT,
      result_text TEXT,
      evidence_json TEXT,
      error_code TEXT,
      error_message TEXT,
      meta_json TEXT,
      mail_message_id TEXT,
      dispatch_token TEXT,
      attempted_at TEXT,
      mail_reserve_attempted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
    CREATE INDEX IF NOT EXISTS idx_tasks_member ON tasks(member);
    CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_poll ON tasks(state, channel, updated_at ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_batch_created ON tasks(batch_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS member_status (
      member TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      state TEXT NOT NULL,
      cooldown_until TEXT,
      cooldown_reason TEXT,
      cooldown_channel TEXT,
      sessions_json TEXT,
      detail TEXT,
      checked_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worktrees (
      task_id TEXT PRIMARY KEY,
      repo_dir TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      wsl_path TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      member TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '',
      author TEXT NOT NULL DEFAULT 'coordinator',
      file_path TEXT NOT NULL,
      content TEXT NOT NULL,
      trust_tier TEXT NOT NULL DEFAULT 'observed',
      supersedes_slug TEXT,
      superseded_by TEXT,
      superseded_at TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(project, slug)
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
    CREATE INDEX IF NOT EXISTS idx_events_type_id ON events(event_type, id DESC);

    CREATE TABLE IF NOT EXISTS task_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      stream TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_logs_task_id ON task_logs(task_id, id ASC);

    CREATE TABLE IF NOT EXISTS workflow_plans (
      batch_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_dir TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      plan_sha256 TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS incident_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL DEFAULT '*',
      member TEXT NOT NULL DEFAULT '*',
      role TEXT NOT NULL DEFAULT '*',
      error_code TEXT NOT NULL DEFAULT '',
      pattern TEXT NOT NULL,
      guardrail TEXT NOT NULL,
      hits INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      auto_learned INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_incident_lessons_active ON incident_lessons(active, updated_at DESC);

    CREATE TABLE IF NOT EXISTS self_improve_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      before_score INTEGER NOT NULL,
      after_score INTEGER NOT NULL,
      findings_count INTEGER NOT NULL,
      healed_count INTEGER NOT NULL,
      recorded_lessons INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      actions_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_servers (
      server_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      url TEXT,
      env_keys_json TEXT NOT NULL DEFAULT '[]',
      header_keys_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      group_name TEXT NOT NULL DEFAULT 'default',
      source TEXT NOT NULL DEFAULT 'registered',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_probe_ok INTEGER,
      last_probe_tools_count INTEGER,
      last_probe_tools_json TEXT,
      last_probe_detail TEXT,
      last_probed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worktree_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line_no INTEGER,
      side TEXT NOT NULL DEFAULT 'new',
      author TEXT NOT NULL DEFAULT 'reviewer',
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      rework_task_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wt_comments_task ON worktree_comments(task_id, status, id ASC);

    CREATE TABLE IF NOT EXISTS merge_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL UNIQUE,
      repo_dir TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_ref TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'queued',
      verify_preset TEXT NOT NULL DEFAULT 'auto',
      check_summary TEXT,
      conflict_files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_merge_queue_order ON merge_queue(status, priority ASC, id ASC);

    CREATE TABLE IF NOT EXISTS collab_rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      room_dir TEXT NOT NULL,
      goal TEXT,
      agents_json TEXT NOT NULL DEFAULT '[]',
      claims_file_dirty INTEGER NOT NULL DEFAULT 0,
      room_log_reconcile_needed INTEGER NOT NULL DEFAULT 0,
      room_log_last_size INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_claims (
      claim_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      path_glob TEXT NOT NULL,
      owner_agent TEXT NOT NULL,
      task_scope TEXT NOT NULL DEFAULT '',
      lease_expires_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_room_claims_room_status ON room_claims(room_id, status);

    CREATE TABLE IF NOT EXISTS room_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      file_synced INTEGER NOT NULL DEFAULT 0,
      is_system_init INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_room_log_room ON room_log(room_id, id DESC);

    CREATE TABLE IF NOT EXISTS shared_artifacts (
      artifact_id TEXT PRIMARY KEY,
      room_id TEXT,
      project TEXT,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'text/plain',
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content TEXT NOT NULL,
      author TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      expires_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shared_artifacts_created ON shared_artifacts(created_at DESC);

    CREATE TABLE IF NOT EXISTS budget_policies (
      policy_id TEXT PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      daily_token_limit INTEGER,
      daily_call_limit INTEGER,
      soft_warn_pct INTEGER NOT NULL DEFAULT 80,
      on_exceed TEXT NOT NULL DEFAULT 'warn',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_triggers (
      trigger_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'interval',
      action TEXT NOT NULL,
      interval_sec INTEGER,
      event_match TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      last_status TEXT,
      last_summary TEXT,
      run_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consensus_rounds (
      round_id TEXT PRIMARY KEY,
      room_id TEXT,
      topic TEXT NOT NULL,
      members_json TEXT NOT NULL DEFAULT '[]',
      votes_json TEXT NOT NULL DEFAULT '[]',
      verdict_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      webhook_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'generic',
      url TEXT NOT NULL,
      secret_env TEXT,
      events_json TEXT NOT NULL DEFAULT '["*"]',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_status INTEGER,
      last_error TEXT,
      last_sent_at TEXT,
      delivery_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS client_usage_telemetry (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      client_version TEXT,
      transport TEXT NOT NULL DEFAULT 'stdio',
      profile TEXT NOT NULL DEFAULT 'full',
      mcp_calls INTEGER NOT NULL DEFAULT 0,
      mcp_errors INTEGER NOT NULL DEFAULT 0,
      mcp_bytes_in INTEGER NOT NULL DEFAULT 0,
      mcp_bytes_out INTEGER NOT NULL DEFAULT 0,
      est_mcp_tokens INTEGER NOT NULL DEFAULT 0,
      last_tool TEXT,
      last_seen_at TEXT NOT NULL,
      first_seen_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS improvement_items (
      item_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium',
      project TEXT NOT NULL DEFAULT '*',
      component TEXT NOT NULL DEFAULT '*',
      title TEXT NOT NULL,
      evidence_summary TEXT,
      root_cause TEXT,
      proposed_fix TEXT,
      occurrences INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open',
      linked_lesson_id INTEGER,
      linked_worktree_id TEXT,
      linked_task_id TEXT,
      before_metric_json TEXT,
      after_metric_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_improvement_status ON improvement_items(status, severity, updated_at DESC);

    CREATE TABLE IF NOT EXISTS agent_skill_calibration (
      member TEXT NOT NULL,
      category TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      delta INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member, category)
    );

    CREATE TABLE IF NOT EXISTS asset_nodes (
      asset_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      asset_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      ref_path TEXT,
      parent_asset_id TEXT,
      scope_status TEXT NOT NULL DEFAULT 'in_scope',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_asset_nodes_project ON asset_nodes(project, kind);
    CREATE INDEX IF NOT EXISTS idx_asset_nodes_project_folded ON asset_nodes(LOWER(project), updated_at DESC, asset_id ASC);
    CREATE INDEX IF NOT EXISTS idx_asset_nodes_parent ON asset_nodes(parent_asset_id);

    CREATE TABLE IF NOT EXISTS asset_edges (
      edge_id TEXT PRIMARY KEY,
      from_asset_id TEXT NOT NULL,
      to_asset_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(from_asset_id, to_asset_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_asset_edges_from ON asset_edges(from_asset_id);
    CREATE INDEX IF NOT EXISTS idx_asset_edges_to ON asset_edges(to_asset_id);

    CREATE TABLE IF NOT EXISTS exploration_nodes (
      node_id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      project TEXT NOT NULL DEFAULT '*',
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      priority INTEGER NOT NULL DEFAULT 50,
      severity TEXT NOT NULL DEFAULT 'info',
      owner_agent TEXT,
      lease_expires_at TEXT,
      linked_task_id TEXT,
      verified_receipt_id TEXT,
      dedupe_key TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exp_nodes_mission ON exploration_nodes(mission_id, kind, status);
    CREATE INDEX IF NOT EXISTS idx_exp_nodes_owner ON exploration_nodes(owner_agent, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_nodes_dedupe ON exploration_nodes(LOWER(project), mission_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS exploration_edges (
      edge_id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      from_node_id TEXT NOT NULL,
      to_node_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      UNIQUE(mission_id, from_node_id, to_node_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_exp_edges_mission ON exploration_edges(mission_id);

    CREATE TABLE IF NOT EXISTS exploration_anchors (
      anchor_id TEXT PRIMARY KEY,
      mission_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      anchor_role TEXT NOT NULL DEFAULT 'targets',
      created_at TEXT NOT NULL,
      UNIQUE(node_id, asset_id, anchor_role)
    );
    CREATE INDEX IF NOT EXISTS idx_exp_anchors_asset ON exploration_anchors(asset_id);
    CREATE INDEX IF NOT EXISTS idx_exp_anchors_mission ON exploration_anchors(mission_id);

    CREATE TABLE IF NOT EXISTS evidence_receipts (
      receipt_id TEXT PRIMARY KEY,
      mission_id TEXT,
      project TEXT NOT NULL DEFAULT '*',
      task_id TEXT,
      node_id TEXT,
      asset_id TEXT,
      kind TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'collab-hub',
      summary TEXT NOT NULL,
      command_or_ref TEXT NOT NULL DEFAULT '',
      exit_code INTEGER,
      payload_sha256 TEXT NOT NULL,
      payload_text TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_mission ON evidence_receipts(mission_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_receipts_node ON evidence_receipts(node_id);
    CREATE INDEX IF NOT EXISTS idx_receipts_asset ON evidence_receipts(asset_id);

    CREATE TABLE IF NOT EXISTS execution_brakes (
      brake_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope_project TEXT NOT NULL DEFAULT '*',
      target_pattern TEXT NOT NULL DEFAULT '*',
      action_types_json TEXT NOT NULL DEFAULT '["*"]',
      risk_level TEXT NOT NULL DEFAULT 'high',
      threshold INTEGER,
      effect TEXT NOT NULL DEFAULT 'require_approval',
      reason TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_exec_brakes_enabled ON execution_brakes(enabled, kind);

    CREATE TABLE IF NOT EXISTS approval_requests (
      approval_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'pending',
      risk_level TEXT NOT NULL DEFAULT 'high',
      action_type TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'collab-hub',
      member TEXT,
      project_dir TEXT,
      batch_id TEXT,
      summary TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      payload_preview_json TEXT NOT NULL DEFAULT '{}',
      resume_payload_json TEXT,
      matched_brake_id TEXT,
      decision_by TEXT,
      decision_note TEXT,
      decided_at TEXT,
      consumed_at TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_status ON approval_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_approvals_hash ON approval_requests(payload_sha256, status);

    CREATE TABLE IF NOT EXISTS pre_send_lease_cleanups (
      clean_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      dispatch_token TEXT NOT NULL,
      kind TEXT NOT NULL,
      project_dir TEXT NOT NULL DEFAULT '',
      member TEXT NOT NULL DEFAULT '',
      paths_json TEXT NOT NULL DEFAULT '[]',
      reservation_ids_json TEXT NOT NULL DEFAULT '[]',
      claim_id TEXT,
      task_scope TEXT,
      expected_notes TEXT,
      in_flight_pid INTEGER,
      in_flight_at TEXT,
      in_flight_token TEXT,
      require_token_verify INTEGER NOT NULL DEFAULT 0,
      verify_until TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pre_send_cleanups_task ON pre_send_lease_cleanups(task_id, dispatch_token);

    CREATE TABLE IF NOT EXISTS schema_migrations (
      migration_id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hub_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_steering (
      steering_id TEXT PRIMARY KEY,
      task_id TEXT,
      room_id TEXT,
      actor TEXT NOT NULL DEFAULT 'operator',
      priority TEXT NOT NULL DEFAULT 'high',
      instruction TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      applied_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_steering_target ON task_steering(task_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS handoff_contracts (
      contract_id TEXT PRIMARY KEY,
      from_task_id TEXT NOT NULL,
      to_task_id TEXT,
      batch_id TEXT,
      schema_version TEXT NOT NULL DEFAULT '1',
      files_touched_json TEXT NOT NULL DEFAULT '[]',
      contract_changes_json TEXT NOT NULL DEFAULT '[]',
      verification_proof_json TEXT NOT NULL DEFAULT '{}',
      open_risks_json TEXT NOT NULL DEFAULT '[]',
      validation_status TEXT NOT NULL DEFAULT 'valid',
      validation_errors_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_handoff_contracts_task ON handoff_contracts(from_task_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS batch_budgets (
      batch_id TEXT PRIMARY KEY,
      project_dir TEXT,
      max_tokens INTEGER,
      max_cost_usd REAL,
      max_loop_steps INTEGER NOT NULL DEFAULT 24,
      status TEXT NOT NULL DEFAULT 'active',
      spent_tokens INTEGER NOT NULL DEFAULT 0,
      spent_cost_usd REAL NOT NULL DEFAULT 0,
      paused_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deferred_resumes (
      resume_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      member TEXT NOT NULL,
      auto_resume INTEGER NOT NULL DEFAULT 0,
      fallback_member TEXT,
      status TEXT NOT NULL DEFAULT 'waiting',
      trigger_after TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deferred_resumes_status ON deferred_resumes(status, member);

    CREATE TABLE IF NOT EXISTS task_steps (
      step_id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      log_id INTEGER,
      kind TEXT NOT NULL,
      tool_name TEXT,
      file_path TEXT,
      summary TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      duration_ms INTEGER,
      tokens_delta INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_steps_task_id ON task_steps(task_id, step_id ASC);

    CREATE TABLE IF NOT EXISTS ui_layouts (
      scope TEXT PRIMARY KEY,
      layout_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TRIGGER IF NOT EXISTS trg_collab_rooms_topo_ai AFTER INSERT ON collab_rooms BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(NEW.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(NEW.updated_at, hub_meta.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_collab_rooms_topo_au AFTER UPDATE OF room_dir ON collab_rooms WHEN OLD.room_dir IS NOT NEW.room_dir BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(NEW.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(NEW.updated_at, hub_meta.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_collab_rooms_topo_ad AFTER DELETE ON collab_rooms BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(OLD.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(OLD.updated_at, hub_meta.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_hub_meta_canon_dir_ai AFTER INSERT ON hub_meta WHEN NEW.key >= 'room_canon_dir:' AND NEW.key < 'room_canon_dir;' BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(NEW.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(NEW.updated_at, hub_meta.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_hub_meta_canon_dir_au AFTER UPDATE ON hub_meta WHEN ((NEW.key >= 'room_canon_dir:' AND NEW.key < 'room_canon_dir;') OR (OLD.key >= 'room_canon_dir:' AND OLD.key < 'room_canon_dir;')) AND (OLD.value IS NOT NEW.value OR OLD.key IS NOT NEW.key) BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(NEW.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(NEW.updated_at, hub_meta.updated_at);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_hub_meta_canon_dir_ad AFTER DELETE ON hub_meta WHEN OLD.key >= 'room_canon_dir:' AND OLD.key < 'room_canon_dir;' BEGIN
      INSERT INTO hub_meta (key, value, updated_at) VALUES ('room_dir_topology_rev', '1', COALESCE(OLD.updated_at, ''))
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(hub_meta.value AS INTEGER) + 1 AS TEXT), updated_at = COALESCE(OLD.updated_at, hub_meta.updated_at);
    END;
  `);

  let dbInstanceRow = db.prepare("SELECT value FROM hub_meta WHERE key = 'db_instance_id'").get();
  const hadExistingInstance = Boolean(dbInstanceRow?.value);
  if (!dbInstanceRow?.value) {
    const newInstanceId = randomUUID().replaceAll('-', '').slice(0, 16);
    db.prepare("INSERT OR IGNORE INTO hub_meta (key, value, updated_at) VALUES ('db_instance_id', ?, ?)")
      .run(newInstanceId, new Date().toISOString());
    dbInstanceRow = db.prepare("SELECT value FROM hub_meta WHERE key = 'db_instance_id'").get();
  }
  db.__collabHubInstanceId = String(dbInstanceRow.value);
  db.__collabHubIsClonedCopy = false;
  db.__collabHubOwnershipUnverified = false;
  if (!isMemoryDbPath(db.__collabHubPath) && db.__collabHubCanonicalPath && db.__collabHubCanonicalPath !== ':memory:') {
    const existingCanonRow = db.prepare("SELECT value FROM hub_meta WHERE key = 'db_canonical_path'").get();
    if (!existingCanonRow?.value) {
      const hasLegacyPending = Boolean(
        db.prepare("SELECT 1 FROM hub_meta WHERE key >= 'memory_note_pending_export:' AND key < 'memory_note_pending_export;' LIMIT 1").get(),
      );
      const hasExistingNotes = Boolean(
        db.prepare('SELECT 1 FROM memory_notes LIMIT 1').get(),
      );
      if (hadExistingInstance || hasLegacyPending || hasExistingNotes || currentVersion > 0) {
        db.__collabHubOwnershipUnverified = true;
      } else {
        db.prepare("INSERT OR IGNORE INTO hub_meta (key, value, updated_at) VALUES ('db_canonical_path', ?, ?)")
          .run(db.__collabHubCanonicalPath, new Date().toISOString());
      }
    } else if (String(existingCanonRow.value) !== db.__collabHubCanonicalPath) {
      db.__collabHubIsClonedCopy = true;
    }
  }

  // Safe forward-compatible migrations for existing hub.db
  ensureColumn(db, 'consensus_rounds', 'dispatched_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'consensus_rounds', 'synced_task_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'tasks', 'mail_message_id', 'TEXT');
  ensureColumn(db, 'tasks', 'dispatch_token', 'TEXT');
  ensureColumn(db, 'tasks', 'attempted_at', 'TEXT');
  const addedMailReserveAttempted = ensureColumn(db, 'tasks', 'mail_reserve_attempted', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tasks', 'depends_on_json', 'TEXT');
  ensureColumn(db, 'tasks', 'owner_pid', 'INTEGER');
  ensureColumn(db, 'mcp_servers', 'group_name', "TEXT NOT NULL DEFAULT 'default'");
  ensureColumn(db, 'tasks', 'owner_token', 'TEXT');
  ensureColumn(db, 'tasks', 'cancel_requested_at', 'TEXT');
  ensureColumn(db, 'tasks', 'cancel_reason', 'TEXT');
  ensureColumn(db, 'member_status', 'cooldown_channel', 'TEXT');
  ensureColumn(db, 'worktrees', 'reviewed_head_sha', 'TEXT');
  ensureColumn(db, 'worktrees', 'verified_head_sha', 'TEXT');
  ensureColumn(db, 'worktrees', 'verify_status', 'TEXT');
  ensureColumn(db, 'worktrees', 'verify_summary', 'TEXT');
  ensureColumn(db, 'worktrees', 'isolated_port', 'INTEGER');
  const dupPorts = db.prepare(`
    SELECT isolated_port FROM worktrees
    WHERE state = 'active' AND isolated_port IS NOT NULL
    GROUP BY isolated_port HAVING COUNT(*) > 1
  `).all();
  if (dupPorts.length > 0) {
    const usedPorts = new Set(
      db.prepare("SELECT isolated_port FROM worktrees WHERE state = 'active' AND isolated_port IS NOT NULL")
        .all()
        .map((r) => Number(r.isolated_port))
        .filter((n) => Number.isInteger(n)),
    );
    const updPort = db.prepare('UPDATE worktrees SET isolated_port = ? WHERE task_id = ?');
    for (const { isolated_port: dupPort } of dupPorts) {
      const clashRows = db.prepare(`
        SELECT task_id FROM worktrees
        WHERE state = 'active' AND isolated_port = ?
        ORDER BY updated_at DESC, created_at DESC, task_id ASC
      `).all(dupPort);
      for (let i = 1; i < clashRows.length; i += 1) {
        let candidate = null;
        for (let p = 15000; p <= 29999; p += 1) {
          if (!usedPorts.has(p)) {
            candidate = p;
            usedPorts.add(p);
            break;
          }
        }
        updPort.run(candidate, clashRows[i].task_id);
      }
    }
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_active_port ON worktrees(isolated_port) WHERE state = 'active' AND isolated_port IS NOT NULL;");
  ensureColumn(db, 'workflow_plans', 'plan_sha256', 'TEXT');
  ensureColumn(db, 'room_claims', 'task_scope', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'memory_notes', 'trust_tier', "TEXT NOT NULL DEFAULT 'observed'");
  ensureColumn(db, 'memory_notes', 'supersedes_slug', 'TEXT');
  ensureColumn(db, 'memory_notes', 'superseded_by', 'TEXT');
  ensureColumn(db, 'memory_notes', 'superseded_at', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_notes_active ON memory_notes(project, superseded_by, updated_at DESC);');
  ensureColumn(db, 'collab_rooms', 'claims_file_dirty', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'collab_rooms', 'room_log_reconcile_needed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'collab_rooms', 'room_log_last_size', 'INTEGER NOT NULL DEFAULT 0');
  const addedRoomLogFileSynced = ensureColumn(db, 'room_log', 'file_synced', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'room_log', 'is_system_init', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('DROP INDEX IF EXISTS idx_room_log_single_init;');
  db.exec(`
    UPDATE room_log
    SET is_system_init = 1
    WHERE is_system_init = 0
      AND id IN (
        SELECT MIN(id)
        FROM room_log
        WHERE actor = 'collab-hub'
          AND kind = 'init'
          AND message LIKE 'Room initialized:%'
        GROUP BY room_id
      );
  `);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_room_log_system_init ON room_log(room_id) WHERE is_system_init = 1;');
  const MIG_R20_ROOM_LOG_RECONCILE = 'v320_r20_room_log_reconcile';
  const hasRoomLogReconcileMig = Boolean(
    db.prepare('SELECT 1 FROM schema_migrations WHERE migration_id = ?').get(MIG_R20_ROOM_LOG_RECONCILE),
  );
  if (!hasRoomLogReconcileMig || addedRoomLogFileSynced) {
    db.exec(`
      UPDATE collab_rooms
      SET room_log_reconcile_needed = 1
      WHERE room_id IN (SELECT DISTINCT room_id FROM room_log);
    `);
    db.exec('UPDATE room_log SET file_synced = 2;');
    db.prepare('INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES (?, ?)')
      .run(MIG_R20_ROOM_LOG_RECONCILE, new Date().toISOString());
  }
  const MIG_R26_ROOM_LOG_RECONCILE = 'v320_r26_room_log_reconcile';
  const hasR26ReconcileMig = Boolean(
    db.prepare('SELECT 1 FROM schema_migrations WHERE migration_id = ?').get(MIG_R26_ROOM_LOG_RECONCILE),
  );
  if (!hasR26ReconcileMig) {
    db.exec(`
      UPDATE collab_rooms
      SET room_log_last_size = 0,
          room_log_reconcile_needed = 1
      WHERE room_id IN (SELECT DISTINCT room_id FROM room_log);
    `);
    db.exec(`
      UPDATE collab_rooms
      SET claims_file_dirty = 1
      WHERE room_id IN (SELECT DISTINCT room_id FROM room_claims);
    `);
    db.prepare('INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES (?, ?)')
      .run(MIG_R26_ROOM_LOG_RECONCILE, new Date().toISOString());
  }
  const MIG_R27_CLAIMS_ORIGIN_BACKFILL = 'v320_r27_claims_origin_backfill';
  const hasR27ClaimsMig = Boolean(
    db.prepare('SELECT 1 FROM schema_migrations WHERE migration_id = ?').get(MIG_R27_CLAIMS_ORIGIN_BACKFILL),
  );
  if (!hasR27ClaimsMig) {
    db.exec(`
      UPDATE collab_rooms
      SET claims_file_dirty = 1
      WHERE room_id IN (SELECT DISTINCT room_id FROM room_claims WHERE status = 'active');
    `);
    db.prepare('INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES (?, ?)')
      .run(MIG_R27_CLAIMS_ORIGIN_BACKFILL, new Date().toISOString());
  }
  const unsyncedLogIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_room_log_unsynced'").get();
  if (!unsyncedLogIdx || !/file_synced\s*!=\s*1/i.test(String(unsyncedLogIdx.sql || ''))) {
    db.exec('DROP INDEX IF EXISTS idx_room_log_unsynced;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_room_log_unsynced ON room_log(room_id, id ASC) WHERE file_synced != 1;');
  }
  ensureColumn(db, 'pre_send_lease_cleanups', 'reservation_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'pre_send_lease_cleanups', 'task_scope', 'TEXT');
  ensureColumn(db, 'pre_send_lease_cleanups', 'expected_notes', 'TEXT');
  ensureColumn(db, 'pre_send_lease_cleanups', 'in_flight_pid', 'INTEGER');
  ensureColumn(db, 'pre_send_lease_cleanups', 'in_flight_at', 'TEXT');
  ensureColumn(db, 'pre_send_lease_cleanups', 'in_flight_token', 'TEXT');
  const addedRequireTokenVerify = ensureColumn(db, 'pre_send_lease_cleanups', 'require_token_verify', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'pre_send_lease_cleanups', 'verify_until', 'TEXT');
  const MIG_R13_LEASE_VERIFY = 'v320_r13_mail_lease_verify_backfill';
  const hasLeaseVerifyMig = Boolean(
    db.prepare('SELECT 1 FROM schema_migrations WHERE migration_id = ?').get(MIG_R13_LEASE_VERIFY),
  );
  if (!hasLeaseVerifyMig || addedMailReserveAttempted || addedRequireTokenVerify) {
    const pendingTaskRows = db.prepare(`
      SELECT task_id, meta_json
      FROM tasks
      WHERE state IN ('dispatching', 'cancelled', 'uncertain')
        AND external_id IS NULL
        AND mail_reserve_attempted = 0
        AND meta_json LIKE '%pre_send_pending%'
    `).all();
    const markTaskAttempted = db.prepare('UPDATE tasks SET mail_reserve_attempted = 1 WHERE task_id = ?');
    for (const row of pendingTaskRows) {
      let meta = null;
      try { meta = JSON.parse(row.meta_json || 'null'); } catch { meta = null; }
      if (meta && meta.pre_send_pending === true && Array.isArray(meta.reserve_paths) && meta.reserve_paths.length > 0) {
        markTaskAttempted.run(row.task_id);
      }
    }

    db.exec(`
      UPDATE pre_send_lease_cleanups
      SET require_token_verify = 1
      WHERE kind = 'mail_lease'
        AND require_token_verify = 0
    `);

    db.prepare('INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES (?, ?)')
      .run(MIG_R13_LEASE_VERIFY, new Date().toISOString());
  }
  ensureColumn(db, 'approval_requests', 'resume_payload_json', 'TEXT');
  const dedupeIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_exp_nodes_dedupe'").get();
  if (!dedupeIdx || !/lower\s*\(\s*project\s*\)/i.test(String(dedupeIdx.sql || ''))) {
    db.exec('DROP INDEX IF EXISTS idx_exp_nodes_dedupe;');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_nodes_dedupe ON exploration_nodes(LOWER(project), mission_id, dedupe_key) WHERE dedupe_key IS NOT NULL;');
  }

  // Enable FTS5 virtual table for memory_notes (atomically rebuilt inside schema version migration)
  try {
    const hadFts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_notes_fts'").get());
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(
        project, slug, title, tags, content,
        content='memory_notes',
        content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS memory_notes_ai AFTER INSERT ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(rowid, project, slug, title, tags, content)
        VALUES (new.id, new.project, new.slug, new.title, new.tags, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_notes_ad AFTER DELETE ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(memory_notes_fts, rowid, project, slug, title, tags, content)
        VALUES ('delete', old.id, old.project, old.slug, old.title, old.tags, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memory_notes_au AFTER UPDATE ON memory_notes BEGIN
        INSERT INTO memory_notes_fts(memory_notes_fts, rowid, project, slug, title, tags, content)
        VALUES ('delete', old.id, old.project, old.slug, old.title, old.tags, old.content);
        INSERT INTO memory_notes_fts(rowid, project, slug, title, tags, content)
        VALUES (new.id, new.project, new.slug, new.title, new.tags, new.content);
      END;
    `);
    if (!hadFts || currentVersion < SCHEMA_VERSION) {
      db.exec("INSERT INTO memory_notes_fts(memory_notes_fts) VALUES('rebuild');");
    }
  } catch {
    // Graceful fallback if FTS5 unavailable
  }

  // Seed dynamic agents table + built-in prompt recipes
  ensureAgentsTable(db);
  ensureRecipesTable(db);

  // CollabHub v6.0 additive tables (idempotent expand-only DDL; keeps SCHEMA_VERSION = 320 invariant intact)
  db.exec(`
    CREATE TABLE IF NOT EXISTS v6_governance_charter (
      rule_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'never_do',
      scope TEXT NOT NULL DEFAULT 'global',
      enforcement TEXT NOT NULL DEFAULT 'closed',
      title TEXT NOT NULL,
      pattern TEXT NOT NULL,
      rationale TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      hit_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v6_governance_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v6_escalations (
      escalation_id TEXT PRIMARY KEY,
      cluster_key TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'medium',
      category TEXT NOT NULL DEFAULT 'policy',
      worker_id TEXT,
      chief_id TEXT,
      task_id TEXT,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      taint_source TEXT NOT NULL DEFAULT 'trusted',
      status TEXT NOT NULL DEFAULT 'open',
      decision TEXT,
      decided_by TEXT,
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_v6_esc_cluster_status ON v6_escalations(status, cluster_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_v6_esc_severity ON v6_escalations(status, severity, created_at DESC);

    CREATE TABLE IF NOT EXISTS v6_institutions (
      institution_id TEXT PRIMARY KEY,
      tier TEXT NOT NULL DEFAULT 'L2_automated_check',
      title TEXT NOT NULL,
      trigger_pattern TEXT NOT NULL,
      executable_check TEXT NOT NULL,
      rationale TEXT NOT NULL,
      source_decision_id TEXT,
      hit_count INTEGER NOT NULL DEFAULT 0,
      false_positive_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      falsified_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v6_inst_tier_status ON v6_institutions(status, tier, updated_at DESC);

    CREATE TABLE IF NOT EXISTS v6_logical_fleet (
      worker_id TEXT PRIMARY KEY,
      pool_tier TEXT NOT NULL DEFAULT 'tier_b_logical',
      role TEXT NOT NULL DEFAULT 'specialist',
      provider TEXT NOT NULL DEFAULT 'codex',
      chief_id TEXT,
      cluster_key TEXT NOT NULL DEFAULT 'default',
      state TEXT NOT NULL DEFAULT 'idle',
      current_task_id TEXT,
      claim_version INTEGER NOT NULL DEFAULT 0,
      monthly_budget_usd REAL NOT NULL DEFAULT 25.0,
      monthly_spent_usd REAL NOT NULL DEFAULT 0.0,
      paused INTEGER NOT NULL DEFAULT 0,
      wakeup_coalesced_count INTEGER NOT NULL DEFAULT 0,
      last_wakeup_at TEXT,
      last_heartbeat_at TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_v6_fleet_cluster_state ON v6_logical_fleet(cluster_key, state);
    CREATE INDEX IF NOT EXISTS idx_v6_fleet_chief ON v6_logical_fleet(chief_id, state);
    CREATE INDEX IF NOT EXISTS idx_v6_fleet_pool ON v6_logical_fleet(pool_tier, state);

    CREATE TABLE IF NOT EXISTS v6_fleet_rollups (
      cluster_key TEXT PRIMARY KEY,
      total_workers INTEGER NOT NULL DEFAULT 0,
      active_workers INTEGER NOT NULL DEFAULT 0,
      idle_workers INTEGER NOT NULL DEFAULT 0,
      paused_workers INTEGER NOT NULL DEFAULT 0,
      error_workers INTEGER NOT NULL DEFAULT 0,
      total_spent_usd REAL NOT NULL DEFAULT 0.0,
      total_budget_usd REAL NOT NULL DEFAULT 0.0,
      open_escalations INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v6_war_rooms (
      war_room_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      chief_id TEXT,
      governance_tier TEXT NOT NULL DEFAULT 'tier_2_risk_gated',
      status TEXT NOT NULL DEFAULT 'active',
      context_mode TEXT NOT NULL DEFAULT 'file_handoff',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      participants_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v6_routines (
      routine_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      trigger_mode TEXT NOT NULL DEFAULT 'event',
      event_filter TEXT NOT NULL DEFAULT '',
      cron_expr TEXT NOT NULL DEFAULT '',
      coalesce_window_ms INTEGER NOT NULL DEFAULT 15000,
      budget_cap_usd REAL NOT NULL DEFAULT 2.0,
      spent_usd REAL NOT NULL DEFAULT 0.0,
      action_payload_json TEXT NOT NULL DEFAULT '{}',
      paused INTEGER NOT NULL DEFAULT 0,
      fire_count INTEGER NOT NULL DEFAULT 0,
      coalesced_skips INTEGER NOT NULL DEFAULT 0,
      last_fired_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v6_microapps (
      app_id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_sop TEXT NOT NULL DEFAULT '',
      schema_json TEXT NOT NULL DEFAULT '{}',
      data_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT 'operator',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS v6_arena_runs (
      arena_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      spec_summary TEXT NOT NULL,
      context_policy TEXT NOT NULL DEFAULT 'blind_isolated',
      risk_level TEXT NOT NULL DEFAULT 'medium',
      max_review_rounds INTEGER NOT NULL DEFAULT 2,
      current_round INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      candidates_json TEXT NOT NULL DEFAULT '[]',
      verifications_json TEXT NOT NULL DEFAULT '[]',
      review_rounds_json TEXT NOT NULL DEFAULT '[]',
      winner_candidate_id TEXT,
      falsified_reason TEXT,
      taint_warnings_json TEXT NOT NULL DEFAULT '[]',
      budget_cap_usd REAL NOT NULL DEFAULT 5.0,
      spent_usd REAL NOT NULL DEFAULT 0.0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Drop unused empty legacy prototype tables if they exist with 0 rows
  if (currentVersion < 310) {
    for (const legacyTable of ['blackboard_entries']) {
      try {
        const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(legacyTable);
        if (exists) {
          const rowCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${legacyTable}"`).get()?.c || 0);
          if (rowCount === 0) db.exec(`DROP TABLE "${legacyTable}";`);
        }
      } catch { /* ignore if locked */ }
    }
  }

  if (currentVersion < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
  db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

/**
 * Bounded retention budget for append-only `events` and `task_logs` tables so long-running hubs
 * never bloat SQLite unboundedly.
 */
export function pruneRetentionTables(db, { maxEvents = 10000, maxLogs = 20000, maxDeletePerCall = 500 } = {}) {
  let prunedEvents = 0;
  let prunedLogs = 0;
  const batchCap = Math.max(1, Math.min(5000, Number(maxDeletePerCall) || 500));
  try {
    const evCut = db.prepare('SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?').get(maxEvents);
    if (evCut?.id) {
      // Never delete events belonging to non-terminal tasks, and cap deletion per call to `batchCap` rows
      prunedEvents = db.prepare(`
        DELETE FROM events
        WHERE id IN (
          SELECT e.id FROM events e
          LEFT JOIN tasks t ON t.task_id = e.task_id
          WHERE e.id <= ?
            AND (e.task_id IS NULL OR t.task_id IS NULL OR t.state IN ('completed', 'failed', 'rerouted', 'cancelled'))
          ORDER BY e.id ASC
          LIMIT ?
        )
      `).run(evCut.id, batchCap).changes || 0;
    }
  } catch { /* best-effort */ }
  try {
    const logCut = db.prepare('SELECT id FROM task_logs ORDER BY id DESC LIMIT 1 OFFSET ?').get(maxLogs);
    if (logCut?.id) {
      prunedLogs = db.prepare(`
        DELETE FROM task_logs
        WHERE id IN (
          SELECT l.id FROM task_logs l
          LEFT JOIN tasks t ON t.task_id = l.task_id
          WHERE l.id <= ?
            AND (t.task_id IS NULL OR t.state IN ('completed', 'failed', 'rerouted', 'cancelled'))
          ORDER BY l.id ASC
          LIMIT ?
        )
      `).run(logCut.id, batchCap).changes || 0;
    }
  } catch { /* best-effort */ }
  return { pruned_events: prunedEvents, pruned_logs: prunedLogs };
}

/**
 * Best-effort audit logging: never throws into a caller after an external dispatch succeeded.
 * Publishes real-time event onto hubBus for SSE subscribers (carrying event_id for cross-process dedupe).
 */
export function logEvent(db, { taskId = null, eventType, actor = 'collab-hub', payload = null }) {
  try {
    const now = new Date().toISOString();
    const rawPayloadJson = (payload !== undefined && payload !== null) ? (JSON.stringify(payload) ?? null) : null;
    const snapshotPayload = rawPayloadJson !== null ? JSON.parse(rawPayloadJson) : null;
    const res = db.prepare(`
      INSERT INTO events (task_id, event_type, actor, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(taskId, eventType, actor, rawPayloadJson, now);
    if (Number(res?.changes || 0) !== 1) return 0;
    const eventId = Number(res.lastInsertRowid || 0);
    if (eventId <= 0) return 0;
    if (!db.isTransaction) {
      db.__committedEventTip = Math.max(Number(db.__committedEventTip || 0), eventId);
    }
    const pubPayload = { id: eventId, task_id: taskId, actor, payload: snapshotPayload, created_at: now, source_pid: process.pid };
    const txQueue = PENDING_TX_EVENTS.get(db);
    if (txQueue && db.isTransaction) {
      txQueue.set(eventId, { eventType, payload: pubPayload, rawPayloadJson });
    } else {
      if (txQueue && txQueue.size > 0) flushCommittedBusEvents(db);
      publishCommittedBusEvent(db, {
        eventType,
        payload: pubPayload,
        rawPayloadJson,
        verifyPersisted: false,
      });
    }
    return eventId;
  } catch (err) {
    console.error(`[collab-hub] best-effort logEvent failed (${eventType}): ${err.message}`);
    return 0;
  }
}

setAuditEventLogger(logEvent);

export function getMemberStatuses(db, { desktopTtlMs = DESKTOP_FRESHNESS_TTL_MS } = {}) {
  const agents = listAgents(db);
  const statusRows = new Map(db.prepare('SELECT * FROM member_status').all().map((r) => [r.member, r]));
  const nowMs = Date.now();

  return agents.map((agent) => {
    const r = statusRows.get(agent.id) || {
      member: agent.id,
      channel: agent.defaultChannel,
      state: 'unknown',
      cooldown_until: null,
      cooldown_reason: null,
      cooldown_channel: null,
      sessions_json: '[]',
      detail: 'Not probed yet',
      checked_at: agent.updated_at,
    };
    const cooldownUntilMs = r.cooldown_until ? Date.parse(r.cooldown_until) : 0;
    const cooldownActive = Number.isFinite(cooldownUntilMs) && cooldownUntilMs > nowMs;
    const cooldownChannel = cooldownActive ? (r.cooldown_channel || null) : null;
    const cooldownAppliesToCurrent = cooldownActive && (!cooldownChannel || cooldownChannel === r.channel);

    const checkedMs = Date.parse(r.checked_at || '');
    const ageMs = Number.isFinite(checkedMs) ? Math.max(0, nowMs - checkedMs) : Infinity;
    const isDesktopSnap = r.channel === 'desktop-native';
    const isStale = isDesktopSnap && ['online', 'idle'].includes(r.state) && ageMs > desktopTtlMs;

    let effectiveState = r.state;
    if (cooldownAppliesToCurrent) effectiveState = 'cooldown';
    else if (isStale) effectiveState = 'stale';

    let sessions = [];
    try { sessions = JSON.parse(r.sessions_json || '[]'); } catch { sessions = []; }
    return {
      member: agent.id,
      name: agent.name,
      driver: agent.driver,
      builtin: agent.builtin,
      channel: r.channel,
      state: effectiveState,
      raw_state: r.state,
      is_stale: isStale,
      age_s: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : null,
      in_cooldown: cooldownAppliesToCurrent,
      cli_in_cooldown: cooldownActive && cooldownChannel === 'claude-cli',
      cooldown_channel: cooldownChannel,
      cooldown_until: cooldownActive ? r.cooldown_until : null,
      cooldown_remaining_s: cooldownActive ? Math.ceil((cooldownUntilMs - nowMs) / 1000) : 0,
      cooldown_reason: cooldownActive ? r.cooldown_reason : null,
      sessions,
      detail: isStale ? `${r.detail || ''} (快照已过期 ${Math.round(ageMs / 60000)}m，需协调器刷新)`.trim() : r.detail,
      checked_at: r.checked_at,
      roles: agent.roles,
      capabilities: agent.capabilities,
      config: agent.config,
    };
  });
}

export function isRegisteredAgent(db, member) {
  if (typeof member !== 'string') return false;
  return Boolean(db.prepare('SELECT 1 FROM agents WHERE agent_id = ? AND enabled = 1').get(member));
}

export function upsertMemberStatus(db, {
  member, channel, state, sessions, detail,
  cooldownUntil = undefined, cooldownReason = undefined, cooldownChannel = undefined,
}) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const now = new Date().toISOString();
  const hasCdUntil = cooldownUntil !== undefined ? 1 : 0;
  const hasCdReason = cooldownReason !== undefined ? 1 : 0;
  const hasCdChan = cooldownChannel !== undefined ? 1 : 0;
  const hasSessions = sessions !== undefined ? 1 : 0;
  db.prepare(`
    INSERT INTO member_status (member, channel, state, cooldown_until, cooldown_reason, cooldown_channel, sessions_json, detail, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(member) DO UPDATE SET
      channel = excluded.channel,
      state = CASE
        WHEN ? = 0 AND member_status.state = 'cooldown'
          AND member_status.cooldown_until IS NOT NULL AND member_status.cooldown_until > excluded.checked_at
          AND (member_status.cooldown_channel IS NULL OR member_status.cooldown_channel = excluded.channel)
        THEN 'cooldown' ELSE excluded.state END,
      cooldown_until = CASE WHEN ? = 1 THEN excluded.cooldown_until ELSE member_status.cooldown_until END,
      cooldown_reason = CASE WHEN ? = 1 THEN excluded.cooldown_reason ELSE member_status.cooldown_reason END,
      cooldown_channel = CASE WHEN ? = 1 THEN excluded.cooldown_channel ELSE member_status.cooldown_channel END,
      sessions_json = CASE WHEN ? = 1 THEN excluded.sessions_json ELSE member_status.sessions_json END,
      detail = excluded.detail,
      checked_at = excluded.checked_at
  `).run(
    member, channel, state,
    hasCdUntil ? cooldownUntil : null,
    hasCdReason ? cooldownReason : null,
    hasCdChan ? cooldownChannel : null,
    hasSessions ? JSON.stringify(sessions) : '[]',
    detail ?? '', now,
    hasCdUntil, hasCdUntil, hasCdReason, hasCdChan, hasSessions,
  );
}

export function setMemberCooldown(db, member, seconds, reason, channel = null) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const boundedSec = Math.max(10, Math.min(86400, Number(seconds) || 1800));
  const until = new Date(Date.now() + boundedSec * 1000).toISOString();
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  const scopedChannel = channel || (member === 'claude' ? 'claude-cli' : (existing?.channel || MEMBERS[member]?.defaultChannel || 'unknown'));
  const preserveDesktopOnline = member === 'claude' && existing?.channel === 'desktop-native' && existing?.state === 'online' && scopedChannel === 'claude-cli';
  upsertMemberStatus(db, {
    member,
    channel: preserveDesktopOnline ? 'desktop-native' : scopedChannel,
    state: preserveDesktopOnline ? 'online' : 'cooldown',
    cooldownUntil: until,
    cooldownReason: String(reason || 'Manual cooldown').slice(0, 300),
    cooldownChannel: scopedChannel,
    detail: preserveDesktopOnline
      ? `${existing.detail} (CLI in cooldown until ${until})`
      : `Cooldown [${scopedChannel}] until ${until}: ${reason}`,
  });
  logEvent(db, { eventType: 'member.cooldown_set', actor: member, payload: { seconds: boundedSec, until, channel: scopedChannel, reason } });
  return { member, channel: scopedChannel, cooldown_until: until, seconds: boundedSec, reason };
}

const PASSIVE_HEARTBEAT_LAST = new Map();

/**
 * Passively refresh an active Desktop host member (`agy` | `codex` | `claude`) when
 * its MCP client communicates with CollabHub, preventing artificial `stale` drift.
 * Throttled to once every 60s per member and never overwrites active cooldowns.
 */
export function touchPassiveDesktopHeartbeat(db, memberId, clientName = '') {
  if (!db || db.__collabHubSnapshot || !['agy', 'codex', 'claude'].includes(memberId)) return false;
  const nowMs = Date.now();
  const prevMs = PASSIVE_HEARTBEAT_LAST.get(memberId) || 0;
  if (nowMs - prevMs < 60000) return false;
  if (!isRegisteredAgent(db, memberId)) return false;
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(memberId);
  if (existing?.cooldown_until && Date.parse(existing.cooldown_until) > nowMs && existing.state === 'cooldown') {
    return false;
  }
  upsertMemberStatus(db, {
    member: memberId,
    channel: 'desktop-native',
    state: 'online',
    detail: clientName
      ? `Active Desktop MCP session (${String(clientName).slice(0, 60)})`
      : 'Active Desktop MCP session (passive heartbeat)',
  });
  PASSIVE_HEARTBEAT_LAST.set(memberId, nowMs);
  return true;
}

function normalizeAuthProjectKey(projectDir) {
  const s = String(projectDir || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function channelProjectAuthKey(member, channel, projectDir) {
  const projKey = normalizeAuthProjectKey(projectDir);
  const hash = createHash('sha256').update(`${member}::${channel || 'default'}::${projKey}`, 'utf8').digest('hex').slice(0, 16);
  return `channel_project_auth_denied:${member}:${hash}`;
}

export function recordChannelProjectAuthDenied(db, {
  member,
  channel = 'claude-cli',
  projectDir,
  reason = 'WORKER_PROJECT_NOT_AUTHORIZED',
  ttlMs = 24 * 3600 * 1000,
} = {}) {
  if (!db || !member || !projectDir) return null;
  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + Math.max(60_000, Number(ttlMs) || 24 * 3600 * 1000)).toISOString();
  const key = channelProjectAuthKey(member, channel, projectDir);
  const value = JSON.stringify({
    member: String(member),
    channel: String(channel || 'default'),
    project_dir: normalizeAuthProjectKey(projectDir),
    reason: String(reason || 'WORKER_PROJECT_NOT_AUTHORIZED').slice(0, 240),
    recorded_at: new Date(nowMs).toISOString(),
    expires_at: expiresAt,
  });
  try {
    db.prepare(`
      INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, new Date(nowMs).toISOString());
    return { key, expires_at: expiresAt };
  } catch {
    return null;
  }
}

export function isChannelProjectAuthDenied(db, { member, channel = 'claude-cli', projectDir } = {}) {
  if (!db || !member || !projectDir) return false;
  try {
    const key = channelProjectAuthKey(member, channel, projectDir);
    const row = db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(key);
    if (!row?.value) return false;
    const parsed = JSON.parse(row.value);
    if (parsed?.expires_at && Date.parse(parsed.expires_at) <= Date.now()) {
      db.prepare('DELETE FROM hub_meta WHERE key = ?').run(key);
      return false;
    }
    return parsed?.project_dir === normalizeAuthProjectKey(projectDir);
  } catch {
    return false;
  }
}

export function clearChannelProjectAuthDenials(db, member = null) {
  if (!db) return 0;
  try {
    if (member) {
      return db.prepare("DELETE FROM hub_meta WHERE key LIKE ?").run(`channel_project_auth_denied:${member}:%`).changes;
    }
    return db.prepare("DELETE FROM hub_meta WHERE key LIKE 'channel_project_auth_denied:%'").run().changes;
  } catch {
    return 0;
  }
}

export function clearMemberCooldown(db, member) {
  assertValidAgentId(member);
  if (!isRegisteredAgent(db, member)) throw new Error(`Unknown or disabled agent: ${member}`);
  const existing = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  upsertMemberStatus(db, {
    member,
    channel: existing?.channel || MEMBERS[member]?.defaultChannel || 'unknown',
    state: existing?.state === 'cooldown' ? 'unknown' : (existing?.state || 'unknown'),
    cooldownUntil: null,
    cooldownReason: null,
    cooldownChannel: null,
    detail: 'Cooldown cleared; ready for re-probe',
  });
  clearChannelProjectAuthDenials(db, member);
  logEvent(db, { eventType: 'member.cooldown_cleared', actor: member });
  return { member, cleared: true };
}

export function parseTaskRow(row) {
  if (!row) return null;
  let evidence = null;
  let meta = null;
  let dependsOn = [];
  try { evidence = row.evidence_json ? JSON.parse(row.evidence_json) : null; } catch { evidence = null; }
  try { meta = row.meta_json ? JSON.parse(row.meta_json) : null; } catch { meta = null; }
  try { dependsOn = row.depends_on_json ? JSON.parse(row.depends_on_json) : []; } catch { dependsOn = []; }
  return {
    task_id: row.task_id,
    batch_id: row.batch_id,
    parent_task_id: row.parent_task_id,
    depends_on: Array.isArray(dependsOn) ? dependsOn : [],
    project_dir: row.project_dir,
    member: row.member,
    role: row.role,
    channel: row.channel,
    title: row.title,
    prompt: row.prompt,
    state: row.state,
    external_id: row.external_id,
    session_id: row.session_id,
    reply_generation: row.reply_generation,
    payload_sha256: row.payload_sha256,
    worktree_path: row.worktree_path,
    branch_name: row.branch_name,
    mail_message_id: row.mail_message_id ?? null,
    dispatch_token: row.dispatch_token ?? null,
    attempted_at: row.attempted_at ?? null,
    owner_pid: row.owner_pid ?? null,
    owner_token: row.owner_token ?? null,
    cancel_requested_at: row.cancel_requested_at ?? null,
    cancel_reason: row.cancel_reason ?? null,
    result_text: row.result_text,
    evidence,
    error_code: row.error_code,
    error_message: row.error_message,
    meta,
    created_at: row.created_at,
    updated_at: row.updated_at,
    completed_at: row.completed_at,
  };
}

const FLUSHING_MEMORY_EXPORTS_DBS = new WeakSet();
const MEMORY_EXPORT_CURSOR_KEY = 'memory_note_pending_export_cursor';
const MEMORY_DIR_OWNER_FILE = '.collab-hub-db-owner.json';

export function memoryNoteKeyHash(project, slug) {
  return createHash('sha256').update(`${project}\0${slug}`).digest('hex').slice(0, 24);
}

export function formatMemoryMarkdown({
  project, slug, title, tags, author, updatedAt, content,
  trustTier = 'observed', supersedesSlug = null, supersededBy = null,
}) {
  const lines = [
    '---',
    `project: ${project}`,
    `slug: ${slug}`,
    `title: ${JSON.stringify(String(title || '').trim())}`,
    `tags: ${JSON.stringify(String(tags || ''))}`,
    `author: ${JSON.stringify(String(author || 'coordinator'))}`,
  ];
  if (trustTier && trustTier !== 'observed') {
    lines.push(`trust_tier: ${JSON.stringify(String(trustTier))}`);
  }
  if (supersedesSlug) {
    lines.push(`supersedes_slug: ${JSON.stringify(String(supersedesSlug))}`);
  }
  if (supersededBy) {
    lines.push(`superseded_by: ${JSON.stringify(String(supersededBy))}`);
  }
  lines.push(`updated_at: ${updatedAt}`, '---', '', String(content || '').trim(), '');
  return lines.join('\n');
}

/**
 * Flush durably queued `memory_note_pending_export:*` outbox markers to Markdown files.
 * - Verifies DB ownership via explicit `owner_db_path` + per-directory `.collab-hub-db-owner.json`
 *   (refusing legacy unverified markers & cloned backup copies so source Markdown is never overwritten).
 * - Uses persistent keyset cursor pagination (`MEMORY_EXPORT_CURSOR_KEY`) so large backlogs of
 *   failing directories never starve downstream healthy exports across calls or DB reopens.
 * - Classifies SQLite read-only strictly by SQLite error code (`ERR_SQLITE_ERROR` & `primaryCode === 8`),
 *   never by path substring, and rethrows ownership/export failures when `bestEffort === false`.
 */
export function flushPendingMemoryExports(db, { project = null, slug = null, bestEffort = true, maxScan = 10000 } = {}) {
  const emptyRes = { flushed: 0, errors: [] };
  if (!db || db.isOpen === false || db.isTransaction || db.__collabHubSnapshot || FLUSHING_MEMORY_EXPORTS_DBS.has(db)) {
    return emptyRes;
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  const PAGE_SIZE = 100;
  const scanCap = Math.max(1, Math.min(20000, Number(maxScan) || 10000));
  const firstPageLimit = Math.min(PAGE_SIZE, scanCap);
  let pageAfterStmt = null;
  let pageRangeStmt = null;
  let targetRows = [];
  let savedCursor = '';
  let hasResumeCursor = false;
  let initialPage = [];
  try {
    pageAfterStmt = rawPrepare(`
      SELECT key, value FROM hub_meta
      WHERE key > ? AND key < 'memory_note_pending_export;'
      ORDER BY key ASC LIMIT ?
    `);
    pageRangeStmt = rawPrepare(`
      SELECT key, value FROM hub_meta
      WHERE key > ? AND key <= ?
      ORDER BY key ASC LIMIT ?
    `);
    if (project && slug) {
      const targetKey = `memory_note_pending_export:${memoryNoteKeyHash(project, slug)}`;
      targetRows = rawPrepare('SELECT key, value FROM hub_meta WHERE key = ?').all(targetKey);
    }
    const cursorRow = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(MEMORY_EXPORT_CURSOR_KEY);
    savedCursor = typeof cursorRow?.value === 'string' ? cursorRow.value : '';
    hasResumeCursor = savedCursor > 'memory_note_pending_export:' && savedCursor < 'memory_note_pending_export;';
    initialPage = pageAfterStmt.all(hasResumeCursor ? savedCursor : 'memory_note_pending_export:', firstPageLimit);
    if (initialPage.length === 0 && hasResumeCursor) {
      hasResumeCursor = false;
      initialPage = pageAfterStmt.all('memory_note_pending_export:', firstPageLimit);
    }
  } catch (err) {
    if (bestEffort) return emptyRes;
    throw err;
  }
  if (targetRows.length === 0 && initialPage.length === 0) {
    if (savedCursor) {
      try { rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(MEMORY_EXPORT_CURSOR_KEY); } catch {}
    }
    return emptyRes;
  }

  FLUSHING_MEMORY_EXPORTS_DBS.add(db);
  let flushed = 0;
  let scanned = 0;
  let loggedWarnings = 0;
  let stopSweep = false;
  let lastScannedKey = '';
  const errors = [];
  const visitedKeys = new Set();
  const curDbPath = db.__collabHubCanonicalPath || canonicalFilePath(db.__collabHubPath);
  const curDbId = getDbInstanceId(db);

  try {
    const readPendingStmt = rawPrepare('SELECT value FROM hub_meta WHERE key = ?');
    const delExactStmt = rawPrepare('DELETE FROM hub_meta WHERE key = ? AND value = ?');
    const readNoteStmt = rawPrepare(`
      SELECT project, slug, title, tags, author, file_path, content, trust_tier, supersedes_slug, superseded_by, updated_at
      FROM memory_notes WHERE project = ? AND slug = ?
    `);

    const processRow = (row) => {
      if (!row?.key?.startsWith('memory_note_pending_export:') || visitedKeys.has(row.key)) return;
      visitedKeys.add(row.key);
      scanned += 1;
      lastScannedKey = row.key;
      let tmp = null;
      let tmpOwner = null;
      let startedExportTx = false;
      let abortBeforeWriteError = null;
      try {
        rawExec('BEGIN IMMEDIATE;');
        startedExportTx = true;
        refreshDbOwnershipFlags(db);
        const curRow = readPendingStmt.get(row.key);
        if (!curRow?.value) {
          rawExec('COMMIT;');
          startedExportTx = false;
          return;
        }
        let rec = null;
        try { rec = JSON.parse(curRow.value); } catch { rec = null; }
        if (!rec?.project || !rec?.slug) {
          delExactStmt.run(row.key, curRow.value);
          rawExec('COMMIT;');
          startedExportTx = false;
          return;
        }
        if (!rec.owner_db_path) {
          rawExec('COMMIT;');
          startedExportTx = false;
          abortBeforeWriteError = Object.assign(
            new Error(`LEGACY_EXPORT_OWNERSHIP_UNVERIFIED: pending export ${row.key} lacks owner_db_path; refusing to overwrite target file`),
            { code: 'LEGACY_EXPORT_OWNERSHIP_UNVERIFIED' },
          );
          throw abortBeforeWriteError;
        }
        if (curDbPath && String(rec.owner_db_path) !== curDbPath) {
          rawExec('COMMIT;');
          startedExportTx = false;
          abortBeforeWriteError = Object.assign(
            new Error(`CROSS_DB_EXPORT_BLOCKED: refusing to export note owned by ${rec.owner_db_path} from DB at ${curDbPath}`),
            { code: 'CROSS_DB_EXPORT_BLOCKED' },
          );
          throw abortBeforeWriteError;
        }
        const committed = readNoteStmt.get(rec.project, rec.slug);
        if (!committed || !committed.file_path) {
          delExactStmt.run(row.key, curRow.value);
          rawExec('COMMIT;');
          startedExportTx = false;
          return;
        }
        const committedPath = String(committed.file_path);
        const committedDir = path.dirname(committedPath);
        fs.mkdirSync(committedDir, { recursive: true });
        const dirSt = fs.lstatSync(committedDir);
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          throw new Error('Security rule: memory note directory must not be a symlink');
        }
        try {
          const st = fs.lstatSync(committedPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('Security rule: memory note must not be a symlink');
          }
        } catch (stErr) {
          if (stErr?.code !== 'ENOENT') throw stErr;
        }

        const isFileBackedDb = Boolean(curDbPath && curDbPath !== ':memory:');
        const ownerMarkerPath = path.join(committedDir, MEMORY_DIR_OWNER_FILE);
        let needWriteOwnerMarker = false;
        let allowReplaceOwnerMarker = false;
        let ownerMarkerExists = false;
        try {
          const omSt = fs.lstatSync(ownerMarkerPath);
          if (omSt.isSymbolicLink() || !omSt.isFile()) {
            throw new Error('Security rule: memory dir ownership marker must not be a symlink');
          }
          ownerMarkerExists = true;
        } catch (omErr) {
          if (omErr?.code !== 'ENOENT') throw omErr;
        }
        if (ownerMarkerExists) {
          let ownerMeta = null;
          try {
            ownerMeta = JSON.parse(fs.readFileSync(ownerMarkerPath, 'utf8'));
          } catch (ownerReadErr) {
            rawExec('COMMIT;');
            startedExportTx = false;
            abortBeforeWriteError = Object.assign(
              new Error(`MEMORY_DIR_OWNER_UNREADABLE: failed to read or parse ${ownerMarkerPath}: ${ownerReadErr?.message || ownerReadErr}`),
              { code: ownerReadErr?.code || 'MEMORY_DIR_OWNER_UNREADABLE', cause: ownerReadErr },
            );
            throw abortBeforeWriteError;
          }
          const existingOwnerPath = (ownerMeta && typeof ownerMeta === 'object' && typeof ownerMeta.owner_db_path === 'string')
            ? ownerMeta.owner_db_path.trim()
            : '';
          if (!existingOwnerPath) {
            rawExec('COMMIT;');
            startedExportTx = false;
            abortBeforeWriteError = Object.assign(
              new Error(`MEMORY_DIR_OWNER_INVALID: malformed ownership marker in ${ownerMarkerPath}; missing owner_db_path`),
              { code: 'MEMORY_DIR_OWNER_INVALID' },
            );
            throw abortBeforeWriteError;
          }
          const existingOwnerDbId = typeof ownerMeta?.db_instance_id === 'string' ? ownerMeta.db_instance_id : '';
          if (existingOwnerPath !== ':memory:' && curDbPath && existingOwnerPath !== curDbPath) {
            const ownerDbStillExists = fs.existsSync(existingOwnerPath);
            const sameClonedIdentity = Boolean(existingOwnerDbId && curDbId && existingOwnerDbId === curDbId);
            if (ownerDbStillExists || sameClonedIdentity || db.__collabHubIsClonedCopy || db.__collabHubOwnershipUnverified) {
              rawExec('COMMIT;');
              startedExportTx = false;
              abortBeforeWriteError = Object.assign(
                new Error(`MEMORY_DIR_OWNER_MISMATCH: directory ${committedDir} is owned by ${existingOwnerPath}, refusing export from ${curDbPath}`),
                { code: 'MEMORY_DIR_OWNER_MISMATCH' },
              );
              throw abortBeforeWriteError;
            }
            if (isFileBackedDb) {
              needWriteOwnerMarker = true;
              allowReplaceOwnerMarker = true;
            }
          } else if (isFileBackedDb && existingOwnerPath === curDbPath && existingOwnerDbId !== curDbId) {
            needWriteOwnerMarker = true;
            allowReplaceOwnerMarker = true;
          }
        } else if (isFileBackedDb) {
          if (db.__collabHubIsClonedCopy || db.__collabHubOwnershipUnverified) {
            const dirHasNotes = fs.readdirSync(committedDir).some((f) => String(f).toLowerCase().endsWith('.md'));
            if (dirHasNotes || fs.existsSync(committedPath)) {
              rawExec('COMMIT;');
              startedExportTx = false;
              abortBeforeWriteError = Object.assign(
                new Error(`MEMORY_DIR_OWNER_UNVERIFIED: refusing to claim populated legacy directory ${committedDir} from unverified/cloned DB ${curDbPath}`),
                { code: 'MEMORY_DIR_OWNER_UNVERIFIED' },
              );
              throw abortBeforeWriteError;
            }
          }
          needWriteOwnerMarker = true;
          allowReplaceOwnerMarker = false;
        }

        if (needWriteOwnerMarker) {
          tmpOwner = `${ownerMarkerPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
          fs.writeFileSync(tmpOwner, JSON.stringify({ owner_db_path: curDbPath, db_instance_id: curDbId }), 'utf8');
          if (allowReplaceOwnerMarker) {
            fs.renameSync(tmpOwner, ownerMarkerPath);
            tmpOwner = null;
          } else {
            try {
              fs.linkSync(tmpOwner, ownerMarkerPath);
            } catch (linkErr) {
              try { if (fs.existsSync(tmpOwner)) fs.unlinkSync(tmpOwner); } catch {}
              tmpOwner = null;
              if (linkErr?.code === 'EEXIST') {
                rawExec('COMMIT;');
                startedExportTx = false;
                abortBeforeWriteError = Object.assign(
                  new Error(`MEMORY_DIR_OWNER_CONFLICT: concurrent ownership marker created at ${ownerMarkerPath}`),
                  { code: 'MEMORY_DIR_OWNER_CONFLICT', cause: linkErr },
                );
                throw abortBeforeWriteError;
              }
              throw linkErr;
            }
            try { if (fs.existsSync(tmpOwner)) fs.unlinkSync(tmpOwner); } catch {}
            tmpOwner = null;
          }
        }

        const md = formatMemoryMarkdown({
          project: committed.project,
          slug: committed.slug,
          title: committed.title,
          tags: committed.tags,
          author: committed.author,
          updatedAt: committed.updated_at,
          content: committed.content,
          trustTier: committed.trust_tier || 'observed',
          supersedesSlug: committed.supersedes_slug || null,
          supersededBy: committed.superseded_by || null,
        });
        tmp = `${committedPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
        fs.writeFileSync(tmp, md, 'utf8');
        fs.renameSync(tmp, committedPath);
        tmp = null;
        delExactStmt.run(row.key, curRow.value);
        rawExec('COMMIT;');
        startedExportTx = false;
        flushed += 1;
      } catch (err) {
        if (startedExportTx) {
          try { rawExec('ROLLBACK;'); } catch {}
          startedExportTx = false;
        }
        if (tmp) {
          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
          tmp = null;
        }
        if (tmpOwner) {
          try { if (fs.existsSync(tmpOwner)) fs.unlinkSync(tmpOwner); } catch {}
          tmpOwner = null;
        }
        const isSqliteErr = err?.code === 'ERR_SQLITE_ERROR' || (typeof err?.errcode === 'number' && err.errcode > 0);
        const primaryCode = isSqliteErr ? (Number(err?.errcode || 0) & 0xff) : 0;
        if (isSqliteErr && primaryCode === 8) {
          stopSweep = true;
          return;
        }
        errors.push({ key: row.key, error: err });
        if (loggedWarnings < 5) {
          loggedWarnings += 1;
          console.error(`[collab-hub] memory markdown export warning (${row.key}): ${err.message}`);
        }
        if (!bestEffort) throw err;
        if (isSqliteErr && (primaryCode === 5 || primaryCode === 6)) {
          stopSweep = true;
        }
      }
    };

    for (const row of targetRows) {
      if (stopSweep) break;
      processRow(row);
    }

    let cursorKey = hasResumeCursor ? savedCursor : 'memory_note_pending_export:';
    let page = initialPage;
    let wrappedAround = false;
    while (!stopSweep && scanned < scanCap) {
      if (page.length === 0) {
        if (hasResumeCursor && !wrappedAround) {
          wrappedAround = true;
          const wrapLimit = Math.min(PAGE_SIZE, scanCap - scanned);
          if (wrapLimit <= 0) break;
          page = pageRangeStmt.all('memory_note_pending_export:', savedCursor, wrapLimit);
          cursorKey = 'memory_note_pending_export:';
          if (page.length === 0) break;
        } else {
          break;
        }
      }
      for (const row of page) {
        cursorKey = row.key;
        if (stopSweep || scanned >= scanCap) break;
        processRow(row);
      }
      if (stopSweep || scanned >= scanCap) break;
      const nextLimit = Math.min(PAGE_SIZE, scanCap - scanned);
      if (nextLimit <= 0) break;
      if (page.length < Math.min(PAGE_SIZE, scanCap)) {
        if (hasResumeCursor && !wrappedAround) {
          page = [];
          continue;
        }
        break;
      }
      try {
        page = wrappedAround
          ? pageRangeStmt.all(cursorKey, savedCursor, nextLimit)
          : pageAfterStmt.all(cursorKey, nextLimit);
      } catch (pageErr) {
        if (!bestEffort) throw pageErr;
        break;
      }
    }

    if (!stopSweep) {
      try {
        if (scanned >= scanCap && lastScannedKey) {
          rawPrepare(`
            INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `).run(MEMORY_EXPORT_CURSOR_KEY, lastScannedKey, new Date().toISOString());
        } else {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(MEMORY_EXPORT_CURSOR_KEY);
        }
      } catch {}
    }

    if (errors.length > loggedWarnings) {
      console.error(`[collab-hub] memory markdown export suppressed ${errors.length - loggedWarnings} additional export warning(s)`);
    }
  } finally {
    FLUSHING_MEMORY_EXPORTS_DBS.delete(db);
  }
  return { flushed, errors };
}
