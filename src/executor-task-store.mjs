import path from 'node:path';
import { assertValidTaskId, loadPolicy } from './config.mjs';
import { getBusStreamKey, getCommittedMemorySnapshot, isProcessAlive, openCommittedReadDb, parseTaskRow, queueCommittedTaskLog, setMemberCooldown } from './db.mjs';
import { recordEvidenceReceipt } from './dual-graph.mjs';
import { hubBus } from './event-bus.mjs';
import { detectClaude429 } from './executor-drivers.mjs';
import {
  ACTIVE_RUNS, TERMINAL_STATES, activeRunKey, allowedRoomClaimNotes, buildMailLeaseDescriptor,
  expectedRoomClaimNote, insertPreSendLeaseCleanupsTx, legacyRoomClaimNote,
  matchesTaskRoomClaimOwnership, tryAll, tryGet,
} from './executor-lease-store.mjs';
import { callCapabilitySync } from './kernel/index.mjs';
import { nowIso } from './kernel/util.mjs';
import { classifyLogLineToStep, recordTaskStep } from './step-parser.mjs';

export { TERMINAL_STATES };

const ALLOWED_TASK_COLUMNS = new Set([
  'state', 'external_id', 'session_id', 'reply_generation', 'payload_sha256', 'worktree_path', 'branch_name',
  'result_text', 'evidence_json', 'error_code', 'error_message', 'meta_json', 'mail_message_id',
  'completed_at', 'attempted_at', 'owner_pid', 'owner_token', 'cancel_requested_at', 'cancel_reason',
]);
const MAX_LOG_TASKS = 100;
const MAX_LOG_ENTRIES = 200;
const MAX_LOG_BYTES = 64 * 1024;
const TASK_LOGS = new Map();
const TASK_LOGS_BY_STREAM = new Map();
let savepointSeq = 0;

