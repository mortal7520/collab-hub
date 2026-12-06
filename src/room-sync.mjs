import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { getDbInstanceId } from './db.mjs';
import { nowIso, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import {
  canonicalDirHash16, canonicalDirKey, canonicalRoomPath, pathExistsNoFollow,
  readExactSliceUtf8, readFdExact, safeRoomRealDir, sameCanonicalDir, withRoomFileLock, writeAtomicTemp,
} from './room-lock.mjs';

const SYNCING_ROOM_DBS = new WeakSet();
const SYNCING_ROOM_CLAIMS_DBS = new WeakSet();
let roomTxSettledRegistrar = null;
export function registerRoomTxSettledHook(fn) { roomTxSettledRegistrar = fn; }
const ROOM_LOG_ANCHOR_BYTES = 512;
const ROOM_LOG_TAG_SUFFIX_RE = / <!-- room_log_id:(?:([a-f0-9]{16}):)?(\d+) -->[ \t\r]*$/;
const ROOM_LOG_BODY_PREFIX_RE = /^- `[^`\r\n]+` \[[^\]\r\n]+\] \([^)\r\n]+\) /;
const ROOM_LOG_GEN_LINE_RE = /^<!-- room_log_gen:([a-f0-9]{16}) -->\s*$/;
const CLAIM_ORIGIN_RE = /<!--\s*claim_origin:([a-f0-9]{16}):([a-zA-Z0-9._-]+)\s*-->/;
export const ACCEPTED_SCAFFOLD_FILES = new Set(['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md']);

const hash24 = (s) => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 24);
const formatLegacyRoomLogLine = ({ created_at: createdAt, actor, kind, message }) => `- \`${createdAt}\` [${actor}] (${kind}) ${message}`;
const formatTaggedRoomLogLine = (row, dbId) => `${formatLegacyRoomLogLine(row)} <!-- room_log_id:${dbId ? `${dbId}:${Number(row.id)}` : Number(row.id)} -->`;

export function parseTaggedRoomLogLine(rawLine) {
  const trimmed = String(rawLine || '').replace(/[ \t\r]+$/, '');
  const m = trimmed.match(ROOM_LOG_TAG_SUFFIX_RE);
  if (!m) return null;
  const body = trimmed.slice(0, m.index);
  return ROOM_LOG_BODY_PREFIX_RE.test(body) ? { body, dbId: m[1] || '', id: Number(m[2]) } : null;
}

function isExactArchivedMovedRow(lineStr, movedLogRows, dbId) {
  const m = String(lineStr || '').match(/ <!-- room_log_archived:([a-f0-9]{16}):(\d+) -->[ \t\r]*$/);
  if (!m || (dbId && m[1] !== dbId)) return false;
  const tagId = Number(m[2]), body = lineStr.slice(0, m.index);
  return movedLogRows.some((r) => Number(r?.id || 0) === tagId && formatLegacyRoomLogLine(r) === body);
}

function isPotentialManagedLogSyntax(buf, movedLogRows, dbId) {
  if (!buf || buf.length === 0 || buf[0] !== 0x2d) return false;
  const s = buf.toString('utf8');
  if (s === '-' || s === '- ') return true;
  if (!s.startsWith('- `')) return false;
  const bt = s.indexOf('`', 3);
  if (bt === -1) return !s.slice(3).includes('\r');
  if (bt === 3) return false;
  const afterBt = s.slice(bt + 1);
  if (afterBt.length < 2) return ' ['.startsWith(afterBt);
  if (!afterBt.startsWith(' [')) return false;
  const br = afterBt.indexOf(']', 2);
  if (br === -1) return !afterBt.slice(2).includes('\r');
  if (br === 2) return false;
  const afterBr = afterBt.slice(br + 1);
  if (afterBr.length < 2) return ' ('.startsWith(afterBr);
  if (!afterBr.startsWith(' (')) return false;
  const pr = afterBr.indexOf(')', 2);
  if (pr === -1) return !afterBr.slice(2).includes('\r');
  if (pr === 2) return false;
  const afterPr = afterBr.slice(pr + 1);
  return afterPr.length === 0 || (afterPr.startsWith(' ') && !isExactArchivedMovedRow(s, movedLogRows, dbId));
}

export function isPotentialMovedRoomLogPrefix(tailBuf, movedLogRows, dbId, allMovedRows = movedLogRows) {
  if (!tailBuf?.length || !allMovedRows?.length || tailBuf[0] !== 0x2d) return false;
  for (const r of movedLogRows) {
    if (!Number(r?.id || 0)) continue;
    const expBuf = Buffer.from(formatTaggedRoomLogLine(r, dbId), 'utf8');
    if (tailBuf.length <= expBuf.length) {
      if (expBuf.subarray(0, tailBuf.length).equals(tailBuf)) return true;
    } else if (tailBuf.subarray(0, expBuf.length).equals(tailBuf)) {
      let wsOnly = true;
      for (let i = expBuf.length; i < tailBuf.length; i += 1) {
        if (tailBuf[i] !== 0x20 && tailBuf[i] !== 0x09 && tailBuf[i] !== 0x0d) { wsOnly = false; break; }
      }
      if (wsOnly) return true;
    }
  }
  return isPotentialManagedLogSyntax(tailBuf, allMovedRows, dbId);
}

function recordObservedOwnTag(map, rid, body) {
  let entry = map.get(rid);
  if (!entry) { entry = { bodies: new Set(), count: 0 }; map.set(rid, entry); }
  entry.bodies.add(body); entry.count += 1;
}

export function* sqlIdBatches(ids) {
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    yield { chunk, placeholders: chunk.map(() => '?').join(', ') };
  }
}

