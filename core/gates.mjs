import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { boundedJson, makeError, nowIso, safeJsonParse, sha256Hex } from './config.mjs';
import { appendAuditRow, runInTx } from './db.mjs';

const execFileAsync = promisify(execFile);

const TIER_0_ACTIONS = new Set(['status', 'poll', 'review', 'verify', 'tools_verify', 'reconcile']);
const TIER_1_ACTIONS = new Set(['run', 'worktree_create', 'steer', 'import_v7']);
const TIER_2_ACTIONS = new Set([
  'merge_worktree',
  'delete_dirty_worktree',
  'delete_branch',
  'external_send',
  'modify_production',
]);

// Server-minted verified human identities only (P0-1: no test bypass in production!)
const VERIFIED_HUMAN_ACTORS = new Set(['human:ui', 'human:winhello']);
// Only explicit WinRT UserConsentVerifierAvailability unavailable states may fall back to paired browser cookie
const WINHELLO_EXPLICIT_UNAVAILABLE = new Set(['DeviceNotPresent', 'NotConfiguredForUser', 'DisabledByPolicy']);

const WIN_HELLO_PS = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$ms = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })',
  'if ($ms.Count -ne 1) { throw ("AsTask reflection failed: expected 1 overload, found " + $ms.Count) }',
  '$m = $ms[0]',
  '[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null',
  '$avOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()',
  '$avT = $m.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @($avOp)); $avT.Wait()',
  '$av = [string]$avT.Result',
  'if ($av -ne "Available") { Write-Output ("UNAVAILABLE:" + $av); exit 0 }',
  '$rqOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($env:COLLAB_HUB_CONSENT_MSG)',
  '$rqT = $m.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($rqOp)); $rqT.Wait()',
  'Write-Output ("RESULT:" + [string]$rqT.Result)',
].join('; ');

/**
 * OS-level human presence verification via Windows Hello UserConsentVerifier (Secure Desktop / PIN / Biometric).
 * Strictly fail-closed on Windows: ONLY explicit WinRT unavailable enum states return available=false;
 * ANY error, empty output, or unknown state fails closed (available=true, verified=false).
 */
export async function verifyWindowsHelloConsent(message = 'CollabHub Tier-2 Approval') {
  if (process.platform !== 'win32') return { available: false, verified: false, reason: 'non_windows' };
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_HELLO_PS], {
      env: { ...process.env, COLLAB_HUB_CONSENT_MSG: String(message || 'CollabHub Approval').slice(0, 180) },
      encoding: 'utf8',
      timeout: 65000,
      windowsHide: true,
    });
    const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
    if (line.startsWith('UNAVAILABLE:')) {
      const state = line.slice(12).trim();
      if (WINHELLO_EXPLICIT_UNAVAILABLE.has(state)) return { available: false, verified: false, reason: state };
      return { available: true, verified: false, reason: state || 'unknown_winhello_state' };
    }
    if (line === 'RESULT:Verified') return { available: true, verified: true, actor: 'human:winhello' };
    return { available: true, verified: false, reason: line.replace(/^RESULT:/, '') || 'unverified' };
  } catch {
    return { available: true, verified: false, reason: 'winhello_check_failed' };
  }
}

function classifyActionTier(action) {
  const key = String(action || '').trim().toLowerCase();
  if (TIER_0_ACTIONS.has(key)) return 0;
  if (TIER_1_ACTIONS.has(key)) return 1;
  if (TIER_2_ACTIONS.has(key)) return 2;
  return 2;
}

function canonicalPayloadHash(action, targetId, payload = {}) {
  const sortDeep = (v) => (Array.isArray(v) ? v.map(sortDeep)
    : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])])) : v));
  return sha256Hex(JSON.stringify({ action: String(action), target_id: String(targetId || ''), payload: sortDeep(payload || {}) }));
}

