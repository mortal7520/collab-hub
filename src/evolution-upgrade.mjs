import { execFileSync } from 'node:child_process';
import {
  claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates,
  finalizeApprovalExecutionTx, releaseClaimedApprovalTx,
} from './approval-gates.mjs';
import { WORKSPACE_ROOT, loadPolicy, resolveProjectDir } from './config.mjs';
import { logEvent } from './db.mjs';
import { parseImprovementRow } from './evolution-read-model.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { makeError, nowIso, runInTx } from './kernel/util.mjs';
import { enqueueMergeQueue, validateMergeQueue } from './merge-queue.mjs';
import { planDispatch } from './prober.mjs';
import { diagnoseSystem } from './self-improve.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { createWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';

function resolveCanonicalRepoDir(requestedDir, deps) {
  const opts = { requireSubdir: true, workspaceRoot: deps.workspaceRoot, extraRoots: deps.worktreeRoot ? [deps.worktreeRoot] : undefined };
  const resolved = resolveProjectDir(requestedDir, opts);
  try {
    const rawTop = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], {
      cwd: resolved.windows, encoding: 'utf8', windowsHide: true, timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
    if (rawTop) return resolveProjectDir(process.platform === 'win32' ? rawTop.replaceAll('/', '\\') : rawTop, opts).windows;
  } catch { /* non-git paths stay resolved.windows; createWorktree rejects invalid repos */ }
  return resolved.windows;
}

function chooseUpgradeMember(db, item, projectDir) {
  const prompt = `${item.title} ${item.proposed_fix || ''}`;
  const bg = planDispatch(db, { role: 'implementer', requireLocalFiles: true, requireBackgroundAuto: true, prompt, projectDir });
  return bg.recommended?.member
    || planDispatch(db, { role: 'implementer', requireLocalFiles: true, requireBackgroundAuto: false, prompt, projectDir }).recommended?.member
    || 'codex';
}

function safeReleaseApproval(db, claimedApproval, approvalId) {
  if (!claimedApproval) return;
  try { releaseClaimedApprovalTx(db, { approvalId }); } catch { /* ignore release failure */ }
}

function commitUpgradeItemTx(db, { claimedApproval, approvalId, itemId, wtTaskId, linkedTaskId = null, markInProgress = true, beforeMetric, now }) {
  runInTx(db, () => {
    if (claimedApproval) finalizeApprovalExecutionTx(db, { approvalId });
    const sets = ['before_metric_json = COALESCE(before_metric_json, ?)', 'updated_at = ?'];
    const params = [JSON.stringify(beforeMetric), now];
    if (markInProgress) {
      sets.unshift("status = 'in_progress'", 'linked_worktree_id = ?');
      params.unshift(wtTaskId);
      if (linkedTaskId) { sets.splice(2, 0, 'linked_task_id = ?'); params.splice(1, 0, linkedTaskId); }
    } else {
      sets.unshift('linked_worktree_id = COALESCE(linked_worktree_id, ?)');
      params.unshift(wtTaskId);
    }
    db.prepare(`UPDATE improvement_items SET ${sets.join(', ')} WHERE item_id = ?`).run(...params, itemId);
  });
}

