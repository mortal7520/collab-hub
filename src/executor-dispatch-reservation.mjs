import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx } from './approval-gates.mjs';
import { evaluateBatchBudget, evaluateBudget } from './budget.mjs';
import { MAX_PROMPT_BYTES, VALID_ROLES, WORKTREE_DIR, assertValidAgentId, assertValidTaskId, loadPolicy, normalizeRole, resolveProjectDir } from './config.mjs';
import { logEvent, recordChannelProjectAuthDenied } from './db.mjs';
import { distillGraphContext } from './dual-graph.mjs';
import { sendClaudeTask, sendDshTask, sendLocalTask, sendMuseTask } from './executor-dispatch-providers.mjs';
import { assertFleetNotPaused } from './executor-fleet-state.mjs';
import {
  ACTIVE_PRE_SEND_TOKENS, ACTIVE_SEND_TOKENS, PENDING_PRE_SEND_ROLLBACKS, acquireDispatchResources,
  buildMetaWithoutSendInFlight, compensatePreSendTaskTx, createDispatchLeases, describeCancelledMailLease,
  findLiveInFlightPathOnlyMailCleanupTx, getPendingPreSendMap, insertPreSendLeaseCleanupsTx,
  parseMetaJsonSafe, reconcilePreSendDispatchRollbacks, stripMetaKeys, trackBackgroundPromise,
  waitInProcessOverlappingMailCleanups,
} from './executor-lease-store.mjs';
import { maybeApply429Cooldown, readExecutorTask, recordEvolutionNote, updateTask } from './executor-task-store.mjs';
import { selectActiveGuardrails } from './incident-guardrails.mjs';
import { makeError, nowIso, runInTx, sha256Hex } from './kernel/util.mjs';
import { planDispatch } from './prober.mjs';
import { getAgent } from './registry.mjs';
import { releaseRoomClaim, tryLogProjectRoom } from './workspace-room.mjs';

const REMOTE_DRIVERS = { dsh: 'dsh-baton', muse: 'muse-tailnet', claude: 'claude-dual' };
const REMOTE_PROVIDERS = new Map([['dsh', sendDshTask], ['muse', sendMuseTask], ['claude', sendClaudeTask]]);
const UNCERTAIN_CODES = new Set(['BATON_TIMEOUT_UNCERTAIN', 'BATON_WRITE_UNCERTAIN', 'MUSE_OPERATOR_UNCERTAIN', 'WORKER_CLIENT_TIMEOUT_UNKNOWN', 'EPIPE']);
const PRE_SEND_META_KEYS = ['pre_send_pending', 'pre_send_pid', 'claimed_approval_id'];

const redactSecrets = (s) => s
  .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
  .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]');

function getChannelCooldown(db, member, channel) {
  const st = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  return { st, active: Boolean(st?.cooldown_until && Date.parse(st.cooldown_until) > Date.now() && (!st.cooldown_channel || st.cooldown_channel === channel)) };
}

