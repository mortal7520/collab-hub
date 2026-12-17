import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedJson, findOnPath, makeError, nowIso, resolveRuntimeConfig } from './config.mjs';
import { REMOTE_ACTIVE_SQL, kvGet, kvSetLossless, listAgents, runInTx } from './db.mjs';
import { correctionForCheck, prepareRevision } from './revision.mjs';
import { checkComposition } from './candidates.mjs';
import { runReceipt } from './run-request.mjs';
import { getSelfIdentityAsync, runProcess } from './proc.mjs';
import {
  advanceCiRound, assertTaskResumableLive, attachTaskWorktree, createTask, createTaskBatch,
  executeTask, getTask, inspectDeclaredFileSets, isCiCapReached, isDisjointBatchId, isSnapshotRetryEligible, NON_SHARED_REMOTE_DRIVERS,
  pauseUnappliedNonSharedRemote, planExecution, quarantineCorruptFileSet, resolveBoundRemoteIntent, runDurableStep, SERVER_BOOT_ID, validateTaskConstraintsPayload,
} from './runtime.mjs';
import { applyOsSandboxWrapper, buildIsolatedEnv, canWindowsSrtAccessPath } from './sandbox.mjs';
import { unwrapWinNpmShim } from '../drivers/cli.mjs';
import { selectEngine } from '../drivers/index.mjs';
import { acquireMailFileLease, checkMailHubAvailable, normLeasePath, releaseMailFileLease } from '../adapters/mail.mjs';
import { resolveGitSha } from '../adapters/diff.mjs';
import { runBlindReview } from '../adapters/review.mjs';
import { commitWorktreeChanges, createWorktree, delegationRange, isGitRepo, previewMergeWithWeave, removeWorktree } from '../adapters/vcs.mjs';