export function recordRoomCanonicalDir(prep, roomId, rawRoomDir, realDir, ts = nowIso()) {
  if (!prep || !roomId || !realDir) return false;
  try {
    const key = `room_canon_dir:${roomId}`, val = JSON.stringify({ raw: String(rawRoomDir || realDir), canon: canonicalDirKey(realDir) });
    if (prep('SELECT value FROM hub_meta WHERE key = ?').get(key)?.value !== val) {
      prep('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, val, ts);
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

export function buildSameDirRoomsIndex(prep) {
  let hasTopoTrigger = false;
  try { hasTopoTrigger = Boolean(prep("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_collab_rooms_topo_ai'").get()); } catch { /* ignore */ }
  const readTopoRev = (p) => { if (!hasTopoTrigger) return ''; try { return String(p("SELECT value FROM hub_meta WHERE key = 'room_dir_topology_rev'").get()?.value ?? '0'); } catch { return ''; } };
  const addToSet = (map, k, v) => { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(v); };

  const buildState = (p) => {
    const topologyRev = readTopoRev(p);
    let dataVersion = -1;
    if (!hasTopoTrigger) { try { const dv = p('PRAGMA data_version').get(); if (dv?.data_version !== undefined) dataVersion = Number(dv.data_version); } catch { /* ignore */ } }
    const rawDirByRoomId = new Map(), directByCanon = new Map(), deferredByCanon = new Map();
    for (const r of p('SELECT room_id, room_dir FROM collab_rooms').all()) {
      if (!r?.room_id || !r?.room_dir) continue;
      rawDirByRoomId.set(r.room_id, r.room_dir);
      const canon = canonicalDirKey(r.room_dir);
      if (canon) addToSet(directByCanon, canon, r.room_id);
    }
    for (const row of p("SELECT key, value FROM hub_meta WHERE key >= 'room_canon_dir:' AND key < 'room_canon_dir;'").all()) {
      if (!row?.key?.startsWith('room_canon_dir:') || !row.value) continue;
      const candId = row.key.slice(15), currentRawDir = rawDirByRoomId.get(candId);
      if (!candId || !currentRawDir) continue;
      const parsed = safeJsonParse(row.value, null);
      if (!parsed || typeof parsed.canon !== 'string' || !parsed.canon) continue;
      if (parsed.raw === currentRawDir) addToSet(directByCanon, parsed.canon, candId);
      else { let arr = deferredByCanon.get(parsed.canon); if (!arr) { arr = []; deferredByCanon.set(parsed.canon, arr); } arr.push({ candId, currentRawDir }); }
    }
    return { topologyRev, dataVersion, rawDirByRoomId, directByCanon, deferredByCanon, resolvedDeferredByCanon: new Map() };
  };

  let state = buildState(prep);
  const api = {
    recordCanonical: (roomId, rawRoomDir, realDir, { prep: freshPrep = null, expectSingleBump = false } = {}) => {
      if (!roomId || !realDir) return;
      state.rawDirByRoomId.set(roomId, String(rawRoomDir || realDir));
      for (const canon of new Set([canonicalDirKey(realDir), canonicalDirKey(rawRoomDir)].filter(Boolean))) addToSet(state.directByCanon, canon, roomId);
      if (hasTopoTrigger && freshPrep && expectSingleBump) {
        const nextRev = readTopoRev(freshPrep);
        if (nextRev && nextRev === String(Number(state.topologyRev || '0') + 1)) state.topologyRev = nextRev;
      }
    },
    findSameDirRoomIds: (roomId, realDir, { includeSelf = false } = {}) => {
      const targetCanon = canonicalDirKey(realDir);
      if (!targetCanon) return includeSelf && roomId ? [roomId] : [];
      const found = new Set(state.directByCanon.get(targetCanon) || []);
      if (!state.resolvedDeferredByCanon.has(targetCanon)) {
        const verifiedSet = new Set();
        for (const item of (state.deferredByCanon.get(targetCanon) || [])) {
          if (found.has(item.candId)) continue;
          try { const v = safeRoomRealDir(item.currentRawDir); if (v && canonicalDirKey(v) === targetCanon) verifiedSet.add(item.candId); } catch { /* ignore */ }
        }
        state.resolvedDeferredByCanon.set(targetCanon, verifiedSet);
      }
      for (const candId of state.resolvedDeferredByCanon.get(targetCanon)) found.add(candId);
      if (roomId) { if (includeSelf) found.add(roomId); else found.delete(roomId); }
      return [...found];
    },
    refreshIfStale: (freshPrep) => {
      if (hasTopoTrigger) { if (readTopoRev(freshPrep) === state.topologyRev) return api; state = buildState(freshPrep); return api; }
      let curDv = -1;
      try { const dv = freshPrep('PRAGMA data_version').get(); if (dv?.data_version !== undefined) curDv = Number(dv.data_version); } catch { /* ignore */ }
      if (state.dataVersion >= 0 && curDv === state.dataVersion) return api;
      state = buildState(freshPrep);
      return api;
    },
  };
  return api;
}

export function findSameDirRoomIdsNoUnrelatedStat(prep, roomId, realDir, { includeSelf = false } = {}, prebuiltIndex = null) {
  if (prebuiltIndex?.findSameDirRoomIds) return prebuiltIndex.findSameDirRoomIds(roomId, realDir, { includeSelf });
  return buildSameDirRoomsIndex(prep).findSameDirRoomIds(roomId, realDir, { includeSelf });
}

export function expireStaleClaimsTx(db, roomIdOrIds = null, now = nowIso()) {
  const roomIds = Array.isArray(roomIdOrIds) ? [...new Set(roomIdOrIds.filter(Boolean))] : (roomIdOrIds ? [roomIdOrIds] : null);
  if (Array.isArray(roomIdOrIds) && roomIds.length === 0) return 0;

  const forBatches = (fn) => {
    if (!roomIds) return fn(null, null);
    if (roomIds.length === 1) return fn([roomIds[0]], '?');
    let res = 0;
    for (const { chunk, placeholders } of sqlIdBatches(roomIds)) {
      const r = fn(chunk, placeholders);
      if (typeof r === 'number') res += r;
      else if (r === true) return true;
    }
    return res;
  };

  const applyExpiry = (prep) => {
    if (roomIds?.length === 1) {
      const changes = prep("UPDATE room_claims SET status = 'expired', updated_at = ? WHERE room_id = ? AND status = 'active' AND lease_expires_at <= ?").run(now, roomIds[0], now).changes || 0;
      if (changes > 0) prep('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(roomIds[0]);
      return changes;
    }
    const affected = [];
    forBatches((chunk, ph) => {
      const rows = chunk
        ? prep(`SELECT DISTINCT room_id FROM room_claims WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ?`).all(...chunk, now)
        : prep("SELECT DISTINCT room_id FROM room_claims WHERE status = 'active' AND lease_expires_at <= ?").all(now);
      for (const r of rows) if (r?.room_id) affected.push(r.room_id);
      return 0;
    });
    const changes = forBatches((chunk, ph) => (chunk
      ? prep(`UPDATE room_claims SET status = 'expired', updated_at = ? WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ?`).run(now, ...chunk, now).changes || 0
      : prep("UPDATE room_claims SET status = 'expired', updated_at = ? WHERE status = 'active' AND lease_expires_at <= ?").run(now, now).changes || 0));
    if (changes > 0 && affected.length > 0) {
      const markDirty = prep('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?');
      for (const rid of affected) markDirty.run(rid);
    }
    return changes;
  };

  if (db.isTransaction) return applyExpiry(db.prepare.bind(db));
  const rawPrepare = db.__origPrepare || db.prepare.bind(db), rawExec = db.__origExec || db.exec.bind(db);
  const hasExpired = Boolean(forBatches((chunk, ph) => Boolean(chunk
    ? rawPrepare(`SELECT 1 FROM room_claims WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ? LIMIT 1`).get(...chunk, now)
    : rawPrepare("SELECT 1 FROM room_claims WHERE status = 'active' AND lease_expires_at <= ? LIMIT 1").get(now))));
  if (!hasExpired) return 0;
  let startedTx = false;
  try { rawExec('BEGIN IMMEDIATE;'); startedTx = true; const c = applyExpiry(rawPrepare); rawExec('COMMIT;'); startedTx = false; return c; }
  finally { if (startedTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } } }
}

export function buildCharterMarkdown({ name, goal, roomDir, agents, createdAt }) {
  const members = agents.length ? agents : ['agy', 'codex', 'claude', 'dsh', 'muse'];
  return [
    `# CollabHub Shared Room — ${name}`, '', `- **Created**: ${createdAt}`, `- **Workspace**: \`${roomDir}\``,
    `- **Goal**: ${goal || 'Multi-agent collaborative engineering workspace'}`, '', '## Shared-Room Safety Protocol (No Silent Collisions)', '',
    '1. **Claim Before Write**: Acquire an active lease (`collab_room claim`) recorded in both SQLite and `CLAIMS.md` before editing shared files.',
    '2. **Append-Only Decisions**: Record decisions, blockers, and handoffs via `collab_room log` -> `ROOM-LOG.md`.',
    '3. **Staged Deliverables (`inbox/<agent>/`) & Worktrees**: Write isolated drafts in `inbox/<agent>/` and promote safely (`collab_room promote`), or use `collab_worktree_create` + `collab_merge_queue`.',
    '4. **Cross-Host Cockpit**: Run `collab_cockpit` in AGY/Claude/Codex Desktop, or `node <collab-hub>/bin/collab-hub.mjs tui` in Codex CLI / Claude Code / WSL DSH.',
    '', '## Participants & Ownership Zones', '', '| Agent | Role | Owned Zone / Staging Dir | Status |', '|---|---|---|---|',
    ...members.map((m) => `| \`${m}\` | TBD | \`inbox/${m}/\` or isolated worktree | Ready |`), '',
  ].join('\n');
}

export const buildAgentsPointerMarkdown = ({ name }) => [
  `# Shared Collaboration Room Rules (${name})`, '',
  '1. Read `COLLAB-ROOM.md` for goals and agent ownership zones.',
  '2. Acquire/check `CLAIMS.md` (`collab_room claim`) before editing any shared file.',
  '3. Stage drafts in `inbox/<agent>/` and promote via `collab_room promote`.',
  '4. Append completed handoffs and decisions via `collab_room log` (`ROOM-LOG.md`).', '',
].join('\n');
export const buildClaudePointerMarkdown = () => '@AGENTS.md\n\nBefore editing shared files, review `COLLAB-ROOM.md`, `CLAIMS.md`, and `ROOM-LOG.md`.\n';
export const buildRoomLogHeaderMarkdown = ({ name }) => `# Room Activity Log (Append-Only) — ${name}\n\n`;

const toWellFormedStr = (s) => (typeof s.toWellFormed === 'function' ? s.toWellFormed() : s);
export const cleanClaimNotes = (raw) => Array.from(toWellFormedStr(String(raw || '').replace(/<!--|-->/g, '').replace(/[\r\n|]+/g, ' ').trim())).slice(0, 80).join('').trim();
const cleanLegacyUtf16TrimSliceNotes = (raw) => toWellFormedStr(String(raw || '').replace(/<!--|-->/g, '').replace(/[\r\n|]+/g, ' ').trim().slice(0, 80).trim());
const cleanLegacyPreR27ClaimNotes = (raw) => toWellFormedStr(String(raw || '').replace(/[\r\n|]+/g, ' ').slice(0, 80).replace(/<!--|-->/g, '').trim());

function formatMarkdownCodeSpan(raw) {
  const escaped = String(raw || '').replaceAll('|', '\\|');
  let maxRun = 0;
  for (const m of escaped.matchAll(/`+/g)) if (m[0].length > maxRun) maxRun = m[0].length;
  const fence = '`'.repeat(maxRun + 1);
  return (escaped.startsWith('`') || escaped.endsWith('`') || (maxRun > 0 && escaped.startsWith(' ') && escaped.endsWith(' ')))
    ? `${fence} ${escaped} ${fence}` : `${fence}${escaped}${fence}`;
}

function unwrapMarkdownCodeSpan(cell) {
  const m = String(cell || '').trim().match(/^(`+)([\s\S]*?)\1$/);
  if (!m) return null;
  let inner = m[2];
  if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) inner = inner.slice(1, -1);
  return inner.replaceAll('\\|', '|');
}

export function parseClaimsTableRow(rawLine) {
  const trimmed = String(rawLine || '').trimEnd();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const cells = [];
  let cur = '', escaped = false;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) { cur += ch; escaped = false; continue; }
    if (ch === '\\') { cur += ch; escaped = true; continue; }
    if (ch === '|') { cells.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (escaped || cur !== '' || cells.length !== 5) return null;
  const pathGlob = unwrapMarkdownCodeSpan(cells[0]), ownerTag = unwrapMarkdownCodeSpan(cells[1]);
  if (pathGlob === null || ownerTag === null) return null;
  const notesCell = cells[4].trim(), originMatch = notesCell.match(CLAIM_ORIGIN_RE);
  return {
    rawLine: trimmed, pathGlob, ownerTag, expiresAt: cells[2].trim(), status: cells[3].trim().toLowerCase(),
    notesCell, cleanNotes: notesCell.replace(CLAIM_ORIGIN_RE, '').trim(),
    originDbId: originMatch ? originMatch[1] : null, originClaimId: originMatch ? originMatch[2] : null,
  };
}

export function safeClaimMatchKey(rawPath, ownerTag) {
  const unescaped = String(rawPath || '').replaceAll('\\|', '|');
  let canon = '';
  try { canon = canonicalRoomPath(unescaped); } catch { canon = unescaped.trim().toLowerCase(); }
  return `${canon}\0${String(ownerTag || '').trim()}`;
}

function formatClaimOriginTag(dbId, claimId) {
  const safeDb = String(dbId || '').trim(), safeClaim = String(claimId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  return (safeDb && safeClaim) ? `<!-- claim_origin:${safeDb}:${safeClaim} -->` : '';
}

function collectClaimLegacySignatures(pathGlob, ownerAgent, taskScope, leaseExpiresAt, notes) {
  const key = safeClaimMatchKey(pathGlob, taskScope ? `${ownerAgent} (${taskScope})` : ownerAgent);
  const exp = String(leaseExpiresAt || '').trim();
  return [...new Set([cleanClaimNotes(notes), cleanLegacyUtf16TrimSliceNotes(notes), cleanLegacyPreR27ClaimNotes(notes)])].map((n) => `${key}\0${exp}\0${n}`);
}

export function expandStoredLegacySignature(rawSig) {
  if (typeof rawSig !== 'string' || !rawSig) return [];
  const parts = rawSig.split('\0');
  if (parts.length < 4) return [rawSig];
  const [canon, ownerTag, exp, ...rest] = parts, note = rest.join('\0'), kp = `${canon}\0${ownerTag}\0${exp}\0`;
  return [...new Set([rawSig, kp + cleanClaimNotes(note), kp + cleanLegacyUtf16TrimSliceNotes(note), kp + cleanLegacyPreR27ClaimNotes(note)])];
}

export function recordSupersededLegacyClaimSigTx(db, roomId, priorRow, now = nowIso()) {
  if (!db || !roomId || !priorRow) return;
  const exp = String(priorRow.lease_expires_at || '').trim();
  const upsert = db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');
  for (const sig of collectClaimLegacySignatures(priorRow.path_glob, priorRow.owner_agent, priorRow.task_scope, exp, priorRow.notes)) {
    upsert.run(`room_claim_lsig:${roomId}:${hash24(sig)}`, JSON.stringify({ sig, exp }), now);
  }
}

function forEachStoredLegacyClaimSignature(prep, roomId, nowMs, visit) {
  const ingest = (item) => {
    if (!item || typeof item.sig !== 'string' || !item.sig) return;
    const expMs = Date.parse(String(item.exp || ''));
    if (Number.isFinite(expMs) && expMs <= nowMs) return;
    for (const s of expandStoredLegacySignature(item.sig)) visit(s, item.exp);
  };
  const arr = safeJsonParse(prep('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${roomId}`)?.value, null);
  if (Array.isArray(arr)) for (const item of arr) ingest(item);
  const prefix = `room_claim_lsig:${roomId}:`, upper = `room_claim_lsig:${roomId};`;
  for (const row of prep('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper)) {
    if (row?.key?.startsWith(prefix)) ingest(safeJsonParse(row.value, null));
  }
}

function collectActiveUntaggedSigsFromMarkdown(markdownText) {
  const sigs = new Set();
  for (const line of String(markdownText || '').split(/\r?\n/)) {
    const p = parseClaimsTableRow(line);
    if (!p || p.status !== 'active' || p.originDbId) continue;
    const key = safeClaimMatchKey(p.pathGlob, p.ownerTag);
    for (const note of new Set([p.cleanNotes, cleanClaimNotes(p.cleanNotes), cleanLegacyUtf16TrimSliceNotes(p.cleanNotes)])) {
      sigs.add(`${key}\0${p.expiresAt}\0${note}`);
    }
  }
  return sigs;
}

function pruneResolvedLegacyClaimSigsTx(rawPrepare, roomId, renderedClaimsText, now = nowIso()) {
  if (!roomId) return;
  const stillPresent = collectActiveUntaggedSigsFromMarkdown(renderedClaimsText);
  const legacyKey = `room_claim_legacy_sigs:${roomId}`, prefix = `room_claim_lsig:${roomId}:`, upper = `room_claim_lsig:${roomId};`;
  if (stillPresent.size === 0) {
    rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(legacyKey);
    rawPrepare('DELETE FROM hub_meta WHERE key >= ? AND key < ?').run(prefix, upper);
    return;
  }
  const nowMs = Date.now();
  const keepItem = (item) => Boolean(item && typeof item.sig === 'string' && item.sig && (!Number.isFinite(Date.parse(String(item.exp || ''))) || Date.parse(String(item.exp || '')) > nowMs) && expandStoredLegacySignature(item.sig).some((s) => stillPresent.has(s)));
  const legacyRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(legacyKey)?.value;
  if (typeof legacyRaw === 'string' && legacyRaw) {
    const parsed = safeJsonParse(legacyRaw, []);
    const rem = Array.isArray(parsed) ? parsed.filter(keepItem) : [];
    if (rem.length > 0) rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(legacyKey, JSON.stringify(rem), now);
    else rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(legacyKey);
  }
  const delStmt = rawPrepare('DELETE FROM hub_meta WHERE key = ?');
  for (const row of rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper)) {
    if (row?.key?.startsWith(prefix) && !keepItem(safeJsonParse(row.value, null))) delStmt.run(row.key);
  }
}

export function recordMovedDirLegacyClaimSigsTx(prep, priorRealDir, sigItems, now = nowIso()) {
  if (!prep || !priorRealDir || !Array.isArray(sigItems) || sigItems.length === 0) return;
  const dirCanon = canonicalDirKey(priorRealDir), dirHash = canonicalDirHash16(priorRealDir);
  const upsert = prep('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');
  for (const item of sigItems) {
    if (item && typeof item.sig === 'string' && item.sig) {
      upsert.run(`room_moved_dir_lsig:${dirHash}:${hash24(item.sig)}`, JSON.stringify({ dir: dirCanon, sig: item.sig, exp: String(item.exp || '') }), now);
    }
  }
}

function loadStoredDirMovedLegacyClaimSignatures(prep, realDir, ownUntaggedSignatures, nowMs = Date.now()) {
  if (!prep || !realDir) return;
  const dirCanon = canonicalDirKey(realDir), h = canonicalDirHash16(realDir), prefix = `room_moved_dir_lsig:${h}:`;
  for (const row of prep('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, `room_moved_dir_lsig:${h};`)) {
    const parsed = row?.key?.startsWith(prefix) ? safeJsonParse(row.value, null) : null;
    if (!parsed || parsed.dir !== dirCanon || typeof parsed.sig !== 'string' || !parsed.sig) continue;
    const expMs = Date.parse(String(parsed.exp || ''));
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    for (const s of expandStoredLegacySignature(parsed.sig)) ownUntaggedSignatures.add(s);
  }
}

function pruneResolvedDirMovedLegacyClaimSigsTx(rawPrepare, realDir, renderedClaimsText) {
  if (!rawPrepare || !realDir) return;
  const dirCanon = canonicalDirKey(realDir), h = canonicalDirHash16(realDir), prefix = `room_moved_dir_lsig:${h}:`;
  const rows = rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, `room_moved_dir_lsig:${h};`);
  if (rows.length === 0) return;
  const stillPresent = collectActiveUntaggedSigsFromMarkdown(renderedClaimsText), nowMs = Date.now();
  const delStmt = rawPrepare('DELETE FROM hub_meta WHERE key = ?');
  for (const row of rows) {
    if (!row?.key?.startsWith(prefix)) continue;
    const parsed = stillPresent.size > 0 ? safeJsonParse(row.value, null) : null;
    const expMs = parsed ? Date.parse(String(parsed.exp || '')) : 0;
    const keep = Boolean(parsed?.dir === dirCanon && typeof parsed.sig === 'string' && parsed.sig && (!Number.isFinite(expMs) || expMs > nowMs) && expandStoredLegacySignature(parsed.sig).some((s) => stillPresent.has(s)));
    if (!keep) delStmt.run(row.key);
  }
}

export function collectRoomLegacyClaimSigItems(prep, roomId, nowMs = Date.now()) {
  const byKey = new Map();
  const addItem = (sig, exp = '') => { if (typeof sig === 'string' && sig && !byKey.has(sig)) byKey.set(sig, { sig, exp: String(exp || '') }); };
  for (const r of prep('SELECT path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims WHERE room_id = ?').all(roomId)) {
    const exp = String(r.lease_expires_at || '').trim();
    for (const sig of collectClaimLegacySignatures(r.path_glob, r.owner_agent, r.task_scope, exp, r.notes)) addItem(sig, exp);
  }
  forEachStoredLegacyClaimSignature(prep, roomId, nowMs, addItem);
  return [...byKey.values()];
}

function extractPreservedForeignActiveClaimRows(existingClaimsText, myDbId, ownUntaggedSignatures, nowMs = Date.now()) {
  if (!existingClaimsText) return [];
  const preserved = [], seen = new Set();
  for (const rawLine of String(existingClaimsText).split(/\r?\n/)) {
    const p = parseClaimsTableRow(rawLine);
    if (!p || p.status !== 'active') continue;
    const expMs = Date.parse(p.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    if (p.originDbId !== null) {
      if (myDbId && p.originDbId === myDbId) continue;
    } else if (ownUntaggedSignatures.has(`${safeClaimMatchKey(p.pathGlob, p.ownerTag)}\0${p.expiresAt}\0${cleanClaimNotes(p.cleanNotes)}`)) continue;
    if (!seen.has(p.rawLine)) { seen.add(p.rawLine); preserved.push(p.rawLine); }
  }
  return preserved;
}

function findSameDirSiblingRoomIdsForClaims(prep, roomId, realDir, existingClaimsText = '', effectiveDbId = '', prebuiltIndex = null) {
  if (!realDir) return [];
  const siblingIds = new Set(findSameDirRoomIdsNoUnrelatedStat(prep, roomId, realDir, { includeSelf: false }, prebuiltIndex));
  if (existingClaimsText && effectiveDbId) {
    const observed = new Set();
    for (const line of String(existingClaimsText).split(/\r?\n/)) {
      const p = parseClaimsTableRow(line);
      if (p && p.originDbId === effectiveDbId && p.originClaimId) observed.add(p.originClaimId);
    }
    if (observed.size > 0) {
      for (const { chunk, placeholders } of sqlIdBatches([...observed])) {
        for (const r of prep(`SELECT DISTINCT cr.room_id, cr.room_dir FROM room_claims rc JOIN collab_rooms cr ON cr.room_id = rc.room_id WHERE rc.claim_id IN (${placeholders}) AND cr.room_id != ?`).all(...chunk, roomId)) {
          if (!r?.room_id || siblingIds.has(r.room_id) || !r.room_dir) continue;
          if (sameCanonicalDir(r.room_dir, realDir)) { siblingIds.add(r.room_id); continue; }
          try { const rReal = safeRoomRealDir(r.room_dir); if (rReal && sameCanonicalDir(rReal, realDir)) siblingIds.add(r.room_id); } catch { /* ignore */ }
        }
      }
    }
  }
  return [...siblingIds];
}

export function renderClaimsMarkdown(db, room, prepareFn = null, { existingClaimsText = '', dbId = '', realDir = '', sameDirIndex = null } = {}) {
  const prep = prepareFn || db.prepare.bind(db);
  const effectiveDbId = dbId || (db && !db.isTransaction ? getDbInstanceId(db) : '');
  let effectiveRealDir = realDir;
  if (!effectiveRealDir && room?.room_dir) { try { effectiveRealDir = safeRoomRealDir(room.room_dir) || room.room_dir; } catch { effectiveRealDir = room.room_dir; } }
  const siblingRoomIds = effectiveRealDir ? findSameDirSiblingRoomIdsForClaims(prep, room.room_id, effectiveRealDir, existingClaimsText, effectiveDbId, sameDirIndex) : [];
  const activeClaims = prep("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active' ORDER BY updated_at DESC, claim_id ASC").all(room.room_id);
  const siblingActiveClaims = [];
  if (siblingRoomIds.length > 0) {
    const now = nowIso();
    for (const { chunk, placeholders } of sqlIdBatches(siblingRoomIds)) {
      siblingActiveClaims.push(...prep(`SELECT * FROM room_claims WHERE room_id IN (${placeholders}) AND status = 'active' AND lease_expires_at > ? ORDER BY updated_at DESC, claim_id ASC`).all(...chunk, now));
    }
  }
  const mergedActiveClaims = [...activeClaims, ...siblingActiveClaims].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(a.claim_id || '').localeCompare(String(b.claim_id || '')));
  const allDirRoomIds = [room.room_id, ...siblingRoomIds];
  let inactiveClaims = [];
  if (allDirRoomIds.length === 1) {
    inactiveClaims = prep("SELECT * FROM room_claims WHERE room_id = ? AND status != 'active' ORDER BY CASE status WHEN 'expired' THEN 0 ELSE 1 END, updated_at DESC, claim_id ASC LIMIT 60").all(room.room_id);
  } else {
    for (const { chunk, placeholders } of sqlIdBatches(allDirRoomIds)) {
      inactiveClaims.push(...prep(`SELECT * FROM room_claims WHERE room_id IN (${placeholders}) AND status != 'active' ORDER BY CASE status WHEN 'expired' THEN 0 ELSE 1 END, updated_at DESC, claim_id ASC LIMIT 60`).all(...chunk));
    }
    inactiveClaims = inactiveClaims.sort((a, b) => ((a.status === 'expired' ? 0 : 1) - (b.status === 'expired' ? 0 : 1)) || String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || String(a.claim_id || '').localeCompare(String(b.claim_id || ''))).slice(0, 60);
  }

  let preservedForeignRows = [];
  if (existingClaimsText) {
    const ownUntagged = new Set(), nowMs = Date.now();
    for (const { chunk, placeholders } of sqlIdBatches(allDirRoomIds)) {
      for (const r of prep(`SELECT path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims WHERE room_id IN (${placeholders})`).all(...chunk)) {
        for (const sig of collectClaimLegacySignatures(r.path_glob, r.owner_agent, r.task_scope, r.lease_expires_at, r.notes)) ownUntagged.add(sig);
      }
    }
    for (const rid of allDirRoomIds) forEachStoredLegacyClaimSignature(prep, rid, nowMs, (sig) => ownUntagged.add(sig));
    if (effectiveRealDir) loadStoredDirMovedLegacyClaimSignatures(prep, effectiveRealDir, ownUntagged, nowMs);
    preservedForeignRows = extractPreservedForeignActiveClaimRows(existingClaimsText, effectiveDbId, ownUntagged);
  }

  const formatClaimRow = (c) => {
    const ownerTag = c.task_scope ? `${c.owner_agent} (${c.task_scope})` : c.owner_agent;
    const cn = cleanClaimNotes(c.notes), tag = formatClaimOriginTag(effectiveDbId, c.claim_id);
    return `| ${formatMarkdownCodeSpan(c.path_glob)} | ${formatMarkdownCodeSpan(ownerTag)} | ${c.lease_expires_at} | ${c.status} | ${cn ? (tag ? `${cn} ${tag}` : cn) : tag} |`;
  };
  const combinedRows = [...new Set([...mergedActiveClaims.map(formatClaimRow), ...preservedForeignRows, ...inactiveClaims.map(formatClaimRow)])];
  const rows = combinedRows.length > 0 ? combinedRows : ['| `ROOM-LOG.md` | `collab-hub` | — | append-only | No active exclusive path claims |'];
  return [
    `# Active File & Zone Claims — ${room.name}`, '', '> Synced automatically from CollabHub SQLite `room_claims`. Expired leases are reclaimed automatically.', '',
    '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |', '|---|---|---|---|---|', ...rows, '',
  ].join('\n');
}

function readSavedRoomLogCheckpoint(rawPrepare, roomId, verifiedScan) {
  const raw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get((verifiedScan ? 'room_log_verified_scan:' : 'room_log_anchor:') + roomId)?.value;
  if (typeof raw !== 'string' || !raw) return null;
  const malformed = verifiedScan ? null : { malformed: true };
  const parsed = safeJsonParse(raw, null);
  if (!parsed || typeof parsed !== 'object') return malformed;
  const size = Number(parsed.size), tailOffset = Number(parsed.tailOffset), tailLen = Number(parsed.tailLen), { tailSha256 } = parsed;
  if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(tailOffset) || tailOffset < 0 || tailOffset > size
    || !Number.isSafeInteger(tailLen) || tailLen <= 0 || tailLen > ROOM_LOG_ANCHOR_BYTES || tailOffset + tailLen > size
    || typeof tailSha256 !== 'string' || tailSha256.length !== 64) return malformed;
  if (verifiedScan) {
    const anchorSize = Number(parsed.anchorSize), { fileGen, anchorTailSha256 } = parsed;
    if (typeof fileGen !== 'string' || !Number.isSafeInteger(anchorSize) || anchorSize <= 0 || typeof anchorTailSha256 !== 'string' || anchorTailSha256.length !== 64) return null;
    return { size, fileGen, anchorSize, anchorTailSha256, tailOffset, tailLen, tailSha256 };
  }
  const headLen = Number(parsed.headLen), { headSha256 } = parsed;
  if (!Number.isSafeInteger(headLen) || headLen <= 0 || headLen > ROOM_LOG_ANCHOR_BYTES || headLen > size || typeof headSha256 !== 'string' || headSha256.length !== 64) return malformed;
  return { malformed: false, size, headLen, headSha256, tailOffset, tailLen, tailSha256 };
}

function computeRoomLogAnchorFromFile(logPath, limitSize = null) {
  if (!pathExistsNoFollow(logPath)) return null;
  const st = fs.lstatSync(logPath);
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const fd = fs.openSync(logPath, 'r');
  try {
    const actualSize = Number(fs.fstatSync(fd).size || 0);
    const fileSize = limitSize != null ? Math.min(actualSize, Number(limitSize)) : actualSize;
    if (!Number.isFinite(fileSize) || fileSize <= 0) return null;
    const headLen = Math.min(fileSize, ROOM_LOG_ANCHOR_BYTES), headBuf = readFdExact(fd, 0, headLen);
    if (headBuf.length !== headLen) return null;
    const tailOffset = Math.max(0, fileSize - ROOM_LOG_ANCHOR_BYTES), tailLen = fileSize - tailOffset;
    const tailBuf = (tailOffset === 0 && tailLen === headLen) ? headBuf : readFdExact(fd, tailOffset, tailLen);
    if (tailBuf.length !== tailLen) return null;
    return { size: fileSize, headLen, headSha256: sha256Hex(headBuf), tailOffset, tailLen, tailSha256: sha256Hex(tailBuf) };
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function computeUpdatedAnchorInMemory({ logPath, prevHeadBuf, prevTailBuf, prevSize, appendedChunks }) {
  const appendedBuf = appendedChunks.length > 0 ? Buffer.concat(appendedChunks) : Buffer.alloc(0);
  const finalSize = prevSize + appendedBuf.length;
  if (finalSize <= 0) return null;
  const need = Math.min(finalSize, ROOM_LOG_ANCHOR_BYTES);
  let headBuf = null, tailBuf = null;
  if (prevHeadBuf && prevHeadBuf.length >= need) headBuf = prevHeadBuf.subarray(0, need);
  else if (prevSize < ROOM_LOG_ANCHOR_BYTES && prevHeadBuf && prevHeadBuf.length === prevSize) {
    const comb = appendedBuf.length > 0 ? Buffer.concat([prevHeadBuf, appendedBuf]) : prevHeadBuf;
    if (comb.length >= need) headBuf = comb.subarray(0, need);
  }
  if (prevTailBuf && prevTailBuf.length + appendedBuf.length >= need) {
    const comb = appendedBuf.length > 0 ? Buffer.concat([prevTailBuf, appendedBuf]) : prevTailBuf;
    tailBuf = comb.subarray(comb.length - need);
  }
  if (!headBuf || !tailBuf) return computeRoomLogAnchorFromFile(logPath);
  return { size: finalSize, headLen: headBuf.length, headSha256: sha256Hex(headBuf), tailOffset: finalSize - tailBuf.length, tailLen: tailBuf.length, tailSha256: sha256Hex(tailBuf) };
}

function inspectRoomLogHeaderAndAnchor(rawPrepare, roomId, logPath, { includeVerifiedScan = false } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(logPath, 'r');
    const currentSize = Number(fs.fstatSync(fd).size || 0);
    const headBuf = readFdExact(fd, 0, Math.min(currentSize, ROOM_LOG_ANCHOR_BYTES));
    let fileGen = '';
    if (headBuf.length > 0) {
      for (const line of headBuf.toString('utf8').split(/\r?\n/)) {
        const m = line.trimEnd().match(ROOM_LOG_GEN_LINE_RE);
        if (m) { fileGen = m[1]; break; }
      }
    }
    const savedAnchor = roomId ? readSavedRoomLogCheckpoint(rawPrepare, roomId, false) : null;
    let anchorMatches = true;
    if (savedAnchor) {
      if (savedAnchor.malformed || currentSize < savedAnchor.size || headBuf.length < savedAnchor.headLen || sha256Hex(headBuf.subarray(0, savedAnchor.headLen)) !== savedAnchor.headSha256) {
        anchorMatches = false;
      } else {
        const end = savedAnchor.tailOffset + savedAnchor.tailLen;
        const slice = end <= headBuf.length ? headBuf.subarray(savedAnchor.tailOffset, end) : readFdExact(fd, savedAnchor.tailOffset, savedAnchor.tailLen);
        if (!slice || slice.length !== savedAnchor.tailLen || sha256Hex(slice) !== savedAnchor.tailSha256) anchorMatches = false;
      }
    }
    let verifiedScanSize = 0;
    if (includeVerifiedScan && roomId && anchorMatches && savedAnchor && !savedAnchor.malformed) {
      const savedScan = readSavedRoomLogCheckpoint(rawPrepare, roomId, true);
      if (savedScan && savedScan.fileGen === fileGen && savedScan.anchorSize === savedAnchor.size && savedScan.anchorTailSha256 === savedAnchor.tailSha256 && currentSize >= savedScan.size) {
        const scanEnd = savedScan.tailOffset + savedScan.tailLen;
        const slice = scanEnd <= headBuf.length ? headBuf.subarray(savedScan.tailOffset, scanEnd) : readFdExact(fd, savedScan.tailOffset, savedScan.tailLen);
        if (slice && slice.length === savedScan.tailLen && sha256Hex(slice) === savedScan.tailSha256) verifiedScanSize = savedScan.size;
      }
    }
    return { currentSize, fileGen, headBuf, savedAnchor, anchorMatches, verifiedScanSize };
  } catch (err) {
    if (err?.code === 'ENOENT') return { currentSize: 0, fileGen: '', headBuf: Buffer.alloc(0), savedAnchor: null, anchorMatches: true, verifiedScanSize: 0 };
    throw err;
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function initRoomLogTailState(roomDir, myDbId, { exactBatchBytes = 0, lastSyncedSize = 0, checkHeadSystemInit = false } = {}) {
  const realDir = safeRoomRealDir(roomDir);
  if (!realDir) return { ok: false, reason: 'missing_dir', error: null };
  const logPath = path.join(realDir, 'ROOM-LOG.md');
  if (fs.existsSync(logPath) && fs.lstatSync(logPath).isSymbolicLink()) return { ok: false, reason: 'symlink', error: null };
  const presentById = new Map(), observedOwnTags = new Map(), grownOwnTags = new Map();
  let needsLeadingNewline = false, hasUntaggedSystemInit = false, fileSize = 0, tailStartOffset = 0, rawTailBuf = Buffer.alloc(0);
  if (fs.existsSync(logPath)) {
    const fd = fs.openSync(logPath, 'r');
    try {
      const size = Number(fs.fstatSync(fd).size || 0);
      fileSize = size;
      if (size > 0) {
        const steadyTailMin = Math.max(2048, Math.max(0, Number(exactBatchBytes) || 0) + 1024);
        const minTailBytes = Math.max(4096, Math.max(0, Number(exactBatchBytes) || 0) + 2048);
        let readFrom = 0, checkPrevNewline = false;
        if (lastSyncedSize > 0 && size > lastSyncedSize) {
          const targetStart = Math.max(0, Math.min(Number(lastSyncedSize), size - minTailBytes));
          readFrom = targetStart > 0 ? targetStart - 1 : 0;
          checkPrevNewline = targetStart > 0;
        } else if (lastSyncedSize > 0 && size === lastSyncedSize) {
          readFrom = size - Math.min(size, steadyTailMin);
        }
        const { text: rawSlice, rawBuf, firstByte, lastByte, bytesRead } = readExactSliceUtf8(fd, readFrom, size - readFrom);
        rawTailBuf = rawBuf; tailStartOffset = readFrom;
        if (bytesRead > 0) {
          needsLeadingNewline = lastByte !== 0x0a;
          let text = rawSlice;
          if (readFrom > 0) {
            if (checkPrevNewline && firstByte === 0x0a) text = rawSlice.slice(1);
            else { const nl = rawSlice.indexOf('\n'); text = nl >= 0 ? rawSlice.slice(nl + 1) : ''; }
          }
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.replace(/[ \t\r]+$/, '');
            if (!trimmed) continue;
            const parsed = parseTaggedRoomLogLine(trimmed);
            if (!parsed) {
              if (checkHeadSystemInit && /^- `[^`]+` \[collab-hub\] \(init\) \*\*Room Initialized\*\*:/.test(trimmed)) hasUntaggedSystemInit = true;
              continue;
            }
            if (!myDbId || !parsed.dbId || parsed.dbId !== myDbId) continue;
            let bodies = presentById.get(parsed.id);
            if (!bodies) { bodies = new Set(); presentById.set(parsed.id, bodies); }
            bodies.add(parsed.body);
            recordObservedOwnTag(observedOwnTags, parsed.id, parsed.body);
          }
          if (lastSyncedSize > 0 && size > lastSyncedSize) {
            const grownStart = Math.max(0, Number(lastSyncedSize) - 1), relStart = grownStart - readFrom;
            if (relStart >= 0 && relStart < rawBuf.length) {
              let grownSlice = rawBuf.subarray(relStart);
              if (grownStart > 0) {
                if (grownSlice[0] === 0x0a) grownSlice = grownSlice.subarray(1);
                else { const nl = grownSlice.indexOf(0x0a); grownSlice = nl >= 0 ? grownSlice.subarray(nl + 1) : Buffer.alloc(0); }
              }
              if (grownSlice.length > 0) {
                for (const line of grownSlice.toString('utf8').split(/\r?\n/)) {
                  const parsed = parseTaggedRoomLogLine(line);
                  if (parsed && myDbId && parsed.dbId === myDbId) recordObservedOwnTag(grownOwnTags, parsed.id, parsed.body);
                }
              }
            }
          }
        }
        if (checkHeadSystemInit && !hasUntaggedSystemInit && readFrom > 0 && /^- `[^`]+` \[collab-hub\] \(init\) \*\*Room Initialized\*\*:/m.test(readExactSliceUtf8(fd, 0, Math.min(size, 1024)).text)) {
          hasUntaggedSystemInit = true;
        }
      }
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return { ok: true, logPath, presentById, observedOwnTags, grownOwnTags, needsLeadingNewline, hasUntaggedSystemInit, fileSize, tailStartOffset, rawTailBuf };
}

function resolveSameDirRoomIdSet(rawPrepare, roomId, realDir, candidateRoomIds) {
  const allowed = new Set();
  if (roomId) allowed.add(roomId);
  if (!realDir || !candidateRoomIds) return allowed;
  const toCheck = [...candidateRoomIds].filter((id) => id && id !== roomId);
  for (const { chunk, placeholders } of sqlIdBatches(toCheck)) {
    for (const r of rawPrepare(`SELECT room_id, room_dir FROM collab_rooms WHERE room_id IN (${placeholders})`).all(...chunk)) {
      if (!r?.room_id || !r.room_dir) continue;
      if (sameCanonicalDir(r.room_dir, realDir)) { allowed.add(r.room_id); continue; }
      try { const rDir = safeRoomRealDir(r.room_dir); if (rDir && sameCanonicalDir(rDir, realDir)) allowed.add(r.room_id); } catch { /* ignore */ }
    }
  }
  return allowed;
}

function hasConflictingObservedOwnTags(rawPrepare, roomId, realDir, observedById, { disallowOwnSynced = false } = {}) {
  if (!observedById?.size) return false;
  const dbRowsById = new Map(), otherRoomIds = new Set();
  for (const { chunk, placeholders } of sqlIdBatches([...observedById.keys()])) {
    for (const r of rawPrepare(`SELECT id, room_id, created_at, actor, kind, message, file_synced FROM room_log WHERE id IN (${placeholders})`).all(...chunk)) {
      dbRowsById.set(Number(r.id), r);
      if (r.room_id && r.room_id !== roomId) otherRoomIds.add(r.room_id);
    }
  }
  const allowedRoomIds = resolveSameDirRoomIdSet(rawPrepare, roomId, realDir, otherRoomIds);
  for (const [rid, entry] of observedById.entries()) {
    const dbRow = dbRowsById.get(rid);
    if (!dbRow || !allowedRoomIds.has(dbRow.room_id) || !entry || entry.count !== 1 || entry.bodies.size !== 1) return true;
    if (disallowOwnSynced && dbRow.room_id === roomId && Number(dbRow.file_synced) === 1) return true;
    if (!entry.bodies.has(formatLegacyRoomLogLine(dbRow))) return true;
  }
  return false;
}

function grownSuffixHasConflictingOwnTag(rawPrepare, roomId, realDir, myDbId, logPath, scanStartSize, currentSize) {
  if (!myDbId || scanStartSize <= 0 || currentSize <= scanStartSize) return { conflict: false, verifiedEnd: 0, tailOffset: 0, tailLen: 0, tailSha256: '' };
  const ownTagMarker = `<!-- room_log_id:${myDbId}:`, startOffset = Math.max(0, scanStartSize - 1);
  const observedInSuffix = new Map(), buf = Buffer.allocUnsafe(65536), decoder = new StringDecoder('utf8');
  let fd = null, pos = startOffset, skippedFirst = startOffset === 0, lineCarry = '', lastCompleteLineEnd = 0, unterminated = false;
  let tailOffset = 0, tailLen = 0, tailSha256 = '';
  const inspectLine = (rawLine) => {
    const trimmed = rawLine.replace(/[ \t\r]+$/, '');
    if (!trimmed.includes(ownTagMarker)) return;
    const parsed = parseTaggedRoomLogLine(trimmed);
    if (parsed && parsed.dbId === myDbId) recordObservedOwnTag(observedInSuffix, parsed.id, parsed.body);
  };
  try {
    fd = fs.openSync(logPath, 'r');
    while (pos < currentSize) {
      const chunkStart = pos, n = fs.readSync(fd, buf, 0, Math.min(65536, currentSize - pos), pos);
      if (!n || n <= 0) break;
      pos += n;
      let slice = buf.subarray(0, n), sliceOffset = chunkStart;
      if (!skippedFirst) {
        if (chunkStart === startOffset && slice[0] === 0x0a) { slice = slice.subarray(1); sliceOffset += 1; skippedFirst = true; }
        else if (startOffset > 0 && chunkStart === startOffset) { unterminated = true; break; }
        else { const nl = slice.indexOf(0x0a); if (nl < 0) continue; slice = slice.subarray(nl + 1); sliceOffset += nl + 1; skippedFirst = true; }
      }
      if (slice.length === 0) continue;
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl >= 0) lastCompleteLineEnd = sliceOffset + lastNl + 1;
      const lines = (lineCarry + decoder.write(slice)).split('\n');
      lineCarry = lines.pop() ?? '';
      for (const line of lines) inspectLine(line);
    }
    if (unterminated) return { conflict: true, verifiedEnd: 0, tailOffset: 0, tailLen: 0, tailSha256: '' };
    const verifiedEnd = lastCompleteLineEnd > scanStartSize ? lastCompleteLineEnd : 0;
    if (verifiedEnd > 0) {
      tailOffset = Math.max(0, verifiedEnd - ROOM_LOG_ANCHOR_BYTES); tailLen = verifiedEnd - tailOffset;
      const tailBuf = tailLen > 0 ? readFdExact(fd, tailOffset, tailLen) : Buffer.alloc(0);
      if (tailBuf.length === tailLen && tailLen > 0) tailSha256 = sha256Hex(tailBuf);
      else { tailOffset = 0; tailLen = 0; }
    }
    const conflict = observedInSuffix.size > 0 && hasConflictingObservedOwnTags(rawPrepare, roomId, realDir, observedInSuffix, { disallowOwnSynced: true });
    return { conflict, verifiedEnd: tailSha256 ? verifiedEnd : 0, tailOffset, tailLen, tailSha256 };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
}

function reconcileRoomLogFileAtomicallyLocked(rawPrepare, room, realDir, myDbId, { allowHeaderlessAdopt = false } = {}) {
  const logPath = path.join(realDir, 'ROOM-LOG.md');
  if (pathExistsNoFollow(logPath) && fs.lstatSync(logPath).isSymbolicLink()) return { ok: false, reason: 'symlink' };
  const allRows = rawPrepare('SELECT id, room_id, actor, kind, message, created_at, file_synced, is_system_init FROM room_log WHERE room_id = ? ORDER BY id ASC').all(room.room_id);
  let origLines = [], terminatedPrefixBuf = Buffer.alloc(0), unterminatedTailBuf = Buffer.alloc(0);
  if (pathExistsNoFollow(logPath)) {
    const lst = fs.lstatSync(logPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, reason: lst.isSymbolicLink() ? 'symlink' : 'not_file' };
    const rawBuf = fs.readFileSync(logPath);
    if (rawBuf.length > 0) {
      const lastNl = rawBuf.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        terminatedPrefixBuf = rawBuf.subarray(0, lastNl + 1);
        if (lastNl < rawBuf.length - 1) unterminatedTailBuf = rawBuf.subarray(lastNl + 1);
        const prefixText = terminatedPrefixBuf.toString('utf8');
        if (prefixText.length > 0) origLines = prefixText.replace(/\r?\n$/, '').split(/\r?\n/);
      } else unterminatedTailBuf = rawBuf;
    }
  }

  const rowById = new Map(), rowExpectedBody = new Map();
  for (const r of allRows) { const nid = Number(r.id); rowById.set(nid, r); rowExpectedBody.set(nid, formatLegacyRoomLogLine(r)); }

  const candidateSiblingIds = new Set();
  if (myDbId) {
    for (const rawLine of origLines) {
      const m = parseTaggedRoomLogLine(rawLine);
      if (m && m.dbId === myDbId && !rowById.has(m.id)) candidateSiblingIds.add(m.id);
    }
  }
  const siblingRowExpectedBody = new Map();
  if (candidateSiblingIds.size > 0) {
    const fetched = [], candRoomIds = new Set();
    for (const { chunk, placeholders } of sqlIdBatches([...candidateSiblingIds])) {
      for (const sr of rawPrepare(`SELECT id, room_id, created_at, actor, kind, message FROM room_log WHERE id IN (${placeholders})`).all(...chunk)) {
        fetched.push(sr);
        if (sr.room_id && sr.room_id !== room.room_id) candRoomIds.add(sr.room_id);
      }
    }
    const allowedSibs = resolveSameDirRoomIdSet(rawPrepare, room.room_id, realDir, candRoomIds);
    for (const sr of fetched) if (allowedSibs.has(sr.room_id)) siblingRowExpectedBody.set(Number(sr.id), formatLegacyRoomLogLine(sr));
  }

  const seenSiblingIds = new Set(), matchedRowIds = new Set(), preservedInitLineByRowId = new Map(), docTokens = [];
  const existingLine0Gen = origLines.length > 0 ? (origLines[0].trimEnd().match(ROOM_LOG_GEN_LINE_RE)?.[1] || '') : '';
  let genLineCount = 0, coalescedDuplicates = 0, hasUntaggedNonInitMatch = false, hasConflictingOwnTag = false, maxMatchedRowId = -1, hasOutOfOrderRow = false;

  for (const rawLine of origLines) {
    const trimmed = rawLine.replace(/[ \t\r]+$/, '');
    if (ROOM_LOG_GEN_LINE_RE.test(trimmed)) { genLineCount += 1; continue; }
    const tagMatch = parseTaggedRoomLogLine(trimmed);
    if (tagMatch) {
      const { body, dbId: parsedDbId, id: pid } = tagMatch, targetRow = rowById.get(pid);
      if (targetRow && rowExpectedBody.get(pid) === body && ((myDbId && parsedDbId === myDbId) || !parsedDbId)) {
        if (!matchedRowIds.has(pid)) {
          if (pid < maxMatchedRowId) hasOutOfOrderRow = true; else maxMatchedRowId = pid;
          matchedRowIds.add(pid); docTokens.push({ kind: 'own_slot' });
          if (!parsedDbId && Number(targetRow.is_system_init) !== 1) hasUntaggedNonInitMatch = true;
        } else coalescedDuplicates += 1;
        continue;
      }
      if (myDbId && parsedDbId === myDbId) {
        if (siblingRowExpectedBody.get(pid) === body) {
          if (!seenSiblingIds.has(pid)) { seenSiblingIds.add(pid); docTokens.push({ kind: 'foreign', line: rawLine }); }
          else coalescedDuplicates += 1;
          continue;
        }
        hasConflictingOwnTag = true;
        docTokens.push({ kind: 'foreign', line: `${body} <!-- room_log_archived:${parsedDbId}:${pid} -->` });
        continue;
      }
      docTokens.push({ kind: 'foreign', line: rawLine });
      continue;
    }
    if (trimmed.startsWith('- ')) {
      let matched = null;
      for (const r of allRows) {
        const nid = Number(r.id);
        if (matchedRowIds.has(nid)) continue;
        const isInit = Number(r.is_system_init) === 1 && r.actor === 'collab-hub' && trimmed.startsWith(`- \`${r.created_at}\` [collab-hub] (init) `);
        if (trimmed === rowExpectedBody.get(nid) || isInit) {
          matched = r;
          if (isInit && !trimmed.includes('<!-- room_log_id:')) preservedInitLineByRowId.set(nid, trimmed);
          else hasUntaggedNonInitMatch = true;
          break;
        }
      }
      if (matched) {
        const mid = Number(matched.id);
        if (mid < maxMatchedRowId) hasOutOfOrderRow = true; else maxMatchedRowId = mid;
        matchedRowIds.add(mid); docTokens.push({ kind: 'own_slot' });
        continue;
      }
      const isDup = allRows.some((r) => {
        const nid = Number(r.id);
        return matchedRowIds.has(nid) && (trimmed === rowExpectedBody.get(nid) || (Number(r.is_system_init) === 1 && r.actor === 'collab-hub' && trimmed.startsWith(`- \`${r.created_at}\` [collab-hub] (init) `)));
      });
      if (isDup) { coalescedDuplicates += 1; continue; }
    }
    docTokens.push({ kind: 'foreign', line: rawLine });
  }

  if (!pathExistsNoFollow(logPath) && docTokens.length === 0) {
    for (const hLine of buildRoomLogHeaderMarkdown({ name: room.name || room.room_id }).replace(/\r?\n$/, '').split(/\r?\n/)) docTokens.push({ kind: 'foreign', line: hLine });
  }
  const canAdoptWithoutRewrite = Boolean(((existingLine0Gen && genLineCount === 1) || (allowHeaderlessAdopt && genLineCount === 0))
    && pathExistsNoFollow(logPath) && matchedRowIds.size === allRows.length && coalescedDuplicates === 0
    && !hasUntaggedNonInitMatch && !hasConflictingOwnTag && !hasOutOfOrderRow);

  const outLines = [];
  if (!canAdoptWithoutRewrite) {
    const fmt = (r) => preservedInitLineByRowId.get(Number(r.id)) || formatTaggedRoomLogLine(r, myDbId);
    const matchedSorted = allRows.filter((r) => matchedRowIds.has(Number(r.id)));
    const beforeSlot = new Map(), tailMissing = [];
    let nextSlot = 0;
    for (const r of allRows) {
      if (matchedRowIds.has(Number(r.id))) nextSlot += 1;
      else if (nextSlot < matchedSorted.length) { let b = beforeSlot.get(nextSlot); if (!b) { b = []; beforeSlot.set(nextSlot, b); } b.push(r); }
      else tailMissing.push(r);
    }
    let curSlot = 0;
    for (const tok of docTokens) {
      if (tok.kind === 'foreign') { outLines.push(tok.line); continue; }
      for (const mr of (beforeSlot.get(curSlot) || [])) outLines.push(fmt(mr));
      outLines.push(fmt(matchedSorted[curSlot++]));
    }
    for (const tr of tailMissing) outLines.push(fmt(tr));
  }

  let persistedGen = '', effectiveBaselineSize = terminatedPrefixBuf.length;
  if (canAdoptWithoutRewrite) persistedGen = existingLine0Gen;
  else if (outLines.length > 0 || fs.existsSync(logPath)) {
    if (outLines.length > 0) { persistedGen = randomUUID().replaceAll('-', '').slice(0, 16); outLines.unshift(`<!-- room_log_gen:${persistedGen} -->`); }
    const prefixBuf = outLines.length > 0 ? Buffer.from(`${outLines.join('\n')}\n`, 'utf8') : Buffer.alloc(0);
    effectiveBaselineSize = prefixBuf.length;
    writeAtomicTemp(realDir, logPath, '.ROOM-LOG.md', unterminatedTailBuf.length > 0 ? Buffer.concat([prefixBuf, unterminatedTailBuf]) : prefixBuf);
  }

  const actualDiskSize = fs.existsSync(logPath) ? Number(fs.statSync(logPath).size || 0) : 0;
  effectiveBaselineSize = Math.min(actualDiskSize, effectiveBaselineSize);
  const finalGen = persistedGen || (effectiveBaselineSize > 0 ? inspectRoomLogHeaderAndAnchor(rawPrepare, null, logPath).fileGen : '');
  const finalAnchor = effectiveBaselineSize > 0 ? computeRoomLogAnchorFromFile(logPath, effectiveBaselineSize) : null;
  if (allRows.length > 0) rawPrepare('UPDATE room_log SET file_synced = 1 WHERE room_id = ? AND id <= ?').run(room.room_id, Number(allRows[allRows.length - 1].id));
  rawPrepare('UPDATE collab_rooms SET room_log_reconcile_needed = 0, room_log_last_size = ? WHERE room_id = ?').run(effectiveBaselineSize, room.room_id);
  const ts = nowIso();
  rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(`room_log_gen:${room.room_id}`, finalGen, ts);
  if (finalAnchor) rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(`room_log_anchor:${room.room_id}`, JSON.stringify(finalAnchor), ts);
  else rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${room.room_id}`);
  rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_verified_scan:${room.room_id}`);
  return { ok: true, syncedCount: allRows.length };
}

function evaluateRoomLogSyncState(rawPrepare, roomRow, targetDir, myDbId = '') {
  const logPath = path.join(targetDir, 'ROOM-LOG.md');
  if (!pathExistsNoFollow(logPath)) return { needsReconcile: true, needsScan: false, scanFromSize: 0, currentSize: 0, fileGen: '', savedAnchor: null };
  const st = fs.lstatSync(logPath);
  if (st.isSymbolicLink() || !st.isFile()) return { needsReconcile: true, needsScan: false, scanFromSize: 0, currentSize: 0, fileGen: '', savedAnchor: null };
  const insp = inspectRoomLogHeaderAndAnchor(rawPrepare, roomRow.room_id, logPath, { includeVerifiedScan: Boolean(myDbId) });
  const dbGenRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_gen:${roomRow.room_id}`)?.value;
  const dbLastGen = typeof dbGenRaw === 'string' ? dbGenRaw : '', dbLastSize = Number(roomRow.room_log_last_size || 0);
  const hasSyncedHistory = (dbLastSize <= 0 || !insp.savedAnchor) && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(roomRow.room_id));
  if (insp.fileGen !== dbLastGen || hasSyncedHistory || (dbLastSize > 0 && insp.currentSize < dbLastSize) || !insp.anchorMatches) {
    return { needsReconcile: true, needsScan: false, scanFromSize: 0, currentSize: insp.currentSize, fileGen: insp.fileGen, savedAnchor: insp.savedAnchor };
  }
  const effectiveVerifiedSize = Math.max(dbLastSize, insp.verifiedScanSize || 0);
  return { needsReconcile: false, needsScan: Boolean(myDbId && dbLastSize > 0 && insp.currentSize > effectiveVerifiedSize), scanFromSize: effectiveVerifiedSize, currentSize: insp.currentSize, fileGen: insp.fileGen, savedAnchor: insp.savedAnchor };
}

export function syncCommittedRoomLogsToFile(db, roomId = null, { bestEffort = true, checkMissingFiles = false } = {}) {
  if (!db || db.isOpen === false || db.isTransaction || SYNCING_ROOM_DBS.has(db)) return { synced: 0, failed_rooms: [], errors: [] };
  const rawPrepare = db.__origPrepare || db.prepare.bind(db), rawExec = db.__origExec || db.exec.bind(db);
  const failedRooms = new Set(), errors = [];
  let candidateRooms = [];
  try {
    candidateRooms = roomId
      ? rawPrepare('SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size FROM collab_rooms cr WHERE cr.room_id = ? AND (cr.room_log_reconcile_needed = 1 OR EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id AND rl.file_synced != 1)) ORDER BY cr.room_id ASC').all(roomId)
      : rawPrepare('SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size FROM collab_rooms cr WHERE cr.room_log_reconcile_needed = 1 OR EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id AND rl.file_synced != 1) ORDER BY cr.room_id ASC').all();
    if (checkMissingFiles) {
      const seen = new Set(candidateRooms.map((r) => r.room_id)), scanDbId = getDbInstanceId(db);
      const logRooms = roomId
        ? rawPrepare('SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size FROM collab_rooms cr WHERE cr.room_id = ? AND EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id) ORDER BY cr.room_id ASC').all(roomId)
        : rawPrepare('SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size FROM collab_rooms cr WHERE EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id) ORDER BY cr.room_id ASC').all();
      for (const r of logRooms) {
        if (seen.has(r.room_id)) continue;
        try {
          const rDir = safeRoomRealDir(r.room_dir);
          if (rDir) { const st = evaluateRoomLogSyncState(rawPrepare, r, rDir, scanDbId); if (st.needsReconcile || st.needsScan) { candidateRooms.push(r); seen.add(r.room_id); } }
        } catch (scanErr) { failedRooms.add(r.room_id); errors.push({ room_id: r.room_id, error: scanErr }); }
      }
    }
    if (candidateRooms.length === 0) { if (!bestEffort && errors.length > 0) throw errors[0].error; return { synced: 0, failed_rooms: [...failedRooms], errors }; }
  } catch (err) {
    if (bestEffort) return { synced: 0, failed_rooms: roomId ? [roomId] : [], errors: [{ room_id: roomId, error: err }] };
    throw err;
  }

  SYNCING_ROOM_DBS.add(db);
  let synced = 0;
  try {
    const myDbId = getDbInstanceId(db);
    for (const cand of candidateRooms) {
      let targetDir = null;
      try { targetDir = safeRoomRealDir(cand.room_dir); } catch (dirErr) { failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: dirErr }); continue; }
      if (!targetDir) { failedRooms.add(cand.room_id); continue; }
      let finishedRoom = false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        let retryDir = null;
        try {
          withRoomFileLock(targetDir, '.ROOM-LOG.md.lock', () => {
            const readLockedRoom = () => {
              const row = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
              if (!row) return null;
              const realDir = safeRoomRealDir(row.room_dir);
              if (!realDir) failedRooms.add(cand.room_id);
              else if (sameCanonicalDir(realDir, targetDir)) return row;
              else retryDir = realDir;
              return null;
            };
            const reconcile = (room, options) => {
              const res = reconcileRoomLogFileAtomicallyLocked(rawPrepare, room, targetDir, myDbId, options);
              if (res.ok) synced += Number(res.syncedCount || 0); else failedRooms.add(cand.room_id);
            };
            const reconcileInTx = (action = reconcile) => {
              let started = false;
              try {
                rawExec('BEGIN IMMEDIATE;'); started = true;
                const room = readLockedRoom();
                if (room) action(room);
                rawExec(retryDir ? 'ROLLBACK;' : 'COMMIT;');
                return Boolean(room);
              } catch (err) {
                retryDir = null;
                if (started) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } }
                failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: err });
                return false;
              }
            };

            const roomSnap = readLockedRoom();
            if (!roomSnap) return;
            let phaseAState = null, suffixScanNeedsReconcile = false;
            if (checkMissingFiles) {
              phaseAState = evaluateRoomLogSyncState(rawPrepare, roomSnap, targetDir, myDbId);
              if (Number(roomSnap.room_log_reconcile_needed || 0) !== 1 && !phaseAState.needsReconcile && phaseAState.needsScan) {
                const scanRes = grownSuffixHasConflictingOwnTag(rawPrepare, cand.room_id, targetDir, myDbId, path.join(targetDir, 'ROOM-LOG.md'), phaseAState.scanFromSize, phaseAState.currentSize);
                if (scanRes.conflict) suffixScanNeedsReconcile = true;
                else if (phaseAState.savedAnchor && scanRes.verifiedEnd > phaseAState.scanFromSize && scanRes.tailSha256) {
                  try {
                    rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
                      `room_log_verified_scan:${cand.room_id}`,
                      JSON.stringify({ size: scanRes.verifiedEnd, fileGen: phaseAState.fileGen, anchorSize: phaseAState.savedAnchor.size, anchorTailSha256: phaseAState.savedAnchor.tailSha256, tailOffset: scanRes.tailOffset, tailLen: scanRes.tailLen, tailSha256: scanRes.tailSha256 }),
                      nowIso(),
                    );
                  } catch { /* ignore */ }
                }
              }
            }
            if (Number(roomSnap.room_log_reconcile_needed || 0) === 1 || (checkMissingFiles && (phaseAState?.needsReconcile || suffixScanNeedsReconcile))) {
              const checked = reconcileInTx((freshRoom) => {
                const explicit = Number(freshRoom.room_log_reconcile_needed || 0) === 1;
                let needs = explicit;
                if (!needs && checkMissingFiles && rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? LIMIT 1').get(cand.room_id)) {
                  const stFresh = evaluateRoomLogSyncState(rawPrepare, freshRoom, targetDir, myDbId);
                  needs = stFresh.needsReconcile || (stFresh.needsScan && grownSuffixHasConflictingOwnTag(rawPrepare, cand.room_id, targetDir, myDbId, path.join(targetDir, 'ROOM-LOG.md'), stFresh.scanFromSize, stFresh.currentSize).conflict);
                }
                if (needs) reconcile(freshRoom, { allowHeaderlessAdopt: !explicit });
              });
              if (!checked) return;
            }
            if (failedRooms.has(cand.room_id) || retryDir || !rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced != 1 LIMIT 1').get(cand.room_id)) return;
            const roomSnap2 = readLockedRoom();
            if (!roomSnap2) return;
            const logPath = path.join(targetDir, 'ROOM-LOG.md');
            if (!pathExistsNoFollow(logPath)) {
              if (rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(cand.room_id)) { reconcileInTx(); return; }
              try { fs.writeFileSync(logPath, buildRoomLogHeaderMarkdown({ name: roomSnap2.name || cand.room_id }), { encoding: 'utf8', flag: 'wx' }); }
              catch (hdrErr) { if (hdrErr?.code !== 'EEXIST') throw hdrErr; }
            }
            if (fs.lstatSync(logPath).isSymbolicLink()) { failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: new Error('Security rule: ROOM-LOG.md must not be a symlink') }); return; }

            const insp = inspectRoomLogHeaderAndAnchor(rawPrepare, cand.room_id, logPath);
            const fileGen = insp.fileGen, dbLastSyncedSize = Number(roomSnap2.room_log_last_size || 0);
            const genKey = `room_log_gen:${cand.room_id}`, anchorKey = `room_log_anchor:${cand.room_id}`;
            const dbGenRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(genKey)?.value;
            const dbLastGen = typeof dbGenRaw === 'string' ? dbGenRaw : '';
            const shrank = dbLastSyncedSize > 0 && insp.currentSize < dbLastSyncedSize, genChanged = fileGen !== dbLastGen, anchorMismatch = !insp.anchorMatches;
            const needsHistoryReconcile = (genChanged || shrank || anchorMismatch || !insp.savedAnchor || dbLastSyncedSize <= 0)
              && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(cand.room_id));
            if (needsHistoryReconcile) {
              rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ? AND room_dir = ?').run(cand.room_id, roomSnap2.room_dir);
              reconcileInTx();
              return;
            }
            if (dbLastSyncedSize > 0 && (shrank || genChanged || anchorMismatch)) {
              rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0 WHERE room_id = ? AND room_dir = ? AND room_log_last_size = ?').run(cand.room_id, roomSnap2.room_dir, dbLastSyncedSize);
            }

            let startedAppTx = false;
            try {
              rawExec('BEGIN IMMEDIATE;'); startedAppTx = true;
              const txRoom = readLockedRoom();
              if (!txRoom) { rawExec(retryDir ? 'ROLLBACK;' : 'COMMIT;'); startedAppTx = false; return; }
              const rows = rawPrepare('SELECT id, room_id, actor, kind, message, created_at, file_synced, is_system_init FROM room_log WHERE room_id = ? AND file_synced != 1 ORDER BY id ASC').all(cand.room_id);
              if (rows.length === 0) { rawExec('COMMIT;'); startedAppTx = false; return; }
              const exactBatchBytes = rows.reduce((sum, r) => sum + Buffer.byteLength(formatTaggedRoomLogLine(r, myDbId), 'utf8') + 2, 0);
              const st = initRoomLogTailState(targetDir, myDbId, { exactBatchBytes, lastSyncedSize: Number(txRoom.room_log_last_size || 0), checkHeadSystemInit: rows.some((r) => Number(r.is_system_init) === 1) });
              if (!st.ok) { failedRooms.add(cand.room_id); rawExec('ROLLBACK;'); startedAppTx = false; return; }
              if (hasConflictingObservedOwnTags(rawPrepare, cand.room_id, targetDir, st.observedOwnTags) || hasConflictingObservedOwnTags(rawPrepare, cand.room_id, targetDir, st.grownOwnTags, { disallowOwnSynced: true })) {
                rawExec('ROLLBACK;'); startedAppTx = false;
                rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ? AND room_dir = ?').run(cand.room_id, txRoom.room_dir);
                reconcileInTx();
                return;
              }
              const markSyncedStmt = rawPrepare('UPDATE room_log SET file_synced = 1 WHERE id = ?');
              const updateSizeStmt = rawPrepare('UPDATE collab_rooms SET room_log_last_size = ? WHERE room_id = ?');
              const upsertMetaStmt = rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');
              let roomFailed = false, syncedInBatch = 0;
              const appendedChunks = [];
              for (const row of rows) {
                const numericId = Number(row.id), expectedBody = formatLegacyRoomLogLine(row);
                if (st.presentById.get(numericId)?.has(expectedBody) || (Number(row.is_system_init) === 1 && st.hasUntaggedSystemInit)) {
                  markSyncedStmt.run(row.id); synced += 1; syncedInBatch += 1; continue;
                }
                try {
                  const lineText = `${st.needsLeadingNewline ? '\n' : ''}${formatTaggedRoomLogLine(row, myDbId)}\n`;
                  fs.appendFileSync(st.logPath, lineText, 'utf8');
                  appendedChunks.push(Buffer.from(lineText, 'utf8'));
                  st.needsLeadingNewline = false;
                  let bodies = st.presentById.get(numericId);
                  if (!bodies) { bodies = new Set(); st.presentById.set(numericId, bodies); }
                  bodies.add(expectedBody);
                  markSyncedStmt.run(row.id); synced += 1; syncedInBatch += 1;
                } catch (writeErr) {
                  failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, log_id: row.id, error: writeErr });
                  roomFailed = true; break;
                }
              }
              let updatedMeta = false;
              if ((!roomFailed || syncedInBatch > 0) && fs.existsSync(st.logPath)) {
                try {
                  const actualFinalSize = Number(fs.statSync(st.logPath).size || 0), ts = nowIso();
                  let nextAnchor = computeUpdatedAnchorInMemory({
                    logPath: st.logPath,
                    prevHeadBuf: st.tailStartOffset === 0 ? st.rawTailBuf.subarray(0, Math.min(st.rawTailBuf.length, ROOM_LOG_ANCHOR_BYTES)) : insp.headBuf,
                    prevTailBuf: st.rawTailBuf, prevSize: st.fileSize, appendedChunks,
                  });
                  if (actualFinalSize > 0 && (!nextAnchor || nextAnchor.size !== actualFinalSize)) nextAnchor = computeRoomLogAnchorFromFile(st.logPath);
                  updateSizeStmt.run(actualFinalSize, cand.room_id);
                  upsertMetaStmt.run(genKey, fileGen, ts);
                  if (nextAnchor) upsertMetaStmt.run(anchorKey, JSON.stringify(nextAnchor), ts);
                  else rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(anchorKey);
                  rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_verified_scan:${cand.room_id}`);
                  updatedMeta = true;
                } catch { updatedMeta = false; }
              }
              if (syncedInBatch > 0) {
                if (!updatedMeta) {
                  rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ?').run(cand.room_id);
                  rawPrepare('DELETE FROM hub_meta WHERE key IN (?, ?)').run(anchorKey, `room_log_verified_scan:${cand.room_id}`);
                } else if (roomFailed) rawPrepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(cand.room_id);
              }
              rawExec('COMMIT;'); startedAppTx = false;
            } catch (txErr) {
              retryDir = null;
              if (startedAppTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } }
              failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: txErr });
            }
          });
        } catch (lockOrIoErr) { failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: lockOrIoErr }); finishedRoom = true; break; }
        if (!retryDir) { finishedRoom = true; break; }
        targetDir = retryDir;
      }
      if (!finishedRoom) { failedRooms.add(cand.room_id); errors.push({ room_id: cand.room_id, error: new Error('Room directory changed repeatedly during log sync') }); }
    }
  } finally { SYNCING_ROOM_DBS.delete(db); }
  if (!bestEffort && errors.length > 0) throw errors[0].error;
  return { synced, failed_rooms: [...failedRooms], errors };
}

