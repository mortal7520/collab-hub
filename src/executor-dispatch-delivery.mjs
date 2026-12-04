import { readExecutorTask } from './executor-task-store.mjs';
import path from 'node:path';
import { logEvent, recordChannelProjectAuthDenied, setMemberCooldown } from './db.mjs';
import { detectClaude429 } from './executor-drivers.mjs';
import { callCapabilitySync } from './kernel/index.mjs';
import { releaseRoomClaim, tryLogProjectRoom } from './workspace-room.mjs';
import { sendDshTask, sendMuseTask, sendClaudeTask, sendLocalTask } from './executor-dispatch-providers.mjs';
import { updateTask } from './executor-task-store.mjs';
import { buildMetaWithoutSendInFlight } from './executor-lease-identity.mjs';
import { ACTIVE_SEND_TOKENS, trackBackgroundPromise } from './executor-live-state.mjs';

const remoteProviders = new Map([['dsh', sendDshTask], ['muse', sendMuseTask], ['claude', sendClaudeTask]]);

export async function deliverDispatch(db, plan, leases, deps) {
  const { asyncRun, member, role, title, agent, safeTaskId, depList, policy, resolvedDir, channel, dispatchToken, metaObj } = plan;
  const { expClaimNote, terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;

  let sendHandoffStarted = false;
  try {
  logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatching', actor: member, payload: { role, channel, projectDir: resolvedDir.windows, dispatchToken, dependsOn: depList } });
  tryLogProjectRoom(db, resolvedDir.windows, {
    actor: member,
    kind: 'dispatch',
    message: `Dispatched \`${safeTaskId}\` (${role}/${channel}): ${String(title || '').slice(0, 80)}`,
  });

  const executeRemoteOrLocal = async () => {
  try {
    const provider = remoteProviders.get(member);
    if (provider) return await provider(db, plan, leases, deps);
    if (agent.driver === 'generic-cli' || agent.driver === 'openai-http') {
      return await sendLocalTask(db, plan, leases, deps);
    }
    throw Object.assign(new Error('No background handler for ' + member + ' (' + agent.driver + ')'), {
      code: 'TASK_DRIVER_UNAVAILABLE',
    });
  } catch (err) {
    const msg = String(err.message || err);
    const code = err.code || 'DISPATCH_ERROR';
    const current = readExecutorTask(db, safeTaskId);
    if (code === 'TASK_CANCELLED' || current?.state === 'cancelled') {
      const finalCancelled = current?.state === 'cancelled'
        ? current
        : updateTask(db, safeTaskId, {
            state: 'cancelled',
            meta_json: buildMetaWithoutSendInFlight(metaObj),
            error_code: 'TASK_CANCELLED',
            error_message: msg,
            completed_at: new Date().toISOString(),
          }, { leaseCleanupContext: terminalLeaseContext() });
      await releaseAndPersistTerminalLeases();
      return finalCancelled;
    }
    if (member === 'claude' || agent.driver === 'openai-http') {
      const q429 = detectClaude429(null, err);
      if (q429.is429) {
        setMemberCooldown(db, member, policy.claudeCooldownSeconds, `Upstream 429/quota on ${safeTaskId}: ${q429.detail}`, channel);
      }
    }
    if (code === 'WORKER_PROJECT_NOT_AUTHORIZED' || /WORKER_PROJECT_NOT_AUTHORIZED/.test(msg)) {
      recordChannelProjectAuthDenied(db, { member, channel, projectDir: resolvedDir.windows, reason: msg });
    }
    const uncertainCodes = new Set(['BATON_TIMEOUT_UNCERTAIN', 'BATON_WRITE_UNCERTAIN', 'MUSE_OPERATOR_UNCERTAIN', 'WORKER_CLIENT_TIMEOUT_UNKNOWN', 'EPIPE']);
    const isUncertain = uncertainCodes.has(code) || /timeout|uncertain|unknown|epipe/i.test(`${code} ${msg}`);
    updateTask(db, safeTaskId, {
      state: isUncertain ? 'uncertain' : 'failed',
      meta_json: buildMetaWithoutSendInFlight(metaObj),
      error_code: code,
      error_message: msg,
    }, isUncertain ? {} : { leaseCleanupContext: terminalLeaseContext() });
    logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
    if (isUncertain) {
      for (const prev of leases.state.acquiredRoomClaims) {
        try { releaseRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent, expectedNotes: expClaimNote }); } catch {}
      }
    } else {
      await releaseAndPersistTerminalLeases();
    }
    try {
      callCapabilitySync('self-evolution:record-item', { db,
        source: 'task_failure',
        category: 'reliability',
        severity: isUncertain ? 'high' : 'medium',
        project: path.basename(String(resolvedDir.windows || '')) || '*',
        component: `${member}/${channel}`,
        title: `Task ${isUncertain ? 'uncertain' : 'failed'} (${code}) on ${member}`,
        evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}`,
      });
    } catch {}
    return readExecutorTask(db, safeTaskId);
  } finally {
    ACTIVE_SEND_TOKENS.delete(dispatchToken);
  }
  };

  // True non-blocking HTTP 202 asyncRun for remote bridges (dsh/muse/claude) too!
  if (asyncRun && !['generic-cli', 'openai-http'].includes(agent.driver)) {
    sendHandoffStarted = true;
    trackBackgroundPromise(executeRemoteOrLocal());
    return readExecutorTask(db, safeTaskId);
  }
  sendHandoffStarted = true;
  return await executeRemoteOrLocal();
  } finally {
    if (!sendHandoffStarted) ACTIVE_SEND_TOKENS.delete(dispatchToken);
  }
}