const UNSAFE_SHELL_META_RE = /[|&;<>`$\r\n]/;
const AMBIGUOUS_FAMILIES = new Set(['multi', 'api-pool', 'muse', 'unknown']);

const AGY_EXPLICIT_INTENTS = new Set(['implement', 'review']);

function isAgyMember(db, member) {
  if (!member || member === 'auto') return false;
  if (member === 'agy') return true;
  const agent = listAgents(db).find((a) => a.id === member);
  return Boolean(agent && agent.driver === 'agy-acp');
}

function resolveRunIntent(db, member, rawIntent) {
  if (isAgyMember(db, member)) {
    if (typeof rawIntent !== 'string' || !AGY_EXPLICIT_INTENTS.has(rawIntent)) {
      throw makeError(
        'AGY_INTENT_REQUIRED',
        'Member "agy" requires explicit intent ("implement" for native writes or "review" for read-only ACP)',
        { status_code: 400 },
      );
    }
    return rawIntent;
  }
  if (rawIntent === undefined) return 'implement';
  if (typeof rawIntent !== 'string' || !rawIntent.trim()) {
    throw makeError(
      'INVALID_INTENT',
      'Intent must be a non-empty string when provided',
      { status_code: 400 },
    );
  }
  return rawIntent;
}

function isSandboxDowngrade(persisted, requested) {
  if (!persisted || requested == null || requested === persisted) return false;
  return !(persisted === 'implement' && requested === 'strict');
}

const DEFAULT_LEASE_TTL_SECONDS = 1800;
// P24-M02: Reserve 4 KiB headroom above MAX_FILE_SET_JSON_BYTES (262144) so lease path bindings NEVER overflow for any valid file_set_json
const MAX_LEASE_PATHS_BINDING_BYTES = 266240;

function validateFlatLeasePaths(arr) {
  if (!Array.isArray(arr) || !arr.length) {
    return { ok: false, paths: [], reason: 'invalid_lease_path' };
  }
  const out = [];
  const seen = new Set();
  for (const p of arr) {
    if (typeof p !== 'string' || !p.trim()) return { ok: false, paths: [], reason: 'invalid_lease_path' };
    const key = normLeasePath(p);
    if (!key) return { ok: false, paths: [], reason: 'invalid_lease_path' };
    if (!seen.has(key)) { seen.add(key); out.push(p); }
  }
  return { ok: true, paths: out, reason: null };
}

function buildLeasePathBindingPayload(leaseId, taskId, paths) {
  return {
    lease_id: leaseId,
    task_id: taskId,
    paths,
    created_at: nowIso(),
  };
}

function assertLeaseBindingFits(leaseId, taskId, paths) {
  if (!leaseId || !Array.isArray(paths) || !paths.length) return;
  const bytes = Buffer.byteLength(JSON.stringify(buildLeasePathBindingPayload(leaseId, taskId, paths)), 'utf8');
  if (bytes > MAX_LEASE_PATHS_BINDING_BYTES) {
    throw makeError('LEASE_BINDING_TOO_LARGE', `Lease path binding (${bytes} bytes) exceeds maximum ${MAX_LEASE_PATHS_BINDING_BYTES} bytes`, { status_code: 400 });
  }
}

function persistLeasePathBinding(db, leaseId, taskId, paths) {
  if (!leaseId || !Array.isArray(paths) || !paths.length) return;
  const bindKey = `mail_lease_paths:${leaseId}`;
  if (kvGet(db, bindKey, null)) return; // Immutable once bound for this lease_id
  kvSetLossless(db, bindKey, buildLeasePathBindingPayload(leaseId, taskId, paths), { maxBytes: MAX_LEASE_PATHS_BINDING_BYTES });
}

function readLeasePathBinding(db, leaseId) {
  if (!leaseId) return null;
  const rec = kvGet(db, `mail_lease_paths:${leaseId}`, null);
  return (rec && Array.isArray(rec.paths) && rec.paths.length) ? rec.paths : null;
}

function deleteLeasePathBindingIfUnused(db, leaseId) {
  if (!leaseId) return;
  const stillReferenced = db.prepare("SELECT 1 FROM kv WHERE (key LIKE 'mail_lease:%' OR key LIKE 'mail_lease_orphan:%') AND value_json LIKE ? LIMIT 1")
    .get(`%${JSON.stringify(leaseId)}%`);
  if (!stillReferenced) {
    db.prepare('DELETE FROM kv WHERE key = ?').run(`mail_lease_paths:${leaseId}`);
  }
}

function sameNormalizedPathSet(a = [], b = []) {
  const ka = [...new Set(a.map(normLeasePath))].sort();
  const kb = [...new Set(b.map(normLeasePath))].sort();
  return ka.length === kb.length && ka.every((v, idx) => v === kb[idx]);
}

function resolveTaskLeasePaths(db, taskId, { leaseId = null, pathsOverride = null, recPaths = null, forRelease = false, validateSandbox = false } = {}) {
  const boundPaths = leaseId ? readLeasePathBinding(db, leaseId) : null;
  if (forRelease) {
    // P24-M03: Immutable lease_id binding ALWAYS takes strict precedence over pathsOverride; conflicting override is rejected!
    if (boundPaths) {
      const boundCheck = validateFlatLeasePaths(boundPaths);
      if (!boundCheck.ok) return boundCheck;
      if (pathsOverride !== null && pathsOverride !== undefined) {
        const ovCheck = validateFlatLeasePaths(pathsOverride);
        if (!ovCheck.ok || !sameNormalizedPathSet(boundCheck.paths, ovCheck.paths)) {
          return { ok: false, paths: [], reason: 'lease_path_override_mismatch' };
        }
      }
      return boundCheck;
    }
    if (pathsOverride !== null && pathsOverride !== undefined) return validateFlatLeasePaths(pathsOverride);
    if (recPaths !== null && recPaths !== undefined) return validateFlatLeasePaths(recPaths);
  }
  const task = taskId ? getTask(db, taskId) : null;
  if (!task) {
    return { ok: false, paths: [], reason: forRelease ? 'unrecoverable_lease_paths' : 'task_not_found' };
  }
  if (task.file_set_corrupt) {
    return { ok: false, paths: [], reason: 'corrupt_file_set' };
  }
  const check = inspectDeclaredFileSets(task.file_set, {
    projectDir: validateSandbox ? task.project_dir : null,
    mode: task.constraints?.intent === 'implement' ? 'write' : 'read',
    requireNonEmpty: true,
  });
  if (!check.ok || !check.flatPaths.length) {
    return { ok: false, paths: [], fileSetJson: task.file_set_json, reason: forRelease ? 'unrecoverable_lease_paths' : (check.code === 'INVALID_FILE_SET' ? 'invalid_lease_path' : (check.code || 'invalid_lease_path')) };
  }
  if (!forRelease && boundPaths && !sameNormalizedPathSet(boundPaths, check.flatPaths)) {
    return { ok: false, paths: [], fileSetJson: task.file_set_json, reason: 'lease_path_mismatch' };
  }
  return { ok: true, paths: boundPaths || check.flatPaths, fileSetJson: task.file_set_json, reason: null };
}

function persistTaskMailLeaseRaw(db, taskId, { leaseId, projectDir, agentName, paths = null, ttlSeconds = DEFAULT_LEASE_TTL_SECONDS, pendingRelease = false, execGen = null } = {}) {
  if (!leaseId || !projectDir || !agentName) return;
  const ts = nowIso();
  kvSetLossless(db, `mail_lease:${taskId}`, {
    lease_id: leaseId,
    projectDir,
    agentName,
    ttl_seconds: ttlSeconds,
    acquired_at: ts,
    renewed_at: ts,
    ...(execGen !== null && execGen !== undefined ? { exec_gen: Number(execGen) } : {}),
    ...(pendingRelease ? { pending_release: true } : {}),
  }, { maxBytes: 16384 });
  if (Array.isArray(paths) && paths.length) {
    persistLeasePathBinding(db, leaseId, taskId, paths);
  }
}

function persistTaskMailLease(db, taskId, opts = {}) {
  runInTx(db, () => persistTaskMailLeaseRaw(db, taskId, opts));
}

function deletePersistedLeaseIfMatching(db, taskId, expectedLeaseId = null) {
  const key = `mail_lease:${taskId}`;
  return runInTx(db, () => {
    const cur = kvGet(db, key, null);
    if (!cur) return false;
    if (expectedLeaseId && cur.lease_id && cur.lease_id !== expectedLeaseId) return false;
    db.prepare('DELETE FROM kv WHERE key = ?').run(key);
    deleteLeasePathBindingIfUnused(db, cur.lease_id || expectedLeaseId);
    return true;
  });
}

export function isTaskRemoteLeaseActive(task) {
  if (!task) return false;
  return task.status === 'dispatched' || Number(task.remote_active || 0) === 1;
}

async function tryReleaseLeaseRecord(cfg, rec, paths) {
  return releaseMailFileLease(cfg, { projectDir: rec.projectDir, paths, agentName: rec.agentName })
    .catch((err) => ({ ok: false, reason: err.message }));
}

function markLeaseReleasePending(db, key, reason, expectedLeaseId = null) {
  runInTx(db, () => {
    const cur = kvGet(db, key, null);
    if (cur && (!expectedLeaseId || cur.lease_id === expectedLeaseId)) {
      kvSetLossless(db, key, { ...cur, pending_release: true, last_release_error: reason }, { maxBytes: 16384 });
    }
  });
  return { released: false, ok: false, retryable: true, reason };
}

export async function releasePersistedTaskMailLease(db, taskId, cfg = resolveRuntimeConfig(), { expectedLeaseId = null, pathsOverride = null } = {}) {
  const key = `mail_lease:${taskId}`;
  const rec = kvGet(db, key, null);
  if (!rec) return { released: false, skipped: true };
  if (expectedLeaseId && rec.lease_id && rec.lease_id !== expectedLeaseId) {
    return { released: false, skipped: true, reason: 'lease_generation_mismatch' };
  }
  const resolved = resolveTaskLeasePaths(db, taskId, { leaseId: rec.lease_id || expectedLeaseId, pathsOverride, recPaths: rec.paths, forRelease: true });
  if (!resolved.ok || !resolved.paths.length) {
    // P21 (H02): Never delete a persisted lease KV without confirmed release when paths are unrecoverable
    return markLeaseReleasePending(db, key, resolved.reason || 'unrecoverable_lease_paths', rec.lease_id || null);
  }
  const res = await tryReleaseLeaseRecord(cfg, rec, resolved.paths);
  if (!res?.ok) {
    // H-06: Mark pending_release so reconciler retries releasing regardless of whether task is ci_failed, needs_human, or terminal
    return markLeaseReleasePending(db, key, res?.reason || 'release_failed', rec.lease_id || null);
  }
  const deleted = deletePersistedLeaseIfMatching(db, taskId, rec.lease_id || expectedLeaseId);
  return { released: deleted, ok: true };
}

function hasPotentialLeaseGrant(lease) {
  return Boolean(lease?.ok || lease?.granted?.length || lease?.uncertain_timeout || lease?.uncertain_grant);
}

export async function renewPersistedTaskMailLease(db, taskId, cfg = resolveRuntimeConfig(), { force = false } = {}) {
  const key = `mail_lease:${taskId}`;
  const rec = kvGet(db, key, null);
  if (!rec || rec.pending_release) return { renewed: false, skipped: true };
  const ttl = Number(rec.ttl_seconds) || DEFAULT_LEASE_TTL_SECONDS;
  const lastMs = Date.parse(rec.renewed_at || rec.acquired_at || 0);
  const ageSec = Number.isFinite(lastMs) ? (Date.now() - lastMs) / 1000 : ttl;
  if (!force && ageSec < ttl / 2) return { renewed: false, skipped: true, reason: 'fresh' };
  const resolved = resolveTaskLeasePaths(db, taskId, { leaseId: rec.lease_id || null, forRelease: false, validateSandbox: true });
  if (!resolved.ok || !resolved.paths.length) {
    return { renewed: false, ok: false, reason: resolved.reason || 'unrecoverable_lease_paths' };
  }
  const paths = resolved.paths;
  const expectedFileSetJson = resolved.fileSetJson;
  const res = await acquireMailFileLease(cfg, { projectDir: rec.projectDir, paths, agentName: rec.agentName, ttlSeconds: ttl });
  const maybeHeld = hasPotentialLeaseGrant(res);
  if (!maybeHeld) return { renewed: false, ok: false, reason: res?.reason || 'renew_failed' };

  let updated = false;
  if (res.ok) {
    updated = runInTx(db, () => {
      const cur = kvGet(db, key, null);
      const tRow = db.prepare('SELECT status, remote_active, exec_gen, file_set_json FROM tasks WHERE id = ?').get(taskId);
      const stillValid = Boolean(
        cur && !cur.pending_release
        && (!rec.lease_id || cur.lease_id === rec.lease_id)
        && tRow && isTaskRemoteLeaseActive(tRow)
        && !['completed', 'cancelled'].includes(tRow.status)
        && tRow.file_set_json === expectedFileSetJson,
      );
      if (!stillValid) return false;
      // P24-M04: Atomically backfill immutable lease path binding on verified renewal of legacy unbound leases
      if (cur.lease_id || rec.lease_id) {
        persistLeasePathBinding(db, cur.lease_id || rec.lease_id, taskId, paths);
      }
      kvSetLossless(db, key, { ...cur, renewed_at: nowIso() }, { maxBytes: 16384 });
      return true;
    });
  }
  if (updated) return { renewed: true, ok: true, lease_id: rec.lease_id || null };

  // M7-02 + P22 (H02): Re-verify file_set_json consistency; if changed/corrupted mid-renewal, refuse timestamp refresh and compensate-release original paths
  const curAfter = kvGet(db, key, null);
  const tAfter = db.prepare('SELECT status, remote_active, file_set_json FROM tasks WHERE id = ?').get(taskId);
  const fileSetUnchanged = Boolean(tAfter && tAfter.file_set_json === expectedFileSetJson);
  const taskStillHolding = Boolean(
    tAfter
    && fileSetUnchanged
    && !['completed', 'cancelled'].includes(tAfter.status)
    && (isTaskRemoteLeaseActive(tAfter) || tAfter.status === 'running' || tAfter.status === 'finalizing'),
  );
  const sameLeaseStillActive = Boolean(
    taskStillHolding
    && curAfter && !curAfter.pending_release
    && (!rec.lease_id || curAfter.lease_id === rec.lease_id)
    && curAfter.agentName === rec.agentName,
  );
  if (sameLeaseStillActive) {
    return { renewed: false, ok: false, preserved_for_active_phase: true, reason: res.ok ? 'active_local_phase' : (res.reason || 'renew_failed') };
  }
  await releaseAttemptLeaseOrPersist(db, taskId, cfg, {
    leaseId: rec.lease_id || randomUUID(), projectDir: rec.projectDir, paths, agentName: rec.agentName, ttlSeconds: ttl,
  });
  return {
    renewed: false,
    compensated: true,
    ok: false,
    reason: fileSetUnchanged ? 'stale_renewal_compensated' : 'file_set_changed_during_renewal',
  };
}

export async function releaseOrphanMailLeaseKey(db, orphanKey, cfg = resolveRuntimeConfig()) {
  const rec = kvGet(db, orphanKey, null);
  if (!rec) return { released: false, skipped: true };
  const suffix = orphanKey.slice('mail_lease_orphan:'.length);
  const sep = suffix.lastIndexOf(':');
  const taskId = sep > 0 ? suffix.slice(0, sep) : '';
  const resolved = resolveTaskLeasePaths(db, taskId, { leaseId: rec.lease_id || null, recPaths: rec.paths, forRelease: true });
  if (!resolved.ok || !resolved.paths.length) {
    return markLeaseReleasePending(db, orphanKey, resolved.reason || 'unrecoverable_lease_paths');
  }
  const res = await tryReleaseLeaseRecord(cfg, rec, resolved.paths);
  if (!res?.ok) return { released: false, ok: false, retryable: true, reason: res?.reason || 'release_failed' };
  runInTx(db, () => {
    db.prepare('DELETE FROM kv WHERE key = ?').run(orphanKey);
    deleteLeasePathBindingIfUnused(db, rec.lease_id || null);
  });
  return { released: true, ok: true };
}

async function releaseAttemptLeaseOrPersist(db, taskId, cfg, { leaseId, projectDir, paths, agentName, ttlSeconds = DEFAULT_LEASE_TTL_SECONDS }) {
  const orphanKey = leaseId ? `mail_lease_orphan:${taskId}:${leaseId}` : null;
  const res = await releaseMailFileLease(cfg, { projectDir, paths, agentName })
    .catch((err) => ({ ok: false, reason: err.message }));
  if (res?.ok) {
    deletePersistedLeaseIfMatching(db, taskId, leaseId);
    runInTx(db, () => {
      if (orphanKey) db.prepare('DELETE FROM kv WHERE key = ?').run(orphanKey);
      deleteLeasePathBindingIfUnused(db, leaseId);
    });
    return { released: true, ok: true };
  }
  let persistError = null;
  try {
    runInTx(db, () => {
      const cur = kvGet(db, `mail_lease:${taskId}`, null);
      if (!cur) {
        persistTaskMailLeaseRaw(db, taskId, { leaseId, projectDir, agentName, paths, ttlSeconds, pendingRelease: true });
      } else if (!cur.lease_id || cur.lease_id === leaseId) {
        kvSetLossless(db, `mail_lease:${taskId}`, {
          ...cur,
          pending_release: true,
          last_release_error: res?.reason || 'release_failed',
        }, { maxBytes: 16384 });
        if (Array.isArray(paths) && paths.length) {
          persistLeasePathBinding(db, cur.lease_id || leaseId, taskId, paths);
        }
      } else if (orphanKey) {
        // M7-02 + P23-H03: Preserve stale-generation pending release & immutable path binding under its own key
        const ts = nowIso();
        kvSetLossless(db, orphanKey, {
          lease_id: leaseId, projectDir, agentName, ttl_seconds: ttlSeconds,
          acquired_at: ts, renewed_at: ts, pending_release: true,
          last_release_error: res?.reason || 'release_failed',
        }, { maxBytes: 16384 });
        if (Array.isArray(paths) && paths.length) {
          persistLeasePathBinding(db, leaseId, taskId, paths);
        }
      }
    });
  } catch (err) {
    // P24-M02: Never silently lose compensation failure; attempt metadata-only fallback & expose persist_error
    persistError = err?.message || String(err);
    try {
      runInTx(db, () => {
        const cur = kvGet(db, `mail_lease:${taskId}`, null);
        if (!cur) {
          persistTaskMailLeaseRaw(db, taskId, { leaseId, projectDir, agentName, ttlSeconds, pendingRelease: true });
        } else if (!cur.lease_id || cur.lease_id === leaseId) {
          kvSetLossless(db, `mail_lease:${taskId}`, { ...cur, pending_release: true, last_release_error: persistError }, { maxBytes: 16384 });
        }
      });
    } catch { /* secondary fallback failed; surfaced via persist_error */ }
  }
  return {
    released: false,
    ok: false,
    retryable: true,
    reason: res?.reason || 'release_failed',
    ...(persistError ? { persisted: false, persist_error: persistError } : { persisted: true }),
  };
}

async function runWithConcurrency(items, limit, workerFn, onDeferred = null) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const poolSize = Math.max(1, Math.min(items.length, limit));
  await Promise.all(Array.from({ length: poolSize }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const outcome = await workerFn(items[idx], idx);
      if (outcome && outcome._holdSlot) {
        results[idx] = outcome.value;
        break;
      }
      results[idx] = outcome;
    }
  }));
  for (let i = 0; i < items.length; i += 1) {
    if (results[i] === undefined) {
      results[i] = onDeferred ? onDeferred(items[i], i) : items[i];
    }
  }
  return results;
}

function parseSafeVerifyCmd(verifyCmd) {
  if (!verifyCmd) return null;
  if (Array.isArray(verifyCmd)) {
    const parts = verifyCmd.map((s) => String(s || '').trim()).filter(Boolean);
    return parts.length ? { exe: parts[0], args: parts.slice(1) } : null;
  }
  const raw = String(verifyCmd).trim();
  if (!raw) return null;
  if (UNSAFE_SHELL_META_RE.test(raw)) {
    // Diagnostic only. Never reparse rejected text for execution.
    const python = /^(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+-c[ \t]+(?:"[^"]*"|'[^']*')$/i.test(raw);
    const hint = python && /[<>]/.test(raw)
      ? ' Quoting does not exempt < or >. Use python check.py or Python operator.ge for >= (operator.le for <=).'
      : '';
    throw makeError('UNSAFE_VERIFY_CMD', 'verify_cmd must be a simple shell-free command without pipes, redirects, or command chaining.' + hint);
  }
  const tokens = raw.match(/(?:"[^"]*"|'[^']*'|\S+)/g)?.map((t) => t.replace(/^["']|["']$/g, '')) || [];
  return tokens.length ? { exe: tokens[0], args: tokens.slice(1) } : null;
}

function commitFinalizingCompletionRaw(db, taskId, fence, expectedFileSetJson, ts, driftMessage) {
  const curRow = db.prepare('SELECT status, exec_gen, file_set_json FROM tasks WHERE id = ?').get(taskId);
  if (!curRow || curRow.status !== 'finalizing' || Number(curRow.exec_gen || 0) !== Number(fence.execGen)) return;
  if (curRow.file_set_json !== expectedFileSetJson) {
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ?")
      .run(driftMessage, ts, taskId, fence.execGen);
    return;
  }
  db.prepare("UPDATE tasks SET status = 'completed', error_code = NULL, error_message = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ? AND file_set_json = ?")
    .run(ts, ts, taskId, fence.execGen, expectedFileSetJson);
}

async function finalizeCompletedTask(db, taskId, { intent = null, expectedExecGen = null, expectedFileSetJson = null } = {}) {
  const task = getTask(db, taskId);
  if (!task || task.status !== 'finalizing') return { task, snapshot: null };
  if (expectedExecGen !== null && Number(task.exec_gen || 0) !== Number(expectedExecGen)) {
    return { task, snapshot: null, lost_ownership: true };
  }
  // H-10 + P11-H01: Once finalizing, snapshot obligation is frozen to bound remote intent or persisted intent (cannot be bypassed by caller override or implement->review switch)
  const effIntent = resolveBoundRemoteIntent(task, task.external_id, intent || task.constraints?.intent || 'implement');
  const fsFinal = inspectDeclaredFileSets(task.file_set, {
    projectDir: task.project_dir,
    mode: effIntent === 'implement' ? 'write' : 'read',
    requireNonEmpty: isDisjointBatchId(task.batch_id),
  });
  // P23-M01: Block snapshot & terminal completion when file_set_json is corrupt or diverged from expected snapshot
  if (task.file_set_corrupt || task.constraints_corrupt || !fsFinal.ok || (expectedFileSetJson !== null && task.file_set_json !== expectedFileSetJson)) {
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ?")
      .run(`Task "${taskId}" file_set_json is corrupted or changed during finalization; inspect before completing`, nowIso(), taskId, Number(task.exec_gen || 0));
    return { task: getTask(db, taskId), snapshot: null };
  }
  const fence = {
    execGen: Number(task.exec_gen || 0),
    bootId: task.boot_id,
    ownerPid: task.owner_pid,
    ownerStartTime: task.owner_pid_start_time,
    allowedStatuses: ['finalizing'],
    fileSetJson: task.file_set_json,
  };
  if (effIntent !== 'implement' || !task.worktree_path) {
    const ts = nowIso();
    runInTx(db, () => commitFinalizingCompletionRaw(db, taskId, fence, task.file_set_json, ts, `Task "${taskId}" file_set_json changed before completion`));
    return { task: getTask(db, taskId), snapshot: null };
  }

  const snapStepKey = `snapshot:r${task.ci_round}`;
  let snap = null;
  try {
    const step = await runDurableStep(
      db, taskId, snapStepKey, 'snapshot',
      { worktree: task.worktree_path, branch: task.branch_name, round: task.ci_round },
      async () => {
        const res = commitWorktreeChanges(task.worktree_path, { taskId: task.id, member: task.member, summary: task.title });
        if (res && res.ok === false) {
          const detail = `Worktree snapshot failed (${res.reason || 'unknown'}): ${res.error || 'see snapshot step'}`.slice(0, 400);
          throw makeError('SNAPSHOT_FAILED', detail, { snapshot: res });
        }
        // An implementer may already have committed and left a clean worktree.
        if (!res.sha) res.sha = resolveGitSha(task.worktree_path, 'HEAD');
        return res;
      },
      { fence },
    );
    snap = step.output;
  } catch (err) {
    if (err?.code === 'TASK_OWNERSHIP_LOST') return { task: getTask(db, taskId), snapshot: null, lost_ownership: true };
    if (err?.code === 'FILE_SET_CHANGED') {
      db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ?")
        .run(String(err.message || 'Task file_set_json changed during snapshot').slice(0, 400), nowIso(), taskId, fence.execGen);
      return { task: getTask(db, taskId), snapshot: null };
    }
    if (err?.code === 'SNAPSHOT_FAILED') {
      snap = err.snapshot || { committed: false, ok: false, reason: 'snapshot_failed', error: err.message };
      db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'SNAPSHOT_FAILED', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'finalizing' AND exec_gen = ?")
        .run(String(err.message || 'Worktree snapshot failed').slice(0, 400), nowIso(), taskId, fence.execGen);
      return { task: getTask(db, taskId), snapshot: snap };
    }
    throw err;
  }

  const ts = nowIso();
  runInTx(db, () => {
    const snapRow = db.prepare('SELECT status FROM steps WHERE task_id = ? AND step_key = ?').get(taskId, snapStepKey);
    if (!snapRow || snapRow.status !== 'completed') return;
    commitFinalizingCompletionRaw(db, taskId, fence, task.file_set_json, ts, `Task "${taskId}" file_set_json changed before snapshot completion`);
  });
  return { task: getTask(db, taskId), snapshot: snap || null };
}

export function selectUniqueDispatchedStep(db, taskId, targetExecGen, { expectedStepId = null, expectedStepAttempts = null } = {}) {
  const matches = db.prepare("SELECT id, step_key, attempts, input_hash FROM steps WHERE task_id = ? AND status = 'dispatched' AND exec_gen = ?")
    .all(taskId, targetExecGen);
  if (matches.length !== 1) return null;
  const step = matches[0];
  if (expectedStepId !== null && expectedStepId !== undefined && step.id !== expectedStepId) return null;
  if (expectedStepAttempts !== null && expectedStepAttempts !== undefined && Number(step.attempts) !== Number(expectedStepAttempts)) return null;
  return { id: step.id, step_key: step.step_key, attempts: Number(step.attempts), input_hash: step.input_hash || null };
}

export async function dispatchQueuedBatchTasks(db, batchId, { cfg = resolveRuntimeConfig(), testExecutor = null } = {}) {
  if (!batchId) return [];
  const batchCfg = kvGet(db, `batch:${batchId}`, null);
  // P4-01: Never auto-execute plan-only batches (`execute: false` leaves execution_enabled = false)
  if (!batchCfg || batchCfg.execution_enabled !== true) return [];
  const maxConc = Number(batchCfg.max_concurrency || 0);
  if (maxConc <= 0) return [];
  const dispatched = [];
  const attempted = new Set();
  for (;;) {
    const activeCount = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE batch_id = ? AND (status IN ('running', 'dispatched', 'finalizing') OR ${REMOTE_ACTIVE_SQL} = 1)`).get(batchId).n;
    if (activeCount >= maxConc) break;
    const candidates = db.prepare("SELECT id FROM tasks WHERE batch_id = ? AND status = 'created' AND ci_round = 0 ORDER BY rowid ASC").all(batchId);
    const nextRow = candidates.find((r) => !attempted.has(r.id));
    if (!nextRow) break;
    attempted.add(nextRow.id);
    try {
      const res = await resumeOrchestratedTask(db, nextRow.id, {
        cfg,
        testExecutor,
        dryRun: Boolean(batchCfg.dry_run),
        allowFailover: batchCfg.allow_failover ?? null,
        allowBackfill: false,
        requireCreated: true,
      });
      if (res?.queued_for_slot) break;
      dispatched.push(res);
    } catch { /* leave task status recorded in DB or skip state conflict */ }
  }
  return dispatched;
}

