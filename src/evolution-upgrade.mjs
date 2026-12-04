import { parseImprovementRow } from './evolution-read-model.mjs';
import { execFileSync } from 'node:child_process';
import { claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx } from './approval-gates.mjs';
import { WORKSPACE_ROOT, loadPolicy, resolveProjectDir } from './config.mjs';
import { logEvent } from './db.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { enqueueMergeQueue, validateMergeQueue } from './merge-queue.mjs';
import { planDispatch } from './prober.mjs';
import { diagnoseSystem } from './self-improve.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { createWorktree, reviewWorktree, verifyWorktree } from './worktree.mjs';

/**
 * Dispatch a concrete self-upgrade task for an `improvement_items` entry inside an isolated
 * Git worktree (`wt_ev_<short>`), selecting the highest-scoring local-filesystem implementer.
 */
export async function dispatchUpgradeTask(db, {
  itemId,
  projectDir = null,
  member = null,
  waitSec = 0,
  approvalId = null,
} = {}, deps = {}) {
  const item = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(String(itemId || ''));
  if (!item) throw new Error(`Improvement item not found: ${itemId}`);

  const requestedDir = projectDir || loadPolicy().allowedWorkspaceRoot || WORKSPACE_ROOT;
  const resolvedInput = resolveProjectDir(requestedDir, {
    requireSubdir: true,
    workspaceRoot: deps.workspaceRoot,
    extraRoots: deps.worktreeRoot ? [deps.worktreeRoot] : undefined,
  });
  let canonicalProjectDir = resolvedInput.windows;
  try {
    const rawTop = execFileSync('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], {
      cwd: resolvedInput.windows,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
    if (rawTop) {
      const topLevel = process.platform === 'win32' ? rawTop.replaceAll('/', '\\') : rawTop;
      canonicalProjectDir = resolveProjectDir(topLevel, {
        requireSubdir: true,
        workspaceRoot: deps.workspaceRoot,
        extraRoots: deps.worktreeRoot ? [deps.worktreeRoot] : undefined,
      }).windows;
    }
  } catch {
    // Non-git paths keep resolvedInput.windows for gate evaluation; createWorktree rejects invalid repos.
  }

  const beforeHealth = diagnoseSystem(db);
  const beforeMetric = {
    health_score: beforeHealth.health_score,
    occurrences: item.occurrences,
    captured_at: new Date().toISOString(),
  };

  const short = String(item.item_id).replace(/^imp_/, '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 18);
  const wtTaskId = `wt_ev_${short}`;

  let chosenMember = member || null;
  if (!chosenMember) {
    const plan = planDispatch(db, {
      role: 'implementer',
      requireLocalFiles: true,
      requireBackgroundAuto: true,
      prompt: `${item.title} ${item.proposed_fix || ''}`,
      projectDir: canonicalProjectDir,
    });
    chosenMember = plan.recommended?.member || null;
    if (!chosenMember) {
      const anyPlan = planDispatch(db, {
        role: 'implementer',
        requireLocalFiles: true,
        requireBackgroundAuto: false,
        prompt: `${item.title} ${item.proposed_fix || ''}`,
        projectDir: canonicalProjectDir,
      });
      chosenMember = anyPlan.recommended?.member || 'codex';
    }
  }

  const upgradeGate = evaluateExecutionGates(db, {
    actionType: 'upgrade_dispatch',
    member: chosenMember,
    role: 'implementer',
    projectDir: canonicalProjectDir,
    title: item.title,
    prompt: item.proposed_fix || item.title,
    approvalId,
  });
  if (upgradeGate.decision === 'deny') {
    throw Object.assign(
      new Error(`EXECUTION_BRAKE_DENIED: ${upgradeGate.reason}`),
      { code: upgradeGate.code || 'EXECUTION_BRAKE_DENIED', gate: upgradeGate },
    );
  }
  if (upgradeGate.decision === 'require_approval') {
    const approval = createApprovalRequest(db, {
      actionType: 'upgrade_dispatch',
      riskLevel: upgradeGate.matched_brake?.risk_level || 'high',
      actor: 'collab-hub',
      member: chosenMember,
      projectDir: canonicalProjectDir,
      summary: `Dispatch self-upgrade ${item.item_id}: ${String(item.title).slice(0, 140)}`,
      payloadSha256: upgradeGate.payload_sha256,
      payloadPreview: {
        item_id: item.item_id,
        member: chosenMember,
        project_dir: canonicalProjectDir,
        title: item.title,
      },
      resumePayload: {
        itemId: item.item_id,
        projectDir: canonicalProjectDir,
        member: chosenMember,
        waitSec,
      },
      matchedBrakeId: upgradeGate.matched_brake?.brake_id || null,
    });
    throw Object.assign(
      new Error(`APPROVAL_REQUIRED: ${upgradeGate.reason} (approval_id=${approval.approval_id})`),
      { code: 'APPROVAL_REQUIRED', approval, gate: upgradeGate },
    );
  }

  let claimedApproval = false;
  if (upgradeGate.consume_approval && approvalId) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      claimApprovalForExecutionTx(db, {
        approvalId,
        expectedActionType: 'upgrade_dispatch',
        expectedPayloadSha256: upgradeGate.payload_sha256,
      });
      db.exec('COMMIT;');
      claimedApproval = true;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  let wt;
  try {
    wt = createWorktree(db, {
      repoDir: canonicalProjectDir,
      taskId: wtTaskId,
      member: chosenMember,
      worktreeRoot: deps.worktreeRoot,
      workspaceRoot: deps.workspaceRoot,
    });
  } catch (err) {
    if (claimedApproval) {
      try { releaseClaimedApprovalTx(db, { approvalId }); } catch {}
    }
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

  const now = new Date().toISOString();
  if (bgCapable) {
    let task;
    try {
      task = await dispatchBackgroundTask(db, {
        taskId: `ch_ev_${short}`,
        member: chosenMember,
        role: 'implementer',
        projectDir: wt.repo_dir,
        worktreePath: wt.worktree_path,
        branchName: wt.branch_name,
        title: `[Self-Upgrade] ${item.title.slice(0, 60)}`,
        prompt: upgradePrompt,
        upgradeItemId: item.item_id,
        upgradeWorktreeId: wt.task_id,
        asyncRun: true,
        waitSec,
      }, deps);
    } catch (err) {
      if (err?.code === 'APPROVAL_REQUIRED') {
        db.exec('BEGIN IMMEDIATE;');
        try {
          if (claimedApproval) {
            finalizeApprovalExecutionTx(db, { approvalId });
          }
          db.prepare(`
            UPDATE improvement_items
            SET linked_worktree_id = COALESCE(linked_worktree_id, ?),
                before_metric_json = COALESCE(before_metric_json, ?),
                updated_at = ?
            WHERE item_id = ?
          `).run(wt.task_id, JSON.stringify(beforeMetric), now, item.item_id);
          db.exec('COMMIT;');
        } catch (txErr) {
          try { db.exec('ROLLBACK;'); } catch {}
          throw txErr;
        }
        throw err;
      }
      if (claimedApproval) {
        try { releaseClaimedApprovalTx(db, { approvalId }); } catch {}
      }
      throw err;
    }

    db.exec('BEGIN IMMEDIATE;');
    try {
      if (claimedApproval) {
        finalizeApprovalExecutionTx(db, { approvalId });
      }
      db.prepare(`
        UPDATE improvement_items
        SET status = 'in_progress', linked_worktree_id = ?, linked_task_id = ?, before_metric_json = COALESCE(before_metric_json, ?), updated_at = ?
        WHERE item_id = ?
      `).run(wt.task_id, task.task_id, JSON.stringify(beforeMetric), now, item.item_id);
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }

    tryLogProjectRoom(db, wt.repo_dir, {
      actor: chosenMember,
      kind: 'evolve',
      message: `Dispatched self-upgrade ${item.item_id} in worktree ${wt.task_id}`,
    });

    return {
      mode: 'background_dispatched',
      item: parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(item.item_id)),
      worktree: wt,
      task,
    };
  }

  db.exec('BEGIN IMMEDIATE;');
  try {
    if (claimedApproval) {
      finalizeApprovalExecutionTx(db, { approvalId });
    }
    db.prepare(`
      UPDATE improvement_items
      SET status = 'in_progress', linked_worktree_id = ?, before_metric_json = COALESCE(before_metric_json, ?), updated_at = ?
      WHERE item_id = ?
    `).run(wt.task_id, JSON.stringify(beforeMetric), now, item.item_id);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    if (claimedApproval) {
      try { releaseClaimedApprovalTx(db, { approvalId }); } catch {}
    }
    throw err;
  }

  return {
    mode: 'desktop_packet',
    item: parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(item.item_id)),
    worktree: wt,
    desktop_upgrade_packet: {
      member: chosenMember,
      worktree_path: wt.worktree_path,
      branch_name: wt.branch_name,
      suggested_prompt: upgradePrompt,
      record_handoff_template: {
        task_id: `ch_ev_${short}`,
        member: chosenMember,
        role: 'implementer',
        project_dir: wt.repo_dir,
        worktree_path: wt.worktree_path,
        branch_name: wt.branch_name,
      },
    },
  };
}

/**
 * Verify a self-upgrade worktree (`reviewWorktree` + `verifyWorktree`), optionally enqueue
 * & speculatively validate it in `merge_queue`, and record `after_metric_json`.
 */
export async function verifyUpgradeTask(db, {
  itemId,
  preset = 'auto',
  enqueue = true,
  timeoutSec = 90,
} = {}) {
  const item = db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(String(itemId || ''));
  if (!item) throw new Error(`Improvement item not found: ${itemId}`);
  if (!item.linked_worktree_id) {
    throw new Error(`Improvement item ${item.item_id} has no linked_worktree_id; call dispatch_upgrade first.`);
  }

  const expectedWt = item.linked_worktree_id;
  const review = reviewWorktree(db, { taskId: expectedWt, maxDiffChars: 6000 });
  const verify = await verifyWorktree(db, { taskId: expectedWt, preset, timeoutSec });

  let mergeValidation = null;
  let nextStatus = verify.passed ? 'ready_to_merge' : 'in_progress';
  let staleRace = false;
  if (verify.passed && enqueue) {
    try {
      const queued = enqueueMergeQueue(db, {
        taskId: expectedWt,
        priority: 50,
        verifyPreset: preset,
        requireUpgradeItemId: item.item_id,
      });
      if (queued?.skipped_stale_upgrade) {
        staleRace = true;
      } else {
        const val = validateMergeQueue(db);
        mergeValidation = val.results.find((r) => r.task_id === expectedWt) || null;
        if (mergeValidation && mergeValidation.status === 'conflict') {
          nextStatus = 'in_progress';
        }
      }
    } catch (err) {
      mergeValidation = { status: 'error', summary: String(err.message || err) };
    }
  }

  const afterHealth = diagnoseSystem(db);
  const afterMetric = {
    health_score: afterHealth.health_score,
    verify_passed: verify.passed,
    verify_duration_ms: verify.duration_ms,
    merge_status: mergeValidation?.status || null,
    verified_at: new Date().toISOString(),
  };

  if (!staleRace) {
    const upd = db.prepare(`
      UPDATE improvement_items
      SET status = ?, after_metric_json = ?, updated_at = ?
      WHERE item_id = ? AND linked_worktree_id = ? AND status NOT IN ('applied', 'dismissed')
    `).run(nextStatus, JSON.stringify(afterMetric), new Date().toISOString(), item.item_id, expectedWt);

    if (upd.changes > 0) {
      logEvent(db, {
        eventType: verify.passed ? 'evolve.verified' : 'evolve.verify_failed',
        actor: 'collab-hub',
        payload: { item_id: item.item_id, worktree_id: expectedWt, passed: verify.passed, status: nextStatus },
      });
    }
  }

  return {
    item: parseImprovementRow(db.prepare('SELECT * FROM improvement_items WHERE item_id = ?').get(item.item_id)),
    review: { commits: review.commits, dirty: review.dirty, head_sha: review.reviewed_head_sha },
    verify,
    merge_validation: mergeValidation,
  };
}
