import { readExecutorTask } from './executor-task-store.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PAYLOAD_DIR } from './config.mjs';
import { getBusStreamKey, logEvent, setMemberCooldown } from './db.mjs';
import {
  callBatonTool,
  callClaudeWorkerClient,
  canonicalGoJson,
  detectClaude429,
  runGenericCliDriver,
  runMuseOperator,
  runOpenAiHttpDriver,
  sha256Hex,
  uuidv5Url,
} from './executor-drivers.mjs';
import { callCapabilitySync } from './kernel/index.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { updateTask, updateTaskCas } from './executor-task-store.mjs';
import { buildMetaWithoutSendInFlight } from './executor-lease-identity.mjs';
import { pollBackgroundTask } from './executor-poll.mjs';
import { activeRunKey, ACTIVE_RUNS, ensureCancelWatcher, trackBackgroundPromise } from './executor-live-state.mjs';
import { appendTaskLog } from './executor-task-log.mjs';

export async function sendDshTask(db, plan, _leases, deps) {
  const { waitSec, safeTaskId, effectivePrompt, resolvedDir, metaObj } = plan;

  const baton = deps.callBaton || callBatonTool;
  const sendRes = await baton('dsh_send', {
    cwd: resolvedDir.windows,
    message: effectivePrompt,
  }, { timeoutMs: 75000 });
  const runId = sendRes?.run_id || sendRes?.data?.run_id;
  const sessionId = sendRes?.session_id || sendRes?.data?.session_id || null;
  if (!runId) {
    updateTask(db, safeTaskId, { state: 'uncertain', meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'DSH_NO_RUN_ID', error_message: 'dsh_send returned without run_id; inspect DSH sessions and call collab_task_reconcile' });
    return readExecutorTask(db, safeTaskId);
  }
  updateTask(db, safeTaskId, { state: 'running', external_id: runId, session_id: sessionId, meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: null, error_message: null });
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'dsh', payload: { runId, sessionId } });
  if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
  return readExecutorTask(db, safeTaskId);
}

export async function sendMuseTask(db, plan, _leases, deps) {
  const { batchId, parentTaskId, role, title, waitSec, safeTaskId, depList, effectivePrompt, metaObj } = plan;

  const museOp = deps.runMuseOperator || runMuseOperator;
  const mapRoute = `/mappings/${encodeURIComponent(safeTaskId)}`;
  const mapCheck = await museOp('GET', mapRoute);
  if (!(mapCheck.ok === false && mapCheck.http_status === 404 && mapCheck.result?.error === 'mapping_not_found')) {
    updateTask(db, safeTaskId, {
      state: 'uncertain',
      external_id: mapCheck.result?.request_id || null,
      meta_json: buildMetaWithoutSendInFlight(metaObj),
      error_code: 'MUSE_MAPPING_EXISTS',
      error_message: 'Mapping already exists or inspection failed; never duplicate publish',
    });
    return readExecutorTask(db, safeTaskId);
  }

  const envelope = {
    task_id: safeTaskId,
    actor_id: 'muse',
    role,
    sender: 'workswarm',
    goal: title || 'Bounded Muse collaboration task',
    scope: effectivePrompt,
    deliverable: 'Task-scoped final result with source evidence; no approvals or account operations',
    acceptance: 'Return exact task_id, actor_id, role, status=completed, result, evidence, blockers; ACK is not completion',
    workflow_run_id: batchId || safeTaskId,
    call_key: safeTaskId,
    workbench_node_id: safeTaskId,
    depends_on: depList.length ? depList : (parentTaskId ? [parentTaskId] : []),
  };
  const envDigest = sha256Hex(canonicalGoJson(envelope));
  const payloadDir = path.resolve(deps.payloadDir || PAYLOAD_DIR);
  fs.mkdirSync(payloadDir, { recursive: true });
  const payloadFile = path.resolve(payloadDir, `muse-${safeTaskId}.json`);
  if (!payloadFile.startsWith(payloadDir + path.sep)) {
    throw new Error('Muse payload path escaped payload directory');
  }
  fs.writeFileSync(payloadFile, canonicalGoJson({ task_id: safeTaskId, envelope }), { flag: 'wx', encoding: 'utf8' });

  let pubRes;
  try {
    pubRes = await museOp('POST', '/publish', payloadFile);
  } finally {
    // Clean up temporary plaintext payload after publish attempt
    try { fs.unlinkSync(payloadFile); } catch {}
  }

  const reqId = pubRes?.result?.request_id || null;
  if (pubRes?.ok !== true || !reqId) {
    updateTask(db, safeTaskId, {
      state: 'uncertain',
      external_id: reqId,
      payload_sha256: envDigest,
      meta_json: buildMetaWithoutSendInFlight(metaObj, { envelope }),
      error_code: 'MUSE_PUBLISH_UNCERTAIN',
      error_message: `Publish returned http_status=${pubRes?.http_status}; call collab_poll to reconcile mapping`,
    });
    return readExecutorTask(db, safeTaskId);
  }

  updateTask(db, safeTaskId, {
    state: 'running',
    external_id: reqId,
    payload_sha256: envDigest,
    meta_json: buildMetaWithoutSendInFlight(metaObj, { envelope }),
    error_code: null,
    error_message: null,
  });
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'muse', payload: { requestId: reqId } });
  if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
  return readExecutorTask(db, safeTaskId);
}