export async function finalizeDispatchedRemoteTask(db, taskId, remoteResult, {
  cfg = resolveRuntimeConfig(), ciRunner = null, testExecutor = null,
  expectedExecGen = null, expectedExternalId = null, expectedStepId = null,
  expectedStepAttempts = null, expectedLeaseId = null, autoDispatchQueued = true,
} = {}) {
  const owner = await getSelfIdentityAsync();
  const ts = nowIso();
  const claim = runInTx(db, () => {
    const cur = db.prepare('SELECT id, status, exec_gen, external_id FROM tasks WHERE id = ?').get(taskId);
    if (!cur || cur.status !== 'dispatched') return { claimed: false };
    const targetExecGen = expectedExecGen !== null ? Number(expectedExecGen) : Number(cur.exec_gen || 0);
    if (Number(cur.exec_gen || 0) !== targetExecGen) return { claimed: false };
    if (expectedExternalId !== null && (cur.external_id ?? null) !== (expectedExternalId ?? null)) return { claimed: false };
    // N-01: Unconditionally re-verify unique active dispatched step for this exec_gen and every supplied expectation
    const activeStep = selectUniqueDispatchedStep(db, taskId, targetExecGen, { expectedStepId, expectedStepAttempts });
    if (!activeStep) return { claimed: false };
    const stepUpd = db.prepare("UPDATE steps SET status = 'completed', output_json = ?, finished_at = ? WHERE id = ? AND task_id = ? AND status = 'dispatched' AND exec_gen = ? AND attempts = ?")
      .run(boundedJson(remoteResult || {}, 32768), ts, activeStep.id, taskId, targetExecGen, activeStep.attempts);
    if (stepUpd.changes !== 1) return { claimed: false };
    const nextExecGen = targetExecGen + 1;
    const upd = db.prepare("UPDATE tasks SET status = 'running', remote_active = 0, boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, exec_gen = ?, pid = NULL, pid_start_time = NULL, result_text = ?, session_id = COALESCE(?, session_id), external_id = COALESCE(?, external_id), updated_at = ? WHERE id = ? AND status = 'dispatched' AND exec_gen = ?")
      .run(SERVER_BOOT_ID, owner.pid, owner.start_time, nextExecGen, String(remoteResult?.text || '').slice(0, 32000), remoteResult?.session_id || null, remoteResult?.external_id || null, ts, taskId, targetExecGen);
    if (upd.changes !== 1) throw new Error('TASK_CLAIM_CAS_ABORT');
    const leaseRec = kvGet(db, `mail_lease:${taskId}`, null);
    return {
      claimed: true,
      execGen: nextExecGen,
      leaseId: expectedLeaseId || leaseRec?.lease_id || null,
      sourceStep: {
        step_key: activeStep.step_key,
        step_id: activeStep.id,
        attempts: activeStep.attempts,
        input_hash: activeStep.input_hash,
      },
    };
  });
  if (!claim.claimed) return { claimed: false, task: getTask(db, taskId), snapshot: null };

  const task = getTask(db, taskId);
  if (task?.constraints_corrupt) {
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_CONSTRAINTS', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
      .run(`Task "${taskId}" has corrupted or truncated execution constraints; inspect before verifying`, nowIso(), taskId, claim.execGen);
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: claim.leaseId });
    return { claimed: true, task: getTask(db, taskId), snapshot: null };
  }

  const effVerify = task?.constraints?.verify_cmd || null;
  const effSandbox = task?.constraints?.sandbox_profile || null;
  const effIntent = task?.constraints?.intent || 'implement';
  const effectiveRemoteIntent = resolveBoundRemoteIntent(task, remoteResult?.external_id || task?.external_id, effIntent);
  // P23-M01: Block CI, snapshot, and terminal completion when persisted file_set_json is corrupt/diverged while preserving recorded remote output
  const fsRemote = inspectDeclaredFileSets(task?.file_set, {
    projectDir: task?.project_dir || null,
    mode: effectiveRemoteIntent === 'implement' ? 'write' : 'read',
    requireNonEmpty: isDisjointBatchId(task?.batch_id),
  });
  if (!task || task.file_set_corrupt || !fsRemote.ok) {
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
      .run(`Task "${taskId}" has corrupted or diverged file_set_json; remote output preserved, inspect before verifying`, nowIso(), taskId, claim.execGen);
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: claim.leaseId });
    return { claimed: true, task: getTask(db, taskId), snapshot: null };
  }
  const fence = {
    execGen: claim.execGen,
    bootId: SERVER_BOOT_ID,
    ownerPid: owner.pid,
    ownerStartTime: owner.start_time,
    allowedStatuses: ['running'],
    fileSetJson: task.file_set_json,
  };
  const agent = listAgents(db).find((a) => a.id === task?.member);
  const isNonSharedRemote = NON_SHARED_REMOTE_DRIVERS.has(agent?.driver || '');

  // N-02 + High-3: Non-shared remote cloud implementations must NEVER complete (even if resumed as review!) until changes are applied locally
  if (effectiveRemoteIntent === 'implement' && isNonSharedRemote && !remoteResult?.changes_applied_locally) {
    const pausedTask = await pauseUnappliedNonSharedRemote(db, task, agent, remoteResult, { fence, cfg, testExecutor });
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: claim.leaseId });
    if (autoDispatchQueued && pausedTask?.batch_id) await dispatchQueuedBatchTasks(db, pausedTask.batch_id, { cfg, testExecutor });
    return { claimed: true, task: pausedTask, snapshot: null };
  }

  const needsSnapshot = Boolean(effectiveRemoteIntent === 'implement' && task?.worktree_path);
  const targetPassStatus = needsSnapshot ? 'finalizing' : 'completed';
  const runner = ciRunner || buildVerifyCiRunner(effVerify, { sandboxProfile: effSandbox, cfg });
  if (typeof runner === 'function') {
    try {
      await advanceCiRound(db, taskId, runner, { fence, targetStatusOnPass: targetPassStatus, sourceStep: claim.sourceStep });
    } catch (err) {
      if (err?.code === 'FILE_SET_CHANGED') {
        db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
          .run(String(err.message || 'Task file_set_json changed during remote verification').slice(0, 400), nowIso(), taskId, fence.execGen);
      } else if (err?.code !== 'TASK_OWNERSHIP_LOST') {
        const errTs = nowIso();
        db.prepare("UPDATE tasks SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
          .run(err.code || 'CI_RUNNER_ERROR', String(err.message || err).slice(0, 400), errTs, errTs, taskId, fence.execGen);
      }
    }
  } else {
    const doneTs = nowIso();
    runInTx(db, () => {
      const curRow = db.prepare('SELECT status, exec_gen, file_set_json FROM tasks WHERE id = ?').get(taskId);
      if (!curRow || curRow.status !== 'running' || Number(curRow.exec_gen || 0) !== Number(fence.execGen)) return;
      if (curRow.file_set_json !== task.file_set_json) {
        db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'CORRUPT_FILE_SET', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
          .run(`Task "${taskId}" file_set_json changed before remote completion`, doneTs, taskId, fence.execGen);
        return;
      }
      db.prepare("UPDATE tasks SET status = ?, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE NULL END WHERE id = ? AND status = 'running' AND exec_gen = ? AND file_set_json = ?")
        .run(targetPassStatus, doneTs, targetPassStatus, doneTs, taskId, fence.execGen, task.file_set_json);
    });
  }

  const fin = await finalizeCompletedTask(db, taskId, { intent: effectiveRemoteIntent, expectedExecGen: fence.execGen, expectedFileSetJson: task.file_set_json });
  const latest = getTask(db, taskId);
  if (!isTaskRemoteLeaseActive(latest)) {
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: claim.leaseId });
  }
  if (autoDispatchQueued && latest?.batch_id && !['running', 'dispatched', 'finalizing'].includes(latest.status)) {
    await dispatchQueuedBatchTasks(db, latest.batch_id, { cfg, testExecutor });
  }
  return { claimed: true, task: fin.task, snapshot: fin.snapshot };
}

