import { readExecutorTask } from './executor-task-store.mjs';
import { assertValidTaskId, loadPolicy } from './config.mjs';
import { isProcessAlive, logEvent, parseTaskRow, setMemberCooldown } from './db.mjs';
import {
  callBatonTool,
  callClaudeWorkerClient,
  classifyDshWait,
  detectClaude429,
  extractDshText,
  isAckOnlyText,
  runMuseOperator,
  uuidv5Url,
} from './executor-drivers.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { updateTask, updateTaskCas, TERMINAL_STATES } from './executor-task-store.mjs';
import { releaseTaskRoomClaims } from './executor-room-leases.mjs';
import { ACTIVE_PRE_SEND_TOKENS, ACTIVE_SEND_TOKENS } from './executor-live-state.mjs';
import { compensatePreSendTaskTx } from './executor-lease-store.mjs';

async function pollDshTask(db, row, safeTaskId, clampedWait, deps) {
  if (!row.external_id) {
    return updateTask(db, safeTaskId, {
      state: 'uncertain',
      error_code: 'DSH_RECONCILE_REQUIRED',
      error_message: 'Missing DSH run_id (possible crash during dispatch). Inspect dsh_list_sessions and attach via collab_task_reconcile.',
    });
  }
  const baton = deps.callBaton || callBatonTool;
  const res = clampedWait > 0
    ? await baton('dsh_wait', { run_id: row.external_id, timeout_s: clampedWait }, { timeoutMs: (clampedWait + 20) * 1000 })
    : await baton('dsh_status', { run_id: row.external_id }, { timeoutMs: 25000 });
  const nextState = classifyDshWait(res);
  const text = extractDshText(res);
  const prevMeta = row.meta || {};
  const downCount = res?.harness_down ? Number(prevMeta.harness_down_count || 0) + 1 : 0;
  const patch = {
    state: downCount >= 3 ? 'stalled' : nextState,
    session_id: res?.session_id || row.session_id,
    meta_json: JSON.stringify({ ...prevMeta, harness_down_count: downCount }),
  };
  if (downCount >= 3) {
    patch.error_code = 'DSH_HARNESS_DOWN';
    patch.error_message = `DSH harness reported down ${downCount} consecutive times; inspect dsh-web.service before retrying`;
  } else if (nextState === 'completed') {
    patch.result_text = text || JSON.stringify(res);
    patch.completed_at = new Date().toISOString();
    patch.error_code = null;
    patch.error_message = null;
    patch.evidence_json = JSON.stringify({ run_id: row.external_id, session_id: patch.session_id, state: res?.state });
  } else if (nextState === 'failed') {
    patch.error_code = 'DSH_RUN_FAILED';
    patch.error_message = res?.error || res?.summary || 'DSH run failed';
  } else if (nextState === 'needs_input') {
    patch.error_code = 'DSH_NEEDS_INPUT';
    patch.error_message = res?.needs_input_reason || res?.summary || 'DSH requires input';
  }
  const { task: updated, changed } = updateTaskCas(db, safeTaskId, patch);
  if (changed && updated.state !== row.state) {
    logEvent(db, { taskId: safeTaskId, eventType: `task.${updated.state}`, actor: 'dsh', payload: { runId: row.external_id } });
    if (TERMINAL_STATES.has(updated.state)) {
      releaseTaskRoomClaims(db, row);
      tryLogProjectRoom(db, row.project_dir, { actor: 'dsh', kind: updated.state, message: `Task \`${safeTaskId}\` ${updated.state}` });
    }
  }
  return updated;
}
async function pollMuseTask(db, row, safeTaskId, clampedWait, deps) {
  const museOp = deps.runMuseOperator || runMuseOperator;

  // Self-healing crash recovery: if external_id wasn't saved before crash, inspect /mappings/<taskId>
  if (!row.external_id) {
    const mapRes = await museOp('GET', `/mappings/${encodeURIComponent(safeTaskId)}`);
    if (mapRes?.ok === true && mapRes.result?.request_id) {
      row = updateTask(db, safeTaskId, { state: 'running', external_id: mapRes.result.request_id, error_code: null, error_message: null });
    } else {
      return updateTask(db, safeTaskId, {
        state: 'uncertain',
        error_code: 'MUSE_MAPPING_UNRECOVERED',
        error_message: 'No mapped request_id found yet; inspect publisher mapping before retrying',
      });
    }
  }

  const deadline = Date.now() + clampedWait * 1000;
  while (true) {
    const resp = await museOp('GET', `/tasks/${encodeURIComponent(safeTaskId)}`);
    if (resp?.ok === true && resp.http_status === 200) {
      const data = resp.result || {};
      const upstream = data.upstream || {};
      const reqObj = upstream.request || {};

      // Strict outer request/task identity binding
      const expectedReqId = row.external_id;
      if (data.task_id !== safeTaskId || data.request_id !== expectedReqId
          || (reqObj.id && reqObj.id !== expectedReqId)
          || (reqObj.from && reqObj.from !== 'workswarm')
          || (reqObj.to && reqObj.to !== 'muse')) {
        return updateTask(db, safeTaskId, {
          state: 'uncertain',
          error_code: 'MUSE_IDENTITY_MISMATCH',
          error_message: `Muse upstream task/request identity mismatch (expected ${safeTaskId}/${expectedReqId})`,
        });
      }

      const status = upstream.status || data.state || 'running';
      if (status === 'answered' && upstream.reply) {
        const reply = upstream.reply;
        const gen = Number(reply.generation || 0);
        const prevGen = Number(row.reply_generation || 0);
        if (reply.request_id !== expectedReqId || reply.from !== 'muse') {
          return updateTask(db, safeTaskId, {
            state: 'uncertain',
            error_code: 'MUSE_REPLY_IDENTITY_MISMATCH',
            error_message: 'Muse reply from/request_id did not match original request',
          });
        }
        if (gen > prevGen && reply.status === 'answered' && !reply.kept_open) {
          let inner = null;
          try { inner = JSON.parse(reply.body || ''); } catch { inner = null; }
          if (!inner || typeof inner !== 'object') {
            return updateTask(db, safeTaskId, {
              state: 'uncertain',
              reply_generation: gen,
              error_code: 'MUSE_REPLY_NON_JSON',
              error_message: 'Muse answered reply body was not valid JSON',
            });
          }
          if (inner.task_id !== safeTaskId || inner.actor_id !== 'muse' || (inner.role && inner.role !== row.role)) {
            return updateTask(db, safeTaskId, {
              state: 'uncertain',
              reply_generation: gen,
              error_code: 'MUSE_INNER_IDENTITY_MISMATCH',
              error_message: 'Muse inner task_id/actor_id/role mismatch',
            });
          }
          const blockers = Array.isArray(inner.blockers) ? inner.blockers : [];
          const pendingCount = Number(inner.pending_request_count || 0);
          if (blockers.length > 0 || pendingCount > 0 || inner.status === 'needs_input') {
            return updateTask(db, safeTaskId, {
              state: 'needs_input',
              reply_generation: gen,
              error_code: 'MUSE_NEEDS_INPUT',
              error_message: blockers.join('; ') || `Muse pending_request_count=${pendingCount}`,
            });
          }
          if (inner.status === 'failed') {
            return updateTask(db, safeTaskId, {
              state: 'failed',
              reply_generation: gen,
              error_code: 'MUSE_INNER_FAILED',
              error_message: String(inner.result || 'Muse reported failed'),
            });
          }
          if (inner.status === 'completed' && typeof inner.result === 'string' && !isAckOnlyText(inner.result)) {
            const updated = updateTask(db, safeTaskId, {
              state: 'completed',
              reply_generation: gen,
              result_text: inner.result.trim(),
              evidence_json: JSON.stringify(Array.isArray(inner.evidence) ? inner.evidence : []),
              error_code: null,
              error_message: null,
              completed_at: new Date().toISOString(),
            });
            logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: 'muse', payload: { requestId: expectedReqId, generation: gen } });
            releaseTaskRoomClaims(db, row);
            tryLogProjectRoom(db, row.project_dir, { actor: 'muse', kind: 'completed', message: `Task \`${safeTaskId}\` completed (gen ${gen})` });
            return updated;
          }
        }
      } else if (status === 'needs_input') {
        return updateTask(db, safeTaskId, {
          state: 'needs_input',
          error_code: 'MUSE_NEEDS_INPUT',
          error_message: 'Muse task is awaiting bounded input (use muse-tools review flow)',
        });
      } else if (['failed', 'declined', 'cancelled', 'expired'].includes(status)) {
        return updateTask(db, safeTaskId, {
          state: 'failed',
          error_code: `MUSE_${status.toUpperCase()}`,
          error_message: `Muse task ended with status=${status}`,
        });
      } else if (upstream.relay_note && typeof upstream.relay_note.note === 'string' && upstream.relay_note.note.trim()) {
        // Surface claim-lease expiry / requeue stall explicitly instead of silently reporting 'running' forever!
        const prevMeta = row.meta || {};
        const updated = updateTask(db, safeTaskId, {
          state: 'stalled',
          error_code: 'MUSE_LEASE_EXPIRED_REQUEUED',
          error_message: upstream.relay_note.note.trim(),
          meta_json: JSON.stringify({ ...prevMeta, relay_note: upstream.relay_note }),
        });
        if (row.state !== 'stalled') {
          logEvent(db, { taskId: safeTaskId, eventType: 'task.stalled', actor: 'muse', payload: upstream.relay_note });
        }
        return updated;
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return readExecutorTask(db, safeTaskId);
}
async function pollClaudeTask(db, row, safeTaskId, clampedWait, deps) {
  const claudeClient = deps.callClaudeWorker || callClaudeWorkerClient;
  // Crash self-healing: deterministic UUIDv5 allows receipt lookup even if external_id wasn't persisted yet!
  const workerReqId = row.external_id || uuidv5Url(`collab-hub-claude-cli:${safeTaskId}`);
  if (!row.external_id) {
    row = updateTask(db, safeTaskId, { external_id: workerReqId });
  }

  try {
    const receipt = await claudeClient('read', { requestId: workerReqId, waitSec: clampedWait });
    if (receipt?.requestId && receipt.requestId !== workerReqId) {
      return updateTask(db, safeTaskId, {
        state: 'uncertain',
        error_code: 'WORKER_RECEIPT_IDENTITY_MISMATCH',
        error_message: `Expected worker requestId ${workerReqId}, got ${receipt.requestId}`,
      });
    }
    if ((receipt?.agent && receipt.agent !== 'claude') || (receipt?.surface && receipt.surface !== 'background-cli')) {
      return updateTask(db, safeTaskId, {
        state: 'uncertain',
        error_code: 'WORKER_RECEIPT_SURFACE_MISMATCH',
        error_message: 'Claude worker receipt agent/surface mismatch',
      });
    }

    const status = receipt?.status || 'running';
    const q429 = detectClaude429(receipt);
    if (status === 'failed' || q429.is429) {
      if (q429.is429) {
        const policy = loadPolicy();
        setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, 'claude-cli');
      }
      return updateTask(db, safeTaskId, {
        state: 'failed',
        session_id: receipt?.sessionId || row.session_id,
        error_code: q429.is429 ? 'CLAUDE_UPSTREAM_429' : (receipt?.diagnostic?.code || receipt?.error?.code || 'CLAUDE_WORKER_FAILED'),
        error_message: q429.detail || 'Claude background worker failed',
      });
    }
    if (status === 'completed') {
      if (receipt.deliveryState !== 'sent' || !receipt.sessionId || !String(receipt.output || '').trim() || receipt.outputTruncated !== false) {
        return updateTask(db, safeTaskId, {
          state: 'uncertain',
          session_id: receipt?.sessionId || row.session_id,
          error_code: 'WORKER_COMPLETION_UNPROVED',
          error_message: 'Completed status lacked verified non-empty non-truncated output',
        });
      }
      const updated = updateTask(db, safeTaskId, {
        state: 'completed',
        session_id: receipt.sessionId,
        result_text: receipt.output.trim(),
        evidence_json: JSON.stringify({ workerId: receipt.workerId, sessionId: receipt.sessionId, surface: receipt.surface }),
        error_code: null,
        error_message: null,
        completed_at: new Date().toISOString(),
      });
      logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: 'claude', payload: { sessionId: receipt.sessionId } });
      return updated;
    }
    return updateTask(db, safeTaskId, { state: 'running', session_id: receipt?.sessionId || row.session_id });
  } catch (err) {
    const q429 = detectClaude429(null, err);
    if (q429.is429) {
      const policy = loadPolicy();
      setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Claude 429 during poll of ${safeTaskId}: ${q429.detail}`, 'claude-cli');
    }
    throw err;
  }
}

const pollByMember = new Map([['dsh', pollDshTask], ['muse', pollMuseTask], ['claude', pollClaudeTask]]);

export async function pollBackgroundTask(db, taskId, { waitSec = 15 } = {}, deps = {}) {
  const safeTaskId = assertValidTaskId(taskId, 'task_id');
  let row = readExecutorTask(db, safeTaskId);
  if (!row) throw new Error(`Task not found: ${safeTaskId}`);
  if (TERMINAL_STATES.has(row.state)) return row;
  if (row.channel === 'desktop-native' || row.channel?.startsWith('cli-session/')) return row;
  if (row.state === 'dispatching' && !row.external_id) {
    if (row.meta?.pre_send_pending === true) {
      const prePid = Number(row.meta?.pre_send_pid || 0);
      const localPre = Boolean(row.dispatch_token && ACTIVE_PRE_SEND_TOKENS.has(row.dispatch_token));
      if (localPre || !prePid || (prePid !== process.pid && isProcessAlive(prePid))) return row;
      const comp = compensatePreSendTaskTx(db, {
        taskId: row.task_id,
        dispatchToken: row.dispatch_token,
        approvalId: row.meta?.claimed_approval_id || null,
        roomClaims: Array.isArray(row.meta?.room_claims) ? row.meta.room_claims : [],
        assumePotentialMailLease: true,
      });
      const after = readExecutorTask(db, safeTaskId);
      if (after) return after;
      return {
        ...row,
        state: 'rolled_back',
        error_code: 'PRE_SEND_OWNER_DEAD',
        error_message: `Pre-send owner pid=${prePid} exited before external dispatch; task rolled back and approval released.`,
        pre_send_rolled_back: true,
        approval_released: comp.approval_released,
      };
    }
    if (row.meta?.send_in_flight === true) {
      const sendPid = Number(row.meta?.send_owner_pid || row.owner_pid || 0);
      const localSend = Boolean(row.dispatch_token && ACTIVE_SEND_TOKENS.has(row.dispatch_token));
      if (localSend || (sendPid > 0 && sendPid !== process.pid && isProcessAlive(sendPid))) return row;
    }
  }

  const clampedWait = Math.max(0, Math.min(60, Number(waitSec) || 0));

  const poll = pollByMember.get(row.member);
  return poll ? poll(db, row, safeTaskId, clampedWait, deps) : row;
}

/**
 * Poll all active background tasks in a batch concurrently and return a unified synthesis snapshot.
 */
export async function pollBatchTasks(db, { batchId, waitSec = 15 }, deps = {}) {
  const safeBatch = assertValidTaskId(batchId, 'batch_id');
  const rows = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC').all(safeBatch).map(parseTaskRow);
  const activeBg = rows.filter((r) => !TERMINAL_STATES.has(r.state) && r.channel !== 'desktop-native');

  await Promise.all(activeBg.map((t) => pollBackgroundTask(db, t.task_id, { waitSec }, deps).catch(() => null)));

  const fresh = db.prepare('SELECT * FROM tasks WHERE batch_id = ? ORDER BY created_at ASC').all(safeBatch).map(parseTaskRow);
  const counts = {};
  for (const t of fresh) counts[t.state] = (counts[t.state] || 0) + 1;
  return {
    batch_id: safeBatch,
    total: fresh.length,
    all_terminal: fresh.length > 0 && fresh.every((t) => TERMINAL_STATES.has(t.state)),
    all_succeeded: fresh.length > 0 && fresh.every((t) => t.state === 'completed'),
    has_failures: fresh.some((t) => ['failed', 'uncertain', 'needs_input', 'stalled'].includes(t.state)),
    counts,
    tasks: fresh,
  };
}