function buildPromptContext(db, { depList, autoInjectContext, injectGuardrails, injectGraphContext, intentId, missionId, batchId, worktreePath, projectDir, member, role, safeTaskId, prompt }) {
  let upstreamBlock = '';
  if (depList.length > 0) {
    const depRows = depList.map((id) => ({ id, row: readExecutorTask(db, id) }));
    const blockers = depRows.filter((d) => !d.row || d.row.state !== 'completed');
    if (blockers.length > 0) throw new Error(`Dependency gate blocked dispatch for ${safeTaskId}: incomplete upstream tasks: ${blockers.map((b) => `${b.id}(${b.row ? b.row.state : 'missing'})`).join(', ')}`);
    if (autoInjectContext) {
      let injected = '';
      const seen = new Set();
      for (const { row: up } of depRows) {
        const rawText = String(up.result_text || '');
        const structured = /^\s*[\[{]/.test(rawText) || rawText.includes('```') || /"[^"]+"\s*:/.test(rawText);
        const lines = rawText.split(/\r?\n/).map((l) => redactSecrets(l.replace(/[ \t]+$/g, ''))).filter((line) => {
          if (structured || line.length <= 24) return true;
          if (seen.has(line)) return false;
          seen.add(line);
          return true;
        });
        const block = `### Upstream [${up.task_id}] (${up.member}/${up.role}): ${up.title}\n${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000)}\n\n`;
        if (injected.length + block.length <= 12000) injected += block;
      }
      if (injected) upstreamBlock = `[Upstream Verified Context]\n${injected}`.trimEnd();
    }
  }
  const appliedLessonIds = [];
  let guardrailsBlock = '';
  if (injectGuardrails) {
    try {
      const matched = selectActiveGuardrails(db, { projectName: path.basename(String(projectDir || '')).toLowerCase() || '*', member: String(member || '*').toLowerCase(), role: String(role || '*').toLowerCase(), limit: 3 });
      const header = '[LEARNED RUNTIME GUARDRAILS — advisory only]\n';
      const footer = '\n[/LEARNED RUNTIME GUARDRAILS]';
      const maxBody = Math.max(0, 700 - header.length - footer.length - 2);
      const seen = new Set();
      const candidates = [];
      for (const l of matched) {
        const clean = redactSecrets(String(l.guardrail || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' '))
          .replace(/<\/?(?:system|assistant|user|instructions?|failure_output)[^>]*>/gi, '').replace(/\s+/g, ' ').trim().slice(0, 220);
        if (!clean || seen.has(clean.toLowerCase())) continue;
        seen.add(clean.toLowerCase());
        candidates.push({ id: l.id, line: `- [${l.error_code || l.member}] ${clean}` });
      }
      const lines = [];
      let chars = 0;
      for (const c of candidates.sort((a, b) => a.line.localeCompare(b.line))) {
        const added = c.line.length + (lines.length > 0 ? 1 : 0);
        if (chars + added > maxBody) break;
        lines.push(c.line); appliedLessonIds.push(c.id); chars += added;
      }
      if (lines.length > 0) guardrailsBlock = `${header}${lines.join('\n')}${footer}`;
    } catch { /* older mock schema */ }
  }
  let graphBlock = '';
  if (injectGraphContext || intentId || missionId) {
    try {
      const distilled = distillGraphContext(db, { missionId: missionId || batchId || null, project: path.basename(String(worktreePath || projectDir || '')) || null, maxChars: 1600 });
      if (distilled && (distilled.includes('Active Goals') || intentId || missionId || injectGraphContext)) graphBlock = distilled;
    } catch { /* graph tables empty */ }
  }
  const effectivePrompt = [guardrailsBlock, graphBlock, upstreamBlock, upstreamBlock ? `[Current Task]\n${prompt}` : prompt].filter(Boolean).join('\n\n---\n');
  if (Buffer.byteLength(effectivePrompt, 'utf8') > MAX_PROMPT_BYTES) throw new Error(`prompt exceeds ${MAX_PROMPT_BYTES} byte limit`);
  return { effectivePrompt, appliedLessonIds };
}

export function prepareDispatch(db, input, deps = {}) {
  const {
    taskId = null, batchId = null, parentTaskId = null, dependsOn = [], autoInjectContext = false, autoFallback = false,
    asyncRun = false, injectGuardrails = true, injectGraphContext = false, approvalId = null, intentId = null,
    missionId = null, upgradeItemId = null, upgradeWorktreeId = null, reservePaths = [], allowLeaseConflict = false,
    projectDir, title, prompt, worktreePath = null, branchName = null, mailMessageId = null, waitSec = 0,
  } = input;
  let { member } = input;
  const role = normalizeRole(input.role ?? 'researcher');
  if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');

  assertFleetNotPaused(db);
  reconcilePreSendDispatchRollbacks(db, { skipMailScope: reservePaths?.length > 0 && (worktreePath || projectDir) ? { projectDir: worktreePath || projectDir, member: member === 'auto' ? null : member, paths: reservePaths } : null });

  let routedFrom = null;
  if (member === 'auto') {
    const plan = planDispatch(db, { role, prompt, title, requireBackgroundAuto: true });
    if (!plan.recommended) throw new Error(`Auto-routing found no online background agent for role="${role}" (skipped: ${plan.skipped.map((s) => `${s.member}:${s.reason}`).join(', ')})`);
    routedFrom = 'auto'; member = plan.recommended.member;
  } else {
    assertValidAgentId(member);
    if (autoFallback) {
      const cand = getAgent(db, member);
      const { st, active: cdActive } = getChannelCooldown(db, member, cand?.driver === 'claude-dual' ? 'claude-cli' : cand?.driver);
      if (!cand || !cand.enabled || cdActive || ['offline', 'dormant'].includes(st?.state)) {
        const plan = planDispatch(db, { role, prompt, title, exclude: [member], requireBackgroundAuto: true });
        if (plan.recommended) { routedFrom = `${member}(${cdActive ? 'cooldown' : (st?.state || 'unavailable')})`; member = plan.recommended.member; }
      }
    }
  }
  assertValidAgentId(member);
  const agent = getAgent(db, member);
  if (!agent || !agent.enabled) throw new Error(`Agent "${member}" is not registered or is disabled. Register it via collab_agent_register first.`);
  const expectedDriver = Object.hasOwn(REMOTE_DRIVERS, member) ? REMOTE_DRIVERS[member] : null;
  if (!(expectedDriver ? agent.driver === expectedDriver : ['generic-cli', 'openai-http'].includes(agent.driver))) {
    throw new Error(`Agent "${member}" uses driver "${agent.driver}". Send via native desktop bridge and call collab_record_handoff.`);
  }

  const safeTaskId = taskId ? assertValidTaskId(taskId, 'task_id') : `ch_${member}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (batchId) assertValidTaskId(batchId, 'batch_id');
  if (parentTaskId) assertValidTaskId(parentTaskId, 'parent_task_id');
  const depList = Array.isArray(dependsOn) ? dependsOn.map((d) => assertValidTaskId(d, 'depends_on')) : [];
  const { effectivePrompt, appliedLessonIds } = buildPromptContext(db, { depList, autoInjectContext, injectGuardrails, injectGraphContext, intentId, missionId, batchId, worktreePath, projectDir, member, role, safeTaskId, prompt });

  const policy = loadPolicy();
  const extraRoots = deps.extraRoots ?? (member === 'claude' ? policy.claudeCliAllowedRoots : [deps.worktreeRoot || policy.allowedWorktreeRoot || WORKTREE_DIR]);
  const resolvedDir = resolveProjectDir(worktreePath || projectDir, { requireSubdir: member === 'dsh', workspaceRoot: deps.workspaceRoot || policy.allowedWorkspaceRoot, extraRoots });
  const channel = agent.driver === 'claude-dual' ? 'claude-cli' : agent.driver;
  const { st, active: cdApplies } = getChannelCooldown(db, member, channel);
  if (cdApplies) {
    const rem = Math.ceil((Date.parse(st.cooldown_until) - Date.now()) / 1000);
    throw makeError('PROVIDER_COOLDOWN', `${member} [${channel}] is in 429 cooldown (${rem}s remaining: ${st.cooldown_reason || 'quota'}).`, { member, channel, retry_at: st.cooldown_until });
  }

  const effectiveTitle = title || `${member}:${role}`;
  const resumeBase = {
    taskId: taskId ? safeTaskId : null, batchId, parentTaskId, dependsOn: depList, autoInjectContext, autoFallback, asyncRun,
    injectGuardrails, injectGraphContext, intentId, missionId, upgradeItemId, upgradeWorktreeId, reservePaths, allowLeaseConflict,
    member, role, projectDir: resolvedDir.windows, title: effectiveTitle, prompt, worktreePath, branchName, mailMessageId, waitSec,
  };
  const gateDescriptor = {
    actionType: 'task_dispatch', member, role, projectDir: resolvedDir.windows, title: effectiveTitle, prompt, batchId, reservePaths,
    extra: {
      task_id: resumeBase.taskId, parent_task_id: parentTaskId || null, depends_on: [...depList].sort(), mail_message_id: mailMessageId || null,
      worktree_path: worktreePath || null, branch_name: branchName || null, intent_id: intentId || null, mission_id: missionId || null,
      upgrade_item_id: upgradeItemId || null, upgrade_worktree_id: upgradeWorktreeId || null, auto_inject_context: Boolean(autoInjectContext),
      auto_fallback: Boolean(autoFallback), async_run: Boolean(asyncRun), inject_guardrails: Boolean(injectGuardrails),
      inject_graph_context: Boolean(injectGraphContext), allow_lease_conflict: Boolean(allowLeaseConflict), effective_prompt_sha256: sha256Hex(effectivePrompt),
    },
  };
  const preGate = evaluateExecutionGates(db, { ...gateDescriptor, approvalId, recordAudit: false });
  if (preGate.decision === 'deny') throw makeError(preGate.code || 'EXECUTION_BRAKE_DENIED', `EXECUTION_BRAKE_DENIED: ${preGate.reason}`, { gate: preGate });
  const dispatchApprovalError = (gate) => {
    const approval = createApprovalRequest(db, {
      actionType: 'task_dispatch', riskLevel: gate.matched_brake?.risk_level || 'high', actor: 'collab-hub', member, projectDir: resolvedDir.windows, batchId,
      summary: `Dispatch ${member} (${role}): ${String(effectiveTitle || prompt).slice(0, 140)}`, payloadSha256: gate.payload_sha256,
      payloadPreview: { member, role, project_dir: resolvedDir.windows, title: effectiveTitle, prompt_excerpt: String(prompt || '').slice(0, 300), reserve_paths: reservePaths },
      resumePayload: resumeBase, matchedBrakeId: gate.matched_brake?.brake_id || null,
    });
    return makeError('APPROVAL_REQUIRED', `APPROVAL_REQUIRED: ${gate.reason} (approval_id=${approval.approval_id})`, { approval, gate });
  };
  if (preGate.decision === 'require_approval') throw dispatchApprovalError(preGate);

  const metaObj = {
    pre_send_pending: true, pre_send_pid: process.pid,
    ...(routedFrom ? { routed_from: routedFrom } : {}), ...(appliedLessonIds.length > 0 ? { applied_lesson_ids: appliedLessonIds } : {}),
    ...(intentId ? { intent_id: intentId } : {}), ...(missionId ? { mission_id: missionId } : {}),
    ...(upgradeItemId ? { upgrade_item_id: upgradeItemId } : {}), ...(approvalId ? { approval_id: approvalId } : {}),
    ...(reservePaths?.length > 0 ? { reserve_paths: [...reservePaths] } : {}),
  };
  if (routedFrom && routedFrom !== 'auto') {
    recordEvolutionNote(db, { source: 'routing_friction', category: 'routing', severity: 'low', project: path.basename(String(resolvedDir.windows || '')) || '*', component: routedFrom, title: `Auto-fallback rerouted away from ${routedFrom} to ${member}`, evidenceSummary: `Task ${safeTaskId} (${role}) rerouted on ${resolvedDir.windows}`, proposedFix: 'Inspect primary agent health/cooldowns or update routing calibration.' });
  }
  return {
    ...resumeBase, safeTaskId, resolvedDir, dispatchToken: randomUUID(), approvalId, depList, appliedLessonIds,
    effectivePrompt, channel, now: nowIso(), effectiveTitle, gateDescriptor, dispatchApprovalError,
    payloadHash: sha256Hex(JSON.stringify({ member, role, cwd: resolvedDir.windows, prompt: effectivePrompt })), metaObj, title, policy, agent,
  };
}

async function deliverDispatch(db, plan, leases, deps) {
  const { asyncRun, member, role, title, agent, safeTaskId, depList, policy, resolvedDir, channel, dispatchToken, metaObj } = plan;
  const { expClaimNote, terminalLeaseContext, releaseAndPersistTerminalLeases } = leases;
  let sendHandoffStarted = false;
  try {
    logEvent(db, { taskId: safeTaskId, eventType: 'task.dispatching', actor: member, payload: { role, channel, projectDir: resolvedDir.windows, dispatchToken, dependsOn: depList } });
    tryLogProjectRoom(db, resolvedDir.windows, { actor: member, kind: 'dispatch', message: `Dispatched \`${safeTaskId}\` (${role}/${channel}): ${String(title || '').slice(0, 80)}` });

    const execute = async () => {
      try {
        const provider = REMOTE_PROVIDERS.get(member);
        if (provider) return await provider(db, plan, leases, deps);
        if (['generic-cli', 'openai-http'].includes(agent.driver)) return await sendLocalTask(db, plan, leases, deps);
        throw makeError('TASK_DRIVER_UNAVAILABLE', `No background handler for ${member} (${agent.driver})`);
      } catch (err) {
        const msg = String(err.message || err);
        const code = err.code || 'DISPATCH_ERROR';
        const current = readExecutorTask(db, safeTaskId);
        if (code === 'TASK_CANCELLED' || current?.state === 'cancelled') {
          const out = current?.state === 'cancelled' ? current : updateTask(db, safeTaskId, { state: 'cancelled', meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: 'TASK_CANCELLED', error_message: msg, completed_at: nowIso() }, { leaseCleanupContext: terminalLeaseContext() });
          await releaseAndPersistTerminalLeases();
          return out;
        }
        if (member === 'claude' || agent.driver === 'openai-http') maybeApply429Cooldown(db, { member, channel, policy, taskId: safeTaskId, err });
        if (code === 'WORKER_PROJECT_NOT_AUTHORIZED' || /WORKER_PROJECT_NOT_AUTHORIZED/.test(msg)) recordChannelProjectAuthDenied(db, { member, channel, projectDir: resolvedDir.windows, reason: msg });
        const isUncertain = UNCERTAIN_CODES.has(code) || /timeout|uncertain|unknown|epipe/i.test(`${code} ${msg}`);
        updateTask(db, safeTaskId, { state: isUncertain ? 'uncertain' : 'failed', meta_json: buildMetaWithoutSendInFlight(metaObj), error_code: code, error_message: msg }, isUncertain ? {} : { leaseCleanupContext: terminalLeaseContext() });
        logEvent(db, { taskId: safeTaskId, eventType: 'task.error', actor: member, payload: { code, message: msg } });
        if (isUncertain) for (const prev of leases.state.acquiredRoomClaims) { try { releaseRoomClaim(db, { claimId: prev.claim_id, ownerAgent: prev.owner_agent, expectedNotes: expClaimNote }); } catch { /* ignore */ } }
        else await releaseAndPersistTerminalLeases();
        recordEvolutionNote(db, { source: 'task_failure', category: 'reliability', severity: isUncertain ? 'high' : 'medium', project: path.basename(String(resolvedDir.windows || '')) || '*', component: `${member}/${channel}`, title: `Task ${isUncertain ? 'uncertain' : 'failed'} (${code}) on ${member}`, evidenceSummary: `${safeTaskId}: ${msg.slice(0, 220)}` });
        return readExecutorTask(db, safeTaskId);
      } finally { ACTIVE_SEND_TOKENS.delete(dispatchToken); }
    };
    sendHandoffStarted = true;
    if (asyncRun && !['generic-cli', 'openai-http'].includes(agent.driver)) { trackBackgroundPromise(execute()); return readExecutorTask(db, safeTaskId); }
    return await execute();
  } finally { if (!sendHandoffStarted) ACTIVE_SEND_TOKENS.delete(dispatchToken); }
}