export async function runSandboxedCommand({
  cwd = process.cwd(), commandArgs = [], sandboxProfile = 'strict',
  cfg = resolveRuntimeConfig(), stepMs = 120000, totalMs = 150000,
} = {}) {
  const parts = Array.isArray(commandArgs) ? commandArgs.map(String).filter(Boolean) : [];
  if (!parts.length) throw makeError('MISSING_COMMAND', 'Provide command arguments to execute in sandbox');
  const absCwd = path.resolve(cwd);
  const preferBase = (cfg.appRoot && canWindowsSrtAccessPath(cfg.appRoot))
    ? path.join(cfg.appRoot, 'data', 'turn-tmp')
    : (canWindowsSrtAccessPath(absCwd) ? path.join(path.dirname(absCwd), '.collab-sbx-tmp') : path.join(os.tmpdir(), 'collab-sbx-tmp'));
  fs.mkdirSync(preferBase, { recursive: true });
  const scratchDir = path.join(preferBase, `sbx-${randomUUID().slice(0, 10)}`);
  fs.mkdirSync(scratchDir, { recursive: true });
  let wrapped = null;
  try {
    const resolvedBin = path.isAbsolute(parts[0]) ? parts[0] : (findOnPath([parts[0]]) || parts[0]);
    const w = unwrapWinNpmShim(resolvedBin, parts.slice(1));
    // Strip all API keys and host tokens via buildIsolatedEnv (zero secret leakage into untrusted commands)
    const env = buildIsolatedEnv('sandbox', scratchDir);
    wrapped = applyOsSandboxWrapper(w.exe, w.args, { sandboxProfile, cwd: absCwd, scratchDir, env, cfg, isCloudCli: false, sourcePaths: [resolvedBin] });
    const res = await runProcess(wrapped.exe, wrapped.args, { cwd: absCwd, env, stepMs, totalMs, heartbeatMs: Math.min(stepMs, 60000) });
    return {
      ok: res.code === 0,
      code: res.code,
      signal: res.signal, stdout_truncated: (res.stdout || '').length > 8000,
      enforcement: wrapped.enforcement || 'none',
      stdout: String(res.stdout || '').slice(-8000),
      stderr: String(res.stderr || '').slice(-4000),
    };
  } finally {
    wrapped?.cleanup?.();
    try { fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 1 }); } catch { /* ignore */ }
  }
}

