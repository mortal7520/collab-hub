import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PAYLOAD_DIR } from './config.mjs';
import { getBusStreamKey, logEvent } from './db.mjs';
import { callBatonTool, callClaudeWorkerClient, canonicalGoJson, runGenericCliDriver, runMuseOperator, runOpenAiHttpDriver, uuidv5Url } from './executor-drivers.mjs';
import { ACTIVE_RUNS, activeRunKey, buildMetaWithoutSendInFlight, ensureCancelWatcher, trackBackgroundPromise } from './executor-lease-store.mjs';
import { pollBackgroundTask, storeClaudeWorkerReceipt } from './executor-poll.mjs';
import { appendTaskLog, maybeApply429Cooldown, readExecutorTask, recordEvolutionNote, updateTask, updateTaskCas } from './executor-task-store.mjs';
import { nowIso, sha256Hex } from './kernel/util.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';

async function finishRemoteDispatch(db, safeTaskId, actor, patch, eventPayload, waitSec, deps) {
  updateTask(db, safeTaskId, { state: 'running', error_code: null, error_message: null, ...patch });
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatched', actor, payload: eventPayload });
  return waitSec > 0 ? await pollBackgroundTask(db, safeTaskId, { waitSec }, deps) : readExecutorTask(db, safeTaskId);
}

export async function sendDshTask(db, { waitSec, safeTaskId, effectivePrompt, resolvedDir, metaObj }, _leases, deps) {
  const sendRes = await (deps.callBaton || callBatonTool)('dsh_send', { cwd: resolvedDir.windows, message: effectivePrompt }, { timeoutMs: 75000 });
  const runId = sendRes?.run_id || sendRes?.data?.run_id;
  const sessionId = sendRes?.session_id || sendRes?.data?.session_id || null;
  if (!runId) return updateTask(db, safeTaskId, { state: 'uncertain', meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'DSH_NO_RUN_ID', error_message: 'dsh_send returned without run_id; inspect DSH sessions and call collab_task_reconcile' });
  return finishRemoteDispatch(db, safeTaskId, 'dsh', { external_id: runId, session_id: sessionId, meta_json: buildMetaWithoutSendInFlight(metaObj) }, { runId, sessionId }, waitSec, deps);
}

export async function sendMuseTask(db, { batchId, parentTaskId, role, title, waitSec, safeTaskId, depList, effectivePrompt, metaObj }, _leases, deps) {
  const museOp = deps.runMuseOperator || runMuseOperator;
  const mapCheck = await museOp('GET', `/mappings/${encodeURIComponent(safeTaskId)}`);
  if (!(mapCheck.ok === false && mapCheck.http_status === 404 && mapCheck.result?.error === 'mapping_not_found')) {
    return updateTask(db, safeTaskId, { state: 'uncertain', external_id: mapCheck.result?.request_id || null, meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'MUSE_MAPPING_EXISTS', error_message: 'Mapping already exists or inspection failed; never duplicate publish' });
  }
  const envelope = {
    task_id: safeTaskId, actor_id: 'muse', role, sender: 'workswarm', goal: title || 'Bounded Muse collaboration task', scope: effectivePrompt,
    deliverable: 'Task-scoped final result with source evidence; no approvals or account operations',
    acceptance: 'Return exact task_id, actor_id, role, status=completed, result, evidence, blockers; ACK is not completion',
    workflow_run_id: batchId || safeTaskId, call_key: safeTaskId, workbench_node_id: safeTaskId,
    depends_on: depList.length ? depList : (parentTaskId ? [parentTaskId] : []),
  };
  const envDigest = sha256Hex(canonicalGoJson(envelope));
  const payloadDir = path.resolve(deps.payloadDir || PAYLOAD_DIR);
  fs.mkdirSync(payloadDir, { recursive: true });
  const payloadFile = path.resolve(payloadDir, `muse-${safeTaskId}.json`);
  if (!payloadFile.startsWith(payloadDir + path.sep)) throw new Error('Muse payload path escaped payload directory');
  fs.writeFileSync(payloadFile, canonicalGoJson({ task_id: safeTaskId, envelope }), { flag: 'wx', encoding: 'utf8' });

  let pubRes;
  try { pubRes = await museOp('POST', '/publish', payloadFile); } finally { try { fs.unlinkSync(payloadFile); } catch { /* ignore */ } }
  const reqId = pubRes?.result?.request_id || null;
  const metaJson = buildMetaWithoutSendInFlight(metaObj, { envelope });
  if (pubRes?.ok !== true || !reqId) {
    return updateTask(db, safeTaskId, { state: 'uncertain', external_id: reqId, payload_sha256: envDigest, meta_json: metaJson, error_code: 'MUSE_PUBLISH_UNCERTAIN', error_message: `Publish returned http_status=${pubRes?.http_status}; call collab_poll to reconcile mapping` });
  }
  return finishRemoteDispatch(db, safeTaskId, 'muse', { external_id: reqId, payload_sha256: envDigest, meta_json: metaJson }, { requestId: reqId }, waitSec, deps);
}

