import path from 'node:path';
import { assertSafeGitRef, makeError, safeJsonParse, sha256Hex } from './config.mjs';
import { appendAuditRow, recordAudit, runInTx } from './db.mjs';

export function deliveryHash(action, targetId, payload = {}) {
  const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v));
  return sha256Hex(JSON.stringify({ action: String(action), target_id: String(targetId || ''), payload: sortDeep(payload || {}) }));
}

// Receipts are for deduplication, never credentials. No sender or command
// is selected from data. Only the local command actually performs an effect.
function checkMerge(targetId, payload) {
  const { repo_dir, base_ref, branch_name, fast_forward } = payload;
  if (typeof repo_dir !== 'string' || !path.isAbsolute(repo_dir) ||
      typeof fast_forward !== 'boolean' || base_ref === branch_name || targetId !== branch_name ||
      !base_ref || !branch_name) throw makeError('DELIVERY_SCOPE', 'Incomplete merge');
  assertSafeGitRef(base_ref);
  assertSafeGitRef(branch_name);
  for (const key of ['base_sha', 'head_sha', 'head_tree']) {
    const oid = payload[key];
    if (typeof oid !== 'string' || !/^[a-f0-9]{40}$/.test(oid) || /^0+$/.test(oid)) {
      throw makeError('DELIVERY_SCOPE', 'Expected exact Git objects');
    }
  }
}

export function recordDelivery(db, action, { targetId, payload, expectedHash, validateOnly = false, revoke = false }) {
  if (!['merge_worktree', 'external_send', 'modify_production'].includes(action) ||
      typeof targetId !== 'string' || !targetId.trim() || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw makeError('DELIVERY_SCOPE', 'Unsupported local operation');
  }
  const hash = deliveryHash(action, targetId, payload);
  if (expectedHash !== hash) throw makeError('DELIVERY_DRIFT', 'Delivery content changed');
  const id = 'dlv_' + hash;
  return runInTx(db, () => {
    if (action === 'merge_worktree') checkMerge(targetId, payload);
    if (db.prepare('SELECT 1 FROM audit WHERE approval_id = ?').get(id)) {
      throw makeError('DELIVERY_CLOSED', 'Existing record. Inspect the original outcome.');
    }
    const result = { payload_sha256: hash };
    if (validateOnly) return result;
    const status = revoke ? 'revoked' : 'consumed';
    const audit = appendAuditRow(db, {
      action: 'delivery.' + status, tier: 2, actor: 'local',
      targetId, approvalId: id, detail: { action, payload_sha256: hash },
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
  return rejectUnsafeOperation(db, action, options);
}

// No interactive fallback. A blocked request finishes here.
export function rejectUnsafeOperation(db, action, options = {}) {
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
  const reason = action === 'merge_worktree' ? 'Merge needs the repository, branches and exact --from and --to commits'
    : action === 'delete_dirty_worktree' ? 'Uncommitted files preserved'
    : action === 'delete_branch' ? 'Worktree cleanup preserves branches'
    : action === 'external_send' ? 'No destination-specific sender on this interface. Nothing sent.'
    : 'Unsupported operation';
  throw makeError('DELIVERY_NOT_AUTHORIZED', reason, {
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
