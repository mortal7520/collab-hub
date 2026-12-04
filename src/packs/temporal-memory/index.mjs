import { randomUUID } from 'node:crypto';
import { sha256Hex } from '../../kernel/contracts.mjs';

// Legacy clients stored validity times verbatim. Keep the ordinary UTC range scan
// indexed while allowing offset-bearing rows to be read and split without rewriting history.
const LEGACY_VALIDITY = `valid_at NOT GLOB '????-??-??T??:??:??.???Z'
  OR invalid_at NOT GLOB '????-??-??T??:??:??.???Z'`;
const UTC_FORMAT = '%Y-%m-%dT%H:%M:%fZ';

const FACT_COLUMNS = 'edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at';

function temporalSource(db, scope, includeRowid = false) {
  const legacy = db.prepare(`SELECT 1 FROM p_temporal_edges
    WHERE project_scope = ? AND (${LEGACY_VALIDITY}) LIMIT 1`).get(scope);
  if (!legacy) return 'p_temporal_edges';
  return `(SELECT edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier,
    COALESCE(strftime('${UTC_FORMAT}', valid_at), valid_at) AS valid_at,
    COALESCE(strftime('${UTC_FORMAT}', invalid_at), invalid_at) AS invalid_at,
    created_at, expired_at${includeRowid ? ', rowid' : ''} FROM p_temporal_edges)`;
}

function utcTimestamp(db, value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i.test(value)) {
    throw new RangeError(`${field} must be an ISO timestamp`);
  }
  const utc = db.prepare(`SELECT strftime('${UTC_FORMAT}', ?) AS utc`).get(value).utc;
  if (!utc) throw new RangeError(`${field} must be an ISO timestamp`);
  return utc;
}