export const readExecutorTask = (db, taskId) => parseTaskRow(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
export const recordEvolutionNote = (db, payload) => { try { callCapabilitySync('self-evolution:record-item', { db, ...payload }); } catch { /* best-effort */ } };

export function maybeApply429Cooldown(db, { member, channel, policy, taskId, receipt = null, err = null, context = 'Upstream 429/quota' }) {
  const q429 = detectClaude429(receipt, err);
  if (q429.is429) setMemberCooldown(db, member, (policy ?? loadPolicy()).claudeCooldownSeconds, `${context} on ${taskId}: ${q429.detail}`, channel);
  return q429;
}

function buildTerminalLeaseCleanupPayloadTx(db, task, ctx = null) {
  if (!task?.task_id || task.meta?.pre_send_pending === true) return null;
  const tok = task.dispatch_token ? String(task.dispatch_token) : '';
  const allowedNotes = allowedRoomClaimNotes(task.task_id, tok || null, { includeLegacy: true });
  const seen = new Set();
  const roomClaims = [];
  const addClaim = (r) => {
    if (r?.claim_id && !seen.has(r.claim_id)) { seen.add(r.claim_id); roomClaims.push({ claim_id: r.claim_id, owner_agent: r.owner_agent, task_scope: r.task_scope, expected_notes: r.notes }); }
  };
  if (tok) for (const r of tryAll(db, "SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE status = 'active' AND notes = ?", expectedRoomClaimNote(task.task_id, tok))) addClaim(r);
  for (const r of tryAll(db, "SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE status = 'active' AND notes = ?", legacyRoomClaimNote(task.task_id))) {
    if (!task.member || String(r.owner_agent || '') === String(task.member)) addClaim(r);
  }
  for (const prev of [...(Array.isArray(ctx?.roomClaims) ? ctx.roomClaims : []), ...(Array.isArray(task.meta?.room_claims) ? task.meta.room_claims : [])]) {
    if (!prev?.claim_id || seen.has(prev.claim_id)) continue;
    const dbClaim = tryGet(db, 'SELECT claim_id, owner_agent, task_scope, notes, status FROM room_claims WHERE claim_id = ?', prev.claim_id);
    if (matchesTaskRoomClaimOwnership(dbClaim, { expectedClaimId: prev.claim_id, ownerAgent: prev.owner_agent || task.member, hasTaskScope: prev.task_scope != null, taskScope: prev.task_scope, allowedNotes })) addClaim(dbClaim);
  }
  const reservePaths = ctx?.reservePaths?.length > 0 ? ctx.reservePaths : (Array.isArray(task.meta?.reserve_paths) ? task.meta.reserve_paths : []);
  const mailLease = tok ? buildMailLeaseDescriptor(
    ctx && Object.hasOwn(ctx, 'mailLeaseInfo') ? ctx.mailLeaseInfo : (task.meta?.mail_lease ?? null),
    { reserveAttempted: Boolean(ctx?.mailReserveAttempted || Number(task.mail_reserve_attempted || 0) === 1), projectDir: ctx?.projectDir || task.project_dir || '', member: task.member || '', paths: reservePaths, releaseFn: ctx?.releaseFn, findFn: ctx?.findFn },
  ) : null;
  return roomClaims.length === 0 && !mailLease ? null : { taskId: task.task_id, dispatchToken: tok, roomClaims, mailLease };
}

export function updateTaskCas(db, taskId, fields, { allowTerminalOverwrite = false, leaseCleanupContext = null, expectedUpdatedAt = null, expectedDispatchToken = undefined, minReplyGeneration = null } = {}) {
  const keys = Object.keys(fields);
  for (const k of keys) if (!ALLOWED_TASK_COLUMNS.has(k)) throw new Error(`Disallowed task column update: ${k}`);
  const isTerminal = Boolean(fields.state && TERMINAL_STATES.has(fields.state));
  const useLocalTx = isTerminal && !db.isTransaction;
  const spName = isTerminal && db.isTransaction ? `ch_cas_${++savepointSeq}` : null;
  const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
  const vals = [...keys.map((k) => fields[k]), nowIso(), taskId];
  let guard = allowTerminalOverwrite ? '' : " AND state NOT IN ('completed', 'failed', 'rerouted', 'cancelled')";
  if (expectedUpdatedAt && !isTerminal) { guard += ' AND updated_at = ?'; vals.push(expectedUpdatedAt); }
  if (expectedDispatchToken !== undefined) { guard += ' AND dispatch_token IS ?'; vals.push(expectedDispatchToken); }
  if (Number.isFinite(minReplyGeneration)) { guard += ' AND COALESCE(reply_generation, 0) < ?'; vals.push(minReplyGeneration); }

  let changed = false;
  let task = null;
  if (useLocalTx) db.exec('BEGIN IMMEDIATE;');
  else if (spName) db.exec(`SAVEPOINT ${spName};`);
  try {
    changed = (db.prepare(`UPDATE tasks SET ${sets} WHERE task_id = ?${guard}`).run(...vals).changes || 0) > 0;
    task = readExecutorTask(db, taskId);
    if (changed && isTerminal && task) {
      const cleanup = buildTerminalLeaseCleanupPayloadTx(db, task, leaseCleanupContext);
      if (cleanup) insertPreSendLeaseCleanupsTx(db, cleanup);
    }
    if (useLocalTx) db.exec('COMMIT;');
    else if (spName) db.exec(`RELEASE SAVEPOINT ${spName};`);
  } catch (err) {
    if (useLocalTx) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } }
    else if (spName) { try { db.exec(`ROLLBACK TO SAVEPOINT ${spName};`); } catch { /* ignore */ } try { db.exec(`RELEASE SAVEPOINT ${spName};`); } catch { /* ignore */ } }
    throw err;
  }
  if (changed && fields.state === 'completed' && task?.meta?.intent_id) {
    try {
      if (!db.prepare('SELECT 1 FROM evidence_receipts WHERE task_id = ? LIMIT 1').get(task.task_id)) {
        recordEvidenceReceipt(db, {
          missionId: task.meta.mission_id || task.batch_id || null, project: path.basename(String(task.project_dir || '')) || '*',
          taskId: task.task_id, nodeId: task.meta.intent_id, kind: 'command_output', actor: task.member || 'collab-hub',
          summary: `Task ${task.task_id} completed: ${String(task.title || '').slice(0, 120)}`,
          commandOrRef: `${task.member}/${task.role}`, exitCode: 0, payloadText: String(task.result_text || '').slice(0, 16000),
        });
      }
    } catch { /* best-effort */ }
  }
  return { changed, task };
}

export const updateTask = (db, taskId, fields, opts = {}) => updateTaskCas(db, taskId, fields, opts).task;