function createApprovalRequest(db, {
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
  const payloadSha = canonicalPayloadHash(action, targetId, payload);

  runInTx(db, () => {
    db.prepare(`INSERT INTO approvals
      (id, action, tier, target_id, summary, payload_json, payload_sha256, status, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(id, String(action), tier, String(targetId), String(summary || `${action} on ${targetId}`).slice(0, 240), payloadJson, payloadSha, expiresAt, now);

    appendAuditRow(db, {
      action: 'approval.requested',
      tier,
      actor: 'gate',
      targetId: String(targetId),
      approvalId: id,
      detail: { requested_action: action, payload_sha256: payloadSha, expires_at: expiresAt },
    });
  });

  return { id, action, tier, target_id: String(targetId), summary, payload_sha256: payloadSha, status: 'pending', expires_at: expiresAt, created_at: now };
}

/**
 * P0-1 & P1-12: Only server-verified human authentication channels ('human:ui' / 'human:tty')
 * may decide approvals. Decision + hash-chained audit row commit atomically in ONE transaction.
 */
export function decideApproval(db, approvalId, { decision, verifiedActor, note = '' } = {}) {
  if (!VERIFIED_HUMAN_ACTORS.has(String(verifiedActor || ''))) {
    throw makeError('HUMAN_AUTH_REQUIRED', 'Approvals require verified paired browser session or Windows Hello presence', { status_code: 403 });
  }
  const norm = String(decision || '').toLowerCase();
  if (!['approve', 'approved', 'reject', 'rejected'].includes(norm)) {
    throw makeError('INVALID_DECISION', 'Decision must be "approve" or "reject"');
  }
  const nextStatus = norm.startsWith('approve') ? 'approved' : 'rejected';
  const now = nowIso();

  const res = runInTx(db, () => {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!row) throw makeError('APPROVAL_NOT_FOUND', `Approval not found: ${approvalId}`, { status_code: 404 });
    if (row.status !== 'pending') throw makeError('APPROVAL_ALREADY_DECIDED', `Approval ${approvalId} is already ${row.status}`, { status_code: 409 });
    if (row.expires_at <= now) {
      db.prepare("UPDATE approvals SET status = 'expired' WHERE id = ?").run(approvalId);
      return { _expired: true, expires_at: row.expires_at };
    }
    db.prepare('UPDATE approvals SET status = ?, decided_by = ?, decision_note = ?, decided_at = ? WHERE id = ?')
      .run(nextStatus, verifiedActor, String(note || '').slice(0, 240), now, approvalId);
    const out = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    appendAuditRow(db, {
      action: `approval.${nextStatus}`,
      tier: out.tier,
      actor: verifiedActor,
      targetId: out.target_id,
      approvalId: out.id,
      detail: { requested_action: out.action, note: String(note || '').slice(0, 240) },
    });
    return out;
  });
  if (res?._expired) {
    throw makeError('APPROVAL_EXPIRED', `Approval ${approvalId} expired at ${res.expires_at}`, { status_code: 410 });
  }
  return { ...res, payload: safeJsonParse(res.payload_json, {}) };
}

function assertApprovalRowValid(db, row, { action, targetId, expectedHash, approvalId, now, inTx = false } = {}) {
  if (!row) throw makeError('APPROVAL_NOT_FOUND', `Approval "${approvalId}" not found`, { status_code: 403 });
  if (row.action !== String(action) || row.target_id !== String(targetId)) {
    throw makeError('APPROVAL_SCOPE_MISMATCH', `Approval "${approvalId}" does not match action="${action}" target="${targetId}"`, { status_code: 403 });
  }
  if (row.payload_sha256 !== expectedHash) {
    throw makeError('APPROVAL_PAYLOAD_MISMATCH', `Approval "${approvalId}" payload hash mismatch (request mutated after approval)`, { status_code: 403 });
  }
  if (row.status !== 'approved') {
    throw makeError('APPROVAL_NOT_APPROVED', `Approval "${approvalId}" status is "${row.status}", expected "approved"`, { status_code: 403 });
  }
  if (!VERIFIED_HUMAN_ACTORS.has(String(row.decided_by || ''))) {
    throw makeError('UNVERIFIED_APPROVER', `Approval "${approvalId}" was not decided by a verified human channel`, { status_code: 403 });
  }
  if (row.consumed_at) {
    throw makeError('APPROVAL_ALREADY_CONSUMED', `Approval "${approvalId}" was already consumed at ${row.consumed_at}`, { status_code: 403 });
  }
  if (row.expires_at <= now) {
    db.prepare("UPDATE approvals SET status = 'expired' WHERE id = ?").run(row.id);
    if (inTx) return { _expired: true, expires_at: row.expires_at };
    throw makeError('APPROVAL_EXPIRED', `Approval "${approvalId}" expired at ${row.expires_at}`, { status_code: 403 });
  }
  return { _expired: false };
}

/**
 * Code-level fail-closed gate required before ANY Tier-2 action across MCP, HTTP, and CLI.
 * Consumes approval and appends audit row atomically inside ONE SQLite transaction (P1-12).
 */
export function requireApproval(db, action, {
  targetId = '',
  summary = '',
  payload = {},
  approvalId = null,
  actor = 'system',
  surface = 'unknown',
  validateOnly = false,
} = {}) {
  const tier = classifyActionTier(action);
  if (tier < 2) return { allowed: true, tier, approval: null };

  const expectedHash = canonicalPayloadHash(action, targetId, payload);
  const now = nowIso();

  if (!approvalId) {
    const existing = db.prepare("SELECT * FROM approvals WHERE action = ? AND target_id = ? AND payload_sha256 = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
      .get(String(action), String(targetId), expectedHash, now);
    const req = existing || createApprovalRequest(db, { action, targetId, summary, payload });
    throw makeError('APPROVAL_REQUIRED', `Tier-2 action "${action}" on "${targetId}" requires explicit human approval (${req.id})`, {
      status_code: 403,
      tier: 2,
      approval_id: req.id,
      action,
      target_id: String(targetId),
      surface,
    });
  }

  if (validateOnly) {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(String(approvalId));
    assertApprovalRowValid(db, row, { action, targetId, expectedHash, approvalId, now });
    return { allowed: true, tier: 2, approval: row, validated_only: true };
  }

  const txRes = runInTx(db, () => {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(String(approvalId));
    const chk = assertApprovalRowValid(db, row, { action, targetId, expectedHash, approvalId, now, inTx: true });
    if (chk?._expired) return chk;
    const res = db.prepare("UPDATE approvals SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved' AND consumed_at IS NULL")
      .run(now, row.id);
    if (res.changes !== 1) throw makeError('APPROVAL_RACE_CONFLICT', `Approval "${approvalId}" could not be atomically consumed`, { status_code: 409 });
    const consumed = db.prepare('SELECT * FROM approvals WHERE id = ?').get(row.id);
    const audit = appendAuditRow(db, {
      action: `tier2.${action}`,
      tier: 2,
      actor: String(actor || 'system'),
      targetId: String(targetId),
      approvalId: consumed.id,
      detail: { surface, decided_by: consumed.decided_by, payload_sha256: expectedHash },
    });
    return { allowed: true, tier: 2, approval: consumed, audit };
  });
  if (txRes?._expired) {
    throw makeError('APPROVAL_EXPIRED', `Approval "${approvalId}" expired at ${txRes.expires_at}`, { status_code: 403 });
  }
  return txRes;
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