export function ensureTemporalMemorySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS p_temporal_edges (
      edge_id TEXT PRIMARY KEY,
      project_scope TEXT NOT NULL,
      src_entity TEXT NOT NULL,
      rel_type TEXT NOT NULL,
      dst_entity TEXT NOT NULL,
      fact_text TEXT NOT NULL,
      cjk_tokens TEXT NOT NULL,
      trust_tier TEXT NOT NULL DEFAULT 'observed',
      valid_at TEXT NOT NULL,
      invalid_at TEXT,
      created_at TEXT NOT NULL,
      expired_at TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_p_temporal_legacy ON p_temporal_edges(project_scope) WHERE ${LEGACY_VALIDITY};
    CREATE INDEX IF NOT EXISTS idx_p_temporal_active ON p_temporal_edges(project_scope, expired_at, valid_at);
    CREATE INDEX IF NOT EXISTS idx_p_temporal_validity_order ON p_temporal_edges(project_scope, valid_at COLLATE BINARY);
    CREATE INDEX IF NOT EXISTS idx_p_temporal_subject ON p_temporal_edges(project_scope, src_entity, rel_type, valid_at) WHERE expired_at IS NULL;
  `);
}

function tokenizeMixedCjk(text) {
  const clean = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const w of clean.match(/[a-z0-9_/-]{2,}/g) || []) {
    tokens.add(w);
  }
  const cjkRuns = clean.match(/[\u4E00-\u9FFF]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/**
 * Graphiti-inspired bi-temporal fact upsert: contradicting facts mark old edges invalid/expired
 * rather than deleting history, preserving full AS-OF auditability.
 */
export function upsertTemporalFact({
  db,
  project_scope = 'workspace',
  src_entity,
  rel_type,
  dst_entity,
  fact_text,
  trust_tier = 'observed',
  valid_at = null,
} = {}) {
  if (!db || !src_entity || !rel_type || !dst_entity) {
    throw new Error('db, src_entity, rel_type, and dst_entity are required');
  }
  ensureTemporalMemorySchema(db);
  const now = new Date().toISOString();
  const validIso = valid_at == null ? now : utcTimestamp(db, valid_at, 'valid_at');
  const edgeId = `tme_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const tokens = tokenizeMixedCjk(`${src_entity} ${rel_type} ${dst_entity} ${fact_text || ''}`).join(' ');

  db.exec('BEGIN IMMEDIATE;');
  try {
    const source = temporalSource(db, project_scope);
    // True immutable bi-temporal interval splitting (handles both forward AND backdated facts without overlaps):
    // 1. Find any currently active interval covering `validIso` (`valid_at <= validIso < invalid_at`) and trim it to `[old.valid_at, validIso)`.
    // 2. Bound the newly inserted fact at the next known future boundary (`MIN(valid_at) > validIso`) so backdated facts never overlap later facts.
    const containing = db.prepare(`
      SELECT * FROM ${source}
      WHERE project_scope = ?
        AND src_entity = ?
        AND rel_type = ?
        AND expired_at IS NULL
        AND valid_at <= ?
        AND (invalid_at IS NULL OR invalid_at > ?)
    `).all(project_scope, src_entity, rel_type, validIso, validIso);

    const nextRow = db.prepare(`
      SELECT MIN(valid_at) AS next_valid
      FROM ${source}
      WHERE project_scope = ?
        AND src_entity = ?
        AND rel_type = ?
        AND expired_at IS NULL
        AND valid_at > ?
        AND (invalid_at IS NULL OR invalid_at > valid_at)
    `).get(project_scope, src_entity, rel_type, validIso);
    const boundedInvalidAt = nextRow?.next_valid || null;

    const expireStmt = db.prepare('UPDATE p_temporal_edges SET expired_at = ? WHERE edge_id = ?');
    const insStmt = db.prepare(`
      INSERT INTO p_temporal_edges (
        edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text,
        cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    const reconstructEarlierNonOverlapping = (rowsToPreserve) => {
      const byStart = new Map();
      for (const old of rowsToPreserve) {
        if (old.valid_at < validIso && (old.invalid_at === null || old.invalid_at > old.valid_at)) byStart.set(old.valid_at, old);
      }
      const sorted = [...byStart.values()].sort((a, b) => a.valid_at.localeCompare(b.valid_at));
      if (sorted.length === 0) return;
      const surviving = db.prepare(`
        SELECT valid_at, invalid_at, dst_entity, fact_text, trust_tier FROM ${source}
        WHERE project_scope = ?
          AND src_entity = ?
          AND rel_type = ?
          AND expired_at IS NULL
          AND valid_at < ?
          AND (invalid_at IS NULL OR invalid_at > valid_at)
      `).all(project_scope, src_entity, rel_type, validIso);
      const boundaries = [...new Set([
        ...sorted.map((r) => r.valid_at),
        ...surviving.map((r) => r.valid_at),
        validIso,
      ])].sort();
      const existsExactStmt = db.prepare(`
        SELECT 1 FROM ${source}
        WHERE project_scope = ? AND src_entity = ? AND rel_type = ?
          AND dst_entity = ? AND fact_text = ? AND trust_tier = ? AND valid_at = ? AND invalid_at IS ?
          AND expired_at IS NULL
        LIMIT 1
      `);
      const survivingSorted = [...surviving].sort((a, b) => a.valid_at.localeCompare(b.valid_at));
      for (const old of sorted) {
        if (survivingSorted.some((s) => s.valid_at === old.valid_at)) continue;
        const nextStart = boundaries.find((b) => b > old.valid_at) || validIso;
        const cappedEnd = old.invalid_at && old.invalid_at < nextStart ? old.invalid_at : nextStart;
        if (cappedEnd <= old.valid_at) continue;
        let curStart = old.valid_at;
        let blocked = false;
        for (const s of survivingSorted) {
          if (s.valid_at <= curStart && (s.invalid_at === null || s.invalid_at > curStart)) {
            if (s.invalid_at === null || s.invalid_at >= cappedEnd) { blocked = true; break; }
            curStart = s.invalid_at;
          }
        }
        if (blocked || cappedEnd <= curStart) continue;
        if (existsExactStmt.get(project_scope, src_entity, rel_type, old.dst_entity, old.fact_text, old.trust_tier, curStart, cappedEnd)) continue;
        const histId = `tme_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
        insStmt.run(
          histId, old.project_scope, old.src_entity, old.rel_type, old.dst_entity,
          old.fact_text, old.cjk_tokens, old.trust_tier, curStart, cappedEnd, now,
        );
      }
    };
    const sameFact = containing.filter((old) => (
      old.dst_entity === dst_entity
      && old.valid_at === validIso
      && String(old.fact_text || '') === String(fact_text || '')
      && old.trust_tier === trust_tier
    ));
    // Legacy overlapping rows jointly cover the interval up to the next fact. Reuse an
    // existing exact boundary or create a clipped interval before expiring the originals.
    const needsClip = boundedInvalidAt && sameFact.some((row) => row.invalid_at === null || row.invalid_at > boundedInvalidAt);
    const exactMatches = (needsClip ? sameFact.filter((row) => row.invalid_at === boundedInvalidAt) : sameFact).sort((a, b) => {
      if (a.invalid_at === b.invalid_at) return a.edge_id.localeCompare(b.edge_id);
      if (a.invalid_at === null) return -1;
      if (b.invalid_at === null) return 1;
      return b.invalid_at.localeCompare(a.invalid_at);
    });
    const exactMatch = exactMatches[0] || null;
    if (exactMatch) {
      const redundant = [];
      for (const old of containing) {
        if (old.edge_id === exactMatch.edge_id) continue;
        expireStmt.run(now, old.edge_id);
        redundant.push(old);
      }
      reconstructEarlierNonOverlapping(redundant);
      db.exec('COMMIT;');
      return { ok: true, edge_id: exactMatch.edge_id, valid_at: validIso, deduplicated: true };
    }
    for (const old of containing) expireStmt.run(now, old.edge_id);
    reconstructEarlierNonOverlapping(containing);

    insStmt.run(edgeId, project_scope, src_entity, rel_type, dst_entity, String(fact_text || ''), tokens, trust_tier, validIso, boundedInvalidAt, now);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  }

  return { ok: true, edge_id: edgeId, valid_at: validIso };
}

