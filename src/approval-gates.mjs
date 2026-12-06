/**
 * CollabHub v3.2.0 — Runtime Execution Brakes & Human-in-the-Loop Approval Gates (`src/approval-gates.mjs`)
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { evaluateApprovalPolicy, isTrustedPolicyToken } from './approval-policy.mjs';
import { redactArtifactSecrets } from './artifacts.mjs';
import { logEvent } from './db.mjs';
import { clampInt, makeError, nowIso, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';

export const BRAKE_KINDS = Object.freeze(['scope_allow', 'scope_deny', 'risk_gate', 'fanout_brake', 'retry_brake', 'stuck_brake']);
export const BRAKE_EFFECTS = Object.freeze(['allow', 'deny', 'require_approval']);
export const APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'executing', 'rejected', 'expired', 'consumed']);
export const APPROVAL_ACTION_TYPES = Object.freeze(['task_dispatch', 'worktree_merge', 'inbox_promote', 'upgrade_dispatch', 'custom']);
export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);

const MAX_PATTERN_LENGTH = 240, MAX_PATTERN_SEGMENTS = 16, MAX_RESUME_BYTES = 264 * 1024, MAX_PREVIEW_BYTES = 4000;
const VALID_BRAKE_KINDS = new Set(BRAKE_KINDS), VALID_BRAKE_EFFECTS = new Set(BRAKE_EFFECTS);
const VALID_RISK_LEVELS = new Set(RISK_LEVELS), VALID_ACTION_TYPES = new Set(APPROVAL_ACTION_TYPES);

const parseJsonArray = (raw, fb = ['*']) => {
  if (Array.isArray(raw)) return raw;
  const p = safeJsonParse(raw || '[]', null);
  return Array.isArray(p) && p.length ? p : fb;
};
const parseJsonObj = (raw, fb = {}) => {
  const p = safeJsonParse(raw, null);
  return p && typeof p === 'object' ? p : fb;
};

const parseBrakeRow = (r) => r && ({
  brake_id: r.brake_id, name: r.name, kind: r.kind, scope_project: r.scope_project || '*', target_pattern: r.target_pattern || '*',
  action_types: parseJsonArray(r.action_types_json, ['*']), risk_level: r.risk_level || 'high', threshold: r.threshold ?? null,
  effect: r.effect || 'require_approval', reason: r.reason || '', enabled: Boolean(r.enabled), created_at: r.created_at, updated_at: r.updated_at,
});

function parseApprovalRow(r) {
  if (!r) return null;
  const resumePayload = r.resume_payload_json ? parseJsonObj(r.resume_payload_json, null) : null;
  return {
    approval_id: r.approval_id, status: r.status, risk_level: r.risk_level || 'high', action_type: r.action_type,
    actor: r.actor || 'collab-hub', member: r.member || null, project_dir: r.project_dir || null, batch_id: r.batch_id || null,
    summary: r.summary, payload_sha256: r.payload_sha256, payload_preview: parseJsonObj(r.payload_preview_json, {}),
    resume_payload: resumePayload, can_resume: Boolean(resumePayload && !resumePayload.__secrets_redacted && !resumePayload.__oversized),
    matched_brake_id: r.matched_brake_id || null, decision_by: r.decision_by || null, decision_note: r.decision_note || null,
    decided_at: r.decided_at || null, consumed_at: r.consumed_at || null, expires_at: r.expires_at, created_at: r.created_at, updated_at: r.updated_at,
  };
}

function globMatchBounded(pat, txt) {
  let pi = 0, ti = 0, star = -1, match = 0;
  while (ti < txt.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === txt[ti])) { pi += 1; ti += 1; }
    else if (pi < pat.length && pat[pi] === '*') { star = pi; match = ti; pi += 1; }
    else if (star !== -1) { pi = star + 1; match += 1; ti = match; }
    else return false;
  }
  while (pi < pat.length && pat[pi] === '*') pi += 1;
  return pi === pat.length;
}

export function matchSafeWildcard(pattern, value) {
  const rawPat = String(pattern ?? '').trim();
  if (!rawPat || rawPat === '*') return true;
  const target = String(value ?? '').normalize('NFC').replaceAll('\\', '/').trim().toLowerCase();
  for (const seg of rawPat.split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_PATTERN_SEGMENTS)) {
    if (seg === '*' || globMatchBounded(seg.normalize('NFC').replaceAll('\\', '/').toLowerCase(), target)) return true;
  }
  return false;
}

function normalizeProjectDirCompare(p) {
  const norm = String(p || '').normalize('NFC').trim().replaceAll('\\', '/');
  if (!norm) return '';
  return ((norm.length > 1 ? norm.replace(/\/+$/, '') : norm) || norm).toLowerCase();
}

function findMatchingTaskDirs(db, targetDir, extraWhere = '', extraParams = []) {
  const norm = normalizeProjectDirCompare(targetDir);
  if (!norm) return [];
  return db.prepare(`SELECT DISTINCT project_dir FROM tasks${extraWhere ? ` WHERE ${extraWhere}` : ''}`).all(...extraParams)
    .map((r) => r.project_dir).filter((d) => normalizeProjectDirCompare(d) === norm);
}

function brakeMatchesProject(scopeProject, projectQuery) {
  const cleanScope = String(scopeProject || '*').trim() || '*';
  if (cleanScope === '*') return true;
  const cleanQuery = String(projectQuery || '').trim();
  if (!cleanQuery) return false;
  const scopeNorm = normalizeProjectDirCompare(cleanScope), queryNorm = normalizeProjectDirCompare(cleanQuery);
  if (scopeNorm && scopeNorm === queryNorm) return true;
  const queryBase = (queryNorm.includes('/') || /^[a-z]:$/i.test(queryNorm)) ? path.posix.basename(queryNorm) : queryNorm;
  return Boolean(queryBase && scopeNorm === queryBase) || matchSafeWildcard(cleanScope, cleanQuery);
}

const normalizePathForHash = (p) => {
  const raw = String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
};

function canonicalizeJsonValue(val, depth = 0) {
  if (depth > 16) throw makeError('APPROVAL_PAYLOAD_DEPTH_EXCEEDED', 'APPROVAL_PAYLOAD_DEPTH_EXCEEDED: approval payload exceeds maximum canonicalization depth');
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map((it) => canonicalizeJsonValue(it, depth + 1));
  if (typeof val === 'object') {
    const sorted = Object.create(null);
    for (const k of Object.keys(val).sort()) if (val[k] !== undefined) sorted[k] = canonicalizeJsonValue(val[k], depth + 1);
    return sorted;
  }
  return val;
}

function redactAndBoundValue(val, depth = 0) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return redactArtifactSecrets(val).text.slice(0, 400);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth > 5) return '[MAX_DEPTH_REDACTED]';
  if (Array.isArray(val)) return val.slice(0, 25).map((it) => redactAndBoundValue(it, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).slice(0, 25)) if (val[k] !== undefined) out[redactArtifactSecrets(String(k)).text.slice(0, 80)] = redactAndBoundValue(val[k], depth + 1);
    return out;
  }
  return '[UNSUPPORTED_REDACTED]';
}

function buildBoundedPreviewJson(payloadPreview, fallbackSummary) {
  const obj = payloadPreview && typeof payloadPreview === 'object' ? redactAndBoundValue(payloadPreview) : {};
  const raw = redactArtifactSecrets(JSON.stringify(obj)).text;
  return Buffer.byteLength(raw, 'utf8') <= MAX_PREVIEW_BYTES
    ? raw
    : JSON.stringify({ _truncated: true, summary: redactArtifactSecrets(String(fallbackSummary || '')).text.slice(0, 300), keys: Object.keys(obj).slice(0, 20) });
}

export function computeApprovalPayloadHash({ actionType = 'task_dispatch', member = '', role = '', projectDir = '', title = '', prompt = '', batchId = null, reservePaths = [], extra = null } = {}) {
  const paths = Array.isArray(reservePaths) ? reservePaths.map((p) => String(p || '').trim().replaceAll('\\', '/')).filter(Boolean).sort() : [];
  return sha256Hex(JSON.stringify({
    action_type: String(actionType || 'task_dispatch').trim(), member: String(member || '').trim(), role: String(role || '').trim(),
    project_dir: normalizePathForHash(projectDir), title: String(title || '').trim(), prompt: String(prompt || ''),
    batch_id: batchId ? String(batchId).trim() : null, reserve_paths: paths, extra: canonicalizeJsonValue(extra ?? null),
  }));
}

export function saveExecutionBrake(db, { brakeId = null, name, kind, scopeProject = '*', targetPattern = '*', actionTypes = ['*'], riskLevel = 'high', threshold = null, effect = null, reason = '', enabled = true } = {}) {
  const cleanName = String(name || '').trim().slice(0, 120), cleanKind = String(kind || '').trim();
  if (!cleanName) throw new Error('Brake name is required');
  if (!VALID_BRAKE_KINDS.has(cleanKind)) throw new Error(`Invalid brake kind "${kind}". Allowed: ${BRAKE_KINDS.join(', ')}`);
  const defaultEff = cleanKind === 'scope_allow' ? 'allow' : (cleanKind === 'scope_deny' ? 'deny' : 'require_approval');
  const cleanEffect = String(effect || defaultEff).trim();
  if (!VALID_BRAKE_EFFECTS.has(cleanEffect)) throw new Error(`Invalid brake effect "${effect}". Allowed: ${BRAKE_EFFECTS.join(', ')}`);
  if (cleanKind === 'scope_allow' && cleanEffect !== 'allow') throw new Error('scope_allow brake must use effect="allow"');
  if (cleanKind === 'scope_deny' && cleanEffect !== 'deny') throw new Error('scope_deny brake must use effect="deny"');

  const cleanRisk = VALID_RISK_LEVELS.has(String(riskLevel || 'high')) ? String(riskLevel || 'high') : 'high';
  let cleanThreshold = null;
  if (cleanKind === 'fanout_brake' || cleanKind === 'retry_brake') {
    const n = Number(threshold);
    if (!Number.isFinite(n) || n < 1) throw new Error(`${cleanKind} requires a positive integer threshold`);
    cleanThreshold = clampInt(Math.round(n), 1, 500, 1);
  } else if (threshold != null && Number.isFinite(Number(threshold)) && Number(threshold) >= 1) {
    cleanThreshold = clampInt(Math.round(Number(threshold)), 1, 500, 1);
  }

  const actions = Array.isArray(actionTypes) && actionTypes.length ? actionTypes.map((a) => String(a).trim()).filter(Boolean).slice(0, 10) : ['*'];
  const cleanScope = String(scopeProject || '*').trim().slice(0, 120) || '*';
  const rawPattern = String(targetPattern ?? '*').trim() || '*';
  if (rawPattern.length > MAX_PATTERN_LENGTH) throw new Error(`target_pattern exceeds ${MAX_PATTERN_LENGTH} character limit`);
  if (rawPattern.split(',').map((s) => s.trim()).filter(Boolean).length > MAX_PATTERN_SEGMENTS) throw new Error(`target_pattern exceeds ${MAX_PATTERN_SEGMENTS} comma-separated segments`);
  const id = brakeId ? String(brakeId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48) : `brk_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (!id) throw new Error('Invalid brake_id');

  const now = nowIso();
  db.prepare(`INSERT INTO execution_brakes (brake_id, name, kind, scope_project, target_pattern, action_types_json, risk_level, threshold, effect, reason, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brake_id) DO UPDATE SET name=excluded.name, kind=excluded.kind, scope_project=excluded.scope_project,
      target_pattern=excluded.target_pattern, action_types_json=excluded.action_types_json, risk_level=excluded.risk_level,
      threshold=excluded.threshold, effect=excluded.effect, reason=excluded.reason, enabled=excluded.enabled, updated_at=excluded.updated_at`)
    .run(id, cleanName, cleanKind, cleanScope, rawPattern, JSON.stringify(actions), cleanRisk, cleanThreshold, cleanEffect, redactArtifactSecrets(String(reason || '').trim()).text.slice(0, 300), enabled ? 1 : 0, now, now);
  const row = parseBrakeRow(db.prepare('SELECT * FROM execution_brakes WHERE brake_id = ?').get(id));
  logEvent(db, { eventType: 'brake.saved', actor: 'collab-hub', payload: { brake_id: row.brake_id, kind: row.kind, effect: row.effect, scope_project: row.scope_project } });
  return row;
}

export function listExecutionBrakes(db, { enabledOnly = false, project = null } = {}) {
  const rows = db.prepare(`SELECT * FROM execution_brakes ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY updated_at DESC, brake_id ASC`).all().map(parseBrakeRow);
  return project ? rows.filter((b) => brakeMatchesProject(b.scope_project, project)) : rows;
}

export function deleteExecutionBrake(db, brakeId) {
  if (!db.prepare('DELETE FROM execution_brakes WHERE brake_id = ?').run(String(brakeId || '')).changes) throw new Error(`Execution brake not found: ${brakeId}`);
  return { deleted: true, brake_id: String(brakeId) };
}

export function expireStaleApprovals(db, now = nowIso()) {
  const res = db.prepare("UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?").run(now, now);
  return { expired_count: Number(res.changes || 0), checked_at: now };
}

export function createApprovalRequest(db, { actionType = 'task_dispatch', riskLevel = 'high', actor = 'collab-hub', member = null, projectDir = '', batchId = null, summary, payloadSha256, payloadPreview = {}, resumePayload = null, matchedBrakeId = null, ttlMinutes = 60 } = {}) {
  const cleanAction = VALID_ACTION_TYPES.has(String(actionType || 'task_dispatch')) ? String(actionType || 'task_dispatch') : 'custom';
  const cleanRisk = VALID_RISK_LEVELS.has(String(riskLevel || 'high')) ? String(riskLevel || 'high') : 'high';
  const cleanSummary = redactArtifactSecrets(String(summary || '').trim().slice(0, 300)).text;
  if (!cleanSummary) throw new Error('Approval summary is required');
  const sha = String(payloadSha256 || '').trim() || computeApprovalPayloadHash({ actionType: cleanAction, member: member || '', projectDir, title: cleanSummary });
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  expireStaleApprovals(db, now);

  const existing = db.prepare("SELECT * FROM approval_requests WHERE action_type = ? AND payload_sha256 = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1").get(cleanAction, sha, now);
  if (existing) return { ...parseApprovalRow(existing), deduplicated: true };

  const approvalId = `apr_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const expiresAt = new Date(nowMs + clampInt(ttlMinutes, 1, 1440, 60) * 60000).toISOString();
  let resumeJson = null;
  if (resumePayload && typeof resumePayload === 'object') {
    const raw = JSON.stringify(resumePayload), bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > MAX_RESUME_BYTES) resumeJson = JSON.stringify({ __oversized: true, bytes, note: 'Resume snapshot exceeded max size; re-submit manually with approval_id.' });
    else resumeJson = redactArtifactSecrets(raw).redacted ? JSON.stringify({ __secrets_redacted: true, note: 'Resume snapshot withheld because payload contained inline secrets.' }) : raw;
  }
  db.prepare(`INSERT INTO approval_requests (approval_id, status, risk_level, action_type, actor, member, project_dir, batch_id, summary, payload_sha256, payload_preview_json, resume_payload_json, matched_brake_id, expires_at, created_at, updated_at)
    VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(approvalId, cleanRisk, cleanAction, String(actor || 'collab-hub').slice(0, 64), member || null, projectDir || null, batchId || null, cleanSummary, sha, buildBoundedPreviewJson(payloadPreview, cleanSummary), resumeJson, matchedBrakeId || null, expiresAt, now, now);
  const row = parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(approvalId));
  logEvent(db, { eventType: 'approval.requested', actor: row.actor, payload: { approval_id: row.approval_id, action_type: row.action_type, risk_level: row.risk_level, member: row.member, matched_brake_id: row.matched_brake_id, payload_sha256: row.payload_sha256 } });
  return { ...row, deduplicated: false };
}

export function listApprovalRequests(db, { status = null, limit = 50, skipExpire = false } = {}) {
  const now = nowIso();
  if (!skipExpire) expireStaleApprovals(db, now);
  const cap = clampInt(limit, 1, 200, 50);
  const norm = (row) => { const p = parseApprovalRow(row); return p && p.status === 'pending' && p.expires_at && p.expires_at <= now ? { ...p, status: 'expired' } : p; };
  let rows;
  if (status === 'pending') rows = db.prepare("SELECT * FROM approval_requests WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?").all(now, cap);
  else if (status === 'expired') rows = db.prepare("SELECT * FROM approval_requests WHERE status = 'expired' OR (status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?) ORDER BY created_at DESC LIMIT ?").all(now, cap);
  else if (status) rows = db.prepare('SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(String(status), cap);
  else rows = db.prepare('SELECT * FROM approval_requests ORDER BY created_at DESC LIMIT ?').all(cap);

  const counts = { pending: 0, approved: 0, executing: 0, rejected: 0, expired: 0, consumed: 0 };
  for (const r of db.prepare("SELECT CASE WHEN status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? THEN 'expired' ELSE status END AS eff_status, COUNT(*) AS c FROM approval_requests GROUP BY eff_status").all(now)) {
    if (Object.hasOwn(counts, r.eff_status)) counts[r.eff_status] = Number(r.c || 0);
  }
  return { approvals: rows.map(norm), counts };
}

function assertAllowedDecider(decidedBy, trustedPolicyToken) {
  const cleanBy = String(decidedBy || 'operator').trim().slice(0, 64) || 'operator';
  if (/^policy:/i.test(cleanBy) && !isTrustedPolicyToken(trustedPolicyToken)) {
    throw makeError('POLICY_DECIDER_FORBIDDEN', `POLICY_DECIDER_FORBIDDEN: External callers cannot forge policy decider "${cleanBy}"`);
  }
  return cleanBy;
}

export function decideApprovalRequest(db, { approvalId, decision, decidedBy = 'operator', note = '', trustedPolicyToken } = {}) {
  const rawDec = String(decision || '').trim().toLowerCase();
  const targetStatus = rawDec === 'approve' || rawDec === 'approved' ? 'approved' : (rawDec === 'reject' || rawDec === 'rejected' ? 'rejected' : null);
  if (!targetStatus) throw new Error(`Invalid decision "${decision}". Use: approve | reject`);
  const now = nowIso(), cleanBy = assertAllowedDecider(decidedBy, trustedPolicyToken);
  const cleanNote = redactArtifactSecrets(String(note || '').trim().slice(0, 500)).text;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
    if (!row) throw makeError('APPROVAL_NOT_FOUND', `Approval request not found: ${approvalId}`);
    if (row.status !== 'pending') throw makeError('APPROVAL_ALREADY_DECIDED', `APPROVAL_ALREADY_DECIDED: Approval ${approvalId} is already in status=${row.status}`);
    if (row.expires_at <= now) {
      db.prepare("UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE approval_id = ?").run(now, row.approval_id);
      db.exec('COMMIT;');
      throw makeError('APPROVAL_EXPIRED', `APPROVAL_EXPIRED: Approval ${approvalId} expired at ${row.expires_at}`);
    }
    db.prepare("UPDATE approval_requests SET status = ?, decision_by = ?, decision_note = ?, decided_at = ?, updated_at = ? WHERE approval_id = ? AND status = 'pending'")
      .run(targetStatus, cleanBy, cleanNote || null, now, now, row.approval_id);
    db.exec('COMMIT;');
  } catch (err) {
    if (err?.code === 'APPROVAL_EXPIRED') throw err;
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
  const updated = parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
  logEvent(db, { eventType: targetStatus === 'approved' ? 'approval.approved' : 'approval.rejected', actor: cleanBy, payload: { approval_id: updated.approval_id, action_type: updated.action_type, decision_note: updated.decision_note } });
  return updated;
}

function throwApprovalTxFailure(db, { approvalId, expectedActionType = null, expectedPayloadSha256, now }) {
  const row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
  if (!row) throw makeError('APPROVAL_NOT_FOUND', `APPROVAL_NOT_FOUND: ${approvalId}`);
  if (expectedActionType && row.action_type !== expectedActionType) throw makeError('APPROVAL_ACTION_MISMATCH', `APPROVAL_ACTION_MISMATCH: Approval ${approvalId} is for ${row.action_type}, expected ${expectedActionType}`);
  if (row.payload_sha256 !== expectedPayloadSha256) throw makeError('APPROVAL_PAYLOAD_MISMATCH', `APPROVAL_PAYLOAD_MISMATCH: Approval ${approvalId} payload hash mismatch`);
  if (row.status === 'executing') throw makeError('APPROVAL_IN_FLIGHT', `APPROVAL_IN_FLIGHT: Approval ${approvalId} is currently executing`);
  if (row.status === 'consumed') throw makeError('APPROVAL_ALREADY_CONSUMED', `APPROVAL_ALREADY_CONSUMED: Approval ${approvalId} has already been consumed`);
  if (row.expires_at <= now || row.status === 'expired') throw makeError('APPROVAL_EXPIRED', `APPROVAL_EXPIRED: Approval ${approvalId} has expired`);
  throw makeError('APPROVAL_NOT_APPROVED', `APPROVAL_NOT_APPROVED: Approval ${approvalId} is in status=${row.status}`);
}

function transitionApprovedTx(db, nextStatus, { approvalId, expectedActionType = null, expectedPayloadSha256 } = {}) {
  const now = nowIso(), setSql = nextStatus === 'consumed' ? "status = 'consumed', consumed_at = ?, updated_at = ?" : "status = 'executing', updated_at = ?";
  const head = nextStatus === 'consumed' ? [now, now] : [now];
  const tail = expectedActionType ? [String(approvalId || ''), String(expectedPayloadSha256 || ''), now, String(expectedActionType)] : [String(approvalId || ''), String(expectedPayloadSha256 || ''), now];
  const res = db.prepare(`UPDATE approval_requests SET ${setSql} WHERE approval_id = ? AND status = 'approved' AND payload_sha256 = ? AND expires_at > ?${expectedActionType ? ' AND action_type = ?' : ''}`).run(...head, ...tail);
  if (Number(res.changes || 0) === 1) {
    logEvent(db, { eventType: nextStatus === 'consumed' ? 'approval.consumed' : 'approval.executing', actor: 'collab-hub', payload: { approval_id: String(approvalId), payload_sha256: String(expectedPayloadSha256) } });
    return parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
  }
  throwApprovalTxFailure(db, { approvalId, expectedActionType, expectedPayloadSha256, now });
}

export const consumeApprovalTx = (db, opts) => transitionApprovedTx(db, 'consumed', opts);
export const claimApprovalForExecutionTx = (db, opts) => transitionApprovedTx(db, 'executing', opts);

export function finalizeApprovalExecutionTx(db, { approvalId } = {}) {
  const now = nowIso();
  const res = db.prepare("UPDATE approval_requests SET status = 'consumed', consumed_at = ?, updated_at = ? WHERE approval_id = ? AND status = 'executing'").run(now, now, String(approvalId || ''));
  if (Number(res.changes || 0) !== 1) throw makeError('APPROVAL_NOT_EXECUTING', `APPROVAL_NOT_EXECUTING: Approval ${approvalId} could not finalize from executing state`);
  logEvent(db, { eventType: 'approval.consumed', actor: 'collab-hub', payload: { approval_id: String(approvalId) } });
  return parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
}

export function releaseClaimedApprovalTx(db, { approvalId } = {}) {
  const res = db.prepare("UPDATE approval_requests SET status = 'approved', updated_at = ? WHERE approval_id = ? AND status = 'executing'").run(nowIso(), String(approvalId || ''));
  return { released: Number(res.changes || 0) === 1, approval_id: String(approvalId || '') };
}

function resolveApprovalOverride(db, { approvalId, actionType, payloadSha256, matchedBrake, gateReason }) {
  const out = (decision, code, reason, extra = {}) => ({ decision, code, reason, matched_brake: matchedBrake, payload_sha256: payloadSha256, consume_approval: false, approval_id: approvalId || null, ...extra });
  if (!approvalId) return out('require_approval', 'APPROVAL_REQUIRED', gateReason, { approval_id: null });
  const now = nowIso(), row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId));
  if (!row) return out('deny', 'APPROVAL_NOT_FOUND', `Approval token not found: ${approvalId}`);
  if (actionType && row.action_type !== actionType) return out('deny', 'APPROVAL_ACTION_MISMATCH', `Approval token ${approvalId} is scoped to ${row.action_type}, not ${actionType}`);
  if (row.payload_sha256 !== payloadSha256) return out('deny', 'APPROVAL_PAYLOAD_MISMATCH', `Approval token ${approvalId} does not match action payload`);
  if (row.status === 'executing') return out('deny', 'APPROVAL_IN_FLIGHT', `Approval token ${approvalId} is currently executing`);
  if (row.status === 'consumed') return out('deny', 'APPROVAL_ALREADY_CONSUMED', `Approval token ${approvalId} has already been consumed`);
  if (row.status === 'rejected') return out('deny', 'APPROVAL_REJECTED', `Approval token ${approvalId} was rejected by ${row.decision_by || 'operator'}`);
  if (row.status === 'expired' || row.expires_at <= now) return out('deny', 'APPROVAL_EXPIRED', `Approval token ${approvalId} has expired`);
  if (row.status === 'pending') return out('require_approval', 'APPROVAL_REQUIRED', `Approval ${approvalId} is still pending operator decision`);
  if (row.status === 'approved') return out('allow', 'APPROVED', `Approved by ${row.decision_by || 'operator'}`, { consume_approval: true, approved_by: row.decision_by || null });
  return out('deny', 'APPROVAL_INVALID', `Approval ${approvalId} has unsupported status=${row.status}`);
}

export function evaluateExecutionGates(db, { actionType = 'task_dispatch', member = '', role = '', projectDir = '', title = '', prompt = '', batchId = null, reservePaths = [], approvalId = null, extra = null, allowPolicyAutoApprove = true, recordAudit = true } = {}) {
  const payloadSha = computeApprovalPayloadHash({ actionType, member, role, projectDir, title, prompt, batchId, reservePaths, extra });
  const verdict = (decision, code, reason, matched_brake = null, ext = {}) => ({ decision, code, reason, matched_brake, payload_sha256: payloadSha, consume_approval: false, approval_id: approvalId || null, ...ext });

  const policy = evaluateApprovalPolicy(db, { actionType, member, role, prompt, title, reservePaths, projectDir, payloadSha256: payloadSha, verifiedIsolatedWorkspace: extra?.verified_isolated_workspace === true });
  if (policy.decision === 'deny') {
    if (approvalId && policy.code !== 'FLEET_PAUSED') {
      const ov = resolveApprovalOverride(db, { approvalId, actionType, payloadSha256: payloadSha, matchedBrake: null, gateReason: policy.reason });
      if (ov.decision === 'deny' && ov.code === 'APPROVAL_PAYLOAD_MISMATCH') return ov;
    }
    return verdict('deny', policy.code, policy.reason);
  }

  const cleanDir = String(projectDir || '').trim(), projectBase = cleanDir ? path.basename(cleanDir) : '';
  const brakes = listExecutionBrakes(db, { enabledOnly: true }).filter((b) => brakeMatchesProject(b.scope_project, cleanDir) && (b.action_types.includes('*') || b.action_types.includes(actionType)));
  const resPaths = Array.isArray(reservePaths) ? reservePaths.map((p) => String(p || '').trim()).filter(Boolean) : [];
  const matchSubjects = [cleanDir, projectBase, ...resPaths, member, role, title].filter(Boolean);

  for (const brk of brakes.filter((b) => b.kind === 'scope_deny')) {
    if (matchSubjects.some((s) => matchSafeWildcard(brk.target_pattern, s))) return verdict('deny', 'SCOPE_DENIED', brk.reason || `Blocked by scope_deny brake "${brk.name}" (${brk.target_pattern})`, brk);
  }
  const allowRules = brakes.filter((b) => b.kind === 'scope_allow');
  if (allowRules.length > 0) {
    const dirSubs = [cleanDir, projectBase].filter(Boolean);
    const dirOk = dirSubs.length === 0 || allowRules.some((b) => dirSubs.some((s) => matchSafeWildcard(b.target_pattern, s)));
    const pathsOk = resPaths.every((p) => allowRules.some((b) => matchSafeWildcard(b.target_pattern, p)));
    if (!dirOk || !pathsOk) return verdict('deny', 'OUT_OF_SCOPE', allowRules[0].reason || `Target outside allowed execution scope (${allowRules.map((r) => r.target_pattern).join(', ')})`, allowRules[0]);
  }

  let pendingTrigger = null;
  for (const brk of brakes.filter((b) => b.kind === 'fanout_brake' && Number(b.threshold) > 0)) {
    let count = 0;
    if (batchId) count = Number(db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE batch_id = ?').get(String(batchId))?.c || 0);
    else if (cleanDir) {
      const activeWhere = "state IN ('created', 'dispatching', 'dispatched', 'running', 'stalled', 'uncertain', 'needs_input')";
      const dirs = findMatchingTaskDirs(db, cleanDir, activeWhere);
      for (let i = 0; i < dirs.length; i += 400) {
        const chunk = dirs.slice(i, i + 400);
        count += Number(db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE project_dir IN (${chunk.map(() => '?').join(', ')}) AND ${activeWhere}`).get(...chunk)?.c || 0);
      }
    }
    if (count >= Number(brk.threshold)) {
      const reason = brk.reason || `Fanout limit reached (${count}/${brk.threshold}) by "${brk.name}"`;
      if (brk.effect === 'deny') return verdict('deny', 'FANOUT_BRAKE_DENIED', reason, brk);
      if (brk.effect === 'require_approval' && !pendingTrigger) pendingTrigger = { brake: brk, reason };
    }
  }

  for (const brk of brakes.filter((b) => b.kind === 'retry_brake' && Number(b.threshold) > 0)) {
    if (!member) continue;
    const lim = Number(brk.threshold), termWhere = "state IN ('completed', 'failed', 'rerouted', 'cancelled')";
    let recent = [];
    if (cleanDir) {
      const dirs = findMatchingTaskDirs(db, cleanDir, `member = ? AND ${termWhere}`, [member]);
      if (dirs.length > 0 && dirs.length <= 400) {
        recent = db.prepare(`SELECT state FROM tasks WHERE member = ? AND project_dir IN (${dirs.map(() => '?').join(', ')}) AND ${termWhere} ORDER BY updated_at DESC LIMIT ?`).all(member, ...dirs, lim);
      } else if (dirs.length > 400) {
        const merged = [];
        for (let i = 0; i < dirs.length; i += 400) {
          const ch = dirs.slice(i, i + 400);
          merged.push(...db.prepare(`SELECT state, updated_at FROM tasks WHERE member = ? AND project_dir IN (${ch.map(() => '?').join(', ')}) AND ${termWhere} ORDER BY updated_at DESC LIMIT ?`).all(member, ...ch, lim));
        }
        recent = merged.sort((a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0)).slice(0, lim);
      }
    } else recent = db.prepare(`SELECT state FROM tasks WHERE member = ? AND ${termWhere} ORDER BY updated_at DESC LIMIT ?`).all(member, lim);
    if (recent.length >= lim && recent.every((r) => r.state === 'failed')) {
      const reason = brk.reason || `Retry brake triggered after ${lim} consecutive failures for ${member} ("${brk.name}")`;
      if (brk.effect === 'deny') return verdict('deny', 'RETRY_BRAKE_DENIED', reason, brk);
      if (brk.effect === 'require_approval' && !pendingTrigger) pendingTrigger = { brake: brk, reason };
    }
  }

  const stuckBrakes = brakes.filter((b) => b.kind === 'stuck_brake');
  if (stuckBrakes.length > 0) {
    const stuckReport = detectStuckPatterns(db, { project: cleanDir || projectBase || null, batchId });
    if (stuckReport.stuck) {
      for (const brk of stuckBrakes) {
        const pat = String(brk.target_pattern || '*').trim() || '*';
        const hits = stuckReport.patterns.filter((p) => (pat === '*' || matchSafeWildcard(pat, p.type) || matchSafeWildcard(pat, p.member || '') || matchSafeWildcard(pat, p.signature || '')) && (!member || !p.member || p.member === member));
        if (hits.length >= Math.max(1, Number(brk.threshold) || 1)) {
          const reason = brk.reason || `Stuck-loop brake "${brk.name}" triggered: ${hits[0].summary}`;
          if (brk.effect === 'deny') return verdict('deny', 'STUCK_BRAKE_DENIED', reason, brk);
          if (brk.effect === 'require_approval' && !pendingTrigger) pendingTrigger = { brake: brk, reason };
        }
      }
    }
  }

  const riskSubjects = [actionType, role, member, title, prompt, cleanDir, projectBase, ...resPaths].filter(Boolean);
  const matchedRisk = brakes.filter((b) => b.kind === 'risk_gate' && riskSubjects.some((s) => matchSafeWildcard(b.target_pattern, s)));
  const denyRisk = matchedRisk.find((b) => b.effect === 'deny');
  if (denyRisk) return verdict('deny', 'RISK_GATE_DENIED', denyRisk.reason || `Blocked by risk_gate brake "${denyRisk.name}" (${denyRisk.target_pattern})`, denyRisk);
  const aprRisk = matchedRisk.find((b) => b.effect === 'require_approval');
  if (aprRisk && !pendingTrigger) pendingTrigger = { brake: aprRisk, reason: aprRisk.reason || `Requires approval by risk_gate "${aprRisk.name}" (${aprRisk.target_pattern})` };

  if (pendingTrigger) {
    if (allowPolicyAutoApprove === true && !approvalId && pendingTrigger.brake.kind === 'risk_gate' && policy.decision === 'auto_approve') {
      if (recordAudit === true) {
        logEvent(db, { eventType: 'approval.policy_auto_approved', actor: policy.decided_by || `policy:${policy.mode}`, payload: { action_type: actionType, member: member || null, role: role || null, project_dir: cleanDir || null, mode: policy.mode, decided_by: policy.decided_by, matched_brake_id: pendingTrigger.brake.brake_id, payload_sha256: payloadSha } });
      }
      return verdict('allow', 'POLICY_AUTO_APPROVED', policy.reason, pendingTrigger.brake, { approval_id: null, approved_by: policy.decided_by });
    }
    return resolveApprovalOverride(db, { approvalId, actionType, payloadSha256: payloadSha, matchedBrake: pendingTrigger.brake, gateReason: pendingTrigger.reason });
  }
  if (approvalId) return resolveApprovalOverride(db, { approvalId, actionType, payloadSha256: payloadSha, matchedBrake: null, gateReason: 'Explicit approval token validation' });
  if (policy.mode === 'strict_manual') return verdict('require_approval', 'APPROVAL_REQUIRED', 'Strict manual approval policy requires explicit operator approval', null, { approval_id: null });
  return verdict('allow', 'ALLOWED', 'All execution gates passed', null, { approval_id: null });
}

export async function approveAndResume(db, { approvalId, decidedBy = 'operator', note = '', allowAlreadyApproved = false, trustedPolicyToken } = {}, handlers = {}) {
  const cleanBy = assertAllowedDecider(decidedBy, trustedPolicyToken);
  const existing = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
  if (!existing) throw makeError('APPROVAL_NOT_FOUND', `Approval request not found: ${approvalId}`);
  let approvedRow = parseApprovalRow(existing);
  if (approvedRow.status === 'pending') approvedRow = decideApprovalRequest(db, { approvalId: approvedRow.approval_id, decision: 'approve', decidedBy: cleanBy, note, trustedPolicyToken });
  else if (!(allowAlreadyApproved && approvedRow.status === 'approved')) throw makeError('APPROVAL_NOT_RESUMABLE', `APPROVAL_NOT_RESUMABLE: Approval ${approvalId} is in status=${approvedRow.status}`);
  if (!approvedRow.resume_payload || approvedRow.resume_payload.__secrets_redacted || approvedRow.resume_payload.__oversized) {
    throw makeError('APPROVAL_NO_RESUME_PAYLOAD', `APPROVAL_NO_RESUME_PAYLOAD: Approval ${approvalId} does not carry a resumable payload`);
  }
  const handler = handlers?.[approvedRow.action_type];
  if (typeof handler !== 'function') throw makeError('NO_RESUME_HANDLER', `NO_RESUME_HANDLER: Unsupported action_type "${approvedRow.action_type}"`);
  const result = await handler(approvedRow.resume_payload, { approvalId: approvedRow.approval_id, approval: approvedRow });
  logEvent(db, { eventType: 'approval.resumed', actor: cleanBy, payload: { approval_id: approvedRow.approval_id, action_type: approvedRow.action_type } });
  return { approval: parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(approvedRow.approval_id)), resumed: true, action_type: approvedRow.action_type, result };
}
