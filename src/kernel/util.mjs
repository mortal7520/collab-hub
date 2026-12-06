import { createHash } from 'node:crypto';

export const nowIso = () => new Date().toISOString();

export const sha256Hex = (data) =>
  createHash('sha256').update(typeof data === 'string' || Buffer.isBuffer(data) ? data : String(data ?? '')).digest('hex');

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    void err;
    return fallback;
  }
}

export function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function clampInt(val, min, max, fallback = min) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function clampNum(val, min, max, fallback = min) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function makeError(code, message, extra = null) {
  const err = new Error(message || code);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

export function normPosix(p) {
  return String(p || '').replaceAll('\\', '/');
}

export function runInTx(db, fn, mode = 'IMMEDIATE', { disallowNested = false } = {}) {
  if (db.isTransaction) {
    if (disallowNested) throw makeError('TX_ALREADY_ACTIVE', 'Cannot begin top-level transaction inside an active outer transaction');
    return fn();
  }
  db.exec(`BEGIN ${mode};`);
  try {
    const out = fn();
    db.exec('COMMIT;');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  }
}

export function parseBoolFlag(v, fallback = false) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return fallback;
}
