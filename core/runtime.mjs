import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { assertSafeId, boundedJson, makeError, nowIso, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { REMOTE_ACTIVE_SQL, kvGet, kvSet, kvSetLossless, listAgents, runInTx } from './db.mjs';
import { runEngineTurn, selectEngine, steerEngine } from '../drivers/index.mjs';
import { resolveCodexRequest } from '../drivers/cli.mjs';
import { normLeasePath } from '../adapters/mail.mjs';
import { getActiveChild, getSelfIdentityAsync, isProcessIdentityAliveAsync, killProcessTree, killProcessTreeAsync } from './proc.mjs';
import { validateSandboxPath } from './sandbox.mjs';

export const MAX_CI_ROUNDS = 2;
const MAX_FILE_SET_JSON_BYTES = 262144;
const MAX_CONSTRAINTS_JSON_BYTES = 262144;
export const SERVER_BOOT_ID = `boot_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const ASYNC_REMOTE_DRIVERS = new Set(['dsh-baton', 'muse-tailnet', 'codex-cloud', 'jules-cli', 'dots-github']);
export const NON_SHARED_REMOTE_DRIVERS = new Set(['codex-cloud', 'jules-cli', 'dots-github', 'muse-tailnet']);
const GIB = 1024 * 1024 * 1024;
const LOCAL_MEM_CAP_1_BYTES = 2 * GIB;
const LOCAL_MEM_CAP_2_BYTES = 4 * GIB;
const BREAKER_WINDOW_MS = 5 * 60 * 1000;
const BREAKER_MAX_RESTARTS = 3;
const TERMINAL_STATES = new Set(['completed', 'cancelled']);
const PAUSE_ERROR_CODES = new Set(['REMOTE_WAIT_TIMEOUT', 'REMOTE_NEEDS_HUMAN', 'RATE_LIMITED', 'ENGINE_UNAVAILABLE', 'NO_AVAILABLE_ENGINE', 'CLIENT_UNSUPPORTED']);
const TERMINAL_REMOTE_ERR_CODES = new Set(['MUSE_TASK_FAILED', 'DSH_RUN_FAILED', 'CODEX_CLOUD_FAILED', 'JULES_FAILED']);

export function isDisjointBatchId(batchId) {
  return Boolean(batchId && !String(batchId).startsWith('race_'));
}

export function inspectDeclaredFileSets(fileSets, { projectDir = null, mode = 'read', requireNonEmpty = false } = {}) {
  if (!Array.isArray(fileSets)) {
    return { ok: false, code: 'INVALID_FILE_SET', reason: 'file_sets must be an array of non-empty path arrays', groups: [], flatPaths: [] };
  }
  if (!fileSets.length) {
    return requireNonEmpty
      ? { ok: false, code: 'INVALID_FILE_SET', reason: 'Batch task requires a non-empty file_set declaration', groups: [], flatPaths: [] }
      : { ok: true, code: null, reason: null, groups: [], flatPaths: [] };
  }
  const groups = [];
  const flatPaths = [];
  const flatSeen = new Set();
  for (const group of fileSets) {
    if (!Array.isArray(group) || !group.length) {
      return { ok: false, code: 'INVALID_FILE_SET', reason: 'Each declared file_set must be a non-empty array of valid workspace-relative file paths', groups: [], flatPaths: [] };
    }
    const normGroup = [];
    const groupSeen = new Set();
    for (const f of group) {
      if (typeof f !== 'string' || !f.trim()) {
        return { ok: false, code: 'INVALID_FILE_SET', reason: 'Empty or non-string path is forbidden in file_sets', groups: [], flatPaths: [] };
      }
      if (!normLeasePath(f)) {
        return { ok: false, code: 'INVALID_FILE_SET', reason: `Invalid workspace-relative lease path in file_sets: "${f}"`, groups: [], flatPaths: [] };
      }
      let resolved = f;
      if (projectDir) {
        try {
          resolved = validateSandboxPath(f, projectDir, { mode }).relative;
        } catch (err) {
          return { ok: false, code: err?.code || 'INVALID_FILE_SET', reason: err?.message || `Invalid sandbox path in file_sets: "${f}"`, groups: [], flatPaths: [] };
        }
        if (!normLeasePath(resolved)) {
          return { ok: false, code: 'INVALID_FILE_SET', reason: `Invalid workspace-relative lease path in file_sets: "${f}"`, groups: [], flatPaths: [] };
        }
      }
      const key = normLeasePath(resolved);
      if (!groupSeen.has(key)) { groupSeen.add(key); normGroup.push(resolved); }
      if (!flatSeen.has(key)) { flatSeen.add(key); flatPaths.push(resolved); }
    }
    groups.push(normGroup);
  }
  return { ok: true, code: null, reason: null, groups, flatPaths };
}

function areFileSetsDisjoint(fileSets = []) {
  if (!Array.isArray(fileSets) || fileSets.length < 2) return false;
  const seen = new Set();
  for (const set of fileSets) {
    if (!Array.isArray(set) || set.length === 0) return false;
    for (const raw of set) {
      const norm = normLeasePath(raw);
      if (!norm) return false;
      for (const prev of seen) {
        if (prev === norm || prev.startsWith(`${norm}/`) || norm.startsWith(`${prev}/`)) return false;
      }
    }
    for (const raw of set) seen.add(normLeasePath(raw));
  }
  return true;
}

function isRemoteOnlyAgent(agent) {
  // Shared filesystem access does not turn asynchronous DSH jobs into local CLI processes.
  return ASYNC_REMOTE_DRIVERS.has(agent?.driver) || agent?.driver === 'magpie-api';
}

function sampleFreeMemBytes(freeMemBytes) {
  const raw = typeof freeMemBytes === 'function' ? freeMemBytes() : (freeMemBytes ?? os.freemem());
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : os.freemem();
}

export function resolveLocalConcurrencyCap({ maxConcurrency = 4, freeMemBytes = null, hasLocalWorkers = true } = {}) {
  const requested = Math.max(1, Math.min(8, Number(maxConcurrency) || 4));
  const freeBytes = sampleFreeMemBytes(freeMemBytes);
  if (!hasLocalWorkers) {
    return {
      scope: 'remote_only',
      applied: false,
      requested_max_concurrency: requested,
      effective_max_concurrency: requested,
      limit: null,
      free_mem_bytes: freeBytes,
    };
  }
  const limit = freeBytes < LOCAL_MEM_CAP_1_BYTES ? 1 : (freeBytes < LOCAL_MEM_CAP_2_BYTES ? 2 : null);
  const effective = limit !== null ? Math.min(requested, limit) : requested;
  return {
    scope: 'local',
    applied: effective < requested,
    requested_max_concurrency: requested,
    effective_max_concurrency: effective,
    limit,
    free_mem_bytes: freeBytes,
  };
}

export function planExecution(db, {
  prompt = '', member = 'auto', role = 'implementer', intent = 'implement', allowAutoAgy = false,
  fileSets = [], requiredCapabilities = [], leasesAvailable = true,
  projectDir = null, maxConcurrency = 4, freeMemBytes = null,
} = {}) {
  const fsCheck = inspectDeclaredFileSets(fileSets === undefined ? [] : fileSets, {
    projectDir, mode: intent === 'implement' ? 'write' : 'read', requireNonEmpty: false,
  });
  if (!fsCheck.ok) {
    throw makeError(fsCheck.code || 'INVALID_FILE_SET', fsCheck.reason, { status_code: 400 });
  }
  const normSets = fsCheck.groups;
  const disjoint = areFileSetsDisjoint(normSets);
  if (!disjoint || !leasesAvailable) {
    const chosen = selectEngine(db, { member, role, intent, allowAutoAgy, requiredCapabilities, prompt });
    return {
      mode: 'single_agent',
      reason: normSets.length < 2
        ? 'default_single_agent'
        : (!disjoint ? 'overlapping_file_sets_collapsed_to_single_agent' : 'mail_leases_unavailable'),
      domain: chosen.domain || null,
      required_capabilities: requiredCapabilities,
      workers: [{ index: 0, member: chosen.agent.id, family: chosen.agent.family, routing: chosen.routing, pinned: Boolean(member && member !== 'auto'), files: fsCheck.flatPaths }],
      prompt_preview: String(prompt || '').slice(0, 120),
    };
  }

  const isPinned = Boolean(member && member !== 'auto');
  const pinnedPick = isPinned ? selectEngine(db, { member, role, intent, allowAutoAgy, requiredCapabilities, prompt }) : null;
  const workers = [];
  const workerAgents = [];
  let used = [];
  for (let i = 0; i < normSets.length; i += 1) {
    let pick;
    if (pinnedPick) {
      pick = pinnedPick;
    } else {
      try { pick = selectEngine(db, { member: 'auto', role, intent, allowAutoAgy, exclude: used, requiredCapabilities, prompt }); }
      catch {
        used = [];
        pick = selectEngine(db, { member: 'auto', role, intent, allowAutoAgy, requiredCapabilities, prompt });
      }
      used.push(pick.agent.id);
    }
    workerAgents.push(pick.agent);
    workers.push({ index: i, member: pick.agent.id, family: pick.agent.family, routing: pick.routing, pinned: isPinned, files: normSets[i] });
  }
  const hasLocalWorkers = workerAgents.some((a) => !isRemoteOnlyAgent(a));
  const memoryCap = resolveLocalConcurrencyCap({ maxConcurrency, freeMemBytes, hasLocalWorkers });
  return {
    mode: 'parallel_disjoint',
    reason: 'disjoint_file_sets_with_leases',
    max_concurrency: memoryCap.effective_max_concurrency,
    memory_cap: memoryCap,
    required_capabilities: requiredCapabilities,
    workers,
  };
}

function checkRestartCircuitBreakerRaw(db, scopeKey, { maxRestarts = BREAKER_MAX_RESTARTS, windowMs = BREAKER_WINDOW_MS } = {}) {
  const key = `breaker:${scopeKey}`;
  const cutoff = Date.now() - windowMs;
  const stamps = (kvGet(db, key, []) || []).filter((t) => Number(t) > cutoff);
  if (stamps.length >= maxRestarts) return { tripped: true, count: stamps.length, max: maxRestarts, window_ms: windowMs, stamp: null };
  const stamp = Date.now();
  stamps.push(stamp);
  kvSet(db, key, stamps);
  return { tripped: false, count: stamps.length, max: maxRestarts, stamp };
}

function refundRestartCircuitBreakerRaw(db, scopeKey, stamp) {
  if (stamp === null || stamp === undefined) return;
  const key = `breaker:${scopeKey}`;
  const stamps = kvGet(db, key, []);
  if (!Array.isArray(stamps) || !stamps.length) return;
  const idx = stamps.lastIndexOf(stamp);
  if (idx === -1) return;
  const next = stamps.slice();
  next.splice(idx, 1);
  kvSet(db, key, next);
}

function checkRestartCircuitBreaker(db, scopeKey, opts) {
  return runInTx(db, () => checkRestartCircuitBreakerRaw(db, scopeKey, opts));
}

const ALLOWED_CONSTRAINT_PATCH_KEYS = new Set([
  'verify_cmd', 'sandbox_profile', 'intent', 'remote_intent', 'remote_intent_external_id',
]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function writeTaskConstraints(db, taskId, obj) {
  kvSetLossless(db, `constraints:${taskId}`, obj, { maxBytes: MAX_CONSTRAINTS_JSON_BYTES, errorCode: 'CONSTRAINTS_TOO_LARGE' });
}

export function validateTaskConstraintsPayload(baseConstraints = {}, patch = {}) {
  const base = (baseConstraints && typeof baseConstraints === 'object' && !Array.isArray(baseConstraints)) ? baseConstraints : {};
  const nextPatch = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
  for (const key of Object.keys(nextPatch)) {
    if (!ALLOWED_CONSTRAINT_PATCH_KEYS.has(key)) {
      throw makeError('IMMUTABLE_CONSTRAINT_FIELD', `Constraint field "${key}" cannot be modified via constraintPatch`, { status_code: 400 });
    }
  }
  const merged = { ...base, ...nextPatch };
  if (Object.hasOwn(base, 'file_set_sha256')) merged.file_set_sha256 = base.file_set_sha256;
  const bytes = Buffer.byteLength(JSON.stringify(merged), 'utf8');
  if (bytes > MAX_CONSTRAINTS_JSON_BYTES) {
    throw makeError('CONSTRAINTS_TOO_LARGE', `Execution constraints (${bytes} bytes) exceed maximum ${MAX_CONSTRAINTS_JSON_BYTES} bytes`, { status_code: 400 });
  }
  return merged;
}

function parsePersistedConstraints(db, taskId) {
  const row = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(`constraints:${taskId}`);
  if (!row) return { constraints: {}, constraints_corrupt: false, has_constraints_row: false };
  const parsed = safeJsonParse(row.value_json, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed._truncated === true) {
    return { constraints: {}, constraints_corrupt: true, has_constraints_row: true };
  }
  return { constraints: parsed, constraints_corrupt: false, has_constraints_row: true };
}

// Resolve routing before the transaction. Bind every row, its constraints and
// the request together, before enabling any work in a parallel assignment.
export function createTaskBatch(db, entries, register, maxConcurrency) {
  const batchId = entries[0]?.batchId;
  if (entries.length < 2 || !isDisjointBatchId(batchId) || entries.some(e => e.batchId !== batchId)) {
    throw makeError('INVALID_BATCH', 'Expected at least two assignments in one batch.');
  }
  const writes = entries.map(entry => prepareTaskInsert(db, entry));
  return runInTx(db, () => {
    // Do not enable work, or duplicate verify_cmd, until the owner starts this batch.
    kvSetLossless(db, 'batch:' + batchId, {
      max_concurrency: maxConcurrency || 4, execution_enabled: false,
    }, { maxBytes: 4096 });
    const tasks = writes.map(insert => insert());
    register?.bindBatch(tasks);
    return tasks;
  });
}

export function createTask(db, options, registerRequest = null) {
  return runInTx(db, prepareTaskInsert(db, options, registerRequest));
}

function taskFiles(fileSets, resolvedProjectDir, intent, batchId) {
  const fsCheck = inspectDeclaredFileSets(fileSets === undefined ? [] : fileSets, {
    projectDir: resolvedProjectDir,
    mode: intent === 'implement' ? 'write' : 'read',
    requireNonEmpty: isDisjointBatchId(batchId),
  });
  if (!fsCheck.ok) {
    throw makeError(fsCheck.code || 'INVALID_FILE_SET', fsCheck.reason, { status_code: 400 });
  }
  const fileSetJson = JSON.stringify(fsCheck.groups);
  if (Buffer.byteLength(fileSetJson, 'utf8') > MAX_FILE_SET_JSON_BYTES) {
    throw makeError('FILE_SET_TOO_LARGE', `file_sets payload (${Buffer.byteLength(fileSetJson, 'utf8')} bytes) exceeds maximum ${MAX_FILE_SET_JSON_BYTES} bytes`, { status_code: 400 });
  }
  return fileSetJson;
}

function prepareTaskInsert(db, {
  id = null, title = '', prompt = '', member = 'auto', role = 'implementer', intent = 'implement', allowAutoAgy = false,
  projectDir = process.cwd(), fileSets = [], requiredCapabilities = [], worktreePath = null,
  branchName = null, baseRef = null, batchId = null, parentId = null, maxCiRounds = MAX_CI_ROUNDS,
  pinned = null, verifyCmd = null, sandboxProfile = null, wantWorktree = false,
} = {}, registerRequest = null) {
  const taskId = id ? assertSafeId(id, 'task_id') : `t_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const isPinned = pinned !== null ? Boolean(pinned) : Boolean(member && member !== 'auto');
  const chosen = selectEngine(db, {
    member: isPinned ? member : 'auto', preferredMember: member, role, intent, allowAutoAgy, requiredCapabilities, prompt,
  });
  const now = nowIso();
  const cappedCi = Math.max(1, Math.min(MAX_CI_ROUNDS, Number(maxCiRounds) || MAX_CI_ROUNDS));
  const resolvedProjectDir = path.resolve(projectDir);
  const fileSetJson = taskFiles(fileSets, resolvedProjectDir, intent, batchId);
  const constraintsObj = {
    intent, role, required_capabilities: requiredCapabilities,
    allowAutoAgy, original_member: chosen.agent.id, pinned: isPinned, engine_input_version: 2,
    file_set_sha256: sha256Hex(fileSetJson),
    ...(wantWorktree ? { want_worktree: true } : {}),
    ...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
    ...(sandboxProfile ? { sandbox_profile: sandboxProfile } : {}),
  };
  const constraintsBytes = Buffer.byteLength(JSON.stringify(constraintsObj), 'utf8');
  if (constraintsBytes > MAX_CONSTRAINTS_JSON_BYTES) {
    throw makeError('CONSTRAINTS_TOO_LARGE', `Execution constraints (${constraintsBytes} bytes) exceed maximum ${MAX_CONSTRAINTS_JSON_BYTES} bytes`, { status_code: 400 });
  }

  return () => {
    const prior = registerRequest?.(taskId);
    if (prior) return prior;
    db.prepare(`INSERT INTO tasks
      (id, title, prompt, member, role, project_dir, status, parent_id, batch_id, worktree_path, branch_name, base_ref, file_set_json, boot_id, owner_pid, ci_round, max_ci_rounds, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(taskId, String(title || prompt.slice(0, 80)), String(prompt || ''), chosen.agent.id, role, path.resolve(projectDir), parentId, batchId, worktreePath, branchName, baseRef, fileSetJson, SERVER_BOOT_ID, process.pid, cappedCi, now, now);
    writeTaskConstraints(db, taskId, constraintsObj);
    return getTask(db, taskId);
  };
}

export function attachTaskWorktree(db, taskId, { worktreePath, branchName, baseRef, expectedExecGen = null }) {
  const upd = expectedExecGen !== null && expectedExecGen !== undefined
    ? db.prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, base_ref = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled') AND exec_gen = ?")
      .run(worktreePath || null, branchName || null, baseRef || null, nowIso(), taskId, Number(expectedExecGen))
    : db.prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, base_ref = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
      .run(worktreePath || null, branchName || null, baseRef || null, nowIso(), taskId);
  if (upd.changes !== 1) {
    throw makeError('TASK_OWNERSHIP_LOST', `Cannot attach worktree to task "${taskId}" (task cancelled or generation changed)`, { status_code: 409 });
  }
  return getTask(db, taskId);
}

function parsePersistedFileSet(rawJson, { batchId = null, constraints = null, constraintsCorrupt = false, hasConstraintsRow = false } = {}) {
  const needNonEmpty = isDisjointBatchId(batchId);
  if (typeof rawJson !== 'string') {
    return { file_set: [], file_set_corrupt: true };
  }
  // P24-M01: Require valid 64-hex creation digest for all modern tasks (and disallow unauthenticated non-empty file_set on legacy rows)
  if (hasConstraintsRow && !constraintsCorrupt) {
    const digest = constraints?.file_set_sha256;
    if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest) || sha256Hex(rawJson) !== digest) {
      return { file_set: [], file_set_corrupt: true };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { file_set: [], file_set_corrupt: true };
  }
  const check = inspectDeclaredFileSets(parsed, { requireNonEmpty: needNonEmpty });
  if (!check.ok) return { file_set: [], file_set_corrupt: true };
  if (!hasConstraintsRow && parsed.length > 0) {
    return { file_set: [], file_set_corrupt: true };
  }
  return { file_set: parsed, file_set_corrupt: false };
}

export function quarantineCorruptFileSet(db, taskId, expectedExecGen = null, reason = 'Task file_set_json corrupted or diverged from creation digest') {
  const sql = expectedExecGen !== null && expectedExecGen !== undefined
    ? "UPDATE tasks SET status = 'needs_human', exec_gen = exec_gen + 1, pid = NULL, pid_start_time = NULL, error_code = 'CORRUPT_FILE_SET', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('created', 'orphaned', 'ci_failed', 'failed') AND exec_gen = ? AND remote_active = 0"
    : "UPDATE tasks SET status = 'needs_human', exec_gen = exec_gen + 1, pid = NULL, pid_start_time = NULL, error_code = 'CORRUPT_FILE_SET', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('created', 'orphaned', 'ci_failed', 'failed') AND remote_active = 0";
  const args = expectedExecGen !== null && expectedExecGen !== undefined
    ? [String(reason).slice(0, 400), nowIso(), taskId, Number(expectedExecGen)]
    : [String(reason).slice(0, 400), nowIso(), taskId];
  return db.prepare(sql).run(...args).changes === 1;
}

function projectRemote(row) {
  const { effective_active } = row;
  delete row.effective_active;
  if (row.remote_active !== effective_active) {
    row.remote_active_stored = row.remote_active;
    row.remote_active = effective_active;
  }
}

export function getTask(db, taskId) {
  const row = db.prepare(`SELECT *, ${REMOTE_ACTIVE_SQL} AS effective_active FROM tasks WHERE id = ?`).get(taskId);
  if (!row) return null;
  projectRemote(row);
  const steps = db.prepare('SELECT * FROM steps WHERE task_id = ? ORDER BY rowid ASC').all(taskId)
    .map((s) => ({ ...s, output: safeJsonParse(s.output_json, {}) }));
  const { constraints, constraints_corrupt, has_constraints_row } = parsePersistedConstraints(db, taskId);
  const { file_set, file_set_corrupt } = parsePersistedFileSet(row.file_set_json, {
    batchId: row.batch_id,
    constraints,
    constraintsCorrupt: constraints_corrupt,
    hasConstraintsRow: has_constraints_row,
  });
  return {
    ...row, file_set, ...(file_set_corrupt ? { file_set_corrupt: true } : {}),
    constraints, ...(constraints_corrupt ? { constraints_corrupt: true } : {}), steps,
  };
}

export function listTasks(db, { status = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = status
    ? db.prepare(`SELECT *, ${REMOTE_ACTIVE_SQL} AS effective_active FROM tasks WHERE status = ? ORDER BY updated_at DESC LIMIT ?`).all(status, cap)
    : db.prepare(`SELECT *, ${REMOTE_ACTIVE_SQL} AS effective_active FROM tasks ORDER BY updated_at DESC LIMIT ?`).all(cap);
  return rows.map((r) => {
    projectRemote(r);
    const { constraints, constraints_corrupt, has_constraints_row } = parsePersistedConstraints(db, r.id);
    const { file_set, file_set_corrupt } = parsePersistedFileSet(r.file_set_json, {
      batchId: r.batch_id,
      constraints,
      constraintsCorrupt: constraints_corrupt,
      hasConstraintsRow: has_constraints_row,
    });
    return { ...r, file_set, ...(file_set_corrupt ? { file_set_corrupt: true } : {}) };
  });
}

function assertFenceHolds(db, taskId, fence) {
  if (!fence) return;
  const allowedStatuses = Array.isArray(fence.allowedStatuses) && fence.allowedStatuses.length ? fence.allowedStatuses : ['running'];
  const row = db.prepare('SELECT status, exec_gen, boot_id, owner_pid, owner_pid_start_time, file_set_json FROM tasks WHERE id = ?').get(taskId);
  const ownerOk = fence.checkOwner === false
    || (row && row.boot_id === fence.bootId && row.owner_pid === fence.ownerPid && (row.owner_pid_start_time ?? null) === (fence.ownerStartTime ?? null));
  const same = row
    && allowedStatuses.includes(row.status)
    && Number(row.exec_gen || 0) === Number(fence.execGen)
    && ownerOk;
  if (!same) {
    throw makeError('TASK_OWNERSHIP_LOST', `Lost execution ownership of task "${taskId}" (fencing generation ${fence.execGen})`, { status_code: 409 });
  }
  // P23-H02: Enforce claimed file_set_json snapshot on every fenced transaction (including pre-exec & 429 failover)
  if (fence.fileSetJson !== undefined && row.file_set_json !== fence.fileSetJson) {
    throw makeError('FILE_SET_CHANGED', `Task "${taskId}" file_set_json changed concurrently during fenced execution`, { status_code: 409 });
  }
}

function engineStepInput(task, stepKey, agent, intent, requested, sessionId) {
  const tail = { intent, round: task.ci_round, member: agent.id };
  if (task.constraints?.engine_input_version !== 2) return { prompt: task.prompt, ...tail };
  const route = { v: 2, driver: agent.driver, requested };
  const common = { prompt_sha256: sha256Hex(task.prompt), ...tail };
  if (agent.driver !== 'codex-cli' || !sessionId) return { ...route, ...common };

  // A fresh step can finish and persist its OUTPUT session before the task finishes.
  // Reconstruct its original input only for an exact completed-step digest match.
  const prior = task.steps.find(s => s.step_key === stepKey && s.status === 'completed');
  const original = prior?.output?.model_route?.requested;
  if (original?.model && prior.output.session_id === sessionId) {
    const fresh = { ...route, requested: original, ...common };
    if (sha256Hex(boundedJson(fresh, 16384)) === prior.input_hash) return fresh;
  }
  return { ...route, resume_session_id: sessionId, ...common };
}

function stepOutputJson(kind, driver, out) {
  const maxBytes = 32768;
  if (kind !== 'engine_turn' || driver !== 'codex-cli' || out?.pending_remote || !out?.model_route) {
    return boundedJson(out, maxBytes);
  }
  // Generic boundedJson would replace all structured fields with an opaque preview.
  // Keep a resumable Codex receipt even for long multi-byte or JSON-escaped output.
  const json = JSON.stringify(out);
  const bytes = Buffer.byteLength(json);
  if (bytes <= maxBytes) return json;
  const receipt = {
    ok: out.ok, model_route: out.model_route, session_id: out.session_id,
    sandbox_enforcement: out.sandbox_enforcement, _truncated: true, original_bytes: bytes,
    text: String(out.text || '').slice(0, 4096),
  };
  return boundedJson(receipt, maxBytes);
}

export async function runDurableStep(db, taskId, stepKey, kind, inputObj, fn, { fence = null, allowReplay = true, driver = null } = {}) {
  const inputHash = sha256Hex(boundedJson(inputObj || {}, 16384));
  if (fence) assertFenceHolds(db, taskId, fence);
  const existing = db.prepare('SELECT * FROM steps WHERE task_id = ? AND step_key = ?').get(taskId, stepKey);
  let blockedByActiveRemote = !allowReplay;
  if (!blockedByActiveRemote && kind === 'engine_turn' && existing && existing.status === 'completed' && existing.input_hash === inputHash) {
    // H7-02-B: Never replay a stale completed engine_turn cache when a newer remote execution is still active/dispatched!
    const tState = db.prepare('SELECT remote_active FROM tasks WHERE id = ?').get(taskId);
    const otherActive = db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND kind = 'engine_turn' AND status IN ('dispatched', 'running') AND id != ? LIMIT 1").get(taskId, existing.id);
    if (Number(tState?.remote_active || 0) === 1 || otherActive) blockedByActiveRemote = true;
  }
  if (!blockedByActiveRemote && existing && existing.status === 'completed' && existing.input_hash === inputHash) {
    return {
      replayed: true,
      output: safeJsonParse(existing.output_json, {}),
      step_id: existing.id,
      step_key: existing.step_key,
      attempts: Number(existing.attempts || 0),
      input_hash: existing.input_hash,
    };
  }

  const owner = await getSelfIdentityAsync();
  const stepExecGen = fence ? Number(fence.execGen || 0) : 0;
  const { stepId, myAttempt } = runInTx(db, () => {
    assertFenceHolds(db, taskId, fence);
    const cur = db.prepare('SELECT * FROM steps WHERE task_id = ? AND step_key = ?').get(taskId, stepKey);
    const id = cur?.id || `stp_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const now = nowIso();
    if (cur) {
      const nextAtt = Number(cur.attempts || 0) + 1;
      db.prepare("UPDATE steps SET status = 'running', input_hash = ?, owner_pid = ?, owner_pid_start_time = ?, exec_gen = ?, attempts = ?, started_at = ?, finished_at = NULL WHERE id = ?")
        .run(inputHash, owner.pid, owner.start_time, stepExecGen, nextAtt, now, id);
      return { stepId: id, myAttempt: nextAtt };
    }
    db.prepare("INSERT INTO steps (id, task_id, step_key, kind, status, input_hash, output_json, owner_pid, owner_pid_start_time, exec_gen, attempts, started_at) VALUES (?, ?, ?, ?, 'running', ?, '{}', ?, ?, ?, 1, ?)")
      .run(id, taskId, stepKey, kind, inputHash, owner.pid, owner.start_time, stepExecGen, now);
    return { stepId: id, myAttempt: 1 };
  });

  const ownerFence = fence ? { ...fence, fileSetJson: undefined } : null;
  try {
    const out = await fn({
      setPid: (pid, pidStartTime) => {
        runInTx(db, () => {
          try { assertFenceHolds(db, taskId, ownerFence); } catch { return; }
          const sUpd = db.prepare("UPDATE steps SET pid = ?, pid_start_time = ?, owner_pid = ?, owner_pid_start_time = ? WHERE id = ? AND status = 'running' AND attempts = ?")
            .run(pid, pidStartTime, owner.pid, owner.start_time, stepId, myAttempt);
          if (sUpd.changes !== 1) return;
          if (fence) {
            db.prepare("UPDATE tasks SET pid = ?, pid_start_time = ?, boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
              .run(pid, pidStartTime, fence.bootId, fence.ownerPid, fence.ownerStartTime, nowIso(), taskId, fence.execGen);
          } else {
            db.prepare("UPDATE tasks SET pid = ?, pid_start_time = ?, boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, updated_at = ? WHERE id = ? AND status = 'running'")
              .run(pid, pidStartTime, SERVER_BOOT_ID, owner.pid, owner.start_time, nowIso(), taskId);
          }
        });
      },
      setExternalRef: ({ external_id = null, session_id = null } = {}) => {
        runInTx(db, () => {
          // P24-H01: Separate remote dispatch receipt attribution (owner/exec_gen/step/attempt) from file_set drift so accepted remote jobs are NEVER dropped or re-sent
          try { assertFenceHolds(db, taskId, ownerFence); } catch { return; }
          const stillActiveStep = db.prepare("SELECT 1 FROM steps WHERE id = ? AND status = 'running' AND attempts = ?").get(stepId, myAttempt);
          if (!stillActiveStep) return;
          const activateRemote = external_id ? 1 : 0;
          if (fence) {
            db.prepare("UPDATE tasks SET external_id = COALESCE(?, external_id), remote_active = CASE WHEN ? = 1 THEN 1 ELSE remote_active END, session_id = COALESCE(?, session_id), updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
              .run(external_id, activateRemote, session_id, nowIso(), taskId, fence.execGen);
          } else {
            db.prepare("UPDATE tasks SET external_id = COALESCE(?, external_id), remote_active = CASE WHEN ? = 1 THEN 1 ELSE remote_active END, session_id = COALESCE(?, session_id), updated_at = ? WHERE id = ? AND status = 'running'")
              .run(external_id, activateRemote, session_id, nowIso(), taskId);
          }
          if (external_id) bindRemoteIntentForExternalId(db, taskId, external_id, inputObj?.intent || null);
        });
      },
    });
    const doneAt = nowIso();
    const nextStepStatus = out?.pending_remote ? 'dispatched' : 'completed';
    runInTx(db, () => {
      // P24-H01: When a remote turn is already accepted & pending_remote, preserve pollable 'dispatched' step even if file_set drifted mid-flight
      assertFenceHolds(db, taskId, (kind === 'engine_turn' && nextStepStatus === 'dispatched') ? ownerFence : fence);
      if (kind === 'engine_turn' && (nextStepStatus === 'dispatched' || nextStepStatus === 'completed')) {
        db.prepare("UPDATE steps SET status = 'superseded', finished_at = ? WHERE task_id = ? AND kind = 'engine_turn' AND status = 'dispatched' AND id != ?")
          .run(doneAt, taskId, stepId);
        // H7-02-A: Atomically clear remote_active=0 in the same tx as non-pending engine_turn completion (zero crash window!)
        if (nextStepStatus === 'completed') {
          if (fence) {
            db.prepare("UPDATE tasks SET remote_active = 0, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
              .run(doneAt, taskId, fence.execGen);
          } else {
            db.prepare("UPDATE tasks SET remote_active = 0, updated_at = ? WHERE id = ? AND status = 'running'")
              .run(doneAt, taskId);
          }
        }
      }
      db.prepare("UPDATE steps SET status = ?, output_json = ?, pid = NULL, pid_start_time = NULL, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running' AND attempts = ?")
        .run(nextStepStatus, stepOutputJson(kind, driver, out), nextStepStatus, doneAt, stepId, myAttempt);
    });
    return { replayed: false, output: out, step_id: stepId, step_key: stepKey, attempts: myAttempt, input_hash: inputHash };
  } catch (err) {
    if (err?.code !== 'TASK_OWNERSHIP_LOST') {
      runInTx(db, () => {
        // Keep step state clean even when FILE_SET_CHANGED aborts a step we still own
        try { assertFenceHolds(db, taskId, ownerFence); } catch { return; }
        db.prepare("UPDATE steps SET status = 'failed', output_json = ?, pid = NULL, pid_start_time = NULL, finished_at = ? WHERE id = ? AND status = 'running' AND attempts = ?")
          .run(boundedJson({
            error_code: err.code || 'STEP_FAILED',
            error_message: err.message,
            ...(err?.model_route ? { model_route: err.model_route } : {}),
          }, 4096), nowIso(), stepId, myAttempt);
      });
    }
    throw err;
  }
}

function recordTaskFailure(db, taskId, err, { canFailover = true, remoteFrozen = false, externalId = null, agentId = null, fence = null } = {}) {
  const isModelMismatch = err?.code === 'MODEL_MISMATCH';
  const is429 = !isModelMismatch && Boolean(err?.is429);
  const nextSt = (is429 || PAUSE_ERROR_CODES.has(err?.code)) ? 'needs_human' : 'failed';
  let msg = String(err.message || '').slice(0, 500);
  if (remoteFrozen) {
    msg = `Remote job "${externalId || 'dispatched'}" already dispatched on "${agentId || 'unknown'}"; refusing failover (re-attach via resume): ${String(err.message || '').slice(0, 320)}`;
  } else if (is429 && !canFailover) {
    msg = `Pinned engine "${agentId || 'unknown'}" rate-limited (cooldown until ${err.cooldown?.until_at || 'n/a'}; pass allow_failover=true or member="auto" to switch): ${String(err.message || '').slice(0, 320)}`;
  }
  const ts = nowIso();
  const clearRemoteActive = TERMINAL_REMOTE_ERR_CODES.has(err.code) ? 1 : 0;
  const errCode = is429 ? 'RATE_LIMITED' : (err.code || 'EXEC_FAILED');
  if (fence) {
    db.prepare("UPDATE tasks SET status = ?, remote_active = CASE WHEN ? = 1 THEN 0 ELSE remote_active END, pid = NULL, pid_start_time = NULL, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
      .run(nextSt, clearRemoteActive, errCode, msg, ts, nextSt, ts, taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime);
  } else {
    db.prepare("UPDATE tasks SET status = ?, remote_active = CASE WHEN ? = 1 THEN 0 ELSE remote_active END, pid = NULL, pid_start_time = NULL, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running'")
      .run(nextSt, clearRemoteActive, errCode, msg, ts, nextSt, ts, taskId);
  }
  return getTask(db, taskId);
}

export function isSnapshotRetryEligible(task) {
  return Boolean(task && (task.status === 'finalizing' || (task.status === 'needs_human' && task.error_code === 'SNAPSHOT_FAILED')));
}

export function isCiCapReached(task) {
  if (!task || isSnapshotRetryEligible(task)) return false;
  const maxRounds = Math.min(MAX_CI_ROUNDS, Number(task.max_ci_rounds) || MAX_CI_ROUNDS);
  return Number(task.ci_round || 0) >= maxRounds && ['ci_failed', 'needs_human', 'failed', 'orphaned'].includes(task.status);
}

function bindRemoteIntentForExternalId(db, taskId, externalId, intent = null) {
  if (!externalId) return;
  const { constraints, constraints_corrupt } = parsePersistedConstraints(db, taskId);
  if (constraints_corrupt) return;
  if (constraints.remote_intent_external_id === externalId && constraints.remote_intent) return;
  const boundIntent = intent || constraints.intent || 'implement';
  const next = { ...constraints, remote_intent: boundIntent, remote_intent_external_id: externalId };
  try { writeTaskConstraints(db, taskId, next); } catch { /* never fail on oversized constraints */ }
}

export function resolveBoundRemoteIntent(task, externalId = null, fallbackIntent = 'implement') {
  const ext = externalId || task?.external_id || null;
  const c = task?.constraints || {};
  const bound = (ext && c.remote_intent_external_id === ext && c.remote_intent) ? c.remote_intent : null;
  if (bound === 'implement' || c.intent === 'implement' || fallbackIntent === 'implement') return 'implement';
  return bound || fallbackIntent || c.intent || 'implement';
}

export function hasActiveRemoteExecution(db, task, driver = null) {
  if (!task || task.status === 'finalizing' || !task.external_id) return false;
  if (task.status === 'dispatched') return true;
  const curGen = Number(task.exec_gen || 0);
  // H7-02-A: On a running task, current-gen completion or current-gen active local CI overrides stale remote_active=1
  if (task.status === 'running') {
    const activeCi = db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND kind = 'ci_check' AND status = 'running' AND exec_gen = ? LIMIT 1").get(task.id, curGen);
    if (activeCi) return false;
    const completedCurrent = db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND kind IN ('engine_turn', 'ci_check') AND status = 'completed' AND exec_gen = ? LIMIT 1").get(task.id, curGen);
    if (completedCurrent) return false;
  }
  if (Number(task.remote_active || 0) === 1) return true;
  const effDriver = driver || listAgents(db).find((a) => a.id === task.member)?.driver || '';
  if (task.status !== 'running' || !ASYNC_REMOTE_DRIVERS.has(effDriver)) return false;
  const activeEngine = db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND kind = 'engine_turn' AND status IN ('running', 'dispatched') AND exec_gen = ? LIMIT 1").get(task.id, curGen);
  if (activeEngine) return true;
  const completedEngine = db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND kind = 'engine_turn' AND status = 'completed' LIMIT 1").get(task.id);
  return !completedEngine;
}

function assertTaskResumable(db, task) {
  if (TERMINAL_STATES.has(task.status)) {
    throw makeError('TASK_ALREADY_TERMINAL', `Task "${task.id}" is already ${task.status} and cannot be re-executed`, { status_code: 409 });
  }
  if (task.status === 'finalizing') {
    const ownedHere = !task.owner_pid || (task.owner_pid === process.pid && task.boot_id === SERVER_BOOT_ID);
    if (ownedHere) {
      throw makeError('TASK_ALREADY_RUNNING', `Task "${task.id}" is actively finalizing`, { status_code: 409 });
    }
    return { canReattachRemote: false, canRetryFinalizing: true };
  }
  const canReattachRemote = task.status === 'running' && task.boot_id && task.boot_id !== SERVER_BOOT_ID && hasActiveRemoteExecution(db, task);
  if (task.status === 'running' && !canReattachRemote) {
    throw makeError('TASK_ALREADY_RUNNING', `Task "${task.id}" is already running`, { status_code: 409 });
  }
  return { canReattachRemote, canRetryFinalizing: false };
}

export async function assertTaskResumableLive(db, task, { isAlive = isProcessIdentityAliveAsync } = {}) {
  const { canReattachRemote, canRetryFinalizing } = assertTaskResumable(db, task);
  if ((canReattachRemote || canRetryFinalizing) && task.owner_pid && task.owner_pid !== process.pid) {
    const ownerAlive = await isAlive(task.owner_pid, task.owner_pid_start_time, { failSafeOnProbeError: true });
    if (ownerAlive) {
      throw makeError('TASK_ALREADY_RUNNING', `Task "${task.id}" is actively owned by live process PID=${task.owner_pid}`, { status_code: 409 });
    }
  }
  return { canReattachRemote, canRetryFinalizing };
}

/**
 * CAS-protected execution with monotonic `exec_gen` fencing (H-02 atomic CI cap check + claim CAS,
 * H-07 owner-bound step/CI writes, H-09 mid-turn external_id failover freeze, H-10 finalizing stage,
 * N-02 non-shared remote cloud safety).
 */
function classifyFencedWrite(db, taskId, fence, writeFn, onDriftFn) {
  return runInTx(db, () => {
    const ownerFence = fence ? { ...fence, fileSetJson: undefined } : null;
    try {
      assertFenceHolds(db, taskId, ownerFence);
    } catch {
      return { kind: 'lost_ownership' };
    }
    try {
      assertFenceHolds(db, taskId, fence);
    } catch (err) {
      if (err?.code === 'FILE_SET_CHANGED') {
        onDriftFn();
        return { kind: 'corrupt_file_set' };
      }
      return { kind: 'lost_ownership' };
    }
    const ok = writeFn();
    if (ok) return { kind: 'ok' };
    return { kind: 'lost_ownership' };
  });
}

export function isTeamWebTurn(task) {
  return task?.constraints?.required_capabilities?.includes('web_browser') &&
    /^goal\/.+\/answer-\d+$/.test(task.title);
}

function assertTurnOwner(task, cfg) {
  const bound = cfg.teamAnswer;
  if (isTeamWebTurn(task) && (bound?.task !== task.id || task.status !== 'created' || bound.id !== task.member ||
      bound.dir !== task.project_dir || bound.prompt !== task.prompt)) {
    throw makeError('WEB_ANSWER_INSPECTION_ONLY', 'A team web turn cannot be restarted.');
  }
}

export async function executeTask(db, taskId, {
  intent = null, approvalId = null, dryRun = false, ciRunner = null, ciRunnerFactory = null, testExecutor = null,
  cfg = resolveRuntimeConfig(), allowFailover = null, sandboxProfile = null,
  constraintPatch = null, expectedSnapshot = null, deferCompletionForSnapshot = false,
  isAlive = isProcessIdentityAliveAsync, beforeEngine = null,
} = {}) {
  const initialTask = getTask(db, taskId);
  if (!initialTask) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  if (initialTask.file_set_corrupt) {
    quarantineCorruptFileSet(db, taskId, initialTask.exec_gen);
    throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has corrupted or invalid file_set_json and cannot execute safely`, { status_code: 409 });
  }
  if (initialTask.constraints_corrupt) {
    throw makeError('CORRUPT_CONSTRAINTS', `Task "${taskId}" has corrupted or truncated execution constraints and cannot execute safely`, { status_code: 409 });
  }
  assertTurnOwner(initialTask, cfg);
  if (constraintPatch && Object.keys(constraintPatch).length) {
    validateTaskConstraintsPayload(initialTask.constraints, constraintPatch);
  }
  if (isSnapshotRetryEligible(initialTask)) {
    throw makeError('SNAPSHOT_RETRY_REQUIRED', `Task "${taskId}" already passed execution and requires snapshot finalization via resume`, { status_code: 409 });
  }
  const { canReattachRemote } = await assertTaskResumableLive(db, initialTask, { isAlive });

  const owner = await getSelfIdentityAsync();
  // P23-H02: Never bypass file_set_json comparison when caller omits fileSetJson; always anchor to initial read
  const snap = {
    status: expectedSnapshot?.status ?? initialTask.status,
    ciRound: expectedSnapshot?.ciRound ?? initialTask.ci_round,
    execGen: expectedSnapshot?.execGen ?? initialTask.exec_gen,
    fileSetJson: expectedSnapshot?.fileSetJson !== undefined ? expectedSnapshot.fileSetJson : initialTask.file_set_json,
  };
  const claimRes = runInTx(db, () => {
    const fresh = getTask(db, taskId);
    if (!fresh) return { kind: 'not_found' };
    if (fresh.file_set_corrupt) {
      quarantineCorruptFileSet(db, taskId, fresh.exec_gen);
      return { kind: 'corrupt_file_set' };
    }
    if (fresh.constraints_corrupt) return { kind: 'corrupt_constraints' };
    assertTurnOwner(fresh, cfg);
    const effClaimIntent = intent || fresh.constraints?.intent || 'implement';
    const fsClaim = inspectDeclaredFileSets(fresh.file_set, {
      projectDir: fresh.project_dir,
      mode: effClaimIntent === 'implement' ? 'write' : 'read',
      requireNonEmpty: isDisjointBatchId(fresh.batch_id),
    });
    if (!fsClaim.ok) {
      quarantineCorruptFileSet(db, taskId, fresh.exec_gen, fsClaim.reason);
      return { kind: 'corrupt_file_set' };
    }
    if (TERMINAL_STATES.has(fresh.status)) return { kind: 'terminal', status: fresh.status };
    if (isSnapshotRetryEligible(fresh)) return { kind: 'snapshot_retry' };
    if (isCiCapReached(fresh)) {
      const maxRounds = Math.min(MAX_CI_ROUNDS, Number(fresh.max_ci_rounds) || MAX_CI_ROUNDS);
      db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'MAX_CI_ROUNDS_EXCEEDED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
        .run(`Stopped before CI round ${Number(fresh.ci_round || 0) + 1}: hard cap is ${maxRounds} rounds`, nowIso(), taskId);
      return { kind: 'ci_cap_reached', task: getTask(db, taskId) };
    }

    if (fresh.file_set_json !== snap.fileSetJson) {
      quarantineCorruptFileSet(db, taskId, fresh.exec_gen, 'Task file_set_json changed before execution claim');
      return { kind: 'conflict' };
    }
    const sameSnapshot = fresh.status === snap.status
      && Number(fresh.ci_round || 0) === Number(snap.ciRound || 0)
      && Number(fresh.exec_gen || 0) === Number(snap.execGen || 0);
    if (!sameSnapshot) return { kind: 'conflict' };

    const isRemoteReattach = hasActiveRemoteExecution(db, fresh);
    // N-05: Enforce persisted batch max_concurrency transactionally (counting active remote_active tasks too)
    if (fresh.batch_id && !isRemoteReattach) {
      const batchCfg = kvGet(db, `batch:${fresh.batch_id}`, null);
      const maxConc = Number(batchCfg?.max_concurrency || 0);
      if (maxConc > 0) {
        const activeInBatch = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE batch_id = ? AND id != ? AND (status IN ('running', 'dispatched', 'finalizing') OR ${REMOTE_ACTIVE_SQL} = 1)`)
          .get(fresh.batch_id, taskId).n;
        if (activeInBatch >= maxConc) {
          return { kind: 'batch_concurrency_full', active: activeInBatch, max: maxConc, task: fresh };
        }
      }
    }

    let breakerStamp = null;
    if (!isRemoteReattach) {
      const breaker = checkRestartCircuitBreakerRaw(db, `task:${taskId}`);
      if (breaker.tripped) {
        db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'RESTART_BREAKER_TRIPPED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')")
          .run(`Circuit breaker tripped (${breaker.count}/${breaker.max} restarts)`, nowIso(), taskId);
        return { kind: 'breaker_tripped', task: getTask(db, taskId) };
      }
      breakerStamp = breaker.stamp;
    }

    const nextExecGen = Number(fresh.exec_gen || 0) + 1;
    const claim = canReattachRemote
      ? db.prepare("UPDATE tasks SET boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, exec_gen = ?, remote_active = CASE WHEN ? = 1 THEN 1 ELSE remote_active END, updated_at = ? WHERE id = ? AND status = 'running' AND ci_round = ? AND exec_gen = ? AND file_set_json = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
        .run(SERVER_BOOT_ID, owner.pid, owner.start_time, nextExecGen, isRemoteReattach ? 1 : 0, nowIso(), taskId, fresh.ci_round, fresh.exec_gen, fresh.file_set_json, initialTask.boot_id, initialTask.owner_pid, initialTask.owner_pid_start_time)
      : db.prepare("UPDATE tasks SET status = 'running', boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, exec_gen = ?, remote_active = CASE WHEN status = 'dispatched' AND external_id IS NOT NULL THEN 1 ELSE remote_active END, error_code = NULL, error_message = NULL, finished_at = NULL, updated_at = ? WHERE id = ? AND status = ? AND status IN ('created', 'orphaned', 'ci_failed', 'needs_human', 'dispatched', 'failed') AND ci_round = ? AND exec_gen = ? AND file_set_json = ?")
        .run(SERVER_BOOT_ID, owner.pid, owner.start_time, nextExecGen, nowIso(), taskId, fresh.status, fresh.ci_round, fresh.exec_gen, fresh.file_set_json);
    if (claim.changes !== 1) return { kind: 'conflict' };

    // H-01 + H7-01: Save full prior owner identity & constraints so aborted beforeEngine rolls back cleanly
    const prior = {
      status: fresh.status,
      execGen: Number(fresh.exec_gen || 0),
      bootId: fresh.boot_id ?? null,
      ownerPid: fresh.owner_pid ?? null,
      ownerPidStartTime: fresh.owner_pid_start_time ?? null,
      remoteActive: Number(fresh.remote_active || 0),
      errorCode: fresh.error_code ?? null,
      errorMessage: fresh.error_message ?? null,
      finishedAt: fresh.finished_at ?? null,
      constraints: fresh.constraints || {},
      hadConstraintPatch: Boolean(constraintPatch && Object.keys(constraintPatch).length),
    };
    if (prior.hadConstraintPatch) {
      const mergedConstraints = validateTaskConstraintsPayload(fresh.constraints, constraintPatch);
      writeTaskConstraints(db, taskId, mergedConstraints);
    }
    return {
      kind: 'claimed',
      task: getTask(db, taskId),
      execGen: nextExecGen,
      prior,
      breakerStamp,
      claimedFiles: fsClaim.flatPaths,
      claimedFileSetJson: fresh.file_set_json,
    };
  });

  if (claimRes.kind === 'not_found') throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  if (claimRes.kind === 'corrupt_file_set') throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has corrupted or invalid file_set_json`, { status_code: 409 });
  if (claimRes.kind === 'corrupt_constraints') throw makeError('CORRUPT_CONSTRAINTS', `Task "${taskId}" has corrupted or truncated execution constraints`, { status_code: 409 });
  if (claimRes.kind === 'terminal') throw makeError('TASK_ALREADY_TERMINAL', `Task "${taskId}" is already ${claimRes.status} and cannot be re-executed`, { status_code: 409 });
  if (claimRes.kind === 'snapshot_retry') throw makeError('SNAPSHOT_RETRY_REQUIRED', `Task "${taskId}" requires snapshot finalization via resume`, { status_code: 409 });
  if (claimRes.kind === 'batch_concurrency_full') {
    return { ...claimRes.task, queued_for_slot: true, active_in_batch: claimRes.active, max_concurrency: claimRes.max };
  }
  if (claimRes.kind === 'ci_cap_reached' || claimRes.kind === 'breaker_tripped') return claimRes.task;
  if (claimRes.kind !== 'claimed') throw makeError('TASK_STATE_CONFLICT', `Task "${taskId}" state changed concurrently`, { status_code: 409 });

  const task = claimRes.task;
  const fence = {
    execGen: claimRes.execGen,
    bootId: SERVER_BOOT_ID,
    ownerPid: owner.pid,
    ownerStartTime: owner.start_time,
    allowedStatuses: ['running'],
    fileSetJson: claimRes.claimedFileSetJson,
  };
  if (typeof beforeEngine === 'function') {
    try {
      const prep = await beforeEngine({
        task,
        fence,
        prior: claimRes.prior,
        claimedFiles: claimRes.claimedFiles,
        claimedFileSetJson: claimRes.claimedFileSetJson,
      });
      if (prep?.worktree) {
        task.worktree_path = prep.worktree.worktree_path;
        task.branch_name = prep.worktree.branch_name;
        task.base_ref = prep.worktree.base_sha ?? prep.worktree.base_ref;
      }
      if (prep?.abort) {
        if (prep.restorePrior) {
          runInTx(db, () => {
            const upd = db.prepare(`UPDATE tasks
              SET status = ?, exec_gen = ?, boot_id = ?, owner_pid = ?, owner_pid_start_time = ?, remote_active = ?,
                  error_code = ?, error_message = ?, finished_at = ?, updated_at = ?
              WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?`)
              .run(
                claimRes.prior.status, claimRes.prior.execGen, claimRes.prior.bootId, claimRes.prior.ownerPid,
                claimRes.prior.ownerPidStartTime, claimRes.prior.remoteActive, claimRes.prior.errorCode,
                claimRes.prior.errorMessage, claimRes.prior.finishedAt, nowIso(),
                taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime,
              );
            if (upd.changes === 1 && claimRes.prior.hadConstraintPatch) {
              writeTaskConstraints(db, taskId, claimRes.prior.constraints);
            }
            if (upd.changes === 1 && prep.refundBreaker && claimRes.breakerStamp !== null) {
              refundRestartCircuitBreakerRaw(db, `task:${taskId}`, claimRes.breakerStamp);
            }
          });
        }
        return { ...getTask(db, taskId), ...(prep.extra || {}) };
      }
    } catch (err) {
      if (err?.code === 'TASK_OWNERSHIP_LOST') return getTask(db, taskId);
      return recordTaskFailure(db, taskId, err, { canFailover: false, agentId: task.member, fence });
    }
  }
  const frozen = task.constraints || {};
  const effIntent = intent || frozen.intent || 'implement';
  const effSandbox = sandboxProfile || frozen.sandbox_profile || null;
  const effectiveCiRunner = ciRunner || (typeof ciRunnerFactory === 'function' ? ciRunnerFactory(task) : null);
  const reqCaps = Array.isArray(frozen.required_capabilities) ? frozen.required_capabilities : [];
  const origAgent = listAgents(db).find((a) => a.id === task.member);
  const hasBoundRemoteRef = hasActiveRemoteExecution(db, task, origAgent?.driver);
  // H-09: Once an async remote job owns an external_id (before OR mid-turn), never transparently switch to another engine on 429
  const canFailover = hasBoundRemoteRef ? false : (allowFailover !== null ? Boolean(allowFailover) : !Boolean(frozen.pinned));
  const maxAttempts = canFailover ? 3 : 1;
  const tried = [];
  // P22 (H02): Re-verify claimed file_set_json snapshot immediately before launching engine so lease scope and executor scope can never diverge
  const preExecRow = db.prepare('SELECT status, exec_gen, file_set_json FROM tasks WHERE id = ?').get(taskId);
  if (!preExecRow || preExecRow.status !== 'running' || Number(preExecRow.exec_gen || 0) !== Number(fence.execGen)) {
    return getTask(db, taskId);
  }
  if (preExecRow.file_set_json !== claimRes.claimedFileSetJson) {
    return recordTaskFailure(
      db,
      taskId,
      makeError('FILE_SET_CHANGED', `Task "${taskId}" file_set_json changed after claim before engine launch`, { status_code: 409 }),
      { canFailover: false, agentId: task.member, fence },
    );
  }
  const assignedFiles = claimRes.claimedFiles;
  let turnResult = null;
  let turnStep = null;
  let activeMember = task.member;
  let activeDriver = origAgent?.driver || '';
  let boundRemoteRef = hasBoundRemoteRef ? task.external_id : null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let agent = null;
    try {
      // P23-H02: Re-verify fence + claimed file_set_json on EVERY attempt (including 429 cross-engine failover)
      assertFenceHolds(db, taskId, fence);
      const auto = attempt > 0 || (frozen.pinned === false && !hasBoundRemoteRef);
      agent = selectEngine(db, {
        member: auto ? 'auto' : activeMember, preferredMember: activeMember,
        role: task.role, intent: effIntent, allowAutoAgy: frozen.allowAutoAgy === true, exclude: tried, requiredCapabilities: reqCaps, prompt: task.prompt,
      }).agent;
      if (attempt === 0 && !canFailover && agent.id !== activeMember) {
        throw makeError('ENGINE_UNAVAILABLE', 'Assigned engine no longer eligible');
      }
      activeMember = agent.id;
      activeDriver = agent.driver;
      tried.push(agent.id);
      const switchedEngine = agent.id !== task.member;
      if (switchedEngine) {
        db.prepare("UPDATE tasks SET member = ?, session_id = NULL, external_id = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
          .run(agent.id, nowIso(), taskId, fence.execGen);
      }
      const turnSessionId = switchedEngine ? null : task.session_id;
      const turnExternalId = switchedEngine ? null : (ASYNC_REMOTE_DRIVERS.has(agent.driver) ? (task.external_id || null) : null);
      // Resolve once with actual sessionId so snapshot, step hash, and argv stay aligned.
      // Keep v1 hashes for existing tasks: upgrading must not redispatch a completed turn.
      const codexRequest = agent.driver === 'codex-cli'
        ? resolveCodexRequest(effIntent, cfg, process.env, { sessionId: turnSessionId })
        : null;
      const stepKey = `exec:${effIntent}:r${task.ci_round}`;
      const stepInput = engineStepInput(task, stepKey, agent, effIntent, codexRequest, turnSessionId);
      const step = await runDurableStep(db, taskId, stepKey, 'engine_turn', stepInput, async ({ setPid, setExternalRef }) => (
        runEngineTurn(db, agent, {
          cwd: task.worktree_path || task.project_dir, prompt: task.prompt, role: task.role, intent: effIntent,
          sessionId: turnSessionId, externalId: turnExternalId, trackKey: taskId, assignedFiles,
          approvalId, dryRun, sandboxProfile: effSandbox, cfg, testExecutor, codexRequest,
          onSpawn: ({ pid, pid_start_time }) => setPid(pid, pid_start_time),
          onExternalRef: (ref) => {
            const extId = ASYNC_REMOTE_DRIVERS.has(agent.driver) ? (ref?.external_id || null) : null;
            if (extId) boundRemoteRef = extId;
            setExternalRef({ external_id: extId, session_id: ref?.session_id || null });
          },
        })
      ), { fence, allowReplay: !hasBoundRemoteRef, driver: agent.driver });
      turnResult = step.output;
      turnStep = { step_key: step.step_key, step_id: step.step_id, attempts: step.attempts, input_hash: step.input_hash };
      break;
    } catch (err) {
      if (err?.code === 'TASK_OWNERSHIP_LOST') return getTask(db, taskId);
      if (err?.code === 'MODEL_MISMATCH') {
        return recordTaskFailure(db, taskId, err, {
          canFailover: false,
          remoteFrozen: false,
          externalId: null,
          agentId: agent?.id || activeMember,
          fence,
        });
      }
      const dbExtId = db.prepare('SELECT external_id FROM tasks WHERE id = ?').get(taskId)?.external_id || null;
      const effectiveRemoteRef = boundRemoteRef || (ASYNC_REMOTE_DRIVERS.has(activeDriver) ? dbExtId : null);
      const remoteFrozen = Boolean(effectiveRemoteRef);
      const allowSwitch = !remoteFrozen && canFailover && attempt + 1 < maxAttempts;
      if ((err.is429 || err.code === 'CLIENT_UNSUPPORTED') && allowSwitch) continue;
      return recordTaskFailure(db, taskId, err, {
        canFailover: !remoteFrozen && canFailover,
        remoteFrozen,
        externalId: effectiveRemoteRef,
        agentId: agent?.id || activeMember,
        fence,
      });
    }
  }

  if (!turnResult) {
    db.prepare("UPDATE tasks SET status = 'needs_human', pid = NULL, pid_start_time = NULL, error_code = 'ALL_ENGINES_RATE_LIMITED', error_message = 'All candidate engines rate-limited', updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
      .run(nowIso(), taskId, fence.execGen);
    return getTask(db, taskId);
  }

  const persistExtId = (turnResult.pending_remote || ASYNC_REMOTE_DRIVERS.has(activeDriver)) ? (turnResult.external_id || null) : null;
  const nextRemoteActive = turnResult.pending_remote ? 1 : 0;
  // P24-H01 + P24-H03: Atomically commit remote dispatch receipt OR classify post-turn file_set drift inside one BEGIN IMMEDIATE transaction
  if (turnResult.pending_remote) {
    const dispOutcome = runInTx(db, () => {
      try {
        assertFenceHolds(db, taskId, { ...fence, fileSetJson: undefined });
      } catch {
        return 'lost_ownership';
      }
      const ts = nowIso();
      const upd = db.prepare("UPDATE tasks SET status = 'dispatched', session_id = COALESCE(?, session_id), external_id = COALESCE(?, external_id), remote_active = 1, result_text = ?, pid = NULL, pid_start_time = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
        .run(turnResult.session_id || null, persistExtId, String(turnResult.text || '').slice(0, 32000), ts, taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime);
      if (upd.changes !== 1) return 'lost_ownership';
      if (persistExtId) bindRemoteIntentForExternalId(db, taskId, persistExtId, effIntent);
      return 'dispatched';
    });
    if (dispOutcome === 'lost_ownership' || dispOutcome === 'dispatched') return getTask(db, taskId);
  }

  const postTurnOutcome = classifyFencedWrite(
    db,
    taskId,
    fence,
    () => {
      const upd = db.prepare("UPDATE tasks SET session_id = COALESCE(?, session_id), external_id = COALESCE(?, external_id), remote_active = ?, result_text = ?, pid = NULL, pid_start_time = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND file_set_json = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
        .run(turnResult.session_id || null, persistExtId, nextRemoteActive, String(turnResult.text || '').slice(0, 32000), nowIso(), taskId, fence.execGen, claimRes.claimedFileSetJson, fence.bootId, fence.ownerPid, fence.ownerStartTime);
      if (upd.changes !== 1) return false;
      if (persistExtId) bindRemoteIntentForExternalId(db, taskId, persistExtId, effIntent);
      return true;
    },
    () => {
      db.prepare("UPDATE tasks SET status = 'needs_human', session_id = COALESCE(?, session_id), external_id = COALESCE(?, external_id), remote_active = 0, result_text = ?, pid = NULL, pid_start_time = NULL, error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
        .run(turnResult.session_id || null, persistExtId, String(turnResult.text || '').slice(0, 32000), `Task "${taskId}" file_set_json changed before turn writeback; isolated for inspection`, nowIso(), taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime);
    },
  );
  if (postTurnOutcome.kind !== 'ok') return getTask(db, taskId);

  // N-02 + High-3: Non-shared remote cloud implement tasks MUST NEVER complete (even if resumed as review!) until changes are applied locally
  const latestTaskForRemote = getTask(db, taskId);
  const effectiveRemoteIntent = resolveBoundRemoteIntent(latestTaskForRemote, persistExtId || latestTaskForRemote?.external_id, effIntent);
  if (effectiveRemoteIntent === 'implement' && NON_SHARED_REMOTE_DRIVERS.has(activeDriver) && !turnResult.changes_applied_locally) {
    const activeAgentObj = listAgents(db).find((a) => a.id === activeMember);
    return pauseUnappliedNonSharedRemote(db, latestTaskForRemote || task, activeAgentObj, turnResult, { fence, cfg, testExecutor });
  }

  const needsSnapshot = Boolean(deferCompletionForSnapshot && effectiveRemoteIntent === 'implement' && task.worktree_path);
  const targetPassStatus = needsSnapshot ? 'finalizing' : 'completed';

  if (typeof effectiveCiRunner === 'function') {
    try {
      const ci = await advanceCiRound(db, taskId, effectiveCiRunner, { fence, targetStatusOnPass: targetPassStatus, sourceStep: turnStep });
      return ci.task;
    } catch (err) {
      if (err?.code === 'TASK_OWNERSHIP_LOST') return getTask(db, taskId);
      return recordTaskFailure(db, taskId, err, { canFailover: false, agentId: activeMember, fence });
    }
  }

  // P24-H03: Atomically verify fence & commit no-CI completion inside one BEGIN IMMEDIATE transaction
  const doneTs = nowIso();
  classifyFencedWrite(
    db,
    taskId,
    fence,
    () => db.prepare("UPDATE tasks SET status = ?, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE NULL END WHERE id = ? AND status = 'running' AND exec_gen = ? AND file_set_json = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
      .run(targetPassStatus, doneTs, targetPassStatus, doneTs, taskId, fence.execGen, claimRes.claimedFileSetJson, fence.bootId, fence.ownerPid, fence.ownerStartTime).changes === 1,
    () => {
      db.prepare("UPDATE tasks SET status = 'needs_human', pid = NULL, pid_start_time = NULL, error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
        .run(`Task "${taskId}" file_set_json changed before completion; isolated for inspection`, doneTs, taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime);
    },
  );
  return getTask(db, taskId);
}

export async function pauseUnappliedNonSharedRemote(db, task, agent, remoteResult, { fence, cfg, testExecutor = null } = {}) {
  const extId = remoteResult?.external_id || task?.external_id || null;
  if (agent?.driver === 'codex-cloud' && remoteResult?.diff_available === false && extId) {
    try {
      const fetched = await runDurableStep(
        db, task.id, `remote_fetch:r${task.ci_round}`, 'remote_fetch',
        { external_id: extId, member: agent.id },
        () => runEngineTurn(db, agent, {
          cwd: task.worktree_path || task.project_dir, prompt: '', externalId: extId,
          sessionId: remoteResult?.session_id || task.session_id, pollOnly: false, cfg, stepMs: 45000, totalMs: 60000, testExecutor,
        }),
        { fence },
      );
      if (fetched?.output?.text) {
        db.prepare("UPDATE tasks SET result_text = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
          .run(String(fetched.output.text).slice(0, 32000), nowIso(), task.id, fence.execGen);
      }
    } catch { /* keep needs_human transition even if diff fetch fails */ }
  }
  db.prepare("UPDATE tasks SET status = 'needs_human', error_code = 'REMOTE_CHANGES_NOT_APPLIED', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ?")
    .run(`Remote cloud implementation completed on "${agent?.id || task?.member}", but changes have not been applied locally; apply remote diff/PR before completing`, nowIso(), task.id, fence.execGen);
  return getTask(db, task.id);
}

export async function advanceCiRound(db, taskId, ciRunner, { fence = null, targetStatusOnPass = 'completed', sourceStep = null } = {}) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  if (fence) assertFenceHolds(db, taskId, fence);
  const maxRounds = Math.min(MAX_CI_ROUNDS, Number(task.max_ci_rounds) || MAX_CI_ROUNDS);
  const nextRound = (Number(task.ci_round) || 0) + 1;

  if (nextRound > maxRounds) {
    const sql = fence
      ? "UPDATE tasks SET status = 'needs_human', error_code = 'MAX_CI_ROUNDS_EXCEEDED', error_message = ?, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?"
      : "UPDATE tasks SET status = 'needs_human', error_code = 'MAX_CI_ROUNDS_EXCEEDED', error_message = ?, updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')";
    const args = fence
      ? [`Stopped before CI round ${nextRound}: hard cap is ${maxRounds} rounds`, nowIso(), taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime]
      : [`Stopped before CI round ${nextRound}: hard cap is ${maxRounds} rounds`, nowIso(), taskId];
    db.prepare(sql).run(...args);
    return { passed: false, stopped: true, task: getTask(db, taskId) };
  }

  const ciInput = {
    round: nextRound,
    branch: task.branch_name || null,
    intent: task.constraints?.intent || 'implement',
    verify_cmd_sha256: sha256Hex(JSON.stringify(task.constraints?.verify_cmd ?? null)),
    sandbox_profile: task.constraints?.sandbox_profile ?? null,
    ...(sourceStep ? {
      exec_step_key: sourceStep.step_key || null,
      exec_step_id: sourceStep.step_id || null,
      exec_step_attempts: Number(sourceStep.attempts || 0),
      exec_step_input_hash: sourceStep.input_hash || null,
    } : {}),
  };
  const step = await runDurableStep(db, taskId, `ci:r${nextRound}`, 'ci_check', ciInput, () => ciRunner(task, nextRound), { fence });
  const passed = Boolean(step.output?.ok);
  const nextStatus = passed ? targetStatusOnPass : (nextRound >= maxRounds ? 'needs_human' : 'ci_failed');
  const ts = nowIso();
  if (fence) {
    // P24-H03: Atomically verify fence & commit CI result inside one BEGIN IMMEDIATE transaction (never leave running on drift)
    const ciWrite = classifyFencedWrite(
      db,
      taskId,
      fence,
      () => db.prepare("UPDATE tasks SET ci_round = ?, status = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ? AND (? IS NULL OR file_set_json = ?)")
        .run(nextRound, nextStatus, passed ? null : 'CI_FAILED', passed ? null : String(step.output?.summary || `CI failed at round ${nextRound}`).slice(0, 400), ts, nextStatus, ts, taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime, fence.fileSetJson ?? null, fence.fileSetJson ?? null).changes === 1,
      () => {
        db.prepare("UPDATE tasks SET status = 'needs_human', pid = NULL, pid_start_time = NULL, error_code = 'CORRUPT_FILE_SET', error_message = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND exec_gen = ? AND boot_id IS ? AND owner_pid IS ? AND owner_pid_start_time IS ?")
          .run(`Task "${taskId}" file_set_json changed before CI round ${nextRound} writeback; isolated for inspection`, ts, taskId, fence.execGen, fence.bootId, fence.ownerPid, fence.ownerStartTime);
      },
    );
    if (ciWrite.kind === 'corrupt_file_set') {
      return { passed: false, corrupt_file_set: true, stopped: true, round: nextRound, task: getTask(db, taskId) };
    }
    if (ciWrite.kind !== 'ok') {
      return { passed: false, lost_ownership: true, stopped: false, round: nextRound, task: getTask(db, taskId) };
    }
  } else {
    db.prepare("UPDATE tasks SET ci_round = ?, status = ?, error_code = ?, error_message = ?, updated_at = ?, finished_at = CASE WHEN ? = 'completed' THEN ? ELSE finished_at END WHERE id = ? AND status NOT IN ('cancelled', 'orphaned')")
      .run(nextRound, nextStatus, passed ? null : 'CI_FAILED', passed ? null : String(step.output?.summary || `CI failed at round ${nextRound}`).slice(0, 400), ts, nextStatus, ts, taskId);
  }
  return { passed, stopped: nextStatus === 'needs_human', round: nextRound, task: getTask(db, taskId) };
}

export async function steerTask(db, taskId, message, cfg = resolveRuntimeConfig(), { testExecutor = null } = {}) {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  if (TERMINAL_STATES.has(task.status)) throw makeError('TASK_ALREADY_TERMINAL', `Cannot steer ${task.status} task`);
  // P24-H02: Block steering on corrupt or quarantined tasks so isolated tasks can NEVER invoke implementation engines
  if (task.file_set_corrupt || (task.status === 'needs_human' && ['CORRUPT_FILE_SET', 'FILE_SET_CHANGED'].includes(task.error_code))) {
    quarantineCorruptFileSet(db, taskId, task.exec_gen);
    throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has corrupted or isolated file_set_json and cannot be steered`, { status_code: 409 });
  }
  if (task.constraints_corrupt || (task.status === 'needs_human' && task.error_code === 'CORRUPT_CONSTRAINTS')) {
    throw makeError('CORRUPT_CONSTRAINTS', `Task "${taskId}" has corrupted execution constraints and cannot be steered`, { status_code: 409 });
  }
  const steerIntent = task.constraints?.intent || (task.role === 'reviewer' ? 'review' : 'implement');
  const fsSteer = inspectDeclaredFileSets(task.file_set, {
    projectDir: task.project_dir,
    mode: steerIntent === 'implement' ? 'write' : 'read',
    requireNonEmpty: isDisjointBatchId(task.batch_id),
  });
  if (!fsSteer.ok) {
    quarantineCorruptFileSet(db, taskId, task.exec_gen, fsSteer.reason);
    throw makeError('CORRUPT_FILE_SET', `Task "${taskId}" has invalid file_set (${fsSteer.reason}) and cannot be steered`, { status_code: 409 });
  }
  const breaker = checkRestartCircuitBreaker(db, `steer:${taskId}`, { maxRestarts: 6 });
  if (breaker.tripped) throw makeError('STEER_RATE_LIMITED', 'Too many steer attempts in 5m window');

  const steerFence = {
    execGen: Number(task.exec_gen || 0),
    allowedStatuses: ['created', 'running', 'dispatched', 'ci_failed', 'needs_human', 'orphaned', 'failed'],
    checkOwner: false,
    fileSetJson: task.file_set_json,
  };
  const stepKey = `steer:${Date.now()}`;
  const res = await runDurableStep(db, taskId, stepKey, 'steer', { message: String(message || '').slice(0, 4000) }, () => steerEngine(db, task, message, cfg, { testExecutor }), { fence: steerFence });
  db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ? AND exec_gen = ? AND file_set_json = ? AND status NOT IN ('completed', 'cancelled')").run(nowIso(), taskId, steerFence.execGen, task.file_set_json);
  return { task_id: taskId, member: task.member, ...res.output };
}

