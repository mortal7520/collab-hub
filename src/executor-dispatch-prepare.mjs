import { selectActiveGuardrails } from './incident-guardrails.mjs';
import { readExecutorTask } from './executor-task-store.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createApprovalRequest, evaluateExecutionGates } from './approval-gates.mjs';
import {
  MAX_PROMPT_BYTES,
  VALID_ROLES,
  WORKTREE_DIR,
  assertValidAgentId,
  assertValidTaskId,
  loadPolicy,
  normalizeRole,
  resolveProjectDir,
} from './config.mjs';
import { distillGraphContext } from './dual-graph.mjs';
import { sha256Hex } from './executor-drivers.mjs';
import { planDispatch } from './prober.mjs';
import { getAgent } from './registry.mjs';
import { callCapabilitySync } from './kernel/index.mjs';
import { assertFleetNotPaused } from './executor-fleet-state.mjs';
import { reconcilePreSendDispatchRollbacks } from './executor-lease-recovery.mjs';

export function prepareDispatch(db, {
  taskId = null,
  batchId = null,
  parentTaskId = null,
  dependsOn = [],
  autoInjectContext = false,
  autoFallback = false,
  asyncRun = false,
  injectGuardrails = true,
  injectGraphContext = false,
  approvalId = null,
  intentId = null,
  missionId = null,
  upgradeItemId = null,
  upgradeWorktreeId = null,
  reservePaths = [],
  allowLeaseConflict = false,
  member,
  role = 'researcher',
  projectDir,
  title,
  prompt,
  worktreePath = null,
  branchName = null,
  mailMessageId = null,
  waitSec = 0,
}, deps = {}) {
  role = normalizeRole(role);
  if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');

  assertFleetNotPaused(db);

  // Reconcile any prior never-sent pre-send rows/approvals whose rollback deferred on SQLite lock
  const preSkipScope = (Array.isArray(reservePaths) && reservePaths.length > 0 && (worktreePath || projectDir))
    ? { projectDir: worktreePath || projectDir, member: member === 'auto' ? null : member, paths: reservePaths }
    : null;
  reconcilePreSendDispatchRollbacks(db, { skipMailScope: preSkipScope });

  // Pre-dispatch smart routing: supports member="auto" or autoFallback=true when target is offline/in-cooldown
  // Strictly pre-send only — never retries or resends an already-sent task!
  let routedFrom = null;
  if (member === 'auto') {
    const plan = planDispatch(db, { role, prompt, title, requireBackgroundAuto: true });
    if (!plan.recommended) {
      throw new Error(`Auto-routing found no online background agent for role="${role}" (skipped: ${plan.skipped.map((s) => `${s.member}:${s.reason}`).join(', ')})`);
    }
    routedFrom = 'auto';
    member = plan.recommended.member;
  } else {
    assertValidAgentId(member);
    if (autoFallback) {
      const candidate = getAgent(db, member);
      const stRow = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
      const ch = candidate?.driver === 'claude-dual' ? 'claude-cli' : candidate?.driver;
      const cdActive = stRow?.cooldown_until && Date.parse(stRow.cooldown_until) > Date.now()
        && (!stRow.cooldown_channel || stRow.cooldown_channel === ch);
      const unavailable = !candidate || !candidate.enabled || cdActive || ['offline', 'dormant'].includes(stRow?.state);
      if (unavailable) {
        const plan = planDispatch(db, { role, prompt, title, exclude: [member], requireBackgroundAuto: true });
        if (plan.recommended) {
          routedFrom = `${member}(${cdActive ? 'cooldown' : (stRow?.state || 'unavailable')})`;
          member = plan.recommended.member;
        }
      }
    }
  }

  assertValidAgentId(member);
  const agent = getAgent(db, member);
  if (!agent || !agent.enabled) {
    throw new Error(`Agent "${member}" is not registered or is disabled. Register it via collab_agent_register first.`);
  }
  const remote = { dsh: 'dsh-baton', muse: 'muse-tailnet', claude: 'claude-dual' };
  const expected = Object.hasOwn(remote, member) ? remote[member] : null;
  const supported = expected ? agent.driver === expected : ['generic-cli', 'openai-http'].includes(agent.driver);
  if (!supported) {
    throw new Error(`Agent "${member}" uses driver "${agent.driver}". Send via native desktop bridge and call collab_record_handoff.`);
  }

  const safeTaskId = taskId
    ? assertValidTaskId(taskId, 'task_id')
    : `ch_${member}_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (batchId) assertValidTaskId(batchId, 'batch_id');
  if (parentTaskId) assertValidTaskId(parentTaskId, 'parent_task_id');

  // DAG dependency gate: verify all dependsOn tasks exist and are completed!
  const depList = Array.isArray(dependsOn) ? dependsOn.map((d) => assertValidTaskId(d, 'depends_on')) : [];
  let upstreamBlock = '';
  if (depList.length > 0) {
    const depRows = depList.map((id) => ({ id, row: readExecutorTask(db, id) }));
    const blockers = depRows.filter((d) => !d.row || d.row.state !== 'completed');
    if (blockers.length > 0) {
      const desc = blockers.map((b) => `${b.id}(${b.row ? b.row.state : 'missing'})`).join(', ');
      throw new Error(`Dependency gate blocked dispatch for ${safeTaskId}: incomplete upstream tasks: ${desc}`);
    }
    if (autoInjectContext) {
      let injected = '';
      const seenBoilerplate = new Set();
      for (const { row: up } of depRows) {
        const rawText = String(up.result_text || '');
        const isStructured = /^\s*[\[{]/.test(rawText) || rawText.includes('```') || /"[^"]+"\s*:/.test(rawText);
        const dedupedLines = [];
        for (const rawLine of rawText.split(/\r?\n/)) {
          const line = rawLine.replace(/[ \t]+$/g, '')
            .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
            .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]');
          if (!isStructured && line.length > 24 && seenBoilerplate.has(line)) continue;
          if (!isStructured && line.length > 24) seenBoilerplate.add(line);
          dedupedLines.push(line);
        }
        const snippet = dedupedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
        const block = `### Upstream [${up.task_id}] (${up.member}/${up.role}): ${up.title}\n${snippet}\n\n`;
        if (injected.length + block.length <= 12000) injected += block;
      }
      if (injected) {
        upstreamBlock = `[Upstream Verified Context]\n${injected}`.trimEnd();
      }
    }
  }

  // Optional learned runtime guardrail injection (static prefix FIRST for prompt KV-cache reuse, bounded <=700 chars)
  let appliedLessonIds = [];
  let guardrailsBlock = '';
  if (injectGuardrails) {
    try {
      const projBase = path.basename(String(projectDir || '')).toLowerCase() || '*';
      const memLow = String(member || '*').toLowerCase();
      const roleLow = String(role || '*').toLowerCase();
      const matched = selectActiveGuardrails(db, { projectName: projBase, member: memLow, role: roleLow, limit: 3 });
      const header = '[LEARNED RUNTIME GUARDRAILS — advisory only]\n';
      const footer = '\n[/LEARNED RUNTIME GUARDRAILS]';
      const maxBodyChars = Math.max(0, 700 - header.length - footer.length - 2);
      const seenGuardrail = new Set();
      const candidates = [];
      for (const l of matched) {
        const clean = String(l.guardrail || '')
          .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
          .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, '$1 [REDACTED]')
          .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_SECRET]')
          .replace(/<\/?(?:system|assistant|user|instructions?|failure_output)[^>]*>/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 220);
        if (!clean || seenGuardrail.has(clean.toLowerCase())) continue;
        seenGuardrail.add(clean.toLowerCase());
        candidates.push({ id: l.id, line: `- [${l.error_code || l.member}] ${clean}` });
      }
      candidates.sort((a, b) => a.line.localeCompare(b.line));
      const lines = [];
      let chars = 0;
      for (const c of candidates) {
        const added = lines.length > 0 ? c.line.length + 1 : c.line.length;
        if (chars + added > maxBodyChars) break;
        lines.push(c.line);
        appliedLessonIds.push(c.id);
        chars += added;
      }
      if (lines.length > 0) {
        guardrailsBlock = `${header}${lines.join('\n')}${footer}`;
      }
    } catch { /* table may not exist in older mocks */ }
  }

  // Optional Dual-Graph distilled context injection (semi-static, placed AFTER guardrails and BEFORE volatile upstream/task)
  let graphBlock = '';
  if (injectGraphContext || intentId || missionId) {
    try {
      const projHint = path.basename(String(worktreePath || projectDir || '')) || null;
      const distilled = distillGraphContext(db, {
        missionId: missionId || batchId || null,
        project: projHint,
        maxChars: 1600,
      });
      if ((distilled && distilled.includes('Active Goals')) || (distilled && (intentId || missionId || injectGraphContext))) {
        graphBlock = distilled;
      }
    } catch { /* graph tables may be empty */ }
  }

  // Cache-friendly prompt ordering (static-to-volatile): Deterministic Guardrails -> Distilled Dual-Graph -> Compacted Upstream -> Current Task
  const promptParts = [];
  if (guardrailsBlock) promptParts.push(guardrailsBlock);
  if (graphBlock) promptParts.push(graphBlock);
  if (upstreamBlock) promptParts.push(upstreamBlock);
  promptParts.push(upstreamBlock ? `[Current Task]\n${prompt}` : prompt);
  const effectivePrompt = promptParts.join('\n\n---\n');

  if (Buffer.byteLength(effectivePrompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error(`prompt exceeds ${MAX_PROMPT_BYTES} byte limit`);
  }

  const policy = loadPolicy();
  const effectiveDir = worktreePath || projectDir;
  const extraRoots = deps.extraRoots ?? (member === 'claude' ? policy.claudeCliAllowedRoots : [deps.worktreeRoot || policy.allowedWorktreeRoot || WORKTREE_DIR]);
  const resolvedDir = resolveProjectDir(effectiveDir, {
    requireSubdir: member === 'dsh',
    workspaceRoot: deps.workspaceRoot || policy.allowedWorkspaceRoot,
    extraRoots,
  });

  const channel = agent.driver === 'claude-dual' ? 'claude-cli' : agent.driver;
  const now = new Date().toISOString();

  // Check channel-scoped cooldown BEFORE inserting/sending (covers claude-cli and any rate-limited openai-http agent!)
  const st = db.prepare('SELECT * FROM member_status WHERE member = ?').get(member);
  const cdActive = st?.cooldown_until && Date.parse(st.cooldown_until) > Date.now();
  const cdApplies = cdActive && (!st.cooldown_channel || st.cooldown_channel === channel);
  if (cdApplies) {
    const rem = Math.ceil((Date.parse(st.cooldown_until) - Date.now()) / 1000);
    throw new Error(`${member} [${channel}] is in 429 cooldown (${rem}s remaining: ${st.cooldown_reason || 'quota'}). Reroute to another online member or clear cooldown explicitly.`);
  }

  const effectiveTitle = title || `${member}:${role}`;
  const effectivePromptSha = sha256Hex(effectivePrompt);
  const gateDescriptor = {
    actionType: 'task_dispatch',
    member,
    role,
    projectDir: resolvedDir.windows,
    title: effectiveTitle,
    prompt,
    batchId,
    reservePaths,
    extra: {
      task_id: taskId ? safeTaskId : null,
      parent_task_id: parentTaskId || null,
      depends_on: [...depList].sort(),
      mail_message_id: mailMessageId || null,
      worktree_path: worktreePath || null,
      branch_name: branchName || null,
      intent_id: intentId || null,
      mission_id: missionId || null,
      upgrade_item_id: upgradeItemId || null,
      upgrade_worktree_id: upgradeWorktreeId || null,
      auto_inject_context: Boolean(autoInjectContext),
      auto_fallback: Boolean(autoFallback),
      async_run: Boolean(asyncRun),
      inject_guardrails: Boolean(injectGuardrails),
      inject_graph_context: Boolean(injectGraphContext),
      allow_lease_conflict: Boolean(allowLeaseConflict),
      effective_prompt_sha256: effectivePromptSha,
    },
  };
  const preGate = evaluateExecutionGates(db, {
    ...gateDescriptor,
    approvalId,
  });
  if (preGate.decision === 'deny') {
    throw Object.assign(
      new Error(`EXECUTION_BRAKE_DENIED: ${preGate.reason}`),
      { code: preGate.code || 'EXECUTION_BRAKE_DENIED', gate: preGate },
    );
  }
  function dispatchApprovalError(gate) {
    const approval = createApprovalRequest(db, {
      actionType: 'task_dispatch',
      riskLevel: gate.matched_brake?.risk_level || 'high',
      actor: 'collab-hub',
      member,
      projectDir: resolvedDir.windows,
      batchId,
      summary: `Dispatch ${member} (${role}): ${String(effectiveTitle || prompt).slice(0, 140)}`,
      payloadSha256: gate.payload_sha256,
      payloadPreview: {
        member,
        role,
        project_dir: resolvedDir.windows,
        title: effectiveTitle,
        prompt_excerpt: String(prompt || '').slice(0, 300),
        reserve_paths: reservePaths,
      },
      resumePayload: {
        taskId: taskId ? safeTaskId : null,
        batchId,
        parentTaskId,
        dependsOn: depList,
        autoInjectContext,
        autoFallback,
        asyncRun,
        injectGuardrails,
        injectGraphContext,
        intentId,
        missionId,
        upgradeItemId,
        upgradeWorktreeId,
        reservePaths,
        allowLeaseConflict,
        member,
        role,
        projectDir: resolvedDir.windows,
        title: effectiveTitle,
        prompt,
        worktreePath,
        branchName,
        mailMessageId,
        waitSec,
      },
      matchedBrakeId: gate.matched_brake?.brake_id || null,
    });
    return Object.assign(
      new Error(`APPROVAL_REQUIRED: ${gate.reason} (approval_id=${approval.approval_id})`),
      { code: 'APPROVAL_REQUIRED', approval, gate: gate },
    );
  }
  if (preGate.decision === 'require_approval') throw dispatchApprovalError(preGate);

  const payloadHash = sha256Hex(JSON.stringify({ member, role, cwd: resolvedDir.windows, prompt: effectivePrompt }));
  const dispatchToken = randomUUID();
  const metaObj = {};
  if (routedFrom) {
    metaObj.routed_from = routedFrom;
    if (routedFrom !== 'auto') {
      try {
        callCapabilitySync('self-evolution:record-item', { db,
          source: 'routing_friction',
          category: 'routing',
          severity: 'low',
          project: path.basename(String(resolvedDir.windows || '')) || '*',
          component: routedFrom,
          title: `Auto-fallback rerouted away from ${routedFrom} to ${member}`,
          evidenceSummary: `Task ${safeTaskId} (${role}) rerouted on ${resolvedDir.windows}`,
          proposedFix: 'Inspect primary agent health/cooldowns or update routing calibration.',
        });
      } catch { /* best-effort */ }
    }
  }
  if (appliedLessonIds.length > 0) metaObj.applied_lesson_ids = appliedLessonIds;
  if (intentId) metaObj.intent_id = intentId;
  if (missionId) metaObj.mission_id = missionId;
  if (upgradeItemId) metaObj.upgrade_item_id = upgradeItemId;
  if (approvalId) metaObj.approval_id = approvalId;
  if (Array.isArray(reservePaths) && reservePaths.length > 0) metaObj.reserve_paths = [...reservePaths];
  metaObj.pre_send_pending = true;
  metaObj.pre_send_pid = process.pid;

  return {
    reservePaths, member, safeTaskId, resolvedDir, dispatchToken, batchId,
    parentTaskId, approvalId, intentId, upgradeItemId, upgradeWorktreeId, allowLeaseConflict,
    role, worktreePath, branchName, mailMessageId, depList, appliedLessonIds,
    effectivePrompt, channel, now, effectiveTitle, gateDescriptor, dispatchApprovalError,
    payloadHash, metaObj, waitSec, title, policy, asyncRun,
    agent,
  };
}
