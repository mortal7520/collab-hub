import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_DIR } from './config.mjs';
import {
  canonicalFilePath,
  flushPendingMemoryExports,
  formatMemoryMarkdown,
  logEvent,
  memoryNoteKeyHash,
  onDbTransactionSettled,
  refreshDbOwnershipFlags,
} from './db.mjs';

export { flushPendingMemoryExports };

export function resolveIsolatedMemoryDir(db) {
  const absDb = path.resolve(String(db.__collabHubPath));
  const baseName = path.basename(absDb) || 'hub.db';
  const canonKey = db.__collabHubCanonicalPath || canonicalFilePath(absDb);
  const pathHash8 = createHash('sha256').update(canonKey).digest('hex').slice(0, 8);
  return path.join(path.dirname(absDb), `${baseName}.${pathHash8}.memory`);
}

function sanitizeSegment(value, fallback = 'default') {
  const cleaned = String(value || '').trim().toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

function memoryNoteRevKey(project, slug) {
  return `memory_note_rev:${memoryNoteKeyHash(project, slug)}`;
}

function memoryNotePendingExportKey(project, slug) {
  return `memory_note_pending_export:${memoryNoteKeyHash(project, slug)}`;
}

export function writeMemoryNote(db, {
  project, slug, title, content, tags = [], author = 'coordinator', memoryDir = undefined,
}) {
  if (!project || !String(project).trim()) throw new Error('project is required');
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!content || !String(content).trim()) throw new Error('content is required');

  const safeProject = sanitizeSegment(project, 'workspace');
  const safeSlug = sanitizeSegment(slug || title, `note-${Date.now()}`);
  const normTitle = String(title).trim();
  const tagStr = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).join(', ') : String(tags || '');
  const normAuthor = String(author || 'coordinator');
  const normContent = String(content).trim();
  const now = new Date().toISOString();

  let effectiveMemoryDir = memoryDir;
  if (!effectiveMemoryDir) {
    const rawDbPath = String(db?.__collabHubPath || '');
    const isFileDb = Boolean(rawDbPath && rawDbPath !== ':memory:' && !rawDbPath.startsWith('file::memory:'));
    if (isFileDb) {
      const ownership = refreshDbOwnershipFlags(db);
      effectiveMemoryDir = (ownership.isClonedCopy || ownership.ownershipUnverified)
        ? resolveIsolatedMemoryDir(db)
        : MEMORY_DIR;
    } else {
      effectiveMemoryDir = MEMORY_DIR;
    }
  }

  const projDir = path.join(effectiveMemoryDir, safeProject);
  const filePath = path.join(projDir, `${safeSlug}.md`);
  const noteRev = randomUUID().replaceAll('-', '').slice(0, 16);
  const revKey = memoryNoteRevKey(safeProject, safeSlug);
  const pendingExportKey = memoryNotePendingExportKey(safeProject, safeSlug);

  // SQLite is authoritative: commit inside short transaction first (or SAVEPOINT inside caller's outer TX),
  // then atomically export Markdown strictly after commit with no pre-commit directory creation.
  const rawExec = db.__origExec || db.exec.bind(db);
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const useLocalTx = !db.isTransaction;
  const spName = useLocalTx ? '' : `sp_mem_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let startedTx = false;
  let activeSavepoint = false;
  let recordedRev = false;
  if (useLocalTx) {
    db.exec('BEGIN IMMEDIATE;');
    startedTx = true;
  } else {
    rawExec(`SAVEPOINT ${spName};`);
    activeSavepoint = true;
  }
  try {
    db.prepare(`
      INSERT INTO memory_notes (project, slug, title, tags, author, file_path, content, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project, slug) DO UPDATE SET
        title = excluded.title,
        tags = excluded.tags,
        author = excluded.author,
        file_path = excluded.file_path,
        content = excluded.content,
        updated_at = excluded.updated_at
    `).run(safeProject, safeSlug, normTitle, tagStr, normAuthor, filePath, normContent, now);
    const hasHubMeta = Boolean(
      rawPrepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hub_meta'").get(),
    );
    if (hasHubMeta) {
      const upsertMetaStmt = rawPrepare(`
        INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      const ownerDbPath = db.__collabHubCanonicalPath || canonicalFilePath(db.__collabHubPath);
      upsertMetaStmt.run(revKey, noteRev, now);
      upsertMetaStmt.run(
        pendingExportKey,
        JSON.stringify({ project: safeProject, slug: safeSlug, rev: noteRev, owner_db_path: ownerDbPath }),
        now,
      );
      recordedRev = true;
    }
    logEvent(db, { eventType: 'memory.write', actor: normAuthor, payload: { project: safeProject, slug: safeSlug, title: normTitle } });
    if (startedTx) {
      db.exec('COMMIT;');
      startedTx = false;
    } else if (activeSavepoint) {
      rawExec(`RELEASE SAVEPOINT ${spName};`);
      activeSavepoint = false;
    }
  } catch (err) {
    if (startedTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    } else if (activeSavepoint) {
      try { rawExec(`ROLLBACK TO SAVEPOINT ${spName};`); } catch {}
      try { rawExec(`RELEASE SAVEPOINT ${spName};`); } catch {}
    }
    throw err;
  }

  const exportMarkdownFile = () => {
    if (!db || db.isOpen === false || db.isTransaction) return;
    if (recordedRev) {
      flushPendingMemoryExports(db, { project: safeProject, slug: safeSlug, bestEffort: true });
      return;
    }
    let tmp = null;
    let startedExportTx = false;
    try {
      rawExec('BEGIN IMMEDIATE;');
      startedExportTx = true;
      const committed = rawPrepare(`
        SELECT title, tags, author, file_path, content, updated_at
        FROM memory_notes WHERE project = ? AND slug = ?
      `).get(safeProject, safeSlug);
      if (!committed) {
        rawExec('COMMIT;');
        startedExportTx = false;
        return;
      }
      if (
        committed.updated_at !== now
        || String(committed.title || '').trim() !== normTitle
        || String(committed.tags || '') !== tagStr
        || String(committed.author || 'coordinator') !== normAuthor
        || String(committed.file_path || '') !== filePath
        || String(committed.content || '').trim() !== normContent
      ) {
        rawExec('COMMIT;');
        startedExportTx = false;
        return;
      }
      const committedPath = String(committed.file_path || filePath);
      const committedDir = path.dirname(committedPath);
      const md = formatMemoryMarkdown({
        project: safeProject,
        slug: safeSlug,
        title: committed.title,
        tags: committed.tags,
        author: committed.author,
        updatedAt: committed.updated_at,
        content: committed.content,
      });
      fs.mkdirSync(committedDir, { recursive: true });
      try {
        const st = fs.lstatSync(committedPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error('Security rule: memory note must not be a symlink');
        }
      } catch (stErr) {
        if (stErr?.code !== 'ENOENT') throw stErr;
      }
      tmp = `${committedPath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, md, 'utf8');
      fs.renameSync(tmp, committedPath);
      tmp = null;
      rawExec('COMMIT;');
      startedExportTx = false;
    } catch (err) {
      if (startedExportTx) {
        try { rawExec('ROLLBACK;'); } catch {}
        startedExportTx = false;
      }
      if (tmp) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      }
      console.error(`[collab-hub] memory markdown export warning (${filePath}): ${err.message}`);
    } finally {
      if (startedExportTx) {
        try { rawExec('ROLLBACK;'); } catch {}
      }
    }
  };

  if (!db.isTransaction) {
    exportMarkdownFile();
  } else {
    let unsubExport = null;
    unsubExport = onDbTransactionSettled(db, () => {
      if (unsubExport) {
        try { unsubExport(); } catch {}
        unsubExport = null;
      }
      exportMarkdownFile();
    });
  }

  return { project: safeProject, slug: safeSlug, title: normTitle, tags: tagStr, author: normAuthor, file_path: filePath, updated_at: now };
}

export function listMemoryNotes(db, { project = null, limit = 30 } = {}) {
  if (db && db.isOpen !== false && !db.isTransaction && !db.__collabHubSnapshot) {
    flushPendingMemoryExports(db, { bestEffort: true });
  }
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  if (project) {
    const safeProject = sanitizeSegment(project);
    return db.prepare(`
      SELECT id, project, slug, title, tags, author, file_path, substr(content, 1, 240) AS preview, updated_at
      FROM memory_notes WHERE project = ? ORDER BY updated_at DESC LIMIT ?
    `).all(safeProject, safeLimit);
  }
  return db.prepare(`
    SELECT id, project, slug, title, tags, author, file_path, substr(content, 1, 240) AS preview, updated_at
    FROM memory_notes ORDER BY updated_at DESC LIMIT ?
  `).all(safeLimit);
}

/**
 * Hybrid search: SQLite FTS5 + SQL-side LIKE filter (supports CJK substrings without scanning full table in JS).
 */
export function searchMemoryNotes(db, { query, project = null, limit = 15 } = {}) {
  const q = String(query || '').trim();
  if (!q) return listMemoryNotes(db, { project, limit });
  if (db && db.isOpen !== false && !db.isTransaction && !db.__collabHubSnapshot) {
    flushPendingMemoryExports(db, { bestEffort: true });
  }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
  const safeProject = project ? sanitizeSegment(project) : null;

  const scores = new Map();
  const rowsById = new Map();

  // 1. FTS5 query (sanitize operators & reserved keywords so URLs/colons/hyphens never break MATCH)
  const ftsKeywords = new Set(['AND', 'OR', 'NOT', 'NEAR']);
  const ftsTokens = q
    .split(/[\s:/\\.,;!?()[\]{}"'`~*^+<>|=-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !ftsKeywords.has(t.toUpperCase()))
    .slice(0, 8);
  if (ftsTokens.length > 0) {
    const ftsExpr = ftsTokens.map((t) => `"${t.replaceAll('"', '')}"*`).join(' OR ');
    try {
      const ftsSql = safeProject
        ? `SELECT m.*, bm25(memory_notes_fts) AS rank FROM memory_notes_fts f JOIN memory_notes m ON m.id = f.rowid WHERE memory_notes_fts MATCH ? AND m.project = ? ORDER BY rank LIMIT ?`
        : `SELECT m.*, bm25(memory_notes_fts) AS rank FROM memory_notes_fts f JOIN memory_notes m ON m.id = f.rowid WHERE memory_notes_fts MATCH ? ORDER BY rank LIMIT ?`;
      const ftsRows = safeProject
        ? db.prepare(ftsSql).all(ftsExpr, safeProject, safeLimit * 2)
        : db.prepare(ftsSql).all(ftsExpr, safeLimit * 2);
      for (const r of ftsRows) {
        rowsById.set(r.id, r);
        scores.set(r.id, (scores.get(r.id) || 0) + 10 - Math.min(9, Math.abs(Number(r.rank) || 0)));
      }
    } catch {
      // fallback to SQL LIKE below
    }
  }

  // 2. SQL-side LIKE query for exact & CJK substrings (capped term length avoids LIKE pattern complexity crash)
  const terms = q.split(/\s+/).filter(Boolean).slice(0, 6).map((t) => t.slice(0, 64));
  const likeClauses = [];
  const params = [];
  if (safeProject) {
    likeClauses.push('project = ?');
    params.push(safeProject);
  }
  const termOr = [];
  for (const term of terms) {
    const pat = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    termOr.push("(title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\')");
    params.push(pat, pat, pat, pat);
  }
  if (termOr.length) likeClauses.push(`(${termOr.join(' OR ')})`);
  const where = likeClauses.length ? `WHERE ${likeClauses.join(' AND ')}` : '';
  const sqlRows = db.prepare(`SELECT * FROM memory_notes ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, safeLimit * 3);

  const lowerQ = q.toLowerCase();
  for (const row of sqlRows) {
    const hayTitle = `${row.title} ${row.slug}`.toLowerCase();
    const hayTags = (row.tags || '').toLowerCase();
    const hayContent = (row.content || '').toLowerCase();
    let score = 0;
    if (hayTitle.includes(lowerQ)) score += 20;
    if (hayTags.includes(lowerQ)) score += 12;
    if (hayContent.includes(lowerQ)) score += 8;
    for (const term of terms) {
      const lt = term.toLowerCase();
      if (hayTitle.includes(lt)) score += 6;
      if (hayTags.includes(lt)) score += 4;
      if (hayContent.includes(lt)) score += 3;
    }
    if (score > 0) {
      rowsById.set(row.id, row);
      scores.set(row.id, (scores.get(row.id) || 0) + score);
    }
  }

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, safeLimit)
    .map(([id, score]) => {
      const r = rowsById.get(id);
      return {
        id: r.id,
        project: r.project,
        slug: r.slug,
        title: r.title,
        tags: r.tags,
        author: r.author,
        file_path: r.file_path,
        content: r.content,
        updated_at: r.updated_at,
        score: Number(score.toFixed(2)),
      };
    });
}