export async function sendClaudeTask(db, plan, leases, deps) {
  const { waitSec, safeTaskId, effectivePrompt, policy, resolvedDir, metaObj } = plan;
  const { terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;

  const claudeClient = deps.callClaudeWorker || callClaudeWorkerClient;
  const workerReqId = uuidv5Url(`collab-hub-claude-cli:${safeTaskId}`);

  let canSend = false;
  try {
    const existingReceipt = await claudeClient('read', { requestId: workerReqId, waitSec: 0 });
    const existingTerminal = existingReceipt.status === 'completed';
    updateTask(db, safeTaskId, {
      state: existingTerminal ? 'completed' : 'uncertain',
      external_id: workerReqId,
      session_id: existingReceipt.sessionId || null,
      meta_json: buildMetaWithoutSendInFlight(metaObj),
      error_code: 'WORKER_RECEIPT_ALREADY_EXISTS',
      error_message: 'Worker receipt already existed; did not duplicate send',
    }, existingTerminal ? { leaseCleanupContext: terminalLeaseContext() } : {});
    if (existingTerminal) {
      await releaseAndPersistTerminalLeases();
    }
    return readExecutorTask(db, safeTaskId);
  } catch (err) {
    if (err.code === 'WORKER_RECEIPT_NOT_FOUND') canSend = true;
    else throw err;
  }

  if (!canSend) throw new Error('Unexpected Claude worker preflight state');
  const receipt = await claudeClient('send', {
    agent: 'claude',
    cwd: resolvedDir.windows,
    requestId: workerReqId,
    prompt: effectivePrompt,
  });

  const q429 = detectClaude429(receipt);
  if (q429.is429) {
    setMemberCooldown(db, 'claude', policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, 'claude-cli');
    updateTask(db, safeTaskId, {
      state: 'failed',
      external_id: workerReqId,
      session_id: receipt?.sessionId || null,
      meta_json: buildMetaWithoutSendInFlight(metaObj),
      error_code: 'CLAUDE_UPSTREAM_429',
      error_message: q429.detail,
    }, { leaseCleanupContext: terminalLeaseContext() });
    await releaseAndPersistTerminalLeases();
    return readExecutorTask(db, safeTaskId);
  }

  updateTask(db, safeTaskId, {
    state: 'running',
    external_id: workerReqId,
    session_id: receipt?.sessionId || null,
    meta_json: buildMetaWithoutSendInFlight(metaObj),
    error_code: null,
    error_message: null,
  });
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor: 'claude', payload: { workerReqId } });
  if (waitSec > 0) return await pollBackgroundTask(db, safeTaskId, { waitSec }, deps);
  return readExecutorTask(db, safeTaskId);
}