function checkDirClaimsFileNeedsSync(prep, myDbId, targetDir, dirRoomIds, now) {
  const claimsPath = path.join(targetDir, 'CLAIMS.md');
  if (!pathExistsNoFollow(claimsPath)) {
    for (const { chunk, placeholders } of sqlIdBatches(dirRoomIds)) {
      if (prep(`SELECT 1 FROM room_claims WHERE room_id IN (${placeholders}) LIMIT 1`).get(...chunk)) return true;
    }
    return false;
  }
  const st = fs.lstatSync(claimsPath);
  if (st.isSymbolicLink() || !st.isFile()) return false;
  const expected = new Map();
  for (const { chunk, placeholders } of sqlIdBatches(dirRoomIds)) {
    for (const c of prep(`SELECT claim_id, path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims WHERE room_id IN (${placeholders}) AND status = 'active' AND lease_expires_at > ?`).all(...chunk, now)) {
      const safeId = String(c.claim_id || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (!safeId) continue;
      const rawOwnerTag = c.task_scope ? `${c.owner_agent} (${c.task_scope})` : String(c.owner_agent || '');
      expected.set(`${myDbId}:${safeId}`, {
        pathGlob: unwrapMarkdownCodeSpan(formatMarkdownCodeSpan(c.path_glob)) ?? String(c.path_glob || ''),
        ownerTag: unwrapMarkdownCodeSpan(formatMarkdownCodeSpan(rawOwnerTag)) ?? rawOwnerTag,
        expiresAt: String(c.lease_expires_at || '').trim(), notes: cleanClaimNotes(c.notes),
      });
    }
  }
  const present = new Map();
  for (const rawLine of fs.readFileSync(claimsPath, 'utf8').split(/\r?\n/)) {
    const p = parseClaimsTableRow(rawLine);
    if (!p || p.status !== 'active' || p.originDbId !== myDbId || !p.originClaimId) continue;
    const tag = `${p.originDbId}:${p.originClaimId}`;
    if (present.has(tag)) return true;
    present.set(tag, p);
  }
  if (present.size !== expected.size) return true;
  for (const [tag, exp] of expected.entries()) {
    const cur = present.get(tag);
    if (!cur || cur.pathGlob !== exp.pathGlob || cur.ownerTag !== exp.ownerTag || cur.expiresAt !== exp.expiresAt || cur.cleanNotes !== exp.notes) return true;
  }
  return false;
}

export function syncDirtyClaimsMarkdownFiles(db, roomId = null, { bestEffort = true, checkMissingFiles = false } = {}) {
  if (!db || db.isOpen === false || db.isTransaction) return 0;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const dirtyRooms = [], seenDirKeys = new Set();
  let sameDirIndex = null, firstError = null;
  try {
    if (roomId) {
      const targetRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(roomId);
      const rDir = targetRoom ? safeRoomRealDir(targetRoom.room_dir) : null;
      if (targetRoom && rDir) {
        recordRoomCanonicalDir(rawPrepare, targetRoom.room_id, targetRoom.room_dir, rDir);
        const dirRoomIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, targetRoom.room_id, rDir, { includeSelf: true });
        let hasDirty = Number(targetRoom.claims_file_dirty || 0) === 1;
        if (!hasDirty && dirRoomIds.length > 1) {
          for (const { chunk, placeholders } of sqlIdBatches(dirRoomIds)) {
            if (rawPrepare(`SELECT 1 FROM collab_rooms WHERE room_id IN (${placeholders}) AND claims_file_dirty = 1 LIMIT 1`).get(...chunk)) { hasDirty = true; break; }
          }
        }
        if (!hasDirty && checkMissingFiles) hasDirty = checkDirClaimsFileNeedsSync(rawPrepare, getDbInstanceId(db), rDir, dirRoomIds, nowIso());
        if (hasDirty) { dirtyRooms.push(targetRoom); seenDirKeys.add(canonicalDirKey(rDir)); }
      }
    } else {
      for (const dr of rawPrepare('SELECT * FROM collab_rooms WHERE claims_file_dirty = 1').all()) {
        let dKey = '';
        try { const rDir = safeRoomRealDir(dr.room_dir); if (rDir) { recordRoomCanonicalDir(rawPrepare, dr.room_id, dr.room_dir, rDir); dKey = canonicalDirKey(rDir); } } catch { /* ignore */ }
        if (dKey) { if (seenDirKeys.has(dKey)) continue; seenDirKeys.add(dKey); }
        dirtyRooms.push(dr);
      }
      if (dirtyRooms.length > 0 || checkMissingFiles) sameDirIndex = buildSameDirRoomsIndex(rawPrepare);
      if (checkMissingFiles) {
        const myDbId = getDbInstanceId(db), now = nowIso();
        for (const r of rawPrepare('SELECT * FROM collab_rooms cr WHERE EXISTS (SELECT 1 FROM room_claims rc WHERE rc.room_id = cr.room_id)').all()) {
          try {
            const rDir = safeRoomRealDir(r.room_dir);
            if (!rDir) continue;
            const wrote = recordRoomCanonicalDir(rawPrepare, r.room_id, r.room_dir, rDir);
            sameDirIndex?.recordCanonical(r.room_id, r.room_dir, rDir, { prep: rawPrepare, expectSingleBump: wrote });
            const dKey = canonicalDirKey(rDir);
            if (seenDirKeys.has(dKey)) continue;
            const dirRoomIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, r.room_id, rDir, { includeSelf: true }, sameDirIndex);
            if (checkDirClaimsFileNeedsSync(rawPrepare, myDbId, rDir, dirRoomIds, now)) { dirtyRooms.push(r); seenDirKeys.add(dKey); }
          } catch (scanErr) { if (!firstError) firstError = scanErr; }
        }
      }
    }
  } catch (err) { if (bestEffort) return 0; throw err; }
  let updated = 0;
  for (const room of dirtyRooms) {
    try { if (syncClaimsMarkdownFile(db, room, { sameDirIndex })) updated += 1; } catch (err) { if (!firstError) firstError = err; }
  }
  if (!bestEffort && firstError) throw firstError;
  return updated;
}