// Use the physical key only when the table owns the name rowid or has no
// implicit rowid. Inspect the current schema to account for replacement tables.
function rankLayout(db) {
  let columns;
  let useRowid;
  try {
    columns = db.prepare('SELECT *, rowid FROM p_temporal_edges LIMIT 0').columns().slice(0, -1);
    useRowid = !columns.some(column => column.name.toLowerCase() === 'rowid');
  } catch (err) {
    if (err.code !== 'ERR_SQLITE_ERROR' || err.message !== 'no such column: rowid') throw err;
    columns = db.prepare('SELECT * FROM p_temporal_edges LIMIT 0').columns();
    useRowid = false;
  }
  // The last SELECT column is the computed score regardless of physical column names.
  return { key: useRowid ? 'rowid' : 'edge_id COLLATE BINARY', scorePosition: columns.length + 1 };
}

export function queryTemporalFactsRrf({
  db,
  project_scope = 'workspace',
  query = '',
  as_of = null,
  tx_as_of = null,
  limit = 10,
} = {}) {
  if (!db) throw new Error('db is required for temporal-memory:query-rrf');
  ensureTemporalMemorySchema(db);
  const asOfIso = as_of == null ? new Date().toISOString() : utcTimestamp(db, as_of, 'as_of');
  const txIso = tx_as_of == null ? null : utcTimestamp(db, tx_as_of, 'tx_as_of');
  const qTokens = tokenizeMixedCjk(query);
  const hasQuery = Boolean(String(query ?? '').trim());
  if ((hasQuery && !qTokens.length) || limit === 0) return { ok: true, results: [] };
  const { key, scorePosition } = rankLayout(db);
  const source = temporalSource(db, project_scope, key === 'rowid');
  const tieOrder = 'valid_at COLLATE BINARY, ' + key;
  const matchesTerm = "(instr(' ' || cjk_tokens || ' ', ?) > 0)";
  const terms = qTokens.map(term => ' ' + term + ' ');

  // Rank a bounded current-time search in SQLite. A row can contribute once per
  // exact query token. Padding retains punctuation and CJK token boundaries.
  if (source === 'p_temporal_edges' && !txIso && qTokens.length && qTokens.length <= 64 &&
      Number.isSafeInteger(limit) && limit >= 0) {
    // The best possible hit matches every term and has verified trust. If
    // the earliest bounded prefix contains a full page of those, no later
    // row can outrank it, even when many subsequent rows have the same score.
    if (limit > 0 && limit <= 32) {
      const best = db.prepare(`
        SELECT * FROM p_temporal_edges
        WHERE ${key} IN (
          SELECT ${key} FROM p_temporal_edges
          WHERE project_scope=? AND expired_at IS NULL AND valid_at<=?
          ORDER BY ${tieOrder} LIMIT ?
        ) AND (invalid_at IS NULL OR invalid_at>?) AND trust_tier COLLATE BINARY='verified'
          AND ${qTokens.map(() => matchesTerm).join(' AND ')}
        ORDER BY ${tieOrder} LIMIT ?
      `).all(project_scope, asOfIso, limit * 8, asOfIso, ...terms, limit);
      if (best.length === limit) {
        return { ok: true, results: best.map(row => ({ ...row, rrf_score: qTokens.length + 0.25 })) };
      }
    }
    const score = qTokens.map(() => matchesTerm).join(' + ');
    const rows = db.prepare(`
      SELECT *, (${score}) + CASE trust_tier COLLATE BINARY WHEN 'verified' THEN 0.25 WHEN 'observed' THEN 0.1 ELSE 0 END AS rrf_score
      FROM p_temporal_edges
      WHERE project_scope=? AND expired_at IS NULL AND valid_at<=? AND (invalid_at IS NULL OR invalid_at>?)
        AND (${qTokens.map(() => matchesTerm).join(' OR ')})
      ORDER BY ${scorePosition} DESC, ${tieOrder} LIMIT ?
    `).all(...terms, project_scope, asOfIso, asOfIso, ...terms, limit);
    return { ok: true, results: rows.map(row => ({ ...row })) };
  }

  // The normalized legacy source carries the native tie key internally.
  const fields = source === 'p_temporal_edges' ? '*' : FACT_COLUMNS;
  const visible = txIso
    ? `
        SELECT ${fields} FROM ${source}
        WHERE project_scope = ?
          AND created_at <= ?
          AND (expired_at IS NULL OR expired_at > ?)
          AND valid_at <= ?
          AND (invalid_at IS NULL OR invalid_at > ?)
      `
    : `
        SELECT ${fields} FROM ${source}
        WHERE project_scope = ?
          AND expired_at IS NULL
          AND valid_at <= ?
          AND (invalid_at IS NULL OR invalid_at > ?)
      `;

  const args = txIso ? [project_scope, txIso, txIso, asOfIso, asOfIso] : [project_scope, asOfIso, asOfIso];
  const filterTerms = qTokens.length > 0 && qTokens.length <= 64;
  const filter = filterTerms ? ` AND (typeof(cjk_tokens) != 'text' OR ${qTokens.map(() => matchesTerm).join(' OR ')})` : '';
  const statement = db.prepare(visible + filter + ' ORDER BY ' + tieOrder);
  if (filterTerms) args.push(...terms);
  // Stable JS sort preserves the explicit validity/key order for equal scores.
  // Negative and noninteger limits retain Array.slice semantics below.
  const bounded = Number.isSafeInteger(limit) && limit > 0;
  const best = [];
  const scored = [];
  for (const r of statement.iterate(...args)) {
    let overlap = 0;
    if (qTokens.length) {
      const docSet = new Set(String(r.cjk_tokens || '').split(' ').filter(Boolean));
      for (const qt of qTokens) if (docSet.has(qt)) overlap += 1;
    }
    if (hasQuery && overlap === 0) continue;
    const trustBoost = r.trust_tier === 'verified' ? 0.25 : r.trust_tier === 'observed' ? 0.1 : 0;
    const result = { ...r, rrf_score: Number((overlap + trustBoost).toFixed(4)) };
    scored.push(result);
    if (bounded && overlap === qTokens.length && r.trust_tier === 'verified') {
      best.push(result);
      if (best.length === limit) return { ok: true, results: best };
    }
  }
  scored.sort((a, b) => b.rrf_score - a.rrf_score);

  return { ok: true, results: scored.slice(0, limit) };
}

