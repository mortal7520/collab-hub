import fs from 'node:fs';
import os from 'node:os';
import { getCallSites } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { REPO_ROOT, assertSafeGitRef, makeError, nowIso, safeJsonParse, sha256Hex } from './config.mjs';
import { appendAuditRow, recordAudit, runInTx } from './db.mjs';

export function deliveryHash(action, targetId, payload = {}) {
  const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v));
  return sha256Hex(JSON.stringify({ action: String(action), target_id: String(targetId || ''), payload: sortDeep(payload || {}) }));
}

// Installed, single-purpose operators run under the local OS account. The
// installer owns this file, outside repositories and the request surface.
// Never select a host by a request field, actor label, env flag or receipt ID.
function regular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync.native(file) !== file) {
    throw makeError('HOST_PATH', 'Unexpected delivery file or redirect');
  }
  return fs.readFileSync(file);
}

function operator(db, action) {
  const database = db.prepare("PRAGMA database_list").all().find(r => r.name === 'main')?.file;
  if (!database || process.env.NODE_OPTIONS) return null;
  const home = path.dirname(path.dirname(database));
  const policy = JSON.parse(regular(path.join(home, 'local', 'delivery-hosts.json')));
  if (database !== policy.database || fs.realpathSync.native(database) !== database || fs.statSync(database).nlink !== 1 ||
      policy.release !== REPO_ROOT || policy.node !== process.execPath) return null;
  const { username, uid } = os.userInfo();
  // Fixed maintenance installation. The application selector never selects
  // executable code for this process. Legacy release-bound installs stay exact.
  if (REPO_ROOT === path.join(home, 'maintenance', 'collab-hub')) {
    if (process.platform === 'win32' ? username !== policy.username : uid !== policy.uid) return null;
  } else {
    const selected = regular(path.join(home, 'local', 'dashboard-release.txt')).toString().trim();
    if (selected !== path.basename(path.dirname(REPO_ROOT)) ||
        username !== policy.username || uid !== policy.uid) return null;
  }
  return matchingHost(policy.hosts, action);
}

function matchingHost(hosts, action) {
  const host = hosts.find(h => h.action === action && h.entry === process.argv[1]);
  if (!host || host.sha256 !== sha256Hex(regular(host.entry))) return null;
  if (JSON.stringify(host.nodeArgs ?? []) !== JSON.stringify(process.execArgv)) return null;
  if (!getCallSites(64).some(site => site.scriptName === pathToFileURL(host.entry).href)) return null;
  if (!Array.isArray(host.files) || !host.files.length) return null;
  if (!host.files.every(f => sha256Hex(regular(f.path)) === f.sha256)) return null;
  return host;
}

function trustedOperator(db, action) {
  let host;
  try { host = operator(db, action); } catch { /* uninstalled or changed */ }
  if (!host) throw makeError('UNTRUSTED_OPERATOR', 'No matching installed local operator', { status_code: 403 });
  return host;
}

function validMergeRoute(route) {
  if (typeof route?.name !== 'string' || !/^[a-z0-9-]{1,64}$/.test(route.name)) return false;
  if (typeof route.repoDir !== 'string' || !path.isAbsolute(route.repoDir) ||
      typeof route.fastForward !== 'boolean' || route.baseRef === route.branchName) return false;
  try {
    assertSafeGitRef(route.branchName);
    assertSafeGitRef(route.baseRef);
    return true;
  } catch { return false; }
}

export function installedMergeRoute(routes, name) {
  if (!Array.isArray(routes) || !routes.length || !routes.every(validMergeRoute) ||
      new Set(routes.map(r => r.name)).size !== routes.length) {
    throw makeError('DELIVERY_SCOPE', 'Incomplete or ambiguous merge routes');
  }
  const route = routes.find(r => r.name === name);
  if (!route) throw makeError('DELIVERY_SCOPE', 'Unknown merge route');
  return route;
}

