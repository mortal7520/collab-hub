import path from 'node:path';
import { makeError, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { kvSetLossless } from './db.mjs';

export function projectScope(dir) {
  const root = path.resolve(dir);
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

export function digest(value) {
  return sha256Hex(JSON.stringify(value));
}

function verifyBatch(db, root, { batch_id, task_ids }) {
  const rows = db.prepare('SELECT id, project_dir FROM tasks WHERE batch_id = ? ORDER BY rowid').all(batch_id);
  if (!Array.isArray(task_ids) || rows.length < 2 || rows.length !== task_ids.length ||
      rows.some((row, i) => row.id !== task_ids[i] || !row.project_dir?.trim() || projectScope(row.project_dir) !== root)) {
    throw makeError('REQUEST_RECEIPT_INVALID', 'Batch membership changed. Inspect original tasks.');
  }
}

function requestInputs(opts) {
  const { requestId, execute, fileSets = [], projectDir, cfg } = opts;
  if (requestId === undefined) return null;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) {
    throw makeError('INVALID_REQUEST_ID', 'Expected a stable 1-128 character request ID.', { status_code: 400 });
  }
  const team = typeof opts.prepareTeam === 'function' && opts.delegation?.[3] === 'team';
  if (execute !== true || opts.dryRun || !Array.isArray(fileSets) || (fileSets.length > 1 && !team) ||
      typeof opts.prompt !== 'string' || !opts.prompt.trim()) {
    throw makeError('REQUEST_ID_UNSUPPORTED', 'request_id requires one new executable task or a team delegation.', { status_code: 400 });
  }
  return { requestId, fileSets, projectDir, cfg, team };
}

function readReceipt(db, key, root, fingerprint, saved) {
  if (saved?.phase && saved.check === digest([key, saved.fingerprint, saved.phase, saved.source])) {
    if (saved.fingerprint !== fingerprint) throw makeError('REQUEST_ID_CONFLICT', 'Different delegation already reserved.');
    if (saved.phase === 'assigned') verifyBatch(db, root, saved.source);
    return { replayed: true, inspection_only: true, ok: false, phase: saved.phase, ...saved.source };
  }
  const task = typeof saved?.taskId === 'string' &&
    db.prepare("SELECT project_dir FROM tasks WHERE id = ? AND project_dir <> ''").get(saved.taskId);
  if (!task || projectScope(task.project_dir) !== root || saved.check !== digest([key, saved.taskId, saved.fingerprint])) {
    throw makeError('REQUEST_RECEIPT_INVALID', 'Invalid saved request. Inspect existing tasks.', { status_code: 409 });
  }
  if (saved.fingerprint !== fingerprint) {
    throw makeError('REQUEST_ID_CONFLICT', 'Request ID already used with different parameters.', { status_code: 409 });
  }
  return { replayed: true, task_id: saved.taskId, inspection_only: true };
}

export function inspectRequest(db, project, id) {
  const root = projectScope(project);
  const key = 'run-request:' + digest([root, id]);
  const row = db.prepare('SELECT value_json FROM kv WHERE key=?').get(key);
  if (!row) return null;
  const saved = safeJsonParse(row.value_json);
  return readReceipt(db, key, root, saved?.fingerprint, saved);
}

// A caller-supplied ID, never a prompt, identifies a retry in one project.
// Read before planning, then recheck and bind inside createTask's BEGIN IMMEDIATE.
export function runReceipt(db, opts) {
  const input = requestInputs(opts);
  if (!input) return null;
  const { requestId, fileSets, projectDir, cfg, team } = input;
  const root = projectScope(projectDir || (cfg || resolveRuntimeConfig()).workspaceRoot);
  const key = 'run-request:' + digest([root, requestId]);
  const fingerprint = digest([
    opts.prompt, opts.title ?? '', opts.member ?? 'auto', opts.role ?? 'implementer', opts.intent,
    fileSets, opts.requiredCapabilities ?? [], opts.maxCiRounds ?? 2, opts.useWorktree,
    opts.verifyCmd, opts.sandboxProfile, opts.approvalId, opts.allowFailover,
    ...(opts.delegation ? ['delegate', opts.delegation] : []),
  ]);
  let reservation;
  const register = taskId => {
    const row = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(key);
    if (reservation && taskId && row?.value_json !== reservation) {
      throw makeError('REQUEST_RECEIPT_INVALID', 'Planning record changed before assignment.');
    }
    if (!row || (reservation && taskId)) {
      if (taskId) {
        kvSetLossless(db, key, { taskId, fingerprint, check: digest([key, taskId, fingerprint]) });
        if (opts.delegation) kvSetLossless(db, 'delegate:' + taskId, { review_status: 'not_started', ...register.source });
      }
      return null;
    }
    return readReceipt(db, key, root, fingerprint, safeJsonParse(row.value_json));
  };
  // Reserve the original ID before any read-only agents run. Only this closure can
  // replace its unchanged reservation when createTask binds the implementation.
  register.record = (phase, source) => {
    const value = { fingerprint, phase, source, check: digest([key, fingerprint, phase, source]) };
    const raw = JSON.stringify(value);
    if (reservation) {
      const row = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(key);
      if (row?.value_json !== reservation) throw makeError('REQUEST_RECEIPT_INVALID', 'Planning record changed.');
    } else {
      const prior = register();
      if (prior) return prior;
    }
    kvSetLossless(db, key, value);
    reservation = raw;
    register.source = source;
    return null;
  };
  register.bindBatch = tasks => {
    if (!team || !reservation || !register.source?.team) {
      throw makeError('REQUEST_RECEIPT_INVALID', 'Batch needs its original team reservation.');
    }
    const batch_id = tasks[0].batch_id;
    const task_ids = tasks.map(t => t.id);
    for (const task of tasks) {
      kvSetLossless(db, 'delegate:' + task.id, { review_status: 'not_started', ...register.source });
    }
    register.record('assigned', { ...register.source, batch_id, task_ids });
  };
  return register;
}