/**
 * Strips volatile telemetry counters (`mcp_errors=21/266`, `(8x)`, ISO dates, task IDs)
 * before hashing self-evolution fingerprints so 1 root cause never spawns 46 duplicate items!
 */
export function normalizeTelemetryFingerprint({ category = '', project = '*', component = '', title = '' } = {}) {
  const normalizedTitle = String(title || '')
    .toLowerCase()
    .replace(/\b\d+\s*\/\s*\d+\b/g, '#/#')
    .replace(/\(\s*\d+x\s*\)/g, '(#x)')
    .replace(/\bhit\s+\d+\s+tool\s+error/g, 'hit # tool error')
    .replace(/\b(?:ch|imp|wt|aud)_[a-z0-9_]+/g, '<id>')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim();

  const rawKey = [
    String(category || 'general').trim().toLowerCase(),
    String(project || '*').trim().toLowerCase(),
    String(component || 'general').trim().toLowerCase(),
    normalizedTitle.slice(0, 140),
  ].join('|');

  return {
    canonical_key: rawKey,
    fingerprint: sha256Hex(rawKey).slice(0, 24),
  };
}

export function registerPack({ registerCapability }) {
  registerCapability('temporal-memory:upsert-fact', upsertTemporalFact);
  registerCapability('temporal-memory:query-rrf', queryTemporalFactsRrf);
  registerCapability('temporal-memory:normalize-fingerprint', normalizeTelemetryFingerprint);
}