export async function dispatchUpgradeTask(db, { itemId, projectDir = null, member = null, waitSec = 0, approvalId = null } = {}, deps = {}) {
  const item = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(String(itemId || ''));
  if (!item) throw new Error(`Improvement item not found: ${itemId}`);

  const canonicalProjectDir = resolveCanonicalRepoDir(projectDir || loadPolicy().allowedWorkspaceRoot || WORKSPACE_ROOT, deps);
  const beforeMetric = { health_score: diagnoseSystem(db).health_score, occurrences: item.occurrences, captured_at: nowIso() };
  const short = String(item.item_id).replace(/^imp_/, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18);
  const wtTaskId = `wt_ev_${short}`;
  const chosenMember = member || chooseUpgradeMember(db, item, canonicalProjectDir);

  const upgradeGate = evaluateExecutionGates(db, {
    actionType: 'upgrade_dispatch', member: chosenMember, role: 'implementer',
    projectDir: canonicalProjectDir, title: item.title, prompt: item.proposed_fix || item.title, approvalId,
  });
  if (upgradeGate.decision === 'deny') {
    throw makeError(upgradeGate.code || 'EXECUTION_BRAKE_DENIED', `EXECUTION_BRAKE_DENIED: ${upgradeGate.reason}`, { gate: upgradeGate });
  }
  if (upgradeGate.decision === 'require_approval') {
    const approval = createApprovalRequest(db, {
      actionType: 'upgrade_dispatch', riskLevel: upgradeGate.matched_brake?.risk_level || 'high', actor: 'collab-hub',
      member: chosenMember, projectDir: canonicalProjectDir,
      summary: `Dispatch self-upgrade ${item.item_id}: ${String(item.title).slice(0, 140)}`,
      payloadSha256: upgradeGate.payload_sha256,
      payloadPreview: { item_id: item.item_id, member: chosenMember, project_dir: canonicalProjectDir, title: item.title },
      resumePayload: { itemId: item.item_id, projectDir: canonicalProjectDir, member: chosenMember, waitSec },
      matchedBrakeId: upgradeGate.matched_brake?.brake_id || null,
    });
    throw makeError('APPROVAL_REQUIRED', `APPROVAL_REQUIRED: ${upgradeGate.reason} (approval_id=${approval.approval_id})`, { approval, gate: upgradeGate });
  }

  let claimedApproval = false;
  if (upgradeGate.consume_approval && approvalId) {
    runInTx(db, () => claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'upgrade_dispatch', expectedPayloadSha256: upgradeGate.payload_sha256 }));
    claimedApproval = true;
  }

  let wt;
  try {
    wt = createWorktree(db, { repoDir: canonicalProjectDir, taskId: wtTaskId, member: chosenMember, worktreeRoot: deps.worktreeRoot, workspaceRoot: deps.workspaceRoot });
  } catch (err) {
    safeReleaseApproval(db, claimedApproval, approvalId);
    throw err;
  }

  const upgradePrompt = [
    `[CollabHub Self-Upgrade Task | item=${item.item_id}]`,
    `Work strictly inside isolated Git worktree: ${wt.worktree_path} (branch: ${wt.branch_name}).`,
    `Shortcoming / Error: ${item.title}`,
    item.evidence_summary ? `Evidence: ${item.evidence_summary}` : '',
    item.root_cause ? `Root Cause: ${item.root_cause}` : '',
    item.proposed_fix ? `Proposed Fix: ${item.proposed_fix}` : '',
    'Requirements:',
    '1. Implement a clean, minimal, zero-npm-dependency fix or upgrade.',
    '2. Add or update automated node:test tests covering this case and run them to verify.',
    '3. Commit your changes cleanly on this worktree branch and report exact test results.',
  ].filter(Boolean).join('\n');

  const planAll = planDispatch(db, { role: 'implementer', requireLocalFiles: true, requireBackgroundAuto: true });
  const bgCapable = planAll.candidates.some((c) => c.member === chosenMember) || ['dsh', 'claude'].includes(chosenMember);
  const now = nowIso();
  const reloadItem = () => parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(item.item_id));

  if (bgCapable) {
    let task;
    try {
      task = await dispatchBackgroundTask(db, {
        taskId: `ch_ev_${short}`, member: chosenMember, role: 'implementer', projectDir: wt.repo_dir,
        worktreePath: wt.worktree_path, branchName: wt.branch_name, title: `[Self-Upgrade] ${item.title.slice(0, 60)}`,
        prompt: upgradePrompt, upgradeItemId: item.item_id, upgradeWorktreeId: wt.task_id, asyncRun: true, waitSec,
      }, deps);
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') commitUpgradeItemTx(db, { claimedApproval, approvalId, itemId: item.item_id, wtTaskId: wt.task_id, markInProgress: false, beforeMetric, now });
      else safeReleaseApproval(db, claimedApproval, approvalId);
      throw err;
    }
    commitUpgradeItemTx(db, { claimedApproval, approvalId, itemId: item.item_id, wtTaskId: wt.task_id, linkedTaskId: task.task_id, markInProgress: true, beforeMetric, now });
    tryLogProjectRoom(db, wt.repo_dir, { actor: chosenMember, kind: 'evolve', message: `Dispatched self-upgrade ${item.item_id} in worktree ${wt.task_id}` });
    return { mode: 'background_dispatched', item: reloadItem(), worktree: wt, task };
  }

  try {
    commitUpgradeItemTx(db, { claimedApproval, approvalId, itemId: item.item_id, wtTaskId: wt.task_id, markInProgress: true, beforeMetric, now });
  } catch (err) {
    safeReleaseApproval(db, claimedApproval, approvalId);
    throw err;
  }
  return {
    mode: 'desktop_packet', item: reloadItem(), worktree: wt,
    desktop_upgrade_packet: {
      member: chosenMember, worktree_path: wt.worktree_path, branch_name: wt.branch_name, suggested_prompt: upgradePrompt,
      record_handoff_template: { task_id: `ch_ev_${short}`, member: chosenMember, role: 'implementer', project_dir: wt.repo_dir, worktree_path: wt.worktree_path, branch_name: wt.branch_name },
    },
  };
}