export async function sendClaudeTask(db, { waitSec, safeTaskId, effectivePrompt, policy, resolvedDir, metaObj }, leases, deps) {
  const { terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;
  const claudeClient = deps.callClaudeWorker || callClaudeWorkerClient;
  const workerReqId = uuidv5Url(`collab-hub-claude-cli:${safeTaskId}`);
  let existingReceipt;
  let canSend = false;
  try { existingReceipt = await claudeClient('read', { requestId: workerReqId, waitSec: 0 }); } catch (err) {
    if (err.code === 'WORKER_RECEIPT_NOT_FOUND') canSend = true;
    else throw err;
  }
  if (!canSend) {
    const task = storeClaudeWorkerReceipt(db, readExecutorTask(db, safeTaskId), workerReqId, existingReceipt, { existingMeta: buildMetaWithoutSendInFlight(metaObj), leaseCleanupContext: terminalLeaseContext(), policy });
    if (['completed', 'failed'].includes(task.state)) await releaseAndPersistTerminalLeases();
    return task;
  }
  const receipt = await claudeClient('send', { agent: 'claude', cwd: resolvedDir.windows, requestId: workerReqId, prompt: effectivePrompt });
  const q429 = maybeApply429Cooldown(db, { member: 'claude', channel: 'claude-cli', policy, taskId: safeTaskId, receipt });
  if (q429.is429) {
    updateTask(db, safeTaskId, { state: 'failed', external_id: workerReqId, session_id: receipt?.sessionId || null, meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'CLAUDE_UPSTREAM_429', error_message: q429.detail }, { leaseCleanupContext: terminalLeaseContext() });
    await releaseAndPersistTerminalLeases();
    return readExecutorTask(db, safeTaskId);
  }
  return finishRemoteDispatch(db, safeTaskId, 'claude', { external_id: workerReqId, session_id: receipt?.sessionId || null, meta_json: buildMetaWithoutSendInFlight(metaObj) }, { workerReqId }, waitSec, deps);
}

export async function sendLocalTask(db, plan, leases, deps) {
  const { asyncRun, member, agent, safeTaskId, effectivePrompt, policy, resolvedDir, channel, dispatchToken, metaObj } = plan;
  const { terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;
  const isHttp = agent.driver === 'openai-http';
  const runner = isHttp ? deps.runOpenAiHttp || runOpenAiHttpDriver : deps.runGenericCli || runGenericCliDriver;
  const externalId = `${isHttp ? 'http' : 'cli'}-${dispatchToken.slice(0, 12)}`;
  updateTask(db, safeTaskId, { state: 'running', external_id: externalId, meta_json: buildMetaWithoutSendInFlight(metaObj), owner_pid: process.pid, owner_token: randomUUID() });

  const execute = async () => {
    try {
      const out = await runner(agent, { ...(!isHttp && { cwd: resolvedDir.windows }), prompt: effectivePrompt, taskId: safeTaskId, runKey: activeRunKey(db, safeTaskId), streamKey: getBusStreamKey(db), db, activeRuns: ACTIVE_RUNS, appendTaskLog, ensureCancelWatcher });
      const evidence = isHttp ? { model: out.model, usage: out.usage } : { command: agent.config.command, exitCode: out.exitCode };
      const { task: updated, changed } = updateTaskCas(db, safeTaskId, {
        state: 'completed', external_id: isHttp ? out.id || externalId : externalId,
        result_text: isHttp ? out.content : out.stdout || '(completed with empty stdout)',
        evidence_json: JSON.stringify(evidence), error_code: null, error_message: null, completed_at: nowIso(),
      }, { leaseCleanupContext: terminalLeaseContext() });
      if (changed && updated?.state === 'completed') {
        logEvent(db, { taskId: safeTaskId, eventType: 'task.completed', actor: member, payload: isHttp ? { driver: 'openai-http', model: out.model } : { driver: 'generic-cli' } });
        tryLogProjectRoom(db, resolvedDir.windows, { actor: member, kind: 'done', message: `Completed \`${safeTaskId}\`` });
      }
      return updated;
    } catch (err) {
      const msg = String(err.message || err);
      const code = err.code || 'DISPATCH_ERROR';
      if (code === 'TASK_CANCELLED') {
        const { task: cTask, changed } = updateTaskCas(db, safeTaskId, { state: 'cancelled', error_code: 'TASK_CANCELLED', error_message: msg, completed_at: nowIso() }, { leaseCleanupContext: terminalLeaseContext() });
        if (changed) { appendTaskLog(safeTaskId, 'system', `[cancelled] ${msg}`, db); logEvent(db, { taskId: safeTaskId, eventType: 'task.cancelled', actor: member, payload: { reason: msg, aborted_live_process: true } }); }
        return cTask;
      }
      if (isHttp) maybeApply429Cooldown(db, { member, channel, policy, taskId: safeTaskId, err });
      const { task: fTask, changed } = updateTaskCas(db, safeTaskId, { state: 'failed', error_code: code, error_message: msg, completed_at: nowIso() }, { leaseCleanupContext: terminalLeaseContext() });
      if (changed) {
        logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
        recordEvolutionNote(db, { source: 'task_failure', category: 'reliability', severity: 'medium', project: path.basename(String(resolvedDir.windows || '')) || '*', component: `${member}/${channel}`, title: `Task failed (${code}) on ${member}`, evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}` });
      }
      return fTask;
    } finally { await releaseAndPersistTerminalLeases(); }
  };
  if (asyncRun) { trackBackgroundPromise(execute()); return readExecutorTask(db, safeTaskId); }
  return await execute();
}
