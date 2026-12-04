import { randomUUID } from 'node:crypto';

export function ensureDuplexMuxSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_mux_sessions (
      session_id TEXT PRIMARY KEY,
      protocol TEXT NOT NULL,
      actor TEXT NOT NULL,
      cwd TEXT,
      mode TEXT NOT NULL DEFAULT 'supervised',
      status TEXT NOT NULL DEFAULT 'active',
      subagent_run_id TEXT,
      turns_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
}

export function manageMuxSession({ db, action = 'get', session_id, session = {} } = {}) {
  if (!db) return { ok: false, reason: 'no_db' };
  ensureDuplexMuxSchema(db);

  if (action === 'upsert') {
    const id = String(session_id || session.session_id || `mux_${randomUUID().slice(0, 12)}`);
    const now = new Date().toISOString();
    const turnsJson = JSON.stringify(Array.isArray(session.turns) ? session.turns.slice(-100) : []);
    db.prepare(`
      INSERT INTO p_mux_sessions (session_id, protocol, actor, cwd, mode, status, subagent_run_id, turns_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        status = excluded.status,
        turns_json = excluded.turns_json,
        updated_at = excluded.updated_at
    `).run(
      id,
      String(session.protocol || 'acp-v1'),
      String(session.actor || 'acp-agent'),
      session.cwd ? String(session.cwd) : null,
      String(session.mode || 'supervised'),
      String(session.status || 'active'),
      session.subagentRunId ? String(session.subagentRunId) : null,
      turnsJson,
      session.created_at || now,
      now,
    );
    return { ok: true, session_id: id };
  }

  const row = db.prepare('SELECT * FROM p_mux_sessions WHERE session_id = ?').get(String(session_id || ''));
  return row ? { ok: true, session: { ...row, turns: JSON.parse(row.turns_json || '[]') } } : { ok: false, session: null };
}

function writeFrameAndAwaitAck(liveStdin, frameLine) {
  return new Promise((resolve, reject) => {
    if (!liveStdin || liveStdin.destroyed || liveStdin.writableEnded) {
      reject(new Error('stdin_closed_during_delivery'));
      return;
    }
    const isRealStream = typeof liveStdin.once === 'function' || liveStdin.write.length >= 2;
    if (!isRealStream) {
      try {
        const res = liveStdin.write(frameLine);
        if (res === false && liveStdin.destroyed) {
          reject(new Error('stdin_write_aborted'));
          return;
        }
        resolve();
      } catch (err) {
        reject(err);
      }
      return;
    }
    let settled = false;
    const absorbPostCallbackError = () => {};
    const finish = (err = null, fromCallback = false) => {
      if (settled) return;
      settled = true;
      liveStdin.off?.('error', onErr);
      liveStdin.off?.('close', onClose);
      if (err && fromCallback) {
        // Node Writable emits 'error' on nextTick AFTER write(cb(err)); absorb it to prevent uncaughtException
        liveStdin.once?.('error', absorbPostCallbackError);
        setImmediate(() => liveStdin.off?.('error', absorbPostCallbackError));
      }
      if (err) reject(err);
      else resolve();
    };
    const onErr = (err) => finish(err || new Error('stdin_stream_error'), false);
    const onClose = () => finish(new Error('stdin_closed_before_ack'), false);
    liveStdin.once?.('error', onErr);
    liveStdin.once?.('close', onClose);
    try {
      liveStdin.write(frameLine, 'utf8', (cbErr) => {
        if (cbErr) finish(cbErr, true);
        else finish(null, true);
      });
    } catch (syncErr) {
      finish(syncErr, false);
    }
  });
}