export async function verifyUpgradeTask(db, { itemId, preset = 'auto', enqueue = true, timeoutSec = 90 } = {}) {
  const item = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(String(itemId || ''));
  if (!item) throw new Error(`Improvement item not found: ${itemId}`);
  if (!item.linked_worktree_id) throw new Error(`Improvement item ${item.item_id} has no linked_worktree_id; call dispatch_upgrade first.`);

  const expectedWt = item.linked_worktree_id;
  const review = reviewWorktree(db, { taskId: expectedWt, maxDiffChars: 6000 });
  const verify = await verifyWorktree(db, { taskId: expectedWt, preset, timeoutSec });

  let mergeValidation = null;
  let nextStatus = verify.passed ? 'ready_to_merge' : 'in_progress';
  let staleRace = false;
  if (verify.passed && enqueue) {
    try {
      const queued = enqueueMergeQueue(db, { taskId: expectedWt, priority: 50, verifyPreset: preset, requireUpgradeItemId: item.item_id });
      if (queued?.skipped_stale_upgrade) staleRace = true;
      else {
        mergeValidation = validateMergeQueue(db).results.find((r) => r.task_id === expectedWt) || null;
        if (mergeValidation?.status === 'conflict') nextStatus = 'in_progress';
      }
    } catch (err) {
      mergeValidation = { status: 'error', summary: String(err.message || err) };
    }
  }

  const afterMetric = {
    health_score: diagnoseSystem(db).health_score, verify_passed: verify.passed,
    verify_duration_ms: verify.duration_ms, merge_status: mergeValidation?.status || null, verified_at: nowIso(),
  };

  if (!staleRace) {
    const upd = db.prepare(`
      UPDATE improvement_items SET status = ?, after_metric_json = ?, updated_at = ?
      WHERE item_id = ? AND linked_worktree_id = ? AND status NOT IN ('applied', 'dismissed')
    `).run(nextStatus, JSON.stringify(afterMetric), nowIso(), item.item_id, expectedWt);
    if (upd.changes > 0) {
      logEvent(db, {
        eventType: verify.passed ? 'evolve.verified' : 'evolve.verify_failed', actor: 'collab-hub',
        payload: { item_id: item.item_id, worktree_id: expectedWt, passed: verify.passed, status: nextStatus },
      });
    }
  }

  return {
    item: parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(item.item_id)),
    review: { commits: review.commits, dirty: review.dirty, head_sha: review.reviewed_head_sha },
    verify, merge_validation: mergeValidation,
  };
}
