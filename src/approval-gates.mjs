/**
 * CollabHub v3.2.0 — Runtime Execution Brakes & Human-in-the-Loop Approval Gates (`src/approval-gates.mjs`)
 *
 * Inspired by ARTEX's runtime safety architecture ("brakes & gates" outside the LLM prompt):
 *  - Deterministic wildcard scope rules (`scope_allow` / `scope_deny`), never compiling raw user regex (ReDoS-safe).
 *  - Runaway autonomy brakes (`fanout_brake` max tasks per batch/project, `retry_brake` consecutive failures).
 *  - Risk-gated human-in-the-loop approval queue (`approval_requests`) bound cryptographically to `payload_sha256`
 *    and consumed atomically inside the dispatch SQLite transaction (`consumeApprovalTx`) to prevent replay/TOCTOU.
 */
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { redactArtifactSecrets } from './artifacts.mjs';
import { logEvent } from './db.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';

export const BRAKE_KINDS = Object.freeze(['scope_allow', 'scope_deny', 'risk_gate', 'fanout_brake', 'retry_brake', 'stuck_brake']);
export const BRAKE_EFFECTS = Object.freeze(['allow', 'deny', 'require_approval']);
export const APPROVAL_STATUSES = Object.freeze(['pending', 'approved', 'executing', 'rejected', 'expired', 'consumed']);
export const APPROVAL_ACTION_TYPES = Object.freeze(['task_dispatch', 'worktree_merge', 'inbox_promote', 'upgrade_dispatch', 'custom']);
export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high', 'critical']);

const MAX_PATTERN_LENGTH = 240;
const MAX_PATTERN_SEGMENTS = 16;
const MAX_RESUME_BYTES = 264 * 1024;
const MAX_PREVIEW_BYTES = 4000;

const VALID_BRAKE_KINDS = new Set(BRAKE_KINDS);
const VALID_BRAKE_EFFECTS = new Set(BRAKE_EFFECTS);
const VALID_RISK_LEVELS = new Set(RISK_LEVELS);
const VALID_ACTION_TYPES = new Set(APPROVAL_ACTION_TYPES);

