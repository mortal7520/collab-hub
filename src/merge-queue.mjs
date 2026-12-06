import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { assertValidGitRef, assertValidTaskId } from './config.mjs';
import { isProcessAlive, logEvent } from './db.mjs';
import { dispatchBackgroundTask } from './executors.mjs';
import { callCapabilitySync, resolveEffectiveSlotProvider } from './kernel/index.mjs';
import { clampInt, makeError, normPosix, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { tryLogProjectRoom } from './workspace-room.mjs';
import { mergeWorktree, reviewWorktree } from './worktree.mjs';

const VALID_SIDES = new Set(['new', 'old', 'file']);
const VALID_COMMENT_STATUSES = new Set(['open', 'sent', 'resolved']);
const SPECULATIVE_MERGE_CACHE = new Map();

function runGit(cwd, args, { timeout = 30000 } = {}) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function resolveMergeDriverSlot() {
  const slot = resolveEffectiveSlotProvider('merge_driver');
  if (slot.provider === 'noop') return { noop: true, slot };
  if (slot.provider !== 'builtin-ast' && slot.provider !== 'git-diff3') {
    throw makeError('MERGE_DRIVER_UNSUPPORTED', `MERGE_DRIVER_UNSUPPORTED: merge_driver provider "${slot.provider}" is not supported on this host`, { slot });
  }
  return { noop: false, slot };
}

function getActiveWorktree(db, taskId, { detailMissing = false } = {}) {
  const wt = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(taskId);
  if (!wt) throw new Error(`Worktree not found for task_id=${taskId}`);
  if (wt.state !== 'active') throw new Error(detailMissing ? `Worktree ${taskId} is state=${wt.state}, expected active` : `Worktree ${taskId} is not active on disk`);
  if (!fs.existsSync(wt.worktree_path)) throw new Error(detailMissing ? `Worktree directory missing: ${wt.worktree_path}` : `Worktree ${taskId} is not active on disk`);
  return wt;
}

const casValidatingUpdate = (db, status, summary, now, taskId, expectedUpdatedAt) =>
  db.prepare("UPDATE merge_queue SET status = ?, check_summary = ?, updated_at = ? WHERE task_id = ? AND status = 'validating' AND updated_at = ?")
    .run(status, summary, now, taskId, expectedUpdatedAt);

export function listWorktreeComments(db, taskId = null) {
  return taskId
    ? db.prepare('SELECT * FROM worktree_comments WHERE task_id = ? ORDER BY id ASC').all(assertValidTaskId(taskId, 'task_id'))
    : db.prepare('SELECT * FROM worktree_comments ORDER BY updated_at DESC, id DESC LIMIT 100').all();
}

export function addWorktreeComment(db, { taskId, filePath, lineNo = null, side = 'new', author = 'reviewer', body }) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  if (!db.prepare('SELECT 1 FROM worktrees WHERE task_id = ?').get(safeTask)) throw new Error(`Worktree not found for task_id=${safeTask}`);
  const safeFile = normPosix(String(filePath || '').trim()).slice(0, 260);
  if (!safeFile || safeFile.includes('..') || safeFile.includes('\0')) throw new Error('Invalid file_path for diff comment');
  const safeBody = String(body || '').trim().slice(0, 2000);
  if (!safeBody) throw new Error('Comment body is required');
  const safeSide = VALID_SIDES.has(String(side || 'new')) ? String(side) : 'new';
  const safeLine = (lineNo === null || lineNo === undefined || lineNo === '') ? null : clampInt(lineNo || 1, 1, 200000, 1);
  const safeAuthor = String(author || 'reviewer').trim().slice(0, 48) || 'reviewer';
  const now = nowIso();

  const res = db.prepare("INSERT INTO worktree_comments (task_id, file_path, line_no, side, author, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)")
    .run(safeTask, safeFile, safeLine, safeSide, safeAuthor, safeBody, now, now);
  const comment = db.prepare('SELECT * FROM worktree_comments WHERE id = ?').get(Number(res.lastInsertRowid));
  logEvent(db, { taskId: safeTask, eventType: 'worktree.comment_added', actor: safeAuthor, payload: { comment_id: comment.id, file_path: safeFile, line_no: safeLine } });
  return comment;
}

