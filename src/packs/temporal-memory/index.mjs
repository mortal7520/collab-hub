import { randomUUID } from 'node:crypto';
import { sha256Hex } from '../../kernel/contracts.mjs';
import { normalizeTelemetryTitle } from '../../kernel/telemetry-title.mjs';

const LEGACY_VALIDITY = `valid_at NOT GLOB '????-??-??T??:??:??.???Z'
  OR invalid_at NOT GLOB '????-??-??T??:??:??.???Z'`;
const UTC_FORMAT = '%Y-%m-%dT%H:%M:%fZ';
const FACT_COLUMNS = 'edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at';
const RRF_INDEX_CACHE = new WeakMap();
const SCHEMA_READY_EPOCH = new WeakMap();

function getTemporalEpochs(db) {
  if (!db?.__tableEpochs || db.isTransaction || db.__authorizerActive || db.__hasCustomTriggers) return null;
  try {
    const dv = db.__dataVersionStmt ? db.__dataVersionStmt.get().data_version : (db.prepare('PRAGMA data_version;').get()?.data_version ?? 0);
    const wild = db.__tableWildEpoch || 0;
    const tbl = db.__tableEpochs.get('p_temporal_edges') || 0;
    return { schema: `${wild}:${dv}`, data: `${tbl}:${wild}:${dv}` };
  } catch (err) { void err; return null; }
}

function queryInvertedRrfIndex(db, projectScope, epoch, qTokens, asOfIso, limit) {
  let byScope = RRF_INDEX_CACHE.get(db);
  if (!byScope) { byScope = new Map(); RRF_INDEX_CACHE.set(db, byScope); }
  let idx = byScope.get(projectScope);
  if (!idx || idx.epoch !== epoch) {
    const { key } = rankLayout(db);
    if (temporalSource(db, projectScope, key === 'rowid') !== 'p_temporal_edges') {
      byScope.set(projectScope, { epoch, bypass: true });
      return null;
    }
    const rawRows = db.prepare(`SELECT * FROM p_temporal_edges WHERE project_scope = ? AND expired_at IS NULL ORDER BY valid_at COLLATE BINARY, ${key}`).all(projectScope);
    const postings = new Map();
    const rows = new Array(rawRows.length);
    for (let i = 0; i < rawRows.length; i += 1) {
      const r = rawRows[i];
      if (typeof r.cjk_tokens !== 'string') { byScope.set(projectScope, { epoch, bypass: true }); return null; }
      rows[i] = { row: r, valid_at: r.valid_at, invalid_at: r.invalid_at, boost: r.trust_tier === 'verified' ? 0.25 : r.trust_tier === 'observed' ? 0.1 : 0 };
      const seen = new Set();
      for (const tok of r.cjk_tokens.split(' ')) {
        if (!tok || seen.has(tok)) continue;
        seen.add(tok);
        let list = postings.get(tok);
        if (!list) { list = []; postings.set(tok, list); }
        list.push(i);
      }
    }
    if (byScope.size >= 32) byScope.delete(byScope.keys().next().value);
    idx = { epoch, bypass: false, rows, postings, counts: new Uint16Array(rows.length) };
    byScope.set(projectScope, idx);
  }
  if (idx.bypass) return null;
  const { rows, postings, counts } = idx;
  const touched = [];
  for (let t = 0; t < qTokens.length; t += 1) {
    const list = postings.get(qTokens[t]);
    if (!list) continue;
    for (let j = 0; j < list.length; j += 1) {
      const ri = list[j];
      if (counts[ri] === 0) touched.push(ri);
      counts[ri] += 1;
    }
  }
  const top = [];
  for (let i = 0; i < touched.length; i += 1) {
    const ri = touched[i];
    const overlap = counts[ri];
    counts[ri] = 0;
    const entry = rows[ri];
    if (entry.valid_at > asOfIso || (entry.invalid_at !== null && entry.invalid_at <= asOfIso)) continue;
    const score = overlap + entry.boost;
    if (top.length < limit || score > top[top.length - 1].score || (score === top[top.length - 1].score && ri < top[top.length - 1].ri)) {
      let pos = top.length;
      while (pos > 0 && (score > top[pos - 1].score || (score === top[pos - 1].score && ri < top[pos - 1].ri))) pos -= 1;
      top.splice(pos, 0, { ri, score, row: entry.row });
      if (top.length > limit) top.pop();
    }
  }
  return { ok: true, results: top.map((e) => ({ ...e.row, rrf_score: e.score })) };
}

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
  const preEp = getTemporalEpochs(db);
  if (preEp && SCHEMA_READY_EPOCH.get(db) === preEp.schema) return;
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
  const postEp = getTemporalEpochs(db);
  if (postEp) SCHEMA_READY_EPOCH.set(db, postEp.schema);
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

