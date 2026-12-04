import path from 'node:path';

export const MAIL_UNCERTAIN_ACK_VERIFY_WINDOW_MS = 3600 * 1000;

export const PENDING_PRE_SEND_ROLLBACKS = new WeakMap();
export const PENDING_MAIL_CLEANUP_FNS = new Map();
export const PENDING_MAIL_FIND_FNS = new Map();
export const IN_FLIGHT_MAIL_CLEANUPS = new Map();

export function getPendingPreSendMap(db) {
  let m = PENDING_PRE_SEND_ROLLBACKS.get(db);
  if (!m) {
    m = new Map();
    PENDING_PRE_SEND_ROLLBACKS.set(db, m);
  }
  return m;
}

export function parseMetaJsonSafe(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function normProjectKey(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return '';
  let resolved = raw;
  if (!/^\/mnt\/[a-z]\//i.test(raw)) {
    try { resolved = path.resolve(raw); } catch {}
  } else {
    resolved = raw.replace(/^\/mnt\/([a-z])\/(.*)$/i, (_, d, rest) => `${d}:/${rest}`);
  }
  const s = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function normLeasePath(p) {
  return String(p || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

export function pathsOverlap(pathsA, pathsB) {
  const a = new Set((Array.isArray(pathsA) ? pathsA : []).map(normLeasePath).filter(Boolean));
  const b = new Set((Array.isArray(pathsB) ? pathsB : []).map(normLeasePath).filter(Boolean));
  if (a.size === 0 || b.size === 0 || a.has('*') || b.has('*')) return true;
  for (const p of a) {
    if (b.has(p)) return true;
  }
  return false;
}

export function expectedRoomClaimNote(taskId, dispatchToken) {
  return `Task ${taskId} #${dispatchToken}`.slice(0, 200);
}

export function legacyRoomClaimNote(taskId) {
  return `Task ${taskId}`.slice(0, 200);
}

export function allowedRoomClaimNotes(taskId, dispatchToken = null, { includeLegacy = false } = {}) {
  const notes = [];
  if (taskId && dispatchToken) notes.push(expectedRoomClaimNote(taskId, dispatchToken));
  if (includeLegacy && taskId) notes.push(legacyRoomClaimNote(taskId));
  return [...new Set(notes)];
}

function normalizeScopeForCompare(scope) {
  return scope === null || scope === undefined ? '' : String(scope).trim();
}

export function matchesTaskRoomClaimOwnership(claimRow, {
  expectedClaimId = null,
  ownerAgent = null,
  hasTaskScope = false,
  taskScope = '',
  allowedNotes = [],
} = {}) {
  if (!claimRow || claimRow.status !== 'active') return false;
  if (expectedClaimId && String(claimRow.claim_id) !== String(expectedClaimId)) return false;
  if (ownerAgent && String(claimRow.owner_agent || '') !== String(ownerAgent)) return false;
  if (hasTaskScope && normalizeScopeForCompare(claimRow.task_scope) !== normalizeScopeForCompare(taskScope)) return false;
  if (Array.isArray(allowedNotes) && allowedNotes.length > 0) {
    if (!allowedNotes.includes(String(claimRow.notes || ''))) return false;
  }
  return true;
}

export function roomCleanupId(taskId, dispatchToken, claimId) {
  return dispatchToken ? `room:${dispatchToken}:${claimId}` : `room:legacy:${taskId}:${claimId}`;
}

export function parsePositiveIntId(val) {
  if (typeof val === 'number') return Number.isSafeInteger(val) && val > 0 ? val : null;
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function extractReservationIds(leaseInfo) {
  if (!Array.isArray(leaseInfo?.granted)) return [];
  return leaseInfo.granted
    .map((g) => parsePositiveIntId(g?.id ?? g?.file_reservation_id))
    .filter((n) => n !== null);
}

export function classifyMailLeaseOutcome(leaseInfo, { reserveAttempted = false } = {}) {
  if (!leaseInfo?.synced) {
    if (leaseInfo?.attempted === true || (reserveAttempted && !leaseInfo)) {
      return { kind: 'unknown_require_verify', resIds: [], uncertainAck: true };
    }
    return { kind: 'not_synced', resIds: [], uncertainAck: false };
  }
  const resIds = extractReservationIds(leaseInfo);
  if (Array.isArray(leaseInfo.granted)) {
    if (leaseInfo.granted.length === 0) {
      return leaseInfo.granted_known === false
        ? { kind: 'unknown_require_verify', resIds: [], uncertainAck: false }
        : { kind: 'confirmed_zero', resIds: [], uncertainAck: false };
    }
    if (resIds.length === leaseInfo.granted.length) {
      return { kind: 'known_ids', resIds, uncertainAck: false };
    }
    return { kind: 'unknown_require_verify', resIds, uncertainAck: false };
  }
  if (leaseInfo.has_conflicts === true || leaseInfo.granted_known === false) {
    return { kind: 'unknown_require_verify', resIds: [], uncertainAck: false };
  }
  return { kind: 'legacy_path_only', resIds: [], uncertainAck: false };
}

export function buildMetaWithoutSendInFlight(metaObj, extraPatch = null) {
  const next = { ...(metaObj && typeof metaObj === 'object' ? metaObj : {}), ...(extraPatch || {}) };
  delete next.send_in_flight;
  delete next.send_owner_pid;
  delete next.send_started_at;
  return Object.keys(next).length ? JSON.stringify(next) : null;
}
