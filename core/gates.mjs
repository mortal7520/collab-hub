import fs from 'node:fs';
import os from 'node:os';
import { getCallSites } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO_ROOT, assertSafeGitRef, boundedJson, makeError, nowIso, safeJsonParse, sha256Hex } from './config.mjs';
import { appendAuditRow, runInTx } from './db.mjs';

const TIER_0_ACTIONS = new Set(['status', 'poll', 'review', 'verify', 'tools_verify', 'reconcile']);
const TIER_1_ACTIONS = new Set(['run', 'worktree_create', 'steer', 'import_v7']);
const TIER_2_ACTIONS = new Set([
  'merge_worktree',
  'delete_dirty_worktree',
  'delete_branch',
  'external_send',
  'modify_production',
]);

function classifyActionTier(action) {
  const key = String(action || '').trim().toLowerCase();
  if (TIER_0_ACTIONS.has(key)) return 0;
  if (TIER_1_ACTIONS.has(key)) return 1;
  if (TIER_2_ACTIONS.has(key)) return 2;
  return 2;
}

export function deliveryHash(action, targetId, payload = {}) {
  const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v));
  return sha256Hex(JSON.stringify({ action: String(action), target_id: String(targetId || ''), payload: sortDeep(payload || {}) }));
}

function recordBlockedRequest(db, {
  action,
  targetId = '',
  summary = '',
  payload = {},
  ttlMinutes = 60,
} = {}) {
  const tier = classifyActionTier(action);
  const id = `apr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const now = nowIso();
  const expiresAt = new Date(Date.now() + Math.max(1, Math.min(1440, Number(ttlMinutes) || 60)) * 60000).toISOString();
  const payloadJson = boundedJson(payload, 16384);
  const payloadSha = deliveryHash(action, targetId, payload);

  runInTx(db, () => {
    db.prepare(`INSERT INTO approvals
      (id, action, tier, target_id, summary, payload_json, payload_sha256, status, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'blocked', ?, ?)`)
      .run(id, String(action), tier, String(targetId), String(summary || `${action} on ${targetId}`).slice(0, 240), payloadJson, payloadSha, expiresAt, now);

    appendAuditRow(db, {
      action: 'delivery.blocked',
      tier,
      actor: 'gate',
      targetId: String(targetId),
      approvalId: id,
      detail: { requested_action: action, payload_sha256: payloadSha, expires_at: expiresAt },
    });
  });

  return { id, action, tier, target_id: String(targetId), summary, payload_sha256: payloadSha, status: 'blocked', expires_at: expiresAt, created_at: now };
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
  const selected = regular(path.join(home, 'local', 'dashboard-release.txt')).toString().trim();
  if (!selected || selected !== path.basename(path.dirname(REPO_ROOT))) return null;
  return installedHost(policy, database, action);
}

function installedHost(policy, database, action) {
  const { username, uid } = os.userInfo();
  if (database !== policy.database || fs.realpathSync.native(database) !== database || fs.statSync(database).nlink !== 1 ||
      policy.release !== REPO_ROOT || username !== policy.username || uid !== policy.uid ||
      policy.node !== process.execPath) return null;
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

// No grant is minted. Reservation precedes the effect and survives an interrupted
// transport. The adapter owns remote readback and must never retry on ambiguity.
export function localDelivery(db, action, options) {
  return requireApproval(db, action, { ...options, [local]: true });
}

const local = Symbol('direct native delivery');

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

function reserve(db, action, { targetId, payload, expectedHash, routeName, validateOnly = false, revoke = false }) {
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
  if (options[local]) return reserve(db, action, options);
  const tier = classifyActionTier(action);
  if (tier < 2) return { allowed: true, tier, approval: null };
  const { targetId = '', summary = '', payload = {}, approvalId, surface } = options;
  const hash = deliveryHash(action, targetId, payload);
  if (approvalId) {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!row) throw makeError('APPROVAL_NOT_FOUND', 'Unknown record', { status_code: 403 });
    if (row.payload_sha256 !== hash) throw makeError('APPROVAL_PAYLOAD_MISMATCH', 'Scope changed', { status_code: 403 });
    throw makeError('APPROVAL_NOT_APPROVED', 'Historical records are read-only', { status_code: 403 });
  }
  const existing = db.prepare("SELECT id FROM approvals WHERE payload_sha256=? AND status='blocked' AND expires_at>?")
    .get(hash, nowIso());
  const req = existing || recordBlockedRequest(db, { action, targetId, summary, payload });
  throw makeError('DELIVERY_NOT_AUTHORIZED', 'Protected action requires an authorized local operator', {
    status_code: 403, tier: 2, approval_id: req.id, action, target_id: String(targetId), surface,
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