export function upsertTemporalFact({ db, project_scope = 'workspace', src_entity, rel_type, dst_entity, fact_text, trust_tier = 'observed', valid_at = null } = {}) {
  if (!db || !src_entity || !rel_type || !dst_entity) throw new Error('db, src_entity, rel_type, and dst_entity are required');
  ensureTemporalMemorySchema(db);
  const edgeId = `tme_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const tokens = tokenizeMixedCjk(`${src_entity} ${rel_type} ${dst_entity} ${fact_text || ''}`).join(' ');
  const explicitValidIso = valid_at == null ? null : utcTimestamp(db, valid_at, 'valid_at');
  let validIso;

  db.exec('BEGIN IMMEDIATE;');
  try {
    const maxTxRow = db.prepare('SELECT MAX(COALESCE(CASE WHEN expired_at > created_at THEN expired_at ELSE created_at END, created_at)) AS max_tx FROM p_temporal_edges WHERE project_scope = ?').get(project_scope);
    const wallMs = Date.now();
    const maxTxMs = maxTxRow?.max_tx ? Date.parse(maxTxRow.max_tx) : NaN;
    const now = new Date(Number.isFinite(maxTxMs) && maxTxMs > wallMs ? maxTxMs : wallMs).toISOString();
    validIso = explicitValidIso ?? now;
    const source = temporalSource(db, project_scope);
    const containing = db.prepare(`SELECT * FROM ${source} WHERE project_scope = ? AND src_entity = ? AND rel_type = ? AND expired_at IS NULL AND valid_at <= ? AND (invalid_at IS NULL OR invalid_at > ?)`).all(project_scope, src_entity, rel_type, validIso, validIso);
    const nextRow = db.prepare(`SELECT MIN(valid_at) AS next_valid FROM ${source} WHERE project_scope = ? AND src_entity = ? AND rel_type = ? AND expired_at IS NULL AND valid_at > ? AND (invalid_at IS NULL OR invalid_at > valid_at)`).get(project_scope, src_entity, rel_type, validIso);
    const boundedInvalidAt = nextRow?.next_valid || null;
    const expireStmt = db.prepare('UPDATE p_temporal_edges SET expired_at = ? WHERE edge_id = ?');
    const insStmt = db.prepare(`INSERT INTO p_temporal_edges (edge_id, project_scope, src_entity, rel_type, dst_entity, fact_text, cjk_tokens, trust_tier, valid_at, invalid_at, created_at, expired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
    const reconstructEarlierNonOverlapping = (rowsToPreserve) => {
      const byStart = new Map();
      for (const old of rowsToPreserve) if (old.valid_at < validIso && (old.invalid_at === null || old.invalid_at > old.valid_at)) byStart.set(old.valid_at, old);
      const sorted = [...byStart.values()].sort((a, b) => a.valid_at.localeCompare(b.valid_at));
      if (!sorted.length) return;
      const surviving = db.prepare(`SELECT valid_at, invalid_at, dst_entity, fact_text, trust_tier FROM ${source} WHERE project_scope = ? AND src_entity = ? AND rel_type = ? AND expired_at IS NULL AND valid_at < ? AND (invalid_at IS NULL OR invalid_at > valid_at)`).all(project_scope, src_entity, rel_type, validIso);
      const boundaries = [...new Set([...sorted.map((r) => r.valid_at), ...surviving.map((r) => r.valid_at), validIso])].sort();
      const existsExactStmt = db.prepare(`SELECT 1 FROM ${source} WHERE project_scope = ? AND src_entity = ? AND rel_type = ? AND dst_entity = ? AND fact_text = ? AND trust_tier = ? AND valid_at = ? AND invalid_at IS ? AND expired_at IS NULL LIMIT 1`);
      const survivingSorted = [...surviving].sort((a, b) => a.valid_at.localeCompare(b.valid_at));
      const survivingStarts = new Set(survivingSorted.map((s) => s.valid_at));
      let bIdx = 0;
      let sStartIdx = 0;
      for (const old of sorted) {
        if (survivingStarts.has(old.valid_at)) continue;
        while (bIdx < boundaries.length && boundaries[bIdx] <= old.valid_at) bIdx += 1;
        const nextStart = bIdx < boundaries.length ? boundaries[bIdx] : validIso;
        const cappedEnd = old.invalid_at && old.invalid_at < nextStart ? old.invalid_at : nextStart;
        if (cappedEnd <= old.valid_at) continue;
        let curStart = old.valid_at;
        let blocked = false;
        while (sStartIdx < survivingSorted.length && survivingSorted[sStartIdx].invalid_at !== null && survivingSorted[sStartIdx].invalid_at <= curStart) sStartIdx += 1;
        for (let si = sStartIdx; si < survivingSorted.length; si += 1) {
          const s = survivingSorted[si];
          if (s.valid_at > curStart) break;
          if (s.invalid_at === null || s.invalid_at > curStart) {
            if (s.invalid_at === null || s.invalid_at >= cappedEnd) { blocked = true; break; }
            curStart = s.invalid_at;
          }
        }
        if (blocked || cappedEnd <= curStart) continue;
        if (existsExactStmt.get(project_scope, src_entity, rel_type, old.dst_entity, old.fact_text, old.trust_tier, curStart, cappedEnd)) continue;
        insStmt.run(`tme_${randomUUID().replaceAll('-', '').slice(0, 16)}`, old.project_scope, old.src_entity, old.rel_type, old.dst_entity, old.fact_text, old.cjk_tokens, old.trust_tier, curStart, cappedEnd, now);
      }
    };
    const sameFact = containing.filter((old) => old.dst_entity === dst_entity && old.valid_at === validIso && String(old.fact_text || '') === String(fact_text || '') && old.trust_tier === trust_tier);
    const needsClip = boundedInvalidAt && sameFact.some((row) => row.invalid_at === null || row.invalid_at > boundedInvalidAt);
    const exactMatch = (needsClip ? sameFact.filter((row) => row.invalid_at === boundedInvalidAt) : sameFact).sort((a, b) => (a.invalid_at === b.invalid_at ? a.edge_id.localeCompare(b.edge_id) : a.invalid_at === null ? -1 : b.invalid_at === null ? 1 : b.invalid_at.localeCompare(a.invalid_at)))[0] || null;
    if (exactMatch) {
      const redundant = [];
      for (const old of containing) if (old.edge_id !== exactMatch.edge_id) { expireStmt.run(now, old.edge_id); redundant.push(old); }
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
  const ep = (!txIso && qTokens.length && qTokens.length <= 64 && Number.isSafeInteger(limit) && limit > 0) ? getTemporalEpochs(db) : null;
  if (ep) {
    const fast = queryInvertedRrfIndex(db, project_scope, ep.data, qTokens, asOfIso, limit);
    if (fast) return fast;
  }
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
  const qSet = new Set(qTokens);
  for (const r of statement.iterate(...args)) {
    let overlap = 0;
    if (qSet.size) {
      const seenDoc = new Set();
      for (const tok of String(r.cjk_tokens || '').split(' ')) {
        if (tok && qSet.has(tok) && !seenDoc.has(tok)) { seenDoc.add(tok); overlap += 1; }
      }
    }
    if (hasQuery && overlap === 0) continue;
    const trustBoost = r.trust_tier === 'verified' ? 0.25 : r.trust_tier === 'observed' ? 0.1 : 0;
    const score = Number((overlap + trustBoost).toFixed(4));
    const result = { ...r, rrf_score: score };
    if (bounded) {
      if (overlap === qTokens.length && r.trust_tier === 'verified') {
        best.push(result);
        if (best.length === limit) return { ok: true, results: best };
      }
      if (scored.length < limit || score > scored[scored.length - 1].rrf_score) {
        let lo = 0, hi = scored.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (scored[mid].rrf_score >= score) lo = mid + 1; else hi = mid;
        }
        scored.splice(lo, 0, result);
        if (scored.length > limit) scored.pop();
      }
    } else {
      scored.push(result);
    }
  }
  if (!bounded) scored.sort((a, b) => b.rrf_score - a.rrf_score);
  return { ok: true, results: bounded ? scored : scored.slice(0, limit) };
}

/**
 * Strips volatile telemetry counters (`mcp_errors=21/266`, `(8x)`, ISO dates, task IDs)
 * before hashing self-evolution fingerprints so 1 root cause never spawns 46 duplicate items!
 */
export function normalizeTelemetryFingerprint({ category = '', project = '*', component = '', title = '' } = {}) {
  const normalizedTitle = normalizeTelemetryTitle(title);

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