function checkMerge(routes, name, targetId, payload) {
  const route = installedMergeRoute(routes, name);
  if (route.repoDir !== payload.repo_dir || route.baseRef !== payload.base_ref ||
      route.branchName !== targetId || targetId !== payload.branch_name ||
      route.fastForward !== payload.fast_forward) throw makeError('DELIVERY_SCOPE', 'Merge route changed');
  for (const key of ['base_sha', 'head_sha', 'head_tree']) {
    const oid = payload[key];
    if (typeof oid !== 'string' || !/^[a-f0-9]{40}$/.test(oid) || /^0+$/.test(oid)) {
      throw makeError('DELIVERY_SCOPE', 'Expected exact Git objects');
    }
  }
}

export function localDelivery(db, action, { targetId, payload, expectedHash, routeName, validateOnly = false, revoke = false }) {
  if (!['merge_worktree', 'external_send', 'modify_production'].includes(action) ||
      typeof targetId !== 'string' || !targetId.trim() || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw makeError('DELIVERY_SCOPE', 'Unsupported local operation');
  }
  const hash = deliveryHash(action, targetId, payload);
  if (expectedHash !== hash) throw makeError('DELIVERY_DRIFT', 'Delivery content changed');
  const id = 'dlv_' + hash;
  return runInTx(db, () => {
    const host = trustedOperator(db, action);
    if (action === 'merge_worktree') checkMerge(host.routes, routeName, targetId, payload);
    if (db.prepare('SELECT 1 FROM audit WHERE approval_id = ?').get(id)) {
      throw makeError('DELIVERY_CLOSED', 'Existing record. Inspect the original outcome.');
    }
    const result = { allowed: !revoke, tier: 2, payload_sha256: hash };
    if (validateOnly) return result;
    const status = revoke ? 'revoked' : 'consumed';
    const audit = appendAuditRow(db, {
      action: 'delivery.' + status, tier: 2, actor: 'local:' + host.sha256,
      targetId, approvalId: id, detail: { action, payload_sha256: hash, entry: host.entry },
    });
    return { ...result, receipt: { id, status }, audit };
  });
}

// Keep old records readable. Neither pre-upgrade approval IDs nor blocked
// requests carry execution authority under a new installation.
export function requireApproval(db, action, options = {}) {
  // Compatibility only. Routine work has no grant, queue or identity prompt.
  if (['status','poll','review','verify','tools_verify','reconcile','run','worktree_create','steer','import_v7']
      .includes(String(action).trim().toLowerCase())) return { allowed: true, approval: null };
  const { targetId = '', payload = {}, approvalId, surface } = options;
  const hash = deliveryHash(action, targetId, payload);
  if (approvalId) {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!row) throw makeError('APPROVAL_NOT_FOUND', 'Unknown record', { status_code: 403 });
    if (row.payload_sha256 !== hash) throw makeError('APPROVAL_PAYLOAD_MISMATCH', 'Scope changed', { status_code: 403 });
    throw makeError('APPROVAL_NOT_APPROVED', 'Historical records are read-only', { status_code: 403 });
  }
  const audit = recordAudit(db, { action: 'delivery.blocked', tier: 2, actor: 'gate',
    targetId: String(targetId), detail: { requested_action: action, payload_sha256: hash } });
  throw makeError('DELIVERY_NOT_AUTHORIZED', 'Protected action requires an authorized local operator', {
    status_code: 403, tier: 2, audit_id: audit.id, action, target_id: String(targetId), surface,
  });
}

export function listApprovals(db, { status = null, limit = 50 } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = status
    ? db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(status, cap)
    : db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?').all(cap);
  return rows.map((r) => ({ ...r, payload: safeJsonParse(r.payload_json, {}) }));
}

export function expireStaleApprovals(db, now = nowIso()) {
  const r = db.prepare("UPDATE approvals SET status = 'expired' WHERE status IN ('pending', 'approved') AND consumed_at IS NULL AND expires_at <= ?").run(now);
  return Number(r.changes || 0);
}