function pushLog(map, key, entry) {
  let bucket = map.get(key);
  if (!bucket) { if (map.size >= MAX_LOG_TASKS) map.delete(map.keys().next().value); map.set(key, bucket = { bytes: 0, entries: [] }); }
  bucket.entries.push(entry);
  bucket.bytes += Buffer.byteLength(entry.text, 'utf8');
  while (bucket.entries.length > MAX_LOG_ENTRIES || bucket.bytes > MAX_LOG_BYTES) {
    const dropped = bucket.entries.shift();
    if (!dropped) break;
    bucket.bytes -= Buffer.byteLength(dropped.text, 'utf8');
  }
}

export function appendTaskLog(taskId, stream, text, db = null) {
  const chunk = taskId && text ? String(text).slice(0, 4096) : '';
  if (!chunk) return;
  const now = nowIso();
  const entry = { ts: now, stream: stream || 'stdout', text: chunk };
  const streamKey = db ? getBusStreamKey(db) : null;
  const pushRam = () => { pushLog(TASK_LOGS, taskId, entry); if (streamKey) pushLog(TASK_LOGS_BY_STREAM, `${streamKey}\0${taskId}`, entry); };
  if (!db) { pushRam(); hubBus.publish('task.log', { log_id: 0, task_id: taskId, stream: entry.stream, text: entry.text, source_pid: process.pid }); return; }
  let logId = 0;
  try {
    const res = db.prepare('INSERT INTO task_logs (task_id, stream, text, created_at) VALUES (?, ?, ?, ?)').run(taskId, entry.stream, entry.text, now);
    if (Number(res?.changes || 0) !== 1) return;
    logId = Number(res.lastInsertRowid || 0);
    try { recordTaskStep(db, classifyLogLineToStep({ taskId, logId, stream: entry.stream, text: entry.text, createdAt: now })); } catch { /* best-effort */ }
  } catch { return; }
  if (logId > 0) queueCommittedTaskLog(db, { logId, taskId, stream: entry.stream, text: entry.text, createdAt: now, onCommitted: pushRam });
}

export function getTaskLogs(taskId, db = null) {
  const safeId = assertValidTaskId(taskId, 'task_id');
  let logs = [];
  let ownerPid = null;
  let ownerAlive = false;
  let localActive = false;
  let cancelRequested = false;
  const mapRow = (r) => ({ id: r.id, ts: r.created_at, stream: r.stream, text: r.text });

  if (db) {
    let sqlAuth = false;
    let taskRow = null;
    try {
      const handle = openCommittedReadDb(db);
      if (handle) {
        try {
          const prep = handle.reader === db ? (db.__origPrepare || db.prepare.bind(db)) : handle.reader.prepare.bind(handle.reader);
          logs = prep('SELECT id, stream, text, created_at FROM task_logs WHERE task_id = ? ORDER BY id DESC LIMIT ?').all(safeId, MAX_LOG_ENTRIES).reverse().map(mapRow);
          taskRow = prep('SELECT state, owner_pid, cancel_requested_at FROM tasks WHERE task_id = ?').get(safeId) || null;
          sqlAuth = true;
        } finally { handle.close(); }
      } else {
        const memSnap = getCommittedMemorySnapshot(db);
        if (memSnap) { logs = memSnap.getTaskLogs(safeId, MAX_LOG_ENTRIES).map(mapRow); taskRow = memSnap.getTask(safeId); sqlAuth = true; }
      }
    } catch { /* fallback to stream-scoped RAM */ }
    if (sqlAuth && taskRow) {
      localActive = ACTIVE_RUNS.has(activeRunKey(db, safeId));
      ownerPid = taskRow.owner_pid ?? (localActive ? process.pid : null);
      ownerAlive = localActive || Boolean(taskRow.owner_pid && !TERMINAL_STATES.has(taskRow.state) && isProcessAlive(taskRow.owner_pid));
      cancelRequested = Boolean(taskRow.cancel_requested_at);
    } else if (!sqlAuth) {
      const streamKey = getBusStreamKey(db);
      if (streamKey) logs = TASK_LOGS_BY_STREAM.get(`${streamKey}\0${safeId}`)?.entries.slice() || [];
    }
  } else {
    localActive = [...ACTIVE_RUNS.keys()].some((k) => k.endsWith(`\0${safeId}`) || k === safeId);
    ownerPid = localActive ? process.pid : null;
    ownerAlive = localActive;
    logs = TASK_LOGS.get(safeId)?.entries.slice() || [];
  }
  return { task_id: safeId, active: localActive || ownerAlive, owner_pid: ownerPid, owner_alive: ownerAlive, cancel_requested: cancelRequested, logs };
}