export function resolveWorktreeComment(db, { commentId, status = 'resolved' }) {
  const id = Number(commentId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid comment_id');
  const res = db.prepare('UPDATE worktree_comments SET status = ?, updated_at = ? WHERE id = ?').run(VALID_COMMENT_STATUSES.has(status) ? status : 'resolved', nowIso(), id);
  if (!res.changes) throw new Error(`Worktree comment not found: ${id}`);
  return db.prepare('SELECT * FROM worktree_comments WHERE id = ?').get(id);
}

export async function dispatchWorktreeRework(db, { taskId, member = null, extraNote = '', asyncRun = true }, dispatchDeps = {}) {
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const wt = getActiveWorktree(db, safeTask);
  const openComments = db.prepare("SELECT * FROM worktree_comments WHERE task_id = ? AND status = 'open' ORDER BY file_path ASC, line_no ASC, id ASC").all(safeTask);
  if (!openComments.length) throw new Error(`No open inline diff comments on worktree ${safeTask}`);

  const bullets = openComments.map((c, i) => `${i + 1}. \`${c.line_no ? `${c.file_path}:${c.line_no} (${c.side})` : c.file_path}\` — ${c.body}`).join('\n');
  const prompt = [
    `Address the following inline code-review comments inside worktree branch \`${wt.branch_name}\`:`, '', bullets,
    extraNote ? `\nAdditional reviewer guidance: ${String(extraNote).trim()}` : '', '',
    'Apply minimal, clean fixes directly in this worktree, run tests to verify, and summarize every addressed comment by file and line.',
  ].join('\n');

  const reworkTask = await dispatchBackgroundTask(db, {
    parentTaskId: safeTask, member: member || wt.member || 'auto', role: 'implementer', projectDir: wt.worktree_path,
    title: `Rework ${safeTask} (${openComments.length} diff comments)`, prompt,
    worktreePath: wt.worktree_path, branchName: wt.branch_name, autoFallback: true, asyncRun, waitSec: 0,
  }, dispatchDeps);

  const now = nowIso(), stmt = db.prepare("UPDATE worktree_comments SET status = 'sent', rework_task_id = ?, updated_at = ? WHERE id = ?");
  for (const c of openComments) stmt.run(reworkTask.task_id, now, c.id);
  logEvent(db, { taskId: safeTask, eventType: 'worktree.rework_dispatched', actor: 'collab-hub', payload: { rework_task_id: reworkTask.task_id, member: reworkTask.member, comments_count: openComments.length } });
  return { worktree_task_id: safeTask, rework_task: reworkTask, comments_sent: openComments.length };
}

function parseQueueRow(r) {
  if (!r) return null;
  const conflicts = safeJsonParse(r.conflict_files_json || '[]', []);
  return {
    id: r.id, task_id: r.task_id, repo_dir: r.repo_dir, branch_name: r.branch_name, head_sha: r.head_sha,
    base_ref: r.base_ref, priority: r.priority, status: r.status, verify_preset: r.verify_preset,
    check_summary: r.check_summary || null, conflict_files: Array.isArray(conflicts) ? conflicts : [],
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function listMergeQueue(db) {
  return db.prepare(`
    SELECT mq.*, wt.member, wt.verify_status, wt.reviewed_head_sha, wt.state AS worktree_state
    FROM merge_queue mq LEFT JOIN worktrees wt ON wt.task_id = mq.task_id
    ORDER BY CASE mq.status WHEN 'validating' THEN 0 WHEN 'ready' THEN 1 WHEN 'queued' THEN 2 WHEN 'conflict' THEN 3 WHEN 'failed' THEN 4 ELSE 5 END, mq.priority ASC, mq.id ASC
  `).all().map((r) => ({
    ...parseQueueRow(r), member: r.member || 'unknown', verify_status: r.verify_status || null,
    reviewed_head_sha: r.reviewed_head_sha || null, worktree_state: r.worktree_state || null,
  }));
}

function recoverDeadMergeClaims(db) {
  const inFlight = db.prepare("SELECT * FROM merge_queue WHERE status = 'validating'").all();
  let recovered = 0;
  const now = nowIso();
  for (const item of inFlight) {
    const m = /#(\d+)-/.exec(String(item.updated_at || '')), pid = m ? Number(m[1]) : 0;
    const ageMs = Date.now() - Date.parse(m ? String(item.updated_at).slice(0, m.index) : String(item.updated_at || ''));
    if (!((pid > 0 && pid !== process.pid && !isProcessAlive(pid)) || (Number.isFinite(ageMs) && ageMs > 15 * 60000))) continue;
    let landed = false;
    try {
      if (item.repo_dir && fs.existsSync(item.repo_dir) && item.head_sha && item.base_ref) {
        runGit(item.repo_dir, ['merge-base', '--is-ancestor', item.head_sha, assertValidGitRef(item.base_ref)]);
        landed = true;
      }
    } catch { /* not ancestor */ }
    const summary = landed ? `Recovered landed merge into ${item.base_ref} after prior processor exit` : 'Requeued after prior validating processor exited without landing';
    if (casValidatingUpdate(db, landed ? 'merged' : 'queued', summary, now, item.task_id, item.updated_at).changes) recovered += 1;
  }
  return recovered;
}

export function enqueueMergeQueue(db, { taskId, priority = 100, verifyPreset = 'auto', requireUpgradeItemId = null }) {
  recoverDeadMergeClaims(db);
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const wt = getActiveWorktree(db, safeTask, { detailMissing: true });
  const assertNotValidating = (msg) => {
    if (db.prepare('SELECT status FROM merge_queue WHERE task_id = ?').get(safeTask)?.status === 'validating') throw new Error(msg);
  };
  assertNotValidating(`MERGE_IN_FLIGHT: cannot re-enqueue task "${safeTask}" while merge is actively validating.`);
  if (runGit(wt.worktree_path, ['status', '--porcelain'])) throw new Error(`Worktree ${safeTask} has uncommitted changes; commit them before enqueuing.`);
  const headSha = runGit(wt.worktree_path, ['rev-parse', 'HEAD']), prio = clampInt(priority || 100, 1, 999, 100), now = nowIso();

  const txOut = runInTx(db, () => {
    if (requireUpgradeItemId) {
      const imp = db.prepare('SELECT status, linked_worktree_id FROM improvement_items WHERE item_id = ?').get(String(requireUpgradeItemId));
      if (!imp || imp.linked_worktree_id !== safeTask || ['applied', 'dismissed'].includes(imp.status)) return { skipped_stale_upgrade: true, task_id: safeTask };
    }
    assertNotValidating(`MERGE_IN_FLIGHT: cannot re-enqueue task "${safeTask}" while merge is actively validating.`);
    db.prepare(`
      INSERT INTO merge_queue (task_id, repo_dir, branch_name, head_sha, base_ref, priority, status, verify_preset, check_summary, conflict_files_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, NULL, '[]', ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET head_sha = excluded.head_sha, priority = excluded.priority, status = 'queued',
        verify_preset = excluded.verify_preset, check_summary = NULL, conflict_files_json = '[]', updated_at = excluded.updated_at
      WHERE merge_queue.status != 'validating'
    `).run(safeTask, wt.repo_dir, wt.branch_name, headSha, wt.base_ref, prio, String(verifyPreset || 'auto'), now, now);
    assertNotValidating(`MERGE_IN_FLIGHT: task "${safeTask}" entered validating state concurrently.`);
    return null;
  });
  if (txOut) return txOut;

  logEvent(db, { taskId: safeTask, eventType: 'merge_queue.enqueued', actor: wt.member, payload: { branch: wt.branch_name, head_sha: headSha.slice(0, 12), priority: prio } });
  return listMergeQueue(db).find((q) => q.task_id === safeTask);
}

export function removeMergeQueueItem(db, { taskId }) {
  recoverDeadMergeClaims(db);
  const safeTask = assertValidTaskId(taskId, 'task_id');
  const cur = db.prepare('SELECT status FROM merge_queue WHERE task_id = ?').get(safeTask);
  if (!cur) throw new Error(`Task not in merge queue: ${safeTask}`);
  if (cur.status === 'validating') throw new Error(`MERGE_IN_FLIGHT: cannot remove task "${safeTask}" while merge is actively validating.`);
  if (!db.prepare("DELETE FROM merge_queue WHERE task_id = ? AND status != 'validating'").run(safeTask).changes) {
    throw new Error(`MERGE_IN_FLIGHT: task "${safeTask}" could not be removed because merge is in flight.`);
  }
  logEvent(db, { taskId: safeTask, eventType: 'merge_queue.removed', actor: 'collab-hub', payload: {} });
  return { removed: true, task_id: safeTask };
}

export function speculativeMergeTree(repoDir, baseCommit, headSha) {
  const { noop, slot } = resolveMergeDriverSlot();
  if (noop) return { clean: false, skipped: true, provider: 'noop', tree_oid: null, conflict_files: [], error: 'MERGE_DRIVER_NOOP: merge_driver capability slot is swapped to "noop"' };
  const cacheKey = `${repoDir}::${baseCommit}::${headSha}::${slot.provider}`;
  const memo = SPECULATIVE_MERGE_CACHE.get(cacheKey);
  if (memo) return { ...memo, conflict_files: [...memo.conflict_files] };
  const storeMemo = (res) => {
    if (!res.error) {
      if (SPECULATIVE_MERGE_CACHE.size >= 256) SPECULATIVE_MERGE_CACHE.delete(SPECULATIVE_MERGE_CACHE.keys().next().value);
      SPECULATIVE_MERGE_CACHE.set(cacheKey, { ...res, conflict_files: [...res.conflict_files] });
    }
    return res;
  };
  try {
    const treeOid = runGit(repoDir, ['merge-tree', '--write-tree', '--name-only', baseCommit, headSha]).split(/\r?\n/)[0]?.trim() || null;
    return storeMemo({ clean: true, tree_oid: treeOid, conflict_files: [], error: null });
  } catch (err) {
    if (err.status !== 1) return { clean: false, tree_oid: null, conflict_files: [], error: String(err.code || err.message || err).slice(0, 140) };
    const lines = String(err.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const conflicts = lines.filter((l) => l.startsWith('CONFLICT')).map((l) => /in\s+(.+)$/.exec(l)?.[1]?.trim()).filter(Boolean);
    if (!conflicts.length && lines.length > 1) {
      for (const l of lines.slice(1)) if (!/^[0-9a-f]{40}$/i.test(l) && !l.startsWith('Auto-merging')) conflicts.push(l);
    }
    return storeMemo({ clean: false, tree_oid: null, conflict_files: [...new Set(conflicts)].slice(0, 20), error: null });
  }
}

export function validateMergeQueue(db) {
  recoverDeadMergeClaims(db);
  const now = nowIso();
  if (resolveMergeDriverSlot().noop) return { validated_at: now, skipped: true, provider: 'noop', reason: 'merge_driver capability slot is swapped to noop', results: [], queue: listMergeQueue(db) };

  const byRepoBase = new Map();
  for (const item of listMergeQueue(db).filter((q) => ['queued', 'ready', 'conflict', 'failed'].includes(q.status))) {
    const key = `${item.repo_dir}::${item.base_ref}`;
    if (!byRepoBase.has(key)) byRepoBase.set(key, []);
    byRepoBase.get(key).push(item);
  }

  const results = [];
  const casUpdate = (item, { headSha = null, status, summary, conflictFiles = [] }) => {
    const upd = headSha !== null
      ? db.prepare('UPDATE merge_queue SET head_sha = ?, status = ?, check_summary = ?, conflict_files_json = ?, updated_at = ? WHERE task_id = ? AND status = ? AND updated_at = ?')
        .run(headSha, status, summary, JSON.stringify(conflictFiles), now, item.task_id, item.status, item.updated_at)
      : db.prepare('UPDATE merge_queue SET status = ?, check_summary = ?, updated_at = ? WHERE task_id = ? AND status = ? AND updated_at = ?')
        .run(status, summary, now, item.task_id, item.status, item.updated_at);
    if (upd.changes) results.push({ task_id: item.task_id, status, summary, conflict_files: conflictFiles });
    return Boolean(upd.changes);
  };

  for (const group of byRepoBase.values()) {
    const { repo_dir: repoDir, base_ref: baseRef } = group[0];
    let rollingBase;
    try { rollingBase = runGit(repoDir, ['rev-parse', `${assertValidGitRef(baseRef)}^{commit}`]); }
    catch (err) {
      const summary = `Base ref ${baseRef} unreachable: ${String(err.message || err).slice(0, 120)}`;
      for (const item of group) casUpdate(item, { status: 'failed', summary });
      continue;
    }

    let priorCount = 0;
    for (const item of group) {
      const wt = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(item.task_id);
      if (!wt || wt.state !== 'active' || !fs.existsSync(wt.worktree_path)) { casUpdate(item, { status: 'failed', summary: 'Worktree no longer active on disk' }); continue; }
      const currentHead = runGit(wt.worktree_path, ['rev-parse', 'HEAD']);
      const check = speculativeMergeTree(repoDir, rollingBase, currentHead);
      if (check.error) {
        casUpdate(item, { headSha: currentHead, status: 'failed', summary: `Speculative merge-tree error: ${check.error}` });
      } else if (check.clean && check.tree_oid) {
        const summary = priorCount === 0 ? `Clean speculative merge onto ${baseRef} (HEAD ${currentHead.slice(0, 10)})` : `Clean cumulative merge after ${priorCount} preceding queued branch(es) (HEAD ${currentHead.slice(0, 10)})`;
        if (casUpdate(item, { headSha: currentHead, status: 'ready', summary })) {
          try { rollingBase = runGit(repoDir, ['commit-tree', check.tree_oid, '-p', rollingBase, '-p', currentHead, '-m', `speculative queue check ${item.task_id}`]); } catch { /* keep rolling base */ }
          priorCount += 1;
        }
      } else {
        const summary = priorCount === 0 ? `Conflicts with ${baseRef}: ${check.conflict_files.join(', ') || 'merge conflict'}` : `Collides with preceding queued branch(es) on ${check.conflict_files.join(', ') || 'overlapping edits'}`;
        if (casUpdate(item, { headSha: currentHead, status: 'conflict', summary, conflictFiles: check.conflict_files })) {
          try {
            callCapabilitySync('self-evolution:record-item', {
              db, source: 'merge_conflict', category: 'merge_conflict', severity: 'medium', component: item.branch_name,
              title: `Merge queue conflict on ${item.task_id} (${check.conflict_files.slice(0, 3).join(', ') || 'overlap'})`,
              evidenceSummary: summary, proposedFix: 'Acquire non-overlapping room path claims before parallel worktree edits.',
            }, { fallback: null });
          } catch { /* ignore bridge error */ }
        }
      }
    }
  }

  logEvent(db, { eventType: 'merge_queue.validated', actor: 'collab-hub', payload: { total: results.length, ready: results.filter((r) => r.status === 'ready').length, conflicts: results.filter((r) => r.status === 'conflict').length } });
  return { validated_at: now, results, queue: listMergeQueue(db) };
}

export function processMergeQueue(db, { confirmed = false, requireVerified = false, cleanup = true, stopOnFailure = true, approvalIds = null } = {}) {
  const preflight = validateMergeQueue(db);
  if (preflight?.skipped === true) {
    return {
      mode: 'skipped', skipped: true, provider: preflight.provider || 'noop',
      reason: preflight.reason || 'merge_driver capability slot is swapped to noop',
      applied: false, preflight: [], merged: [], failed: [], queue: preflight.queue,
    };
  }
  if (confirmed !== true) return { mode: 'dry_run', applied: false, preflight: preflight.results, merged: [], failed: [], queue: preflight.queue };

  const merged = [], failed = [], now = nowIso();
  for (const item of preflight.queue.filter((q) => q.status === 'ready')) {
    const claimMarker = `${nowIso()}#${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const claimed = runInTx(db, () => {
      const blocking = db.prepare("SELECT task_id FROM merge_queue WHERE repo_dir = ? AND base_ref = ? AND (status = 'validating' OR (status IN ('queued', 'ready') AND (priority < ? OR (priority = ? AND id < ?)))) LIMIT 1")
        .get(item.repo_dir, item.base_ref, item.priority, item.priority, item.id);
      return !blocking && db.prepare("UPDATE merge_queue SET status = 'validating', updated_at = ? WHERE task_id = ? AND status = 'ready'").run(claimMarker, item.task_id).changes > 0;
    });
    if (!claimed) continue;

    try {
      const wt = db.prepare('SELECT * FROM worktrees WHERE task_id = ?').get(item.task_id);
      if (!wt || wt.state !== 'active' || !fs.existsSync(wt.worktree_path)) throw new Error(`Worktree ${item.task_id} is no longer active on disk`);
      const liveHead = runGit(wt.worktree_path, ['rev-parse', 'HEAD']);
      if (liveHead !== item.head_sha) throw new Error(`Worktree HEAD moved after speculative validation (${item.head_sha.slice(0, 10)} -> ${liveHead.slice(0, 10)}); re-run validate before merging.`);
      if (wt.reviewed_head_sha !== item.head_sha) {
        reviewWorktree(db, { taskId: item.task_id, maxDiffChars: 2000 });
        const afterRevHead = runGit(wt.worktree_path, ['rev-parse', 'HEAD']);
        if (afterRevHead !== item.head_sha) throw new Error(`Worktree HEAD changed during review (${item.head_sha.slice(0, 10)} -> ${afterRevHead.slice(0, 10)}).`);
      }
      const res = mergeWorktree(db, { taskId: item.task_id, confirmed: true, cleanup, requireVerified, approvalId: approvalIds?.[item.task_id] || null });
      casValidatingUpdate(db, 'merged', `Merged into ${item.base_ref} at ${now}`, now, item.task_id, claimMarker);
      merged.push({ task_id: item.task_id, branch_name: item.branch_name, result: res });
    } catch (err) {
      const msg = String(err.message || err).slice(0, 260);
      casValidatingUpdate(db, 'failed', msg, now, item.task_id, claimMarker);
      failed.push({ task_id: item.task_id, branch_name: item.branch_name, error: msg, code: err.code || null, approval: err.approval || null });
      if (stopOnFailure) break;
    }
  }

  logEvent(db, { eventType: 'merge_queue.processed', actor: 'collab-hub', payload: { merged: merged.length, failed: failed.length } });
  for (const m of merged) if (m?.result?.repo_dir) tryLogProjectRoom(db, m.result.repo_dir, { actor: 'collab-hub', kind: 'merge_queue', message: `Queue merged \`${m.task_id}\` (\`${m.branch_name}\`)` });
  return { mode: 'applied', applied: true, merged, failed, queue: listMergeQueue(db) };
}