function buildVerifyCiRunner(verifyCmd, { sandboxProfile = null, cfg = resolveRuntimeConfig() } = {}) {
  const parsed = parseSafeVerifyCmd(verifyCmd);
  if (!parsed) return null;
  return async (task, round) => {
    const cwd = task.worktree_path || task.project_dir;
    const effSandbox = sandboxProfile || task.constraints?.sandbox_profile || null;
    if (effSandbox) {
      try {
        const sbx = await runSandboxedCommand({ cwd, commandArgs: [parsed.exe, ...parsed.args], sandboxProfile: effSandbox, cfg });
        const summary = String(sbx.stderr || sbx.stdout || `exit ${sbx.code}`).trim().slice(-320);
        return { ok: sbx.ok, round, code: sbx.code, enforcement: sbx.enforcement, summary };
      } catch (err) {
        return { ok: false, round, code: err.code || 'VERIFY_SANDBOX_ERROR', summary: String(err.message || err).slice(0, 320) };
      }
    }
    const w = unwrapWinNpmShim(parsed.exe, parsed.args);
    try {
      const res = await runProcess(w.exe, w.args, { cwd, stepMs: 120000, totalMs: 150000, heartbeatMs: 60000 });
      const summary = String(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(-320);
      return { ok: res.code === 0, round, code: res.code, enforcement: 'host', summary };
    } catch (err) {
      return { ok: false, round, code: err.code || 'VERIFY_SPAWN_ERROR', summary: String(err.message || err).slice(0, 320) };
    }
  };
}

function validateDeclaredFileSets(fileSets, projectDir, intent, { requireNonEmpty = false } = {}) {
  const mode = intent === 'implement' ? 'write' : 'read';
  const check = inspectDeclaredFileSets(fileSets === undefined ? [] : fileSets, { projectDir, mode, requireNonEmpty });
  if (!check.ok) {
    throw makeError(check.code || 'INVALID_FILE_SET', check.reason, { status_code: 400 });
  }
  return check.groups;
}

/**
 * Step 1 of unified orchestration (shared by MCP, HTTP POST /api/runs, and CLI):
 * plans single vs parallel disjoint workers, validates & normalizes fileSets against sandbox policy, and persists tasks.
 */
export async function createOrchestratedRun(db, opts = {}) {
  const register = runReceipt(db, opts);
  const prior = register?.();
  if (prior) return prior;
  const { member = 'auto', intent, projectDir = null, fileSets = [], verifyCmd = null, cfg = resolveRuntimeConfig() } = opts;
  const resolvedIntent = resolveRunIntent(db, member, intent);
  const dir = path.resolve(projectDir || cfg.workspaceRoot);
  const normFileSets = validateDeclaredFileSets(fileSets, dir, resolvedIntent);
  parseSafeVerifyCmd(verifyCmd);
  if (opts.prepareTeam) return assignTeam(db, { ...opts, projectDir: dir, intent: resolvedIntent, fileSets: normFileSets }, register);
  return assignRun(db, opts, register, { dir, resolvedIntent, normFileSets });
}

async function assignTeam(db, opts, register) {
  const plan = opts.prepareTeam(db, opts);
  const duplicate = runInTx(db, () => register.record('planning', { plan_id: plan.id }));
  if (duplicate) return duplicate;
  const { projectDir: dir, fileSets: normFileSets } = opts;
  const context = { dir, resolvedIntent: 'implement', normFileSets };
  let team;
  try {
    planExecution(db, { ...opts, allowAutoAgy: true });
    const base = resolveGitSha(dir, 'HEAD');
    if (!base) throw makeError('REVIEW_REF_MISSING', 'Missing project head');
    team = await plan.run();
    team.record.base_sha = base;
    if (resolveGitSha(dir, 'HEAD') !== base) {
      team.record.stop = 'BASE_CHANGED_DURING_PLANNING';
      team.instruction = null;
    }
    const phase = team.instruction ? 'assigning' : 'stopped';
    runInTx(db, () => register.record(phase, { team: team.record }));
    if (!team.instruction) return { ok: false, phase, team: team.record, planning_only: true };
    return await assignRun(db, opts, register, context, team);
  } catch (err) {
    const failure = { plan_id: plan.id, team: team?.record, error_code: err.code || 'TEAM_INTERRUPTED' };
    runInTx(db, () => register.record('stopped', failure));
    throw err;
  }
}

async function assignmentPlan(db, { prompt, member, role, intent, requiredCapabilities }, { dir, resolvedIntent, normFileSets }, team, cfg) {
  const together = team && normFileSets.length > 1 && !team.assignments;
  const groups = team?.assignments?.map(job => job.files) ?? (together ? [normFileSets.flat()] : normFileSets);
  const mail = groups.length >= 2 ? await checkMailHubAvailable(cfg) : { ok: true };
  const plan = planExecution(db, { prompt, member, role, intent: resolvedIntent, allowAutoAgy: intent === 'implement', fileSets: groups, requiredCapabilities, leasesAvailable: mail.ok, projectDir: dir });
  if (together) plan.reason = 'independence_not_established';
  if (resolvedIntent === 'implement' && plan.workers.some(w => isAgyMember(db, w.member))) {
    plan.capability_note = {
      file_edits: 'supported',
      local_command: 'not_guaranteed',
      summary: 'Declare local_command if required. Prepare files with AGY and verify tool availability and permissions in a separately authorized host step. Stop on AGY_PERMISSION_DENIED.',
    };
  }
  return plan;
}

async function assignRun(db, opts, register, { dir, resolvedIntent, normFileSets }, team) {
  const {
    prompt = '', title = '', member = 'auto', role = 'implementer', intent,
    requiredCapabilities = [], maxCiRounds = 2, useWorktree = null, verifyCmd = null,
    sandboxProfile = null, cfg = resolveRuntimeConfig(),
  } = opts;
  const plan = await assignmentPlan(db, opts, { dir, resolvedIntent, normFileSets }, team, cfg);
  const wantWorktree = useWorktree !== null ? Boolean(useWorktree) : (resolvedIntent === 'implement' && isGitRepo(dir));
  const isPinned = Boolean(member && member !== 'auto');

  if (plan.mode === 'parallel_disjoint') {
    const batchId = `b_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const entries = plan.workers.map((w) => {
      const brief = team?.assignments[w.index].prompt ?? prompt;
      const scopedPrompt = w.files?.length
        ? `${String(brief || '').trim()}\n\n[Assigned File Scope (${w.index + 1}/${plan.workers.length})]: Only modify files within: ${w.files.join(', ')}`
        : String(brief || '');
      return {
        title: title ? `${title} [${w.index + 1}/${plan.workers.length}]` : '',
        prompt: scopedPrompt, member: w.member, role, intent: resolvedIntent, allowAutoAgy: intent === 'implement', projectDir: dir,
        fileSets: [w.files], requiredCapabilities, batchId, maxCiRounds, pinned: isPinned, verifyCmd, sandboxProfile, wantWorktree,
      };
    });
    const tasks = createTaskBatch(db, entries, register, plan.max_concurrency);
    return { plan, batch_id: batchId, tasks, task: tasks[0], _meta: { dir, wantWorktree, verifyCmd, sandboxProfile, intent: resolvedIntent } };
  }

  const task = createTask(db, {
    title, prompt: team?.instruction ?? prompt, member: isPinned ? member : plan.workers[0].member, role, intent: resolvedIntent, allowAutoAgy: intent === 'implement',
    projectDir: dir, fileSets: normFileSets, requiredCapabilities, maxCiRounds, pinned: isPinned, verifyCmd, sandboxProfile, wantWorktree,
  }, register);
  if (task.replayed) return task;
  return { plan, task, _meta: { dir, wantWorktree, verifyCmd, sandboxProfile, intent: resolvedIntent, flatFiles: plan.workers[0].files || [] } };
}

function markClaimedLeaseBlocked(db, taskId, lease, fence) {
  const detail = lease.conflicts?.length
    ? `Mail file lease conflict on ${JSON.stringify(lease.conflicts).slice(0, 260)}`
    : `Mail file lease unavailable (${lease.reason || 'unknown'})`;
  const upd = db.prepare("UPDATE tasks SET status = 'needs_human', exec_gen = exec_gen + 1, pid = NULL, pid_start_time = NULL, error_code = 'MAIL_LEASE_CONFLICT', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND remote_active = 0")
    .run(detail, nowIso(), taskId, fence.execGen);
  return {
    lease_acquired: false,
    lease_conflicts: lease.conflicts || [],
    ...(upd.changes !== 1 ? { state_conflict: true } : {}),
  };
}

function createAttemptLeaseState() {
  return {
    lease: { ok: false, skipped: true },
    leaseId: null,
    agentName: null,
    leasePaths: [],
    reuseDispatchedLease: false,
    leasePersisted: false,
    keepLease: false,
    skipLeaseRelease: false,
  };
}

function shouldKeepAttemptLease(db, taskId, state) {
  if (state.reuseDispatchedLease) return true;
  if (!state.leasePersisted) return false;
  const cur = kvGet(db, `mail_lease:${taskId}`, null);
  return Boolean(cur && !cur.pending_release && cur.lease_id === state.leaseId);
}

async function prepareClaimedAttempt(db, { task, previous, fence, projectDir, paths, claimedFileSetJson = task.file_set_json, wantWorktree, strictLease, cfg, state, correction }) {
  const existingLease = kvGet(db, `mail_lease:${task.id}`, null);
  // M7-01: Release ANY leftover prior-round lease when task is NOT remote-active; if release fails and record remains, abort cleanly & refund breaker!
  if (existingLease && !isTaskRemoteLeaseActive(task)) {
    const rel = await releasePersistedTaskMailLease(db, task.id, cfg, { expectedLeaseId: existingLease.lease_id });
    const stillThere = kvGet(db, `mail_lease:${task.id}`, null);
    if (!rel?.ok && stillThere) {
      state.skipLeaseRelease = true;
      return {
        abort: true,
        restorePrior: true,
        refundBreaker: true,
        extra: {
          lease_acquired: false,
          lease_release_pending: true,
          lease_error: rel?.reason || 'prior_lease_release_failed',
        },
      };
    }
  }
  const activeExisting = kvGet(db, `mail_lease:${task.id}`, null);
  const reuseDispatchedLease = isTaskRemoteLeaseActive(task) && Boolean(activeExisting && !activeExisting.pending_release);
  const leaseId = reuseDispatchedLease ? activeExisting.lease_id : randomUUID();
  const agentName = reuseDispatchedLease ? activeExisting.agentName : `CollabHub-${task.id}-${leaseId.slice(0, 8)}`;
  const effectivePaths = Array.isArray(paths) ? paths : [];
  state.leaseId = leaseId;
  state.agentName = agentName;
  state.leasePaths = effectivePaths;
  state.reuseDispatchedLease = reuseDispatchedLease;

  const assertOwnedAndUnchanged = (phase) => {
    const row = db.prepare('SELECT status, exec_gen, file_set_json FROM tasks WHERE id = ?').get(task.id);
    if (!row || row.status !== 'running' || Number(row.exec_gen || 0) !== Number(fence.execGen)) {
      throw makeError('TASK_OWNERSHIP_LOST', `Lost execution ownership of task "${task.id}" ${phase}`, { status_code: 409 });
    }
    if (row.file_set_json !== claimedFileSetJson) {
      throw makeError('FILE_SET_CHANGED', `Task "${task.id}" file_set_json changed concurrently ${phase}`, { status_code: 409 });
    }
  };

  if (isDisjointBatchId(task.batch_id) && !effectivePaths.length) {
    throw makeError('CORRUPT_FILE_SET', `Batch task "${task.id}" cannot execute without valid non-empty lease paths`, { status_code: 409 });
  }

  if (effectivePaths.length) {
    // P24-M02: Validate lease binding serialization capacity BEFORE sending acquireMailFileLease RPC
    assertLeaseBindingFits(leaseId, task.id, effectivePaths);
    state.lease = await acquireMailFileLease(cfg, { projectDir, paths: effectivePaths, agentName, ttlSeconds: DEFAULT_LEASE_TTL_SECONDS });
    assertOwnedAndUnchanged('during lease acquisition');
    if (!state.lease.ok) {
      if (isTaskRemoteLeaseActive(task)) {
        // M7-03: Only skip cleanup when reusing an existing persisted lease; newly generated agentName partial/uncertain grants MUST be released in finally!
        if (reuseDispatchedLease) {
          state.keepLease = true;
          state.skipLeaseRelease = true;
        }
        return {
          abort: true,
          restorePrior: true,
          extra: {
            lease_acquired: false,
            lease_preserved: Boolean(reuseDispatchedLease),
            lease_conflicts: state.lease.conflicts || [],
            lease_error: state.lease.reason || 'lease_reacquire_failed',
          },
        };
      }
      // P20: Preserve single-task graceful degradation ONLY when Mail was unavailable BEFORE sending file_reservation_paths;
      // any live post-reservation failure, uncertain grant, conflict, inconsistent payload, or invalid path MUST block execution!
      const mailOfflineBeforeSend = Boolean(
        state.lease.skipped
        && !state.lease.uncertain_grant
        && !state.lease.uncertain_timeout
        && state.lease.reason !== 'invalid_lease_path'
        && state.lease.reason !== 'inconsistent_lease_payload',
      );
      if (strictLease || !mailOfflineBeforeSend || state.lease.conflicts?.length) {
        const extra = markClaimedLeaseBlocked(db, task.id, state.lease, fence);
        return { abort: true, restorePrior: Boolean(extra.state_conflict), extra };
      }
    } else {
      // H-06 + P23-H03: Persist lease with exec_gen & immutable path binding BEFORE invoking remote engine
      persistTaskMailLease(db, task.id, {
        leaseId, projectDir, agentName, paths: effectivePaths, ttlSeconds: DEFAULT_LEASE_TTL_SECONDS, execGen: fence.execGen,
      });
      state.leasePersisted = true;
    }
  }

  let worktree = null;
  if (wantWorktree && !task.worktree_path && isGitRepo(projectDir)) {
    assertOwnedAndUnchanged('before worktree setup');
    if (previous) {
      delegationRange(projectDir, { branch_name: previous.branch_name, base_ref: previous.base_sha },
        { sha: previous.head_sha }, task.file_set.flat());
    }
    worktree = createWorktree(projectDir, { taskId: task.id, member: task.member, cfg, baseRef: previous?.head_sha });
    if (previous) worktree.base_sha = previous.base_sha;
    attachTaskWorktree(db, task.id, {
      worktreePath: worktree.worktree_path, branchName: worktree.branch_name,
      baseRef: worktree.base_sha, expectedExecGen: fence.execGen,
    });
  }
  correction?.(task);
  return { abort: false, worktree };
}

async function cleanupAttemptLease(db, taskId, cfg, { state, projectDir, paths }) {
  if (state.skipLeaseRelease || state.keepLease) return;
  const releasePaths = state.leasePaths?.length ? state.leasePaths : paths;
  const curTask = getTask(db, taskId);
  const maybeGranted = hasPotentialLeaseGrant(state.lease);
  const hasOwnNewLease = !state.reuseDispatchedLease && maybeGranted;
  if (isTaskRemoteLeaseActive(curTask)) {
    const persisted = kvGet(db, `mail_lease:${taskId}`, null);
    if (!hasOwnNewLease) return;
    if (state.leasePersisted && persisted && persisted.lease_id === state.leaseId) return;
  }
  if (maybeGranted) {
    await releaseAttemptLeaseOrPersist(db, taskId, cfg, {
      leaseId: state.leaseId, projectDir, paths: releasePaths, agentName: state.agentName, ttlSeconds: DEFAULT_LEASE_TTL_SECONDS,
    });
  } else if (state.reuseDispatchedLease && !isTaskRemoteLeaseActive(curTask)) {
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: state.leaseId, pathsOverride: releasePaths?.length ? releasePaths : null });
  }
}

function makeCiRunnerFactory(cfg) {
  return (claimedTask) => buildVerifyCiRunner(
    claimedTask.constraints?.verify_cmd || null,
    { sandboxProfile: claimedTask.constraints?.sandbox_profile || null, cfg },
  );
}

/**
 * Step 2 of unified orchestration: atomically claims tasks BEFORE acquiring mail leases or worktrees,
 * persists leases before engine launch (crash-safe H-06), wires verify_cmd CI rounds, and runs single or parallel workers cleanly.
 */
export async function executeOrchestratedRun(db, created, {
  approvalId = null, dryRun = false, allowFailover = null, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const { plan, _meta } = created;
  const { dir, wantWorktree, sandboxProfile, intent } = _meta;
  const ciRunnerFactory = makeCiRunnerFactory(cfg);

  if (plan.mode === 'parallel_disjoint') {
    const maxConc = plan.max_concurrency || 4;
    if (created.batch_id) {
      kvSetLossless(db, `batch:${created.batch_id}`, {
        max_concurrency: maxConc,
        execution_enabled: true,
        dry_run: Boolean(dryRun),
        allow_failover: allowFailover,
      }, { maxBytes: 4096 });
    }
    const settled = await runWithConcurrency(
      created.tasks,
      maxConc,
      async (t, idx) => {
        const expectedSnapshot = {
          status: t.status,
          ciRound: Number(t.ci_round || 0),
          execGen: Number(t.exec_gen || 0),
          fileSetJson: t.file_set_json,
        };
        const workerFiles = plan.workers[idx].files || [];
        const state = createAttemptLeaseState();
        try {
          const workerAllowFailover = allowFailover !== null ? allowFailover : !Boolean(t.constraints?.pinned);
          const done = await executeTask(db, t.id, {
            intent, approvalId: null, dryRun, ciRunnerFactory, testExecutor, cfg,
            allowFailover: workerAllowFailover, sandboxProfile, expectedSnapshot, deferCompletionForSnapshot: true,
            beforeEngine: ({ task: claimed, fence, claimedFiles, claimedFileSetJson }) => prepareClaimedAttempt(db, {
              task: claimed, fence, projectDir: dir, paths: claimedFiles, claimedFileSetJson, wantWorktree, strictLease: true, cfg, state,
            }),
          });
          if (done.queued_for_slot) return { ...done, lease_acquired: false };
          if (done.lease_acquired === false && done.error_code === 'MAIL_LEASE_CONFLICT') return done;
          if (isTaskRemoteLeaseActive(done)) {
            if (shouldKeepAttemptLease(db, t.id, state)) state.keepLease = true;
            // N-05: Both dispatched AND remote_active RATE_LIMITED/REMOTE_NEEDS_HUMAN tasks occupy concurrency slots until remote terminates!
            return { _holdSlot: true, value: { ...done, lease_acquired: Boolean(state.lease.ok && state.leasePersisted) } };
          }
          const { task: finalTask, snapshot: snap } = await finalizeCompletedTask(db, done.id, { intent, expectedExecGen: done.exec_gen, expectedFileSetJson: t.file_set_json });
          const includeSnap = snap && (snap.committed || snap.ok === false);
          return { ...finalTask, lease_acquired: Boolean(state.lease.ok), ...(includeSnap ? { worktree_commit: snap } : {}) };
        } catch (err) {
          const isOwnershipConflict = ['TASK_STATE_CONFLICT', 'TASK_ALREADY_RUNNING', 'TASK_ALREADY_TERMINAL', 'SNAPSHOT_RETRY_REQUIRED', 'CORRUPT_FILE_SET'].includes(err?.code);
          if (!isOwnershipConflict) {
            const ts = nowIso();
            db.prepare("UPDATE tasks SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status = ? AND exec_gen = ?")
              .run(err?.code || 'WORKER_INIT_FAILED', String(err?.message || err).slice(0, 400), ts, ts, t.id, expectedSnapshot.status, expectedSnapshot.execGen);
          }
          return { ...getTask(db, t.id), lease_acquired: Boolean(state.lease.ok), ...(isOwnershipConflict ? { state_conflict: true } : { error: String(err?.message || err).slice(0, 400) }) };
        } finally {
          await cleanupAttemptLease(db, t.id, cfg, { state, projectDir: dir, paths: workerFiles });
        }
      },
      (deferredTask) => ({ ...getTask(db, deferredTask.id), lease_acquired: false, queued_for_slot: true, max_concurrency: maxConc }),
    );
    return { plan, batch_id: created.batch_id, tasks: settled, task: settled[0] };
  }

  const task = created.task;
  const expectedSnapshot = {
    status: task.status,
    ciRound: Number(task.ci_round || 0),
    execGen: Number(task.exec_gen || 0),
    fileSetJson: task.file_set_json,
  };
  const flatFiles = _meta.flatFiles || [];
  const state = createAttemptLeaseState();
  try {
    const done = await executeTask(db, task.id, {
      intent, approvalId, dryRun, ciRunnerFactory, testExecutor, cfg, allowFailover, sandboxProfile,
      expectedSnapshot, deferCompletionForSnapshot: true,
      beforeEngine: ({ task: claimed, fence, claimedFiles, claimedFileSetJson }) => prepareClaimedAttempt(db, {
        task: claimed, fence, projectDir: dir, paths: claimedFiles, claimedFileSetJson, wantWorktree, strictLease: Boolean(_meta.strictLease), cfg, state, previous: _meta.previous, correction: _meta.correction,
      }),
    });
    if (done.lease_acquired === false && done.error_code === 'MAIL_LEASE_CONFLICT') {
      return { plan, task: done, lease_acquired: false };
    }
    if (isTaskRemoteLeaseActive(done) && shouldKeepAttemptLease(db, task.id, state)) state.keepLease = true;
    const { task: finalTask, snapshot: snap } = await finalizeCompletedTask(db, done.id, { intent, expectedExecGen: done.exec_gen, expectedFileSetJson: task.file_set_json });
    const includeSnap = snap && (snap.committed || snap.ok === false);
    return { plan, task: finalTask, lease_acquired: Boolean(state.lease.ok), ...(includeSnap ? { worktree_commit: snap } : {}) };
  } finally {
    await cleanupAttemptLease(db, task.id, cfg, { state, projectDir: dir, paths: flatFiles });
  }
}

// A retry owns only its original worker, never the whole group. It must
// reacquire the lease and pass the same generation and scope checks.
async function correctBatchChecks(db, run, created, opts) {
  for (const [index, task] of run.tasks.entries()) {
    const correction = correctionForCheck(db, task);
    if (!correction) continue;
    const single = { plan: { mode: 'single_agent' }, task,
      _meta: { ...created._meta, flatFiles: task.file_set.flat(), strictLease: true, correction } };
    const next = await executeOrchestratedRun(db, single, { ...opts, allowFailover: false });
    run.tasks[index] = { ...next.task, lease_acquired: next.lease_acquired, worktree_commit: next.worktree_commit };
  }
  return { ...run, task: run.tasks[0] };
}

export async function runOrchestratedTask(db, opts = {}) {
  const created = await createOrchestratedRun(db, opts);
  if (created.replayed || created.planning_only) return created;
  if (!opts.execute) {
    const { _meta, ...pub } = created;
    return pub;
  }
  const run = await executeOrchestratedRun(db, created, opts);
  if (!opts.prepareTeam) return run;
  if (run.batch_id) return correctBatchChecks(db, run, created, opts);
  const correction = correctionForCheck(db, run.task);
  if (!correction) return run;
  // The same live request owns one remaining check. A replay never reaches here.
  const follow = { ...created, task: run.task, _meta: { ...created._meta, correction } };
  return executeOrchestratedRun(db, follow, { ...opts, allowFailover: false });
}

function assertAgyResumePolicy(db, task, { intent, sandboxProfile }) {
  if (!isAgyMember(db, task.member)) return;
  const c = task.constraints || {};
  const persistedIntent = c.intent;
  if (typeof persistedIntent !== 'string' || !AGY_EXPLICIT_INTENTS.has(persistedIntent)) {
    throw makeError(
      'AGY_INTENT_REQUIRED',
      `AGY task "${task.id}" lacks valid persisted intent and cannot resume safely`,
      { status_code: 409 },
    );
  }
  if (intent && intent !== persistedIntent) {
    throw makeError(
      'INTENT_CHANGE_FORBIDDEN',
      `AGY task "${task.id}" cannot change persisted intent from "${persistedIntent}" to "${intent}" on resume`,
      { status_code: 409 },
    );
  }
  if (isSandboxDowngrade(c.sandbox_profile, sandboxProfile)) {
    throw makeError(
      'SANDBOX_DOWNGRADE_FORBIDDEN',
      `AGY task "${task.id}" cannot downgrade persisted sandbox profile "${c.sandbox_profile}" to "${String(sandboxProfile || 'none')}" on resume`,
      { status_code: 409 },
    );
  }
}

/**
 * Unified resume helper: restores persisted `verify_cmd`, `sandbox_profile`, Law #2 mail leases,
 * and missing git worktree (e.g. after `MAIL_LEASE_CONFLICT`) across MCP, HTTP, and CLI.
 */
export async function resumeOrchestratedTask(db, taskId, {
  intent = null, approvalId = null, dryRun = false, allowFailover = null,
  verifyCmd = null, sandboxProfile = null, cfg = resolveRuntimeConfig(), testExecutor = null,
  isAlive = undefined, allowBackfill = true, requireCreated = false,
} = {}) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', 'Task not found: ' + taskId);
  if (task.parent_id && kvGet(db, 'delegate:' + taskId)?.previous) {
    throw makeError('REVISION_INSPECTION_ONLY', 'A bounded revision cannot be replayed.');
  }
  if (task.file_set_corrupt) {
    quarantineCorruptFileSet(db, taskId, task.exec_gen);
    throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has corrupted or truncated file_set_json and cannot resume safely without lease constraints`, { status_code: 409 });
  }
  if (task.constraints_corrupt) {
    throw makeError('CORRUPT_CONSTRAINTS', `Task "${taskId}" has corrupted or truncated execution constraints and cannot resume safely`, { status_code: 409 });
  }
  if (requireCreated && (task.status !== 'created' || Number(task.ci_round || 0) !== 0)) {
    throw makeError('TASK_STATE_CONFLICT', `Queued batch task "${taskId}" is no longer in initial created state (${task.status})`, { status_code: 409 });
  }
  await assertTaskResumableLive(db, task, isAlive ? { isAlive } : {});
  assertAgyResumePolicy(db, task, { intent, sandboxProfile });

  const persistedIntent = task.constraints?.intent || 'implement';
  const boundIntent = resolveBoundRemoteIntent(task, task.external_id, persistedIntent);
  const effIntent = intent || persistedIntent;
  // H-10 + P11-H01: Retry ONLY snapshot finalization for finalizing/SNAPSHOT_FAILED tasks; lock intent so snapshot cannot be bypassed
  if (isSnapshotRetryEligible(task)) {
    if (intent && intent !== persistedIntent && intent !== boundIntent) {
      throw makeError('INTENT_LOCKED_FOR_FINALIZATION', `Task "${taskId}" is awaiting worktree snapshot finalization and cannot change intent from "${boundIntent}" to "${intent}"`, { status_code: 409 });
    }
    const owner = await getSelfIdentityAsync();
    const claimSnap = runInTx(db, () => {
      const fresh = getTask(db, taskId);
      if (!fresh) return { claimed: false, reason: 'not_found' };
      if (fresh.file_set_corrupt) return { claimed: false, reason: 'corrupt_file_set' };
      if (fresh.constraints_corrupt) return { claimed: false, reason: 'corrupt_constraints' };
      const fsSnap = inspectDeclaredFileSets(fresh.file_set, {
        projectDir: fresh.project_dir,
        mode: boundIntent === 'implement' ? 'write' : 'read',
        requireNonEmpty: isDisjointBatchId(fresh.batch_id),
      });
      if (!fsSnap.ok) return { claimed: false, reason: 'corrupt_file_set' };
      if (!isSnapshotRetryEligible(fresh)
        || Number(fresh.exec_gen || 0) !== Number(task.exec_gen || 0)
        || fresh.file_set_json !== task.file_set_json) {
        return { claimed: false, reason: 'conflict' };
      }
      const nextExecGen = Number(fresh.exec_gen || 0) + 1;
      const upd = db.prepare("UPDATE tasks SET status = 'finalizing', boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, exec_gen = ?, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ? AND exec_gen = ? AND file_set_json = ? AND (status = 'finalizing' OR (status = 'needs_human' AND error_code = 'SNAPSHOT_FAILED'))")
        .run(SERVER_BOOT_ID, owner.pid, owner.start_time, nextExecGen, nowIso(), taskId, fresh.exec_gen, fresh.file_set_json);
      return upd.changes === 1
        ? { claimed: true, execGen: nextExecGen, fileSetJson: fresh.file_set_json }
        : { claimed: false, reason: 'conflict' };
    });
    if (!claimSnap.claimed) {
      if (claimSnap.reason === 'corrupt_file_set') {
        throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has corrupted or diverged file_set_json during snapshot retry`, { status_code: 409 });
      }
      if (claimSnap.reason === 'corrupt_constraints') {
        throw makeError('CORRUPT_CONSTRAINTS', `Task "${taskId}" has corrupted execution constraints during snapshot retry`, { status_code: 409 });
      }
      throw makeError('TASK_STATE_CONFLICT', `Task "${taskId}" state changed concurrently during snapshot retry`, { status_code: 409 });
    }
    const { task: finalTask, snapshot: snap } = await finalizeCompletedTask(db, taskId, {
      intent: boundIntent,
      expectedExecGen: claimSnap.execGen,
      expectedFileSetJson: claimSnap.fileSetJson,
    });
    const includeSnap = snap && (snap.committed || snap.ok === false);
    return { ...finalTask, ...(includeSnap ? { worktree_commit: snap } : {}) };
  }

  if (isCiCapReached(task)) {
    const maxRounds = Math.min(2, Number(task.max_ci_rounds) || 2);
    db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'MAX_CI_ROUNDS_EXCEEDED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
      .run(`Stopped before CI round ${Number(task.ci_round || 0) + 1}: hard cap is ${maxRounds} rounds`, nowIso(), taskId);
    const prevLease = kvGet(db, `mail_lease:${taskId}`, null);
    await releasePersistedTaskMailLease(db, taskId, cfg, { expectedLeaseId: prevLease?.lease_id || null });
    const halted = getTask(db, taskId);
    return { ...halted, ci_cap_reached: true, escalation: recommendCrossFamilyEscalation(db, halted) };
  }

  const effVerify = verifyCmd || task.constraints?.verify_cmd || null;
  const effSandbox = sandboxProfile || task.constraints?.sandbox_profile || null;
  // H-01 + H-06: Validate verifyCmd & constraint payload capacity BEFORE acquiring/touching leases or state
  parseSafeVerifyCmd(effVerify);
  const constraintPatch = {};
  if (verifyCmd && verifyCmd !== task.constraints?.verify_cmd) constraintPatch.verify_cmd = verifyCmd;
  if (sandboxProfile && sandboxProfile !== task.constraints?.sandbox_profile) constraintPatch.sandbox_profile = sandboxProfile;
  if (intent && intent !== task.constraints?.intent) {
    // High-3: Preserve original intent bound to an existing external_id before overriding constraints.intent
    if (task.external_id && task.constraints?.remote_intent_external_id !== task.external_id) {
      constraintPatch.remote_intent = task.constraints?.remote_intent || persistedIntent;
      constraintPatch.remote_intent_external_id = task.external_id;
    }
    constraintPatch.intent = intent;
  }
  if (Object.keys(constraintPatch).length) validateTaskConstraintsPayload(task.constraints, constraintPatch);
  const expectedSnapshot = {
    status: task.status,
    ciRound: task.ci_round,
    execGen: task.exec_gen,
    fileSetJson: task.file_set_json,
  };
  const ciRunnerFactory = makeCiRunnerFactory(cfg);

  const fsCheck = inspectDeclaredFileSets(task.file_set, {
    projectDir: task.project_dir,
    mode: effIntent === 'implement' ? 'write' : 'read',
    requireNonEmpty: isDisjointBatchId(task.batch_id),
  });
  if (!fsCheck.ok) {
    throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has invalid persisted file_set (${fsCheck.reason}) and cannot resume safely`, { status_code: 409 });
  }
  const flatFiles = fsCheck.flatPaths;
  const strictLease = Boolean(task.batch_id || task.error_code === 'MAIL_LEASE_CONFLICT');
  const state = createAttemptLeaseState();
  let shouldBackfillBatch = false;

  try {
    const done = await executeTask(db, taskId, {
      intent: effIntent, approvalId, dryRun, ciRunnerFactory, testExecutor, cfg, allowFailover,
      sandboxProfile: effSandbox, constraintPatch, expectedSnapshot, deferCompletionForSnapshot: true,
      ...(isAlive ? { isAlive } : {}),
      beforeEngine: ({ task: claimed, fence, claimedFiles, claimedFileSetJson }) => prepareClaimedAttempt(db, {
        task: claimed, fence, projectDir: claimed.project_dir, paths: claimedFiles, claimedFileSetJson,
        wantWorktree: Boolean(claimed.constraints?.want_worktree), strictLease, cfg, state,
      }),
    });
    if (done.queued_for_slot || done.lease_acquired === false) return done;
    if (isTaskRemoteLeaseActive(done) && shouldKeepAttemptLease(db, task.id, state)) state.keepLease = true;
    const finIntent = resolveBoundRemoteIntent(done, done?.external_id, effIntent);
    const { task: finalTask, snapshot: snap } = await finalizeCompletedTask(db, done.id, { intent: finIntent, expectedExecGen: done.exec_gen, expectedFileSetJson: task.file_set_json });
    const includeSnap = snap && (snap.committed || snap.ok === false);
    const escalation = (finalTask.status === 'needs_human' && finalTask.ci_round >= 2 && finalTask.error_code !== 'SNAPSHOT_FAILED')
      ? recommendCrossFamilyEscalation(db, finalTask)
      : null;
    if (allowBackfill && finalTask?.batch_id && !['running', 'dispatched', 'finalizing'].includes(finalTask.status) && !isTaskRemoteLeaseActive(finalTask)) {
      shouldBackfillBatch = true;
    }
    return { ...finalTask, ...(includeSnap ? { worktree_commit: snap } : {}), ...(escalation ? { escalation } : {}) };
  } finally {
    await cleanupAttemptLease(db, task.id, cfg, { state, projectDir: task.project_dir, paths: flatFiles });
    if (shouldBackfillBatch && task.batch_id) {
      await dispatchQueuedBatchTasks(db, task.batch_id, { cfg, testExecutor }).catch(() => {});
    }
  }
}

function recommendCrossFamilyEscalation(db, failedTask) {
  const allAgents = listAgents(db);
  const failedAgent = allAgents.find((a) => a.id === failedTask.member);
  const failedFamily = String(failedAgent?.family || '').toLowerCase();
  if (!failedFamily || AMBIGUOUS_FAMILIES.has(failedFamily)) {
    return {
      recommended: false,
      target_member: null,
      reason: `Cannot guarantee cross-family escalation from ${failedAgent ? `ambiguous family "${failedFamily}"` : `unknown member "${failedTask.member}"`}`,
    };
  }
  const exclude = allAgents
    .filter((a) => a.id === failedTask.member || String(a.family || '').toLowerCase() === failedFamily || AMBIGUOUS_FAMILIES.has(String(a.family || '').toLowerCase()))
    .map((a) => a.id);
  const { intent, allowAutoAgy, required_capabilities: caps } = failedTask.constraints ?? {};
  const reqCaps = Array.isArray(caps) ? caps : [];
  try {
    const alt = selectEngine(db, {
      member: 'auto',
      role: failedTask.role || 'implementer',
      intent: intent || 'implement', allowAutoAgy: allowAutoAgy === true,
      requiredCapabilities: reqCaps,
      prompt: failedTask.prompt,
      exclude,
    });
    return { recommended: true, target_member: alt.agent.id, target_family: alt.agent.family, reason: `2-round CI breaker reached on ${failedTask.member}; escalate to alternate family ${alt.agent.id}` };
  } catch {
    return { recommended: false, target_member: null, reason: 'No alternate-family capable implementer currently online' };
  }
}

// Feedback only. A model response never authorizes a merge.
function classifyReview(result, scope, task) {
  if (result.review_status !== 'executed' || !result.executed) return;
  const first = result.review_text?.trim().split(/\r?\n/, 1)[0];
  result.recommendation = ['PASS', 'BLOCK', 'REJECT'].includes(first) ? first : 'unclassified';
  result.ok = result.ok && result.recommendation === 'PASS';
  if (scope.team && task.ci_round >= task.max_ci_rounds && ['BLOCK','REJECT'].includes(result.recommendation)) {
    result.revision_stop = 'MAX_CI_ROUNDS_EXCEEDED';
  }
}

async function reviewDelegate(db, task, { dir, spec, reviewerMember, executeReview, cfg, testExecutor }) {
  const task_id = task.id;
  const key = 'delegate:' + task_id;
  const tracked = kvGet(db, key);
  const scope = { task_id, base_sha: task.base_ref };
  if (tracked?.team) scope.team = tracked.team;
  if (tracked?.previous) scope.previous = tracked.previous;
  let result;
  try {
    const row = db.prepare("SELECT output_json FROM steps WHERE task_id=? AND step_key=? AND status='completed'")
      .get(task_id, 'snapshot:r' + task.ci_round);
    const snapshot = JSON.parse(row?.output_json || 'null');
    if (tracked?.team && tracked.team.base_sha !== task.base_ref) {
      throw makeError('REVIEW_REF_CHANGED', 'Initial planning base no longer matches the implementation.');
    }
    const files = tracked?.team || tracked?.previous ? task.file_set.flat() : null;
    const { base, head } = delegationRange(dir, task, snapshot, files, tracked?.previous);
    scope.head_sha = head;
    if (tracked) kvSetLossless(db, key, { ...scope, review_status: 'in_progress' });
    result = await runBlindReview(db, {
      repoDir: dir, baseRef: base, headRef: head,
      taskId: task_id, reviewerMember, execute: executeReview, testExecutor, cfg,
      spec: tracked ? spec + '\nStart with a line containing only PASS or BLOCK, then give evidence.' : spec,
    });
    delegationRange(dir, task, snapshot);
  } catch (err) {
    result = { ...result, ok: false, review_status: 'failed', error_code: err.code || 'REVIEW_ERROR', error: err.message };
  }
  if (tracked) {
    // Keep the actual verdict, not the packet, implementation prompt or author transcript.
    classifyReview(result, scope, task);
    const { packet, error, ok, ...receipt } = result;
    kvSetLossless(db, key, { ...scope, ...receipt, merge_ready: false });
  }
  return { ...scope, ...result, status: result.review_status };
}

async function reviseOnce(db, original, firstReview, ctx) {
  let created;
  try {
    created = prepareRevision(db, original, firstReview);
    if (!created) return null;
    const next = await executeOrchestratedRun(db, created, {
      allowFailover: false, cfg: ctx.cfg, testExecutor: ctx.testExecutor,
    });
    const done = next.task.status === 'completed';
    const review = done ? await reviewDelegate(db, next.task, ctx) : null;
    return {
      ok: review?.ok === true, task: original, first_review: firstReview, revision: next.task,
      implementation_completed: done, review_status: review?.status ?? 'not_started',
      review, merge_ready: false, merge_status: review?.ok ? 'unverified' : 'blocked',
      weave_preview: done ? previewMergeWithWeave(ctx.dir, next.task.branch_name, ctx.cfg) : null,
    };
  } catch (err) {
    const key = 'delegate:' + original.id;
    const failure = err.code || 'REVISION_FAILED';
    kvSetLossless(db, key, { ...kvGet(db, key), revision_error: failure });
    return { ok: false, task: original, review: firstReview, revision_error: failure,
      revision_task_id: created?.task.id, merge_ready: false, merge_status: 'blocked' };
  }
}

function delegationDirectory({ requestId, repoDir, cfg, prepareTeam, fileSets, verifyCmd, executeReview }) {
  if (requestId !== undefined && (typeof verifyCmd !== 'string' || !verifyCmd.trim() || executeReview !== true)) {
    throw makeError('INVALID_DELEGATE', 'Tracked delegation requires --verify and --execute-review.');
  }
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `delegate requires a git repository: "${dir}"`);
  if (prepareTeam && (!requestId || !fileSets?.length)) {
    throw makeError('INVALID_DELEGATE', 'Team execution needs declared file sets and an ID.');
  }
  if (prepareTeam) validateDeclaredFileSets(fileSets, dir, 'implement', { requireNonEmpty: true });
  return dir;
}