export function syncClaimsMarkdownFile(db, room, { sameDirIndex = null } = {}) {
  if (db?.isTransaction) {
    if (room?.room_id) db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(room.room_id);
    if (roomTxSettledRegistrar) roomTxSettledRegistrar(db);
    return false;
  }
  if (!db || db.isOpen === false || SYNCING_ROOM_CLAIMS_DBS.has(db)) return false;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db), rawExec = db.__origExec || db.exec.bind(db);
  const preRoom = room?.room_dir ? room : (room?.room_id ? rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(room.room_id) : null);
  let targetDir = safeRoomRealDir(preRoom?.room_dir);
  if (!targetDir) return false;
  const myDbId = getDbInstanceId(db);
  SYNCING_ROOM_CLAIMS_DBS.add(db);
  let startedTx = false;
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let retryDir = null;
      const outcome = withRoomFileLock(targetDir, '.CLAIMS.md.lock', () => {
        rawExec('BEGIN IMMEDIATE;'); startedTx = true;
        const freshRoom = preRoom?.room_id ? rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(preRoom.room_id) : preRoom;
        const verifiedDir = freshRoom ? safeRoomRealDir(freshRoom.room_dir) : null;
        if (!freshRoom || !verifiedDir) { rawExec('COMMIT;'); startedTx = false; return { done: true, result: false }; }
        if (!sameCanonicalDir(verifiedDir, targetDir)) { rawExec('ROLLBACK;'); startedTx = false; retryDir = verifiedDir; return { done: false }; }
        const activeIdx = (sameDirIndex && attempt === 0 && freshRoom.room_dir === preRoom?.room_dir) ? sameDirIndex.refreshIfStale(rawPrepare) : buildSameDirRoomsIndex(rawPrepare);
        const target = path.join(targetDir, 'CLAIMS.md');
        let existingClaimsText = '';
        if (pathExistsNoFollow(target)) {
          const st = fs.lstatSync(target);
          if (st.isSymbolicLink()) throw new Error('Security rule: CLAIMS.md must not be a symlink');
          if (st.isFile()) existingClaimsText = fs.readFileSync(target, 'utf8');
        }
        const content = renderClaimsMarkdown(db, freshRoom, rawPrepare, { existingClaimsText, dbId: myDbId, realDir: targetDir, sameDirIndex: activeIdx });
        writeAtomicTemp(targetDir, target, '.CLAIMS.md', content);
        if (freshRoom?.room_id) {
          const wrote = recordRoomCanonicalDir(rawPrepare, freshRoom.room_id, freshRoom.room_dir, targetDir);
          activeIdx.recordCanonical(freshRoom.room_id, freshRoom.room_dir, targetDir, { prep: rawPrepare, expectSingleBump: wrote });
          const clearDirtyStmt = rawPrepare('UPDATE collab_rooms SET claims_file_dirty = 0 WHERE room_id = ?');
          for (const rid of findSameDirRoomIdsNoUnrelatedStat(rawPrepare, freshRoom.room_id, targetDir, { includeSelf: true }, activeIdx)) {
            clearDirtyStmt.run(rid);
            pruneResolvedLegacyClaimSigsTx(rawPrepare, rid, content);
          }
          pruneResolvedDirMovedLegacyClaimSigsTx(rawPrepare, targetDir, content);
        }
        rawExec('COMMIT;'); startedTx = false;
        return { done: true, result: true };
      });
      if (outcome?.done) return Boolean(outcome.result);
      if (!retryDir) return false;
      targetDir = retryDir;
    }
    throw new Error('Room directory changed repeatedly during claims sync');
  } catch (err) {
    if (startedTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } startedTx = false; }
    throw err;
  } finally {
    if (startedTx) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } }
    SYNCING_ROOM_CLAIMS_DBS.delete(db);
  }
}