export async function reserveAndDispatch(db, plan, deps) {
  const {
    batchId, parentTaskId, approvalId, intentId, upgradeItemId, upgradeWorktreeId, reservePaths, member, role,
    worktreePath, branchName, mailMessageId, safeTaskId, depList, appliedLessonIds, effectivePrompt, resolvedDir,
    channel, now, effectiveTitle, gateDescriptor, dispatchApprovalError, payloadHash, dispatchToken, metaObj,
  } = plan;
  const leases = createDispatchLeases(db, plan, deps);
  const { state, releasePreSendLeases, releaseAndPersistTerminalLeases } = leases;
  if (reservePaths?.length > 0) await waitInProcessOverlappingMailCleanups(resolvedDir.windows, member, reservePaths);

  let ownedAtPhase2 = false;
  let claimedApproval = false;
  ACTIVE_PRE_SEND_TOKENS.add(dispatchToken);
  try {
    let pendingGateInsideTx = null;
    try {
      runInTx(db, () => {
        const txGate = evaluateExecutionGates(db, { ...gateDescriptor, approvalId });
        if (txGate.decision === 'deny') throw makeError(txGate.code || 'EXECUTION_BRAKE_DENIED', `EXECUTION_BRAKE_DENIED: ${txGate.reason}`, { gate: txGate });
        if (txGate.decision === 'require_approval') { pendingGateInsideTx = txGate; throw makeError('APPROVAL_REQUIRED_TX', 'APPROVAL_REQUIRED_TX'); }
        if (reservePaths?.length > 0) {
          const c = findLiveInFlightPathOnlyMailCleanupTx(db, { projectDir: resolvedDir.windows, member, paths: reservePaths });
          if (c) throw makeError('MAIL_LEASE_RELEASE_IN_FLIGHT', `MAIL_LEASE_RELEASE_IN_FLIGHT: Path-scoped mail lease cleanup (${c.clean_id}, pid=${c.in_flight_pid}) is actively in flight for "${member}"; retry after cleanup completes.`, { clean_id: c.clean_id, in_flight_pid: c.in_flight_pid });
        }
        let shouldClaim = false;
        if (txGate.consume_approval && approvalId) {
          claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'task_dispatch', expectedPayloadSha256: txGate.payload_sha256 });
          shouldClaim = true; metaObj.claimed_approval_id = approvalId;
        }
        const budget = evaluateBudget(db, { member, projectDir: resolvedDir.windows });
        if (budget.action === 'block') throw makeError('BUDGET_EXCEEDED', `BUDGET_EXCEEDED: Dispatch blocked for "${member}" (status=${budget.status}, agent_calls_24h=${budget.usage?.agent_calls_24h}, global_calls_24h=${budget.usage?.global_calls_24h}).`, { budget });
        if (batchId) {
          const bb = evaluateBatchBudget(db, batchId);
          if (bb?.status === 'paused_budget') throw makeError('BATCH_BUDGET_EXCEEDED', `BATCH_BUDGET_EXCEEDED: Dispatch blocked for batch "${batchId}" (${bb.paused_reason || 'paused_budget'}).`, { budget: bb });
        }
        db.prepare(`INSERT INTO tasks (task_id, batch_id, parent_task_id, depends_on_json, project_dir, member, role, channel, title, prompt, state, payload_sha256, worktree_path, branch_name, mail_message_id, meta_json, dispatch_token, attempted_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          safeTaskId, batchId, parentTaskId, depList.length ? JSON.stringify(depList) : null, resolvedDir.windows, member, role, channel,
          effectiveTitle, effectivePrompt, payloadHash, worktreePath, branchName, mailMessageId, JSON.stringify(metaObj), dispatchToken, now, now, now,
        );
        claimedApproval = shouldClaim;
      });
    } catch (err) {
      claimedApproval = false;
      if (err?.code === 'APPROVAL_REQUIRED_TX' && pendingGateInsideTx) throw dispatchApprovalError(pendingGateInsideTx);
      if (err?.code === 'ERR_SQLITE_ERROR') {
        const existing = db.prepare('SELECT state FROM tasks WHERE task_id = ?').get(safeTaskId);
        if (existing) throw new Error(`Task ${safeTaskId} already exists in state=${existing.state}. Never blindly resend; use collab_poll or collab_task_reconcile.`);
      }
      throw err;
    }

    const rollbackPreSend = ({ unreleasedRoomClaims = [], pendingMailLease = null } = {}) => {
      const key = `${safeTaskId}:${dispatchToken}`;
      const entry = { taskId: safeTaskId, dispatchToken, approvalId: claimedApproval ? approvalId : null, roomClaims: unreleasedRoomClaims, mailLease: pendingMailLease };
      try {
        const res = compensatePreSendTaskTx(db, entry);
        claimedApproval = false; PENDING_PRE_SEND_ROLLBACKS.get(db)?.delete(key);
        return { ok: true, lease_pending: Boolean(res.remaining_room_claims.length > 0 || pendingMailLease) };
      } catch (rbErr) { getPendingPreSendMap(db).set(key, entry); return { ok: false, error: rbErr }; }
    };

    if (reservePaths?.length > 0) {
      try { await acquireDispatchResources(db, plan, deps, leases); } catch (err) { rollbackPreSend(await releasePreSendLeases()); throw err; }
    }

    try {
      let releasedOrFinalized = false;
      runInTx(db, () => {
        if (!db.prepare("SELECT task_id FROM tasks WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").get(safeTaskId, dispatchToken)) {
          if (claimedApproval) { releaseClaimedApprovalTx(db, { approvalId }); releasedOrFinalized = true; }
          const curMeta = parseMetaJsonSafe(db.prepare('SELECT meta_json FROM tasks WHERE task_id = ?').get(safeTaskId)?.meta_json);
          if (PRE_SEND_META_KEYS.some((k) => curMeta[k])) db.prepare('UPDATE tasks SET meta_json = ?, updated_at = ? WHERE task_id = ?').run(JSON.stringify(stripMetaKeys(curMeta, PRE_SEND_META_KEYS)), nowIso(), safeTaskId);
          const cancelRoomClaims = state.acquiredRoomClaims.slice();
          const cancelMailLease = describeCancelledMailLease(plan, deps, state);
          if (cancelRoomClaims.length > 0 || cancelMailLease) insertPreSendLeaseCleanupsTx(db, { taskId: safeTaskId, dispatchToken, roomClaims: cancelRoomClaims, mailLease: cancelMailLease });
          return;
        }
        ownedAtPhase2 = true;
        const finNow = nowIso();
        for (const k of PRE_SEND_META_KEYS) delete metaObj[k];
        Object.assign(metaObj, { send_in_flight: true, send_owner_pid: process.pid, send_started_at: finNow });
        db.prepare("UPDATE tasks SET meta_json = ?, owner_pid = ?, updated_at = ? WHERE task_id = ? AND dispatch_token = ? AND state = 'dispatching'").run(JSON.stringify(metaObj), process.pid, finNow, safeTaskId, dispatchToken);
        if (claimedApproval) { finalizeApprovalExecutionTx(db, { approvalId }); releasedOrFinalized = true; }
        if (appliedLessonIds.length > 0) { const bump = db.prepare('UPDATE incident_lessons SET hits = hits + 1 WHERE id = ?'); for (const lid of appliedLessonIds) bump.run(lid); }
        if (intentId) db.prepare('UPDATE exploration_nodes SET linked_task_id = ?, updated_at = ? WHERE node_id = ?').run(safeTaskId, finNow, String(intentId));
        if (upgradeItemId) db.prepare("UPDATE improvement_items SET status = 'in_progress', linked_worktree_id = COALESCE(linked_worktree_id, ?), linked_task_id = ?, updated_at = ? WHERE item_id = ?").run(upgradeWorktreeId || null, safeTaskId, finNow, String(upgradeItemId));
        assertFleetNotPaused(db);
        ACTIVE_SEND_TOKENS.add(dispatchToken);
      });
      if (releasedOrFinalized) claimedApproval = false;
    } catch (finErr) {
      ACTIVE_SEND_TOKENS.delete(dispatchToken);
      if (!rollbackPreSend(await releasePreSendLeases()).ok) {
        try { Object.assign(finErr, { rollback_pending: true, task_id: safeTaskId, approval_id: claimedApproval ? approvalId : null }); } catch { /* ignore */ }
      }
      throw finErr;
    }
    if (!ownedAtPhase2) { await releaseAndPersistTerminalLeases(); return readExecutorTask(db, safeTaskId); }
  } finally { ACTIVE_PRE_SEND_TOKENS.delete(dispatchToken); }
  return deliverDispatch(db, plan, leases, deps);
}

export async function dispatchBackgroundTask(db, input, deps = {}) {
  return reserveAndDispatch(db, prepareDispatch(db, input, deps), deps);
}