function parseJsonArray(raw, fallback = ['*']) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) && parsed.length ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonObj(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseBrakeRow(row) {
  if (!row) return null;
  return {
    brake_id: row.brake_id,
    name: row.name,
    kind: row.kind,
    scope_project: row.scope_project || '*',
    target_pattern: row.target_pattern || '*',
    action_types: parseJsonArray(row.action_types_json, ['*']),
    risk_level: row.risk_level || 'high',
    threshold: row.threshold ?? null,
    effect: row.effect || 'require_approval',
    reason: row.reason || '',
    enabled: Boolean(row.enabled),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseApprovalRow(row) {
  if (!row) return null;
  const resumePayload = row.resume_payload_json ? parseJsonObj(row.resume_payload_json, null) : null;
  return {
    approval_id: row.approval_id,
    status: row.status,
    risk_level: row.risk_level || 'high',
    action_type: row.action_type,
    actor: row.actor || 'collab-hub',
    member: row.member || null,
    project_dir: row.project_dir || null,
    batch_id: row.batch_id || null,
    summary: row.summary,
    payload_sha256: row.payload_sha256,
    payload_preview: parseJsonObj(row.payload_preview_json, {}),
    resume_payload: resumePayload,
    can_resume: Boolean(resumePayload && !resumePayload.__secrets_redacted && !resumePayload.__oversized),
    matched_brake_id: row.matched_brake_id || null,
    decision_by: row.decision_by || null,
    decision_note: row.decision_note || null,
    decided_at: row.decided_at || null,
    consumed_at: row.consumed_at || null,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function globMatchBounded(patternLower, textLower) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < textLower.length) {
    if (pi < patternLower.length && (patternLower[pi] === '?' || patternLower[pi] === textLower[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < patternLower.length && patternLower[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < patternLower.length && patternLower[pi] === '*') pi += 1;
  return pi === patternLower.length;
}

/**
 * Bounded O(n*m) two-pointer wildcard matcher (`*` and `?`) over comma-separated segments.
 * Never constructs dynamic RegExp patterns, eliminating regex exponential backtracking / ReDoS.
 */
export function matchSafeWildcard(pattern, value) {
  const rawPat = String(pattern ?? '').trim();
  if (!rawPat || rawPat === '*') return true;
  const target = String(value ?? '').normalize('NFC').replaceAll('\\', '/').trim().toLowerCase();
  const segments = rawPat.split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_PATTERN_SEGMENTS);
  for (const seg of segments) {
    if (seg === '*') return true;
    const normSeg = seg.normalize('NFC').replaceAll('\\', '/').toLowerCase();
    if (globMatchBounded(normSeg, target)) return true;
  }
  return false;
}

function normalizeProjectDirCompare(p) {
  const norm = String(p || '').normalize('NFC').trim().replaceAll('\\', '/');
  if (!norm) return '';
  const trimmed = norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
  return (trimmed || norm).toLowerCase();
}

function findMatchingTaskDirs(db, targetDir, extraWhereSql = '', extraParams = []) {
  const targetNorm = normalizeProjectDirCompare(targetDir);
  if (!targetNorm) return [];
  const rawDirs = db.prepare(`SELECT DISTINCT project_dir FROM tasks${extraWhereSql ? ` WHERE ${extraWhereSql}` : ''}`).all(...extraParams);
  return rawDirs.map((r) => r.project_dir).filter((d) => normalizeProjectDirCompare(d) === targetNorm);
}

function brakeMatchesProject(scopeProject, projectQuery) {
  const cleanScope = String(scopeProject || '*').trim() || '*';
  if (cleanScope === '*') return true;
  const cleanQuery = String(projectQuery || '').trim();
  if (!cleanQuery) return false;
  const scopeNorm = normalizeProjectDirCompare(cleanScope);
  const queryNorm = normalizeProjectDirCompare(cleanQuery);
  if (scopeNorm && scopeNorm === queryNorm) return true;
  const queryBase = (queryNorm.includes('/') || /^[a-z]:$/i.test(queryNorm))
    ? path.posix.basename(queryNorm)
    : queryNorm;
  if (queryBase && scopeNorm === queryBase) return true;
  return matchSafeWildcard(cleanScope, cleanQuery);
}

function normalizePathForHash(p) {
  const raw = String(p || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
}

function canonicalizeJsonValue(val, depth = 0) {
  if (val === null || val === undefined || depth > 6) return val ?? null;
  if (Array.isArray(val)) return val.map((item) => canonicalizeJsonValue(item, depth + 1));
  if (typeof val === 'object') {
    const sorted = {};
    for (const key of Object.keys(val).sort()) {
      const next = val[key];
      if (next !== undefined) sorted[key] = canonicalizeJsonValue(next, depth + 1);
    }
    return sorted;
  }
  return val;
}

function redactAndBoundValue(val, depth = 0) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return redactArtifactSecrets(val).text.slice(0, 400);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth > 5) return '[MAX_DEPTH_REDACTED]';
  if (Array.isArray(val)) return val.slice(0, 25).map((item) => redactAndBoundValue(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const key of Object.keys(val).slice(0, 25)) {
      const safeKey = redactArtifactSecrets(String(key)).text.slice(0, 80);
      const next = val[key];
      if (next !== undefined) out[safeKey] = redactAndBoundValue(next, depth + 1);
    }
    return out;
  }
  return '[UNSUPPORTED_REDACTED]';
}

function buildBoundedPreviewJson(payloadPreview, fallbackSummary) {
  const obj = payloadPreview && typeof payloadPreview === 'object' ? redactAndBoundValue(payloadPreview) : {};
  const raw = redactArtifactSecrets(JSON.stringify(obj)).text;
  if (Buffer.byteLength(raw, 'utf8') <= MAX_PREVIEW_BYTES) return raw;
  return JSON.stringify({
    _truncated: true,
    summary: redactArtifactSecrets(String(fallbackSummary || '')).text.slice(0, 300),
    keys: Object.keys(obj).slice(0, 20),
  });
}

export function computeApprovalPayloadHash({
  actionType = 'task_dispatch',
  member = '',
  role = '',
  projectDir = '',
  title = '',
  prompt = '',
  batchId = null,
  reservePaths = [],
  extra = null,
} = {}) {
  const paths = Array.isArray(reservePaths)
    ? reservePaths.map((p) => String(p || '').trim().replaceAll('\\', '/')).filter(Boolean).sort()
    : [];
  const canonical = JSON.stringify({
    action_type: String(actionType || 'task_dispatch').trim(),
    member: String(member || '').trim(),
    role: String(role || '').trim(),
    project_dir: normalizePathForHash(projectDir),
    title: String(title || '').trim(),
    prompt: String(prompt || ''),
    batch_id: batchId ? String(batchId).trim() : null,
    reserve_paths: paths,
    extra: canonicalizeJsonValue(extra ?? null),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function saveExecutionBrake(db, {
  brakeId = null,
  name,
  kind,
  scopeProject = '*',
  targetPattern = '*',
  actionTypes = ['*'],
  riskLevel = 'high',
  threshold = null,
  effect = null,
  reason = '',
  enabled = true,
} = {}) {
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) throw new Error('Brake name is required');
  const cleanKind = String(kind || '').trim();
  if (!VALID_BRAKE_KINDS.has(cleanKind)) {
    throw new Error(`Invalid brake kind "${kind}". Allowed: ${BRAKE_KINDS.join(', ')}`);
  }

  let defaultEff = 'require_approval';
  if (cleanKind === 'scope_allow') defaultEff = 'allow';
  else if (cleanKind === 'scope_deny') defaultEff = 'deny';

  const cleanEffect = String(effect || defaultEff).trim();
  if (!VALID_BRAKE_EFFECTS.has(cleanEffect)) {
    throw new Error(`Invalid brake effect "${effect}". Allowed: ${BRAKE_EFFECTS.join(', ')}`);
  }
  if (cleanKind === 'scope_allow' && cleanEffect !== 'allow') {
    throw new Error('scope_allow brake must use effect="allow"');
  }
  if (cleanKind === 'scope_deny' && cleanEffect !== 'deny') {
    throw new Error('scope_deny brake must use effect="deny"');
  }

  const cleanRisk = VALID_RISK_LEVELS.has(String(riskLevel || 'high')) ? String(riskLevel || 'high') : 'high';
  let cleanThreshold = null;
  if (cleanKind === 'fanout_brake' || cleanKind === 'retry_brake') {
    const n = Number(threshold);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error(`${cleanKind} requires a positive integer threshold`);
    }
    cleanThreshold = Math.max(1, Math.min(500, Math.round(n)));
  } else if (threshold !== null && threshold !== undefined) {
    const n = Number(threshold);
    if (Number.isFinite(n) && n >= 1) cleanThreshold = Math.max(1, Math.min(500, Math.round(n)));
  }

  const actions = Array.isArray(actionTypes) && actionTypes.length
    ? actionTypes.map((a) => String(a).trim()).filter(Boolean).slice(0, 10)
    : ['*'];
  const cleanScope = String(scopeProject || '*').trim().slice(0, 120) || '*';
  const rawPattern = String(targetPattern ?? '*').trim() || '*';
  if (rawPattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`target_pattern exceeds ${MAX_PATTERN_LENGTH} character limit`);
  }
  if (rawPattern.split(',').map((s) => s.trim()).filter(Boolean).length > MAX_PATTERN_SEGMENTS) {
    throw new Error(`target_pattern exceeds ${MAX_PATTERN_SEGMENTS} comma-separated segments`);
  }
  const cleanPattern = rawPattern;
  const cleanReason = redactArtifactSecrets(String(reason || '').trim()).text.slice(0, 300);
  const id = brakeId
    ? String(brakeId).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
    : `brk_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  if (!id) throw new Error('Invalid brake_id');

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO execution_brakes (
      brake_id, name, kind, scope_project, target_pattern, action_types_json,
      risk_level, threshold, effect, reason, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(brake_id) DO UPDATE SET
      name = excluded.name,
      kind = excluded.kind,
      scope_project = excluded.scope_project,
      target_pattern = excluded.target_pattern,
      action_types_json = excluded.action_types_json,
      risk_level = excluded.risk_level,
      threshold = excluded.threshold,
      effect = excluded.effect,
      reason = excluded.reason,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    id,
    cleanName,
    cleanKind,
    cleanScope,
    cleanPattern,
    JSON.stringify(actions),
    cleanRisk,
    cleanThreshold,
    cleanEffect,
    cleanReason,
    enabled ? 1 : 0,
    now,
    now,
  );

  const row = parseBrakeRow(db.prepare('SELECT * FROM execution_brakes WHERE brake_id = ?').get(id));
  logEvent(db, {
    eventType: 'brake.saved',
    actor: 'collab-hub',
    payload: { brake_id: row.brake_id, kind: row.kind, effect: row.effect, scope_project: row.scope_project },
  });
  return row;
}

export function listExecutionBrakes(db, { enabledOnly = false, project = null } = {}) {
  const where = enabledOnly ? 'WHERE enabled = 1' : '';
  const rows = db.prepare(`SELECT * FROM execution_brakes ${where} ORDER BY updated_at DESC, brake_id ASC`)
    .all()
    .map(parseBrakeRow);
  return project ? rows.filter((b) => brakeMatchesProject(b.scope_project, project)) : rows;
}

export function deleteExecutionBrake(db, brakeId) {
  const res = db.prepare('DELETE FROM execution_brakes WHERE brake_id = ?').run(String(brakeId || ''));
  if (!res.changes) throw new Error(`Execution brake not found: ${brakeId}`);
  return { deleted: true, brake_id: String(brakeId) };
}

export function expireStaleApprovals(db, nowIso = new Date().toISOString()) {
  const res = db.prepare(`
    UPDATE approval_requests
    SET status = 'expired', updated_at = ?
    WHERE status = 'pending' AND expires_at <= ?
  `).run(nowIso, nowIso);
  return { expired_count: Number(res.changes || 0), checked_at: nowIso };
}

export function createApprovalRequest(db, {
  actionType = 'task_dispatch',
  riskLevel = 'high',
  actor = 'collab-hub',
  member = null,
  projectDir = '',
  batchId = null,
  summary,
  payloadSha256,
  payloadPreview = {},
  resumePayload = null,
  matchedBrakeId = null,
  ttlMinutes = 60,
} = {}) {
  const cleanAction = VALID_ACTION_TYPES.has(String(actionType || 'task_dispatch'))
    ? String(actionType || 'task_dispatch')
    : 'custom';
  const cleanRisk = VALID_RISK_LEVELS.has(String(riskLevel || 'high')) ? String(riskLevel || 'high') : 'high';
  const cleanSummary = redactArtifactSecrets(String(summary || '').trim().slice(0, 300)).text;
  if (!cleanSummary) throw new Error('Approval summary is required');

  const sha = String(payloadSha256 || '').trim() || computeApprovalPayloadHash({
    actionType: cleanAction,
    member: member || '',
    projectDir,
    title: cleanSummary,
  });

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  expireStaleApprovals(db, nowIso);

  const existing = db.prepare(`
    SELECT * FROM approval_requests
    WHERE action_type = ? AND payload_sha256 = ? AND status = 'pending' AND expires_at > ?
    ORDER BY created_at DESC LIMIT 1
  `).get(cleanAction, sha, nowIso);
  if (existing) {
    return { ...parseApprovalRow(existing), deduplicated: true };
  }

  const clampedTtl = Math.max(1, Math.min(24 * 60, Number(ttlMinutes) || 60));
  const expiresAt = new Date(nowMs + clampedTtl * 60 * 1000).toISOString();
  const approvalId = `apr_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  const previewJson = buildBoundedPreviewJson(payloadPreview, cleanSummary);

  let resumeJson = null;
  if (resumePayload && typeof resumePayload === 'object') {
    const rawResume = JSON.stringify(resumePayload);
    if (Buffer.byteLength(rawResume, 'utf8') > MAX_RESUME_BYTES) {
      resumeJson = JSON.stringify({
        __oversized: true,
        bytes: Buffer.byteLength(rawResume, 'utf8'),
        note: 'Resume snapshot exceeded max size; re-submit manually with approval_id.',
      });
    } else {
      const { redacted } = redactArtifactSecrets(rawResume);
      resumeJson = redacted
        ? JSON.stringify({ __secrets_redacted: true, note: 'Resume snapshot withheld because payload contained inline secrets.' })
        : rawResume;
    }
  }

  db.prepare(`
    INSERT INTO approval_requests (
      approval_id, status, risk_level, action_type, actor, member, project_dir, batch_id,
      summary, payload_sha256, payload_preview_json, resume_payload_json, matched_brake_id, expires_at, created_at, updated_at
    ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    approvalId,
    cleanRisk,
    cleanAction,
    String(actor || 'collab-hub').slice(0, 64),
    member || null,
    projectDir || null,
    batchId || null,
    cleanSummary,
    sha,
    previewJson,
    resumeJson,
    matchedBrakeId || null,
    expiresAt,
    nowIso,
    nowIso,
  );

  const row = parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(approvalId));
  logEvent(db, {
    eventType: 'approval.requested',
    actor: row.actor,
    payload: {
      approval_id: row.approval_id,
      action_type: row.action_type,
      risk_level: row.risk_level,
      member: row.member,
      matched_brake_id: row.matched_brake_id,
      payload_sha256: row.payload_sha256,
    },
  });
  return { ...row, deduplicated: false };
}

export function listApprovalRequests(db, { status = null, limit = 50, skipExpire = false } = {}) {
  const nowIso = new Date().toISOString();
  if (!skipExpire) expireStaleApprovals(db, nowIso);
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const normalizeEffectiveRow = (row) => {
    const parsed = parseApprovalRow(row);
    if (parsed && parsed.status === 'pending' && parsed.expires_at && parsed.expires_at <= nowIso) {
      return { ...parsed, status: 'expired' };
    }
    return parsed;
  };
  let approvals;
  if (status === 'pending') {
    approvals = db.prepare(
      "SELECT * FROM approval_requests WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?",
    ).all(nowIso, cap).map(normalizeEffectiveRow);
  } else if (status === 'expired') {
    approvals = db.prepare(
      "SELECT * FROM approval_requests WHERE status = 'expired' OR (status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?) ORDER BY created_at DESC LIMIT ?",
    ).all(nowIso, cap).map(normalizeEffectiveRow);
  } else if (status) {
    approvals = db.prepare('SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC LIMIT ?').all(String(status), cap).map(normalizeEffectiveRow);
  } else {
    approvals = db.prepare('SELECT * FROM approval_requests ORDER BY created_at DESC LIMIT ?').all(cap).map(normalizeEffectiveRow);
  }

  const rawCounts = db.prepare(`
    SELECT
      CASE WHEN status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? THEN 'expired' ELSE status END AS eff_status,
      COUNT(*) AS c
    FROM approval_requests
    GROUP BY eff_status
  `).all(nowIso);
  const counts = { pending: 0, approved: 0, executing: 0, rejected: 0, expired: 0, consumed: 0 };
  for (const r of rawCounts) {
    if (Object.prototype.hasOwnProperty.call(counts, r.eff_status)) counts[r.eff_status] = Number(r.c || 0);
  }
  return { approvals, counts };
}

export function decideApprovalRequest(db, { approvalId, decision, decidedBy = 'operator', note = '' } = {}) {
  const rawDec = String(decision || '').trim().toLowerCase();
  let targetStatus = null;
  if (rawDec === 'approve' || rawDec === 'approved') targetStatus = 'approved';
  else if (rawDec === 'reject' || rawDec === 'rejected') targetStatus = 'rejected';
  if (!targetStatus) throw new Error(`Invalid decision "${decision}". Use: approve | reject`);

  const nowIso = new Date().toISOString();
  const cleanBy = String(decidedBy || 'operator').trim().slice(0, 64) || 'operator';
  const cleanNote = redactArtifactSecrets(String(note || '').trim().slice(0, 500)).text;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
    if (!row) throw Object.assign(new Error(`Approval request not found: ${approvalId}`), { code: 'APPROVAL_NOT_FOUND' });
    if (row.status !== 'pending') {
      throw Object.assign(
        new Error(`APPROVAL_ALREADY_DECIDED: Approval ${approvalId} is already in status=${row.status}`),
        { code: 'APPROVAL_ALREADY_DECIDED' },
      );
    }
    if (row.expires_at <= nowIso) {
      db.prepare("UPDATE approval_requests SET status = 'expired', updated_at = ? WHERE approval_id = ?").run(nowIso, row.approval_id);
      db.exec('COMMIT;');
      throw Object.assign(new Error(`APPROVAL_EXPIRED: Approval ${approvalId} expired at ${row.expires_at}`), { code: 'APPROVAL_EXPIRED' });
    }

    db.prepare(`
      UPDATE approval_requests
      SET status = ?, decision_by = ?, decision_note = ?, decided_at = ?, updated_at = ?
      WHERE approval_id = ? AND status = 'pending'
    `).run(targetStatus, cleanBy, cleanNote || null, nowIso, nowIso, row.approval_id);
    db.exec('COMMIT;');
  } catch (err) {
    if (err?.code === 'APPROVAL_EXPIRED') throw err;
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  const updated = parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
  logEvent(db, {
    eventType: targetStatus === 'approved' ? 'approval.approved' : 'approval.rejected',
    actor: cleanBy,
    payload: { approval_id: updated.approval_id, action_type: updated.action_type, decision_note: updated.decision_note },
  });
  return updated;
}

function throwApprovalTxFailure(db, { approvalId, expectedActionType = null, expectedPayloadSha256, nowIso }) {
  const row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
  if (!row) throw Object.assign(new Error(`APPROVAL_NOT_FOUND: ${approvalId}`), { code: 'APPROVAL_NOT_FOUND' });
  if (expectedActionType && row.action_type !== expectedActionType) {
    throw Object.assign(
      new Error(`APPROVAL_ACTION_MISMATCH: Approval ${approvalId} is for ${row.action_type}, expected ${expectedActionType}`),
      { code: 'APPROVAL_ACTION_MISMATCH' },
    );
  }
  if (row.payload_sha256 !== expectedPayloadSha256) {
    throw Object.assign(new Error(`APPROVAL_PAYLOAD_MISMATCH: Approval ${approvalId} payload hash mismatch`), { code: 'APPROVAL_PAYLOAD_MISMATCH' });
  }
  if (row.status === 'executing') {
    throw Object.assign(new Error(`APPROVAL_IN_FLIGHT: Approval ${approvalId} is currently executing`), { code: 'APPROVAL_IN_FLIGHT' });
  }
  if (row.status === 'consumed') {
    throw Object.assign(new Error(`APPROVAL_ALREADY_CONSUMED: Approval ${approvalId} has already been consumed`), { code: 'APPROVAL_ALREADY_CONSUMED' });
  }
  if (row.expires_at <= nowIso || row.status === 'expired') {
    throw Object.assign(new Error(`APPROVAL_EXPIRED: Approval ${approvalId} has expired`), { code: 'APPROVAL_EXPIRED' });
  }
  throw Object.assign(
    new Error(`APPROVAL_NOT_APPROVED: Approval ${approvalId} is in status=${row.status}`),
    { code: 'APPROVAL_NOT_APPROVED' },
  );
}

/**
 * Consume an approved one-time approval token inside an active BEGIN IMMEDIATE transaction.
 */
export function consumeApprovalTx(db, { approvalId, expectedActionType = null, expectedPayloadSha256 } = {}) {
  const nowIso = new Date().toISOString();
  const actionClause = expectedActionType ? ' AND action_type = ?' : '';
  const params = expectedActionType
    ? [nowIso, nowIso, String(approvalId || ''), String(expectedPayloadSha256 || ''), nowIso, String(expectedActionType)]
    : [nowIso, nowIso, String(approvalId || ''), String(expectedPayloadSha256 || ''), nowIso];
  const res = db.prepare(`
    UPDATE approval_requests
    SET status = 'consumed', consumed_at = ?, updated_at = ?
    WHERE approval_id = ? AND status = 'approved' AND payload_sha256 = ? AND expires_at > ?${actionClause}
  `).run(...params);

  if (Number(res.changes || 0) === 1) {
    logEvent(db, {
      eventType: 'approval.consumed',
      actor: 'collab-hub',
      payload: { approval_id: String(approvalId), payload_sha256: String(expectedPayloadSha256) },
    });
    return parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
  }

  throwApprovalTxFailure(db, { approvalId, expectedActionType, expectedPayloadSha256, nowIso });
}

/**
 * Phase-1 claim before non-transactional external side effects (git merge, remote dispatch):
 * atomically transitions `approved` -> `executing` under lock so concurrent callers reject and expiry mid-flight cannot orphan consumption.
 */
export function claimApprovalForExecutionTx(db, { approvalId, expectedActionType = null, expectedPayloadSha256 } = {}) {
  const nowIso = new Date().toISOString();
  const actionClause = expectedActionType ? ' AND action_type = ?' : '';
  const params = expectedActionType
    ? [nowIso, String(approvalId || ''), String(expectedPayloadSha256 || ''), nowIso, String(expectedActionType)]
    : [nowIso, String(approvalId || ''), String(expectedPayloadSha256 || ''), nowIso];
  const res = db.prepare(`
    UPDATE approval_requests
    SET status = 'executing', updated_at = ?
    WHERE approval_id = ? AND status = 'approved' AND payload_sha256 = ? AND expires_at > ?${actionClause}
  `).run(...params);

  if (Number(res.changes || 0) === 1) {
    logEvent(db, {
      eventType: 'approval.executing',
      actor: 'collab-hub',
      payload: { approval_id: String(approvalId), payload_sha256: String(expectedPayloadSha256) },
    });
    return parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
  }

  throwApprovalTxFailure(db, { approvalId, expectedActionType, expectedPayloadSha256, nowIso });
}

/**
 * Phase-2 finalize after the external side effect succeeded (`executing` -> `consumed`).
 */
export function finalizeApprovalExecutionTx(db, { approvalId } = {}) {
  const nowIso = new Date().toISOString();
  const res = db.prepare(`
    UPDATE approval_requests
    SET status = 'consumed', consumed_at = ?, updated_at = ?
    WHERE approval_id = ? AND status = 'executing'
  `).run(nowIso, nowIso, String(approvalId || ''));
  if (Number(res.changes || 0) !== 1) {
    throw Object.assign(
      new Error(`APPROVAL_NOT_EXECUTING: Approval ${approvalId} could not finalize from executing state`),
      { code: 'APPROVAL_NOT_EXECUTING' },
    );
  }
  logEvent(db, {
    eventType: 'approval.consumed',
    actor: 'collab-hub',
    payload: { approval_id: String(approvalId) },
  });
  return parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId)));
}

/**
 * Roll back an `executing` claim back to `approved` if the external operation failed BEFORE mutating state.
 */
export function releaseClaimedApprovalTx(db, { approvalId } = {}) {
  const nowIso = new Date().toISOString();
  const res = db.prepare(`
    UPDATE approval_requests
    SET status = 'approved', updated_at = ?
    WHERE approval_id = ? AND status = 'executing'
  `).run(nowIso, String(approvalId || ''));
  return { released: Number(res.changes || 0) === 1, approval_id: String(approvalId || '') };
}

function brakeMatchesAction(brake, actionType) {
  return brake.action_types.includes('*') || brake.action_types.includes(actionType);
}

function resolveApprovalOverride(db, { approvalId, actionType, payloadSha256, matchedBrake, gateReason }) {
  if (!approvalId) {
    return {
      decision: 'require_approval',
      code: 'APPROVAL_REQUIRED',
      reason: gateReason,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: null,
    };
  }
  const nowIso = new Date().toISOString();
  const row = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId));
  if (!row) {
    return {
      decision: 'deny',
      code: 'APPROVAL_NOT_FOUND',
      reason: `Approval token not found: ${approvalId}`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (actionType && row.action_type !== actionType) {
    return {
      decision: 'deny',
      code: 'APPROVAL_ACTION_MISMATCH',
      reason: `Approval token ${approvalId} is scoped to ${row.action_type}, not ${actionType}`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.payload_sha256 !== payloadSha256) {
    return {
      decision: 'deny',
      code: 'APPROVAL_PAYLOAD_MISMATCH',
      reason: `Approval token ${approvalId} does not match action payload`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'executing') {
    return {
      decision: 'deny',
      code: 'APPROVAL_IN_FLIGHT',
      reason: `Approval token ${approvalId} is currently executing`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'consumed') {
    return {
      decision: 'deny',
      code: 'APPROVAL_ALREADY_CONSUMED',
      reason: `Approval token ${approvalId} has already been consumed`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'rejected') {
    return {
      decision: 'deny',
      code: 'APPROVAL_REJECTED',
      reason: `Approval token ${approvalId} was rejected by ${row.decision_by || 'operator'}`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'expired' || row.expires_at <= nowIso) {
    return {
      decision: 'deny',
      code: 'APPROVAL_EXPIRED',
      reason: `Approval token ${approvalId} has expired`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'pending') {
    return {
      decision: 'require_approval',
      code: 'APPROVAL_REQUIRED',
      reason: `Approval ${approvalId} is still pending operator decision`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: false,
      approval_id: approvalId,
    };
  }
  if (row.status === 'approved') {
    return {
      decision: 'allow',
      code: 'APPROVED',
      reason: `Approved by ${row.decision_by || 'operator'}`,
      matched_brake: matchedBrake,
      payload_sha256: payloadSha256,
      consume_approval: true,
      approval_id: approvalId,
      approved_by: row.decision_by || null,
    };
  }
  return {
    decision: 'deny',
    code: 'APPROVAL_INVALID',
    reason: `Approval ${approvalId} has unsupported status=${row.status}`,
    matched_brake: matchedBrake,
    payload_sha256: payloadSha256,
    consume_approval: false,
    approval_id: approvalId,
  };
}

export function evaluateExecutionGates(db, {
  actionType = 'task_dispatch',
  member = '',
  role = '',
  projectDir = '',
  title = '',
  prompt = '',
  batchId = null,
  reservePaths = [],
  approvalId = null,
  extra = null,
} = {}) {
  const payloadSha = computeApprovalPayloadHash({
    actionType,
    member,
    role,
    projectDir,
    title,
    prompt,
    batchId,
    reservePaths,
    extra,
  });

  const cleanDir = String(projectDir || '').trim();
  const projectBase = cleanDir ? path.basename(cleanDir) : '';
  const allBrakes = listExecutionBrakes(db, { enabledOnly: true });
  const brakes = allBrakes.filter((b) => brakeMatchesProject(b.scope_project, cleanDir) && brakeMatchesAction(b, actionType));

  const resPaths = Array.isArray(reservePaths) ? reservePaths.map((p) => String(p || '').trim()).filter(Boolean) : [];
  const matchSubjects = [cleanDir, projectBase, ...resPaths, member, role, title].filter(Boolean);

  // 1. scope_deny (highest precedence, hard fail-closed)
  for (const brk of brakes.filter((b) => b.kind === 'scope_deny')) {
    if (matchSubjects.some((subj) => matchSafeWildcard(brk.target_pattern, subj))) {
      return {
        decision: 'deny',
        code: 'SCOPE_DENIED',
        reason: brk.reason || `Blocked by scope_deny brake "${brk.name}" (${brk.target_pattern})`,
        matched_brake: brk,
        payload_sha256: payloadSha,
        consume_approval: false,
        approval_id: approvalId || null,
      };
    }
  }

  // 2. scope_allow (if any allow-list rules apply, target projectDir and reservePaths must match at least one)
  const allowRules = brakes.filter((b) => b.kind === 'scope_allow');
  if (allowRules.length > 0) {
    const dirSubjects = [cleanDir, projectBase].filter(Boolean);
    const dirAllowed = dirSubjects.length === 0
      || allowRules.some((brk) => dirSubjects.some((s) => matchSafeWildcard(brk.target_pattern, s)));
    const pathsAllowed = resPaths.every((p) => allowRules.some((brk) => matchSafeWildcard(brk.target_pattern, p)));
    if (!dirAllowed || !pathsAllowed) {
      return {
        decision: 'deny',
        code: 'OUT_OF_SCOPE',
        reason: allowRules[0].reason || `Target outside allowed execution scope (${allowRules.map((r) => r.target_pattern).join(', ')})`,
        matched_brake: allowRules[0],
        payload_sha256: payloadSha,
        consume_approval: false,
        approval_id: approvalId || null,
      };
    }
  }

  // 3. fanout_brake
  let pendingTrigger = null;
  for (const brk of brakes.filter((b) => b.kind === 'fanout_brake' && Number(b.threshold) > 0)) {
    let count = 0;
    if (batchId) {
      count = Number(db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE batch_id = ?').get(String(batchId))?.c || 0);
    } else if (cleanDir) {
      const matchingDirs = findMatchingTaskDirs(
        db,
        cleanDir,
        "state IN ('created', 'dispatching', 'dispatched', 'running', 'stalled', 'uncertain', 'needs_input')",
      );
      for (let i = 0; i < matchingDirs.length; i += 400) {
        const chunk = matchingDirs.slice(i, i + 400);
        const ph = chunk.map(() => '?').join(', ');
        count += Number(
          db.prepare(`
            SELECT COUNT(*) AS c FROM tasks
            WHERE project_dir IN (${ph})
              AND state IN ('created', 'dispatching', 'dispatched', 'running', 'stalled', 'uncertain', 'needs_input')
          `).get(...chunk)?.c || 0,
        );
      }
    }
    if (count >= Number(brk.threshold)) {
      const reason = brk.reason || `Fanout limit reached (${count}/${brk.threshold}) by "${brk.name}"`;
      if (brk.effect === 'deny') {
        return {
          decision: 'deny',
          code: 'FANOUT_BRAKE_DENIED',
          reason,
          matched_brake: brk,
          payload_sha256: payloadSha,
          consume_approval: false,
          approval_id: approvalId || null,
        };
      }
      if (brk.effect === 'require_approval' && !pendingTrigger) {
        pendingTrigger = { brake: brk, reason };
      }
    }
  }

  // 4. retry_brake (consecutive terminal failures for member)
  for (const brk of brakes.filter((b) => b.kind === 'retry_brake' && Number(b.threshold) > 0)) {
    if (!member) continue;
    const lim = Number(brk.threshold);
    let recent = [];
    if (cleanDir) {
      const matchingDirs = findMatchingTaskDirs(db, cleanDir, "member = ? AND state IN ('completed', 'failed', 'rerouted', 'cancelled')", [member]);
      if (matchingDirs.length <= 400) {
        if (matchingDirs.length > 0) {
          const ph = matchingDirs.map(() => '?').join(', ');
          recent = db.prepare(`
            SELECT state FROM tasks
            WHERE member = ? AND project_dir IN (${ph})
              AND state IN ('completed', 'failed', 'rerouted', 'cancelled')
            ORDER BY updated_at DESC LIMIT ?
          `).all(member, ...matchingDirs, lim);
        }
      } else {
        const merged = [];
        for (let i = 0; i < matchingDirs.length; i += 400) {
          const chunk = matchingDirs.slice(i, i + 400);
          const ph = chunk.map(() => '?').join(', ');
          merged.push(...db.prepare(`
            SELECT state, updated_at FROM tasks
            WHERE member = ? AND project_dir IN (${ph})
              AND state IN ('completed', 'failed', 'rerouted', 'cancelled')
            ORDER BY updated_at DESC LIMIT ?
          `).all(member, ...chunk, lim));
        }
        merged.sort((a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0));
        recent = merged.slice(0, lim);
      }
    } else {
      recent = db.prepare(`
        SELECT state FROM tasks
        WHERE member = ? AND state IN ('completed', 'failed', 'rerouted', 'cancelled')
        ORDER BY updated_at DESC LIMIT ?
      `).all(member, lim);
    }
    if (recent.length >= lim && recent.every((r) => r.state === 'failed')) {
      const reason = brk.reason || `Retry brake triggered after ${lim} consecutive failures for ${member} ("${brk.name}")`;
      if (brk.effect === 'deny') {
        return {
          decision: 'deny',
          code: 'RETRY_BRAKE_DENIED',
          reason,
          matched_brake: brk,
          payload_sha256: payloadSha,
          consume_approval: false,
          approval_id: approvalId || null,
        };
      }
      if (brk.effect === 'require_approval' && !pendingTrigger) {
        pendingTrigger = { brake: brk, reason };
      }
    }
  }

  // 4b. stuck_brake (OpenHands-style loop/thrashing interception)
  const stuckBrakes = brakes.filter((b) => b.kind === 'stuck_brake');
  if (stuckBrakes.length > 0) {
    const stuckReport = detectStuckPatterns(db, { project: cleanDir || projectBase || null, batchId });
    if (stuckReport.stuck) {
      for (const brk of stuckBrakes) {
        const minPatterns = Math.max(1, Number(brk.threshold) || 1);
        const pat = String(brk.target_pattern || '*').trim() || '*';
        const matchingPatterns = stuckReport.patterns.filter((p) => {
          const patternMatch = pat === '*'
            || matchSafeWildcard(pat, p.type)
            || matchSafeWildcard(pat, p.member || '')
            || matchSafeWildcard(pat, p.signature || '');
          const memberMatch = !member || !p.member || p.member === member;
          return patternMatch && memberMatch;
        });
        if (matchingPatterns.length >= minPatterns) {
          const reason = brk.reason || `Stuck-loop brake "${brk.name}" triggered: ${matchingPatterns[0].summary}`;
          if (brk.effect === 'deny') {
            return {
              decision: 'deny',
              code: 'STUCK_BRAKE_DENIED',
              reason,
              matched_brake: brk,
              payload_sha256: payloadSha,
              consume_approval: false,
              approval_id: approvalId || null,
            };
          }
          if (brk.effect === 'require_approval' && !pendingTrigger) {
            pendingTrigger = { brake: brk, reason };
          }
        }
      }
    }
  }

  // 5. risk_gate (deny wins over require_approval)
  const riskSubjects = [actionType, role, member, title, prompt, cleanDir, projectBase, ...resPaths].filter(Boolean);
  const matchedRisk = brakes.filter((b) => b.kind === 'risk_gate' && riskSubjects.some((s) => matchSafeWildcard(b.target_pattern, s)));
  const denyRisk = matchedRisk.find((b) => b.effect === 'deny');
  if (denyRisk) {
    return {
      decision: 'deny',
      code: 'RISK_GATE_DENIED',
      reason: denyRisk.reason || `Blocked by risk_gate brake "${denyRisk.name}" (${denyRisk.target_pattern})`,
      matched_brake: denyRisk,
      payload_sha256: payloadSha,
      consume_approval: false,
      approval_id: approvalId || null,
    };
  }
  const approvalRisk = matchedRisk.find((b) => b.effect === 'require_approval');
  if (approvalRisk && !pendingTrigger) {
    pendingTrigger = {
      brake: approvalRisk,
      reason: approvalRisk.reason || `Requires approval by risk_gate "${approvalRisk.name}" (${approvalRisk.target_pattern})`,
    };
  }

  if (pendingTrigger) {
    return resolveApprovalOverride(db, {
      approvalId,
      actionType,
      payloadSha256: payloadSha,
      matchedBrake: pendingTrigger.brake,
      gateReason: pendingTrigger.reason,
    });
  }

  if (approvalId) {
    return resolveApprovalOverride(db, {
      approvalId,
      actionType,
      payloadSha256: payloadSha,
      matchedBrake: null,
      gateReason: 'Explicit approval token validation',
    });
  }

  return {
    decision: 'allow',
    code: 'ALLOWED',
    reason: 'All execution gates passed',
    matched_brake: null,
    payload_sha256: payloadSha,
    consume_approval: false,
    approval_id: null,
  };
}

/**
 * LangGraph-inspired Interrupt -> Approve -> Resume primitive.
 * Approves a pending approval request (if still pending) and resumes the suspended runtime handler
 * using its stored sanitized `resume_payload_json` snapshot.
 */
export async function approveAndResume(db, {
  approvalId,
  decidedBy = 'operator',
  note = '',
  allowAlreadyApproved = false,
} = {}, handlers = {}) {
  const existing = db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(String(approvalId || ''));
  if (!existing) throw Object.assign(new Error(`Approval request not found: ${approvalId}`), { code: 'APPROVAL_NOT_FOUND' });

  let approvedRow = parseApprovalRow(existing);
  if (approvedRow.status === 'pending') {
    approvedRow = decideApprovalRequest(db, {
      approvalId: approvedRow.approval_id,
      decision: 'approve',
      decidedBy,
      note,
    });
  } else if (!(allowAlreadyApproved && approvedRow.status === 'approved')) {
    throw Object.assign(
      new Error(`APPROVAL_NOT_RESUMABLE: Approval ${approvalId} is in status=${approvedRow.status}`),
      { code: 'APPROVAL_NOT_RESUMABLE' },
    );
  }

  if (!approvedRow.resume_payload || approvedRow.resume_payload.__secrets_redacted || approvedRow.resume_payload.__oversized) {
    throw Object.assign(
      new Error(`APPROVAL_NO_RESUME_PAYLOAD: Approval ${approvalId} does not carry a resumable payload`),
      { code: 'APPROVAL_NO_RESUME_PAYLOAD' },
    );
  }

  const handler = handlers?.[approvedRow.action_type];
  if (typeof handler !== 'function') {
    throw Object.assign(
      new Error(`NO_RESUME_HANDLER: Unsupported action_type "${approvedRow.action_type}"`),
      { code: 'NO_RESUME_HANDLER' },
    );
  }

  const result = await handler(approvedRow.resume_payload, {
    approvalId: approvedRow.approval_id,
    approval: approvedRow,
  });

  logEvent(db, {
    eventType: 'approval.resumed',
    actor: String(decidedBy || 'operator'),
    payload: { approval_id: approvedRow.approval_id, action_type: approvedRow.action_type },
  });

  const finalRow = parseApprovalRow(db.prepare('SELECT * FROM approval_requests WHERE approval_id = ?').get(approvedRow.approval_id));
  return {
    approval: finalRow,
    resumed: true,
    action_type: approvedRow.action_type,
    result,
  };
}