export async function applyPendingTaskSteering({
  db,
  task_id,
  live_stdin = null,
  worker_id = 'local',
  claim_ttl_ms = 30000,
} = {}) {
  if (!db || !task_id) return { ok: false, reason: 'invalid_args', applied_count: 0, instructions: [] };
  const tid = String(task_id);
  const hasWritableStdin = Boolean(
    live_stdin
    && typeof live_stdin.write === 'function'
    && !live_stdin.destroyed
    && !live_stdin.writableEnded,
  );

  if (!hasWritableStdin) {
    const cnt = Number(
      db.prepare("SELECT COUNT(*) AS cnt FROM task_steering WHERE task_id = ? AND status = 'pending'").get(tid)?.cnt || 0,
    );
    return {
      ok: false,
      reason: 'no_writable_stdin',
      applied_count: 0,
      pending_count: cnt,
      instructions: [],
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpIso = new Date(nowMs + Math.max(1000, Number(claim_ttl_ms) || 30000)).toISOString();
  const claimMarker = `claim:${String(worker_id || 'local')}:${randomUUID().slice(0, 8)}|${leaseExpIso}`;
  let claimed = [];

  db.exec('BEGIN IMMEDIATE;');
  try {
    // Reclaim any expired in-flight 'delivering' rows stranded by a crashed worker
    db.prepare(`
      UPDATE task_steering
      SET status = 'pending', applied_at = NULL
      WHERE task_id = ?
        AND status = 'delivering'
        AND applied_at LIKE 'claim:%|%'
        AND substr(applied_at, instr(applied_at, '|') + 1) <= ?
    `).run(tid, nowIso);

    const rows = db.prepare(`
      SELECT steering_id, instruction, priority
      FROM task_steering
      WHERE task_id = ? AND status = 'pending'
      ORDER BY created_at ASC
    `).all(tid);
    const claimStmt = db.prepare(
      "UPDATE task_steering SET status = 'delivering', applied_at = ? WHERE steering_id = ? AND status = 'pending'",
    );
    for (const row of rows) {
      const chg = claimStmt.run(claimMarker, row.steering_id);
      if (Number(chg?.changes || 0) === 1) {
        claimed.push(row);
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  }

  if (claimed.length === 0) return { ok: true, applied_count: 0, instructions: [] };

  const renewStmt = db.prepare(
    "UPDATE task_steering SET applied_at = ? WHERE steering_id = ? AND status = 'delivering' AND applied_at = ?",
  );
  const appliedStmt = db.prepare(
    "UPDATE task_steering SET status = 'applied', applied_at = ? WHERE steering_id = ? AND status = 'delivering' AND applied_at = ?",
  );
  const revertStmt = db.prepare(
    "UPDATE task_steering SET status = 'pending', applied_at = NULL WHERE steering_id = ? AND status = 'delivering' AND applied_at = ?",
  );
  const instructions = [];
  let deliveryError = null;
  const leaseDurationMs = Math.max(1000, Number(claim_ttl_ms) || 30000);
  const claimPrefix = claimMarker.slice(0, claimMarker.indexOf('|'));
  const rowMarkers = claimed.map(() => claimMarker);

  const renewRemaining = (fromIndex) => {
    const nextMarker = `${claimPrefix}|${new Date(Date.now() + leaseDurationMs).toISOString()}`;
    let headOwned = true;
    for (let k = fromIndex; k < claimed.length; k += 1) {
      const res = renewStmt.run(nextMarker, claimed[k].steering_id, rowMarkers[k]);
      if (Number(res?.changes || 0) === 1) {
        rowMarkers[k] = nextMarker;
      } else if (k === fromIndex) {
        headOwned = false;
      }
    }
    return headOwned;
  };

  for (let i = 0; i < claimed.length; i += 1) {
    const row = claimed[i];
    if (!renewRemaining(i)) {
      deliveryError = 'steering_claim_lost_or_expired';
      for (let j = i + 1; j < claimed.length; j += 1) revertStmt.run(claimed[j].steering_id, rowMarkers[j]);
      break;
    }
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      method: 'turn/steer',
      params: { taskId: tid, steeringId: row.steering_id, idempotencyKey: row.steering_id, instruction: row.instruction },
    });
    const hbIntervalMs = Math.max(200, Math.floor(leaseDurationMs / 3));
    const hbTimer = setInterval(() => {
      try { renewRemaining(i); } catch (hbErr) { void hbErr; }
    }, hbIntervalMs);
    if (typeof hbTimer.unref === 'function') hbTimer.unref();
    try {
      await writeFrameAndAwaitAck(live_stdin, `${frame}\n`);
      clearInterval(hbTimer);
      const fin = appliedStmt.run(new Date().toISOString(), row.steering_id, rowMarkers[i]);
      if (Number(fin?.changes || 0) === 1) {
        instructions.push(row.instruction);
      } else {
        deliveryError = 'steering_claim_lost_during_ack';
        for (let j = i + 1; j < claimed.length; j += 1) revertStmt.run(claimed[j].steering_id, rowMarkers[j]);
        break;
      }
    } catch (err) {
      clearInterval(hbTimer);
      deliveryError = err?.message || 'stdin_write_failed';
      for (let j = i; j < claimed.length; j += 1) revertStmt.run(claimed[j].steering_id, rowMarkers[j]);
      break;
    }
  }

  return {
    ok: !deliveryError,
    ...(deliveryError ? { reason: deliveryError } : {}),
    applied_count: instructions.length,
    instructions,
  };
}

/**
 * Builds an MCP SEP-1686 Asynchronous Task CreateTaskResult envelope so callers never loop-poll.
 */
export function buildSep1686TaskEnvelope({ task_id, status = 'working', ttl_ms = 600000, summary = '' } = {}) {
  const id = String(task_id || `task_${randomUUID().slice(0, 12)}`);
  const now = new Date().toISOString();
  return {
    task: {
      taskId: id,
      status,
      ttl: ttl_ms,
      createdAt: now,
      lastUpdatedAt: now,
    },
    _meta: {
      'io.modelcontextprotocol/model-immediate-response':
        summary || `Task ${id} accepted asynchronously (${status}). Proceed with parallel work or await notification.`,
    },
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('duplex-mux:session-store', manageMuxSession);
  registerCapability('duplex-mux:steer', applyPendingTaskSteering);
  registerCapability('duplex-mux:sep1686-envelope', buildSep1686TaskEnvelope);
}