export async function runDelegatePipeline(db, {
  repoDir, prompt, member = 'auto', fileSets = [], verifyCmd = null, spec = '',
  requestId, requiredCapabilities = [], prepareTeam,
  reviewerMember = 'auto', sandboxProfile = null, executeReview = false, cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = delegationDirectory({ requestId, repoDir, cfg, prepareTeam, fileSets, verifyCmd, executeReview });
  const run = await runOrchestratedTask(db, {
    prompt, member, role: 'implementer', intent: 'implement', projectDir: dir,
    fileSets, verifyCmd, sandboxProfile, execute: true, useWorktree: true, cfg, testExecutor,
    requestId, requiredCapabilities, prepareTeam, ...(prepareTeam ? { allowFailover: false } : {}),
    delegation: [reviewerMember, spec, executeReview, ...(prepareTeam ? ['team'] : [])],
  });
  if (run.replayed || run.planning_only) return run;
  return reviewResults(db, run, {
    dir, spec, reviewerMember, executeReview, cfg, testExecutor, prepareTeam, requestId,
  });
}

async function reviewWorker(db, task, ctx) {
  const review = await reviewDelegate(db, task, ctx);
  if (ctx.prepareTeam && !review.revision_stop) {
    const revision = await reviseOnce(db, task, review, ctx);
    if (revision) return { revision, review: revision.review, preview: revision.weave_preview ?? null };
  }
  return { review, preview: previewMergeWithWeave(ctx.dir, task.branch_name, ctx.cfg) };
}

async function reviewResults(db, run, ctx) {
  const allTasks = run.tasks?.length ? run.tasks : [run.task];
  const reviews = [];
  const previews = [];
  const escalations = [];
  const revisions = [];

  for (const t of allTasks) {
    if (t.status === 'needs_human' && t.ci_round >= 2) {
      escalations.push({ task_id: t.id, ...recommendCrossFamilyEscalation(db, t) });
    }
    if (t.status !== 'completed' || !t.branch_name) continue;
    const { revision, review, preview } = await reviewWorker(db, t, ctx);
    if (revision && !run.batch_id) return revision;
    if (revision) revisions.push(revision);
    if (!review) continue;
    reviews.push(review);
    previews.push(preview);
  }

  const result = delegateResult(run, ctx, { allTasks, reviews, previews, escalations, revisions });
  if (!result.ok || !ctx.prepareTeam || allTasks.length < 2) return result;
  const integration = await checkComposition(db, allTasks, ctx.dir, (cmd, sandboxProfile, cwd) =>
    buildVerifyCiRunner(cmd, { sandboxProfile, cfg:ctx.cfg })({worktree_path:cwd}, 2));
  if (integration.cleanup_error || ['failed','checking'].includes(integration.status)) return { ...result, ok:false, merge_status:'blocked', integration };
  return { ...result, integration };
}

function batchOutput(run, allTasks, reviews, previews, revisions) {
  return {
    batch_id: run.batch_id, task_ids: allTasks.map(t => t.id),
    tasks: allTasks, reviews, weave_previews: previews, revisions,
  };
}

function delegateResult(run, { requestId, executeReview }, { allTasks, reviews, previews, escalations, revisions }) {
  const allCompleted = allTasks.every((t) => t.status === 'completed') && revisions.every(r => r.implementation_completed);
  const statuses = new Set(reviews.map((r) => r.status));
  if (reviews.length < allTasks.length) statuses.add('not_started');
  const reviewStatus = statuses.size === 1 ? [...statuses][0] : 'partial';
  // Review text is not a verdict, and a preview is not Tier-2 merge approval.
  const verified = requestId === undefined || reviews.every(r => r.ok === true);
  const ok = allCompleted && verified && reviewStatus === (executeReview ? 'executed' : 'prepared');
  return {
    ok, task: allTasks[0],
    implementation_completed: allCompleted, review_status: reviewStatus,
    merge_ready: false, merge_status: ok && executeReview ? 'unverified' : 'blocked',
    ...(allTasks.length > 1 ? batchOutput(run, allTasks, reviews, previews, revisions) : {}),
    ...(run.worktree_commit ? { worktree_commit: run.worktree_commit } : {}),
    review: reviews[0] || null, weave_preview: previews[0] || null,
    ...(escalations.length ? { escalation: escalations[0], ...(escalations.length > 1 ? { escalations } : {}) } : {}),
  };
}

/**
 * Best-of-N isolated worktree race (Important #12 fixed: Promise.allSettled + guaranteed loser cleanup).
 */
export async function runEngineRace(db, {
  repoDir, prompt, members = ['codex', 'claude'], verifyCmd = null, sandboxProfile = null,
  cfg = resolveRuntimeConfig(), testExecutor = null,
} = {}) {
  const dir = path.resolve(repoDir || cfg.workspaceRoot);
  if (!isGitRepo(dir)) throw makeError('NOT_A_GIT_REPO', `race requires a git repository: "${dir}"`);
  const racers = [...new Set((members || []).filter(Boolean))].slice(0, 3);
  if (racers.length < 2) throw makeError('RACE_MIN_TWO', 'race requires at least 2 distinct engines');

  const ciRunner = buildVerifyCiRunner(verifyCmd, { sandboxProfile, cfg });
  const batchId = `race_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const createdWorktrees = [];

  const settled = await Promise.allSettled(racers.map(async (m) => {
    const t = createTask(db, { prompt, member: m, role: 'implementer', intent: 'implement', projectDir: dir, batchId, pinned: true, verifyCmd, sandboxProfile });
    const wt = createWorktree(dir, { taskId: t.id, member: m, cfg });
    createdWorktrees.push({ taskId: t.id, worktreePath: wt.worktree_path });
    attachTaskWorktree(db, t.id, { worktreePath: wt.worktree_path, branchName: wt.branch_name, baseRef: wt.base_ref });
    const t0 = Date.now();
    const done = await executeTask(db, t.id, { intent: 'implement', ciRunner, testExecutor, cfg, allowFailover: false, sandboxProfile, deferCompletionForSnapshot: true });
    return { member: m, task: done, duration_ms: Date.now() - t0, passed: done.status === 'completed' || done.status === 'finalizing' };
  }));

  const results = settled.map((s, idx) => (s.status === 'fulfilled'
    ? s.value
    : { member: racers[idx], task: null, duration_ms: 0, passed: false, error: s.reason?.message || String(s.reason) }));
  const ranked = [...results].sort((a, b) => (Number(b.passed) - Number(a.passed)) || (a.duration_ms - b.duration_ms));
  let winner = null;
  for (const cand of ranked) {
    if (!cand.passed || !cand.task) continue;
    const { task: finTask, snapshot: snap } = await finalizeCompletedTask(db, cand.task.id, { intent: 'implement', expectedExecGen: cand.task.exec_gen });
    cand.task = finTask;
    if (snap && (snap.committed || snap.ok === false)) cand.worktree_commit = snap;
    cand.passed = finTask.status === 'completed';
    if (cand.passed && !winner) { winner = cand; break; }
  }
  const loserTs = nowIso();
  for (const cand of ranked) {
    if (cand.task && (!winner || cand.task.id !== winner.task?.id) && cand.task.status === 'finalizing') {
      db.prepare("UPDATE tasks SET status = 'cancelled', error_code = 'RACE_LOST', error_message = 'Lost multi-engine race', updated_at = ?, finished_at = ? WHERE id = ? AND status = 'finalizing'")
        .run(loserTs, loserTs, cand.task.id);
      cand.task = getTask(db, cand.task.id);
      cand.passed = false;
    }
  }
  const cleanedLosers = [];
  for (const wt of createdWorktrees) {
    if (winner && wt.taskId === winner.task?.id) continue;
    try {
      removeWorktree(db, { repoDir: dir, worktreePath: wt.worktreePath, deleteBranch: false });
      cleanedLosers.push(wt.taskId);
    } catch { /* preserve dirty loser worktree under Tier-2 safety */ }
  }
  return { ok: Boolean(winner), batch_id: batchId, winner, candidates: ranked, cleaned_loser_worktrees: cleanedLosers };
}