export function cancelTask(db, taskId, reason = 'cancelled_by_user') {
  const task = getTask(db, taskId);
  if (!task) throw makeError('TASK_NOT_FOUND', `Task not found: ${taskId}`);
  const active = getActiveChild(taskId);
  if (active) {
    killProcessTree(active);
  } else if (task.pid && task.pid !== process.pid) {
    // Verify PID + start_time before terminating an external PID (prevents Windows PID-reuse mis-kill)
    isProcessIdentityAliveAsync(task.pid, task.pid_start_time).then((same) => {
      if (same) return killProcessTreeAsync(task.pid);
    }).catch(() => {});
  }
  const ts = nowIso();
  runInTx(db, () => {
    db.prepare("UPDATE tasks SET status = 'cancelled', remote_active = 0, exec_gen = exec_gen + 1, pid = NULL, pid_start_time = NULL, error_code = 'CANCELLED', error_message = ?, updated_at = ?, finished_at = ? WHERE id = ? AND status != 'completed'")
      .run(String(reason).slice(0, 240), ts, ts, taskId);
    db.prepare("UPDATE steps SET status = 'cancelled', pid = NULL, pid_start_time = NULL, finished_at = ? WHERE task_id = ? AND status IN ('running', 'dispatched')")
      .run(ts, taskId);
  });
  return getTask(db, taskId);
}
