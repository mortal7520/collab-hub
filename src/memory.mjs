import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_DIR } from './config.mjs';
import {
  canonicalFilePath, flushPendingMemoryExports, formatStoredMemoryMarkdown,
  getPreparedStmt, logEvent, memoryNoteKeyHash, onDbTransactionSettled, refreshDbOwnershipFlags,
} from './db.mjs';
import { clampInt, nowIso, sha256Hex } from './kernel/util.mjs';

export { flushPendingMemoryExports };

export const MEMORY_TRUST_TIERS = Object.freeze(['speculative', 'observed', 'verified']);
const TRUST_TIER_RANK = Object.freeze({ speculative: 1, observed: 2, verified: 3 });

export function resolveIsolatedMemoryDir(db) {
  const absDb = path.resolve(String(db.__collabHubPath));
  const canonKey = db.__collabHubCanonicalPath || canonicalFilePath(absDb);
  return path.join(path.dirname(absDb), `${path.basename(absDb) || 'hub.db'}.${sha256Hex(canonKey).slice(0, 8)}.memory`);
}

const sanitizeSegment = (v, fb = 'default') =>
  String(v || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || fb;
const noteRevKey = (project, slug) => `memory_note_rev:${memoryNoteKeyHash(project, slug)}`;
const noteExportKey = (project, slug) => `memory_note_pending_export:${memoryNoteKeyHash(project, slug)}`;

function normalizeTrustTier(value, fallback = 'observed') {
  if (value === undefined || value === null || value === '') return fallback;
  const norm = String(value).trim().toLowerCase();
  if (!Object.hasOwn(TRUST_TIER_RANK, norm)) throw new Error(`Invalid trust_tier "${value}". Expected: ${MEMORY_TRUST_TIERS.join(', ')}`);
  return norm;
}

function resolveEffectiveMemoryDir(db, memoryDir) {
  if (memoryDir) return memoryDir;
  const rawDbPath = String(db?.__collabHubPath || '');
  if (!rawDbPath || rawDbPath === ':memory:' || rawDbPath.startsWith('file::memory:')) return MEMORY_DIR;
  const own = refreshDbOwnershipFlags(db);
  return (own.isClonedCopy || own.ownershipUnverified) ? resolveIsolatedMemoryDir(db) : MEMORY_DIR;
}

function exportFallbackMarkdown({ rawExec, rawPrepare, safeProject, safeSlug, now, normTitle, tagStr, normAuthor, filePath, normContent }) {
  let tmp = null, startedTx = false;
  try {
    rawExec('BEGIN IMMEDIATE;');
    startedTx = true;
    const c = rawPrepare('SELECT title, tags, author, file_path, content, trust_tier, supersedes_slug, superseded_by, updated_at FROM memory_notes WHERE project = ? AND slug = ?').get(safeProject, safeSlug);
    const unchanged = c && c.updated_at === now && String(c.title || '').trim() === normTitle && String(c.tags || '') === tagStr
      && String(c.author || 'coordinator') === normAuthor && String(c.file_path || '') === filePath && String(c.content || '').trim() === normContent;
    if (!unchanged) { rawExec('COMMIT;'); startedTx = false; return; }
    const targetPath = String(c.file_path || filePath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    try { const st = fs.lstatSync(targetPath); if (st.isSymbolicLink() || !st.isFile()) throw new Error('Security rule: memory note must not be a symlink'); }
    catch (stErr) { if (stErr?.code !== 'ENOENT') throw stErr; }
    tmp = `${targetPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
    fs.writeFileSync(tmp, formatStoredMemoryMarkdown(c, safeProject, safeSlug), 'utf8');
    fs.renameSync(tmp, targetPath);
    tmp = null;
    rawExec('COMMIT;');
    startedTx = false;
  } catch (err) {
    if (startedTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } startedTx = false; }
    if (tmp) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ } }
    console.error(`[collab-hub] memory markdown export warning (${filePath}): ${err.message}`);
  } finally {
    if (startedTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } }
  }
}

export function writeMemoryNote(db, {
  project, slug, title, content, tags = [], author = 'coordinator', trustTier = 'observed', supersedesSlug = null, memoryDir = undefined,
}) {
  if (!project || !String(project).trim()) throw new Error('project is required');
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!content || !String(content).trim()) throw new Error('content is required');

  const safeProject = sanitizeSegment(project, 'workspace'), safeSlug = sanitizeSegment(slug || title, `note-${Date.now()}`);
  const safeTrustTier = normalizeTrustTier(trustTier, 'observed');
  const rawSup = (supersedesSlug != null && String(supersedesSlug).trim()) ? sanitizeSegment(supersedesSlug, '') : null;
  if (rawSup && rawSup === safeSlug && !db.prepare('SELECT 1 FROM memory_notes WHERE project = ? AND slug = ?').get(safeProject, safeSlug)) {
    throw new Error(`Memory note "${safeSlug}" cannot supersede itself`);
  }
  const safeSupersedes = rawSup && rawSup !== safeSlug ? rawSup : null;
  const normTitle = String(title).trim(), normAuthor = String(author || 'coordinator'), normContent = String(content).trim(), now = nowIso();
  const tagStr = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).join(', ') : String(tags || '');
  const filePath = path.join(resolveEffectiveMemoryDir(db, memoryDir), safeProject, `${safeSlug}.md`);
  const noteRev = randomUUID().replaceAll('-', '').slice(0, 16);

  const rawExec = db.__origExec || db.exec.bind(db), rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const useLocalTx = !db.isTransaction, spName = useLocalTx ? '' : `sp_mem_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let startedTx = false, activeSp = false, recordedRev = false, supersededTargetFound = false, effectiveSupersedes = safeSupersedes;
  if (useLocalTx) { db.exec('BEGIN IMMEDIATE;'); startedTx = true; } else { rawExec(`SAVEPOINT ${spName};`); activeSp = true; }

  try {
    db.prepare(`
      INSERT INTO memory_notes (project, slug, title, tags, author, file_path, content, trust_tier, supersedes_slug, superseded_by, superseded_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
      ON CONFLICT(project, slug) DO UPDATE SET title = excluded.title, tags = excluded.tags, author = excluded.author,
        file_path = excluded.file_path, content = excluded.content, trust_tier = excluded.trust_tier,
        supersedes_slug = COALESCE(excluded.supersedes_slug, memory_notes.supersedes_slug), superseded_by = NULL, superseded_at = NULL, updated_at = excluded.updated_at
    `).run(safeProject, safeSlug, normTitle, tagStr, normAuthor, filePath, normContent, safeTrustTier, safeSupersedes, now);
    effectiveSupersedes = db.prepare('SELECT supersedes_slug FROM memory_notes WHERE project = ? AND slug = ?').get(safeProject, safeSlug)?.supersedes_slug ?? safeSupersedes;
    if (safeSupersedes) {
      supersededTargetFound = Number(db.prepare('UPDATE memory_notes SET superseded_by = ?, superseded_at = ? WHERE project = ? AND slug = ?').run(safeSlug, now, safeProject, safeSupersedes)?.changes || 0) > 0;
    }
    if (rawPrepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hub_meta'").get()) {
      const upsertMeta = rawPrepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
      const ownerDbPath = db.__collabHubCanonicalPath || canonicalFilePath(db.__collabHubPath);
      const enqueue = (s, rev) => {
        upsertMeta.run(noteRevKey(safeProject, s), rev, now);
        upsertMeta.run(noteExportKey(safeProject, s), JSON.stringify({ project: safeProject, slug: s, rev, owner_db_path: ownerDbPath }), now);
      };
      enqueue(safeSlug, noteRev);
      if (supersededTargetFound) enqueue(safeSupersedes, randomUUID().replaceAll('-', '').slice(0, 16));
      recordedRev = true;
    }
    logEvent(db, { eventType: 'memory.write', actor: normAuthor, payload: { project: safeProject, slug: safeSlug, title: normTitle, trust_tier: safeTrustTier, supersedes_slug: effectiveSupersedes } });
    if (startedTx) { db.exec('COMMIT;'); startedTx = false; } else if (activeSp) { rawExec(`RELEASE SAVEPOINT ${spName};`); activeSp = false; }
  } catch (err) {
    if (startedTx) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } }
    else if (activeSp) { try { rawExec(`ROLLBACK TO SAVEPOINT ${spName};`); } catch { /* ignore */ } try { rawExec(`RELEASE SAVEPOINT ${spName};`); } catch { /* ignore */ } }
    throw err;
  }

  const exportMarkdownFile = () => {
    if (!db || db.isOpen === false || db.isTransaction) return;
    if (recordedRev) { flushPendingMemoryExports(db, { project: safeProject, slug: safeSlug, bestEffort: true }); return; }
    exportFallbackMarkdown({ rawExec, rawPrepare, safeProject, safeSlug, now, normTitle, tagStr, normAuthor, filePath, normContent });
  };
  if (!db.isTransaction) exportMarkdownFile();
  else {
    let unsub = null;
    unsub = onDbTransactionSettled(db, () => { if (unsub) { try { unsub(); } catch { /* ignore */ } unsub = null; } exportMarkdownFile(); });
  }

  return {
    project: safeProject, slug: safeSlug, title: normTitle, tags: tagStr, author: normAuthor, trust_tier: safeTrustTier,
    supersedes_slug: effectiveSupersedes, superseded_target_found: supersededTargetFound, file_path: filePath, updated_at: now,
  };
}

function memoryVisibility(project, includeSuperseded, minTier, prefix = '') {
  const clauses = [], params = [];
  if (project) { clauses.push(`${prefix}project = ?`); params.push(project); }
  if (!includeSuperseded) clauses.push(`${prefix}superseded_by IS NULL`);
  if (minTier) {
    const allowed = MEMORY_TRUST_TIERS.filter((t) => TRUST_TIER_RANK[t] >= TRUST_TIER_RANK[minTier]);
    clauses.push(`COALESCE(${prefix}trust_tier, 'observed') IN (${allowed.map(() => '?').join(', ')})`);
    params.push(...allowed);
  }
  return { clauses, params };
}

export function listMemoryNotes(db, { project = null, limit = 30, includeSuperseded = false, minTrustTier = null, flushPending = true } = {}) {
  if (flushPending && db && db.isOpen !== false && !db.isTransaction && !db.__collabHubSnapshot) flushPendingMemoryExports(db, { bestEffort: true });
  const { clauses, params } = memoryVisibility(project ? sanitizeSegment(project) : null, includeSuperseded, normalizeTrustTier(minTrustTier, null));
  return getPreparedStmt(db, `
    SELECT id, project, slug, title, tags, author, file_path, substr(content, 1, 240) AS preview,
           COALESCE(trust_tier, 'observed') AS trust_tier, supersedes_slug, superseded_by, superseded_at, updated_at
    FROM memory_notes ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?
  `).all(...params, clampInt(limit || 30, 1, 200, 30));
}

export function searchMemoryNotes(db, { query, project = null, limit = 15, includeSuperseded = false, minTrustTier = null } = {}) {
  const q = String(query || '').trim(), minTier = normalizeTrustTier(minTrustTier, null);
  if (!q) return listMemoryNotes(db, { project, limit, includeSuperseded, minTrustTier: minTier, flushPending: false });
  const safeLimit = clampInt(limit || 15, 1, 100, 15), safeProject = project ? sanitizeSegment(project) : null, minRank = minTier ? TRUST_TIER_RANK[minTier] : 0;
  const scores = new Map(), rowsById = new Map();
  const isEligible = (r) => (includeSuperseded || !r.superseded_by) && (TRUST_TIER_RANK[r.trust_tier || 'observed'] || 2) >= minRank;

  const ftsTokens = q.split(/[\s:/\\.,;!?()[\]{}"'`~*^+<>|=-]+/).map((t) => t.trim()).filter((t) => t && !['AND', 'OR', 'NOT', 'NEAR'].includes(t.toUpperCase())).slice(0, 8);
  if (ftsTokens.length) {
    try {
      const { clauses, params } = memoryVisibility(safeProject, includeSuperseded, minTier, 'm.');
      const ftsSql = `SELECT m.*, bm25(memory_notes_fts) AS rank FROM memory_notes_fts f JOIN memory_notes m ON m.id = f.rowid WHERE ${['memory_notes_fts MATCH ?', ...clauses].join(' AND ')} ORDER BY rank LIMIT ?`;
      for (const r of getPreparedStmt(db, ftsSql).all(ftsTokens.map((t) => `"${t.replaceAll('"', '')}"*`).join(' OR '), ...params, safeLimit * 2)) {
        if (!isEligible(r)) continue;
        rowsById.set(r.id, r);
        scores.set(r.id, (scores.get(r.id) || 0) + 10 - Math.min(9, Math.abs(Number(r.rank) || 0)));
      }
    } catch { /* fallback to SQL LIKE */ }
  }

  const terms = q.split(/\s+/).filter(Boolean).slice(0, 6).map((t) => t.slice(0, 64));
  const { clauses: likeClauses, params } = memoryVisibility(safeProject, includeSuperseded, minTier);
  const termOr = terms.map((term) => {
    const pat = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    params.push(pat, pat, pat, pat);
    return "(title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\')";
  });
  if (termOr.length) likeClauses.push(`(${termOr.join(' OR ')})`);
  const lowerQ = q.toLowerCase();
  for (const row of getPreparedStmt(db, `SELECT * FROM memory_notes ${likeClauses.length ? `WHERE ${likeClauses.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`).all(...params, safeLimit * 3)) {
    if (!isEligible(row)) continue;
    const hT = `${row.title} ${row.slug}`.toLowerCase(), hTags = (row.tags || '').toLowerCase(), hC = (row.content || '').toLowerCase();
    let sc = (hT.includes(lowerQ) ? 20 : 0) + (hTags.includes(lowerQ) ? 12 : 0) + (hC.includes(lowerQ) ? 8 : 0);
    for (const term of terms) { const lt = term.toLowerCase(); if (hT.includes(lt)) sc += 6; if (hTags.includes(lt)) sc += 4; if (hC.includes(lt)) sc += 3; }
    if (sc > 0) { rowsById.set(row.id, row); scores.set(row.id, (scores.get(row.id) || 0) + sc); }
  }

  for (const [id, base] of scores.entries()) {
    const tier = rowsById.get(id)?.trust_tier || 'observed';
    scores.set(id, base + (tier === 'verified' ? 3 : (tier === 'observed' ? 1 : 0)));
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, safeLimit).map(([id, score]) => {
    const r = rowsById.get(id);
    return {
      id: r.id, project: r.project, slug: r.slug, title: r.title, tags: r.tags, author: r.author,
      trust_tier: r.trust_tier || 'observed', supersedes_slug: r.supersedes_slug || null,
      superseded_by: r.superseded_by || null, superseded_at: r.superseded_at || null,
      file_path: r.file_path, content: r.content, updated_at: r.updated_at, score: Number(score.toFixed(2)),
    };
  });
}
