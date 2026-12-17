import path from 'node:path';
import { makeError, resolveRuntimeConfig, safeJsonParse, sha256Hex } from './config.mjs';
import { kvSetLossless } from './db.mjs';

function scope(dir) {
  const root = path.resolve(dir);
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function digest(value) {
  return sha256Hex(JSON.stringify(value));
}

// A caller-supplied ID, never a prompt, identifies a retry in one project.
// Read before planning, then recheck and bind inside createTask's BEGIN IMMEDIATE.
export function runReceipt(db, opts) {
  const { requestId, execute, fileSets = [], projectDir, cfg } = opts;
  if (requestId === undefined) return null;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId)) {
    throw makeError('INVALID_REQUEST_ID', 'Expected a stable 1-128 character request ID.', { status_code: 400 });
  }
  if (execute !== true || opts.dryRun || !Array.isArray(fileSets) || fileSets.length > 1 ||
      typeof opts.prompt !== 'string' || !opts.prompt.trim()) {
    throw makeError('REQUEST_ID_UNSUPPORTED', 'request_id requires one new executable task.', { status_code: 400 });
  }
  const root = scope(projectDir || (cfg || resolveRuntimeConfig()).workspaceRoot);
  const key = 'run-request:' + digest([root, requestId]);
  const fingerprint = digest([
    opts.prompt, opts.title ?? '', opts.member ?? 'auto', opts.role ?? 'implementer', opts.intent,
    fileSets, opts.requiredCapabilities ?? [], opts.maxCiRounds ?? 2, opts.useWorktree,
    opts.verifyCmd, opts.sandboxProfile, opts.approvalId, opts.allowFailover,
    ...(opts.delegation ? ['delegate', opts.delegation] : []),
  ]);
  return taskId => {
    const row = db.prepare('SELECT value_json FROM kv WHERE key = ?').get(key);
    if (!row) {
      if (taskId) {
        kvSetLossless(db, key, { taskId, fingerprint, check: digest([key, taskId, fingerprint]) });
        if (opts.delegation) kvSetLossless(db, 'delegate:' + taskId, { review_status: 'not_started' });
      }
      return null;
    }
    const saved = safeJsonParse(row.value_json);
    const task = typeof saved?.taskId === 'string' &&
      db.prepare("SELECT project_dir FROM tasks WHERE id = ? AND project_dir <> ''").get(saved.taskId);
    if (!task || scope(task.project_dir) !== root || saved.check !== digest([key, saved.taskId, saved.fingerprint])) {
      throw makeError('REQUEST_RECEIPT_INVALID', 'Invalid saved request. Inspect existing tasks.', { status_code: 409 });
    }
    if (saved.fingerprint !== fingerprint) {
      throw makeError('REQUEST_ID_CONFLICT', 'Request ID already used with different parameters.', { status_code: 409 });
    }
    return { replayed: true, task_id: saved.taskId, inspection_only: true };
  };
}