export async function sendLocalTask(db, plan, leases, deps) {
  const { asyncRun, member, agent, safeTaskId, effectivePrompt, policy, resolvedDir, channel, dispatchToken, metaObj } = plan;
  const { terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;

  const isHttp = agent.driver === 'openai-http';
  const runner = isHttp ? deps.runOpenAiHttp || runOpenAiHttpDriver : deps.runGenericCli || runGenericCliDriver;
  const externalId = `${isHttp ? 'http' : 'cli'}-${dispatchToken.slice(0, 12)}`;
  const ownerToken = randomUUID();
  updateTask(db, safeTaskId, {
    state: 'running',
    external_id: externalId,
    meta_json: buildMetaWithoutSendInFlight(metaObj),
    owner_pid: process.pid,
    owner_token: ownerToken,
  });
  const execute = async () => {
    try {
      const out = await runner(agent, {
        ...(!isHttp && { cwd: resolvedDir.windows }),
        prompt: effectivePrompt,
        taskId: safeTaskId,
        runKey: activeRunKey(db, safeTaskId),
        streamKey: getBusStreamKey(db),
        db,
        activeRuns: ACTIVE_RUNS,
        appendTaskLog,
        ensureCancelWatcher,
      });
      const evidence = isHttp
        ? { model: out.model, usage: out.usage }
        : { command: agent.config.command, exitCode: out.exitCode };
      const { task: updated, changed } = updateTaskCas(db, safeTaskId, {
        state: 'completed',
        external_id: isHttp ? out.id || externalId : externalId,
        result_text: isHttp ? out.content : out.stdout || '(completed with empty stdout)',
        evidence_json: JSON.stringify(evidence),
        error_code: null,
        error_message: null,
        completed_at: new Date().toISOString(),
      }, { leaseCleanupContext: terminalLeaseContext() });
      if (changed && updated?.state === 'completed') {
        const payload = isHttp ? { driver: 'openai-http', model: out.model } : { driver: 'generic-cli' };
        logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: member, payload });
        tryLogProjectRoom(db, resolvedDir.windows, { actor: member, kind: 'done', message: `Completed \`${safeTaskId}\`` });
      }
      return updated;
    } catch (err) {
      const msg = String(err.message || err);
      const code = err.code || 'DISPATCH_ERROR';
      if (code === 'TASK_CANCELLED') {
        const { task: cTask, changed } = updateTaskCas(db, safeTaskId, {
          state: 'cancelled',
          error_code: 'TASK_CANCELLED',
          error_message: msg,
          completed_at: new Date().toISOString(),
        }, { leaseCleanupContext: terminalLeaseContext() });
        if (changed) {
          appendTaskLog(safeTaskId, 'system', `[cancelled] ${msg}`, db);
          logEvent(db, { taskId: safeTaskId, eventType: 'task.cancelled', actor: member, payload: { reason: msg, aborted_live_process: true } });
        }
        return cTask;
      }
      if (isHttp) {
        const q429 = detectClaude429(null, err);
        if (q429.is429) {
          setMemberCooldown(db, member, policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, channel);
        }
      }
      const { task: fTask, changed } = updateTaskCas(db, safeTaskId, {
        state: 'failed',
        error_code: code,
        error_message: msg,
        completed_at: new Date().toISOString(),
      }, { leaseCleanupContext: terminalLeaseContext() });
      if (changed) {
        logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
        try {
          callCapabilitySync('self-evolution:record-item', { db,
            source: 'task_failure',
            category: 'reliability',
            severity: 'medium',
            project: path.basename(String(resolvedDir.windows || '')) || '*',
            component: `${member}/${channel}`,
            title: `Task failed (${code}) on ${member}`,
            evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}`,
          });
        } catch {}
      }
      return fTask;
    } finally {
      await releaseAndPersistTerminalLeases();
    }
  };
  if (asyncRun) {
    trackBackgroundPromise(execute());
    return readExecutorTask(db, safeTaskId);
  }
  return await execute();
}
