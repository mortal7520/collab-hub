/**
 * CollabHub v2.2 — Living Shared Collaboration Rooms (`collab_rooms`, `room_claims`, `room_log`)
 *
 * Dual-layer safety engine:
 * 1. Atomic SQLite (`BEGIN IMMEDIATE`) lease table (`room_claims`) + append-only `room_log`
 *    with automatic TTL expiration & overlap detection (`CLAIM_CONFLICT`).
 * 2. Human- and agent-readable workspace synchronization: atomically re-renders `CLAIMS.md`
 *    (tmp+rename inside realpath jail) and appends `ROOM-LOG.md` so any CLI/Desktop AI or
 *    human sees the exact live ownership ledger in the folder itself.
 * 3. Safe `inbox/<agent>/` staged promotion (`promoteInboxFile`) checking secret-scan,
 *    path-jail, and active lease conflicts before copying into shared tree.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import { consumeApprovalTx, createApprovalRequest, evaluateExecutionGates } from './approval-gates.mjs';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { flushPendingMemoryExports, getDbInstanceId, isProcessAlive, logEvent, onDbTransactionSettled, publishCommittedBusEvent } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { writeMemoryNote } from './memory.mjs';
import { registerAgent } from './registry.mjs';
import { bufferHasInlineSecret } from './skills-hub.mjs';

const ROOM_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/i;
const SAFE_AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const ROOM_TX_UNSUBS = new WeakMap();
const SYNCING_ROOM_DBS = new WeakSet();
const SYNCING_ROOM_CLAIMS_DBS = new WeakSet();
const FLUSHING_ORPHAN_CLEANUP_DBS = new WeakSet();
const FLUSHING_ROOM_SCAFFOLDS_DBS = new WeakSet();
const UNRELEASED_BARRIER_TOKENS = new Set();
const UNRELEASED_BARRIER_RETRY_TIMERS = new Map();
const LOCK_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));
const ROOM_LOG_TAG_SUFFIX_RE = / <!-- room_log_id:(?:([a-f0-9]{16}):)?(\d+) -->[ \t\r]*$/;
const ROOM_LOG_BODY_PREFIX_RE = /^- `[^`\r\n]+` \[[^\]\r\n]+\] \([^)\r\n]+\) /;
const ROOM_LOG_GEN_LINE_RE = /^<!-- room_log_gen:([a-f0-9]{16}) -->\s*$/;
const CLAIM_ORIGIN_RE = /<!--\s*claim_origin:([a-f0-9]{16}):([a-zA-Z0-9._-]+)\s*-->/;

function parseTaggedRoomLogLine(rawLine) {
  const trimmed = String(rawLine || '').replace(/[ \t\r]+$/, '');
  const suffixMatch = trimmed.match(ROOM_LOG_TAG_SUFFIX_RE);
  if (!suffixMatch) return null;
  const body = trimmed.slice(0, suffixMatch.index);
  if (!ROOM_LOG_BODY_PREFIX_RE.test(body)) return null;
  return {
    body,
    dbId: suffixMatch[1] || '',
    id: Number(suffixMatch[2]),
  };
}

function isExactArchivedMovedRow(lineStr, movedLogRows, dbId) {
  const m = String(lineStr || '').match(/ <!-- room_log_archived:([a-f0-9]{16}):(\d+) -->[ \t\r]*$/);
  if (!m) return false;
  const tagDbId = m[1];
  const tagId = Number(m[2]);
  if (dbId && tagDbId !== dbId) return false;
  const body = lineStr.slice(0, m.index);
  return movedLogRows.some(
    (r) => Number(r?.id || 0) === tagId && formatLegacyRoomLogLine({
      createdAt: r.created_at,
      actor: r.actor,
      kind: r.kind,
      message: r.message,
    }) === body,
  );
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
  if (afterPr.length === 0) return true;
  if (!afterPr.startsWith(' ')) return false;
  if (isExactArchivedMovedRow(s, movedLogRows, dbId)) return false;
  return true;
}

/**
 * Returns true ONLY if `tailBuf` (the unterminated final slice after the last `\n` in ROOM-LOG.md)
 * is a prefix of a `movedRoomId` managed `room_log` line OR an unterminated non-archived managed-format
 * log line whose trailing tag/newline may still be mid-write. Ordinary human trailing notes (`> Human closing note`),
 * plain bullets, and exact already-archived rows return false immediately so cleanup retires cleanly.
 */
function isPotentialMovedRoomLogPrefix(tailBuf, movedLogRows, dbId, allMovedRows = movedLogRows) {
  if (!tailBuf || tailBuf.length === 0 || !allMovedRows || allMovedRows.length === 0) return false;
  if (tailBuf[0] !== 0x2d) return false; // managed lines always begin with '-'
  for (const r of movedLogRows) {
    const id = Number(r?.id || 0);
    if (!id) continue;
    const expected = formatTaggedRoomLogLine({
      dbId,
      id,
      createdAt: r.created_at,
      actor: r.actor,
      kind: r.kind,
      message: r.message,
    });
    const expBuf = Buffer.from(expected, 'utf8');
    if (tailBuf.length <= expBuf.length) {
      if (expBuf.subarray(0, tailBuf.length).equals(tailBuf)) return true;
    } else if (tailBuf.subarray(0, expBuf.length).equals(tailBuf)) {
      let onlyTrailingWs = true;
      for (let i = expBuf.length; i < tailBuf.length; i += 1) {
        const b = tailBuf[i];
        if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
          onlyTrailingWs = false;
          break;
        }
      }
      if (onlyTrailingWs) return true;
    }
  }
  return isPotentialManagedLogSyntax(tailBuf, allMovedRows, dbId);
}

function writeFileExclusiveAtomic(dir, fname, content) {
  const target = path.join(dir, fname);
  if (pathExistsNoFollow(target)) {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Security rule: room scaffold file ${fname} must not be a symlink or non-file`);
    }
    return false;
  }
  const tmp = path.join(dir, `.${fname}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    try {
      fs.linkSync(tmp, target);
      return true;
    } catch (linkErr) {
      if (linkErr?.code === 'EEXIST') return false;
      if (
        linkErr?.code === 'EXDEV'
        || linkErr?.code === 'ENOTSUP'
        || linkErr?.code === 'ENOSYS'
        || linkErr?.code === 'EROFS'
        || linkErr?.code === 'EPERM'
      ) {
        throw Object.assign(
          new Error(`EXCLUSIVE_PUBLISH_UNSUPPORTED: filesystem refused atomic non-overwriting linkSync for ${fname} (${linkErr.code})`),
          { code: linkErr.code, cause: linkErr },
        );
      }
      throw linkErr;
    }
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function isValidGitWorkTree(dirPath) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], {
      cwd: dirPath,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = String(out || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2 || lines[0] !== 'true') return false;
    const rp = fs.realpathSync.native || fs.realpathSync;
    const norm = (p) => {
      let resolved = path.resolve(String(p));
      try { resolved = rp(resolved); } catch {}
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return norm(lines[1]) === norm(dirPath);
  } catch {
    return false;
  }
}

function recordObservedOwnTag(map, rid, body) {
  let entry = map.get(rid);
  if (!entry) {
    entry = { bodies: new Set(), count: 0 };
    map.set(rid, entry);
  }
  entry.bodies.add(body);
  entry.count += 1;
}

function pathExistsNoFollow(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
}

function clearUnreleasedBarrierToken(token) {
  if (!token) return;
  UNRELEASED_BARRIER_TOKENS.delete(token);
  const timer = UNRELEASED_BARRIER_RETRY_TIMERS.get(token);
  if (timer) {
    clearTimeout(timer);
    UNRELEASED_BARRIER_RETRY_TIMERS.delete(token);
  }
}

function assertWithinRoot(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path must stay strictly inside allowed root (${rootDir})`);
  }
}

/**
 * Containment check for a *destination parent directory*: the parent may legitimately be the
 * allowed root itself (staging `inbox/<agent>/file.md` or promoting `file.md` into the room root).
 */
function assertWithinRootOrSelf(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path must stay inside allowed root (${rootDir})`);
  }
}

const WIN_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function normalizeClaimPath(raw) {
  let s = String(raw || '').trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  s = s.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!s || s.includes('\0') || s.startsWith('/') || /^[a-zA-Z]:/.test(s)) {
    throw new Error(`Invalid room claim path "${raw}"`);
  }
  const parts = s.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid room claim path "${raw}"`);
    }
    if (process.platform === 'win32' && (/[. ]$/.test(seg) || WIN_RESERVED_SEGMENT_RE.test(seg))) {
      throw new Error(`Invalid Windows room path segment "${seg}" in "${raw}"`);
    }
  }
  return parts.join('/');
}

const CASE_FOLD_ROOM_PATHS = process.platform === 'win32' || process.platform === 'darwin';

function canonicalRoomPath(raw) {
  const norm = normalizeClaimPath(raw);
  return CASE_FOLD_ROOM_PATHS ? norm.toLowerCase() : norm;
}

function claimsOverlap(aRaw, bRaw) {
  const a = canonicalRoomPath(aRaw).replace(/\/\*+$/, '');
  const b = canonicalRoomPath(bRaw).replace(/\/\*+$/, '');
  if (!a || !b) return true;
  if (a === '*' || b === '*') return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function safeRoomRealDir(roomDir) {
  if (!roomDir || !fs.existsSync(roomDir)) return null;
  const lst = fs.lstatSync(roomDir);
  if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
  return fs.realpathSync(roomDir);
}

function canonicalDirKey(dirPath) {
  if (!dirPath) return '';
  const resolved = path.resolve(String(dirPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canonicalDirHash16(dirPath) {
  return createHash('sha256').update(canonicalDirKey(dirPath), 'utf8').digest('hex').slice(0, 16);
}

function recordRoomCanonicalDir(prep, roomId, rawRoomDir, realDir, now = new Date().toISOString()) {
  if (!prep || !roomId || !realDir) return false;
  try {
    const key = `room_canon_dir:${roomId}`;
    const val = JSON.stringify({
      raw: String(rawRoomDir || realDir),
      canon: canonicalDirKey(realDir),
    });
    const existing = prep('SELECT value FROM hub_meta WHERE key = ?').get(key)?.value;
    if (existing !== val) {
      prep(`
        INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, val, now);
      return true;
    }
  } catch {}
  return false;
}

function buildSameDirRoomsIndex(prep) {
  let hasTopoTrigger = false;
  try {
    hasTopoTrigger = Boolean(
      prep("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_collab_rooms_topo_ai'").get(),
    );
  } catch {}

  const readTopoRev = (p) => {
    if (!hasTopoTrigger) return '';
    try {
      return String(p("SELECT value FROM hub_meta WHERE key = 'room_dir_topology_rev'").get()?.value ?? '0');
    } catch {
      return '';
    }
  };

  const buildState = (p) => {
    const topologyRev = readTopoRev(p);
    let dataVersion = -1;
    if (!hasTopoTrigger) {
      try {
        const dv = p('PRAGMA data_version').get();
        if (dv && dv.data_version !== undefined) dataVersion = Number(dv.data_version);
      } catch {}
    }
    const rawDirByRoomId = new Map();
    const directByCanon = new Map();
    const rooms = p('SELECT room_id, room_dir FROM collab_rooms').all();
    for (const r of rooms) {
      if (!r?.room_id || !r?.room_dir) continue;
      rawDirByRoomId.set(r.room_id, r.room_dir);
      const canon = canonicalDirKey(r.room_dir);
      if (!canon) continue;
      let set = directByCanon.get(canon);
      if (!set) {
        set = new Set();
        directByCanon.set(canon, set);
      }
      set.add(r.room_id);
    }
    const deferredByCanon = new Map();
    const canonRows = p("SELECT key, value FROM hub_meta WHERE key >= 'room_canon_dir:' AND key < 'room_canon_dir;'").all();
    for (const row of canonRows) {
      if (!row?.key?.startsWith('room_canon_dir:') || typeof row.value !== 'string' || !row.value) continue;
      const candId = row.key.slice('room_canon_dir:'.length);
      const currentRawDir = rawDirByRoomId.get(candId);
      if (!candId || !currentRawDir) continue;
      try {
        const parsed = JSON.parse(row.value);
        const parsedCanon = typeof parsed?.canon === 'string' ? parsed.canon : '';
        if (!parsedCanon) continue;
        if (parsed.raw === currentRawDir) {
          let set = directByCanon.get(parsedCanon);
          if (!set) {
            set = new Set();
            directByCanon.set(parsedCanon, set);
          }
          set.add(candId);
        } else {
          let arr = deferredByCanon.get(parsedCanon);
          if (!arr) {
            arr = [];
            deferredByCanon.set(parsedCanon, arr);
          }
          arr.push({ candId, currentRawDir });
        }
      } catch {}
    }
    return {
      topologyRev,
      dataVersion,
      rawDirByRoomId,
      directByCanon,
      deferredByCanon,
      resolvedDeferredByCanon: new Map(),
    };
  };

  let state = buildState(prep);

  const recordCanonical = (roomId, rawRoomDir, realDir, { prep: freshPrep = null, expectSingleBump = false } = {}) => {
    if (!roomId || !realDir) return;
    state.rawDirByRoomId.set(roomId, String(rawRoomDir || realDir));
    for (const canon of new Set([canonicalDirKey(realDir), canonicalDirKey(rawRoomDir)].filter(Boolean))) {
      let set = state.directByCanon.get(canon);
      if (!set) {
        set = new Set();
        state.directByCanon.set(canon, set);
      }
      set.add(roomId);
    }
    if (hasTopoTrigger && freshPrep && expectSingleBump) {
      const nextRev = readTopoRev(freshPrep);
      if (nextRev && nextRev === String(Number(state.topologyRev || '0') + 1)) {
        state.topologyRev = nextRev;
      }
    }
  };

  const findSameDirRoomIds = (roomId, realDir, { includeSelf = false } = {}) => {
    const targetCanon = canonicalDirKey(realDir);
    if (!targetCanon) return includeSelf && roomId ? [roomId] : [];
    const found = new Set(state.directByCanon.get(targetCanon) || []);
    if (!state.resolvedDeferredByCanon.has(targetCanon)) {
      const verifiedSet = new Set();
      const pending = state.deferredByCanon.get(targetCanon);
      if (pending) {
        for (const item of pending) {
          if (found.has(item.candId)) continue;
          try {
            const verified = safeRoomRealDir(item.currentRawDir);
            if (verified && canonicalDirKey(verified) === targetCanon) {
              verifiedSet.add(item.candId);
            }
          } catch {}
        }
      }
      state.resolvedDeferredByCanon.set(targetCanon, verifiedSet);
    }
    for (const candId of state.resolvedDeferredByCanon.get(targetCanon)) {
      found.add(candId);
    }
    if (includeSelf && roomId) {
      found.add(roomId);
    } else if (!includeSelf && roomId) {
      found.delete(roomId);
    }
    return [...found];
  };

  const api = {
    findSameDirRoomIds,
    recordCanonical,
    refreshIfStale: (freshPrep) => {
      if (hasTopoTrigger) {
        const curRev = readTopoRev(freshPrep);
        if (curRev && curRev === state.topologyRev) {
          return api;
        }
        state = buildState(freshPrep);
        return api;
      }
      let curDv = -1;
      try {
        const dv = freshPrep('PRAGMA data_version').get();
        if (dv && dv.data_version !== undefined) curDv = Number(dv.data_version);
      } catch {}
      if (state.dataVersion >= 0 && curDv === state.dataVersion) {
        return api;
      }
      state = buildState(freshPrep);
      return api;
    },
  };
  return api;
}

function findSameDirRoomIdsNoUnrelatedStat(prep, roomId, realDir, { includeSelf = false } = {}, prebuiltIndex = null) {
  if (prebuiltIndex && typeof prebuiltIndex.findSameDirRoomIds === 'function') {
    return prebuiltIndex.findSameDirRoomIds(roomId, realDir, { includeSelf });
  }
  const targetCanon = canonicalDirKey(realDir);
  if (!targetCanon) return includeSelf && roomId ? [roomId] : [];
  const found = new Set();
  if (includeSelf && roomId) found.add(roomId);
  const rawDirByRoomId = new Map();
  const rooms = prep('SELECT room_id, room_dir FROM collab_rooms').all();
  for (const r of rooms) {
    if (!r?.room_id || !r?.room_dir) continue;
    rawDirByRoomId.set(r.room_id, r.room_dir);
    if (!includeSelf && r.room_id === roomId) continue;
    if (canonicalDirKey(r.room_dir) === targetCanon) {
      found.add(r.room_id);
    }
  }
  const canonRows = prep("SELECT key, value FROM hub_meta WHERE key >= 'room_canon_dir:' AND key < 'room_canon_dir;'").all();
  for (const row of canonRows) {
    if (!row?.key?.startsWith('room_canon_dir:') || typeof row.value !== 'string' || !row.value) continue;
    const candId = row.key.slice('room_canon_dir:'.length);
    if (!candId || (!includeSelf && candId === roomId) || found.has(candId)) continue;
    const currentRawDir = rawDirByRoomId.get(candId);
    if (!currentRawDir) continue;
    try {
      const parsed = JSON.parse(row.value);
      if (parsed?.canon !== targetCanon) continue;
      if (parsed.raw === currentRawDir) {
        found.add(candId);
      } else {
        const verified = safeRoomRealDir(currentRawDir);
        if (verified && canonicalDirKey(verified) === targetCanon) {
          found.add(candId);
        }
      }
    } catch {}
  }
  return [...found];
}

function expireStaleClaimsTx(db, roomIdOrIds = null, now = new Date().toISOString()) {
  const roomIds = Array.isArray(roomIdOrIds)
    ? [...new Set(roomIdOrIds.filter(Boolean))]
    : (roomIdOrIds ? [roomIdOrIds] : null);
  if (Array.isArray(roomIdOrIds) && roomIds.length === 0) return 0;

  const applyExpiry = (prep) => {
    if (roomIds && roomIds.length === 1) {
      const rid = roomIds[0];
      const changes = prep(`
        UPDATE room_claims
        SET status = 'expired', updated_at = ?
        WHERE room_id = ? AND status = 'active' AND lease_expires_at <= ?
      `).run(now, rid, now).changes || 0;
      if (changes > 0) {
        prep('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(rid);
      }
      return changes;
    }
    const affected = [];
    if (roomIds) {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < roomIds.length; i += CHUNK_SIZE) {
        const chunk = roomIds.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(', ');
        for (const row of prep(`
          SELECT DISTINCT room_id FROM room_claims
          WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ?
        `).all(...chunk, now)) {
          if (row?.room_id) affected.push(row.room_id);
        }
      }
    } else {
      for (const row of prep(`
        SELECT DISTINCT room_id FROM room_claims
        WHERE status = 'active' AND lease_expires_at <= ?
      `).all(now)) {
        if (row?.room_id) affected.push(row.room_id);
      }
    }
    let changes = 0;
    if (roomIds) {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < roomIds.length; i += CHUNK_SIZE) {
        const chunk = roomIds.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(', ');
        changes += prep(`
          UPDATE room_claims
          SET status = 'expired', updated_at = ?
          WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ?
        `).run(now, ...chunk, now).changes || 0;
      }
    } else {
      changes = prep(`
        UPDATE room_claims
        SET status = 'expired', updated_at = ?
        WHERE status = 'active' AND lease_expires_at <= ?
      `).run(now, now).changes || 0;
    }
    if (changes > 0 && affected.length > 0) {
      const markDirty = prep('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?');
      for (const rid of affected) {
        markDirty.run(rid);
      }
    }
    return changes;
  };

  if (db.isTransaction) {
    return applyExpiry(db.prepare.bind(db));
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  let hasExpired = false;
  if (roomIds && roomIds.length === 1) {
    hasExpired = Boolean(rawPrepare("SELECT 1 FROM room_claims WHERE room_id = ? AND status = 'active' AND lease_expires_at <= ? LIMIT 1").get(roomIds[0], now));
  } else if (roomIds) {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < roomIds.length; i += CHUNK_SIZE) {
      const chunk = roomIds.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '?').join(', ');
      if (rawPrepare(`SELECT 1 FROM room_claims WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at <= ? LIMIT 1`).get(...chunk, now)) {
        hasExpired = true;
        break;
      }
    }
  } else {
    hasExpired = Boolean(rawPrepare("SELECT 1 FROM room_claims WHERE status = 'active' AND lease_expires_at <= ? LIMIT 1").get(now));
  }
  if (!hasExpired) return 0;

  let startedTx = false;
  try {
    rawExec('BEGIN IMMEDIATE;');
    startedTx = true;
    const changes = applyExpiry(rawPrepare);
    rawExec('COMMIT;');
    startedTx = false;
    return changes;
  } finally {
    if (startedTx) {
      try { rawExec('ROLLBACK;'); } catch {}
    }
  }
}

function buildCharterMarkdown({ name, goal, roomDir, agents, createdAt }) {
  const members = agents.length ? agents : ['agy', 'codex', 'claude', 'dsh', 'muse'];
  const memberRows = members
    .map((m) => `| \`${m}\` | TBD | \`inbox/${m}/\` or isolated worktree | Ready |`)
    .join('\n');
  return [
    `# CollabHub Shared Room — ${name}`,
    '',
    `- **Created**: ${createdAt}`,
    `- **Workspace**: \`${roomDir}\``,
    `- **Goal**: ${goal || 'Multi-agent collaborative engineering workspace'}`,
    '',
    '## Shared-Room Safety Protocol (No Silent Collisions)',
    '',
    '1. **Claim Before Write**: Acquire an active lease (`collab_room claim`) recorded in both SQLite and `CLAIMS.md` before editing shared files.',
    '2. **Append-Only Decisions**: Record decisions, blockers, and handoffs via `collab_room log` -> `ROOM-LOG.md`.',
    '3. **Staged Deliverables (`inbox/<agent>/`) & Worktrees**: Write isolated drafts in `inbox/<agent>/` and promote safely (`collab_room promote`), or use `collab_worktree_create` + `collab_merge_queue`.',
    '4. **Cross-Host Cockpit**: Run `collab_cockpit` in AGY/Claude/Codex Desktop, or `node <collab-hub>/bin/collab-hub.mjs tui` in Codex CLI / Claude Code / WSL DSH.',
    '',
    '## Participants & Ownership Zones',
    '',
    '| Agent | Role | Owned Zone / Staging Dir | Status |',
    '|---|---|---|---|',
    memberRows,
    '',
  ].join('\n');
}

const ROOM_LOG_ANCHOR_BYTES = 512;

function sliceUnicodeCodePoints(raw, maxCodePoints = 80) {
  const s = String(raw || '');
  const wf = typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
  return Array.from(wf).slice(0, maxCodePoints).join('');
}

function cleanClaimNotes(rawNotes) {
  const cleaned = String(rawNotes || '')
    .replace(/<!--|-->/g, '')
    .replace(/[\r\n|]+/g, ' ')
    .trim();
  return sliceUnicodeCodePoints(cleaned, 80).trim();
}

function cleanLegacyUtf16TrimSliceNotes(rawNotes) {
  const sliced = String(rawNotes || '')
    .replace(/<!--|-->/g, '')
    .replace(/[\r\n|]+/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
  return typeof sliced.toWellFormed === 'function' ? sliced.toWellFormed() : sliced;
}

function cleanLegacyPreR27ClaimNotes(rawNotes) {
  const sliced = String(rawNotes || '')
    .replace(/[\r\n|]+/g, ' ')
    .slice(0, 80)
    .replace(/<!--|-->/g, '')
    .trim();
  return typeof sliced.toWellFormed === 'function' ? sliced.toWellFormed() : sliced;
}

function formatMarkdownCodeSpan(raw) {
  const escaped = String(raw || '').replaceAll('|', '\\|');
  let maxRun = 0;
  for (const m of escaped.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = escaped.startsWith('`')
    || escaped.endsWith('`')
    || (maxRun > 0 && escaped.startsWith(' ') && escaped.endsWith(' '));
  return needsPad ? `${fence} ${escaped} ${fence}` : `${fence}${escaped}${fence}`;
}

function unwrapMarkdownCodeSpan(cell) {
  const trimmed = String(cell || '').trim();
  const m = trimmed.match(/^(`+)([\s\S]*?)\1$/);
  if (!m) return null;
  let inner = m[2];
  if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^ ]/.test(inner)) {
    inner = inner.slice(1, -1);
  }
  return inner.replaceAll('\\|', '|');
}

function parseClaimsTableRow(rawLine) {
  const trimmed = String(rawLine || '').trimEnd();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const cells = [];
  let cur = '';
  let escaped = false;
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (escaped || cur !== '' || cells.length !== 5) return null;
  const pathGlob = unwrapMarkdownCodeSpan(cells[0]);
  const ownerTag = unwrapMarkdownCodeSpan(cells[1]);
  if (pathGlob === null || ownerTag === null) return null;
  const expiresAt = cells[2].trim();
  const status = cells[3].trim().toLowerCase();
  const notesCell = cells[4].trim();
  const originMatch = notesCell.match(CLAIM_ORIGIN_RE);
  const cleanNotes = notesCell.replace(CLAIM_ORIGIN_RE, '').trim();
  return {
    rawLine: trimmed,
    pathGlob,
    ownerTag,
    expiresAt,
    status,
    notesCell,
    cleanNotes,
    originDbId: originMatch ? originMatch[1] : null,
    originClaimId: originMatch ? originMatch[2] : null,
  };
}

function safeClaimMatchKey(rawPath, ownerTag) {
  const unescaped = String(rawPath || '').replaceAll('\\|', '|');
  let canon = '';
  try {
    canon = canonicalRoomPath(unescaped);
  } catch {
    canon = unescaped.trim().toLowerCase();
  }
  return `${canon}\0${String(ownerTag || '').trim()}`;
}

function formatClaimOriginTag(dbId, claimId) {
  const safeDb = String(dbId || '').trim();
  const safeClaim = String(claimId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeDb || !safeClaim) return '';
  return `<!-- claim_origin:${safeDb}:${safeClaim} -->`;
}

function collectClaimLegacySignatures(pathGlob, ownerAgent, taskScope, leaseExpiresAt, notes) {
  const ownerTag = taskScope ? `${ownerAgent} (${taskScope})` : ownerAgent;
  const key = safeClaimMatchKey(pathGlob, ownerTag);
  const exp = String(leaseExpiresAt || '').trim();
  const noteVariants = new Set([
    cleanClaimNotes(notes),
    cleanLegacyUtf16TrimSliceNotes(notes),
    cleanLegacyPreR27ClaimNotes(notes),
  ]);
  return [...noteVariants].map((note) => `${key}\0${exp}\0${note}`);
}

function expandStoredLegacySignature(rawSig) {
  if (typeof rawSig !== 'string' || !rawSig) return [];
  const parts = rawSig.split('\0');
  if (parts.length < 4) return [rawSig];
  const [canon, ownerTag, exp, ...rest] = parts;
  const note = rest.join('\0');
  const keyPrefix = `${canon}\0${ownerTag}\0${exp}\0`;
  const out = new Set([rawSig]);
  for (const norm of [
    cleanClaimNotes(note),
    cleanLegacyUtf16TrimSliceNotes(note),
    cleanLegacyPreR27ClaimNotes(note),
  ]) {
    out.add(`${keyPrefix}${norm}`);
  }
  return [...out];
}

function claimLegacySigPrefixRange(roomId) {
  return {
    prefix: `room_claim_lsig:${roomId}:`,
    upper: `room_claim_lsig:${roomId};`,
  };
}

function claimLegacySigHash(sig) {
  return createHash('sha256').update(sig, 'utf8').digest('hex').slice(0, 24);
}

function recordSupersededLegacyClaimSigTx(db, roomId, priorRow, now = new Date().toISOString()) {
  if (!db || !roomId || !priorRow) return;
  const exp = String(priorRow.lease_expires_at || '').trim();
  const sigs = collectClaimLegacySignatures(
    priorRow.path_glob,
    priorRow.owner_agent,
    priorRow.task_scope,
    exp,
    priorRow.notes,
  );
  const upsert = db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');
  for (const sig of sigs) {
    const metaKey = `room_claim_lsig:${roomId}:${claimLegacySigHash(sig)}`;
    upsert.run(metaKey, JSON.stringify({ sig, exp }), now);
  }
}

function loadStoredLegacyClaimSignatures(prep, roomId, ownUntaggedSignatures, nowMs = Date.now()) {
  const ingestItem = (item) => {
    if (!item || typeof item.sig !== 'string' || !item.sig) return;
    const expMs = Date.parse(String(item.exp || ''));
    if (Number.isFinite(expMs) && expMs <= nowMs) return;
    for (const expanded of expandStoredLegacySignature(item.sig)) {
      ownUntaggedSignatures.add(expanded);
    }
  };
  const rawSigs = prep('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${roomId}`)?.value;
  if (typeof rawSigs === 'string' && rawSigs) {
    try {
      const parsedSigs = JSON.parse(rawSigs);
      if (Array.isArray(parsedSigs)) {
        for (const item of parsedSigs) ingestItem(item);
      }
    } catch {}
  }
  const { prefix, upper } = claimLegacySigPrefixRange(roomId);
  const perSigRows = prep('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper);
  for (const row of perSigRows) {
    if (!row?.key?.startsWith(prefix) || typeof row.value !== 'string' || !row.value) continue;
    try {
      ingestItem(JSON.parse(row.value));
    } catch {}
  }
}

function collectActiveUntaggedSigsFromMarkdown(markdownText) {
  const sigs = new Set();
  for (const line of String(markdownText || '').split(/\r?\n/)) {
    const parsed = parseClaimsTableRow(line);
    if (!parsed || parsed.status !== 'active' || parsed.originDbId) continue;
    const key = safeClaimMatchKey(parsed.pathGlob, parsed.ownerTag);
    for (const note of new Set([
      parsed.cleanNotes,
      cleanClaimNotes(parsed.cleanNotes),
      cleanLegacyUtf16TrimSliceNotes(parsed.cleanNotes),
    ])) {
      sigs.add(`${key}\0${parsed.expiresAt}\0${note}`);
    }
  }
  return sigs;
}

function pruneResolvedLegacyClaimSigsTx(rawPrepare, roomId, renderedClaimsText, now = new Date().toISOString()) {
  if (!roomId) return;
  const stillPresent = collectActiveUntaggedSigsFromMarkdown(renderedClaimsText);
  const legacyArrayKey = `room_claim_legacy_sigs:${roomId}`;
  const { prefix, upper } = claimLegacySigPrefixRange(roomId);
  if (stillPresent.size === 0) {
    rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(legacyArrayKey);
    rawPrepare('DELETE FROM hub_meta WHERE key >= ? AND key < ?').run(prefix, upper);
    return;
  }
  const nowMs = Date.now();
  const isStillNeeded = (item) => {
    if (!item || typeof item.sig !== 'string' || !item.sig) return false;
    const expMs = Date.parse(String(item.exp || ''));
    if (Number.isFinite(expMs) && expMs <= nowMs) return false;
    return expandStoredLegacySignature(item.sig).some((s) => stillPresent.has(s));
  };
  const legacyRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(legacyArrayKey)?.value;
  if (typeof legacyRaw === 'string' && legacyRaw) {
    let remaining = [];
    try {
      const parsed = JSON.parse(legacyRaw);
      if (Array.isArray(parsed)) {
        remaining = parsed.filter(isStillNeeded);
      }
    } catch {
      remaining = [];
    }
    if (remaining.length > 0) {
      rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run(legacyArrayKey, JSON.stringify(remaining), now);
    } else {
      rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(legacyArrayKey);
    }
  }
  const perSigRows = rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper);
  const delStmt = rawPrepare('DELETE FROM hub_meta WHERE key = ?');
  for (const row of perSigRows) {
    if (!row?.key?.startsWith(prefix)) continue;
    let keep = false;
    if (typeof row.value === 'string' && row.value) {
      try {
        keep = isStillNeeded(JSON.parse(row.value));
      } catch {
        keep = false;
      }
    }
    if (!keep) delStmt.run(row.key);
  }
}

function dirMovedLegacySigPrefixRange(realDir) {
  const h = canonicalDirHash16(realDir);
  return {
    prefix: `room_moved_dir_lsig:${h}:`,
    upper: `room_moved_dir_lsig:${h};`,
  };
}

function recordMovedDirLegacyClaimSigsTx(prep, priorRealDir, sigItems, now = new Date().toISOString()) {
  if (!prep || !priorRealDir || !Array.isArray(sigItems) || sigItems.length === 0) return;
  const dirCanon = canonicalDirKey(priorRealDir);
  const dirHash = canonicalDirHash16(priorRealDir);
  const upsert = prep('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');
  for (const item of sigItems) {
    if (!item || typeof item.sig !== 'string' || !item.sig) continue;
    const key = `room_moved_dir_lsig:${dirHash}:${claimLegacySigHash(item.sig)}`;
    upsert.run(key, JSON.stringify({ dir: dirCanon, sig: item.sig, exp: String(item.exp || '') }), now);
  }
}

function loadStoredDirMovedLegacyClaimSignatures(prep, realDir, ownUntaggedSignatures, nowMs = Date.now()) {
  if (!prep || !realDir) return;
  const dirCanon = canonicalDirKey(realDir);
  const { prefix, upper } = dirMovedLegacySigPrefixRange(realDir);
  const rows = prep('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper);
  for (const row of rows) {
    if (!row?.key?.startsWith(prefix) || typeof row.value !== 'string' || !row.value) continue;
    try {
      const parsed = JSON.parse(row.value);
      if (!parsed || parsed.dir !== dirCanon || typeof parsed.sig !== 'string' || !parsed.sig) continue;
      const expMs = Date.parse(String(parsed.exp || ''));
      if (Number.isFinite(expMs) && expMs <= nowMs) continue;
      for (const expanded of expandStoredLegacySignature(parsed.sig)) {
        ownUntaggedSignatures.add(expanded);
      }
    } catch {}
  }
}

function pruneResolvedDirMovedLegacyClaimSigsTx(rawPrepare, realDir, renderedClaimsText) {
  if (!rawPrepare || !realDir) return;
  const dirCanon = canonicalDirKey(realDir);
  const { prefix, upper } = dirMovedLegacySigPrefixRange(realDir);
  const stillPresent = collectActiveUntaggedSigsFromMarkdown(renderedClaimsText);
  const rows = rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper);
  if (rows.length === 0) return;
  const nowMs = Date.now();
  const delStmt = rawPrepare('DELETE FROM hub_meta WHERE key = ?');
  for (const row of rows) {
    if (!row?.key?.startsWith(prefix)) continue;
    let keep = false;
    if (stillPresent.size > 0 && typeof row.value === 'string' && row.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (parsed?.dir === dirCanon && typeof parsed.sig === 'string' && parsed.sig) {
          const expMs = Date.parse(String(parsed.exp || ''));
          if (!Number.isFinite(expMs) || expMs > nowMs) {
            keep = expandStoredLegacySignature(parsed.sig).some((s) => stillPresent.has(s));
          }
        }
      } catch {}
    }
    if (!keep) delStmt.run(row.key);
  }
}

function extractPreservedForeignActiveClaimRows(
  existingClaimsText,
  myDbId,
  ownUntaggedSignatures,
  nowMs = Date.now(),
) {
  if (!existingClaimsText) return [];
  const preserved = [];
  const seenLines = new Set();
  for (const rawLine of String(existingClaimsText).split(/\r?\n/)) {
    const parsed = parseClaimsTableRow(rawLine);
    if (!parsed || parsed.status !== 'active') continue;
    const expMs = Date.parse(parsed.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    if (parsed.originDbId !== null) {
      if (myDbId && parsed.originDbId === myDbId) continue;
      if (!seenLines.has(parsed.rawLine)) {
        seenLines.add(parsed.rawLine);
        preserved.push(parsed.rawLine);
      }
      continue;
    }
    const key = safeClaimMatchKey(parsed.pathGlob, parsed.ownerTag);
    const exactSig = `${key}\0${parsed.expiresAt}\0${cleanClaimNotes(parsed.cleanNotes)}`;
    if (ownUntaggedSignatures.has(exactSig)) continue;
    if (!seenLines.has(parsed.rawLine)) {
      seenLines.add(parsed.rawLine);
      preserved.push(parsed.rawLine);
    }
  }
  return preserved;
}

function findSameDirSiblingRoomIdsForClaims(
  prep,
  roomId,
  realDir,
  existingClaimsText = '',
  effectiveDbId = '',
  prebuiltIndex = null,
) {
  if (!realDir) return [];
  const siblingIds = new Set(findSameDirRoomIdsNoUnrelatedStat(prep, roomId, realDir, { includeSelf: false }, prebuiltIndex));
  if (existingClaimsText && effectiveDbId) {
    const observedClaimIds = new Set();
    for (const rawLine of String(existingClaimsText).split(/\r?\n/)) {
      const parsed = parseClaimsTableRow(rawLine);
      if (parsed && parsed.originDbId === effectiveDbId && parsed.originClaimId) {
        observedClaimIds.add(parsed.originClaimId);
      }
    }
    if (observedClaimIds.size > 0) {
      const ids = [...observedClaimIds];
      const CHUNK_SIZE = 400;
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(', ');
        const rows = prep(`
          SELECT DISTINCT cr.room_id, cr.room_dir
          FROM room_claims rc
          JOIN collab_rooms cr ON cr.room_id = rc.room_id
          WHERE rc.claim_id IN (${ph}) AND cr.room_id != ?
        `).all(...chunk, roomId);
        for (const r of rows) {
          if (!r?.room_id || siblingIds.has(r.room_id) || !r?.room_dir) continue;
          if (sameCanonicalDir(r.room_dir, realDir)) {
            siblingIds.add(r.room_id);
            continue;
          }
          try {
            const rReal = safeRoomRealDir(r.room_dir);
            if (rReal && sameCanonicalDir(rReal, realDir)) siblingIds.add(r.room_id);
          } catch {}
        }
      }
    }
  }
  return [...siblingIds];
}

function renderClaimsMarkdown(db, room, prepareFn = null, { existingClaimsText = '', dbId = '', realDir = '', sameDirIndex = null } = {}) {
  const prep = prepareFn || db.prepare.bind(db);
  const effectiveDbId = dbId || (db && !db.isTransaction ? getDbInstanceId(db) : '');
  let effectiveRealDir = realDir;
  if (!effectiveRealDir && room?.room_dir) {
    try {
      effectiveRealDir = safeRoomRealDir(room.room_dir) || room.room_dir;
    } catch {
      effectiveRealDir = room.room_dir;
    }
  }
  const siblingRoomIds = effectiveRealDir
    ? findSameDirSiblingRoomIdsForClaims(prep, room.room_id, effectiveRealDir, existingClaimsText, effectiveDbId, sameDirIndex)
    : [];
  const activeClaims = prep(`
    SELECT * FROM room_claims
    WHERE room_id = ? AND status = 'active'
    ORDER BY updated_at DESC, claim_id ASC
  `).all(room.room_id);
  const siblingActiveClaims = [];
  if (siblingRoomIds.length > 0) {
    const nowIso = new Date().toISOString();
    const CHUNK_SIZE = 400;
    for (let i = 0; i < siblingRoomIds.length; i += CHUNK_SIZE) {
      const chunk = siblingRoomIds.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '?').join(', ');
      const rows = prep(`
        SELECT * FROM room_claims
        WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at > ?
        ORDER BY updated_at DESC, claim_id ASC
      `).all(...chunk, nowIso);
      for (const r of rows) siblingActiveClaims.push(r);
    }
  }
  const mergedActiveClaims = [...activeClaims, ...siblingActiveClaims].sort((a, b) => {
    const cmpTime = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    if (cmpTime !== 0) return cmpTime;
    return String(a.claim_id || '').localeCompare(String(b.claim_id || ''));
  });
  const allDirRoomIds = [room.room_id, ...siblingRoomIds];
  let inactiveClaims = [];
  if (allDirRoomIds.length === 1) {
    inactiveClaims = prep(`
      SELECT * FROM room_claims
      WHERE room_id = ? AND status != 'active'
      ORDER BY CASE status WHEN 'expired' THEN 0 ELSE 1 END, updated_at DESC, claim_id ASC
      LIMIT 60
    `).all(room.room_id);
  } else {
    const collectedInactive = [];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < allDirRoomIds.length; i += CHUNK_SIZE) {
      const chunk = allDirRoomIds.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '?').join(', ');
      const rows = prep(`
        SELECT * FROM room_claims
        WHERE room_id IN (${ph}) AND status != 'active'
        ORDER BY CASE status WHEN 'expired' THEN 0 ELSE 1 END, updated_at DESC, claim_id ASC
        LIMIT 60
      `).all(...chunk);
      for (const r of rows) collectedInactive.push(r);
    }
    collectedInactive.sort((a, b) => {
      const aExp = a.status === 'expired' ? 0 : 1;
      const bExp = b.status === 'expired' ? 0 : 1;
      if (aExp !== bExp) return aExp - bExp;
      const cmpTime = String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      if (cmpTime !== 0) return cmpTime;
      return String(a.claim_id || '').localeCompare(String(b.claim_id || ''));
    });
    inactiveClaims = collectedInactive.slice(0, 60);
  }

  let preservedForeignRows = [];
  if (existingClaimsText) {
    const ownUntaggedSignatures = new Set();
    const CHUNK_SIZE = 400;
    for (let i = 0; i < allDirRoomIds.length; i += CHUNK_SIZE) {
      const chunk = allDirRoomIds.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '?').join(', ');
      const allOwn = prep(`SELECT path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims WHERE room_id IN (${ph})`).all(...chunk);
      for (const r of allOwn) {
        for (const sig of collectClaimLegacySignatures(r.path_glob, r.owner_agent, r.task_scope, r.lease_expires_at, r.notes)) {
          ownUntaggedSignatures.add(sig);
        }
      }
    }
    const nowMs = Date.now();
    for (const rid of allDirRoomIds) {
      loadStoredLegacyClaimSignatures(prep, rid, ownUntaggedSignatures, nowMs);
    }
    if (effectiveRealDir) {
      loadStoredDirMovedLegacyClaimSignatures(prep, effectiveRealDir, ownUntaggedSignatures, nowMs);
    }
    preservedForeignRows = extractPreservedForeignActiveClaimRows(
      existingClaimsText,
      effectiveDbId,
      ownUntaggedSignatures,
    );
  }

  const formatClaimRow = (c) => {
    const ownerTag = c.task_scope ? `${c.owner_agent} (${c.task_scope})` : c.owner_agent;
    const cleanNotes = cleanClaimNotes(c.notes);
    const originTag = formatClaimOriginTag(effectiveDbId, c.claim_id);
    const notesCell = cleanNotes ? (originTag ? `${cleanNotes} ${originTag}` : cleanNotes) : originTag;
    return `| ${formatMarkdownCodeSpan(c.path_glob)} | ${formatMarkdownCodeSpan(ownerTag)} | ${c.lease_expires_at} | ${c.status} | ${notesCell} |`;
  };
  const ownActiveRows = mergedActiveClaims.map(formatClaimRow);
  const ownInactiveRows = inactiveClaims.map(formatClaimRow);

  const combinedRows = [];
  const seenRendered = new Set();
  for (const line of [...ownActiveRows, ...preservedForeignRows, ...ownInactiveRows]) {
    if (!seenRendered.has(line)) {
      seenRendered.add(line);
      combinedRows.push(line);
    }
  }
  const rows = combinedRows.length > 0
    ? combinedRows
    : [`| \`ROOM-LOG.md\` | \`collab-hub\` | — | append-only | No active exclusive path claims |`];
  return [
    `# Active File & Zone Claims — ${room.name}`,
    '',
    '> Synced automatically from CollabHub SQLite `room_claims`. Expired leases are reclaimed automatically.',
    '',
    '| Path / Zone | Owner Agent | Lease Expires (ISO) | Status | Notes |',
    '|---|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

function formatLegacyRoomLogLine({ createdAt, actor, kind, message }) {
  return `- \`${createdAt}\` [${actor}] (${kind}) ${message}`;
}

function formatTaggedRoomLogLine({ dbId, id, createdAt, actor, kind, message }) {
  const tag = dbId ? `${dbId}:${id}` : `${id}`;
  return `${formatLegacyRoomLogLine({ createdAt, actor, kind, message })} <!-- room_log_id:${tag} -->`;
}

function sameCanonicalDir(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function readFdExact(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (!n || n <= 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

function readSavedRoomLogAnchor(rawPrepare, roomId) {
  const raw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_anchor:${roomId}`)?.value;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { malformed: true };
    const size = Number(parsed.size);
    const headLen = Number(parsed.headLen);
    const tailOffset = Number(parsed.tailOffset);
    const tailLen = Number(parsed.tailLen);
    if (
      !Number.isSafeInteger(size) || size <= 0
      || !Number.isSafeInteger(headLen) || headLen <= 0 || headLen > ROOM_LOG_ANCHOR_BYTES || headLen > size
      || typeof parsed.headSha256 !== 'string' || parsed.headSha256.length !== 64
      || !Number.isSafeInteger(tailOffset) || tailOffset < 0 || tailOffset > size
      || !Number.isSafeInteger(tailLen) || tailLen <= 0 || tailLen > ROOM_LOG_ANCHOR_BYTES || tailOffset + tailLen > size
      || typeof parsed.tailSha256 !== 'string' || parsed.tailSha256.length !== 64
    ) {
      return { malformed: true };
    }
    return {
      malformed: false,
      size,
      headLen,
      headSha256: parsed.headSha256,
      tailOffset,
      tailLen,
      tailSha256: parsed.tailSha256,
    };
  } catch {
    return { malformed: true };
  }
}

function computeRoomLogAnchorFromFile(logPath, limitSize = null) {
  if (!pathExistsNoFollow(logPath)) return null;
  const st = fs.lstatSync(logPath);
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const fd = fs.openSync(logPath, 'r');
  try {
    const actualSize = Number(fs.fstatSync(fd).size || 0);
    const bounded = limitSize !== null && limitSize !== undefined
      ? Math.min(actualSize, Number(limitSize))
      : actualSize;
    const fileSize = bounded;
    if (!Number.isFinite(fileSize) || fileSize <= 0) return null;
    const headLen = Math.min(fileSize, ROOM_LOG_ANCHOR_BYTES);
    const headBuf = readFdExact(fd, 0, headLen);
    if (headBuf.length !== headLen) return null;
    const tailOffset = Math.max(0, fileSize - ROOM_LOG_ANCHOR_BYTES);
    const tailLen = fileSize - tailOffset;
    let tailBuf;
    if (tailOffset === 0 && tailLen === headLen) {
      tailBuf = headBuf;
    } else {
      tailBuf = readFdExact(fd, tailOffset, tailLen);
      if (tailBuf.length !== tailLen) return null;
    }
    return {
      size: fileSize,
      headLen,
      headSha256: sha256Hex(headBuf),
      tailOffset,
      tailLen,
      tailSha256: sha256Hex(tailBuf),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function computeUpdatedAnchorInMemory({ logPath, prevHeadBuf, prevTailBuf, prevSize, appendedChunks }) {
  const appendedBuf = appendedChunks.length > 0 ? Buffer.concat(appendedChunks) : Buffer.alloc(0);
  const finalSize = prevSize + appendedBuf.length;
  if (finalSize <= 0) return null;
  const needHeadLen = Math.min(finalSize, ROOM_LOG_ANCHOR_BYTES);
  let headBuf = null;
  if (prevHeadBuf && prevHeadBuf.length >= needHeadLen) {
    headBuf = prevHeadBuf.subarray(0, needHeadLen);
  } else if (prevSize < ROOM_LOG_ANCHOR_BYTES && prevHeadBuf && prevHeadBuf.length === prevSize) {
    const combinedHead = appendedBuf.length > 0 ? Buffer.concat([prevHeadBuf, appendedBuf]) : prevHeadBuf;
    if (combinedHead.length >= needHeadLen) {
      headBuf = combinedHead.subarray(0, needHeadLen);
    }
  }
  const needTailLen = Math.min(finalSize, ROOM_LOG_ANCHOR_BYTES);
  let tailBuf = null;
  if (prevTailBuf && prevTailBuf.length + appendedBuf.length >= needTailLen) {
    const combinedTail = appendedBuf.length > 0 ? Buffer.concat([prevTailBuf, appendedBuf]) : prevTailBuf;
    tailBuf = combinedTail.subarray(combinedTail.length - needTailLen);
  }
  if (!headBuf || !tailBuf) {
    return computeRoomLogAnchorFromFile(logPath);
  }
  return {
    size: finalSize,
    headLen: headBuf.length,
    headSha256: sha256Hex(headBuf),
    tailOffset: finalSize - tailBuf.length,
    tailLen: tailBuf.length,
    tailSha256: sha256Hex(tailBuf),
  };
}

function readSavedRoomLogVerifiedScan(rawPrepare, roomId) {
  const raw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_verified_scan:${roomId}`)?.value;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const size = Number(parsed.size);
    const anchorSize = Number(parsed.anchorSize);
    const tailOffset = Number(parsed.tailOffset);
    const tailLen = Number(parsed.tailLen);
    if (
      !Number.isSafeInteger(size) || size <= 0
      || typeof parsed.fileGen !== 'string'
      || !Number.isSafeInteger(anchorSize) || anchorSize <= 0
      || typeof parsed.anchorTailSha256 !== 'string' || parsed.anchorTailSha256.length !== 64
      || !Number.isSafeInteger(tailOffset) || tailOffset < 0 || tailOffset > size
      || !Number.isSafeInteger(tailLen) || tailLen <= 0 || tailLen > ROOM_LOG_ANCHOR_BYTES || tailOffset + tailLen > size
      || typeof parsed.tailSha256 !== 'string' || parsed.tailSha256.length !== 64
    ) {
      return null;
    }
    return {
      size,
      fileGen: parsed.fileGen,
      anchorSize,
      anchorTailSha256: parsed.anchorTailSha256,
      tailOffset,
      tailLen,
      tailSha256: parsed.tailSha256,
    };
  } catch {
    return null;
  }
}

/** Read atomic generation marker and bounded head/tail anchor (plus optional scan watermark) in one openSync. */
function inspectRoomLogHeaderAndAnchor(rawPrepare, roomId, logPath, { includeVerifiedScan = false } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(logPath, 'r');
    const currentSize = Number(fs.fstatSync(fd).size || 0);
    const headReadLen = Math.min(currentSize, ROOM_LOG_ANCHOR_BYTES);
    const headBuf = readFdExact(fd, 0, headReadLen);
    let fileGen = '';
    if (headBuf.length > 0) {
      const headText = headBuf.toString('utf8');
      for (const line of headText.split(/\r?\n/)) {
        const m = line.trimEnd().match(ROOM_LOG_GEN_LINE_RE);
        if (m) {
          fileGen = m[1];
          break;
        }
      }
    }
    const savedAnchor = roomId ? readSavedRoomLogAnchor(rawPrepare, roomId) : null;
    let anchorMatches = true;
    if (savedAnchor) {
      if (savedAnchor.malformed || currentSize < savedAnchor.size || headBuf.length < savedAnchor.headLen) {
        anchorMatches = false;
      } else if (sha256Hex(headBuf.subarray(0, savedAnchor.headLen)) !== savedAnchor.headSha256) {
        anchorMatches = false;
      } else {
        const endOffset = savedAnchor.tailOffset + savedAnchor.tailLen;
        const tailSlice = endOffset <= headBuf.length
          ? headBuf.subarray(savedAnchor.tailOffset, endOffset)
          : readFdExact(fd, savedAnchor.tailOffset, savedAnchor.tailLen);
        if (!tailSlice || tailSlice.length !== savedAnchor.tailLen || sha256Hex(tailSlice) !== savedAnchor.tailSha256) {
          anchorMatches = false;
        }
      }
    }
    let verifiedScanSize = 0;
    if (includeVerifiedScan && roomId && anchorMatches && savedAnchor && !savedAnchor.malformed) {
      const savedScan = readSavedRoomLogVerifiedScan(rawPrepare, roomId);
      if (
        savedScan
        && savedScan.fileGen === fileGen
        && savedScan.anchorSize === savedAnchor.size
        && savedScan.anchorTailSha256 === savedAnchor.tailSha256
        && currentSize >= savedScan.size
      ) {
        const scanEnd = savedScan.tailOffset + savedScan.tailLen;
        const scanTailSlice = scanEnd <= headBuf.length
          ? headBuf.subarray(savedScan.tailOffset, scanEnd)
          : readFdExact(fd, savedScan.tailOffset, savedScan.tailLen);
        if (scanTailSlice && scanTailSlice.length === savedScan.tailLen && sha256Hex(scanTailSlice) === savedScan.tailSha256) {
          verifiedScanSize = savedScan.size;
        }
      }
    }
    return { currentSize, fileGen, headBuf, savedAnchor, anchorMatches, verifiedScanSize };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { currentSize: 0, fileGen: '', headBuf: Buffer.alloc(0), savedAnchor: null, anchorMatches: true, verifiedScanSize: 0 };
    }
    throw err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseLegacyLockContent(rawContent, st) {
  let parsed = null;
  try {
    parsed = rawContent.trim() ? JSON.parse(rawContent) : null;
  } catch {
    parsed = null;
  }
  const released = Boolean(parsed && typeof parsed === 'object' && parsed.released === true);
  const lockPid = parsed && typeof parsed === 'object' ? Number(parsed.pid || 0) : 0;
  const lockToken = parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && parsed.token
    ? parsed.token
    : null;
  const ageMs = Date.now() - Number(st?.mtimeMs || 0);
  let stale = false;
  if (released || (lockToken && UNRELEASED_BARRIER_TOKENS.has(lockToken))) {
    stale = true;
  } else if (Number.isSafeInteger(lockPid) && lockPid > 0) {
    stale = !isProcessAlive(lockPid);
  } else {
    stale = ageMs > 5000;
  }
  return { exists: true, busy: false, st, rawContent, parsed, lockPid, lockToken, released, stale };
}

function inspectLegacyLockFile(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, stale: false, busy: false };
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') {
      return { exists: true, stale: false, busy: true };
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Security rule: ${path.basename(targetPath)} must not be a symlink`);
  }
  if (st.isDirectory()) return { exists: true, isDir: true, stale: false, busy: false, st };
  let rawContent = '';
  try {
    rawContent = fs.readFileSync(targetPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, stale: false, busy: false };
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') {
      return { exists: true, stale: false, busy: true };
    }
    throw err;
  }
  return parseLegacyLockContent(rawContent, st);
}

function matchesLegacyGeneration(expected, current) {
  if (!expected || !current || !current.exists || current.busy) return false;
  if (expected.lockToken !== null) {
    return current.lockToken === expected.lockToken && current.lockPid === expected.lockPid;
  }
  return current.rawContent === expected.rawContent && Number(current.st?.mtimeMs || 0) === Number(expected.st?.mtimeMs || 0);
}

/** Drain check for legacy R22 O_EXCL lock files held by still-live processes; never calls unlinkSync. */
function isLegacyLockHeldByLiveProcess(legacyLockPath) {
  const obs = inspectLegacyLockFile(legacyLockPath);
  return Boolean(obs.exists && (obs.busy || !obs.stale));
}

function releaseBarrierTokenFile(targetPath, ownerToken, { maxAttempts = 6, retryDelayMs = 5, scheduleRetryOnFail = true } = {}) {
  const isTransientFsErr = (err) => err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';
  let sawTransientFailure = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isSymbolicLink()) {
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      if (!raw.trim()) {
        sawTransientFailure = true;
        if (attempt < maxAttempts - 1 && retryDelayMs > 0) {
          Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs);
          continue;
        }
        break;
      }
      let cur = null;
      try {
        cur = JSON.parse(raw);
      } catch {
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
      if (!cur || typeof cur !== 'object' || cur.token !== ownerToken || cur.released === true) {
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
      try {
        fs.unlinkSync(targetPath);
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      } catch (unlinkErr) {
        if (unlinkErr?.code === 'ENOENT') {
          clearUnreleasedBarrierToken(ownerToken);
          return true;
        }
        if (attempt < maxAttempts - 1 && isTransientFsErr(unlinkErr)) {
          sawTransientFailure = true;
          if (retryDelayMs > 0) Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs);
          continue;
        }
        if (isTransientFsErr(unlinkErr)) sawTransientFailure = true;
        if (fs.lstatSync(targetPath).isSymbolicLink()) {
          clearUnreleasedBarrierToken(ownerToken);
          return true;
        }
        const releasedPayload = JSON.stringify({
          pid: 0,
          released: true,
          token: ownerToken,
          released_at: new Date().toISOString(),
        });
        fs.writeFileSync(targetPath, releasedPayload, 'utf8');
        try {
          const past = new Date(Date.now() - 60000);
          fs.utimesSync(targetPath, past, past);
        } catch {}
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
    } catch (err) {
      if (err?.code === 'ENOENT') {
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
      if (isTransientFsErr(err)) {
        sawTransientFailure = true;
        if (attempt < maxAttempts - 1) {
          if (retryDelayMs > 0) Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, retryDelayMs);
          continue;
        }
      } else {
        clearUnreleasedBarrierToken(ownerToken);
        return true;
      }
    }
  }

  if (!sawTransientFailure) {
    clearUnreleasedBarrierToken(ownerToken);
    return true;
  }

  UNRELEASED_BARRIER_TOKENS.add(ownerToken);
  if (UNRELEASED_BARRIER_TOKENS.size > 4096) {
    const oldest = UNRELEASED_BARRIER_TOKENS.values().next().value;
    if (oldest !== undefined) clearUnreleasedBarrierToken(oldest);
  }
  if (scheduleRetryOnFail && !UNRELEASED_BARRIER_RETRY_TIMERS.has(ownerToken)) {
    let delayMs = 25;
    const scheduleNext = (ms) => {
      if (!UNRELEASED_BARRIER_TOKENS.has(ownerToken)) {
        UNRELEASED_BARRIER_RETRY_TIMERS.delete(ownerToken);
        return;
      }
      const timer = setTimeout(() => {
        UNRELEASED_BARRIER_RETRY_TIMERS.delete(ownerToken);
        if (!UNRELEASED_BARRIER_TOKENS.has(ownerToken)) return;
        const done = releaseBarrierTokenFile(targetPath, ownerToken, {
          maxAttempts: 1,
          retryDelayMs: 0,
          scheduleRetryOnFail: false,
        });
        if (!done && UNRELEASED_BARRIER_TOKENS.has(ownerToken)) {
          delayMs = Math.min(250, delayMs * 2);
          scheduleNext(delayMs);
        }
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      UNRELEASED_BARRIER_RETRY_TIMERS.set(ownerToken, timer);
    };
    scheduleNext(delayMs);
  }
  return false;
}

/**
 * OS-enforced cross-process & same-PID worker_threads exclusive lock via SQLite BEGIN EXCLUSIVE.
 * Enforces PRAGMA journal_mode = PERSIST on every connection, mirrors ownership onto the legacy
 * .lock barrier file using R22 .reap + .reap.guard generation verification for stale cleanup and
 * capped-backoff retry-backed released:true fallback on release EPERM/EBUSY, and releases
 * .lock.db via ROLLBACK + close().
 */
function withRoomFileLock(realDir, lockName, fn, { timeoutMs = 8000 } = {}) {
  const legacyLockPath = path.join(realDir, lockName);
  const reapPath = `${legacyLockPath}.reap`;
  const reapGuardPath = `${reapPath}.guard`;
  const lockDbPath = path.join(realDir, `${lockName}.db`);
  const guardedPaths = [
    legacyLockPath,
    reapPath,
    reapGuardPath,
    lockDbPath,
    `${lockDbPath}-journal`,
    `${lockDbPath}-wal`,
    `${lockDbPath}-shm`,
  ];
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 8000);
  const makeBusyErr = () => Object.assign(new Error(`EBUSY: timed out waiting for ${lockName}`), { code: 'EBUSY' });
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw makeBusyErr();
  };
  const sleepBackoff = (ms = 10) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw makeBusyErr();
    Atomics.wait(LOCK_SLEEP_VIEW, 0, 0, Math.min(ms, remaining));
    checkDeadline();
  };
  const assertSafeLockPaths = () => {
    for (const p of guardedPaths) {
      let st;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      const base = path.basename(p);
      if (st.isSymbolicLink()) {
        throw new Error(`Security rule: ${base} must not be a symlink`);
      }
      if (p === lockDbPath && st.isDirectory()) {
        throw new Error(`Security rule: ${base} must not be a directory`);
      }
    }
  };
  const isSqliteBusy = (err) => {
    const errcode = Number(err?.errcode || 0);
    const msg = String(err?.message || '').toLowerCase();
    return errcode === 5
      || errcode === 6
      || msg.includes('database is locked')
      || msg.includes('database table is locked')
      || err?.code === 'EBUSY'
      || err?.code === 'EPERM'
      || err?.code === 'EACCES';
  };
  const acquireLegacyBarrier = (legacyToken) => {
    const payload = JSON.stringify({
      pid: process.pid,
      token: legacyToken,
      protocol: 'v3.2-sqlite',
      acquired_at: new Date().toISOString(),
    });
    const tryExclCreate = (targetPath, body) => {
      let fd = null;
      try {
        fd = fs.openSync(targetPath, 'wx');
        fs.writeSync(fd, body);
        fs.closeSync(fd);
        fd = null;
        return { ok: true };
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
          try { fs.unlinkSync(targetPath); } catch {}
        }
        return { ok: false, code: err?.code || null, error: err };
      }
    };
    const takeOverStaleGuardViaFd = (guardPath, guardToken, guardPayload, expectedObs) => {
      let preSt;
      try {
        preSt = fs.lstatSync(guardPath);
      } catch (err) {
        if (err?.code === 'ENOENT') return tryExclCreate(guardPath, guardPayload).ok;
        if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') return false;
        throw err;
      }
      if (preSt.isSymbolicLink()) {
        throw new Error(`Security rule: ${path.basename(guardPath)} must not be a symlink`);
      }
      if (preSt.isDirectory()) return false;

      const openFlags = fs.constants.O_RDWR | (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
      let fd = null;
      try {
        fd = fs.openSync(guardPath, openFlags);
      } catch (err) {
        if (err?.code === 'ENOENT') return tryExclCreate(guardPath, guardPayload).ok;
        if (err?.code === 'ELOOP') {
          throw new Error(`Security rule: ${path.basename(guardPath)} must not be a symlink`);
        }
        if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') return false;
        throw err;
      }
      try {
        const fst = fs.fstatSync(fd);
        const readCap = Math.min(Math.max(Number(fst.size || 0), 1), 65536);
        const readBuf = Buffer.allocUnsafe(readCap);
        let totalRead = 0;
        while (totalRead < readCap) {
          const n = fs.readSync(fd, readBuf, totalRead, readCap - totalRead, totalRead);
          if (!n || n <= 0) break;
          totalRead += n;
        }
        const fdRaw = readBuf.subarray(0, totalRead).toString('utf8');
        const fdObs = parseLegacyLockContent(fdRaw, fst);
        if (!fdObs.stale || !matchesLegacyGeneration(expectedObs, fdObs)) {
          return false;
        }
        const writeBuf = Buffer.from(guardPayload, 'utf8');
        fs.ftruncateSync(fd, 0);
        let written = 0;
        while (written < writeBuf.length) {
          written += fs.writeSync(fd, writeBuf, written, writeBuf.length - written, written);
        }
        fs.closeSync(fd);
        fd = null;
        if (fdObs.lockToken) clearUnreleasedBarrierToken(fdObs.lockToken);
      } catch (err) {
        if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY') return false;
        throw err;
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
      }
      const verify = inspectLegacyLockFile(guardPath);
      return Boolean(verify.exists && !verify.busy && verify.lockToken === guardToken);
    };

    const observedPre = inspectLegacyLockFile(legacyLockPath);
    if (observedPre.exists && (observedPre.busy || !observedPre.stale)) return false;

    const first = tryExclCreate(legacyLockPath, payload);
    if (first.ok) return true;
    if (first.code === 'EPERM' || first.code === 'EACCES' || first.code === 'EBUSY') return false;
    if (first.code !== 'EEXIST') throw first.error;

    const observed = inspectLegacyLockFile(legacyLockPath);
    if (!observed.exists) return tryExclCreate(legacyLockPath, payload).ok;
    if (observed.busy || !observed.stale) return false;

    const reapToken = randomUUID();
    const reapPayload = JSON.stringify({ pid: process.pid, token: reapToken, acquired_at: new Date().toISOString() });
    let reapAcq = tryExclCreate(reapPath, reapPayload);
    if (!reapAcq.ok) {
      if (reapAcq.code === 'EPERM' || reapAcq.code === 'EACCES' || reapAcq.code === 'EBUSY') return false;
      if (reapAcq.code !== 'EEXIST') throw reapAcq.error;

      const reapObs = inspectLegacyLockFile(reapPath);
      if (!reapObs.exists) {
        reapAcq = tryExclCreate(reapPath, reapPayload);
        if (!reapAcq.ok) return false;
      } else if (reapObs.busy || !reapObs.stale) {
        return false;
      } else {
        // Reap stale predecessor .reap inside R22-compatible .reap.guard mutual exclusion
        const guardToken = randomUUID();
        const guardPayload = JSON.stringify({ pid: process.pid, token: guardToken, acquired_at: new Date().toISOString() });
        const guardAcq = tryExclCreate(reapGuardPath, guardPayload);
        let guardOwned = guardAcq.ok;
        if (!guardOwned) {
          if (guardAcq.code === 'EPERM' || guardAcq.code === 'EACCES' || guardAcq.code === 'EBUSY') return false;
          if (guardAcq.code !== 'EEXIST') throw guardAcq.error;
          const guardObs = inspectLegacyLockFile(reapGuardPath);
          if (!guardObs.exists) {
            guardOwned = tryExclCreate(reapGuardPath, guardPayload).ok;
          } else if (guardObs.busy || !guardObs.stale) {
            return false;
          } else {
            guardOwned = takeOverStaleGuardViaFd(reapGuardPath, guardToken, guardPayload, guardObs);
          }
        }
        if (!guardOwned) return false;

        let reapCleaned = false;
        let reapAcquiredDirect = false;
        try {
          const reapCur = inspectLegacyLockFile(reapPath);
          if (!reapCur.exists) {
            reapCleaned = true;
          } else if (!reapCur.busy && reapCur.stale && matchesLegacyGeneration(reapObs, reapCur)) {
            try {
              fs.unlinkSync(reapPath);
              if (reapCur.lockToken) clearUnreleasedBarrierToken(reapCur.lockToken);
              reapCleaned = true;
            } catch (unlinkReapErr) {
              if (unlinkReapErr?.code === 'ENOENT') {
                if (reapCur.lockToken) clearUnreleasedBarrierToken(reapCur.lockToken);
                reapCleaned = true;
              } else if (unlinkReapErr?.code === 'EPERM' || unlinkReapErr?.code === 'EACCES' || unlinkReapErr?.code === 'EBUSY') {
                const reapCur2 = inspectLegacyLockFile(reapPath);
                if (!reapCur2.busy && reapCur2.stale && matchesLegacyGeneration(reapObs, reapCur2)) {
                  if (fs.lstatSync(reapPath).isSymbolicLink()) {
                    throw new Error(`Security rule: ${path.basename(reapPath)} must not be a symlink`);
                  }
                  fs.writeFileSync(reapPath, reapPayload, 'utf8');
                  if (reapCur2.lockToken) clearUnreleasedBarrierToken(reapCur2.lockToken);
                  reapCleaned = true;
                  reapAcquiredDirect = true;
                }
              } else {
                throw unlinkReapErr;
              }
            }
          }
        } finally {
          releaseBarrierTokenFile(reapGuardPath, guardToken, { maxAttempts: 4, retryDelayMs: 5, scheduleRetryOnFail: true });
        }

        if (!reapCleaned) return false;
        if (!reapAcquiredDirect) {
          reapAcq = tryExclCreate(reapPath, reapPayload);
          if (!reapAcq.ok) return false;
        }
      }
    }

    let reapOutcome = { reapDone: false, acquiredDirect: false };
    try {
      const current = inspectLegacyLockFile(legacyLockPath);
      if (!current.exists) {
        reapOutcome = { reapDone: true, acquiredDirect: false };
      } else if (current.busy || !current.stale || !matchesLegacyGeneration(observed, current)) {
        reapOutcome = { reapDone: false, acquiredDirect: false };
      } else {
        try {
          fs.unlinkSync(legacyLockPath);
          if (current.lockToken) clearUnreleasedBarrierToken(current.lockToken);
          reapOutcome = { reapDone: true, acquiredDirect: false };
        } catch (unlinkErr) {
          if (unlinkErr?.code === 'ENOENT') {
            if (current.lockToken) clearUnreleasedBarrierToken(current.lockToken);
            reapOutcome = { reapDone: true, acquiredDirect: false };
          } else if (unlinkErr?.code === 'EPERM' || unlinkErr?.code === 'EACCES' || unlinkErr?.code === 'EBUSY') {
            const cur2 = inspectLegacyLockFile(legacyLockPath);
            if (!cur2.busy && cur2.stale && matchesLegacyGeneration(observed, cur2)) {
              if (fs.lstatSync(legacyLockPath).isSymbolicLink()) {
                throw new Error(`Security rule: ${path.basename(legacyLockPath)} must not be a symlink`);
              }
              fs.writeFileSync(legacyLockPath, payload, 'utf8');
              if (cur2.lockToken) clearUnreleasedBarrierToken(cur2.lockToken);
              reapOutcome = { reapDone: true, acquiredDirect: true };
            }
          } else {
            throw unlinkErr;
          }
        }
      }
    } finally {
      releaseBarrierTokenFile(reapPath, reapToken, { maxAttempts: 4, retryDelayMs: 5, scheduleRetryOnFail: true });
    }

    if (!reapOutcome.reapDone) return false;
    if (reapOutcome.acquiredDirect) return true;
    const retry = tryExclCreate(legacyLockPath, payload);
    if (retry.ok) return true;
    if (retry.code === 'EEXIST' || retry.code === 'EPERM' || retry.code === 'EACCES' || retry.code === 'EBUSY') {
      return false;
    }
    throw retry.error;
  };

  const legacyToken = randomUUID();
  let legacyAcquired = false;
  let lockDb = null;
  let persistApplied = false;
  let inTx = false;

  try {
    while (true) {
      checkDeadline();
      assertSafeLockPaths();
      try {
        if (!lockDb) {
          lockDb = new DatabaseSync(lockDbPath);
          lockDb.exec('PRAGMA busy_timeout = 0;');
        }
        if (!persistApplied) {
          const jmRow = lockDb.prepare('PRAGMA journal_mode = PERSIST;').get();
          if (String(jmRow?.journal_mode || '').toLowerCase() !== 'persist') {
            throw new Error(`Failed to enforce PERSIST journal_mode on ${lockName}.db`);
          }
          persistApplied = true;
        }
        let needsInit = !fs.existsSync(lockDbPath) || Number(fs.statSync(lockDbPath).size || 0) === 0;
        if (!needsInit) {
          lockDb.exec('BEGIN EXCLUSIVE;');
          inTx = true;
          try {
            const row = lockDb.prepare('SELECT id FROM _lock WHERE id = 1').get();
            if (!row) {
              lockDb.exec('INSERT OR IGNORE INTO _lock (id) VALUES (1);');
              lockDb.exec('COMMIT;');
              inTx = false;
              continue;
            }
          } catch (queryErr) {
            if (String(queryErr?.message || '').toLowerCase().includes('no such table')) {
              lockDb.exec('ROLLBACK;');
              inTx = false;
              needsInit = true;
            } else {
              throw queryErr;
            }
          }
        }
        if (needsInit) {
          lockDb.exec('BEGIN EXCLUSIVE;');
          inTx = true;
          lockDb.exec('CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL DEFAULT 0);');
          lockDb.exec('INSERT OR IGNORE INTO _lock (id) VALUES (1);');
          lockDb.exec('COMMIT;');
          inTx = false;
          continue;
        }
        if (!acquireLegacyBarrier(legacyToken)) {
          lockDb.exec('ROLLBACK;');
          inTx = false;
          sleepBackoff(10);
          continue;
        }
        legacyAcquired = true;
        break;
      } catch (err) {
        if (inTx) {
          try { lockDb.exec('ROLLBACK;'); } catch {}
          inTx = false;
        }
        if (err?.message?.startsWith('Security rule:') || !isSqliteBusy(err)) {
          throw err;
        }
        sleepBackoff(10);
      }
    }

    return fn();
  } finally {
    if (legacyAcquired) {
      releaseBarrierTokenFile(legacyLockPath, legacyToken);
    }
    if (lockDb) {
      if (inTx) {
        try { lockDb.exec('ROLLBACK;'); } catch {}
      }
      try { lockDb.close(); } catch {}
    }
  }
}

function readExactSliceUtf8(fd, offset, length) {
  if (length <= 0) return { text: '', rawBuf: Buffer.alloc(0), lastByte: null, firstByte: null, bytesRead: 0 };
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (!n || n <= 0) break;
    totalRead += n;
  }
  if (totalRead <= 0) return { text: '', rawBuf: Buffer.alloc(0), lastByte: null, firstByte: null, bytesRead: 0 };
  const rawBuf = buf.subarray(0, totalRead);
  return {
    text: rawBuf.toString('utf8'),
    rawBuf,
    firstByte: rawBuf[0],
    lastByte: rawBuf[totalRead - 1],
    bytesRead: totalRead,
  };
}

function initRoomLogTailState(roomDir, myDbId, { exactBatchBytes = 0, lastSyncedSize = 0, checkHeadSystemInit = false } = {}) {
  const realDir = safeRoomRealDir(roomDir);
  if (!realDir) return { ok: false, reason: 'missing_dir', error: null };
  const logPath = path.join(realDir, 'ROOM-LOG.md');
  if (fs.existsSync(logPath) && fs.lstatSync(logPath).isSymbolicLink()) {
    return { ok: false, reason: 'symlink', error: null };
  }
  const presentById = new Map();
  const observedOwnTags = new Map();
  const grownOwnTags = new Map();
  let needsLeadingNewline = false;
  let hasUntaggedSystemInit = false;
  let fileSize = 0;
  let tailStartOffset = 0;
  let rawTailBuf = Buffer.alloc(0);
  if (fs.existsSync(logPath)) {
    const fd = fs.openSync(logPath, 'r');
    try {
      const size = Number(fs.fstatSync(fd).size || 0);
      fileSize = size;
      if (size > 0) {
        const steadyTailMin = Math.max(2048, Math.max(0, Number(exactBatchBytes) || 0) + 1024);
        const minTailBytes = Math.max(4096, Math.max(0, Number(exactBatchBytes) || 0) + 2048);
        let readFrom = 0;
        let checkPrevNewline = false;
        if (lastSyncedSize <= 0 || size < lastSyncedSize) {
          // No prior committed size baseline yet or file shrank: verify from byte 0 before trusting fast tail.
          readFrom = 0;
        } else if (size > lastSyncedSize) {
          const targetStart = Math.max(0, Math.min(Number(lastSyncedSize), size - minTailBytes));
          readFrom = targetStart > 0 ? targetStart - 1 : 0;
          checkPrevNewline = targetStart > 0;
        } else {
          const readLen = Math.min(size, steadyTailMin);
          readFrom = size - readLen;
        }
        const { text: rawSlice, rawBuf, firstByte, lastByte, bytesRead } = readExactSliceUtf8(fd, readFrom, size - readFrom);
        rawTailBuf = rawBuf;
        tailStartOffset = readFrom;
        if (bytesRead > 0) {
          needsLeadingNewline = lastByte !== 0x0a;
          let text = rawSlice;
          if (readFrom > 0) {
            if (checkPrevNewline && firstByte === 0x0a) {
              text = rawSlice.slice(1);
            } else {
              const nlIdx = rawSlice.indexOf('\n');
              text = nlIdx >= 0 ? rawSlice.slice(nlIdx + 1) : '';
            }
          }
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.replace(/[ \t\r]+$/, '');
            if (!trimmed) continue;
            const parsed = parseTaggedRoomLogLine(trimmed);
            if (!parsed) {
              if (checkHeadSystemInit && /^- `[^`]+` \[collab-hub\] \(init\) \*\*Room Initialized\*\*:/.test(trimmed)) {
                hasUntaggedSystemInit = true;
              }
              continue;
            }
            if (!myDbId || !parsed.dbId || parsed.dbId !== myDbId) continue;
            let bodies = presentById.get(parsed.id);
            if (!bodies) {
              bodies = new Set();
              presentById.set(parsed.id, bodies);
            }
            bodies.add(parsed.body);
            recordObservedOwnTag(observedOwnTags, parsed.id, parsed.body);
          }

          if (lastSyncedSize > 0 && size > lastSyncedSize) {
            const grownStartFileOffset = Math.max(0, Number(lastSyncedSize) - 1);
            const relStart = grownStartFileOffset - readFrom;
            if (relStart >= 0 && relStart < rawBuf.length) {
              let grownSlice = rawBuf.subarray(relStart);
              if (grownStartFileOffset > 0) {
                if (grownSlice[0] === 0x0a) {
                  grownSlice = grownSlice.subarray(1);
                } else {
                  const nlIdx = grownSlice.indexOf(0x0a);
                  grownSlice = nlIdx >= 0 ? grownSlice.subarray(nlIdx + 1) : Buffer.alloc(0);
                }
              }
              if (grownSlice.length > 0) {
                for (const line of grownSlice.toString('utf8').split(/\r?\n/)) {
                  const parsed = parseTaggedRoomLogLine(line);
                  if (!parsed || !myDbId || parsed.dbId !== myDbId) continue;
                  recordObservedOwnTag(grownOwnTags, parsed.id, parsed.body);
                }
              }
            }
          }
        }
        if (checkHeadSystemInit && !hasUntaggedSystemInit && readFrom > 0) {
          const headSlice = readExactSliceUtf8(fd, 0, Math.min(size, 1024));
          if (/^- `[^`]+` \[collab-hub\] \(init\) \*\*Room Initialized\*\*:/m.test(headSlice.text)) {
            hasUntaggedSystemInit = true;
          }
        }
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return {
    ok: true,
    logPath,
    presentById,
    observedOwnTags,
    grownOwnTags,
    needsLeadingNewline,
    hasUntaggedSystemInit,
    fileSize,
    tailStartOffset,
    rawTailBuf,
  };
}

function resolveSameDirRoomIdSet(rawPrepare, roomId, realDir, candidateRoomIds) {
  const allowed = new Set();
  if (roomId) allowed.add(roomId);
  if (!realDir || !candidateRoomIds) return allowed;
  const toCheck = [...candidateRoomIds].filter((id) => id && id !== roomId);
  if (toCheck.length === 0) return allowed;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < toCheck.length; i += CHUNK_SIZE) {
    const chunk = toCheck.slice(i, i + CHUNK_SIZE);
    const ph = chunk.map(() => '?').join(', ');
    const rows = rawPrepare(`SELECT room_id, room_dir FROM collab_rooms WHERE room_id IN (${ph})`).all(...chunk);
    for (const r of rows) {
      if (!r?.room_id || !r?.room_dir) continue;
      if (sameCanonicalDir(r.room_dir, realDir)) {
        allowed.add(r.room_id);
        continue;
      }
      try {
        const rDir = safeRoomRealDir(r.room_dir);
        if (rDir && sameCanonicalDir(rDir, realDir)) {
          allowed.add(r.room_id);
        }
      } catch {}
    }
  }
  return allowed;
}

function hasConflictingObservedOwnTags(rawPrepare, roomId, realDir, observedById, { disallowOwnSynced = false } = {}) {
  if (!observedById || observedById.size === 0) return false;
  const ids = [...observedById.keys()];
  const dbRowsById = new Map();
  const otherRoomIds = new Set();
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const ph = chunk.map(() => '?').join(', ');
    const rows = rawPrepare(`
      SELECT id, room_id, created_at, actor, kind, message, file_synced
      FROM room_log
      WHERE id IN (${ph})
    `).all(...chunk);
    for (const r of rows) {
      dbRowsById.set(Number(r.id), r);
      if (r.room_id && r.room_id !== roomId) otherRoomIds.add(r.room_id);
    }
  }
  const allowedRoomIds = resolveSameDirRoomIdSet(rawPrepare, roomId, realDir, otherRoomIds);
  for (const [rid, entry] of observedById.entries()) {
    const dbRow = dbRowsById.get(rid);
    if (!dbRow || !allowedRoomIds.has(dbRow.room_id)) return true;
    if (!entry || entry.count !== 1 || entry.bodies.size !== 1) return true;
    if (disallowOwnSynced && dbRow.room_id === roomId && Number(dbRow.file_synced) === 1) return true;
    const expectedBody = formatLegacyRoomLogLine({
      createdAt: dbRow.created_at,
      actor: dbRow.actor,
      kind: dbRow.kind,
      message: dbRow.message,
    });
    if (!entry.bodies.has(expectedBody)) return true;
  }
  return false;
}

function grownSuffixHasConflictingOwnTag(rawPrepare, roomId, realDir, myDbId, logPath, scanStartSize, currentSize) {
  if (!myDbId || scanStartSize <= 0 || currentSize <= scanStartSize) {
    return { conflict: false, verifiedEnd: 0, tailOffset: 0, tailLen: 0, tailSha256: '' };
  }
  const ownTagMarker = `<!-- room_log_id:${myDbId}:`;
  const startOffset = Math.max(0, scanStartSize - 1);
  const observedInSuffix = new Map();
  const CHUNK_BYTES = 65536;
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = new StringDecoder('utf8');
  let fd = null;
  let pos = startOffset;
  let skippedPartialFirstLine = startOffset === 0;
  let lineCarry = '';
  let lastCompleteLineEnd = 0;
  let verifiedEnd = 0;
  let unterminatedBoundary = false;
  let tailOffset = 0;
  let tailLen = 0;
  let tailSha256 = '';

  const inspectLine = (rawLine) => {
    const trimmed = rawLine.replace(/[ \t\r]+$/, '');
    if (!trimmed.includes(ownTagMarker)) return;
    const parsed = parseTaggedRoomLogLine(trimmed);
    if (!parsed || parsed.dbId !== myDbId) return;
    recordObservedOwnTag(observedInSuffix, parsed.id, parsed.body);
  };

  try {
    fd = fs.openSync(logPath, 'r');
    while (pos < currentSize) {
      const chunkStart = pos;
      const toRead = Math.min(CHUNK_BYTES, currentSize - pos);
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (!n || n <= 0) break;
      pos += n;
      let slice = buf.subarray(0, n);
      let sliceOffset = chunkStart;
      if (!skippedPartialFirstLine) {
        if (chunkStart === startOffset && slice[0] === 0x0a) {
          slice = slice.subarray(1);
          sliceOffset += 1;
          skippedPartialFirstLine = true;
        } else if (startOffset > 0 && chunkStart === startOffset) {
          unterminatedBoundary = true;
          break;
        } else {
          const nlByteIdx = slice.indexOf(0x0a);
          if (nlByteIdx < 0) continue;
          slice = slice.subarray(nlByteIdx + 1);
          sliceOffset += nlByteIdx + 1;
          skippedPartialFirstLine = true;
        }
      }
      if (slice.length === 0) continue;
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        lastCompleteLineEnd = sliceOffset + lastNl + 1;
      }
      const chunkText = lineCarry + decoder.write(slice);
      const lines = chunkText.split('\n');
      lineCarry = lines.pop() ?? '';
      for (const line of lines) inspectLine(line);
    }
    if (unterminatedBoundary) {
      return { conflict: true, verifiedEnd: 0, tailOffset: 0, tailLen: 0, tailSha256: '' };
    }
    verifiedEnd = lastCompleteLineEnd > scanStartSize ? lastCompleteLineEnd : 0;
    if (verifiedEnd > 0) {
      tailOffset = Math.max(0, verifiedEnd - ROOM_LOG_ANCHOR_BYTES);
      tailLen = verifiedEnd - tailOffset;
      if (tailLen > 0) {
        const tailBuf = readFdExact(fd, tailOffset, tailLen);
        if (tailBuf.length === tailLen) {
          tailSha256 = sha256Hex(tailBuf);
        } else {
          tailOffset = 0;
          tailLen = 0;
          tailSha256 = '';
        }
      }
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  const conflict = observedInSuffix.size > 0
    && hasConflictingObservedOwnTags(rawPrepare, roomId, realDir, observedInSuffix, { disallowOwnSynced: true });
  return { conflict, verifiedEnd: tailSha256 ? verifiedEnd : 0, tailOffset, tailLen, tailSha256 };
}

/** Rebuild ROOM-LOG.md atomically while caller already holds .ROOM-LOG.md.lock. */
function reconcileRoomLogFileAtomicallyLocked(rawPrepare, room, realDir, myDbId, { allowHeaderlessAdopt = false } = {}) {
  const logPath = path.join(realDir, 'ROOM-LOG.md');
  if (pathExistsNoFollow(logPath) && fs.lstatSync(logPath).isSymbolicLink()) {
    return { ok: false, reason: 'symlink' };
  }
    const allRows = rawPrepare(`
      SELECT id, room_id, actor, kind, message, created_at, file_synced, is_system_init
      FROM room_log
      WHERE room_id = ?
      ORDER BY id ASC
    `).all(room.room_id);

    let origLines = [];
    let terminatedPrefixBuf = Buffer.alloc(0);
    let unterminatedTailBuf = Buffer.alloc(0);
    if (pathExistsNoFollow(logPath)) {
      const lst = fs.lstatSync(logPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, reason: lst.isSymbolicLink() ? 'symlink' : 'not_file' };
      }
      const rawBuf = fs.readFileSync(logPath);
      if (rawBuf.length > 0) {
        const lastNlIdx = rawBuf.lastIndexOf(0x0a);
        if (lastNlIdx >= 0) {
          terminatedPrefixBuf = rawBuf.subarray(0, lastNlIdx + 1);
          if (lastNlIdx < rawBuf.length - 1) {
            unterminatedTailBuf = rawBuf.subarray(lastNlIdx + 1);
          }
          const prefixText = terminatedPrefixBuf.toString('utf8');
          if (prefixText.length > 0) {
            origLines = prefixText.replace(/\r?\n$/, '').split(/\r?\n/);
          }
        } else {
          unterminatedTailBuf = rawBuf;
        }
      }
    }

    const rowById = new Map();
    const rowExpectedBody = new Map();
    for (const r of allRows) {
      const nid = Number(r.id);
      rowById.set(nid, r);
      rowExpectedBody.set(nid, formatLegacyRoomLogLine({
        createdAt: r.created_at,
        actor: r.actor,
        kind: r.kind,
        message: r.message,
      }));
    }

    const candidateSiblingLogIds = new Set();
    if (myDbId) {
      for (const rawLine of origLines) {
        const trimmed = rawLine.replace(/[ \t\r]+$/, '');
        const tagMatch = parseTaggedRoomLogLine(trimmed);
        if (tagMatch && tagMatch.dbId === myDbId && !rowById.has(tagMatch.id)) {
          candidateSiblingLogIds.add(tagMatch.id);
        }
      }
    }
    const siblingRowExpectedBody = new Map();
    if (candidateSiblingLogIds.size > 0) {
      const candIds = [...candidateSiblingLogIds];
      const fetched = [];
      const candRoomIds = new Set();
      const CHUNK_SIZE = 400;
      for (let i = 0; i < candIds.length; i += CHUNK_SIZE) {
        const chunk = candIds.slice(i, i + CHUNK_SIZE);
        const ph = chunk.map(() => '?').join(', ');
        const rows = rawPrepare(`
          SELECT id, room_id, created_at, actor, kind, message
          FROM room_log
          WHERE id IN (${ph})
        `).all(...chunk);
        for (const sr of rows) {
          fetched.push(sr);
          if (sr.room_id && sr.room_id !== room.room_id) candRoomIds.add(sr.room_id);
        }
      }
      const allowedSiblingRooms = resolveSameDirRoomIdSet(rawPrepare, room.room_id, realDir, candRoomIds);
      for (const sr of fetched) {
        if (!allowedSiblingRooms.has(sr.room_id)) continue;
        siblingRowExpectedBody.set(
          Number(sr.id),
          formatLegacyRoomLogLine({
            createdAt: sr.created_at,
            actor: sr.actor,
            kind: sr.kind,
            message: sr.message,
          }),
        );
      }
    }
    const seenSiblingRowIds = new Set();

    const line0GenMatch = origLines.length > 0 ? origLines[0].trimEnd().match(ROOM_LOG_GEN_LINE_RE) : null;
    const existingLine0Gen = line0GenMatch ? line0GenMatch[1] : '';
    let genLineCount = 0;
    let coalescedDuplicates = 0;
    let hasUntaggedNonInitMatch = false;
    let hasConflictingOwnTag = false;
    let maxMatchedRowId = -1;
    let hasOutOfOrderRow = false;

    const matchedRowIds = new Set();
    const preservedInitLineByRowId = new Map();
    const docTokens = [];

    for (const rawLine of origLines) {
      const trimmed = rawLine.replace(/[ \t\r]+$/, '');
      if (ROOM_LOG_GEN_LINE_RE.test(trimmed)) {
        genLineCount += 1;
        continue;
      }
      const tagMatch = parseTaggedRoomLogLine(trimmed);
      if (tagMatch) {
        const { body, dbId: parsedDbId, id: pid } = tagMatch;
        const targetRow = rowById.get(pid);
        const sameDbOrUntagged = (myDbId && parsedDbId === myDbId) || !parsedDbId;
        if (targetRow && rowExpectedBody.get(pid) === body && sameDbOrUntagged) {
          if (!matchedRowIds.has(pid)) {
            if (pid < maxMatchedRowId) {
              hasOutOfOrderRow = true;
            } else {
              maxMatchedRowId = pid;
            }
            matchedRowIds.add(pid);
            docTokens.push({ kind: 'own_slot' });
            if (!parsedDbId && Number(targetRow.is_system_init) !== 1) {
              hasUntaggedNonInitMatch = true;
            }
          } else {
            coalescedDuplicates += 1;
          }
          // Already-identified duplicate copies for the same persistent row are coalesced
          continue;
        }
        if (myDbId && parsedDbId === myDbId) {
          if (siblingRowExpectedBody.has(pid) && siblingRowExpectedBody.get(pid) === body) {
            if (!seenSiblingRowIds.has(pid)) {
              seenSiblingRowIds.add(pid);
              docTokens.push({ kind: 'foreign', line: rawLine });
            } else {
              coalescedDuplicates += 1;
            }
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
          const expected = rowExpectedBody.get(nid);
          const isInitMatch = Number(r.is_system_init) === 1
            && r.actor === 'collab-hub'
            && trimmed.startsWith(`- \`${r.created_at}\` [collab-hub] (init) `);
          if (trimmed === expected || isInitMatch) {
            matched = r;
            if (isInitMatch && !trimmed.includes('<!-- room_log_id:')) {
              preservedInitLineByRowId.set(nid, trimmed);
            } else {
              hasUntaggedNonInitMatch = true;
            }
            break;
          }
        }
        if (matched) {
          const mid = Number(matched.id);
          if (mid < maxMatchedRowId) {
            hasOutOfOrderRow = true;
          } else {
            maxMatchedRowId = mid;
          }
          matchedRowIds.add(mid);
          docTokens.push({ kind: 'own_slot' });
          continue;
        }

        let isDuplicateOfMatched = false;
        for (const r of allRows) {
          const nid = Number(r.id);
          if (!matchedRowIds.has(nid)) continue;
          const expected = rowExpectedBody.get(nid);
          const isInitDup = Number(r.is_system_init) === 1
            && r.actor === 'collab-hub'
            && trimmed.startsWith(`- \`${r.created_at}\` [collab-hub] (init) `);
          if (trimmed === expected || isInitDup) {
            isDuplicateOfMatched = true;
            break;
          }
        }
        if (isDuplicateOfMatched) {
          coalescedDuplicates += 1;
          continue;
        }
      }

      docTokens.push({ kind: 'foreign', line: rawLine });
    }

    if (!pathExistsNoFollow(logPath) && docTokens.length === 0) {
      for (const hLine of buildRoomLogHeaderMarkdown({ name: room.name || room.room_id }).replace(/\r?\n$/, '').split(/\r?\n/)) {
        docTokens.push({ kind: 'foreign', line: hLine });
      }
    }

    const genAdoptOk = Boolean(existingLine0Gen && genLineCount === 1)
      || Boolean(allowHeaderlessAdopt && genLineCount === 0);
    const canAdoptWithoutRewrite = Boolean(
      genAdoptOk
      && pathExistsNoFollow(logPath)
      && matchedRowIds.size === allRows.length
      && coalescedDuplicates === 0
      && !hasUntaggedNonInitMatch
      && !hasConflictingOwnTag
      && !hasOutOfOrderRow,
    );

    const outLines = [];
    if (!canAdoptWithoutRewrite) {
      const formatOwnRow = (r) => {
        const nid = Number(r.id);
        const preservedInit = preservedInitLineByRowId.get(nid);
        if (preservedInit) return preservedInit;
        return formatTaggedRoomLogLine({
          dbId: myDbId,
          id: nid,
          createdAt: r.created_at,
          actor: r.actor,
          kind: r.kind,
          message: r.message,
        });
      };
      const matchedRowsSorted = allRows.filter((r) => matchedRowIds.has(Number(r.id)));
      const beforeSlotRows = new Map();
      const tailMissingRows = [];
      let nextSlotIdx = 0;
      for (const r of allRows) {
        const nid = Number(r.id);
        if (matchedRowIds.has(nid)) {
          nextSlotIdx += 1;
        } else if (nextSlotIdx < matchedRowsSorted.length) {
          let bucket = beforeSlotRows.get(nextSlotIdx);
          if (!bucket) {
            bucket = [];
            beforeSlotRows.set(nextSlotIdx, bucket);
          }
          bucket.push(r);
        } else {
          tailMissingRows.push(r);
        }
      }
      let curSlot = 0;
      for (const tok of docTokens) {
        if (tok.kind === 'foreign') {
          outLines.push(tok.line);
          continue;
        }
        const pendingBefore = beforeSlotRows.get(curSlot);
        if (pendingBefore) {
          for (const mr of pendingBefore) {
            outLines.push(formatOwnRow(mr));
          }
        }
        outLines.push(formatOwnRow(matchedRowsSorted[curSlot]));
        curSlot += 1;
      }
      for (const tr of tailMissingRows) {
        outLines.push(formatOwnRow(tr));
      }
    }

    let persistedGen = '';
    let effectiveBaselineSize = terminatedPrefixBuf.length;
    if (canAdoptWithoutRewrite) {
      persistedGen = existingLine0Gen;
    } else if (outLines.length > 0 || fs.existsSync(logPath)) {
      if (outLines.length > 0) {
        persistedGen = randomUUID().replaceAll('-', '').slice(0, 16);
        // Pin generation marker on line 0 (byte offset 0..37) so long titles/preambles never push it out of the bounded header scan.
        outLines.unshift(`<!-- room_log_gen:${persistedGen} -->`);
      }
      const prefixBuf = outLines.length > 0 ? Buffer.from(`${outLines.join('\n')}\n`, 'utf8') : Buffer.alloc(0);
      effectiveBaselineSize = prefixBuf.length;
      const finalBuf = unterminatedTailBuf.length > 0 ? Buffer.concat([prefixBuf, unterminatedTailBuf]) : prefixBuf;
      const tmp = path.join(realDir, `.ROOM-LOG.md.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
      try {
        fs.writeFileSync(tmp, finalBuf);
        fs.renameSync(tmp, logPath);
      } catch (err) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    }

    const actualDiskSize = fs.existsSync(logPath) ? Number(fs.statSync(logPath).size || 0) : 0;
    effectiveBaselineSize = Math.min(actualDiskSize, effectiveBaselineSize);
    const finalGen = persistedGen || (effectiveBaselineSize > 0 ? inspectRoomLogHeaderAndAnchor(rawPrepare, null, logPath).fileGen : '');
    const finalAnchor = effectiveBaselineSize > 0 ? computeRoomLogAnchorFromFile(logPath, effectiveBaselineSize) : null;
    if (allRows.length > 0) {
      const maxId = Number(allRows[allRows.length - 1].id);
      rawPrepare('UPDATE room_log SET file_synced = 1 WHERE room_id = ? AND id <= ?').run(room.room_id, maxId);
    }
    rawPrepare('UPDATE collab_rooms SET room_log_reconcile_needed = 0, room_log_last_size = ? WHERE room_id = ?')
      .run(effectiveBaselineSize, room.room_id);
    const nowIso = new Date().toISOString();
    rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)')
      .run(`room_log_gen:${room.room_id}`, finalGen, nowIso);
    if (finalAnchor) {
      rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)')
        .run(`room_log_anchor:${room.room_id}`, JSON.stringify(finalAnchor), nowIso);
    } else {
      rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_anchor:${room.room_id}`);
    }
    rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_verified_scan:${room.room_id}`);
    return { ok: true, syncedCount: allRows.length };
}

function evaluateRoomLogSyncState(rawPrepare, roomRow, targetDir, myDbId = '') {
  const logPath = path.join(targetDir, 'ROOM-LOG.md');
  if (!pathExistsNoFollow(logPath)) {
    return { needsReconcile: true, needsScan: false, scanFromSize: 0, currentSize: 0, fileGen: '', savedAnchor: null };
  }
  const st = fs.lstatSync(logPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { needsReconcile: true, needsScan: false, scanFromSize: 0, currentSize: 0, fileGen: '', savedAnchor: null };
  }
  const insp = inspectRoomLogHeaderAndAnchor(rawPrepare, roomRow.room_id, logPath, { includeVerifiedScan: Boolean(myDbId) });
  const dbGenRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_log_gen:${roomRow.room_id}`)?.value;
  const dbLastGen = typeof dbGenRaw === 'string' ? dbGenRaw : '';
  const dbLastSize = Number(roomRow.room_log_last_size || 0);
  const hasSyncedHistory = (dbLastSize <= 0 || !insp.savedAnchor)
    && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(roomRow.room_id));
  const zeroBaselineWithSyncedHistory = dbLastSize <= 0 && hasSyncedHistory;
  const missingAnchorWithSyncedHistory = !insp.savedAnchor && hasSyncedHistory;
  const needsReconcile = insp.fileGen !== dbLastGen
    || zeroBaselineWithSyncedHistory
    || missingAnchorWithSyncedHistory
    || (dbLastSize > 0 && insp.currentSize < dbLastSize)
    || !insp.anchorMatches;
  if (needsReconcile) {
    return {
      needsReconcile: true,
      needsScan: false,
      scanFromSize: 0,
      currentSize: insp.currentSize,
      fileGen: insp.fileGen,
      savedAnchor: insp.savedAnchor,
    };
  }
  const effectiveVerifiedSize = Math.max(dbLastSize, insp.verifiedScanSize || 0);
  const needsScan = Boolean(myDbId && dbLastSize > 0 && insp.currentSize > effectiveVerifiedSize);
  return {
    needsReconcile: false,
    needsScan,
    scanFromSize: effectiveVerifiedSize,
    currentSize: insp.currentSize,
    fileGen: insp.fileGen,
    savedAnchor: insp.savedAnchor,
  };
}

function syncCommittedRoomLogsToFile(db, roomId = null, { bestEffort = true, checkMissingFiles = false } = {}) {
  if (!db || db.isOpen === false || db.isTransaction || SYNCING_ROOM_DBS.has(db)) {
    return { synced: 0, failed_rooms: [], errors: [] };
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  const failedRooms = new Set();
  const errors = [];
  let candidateRooms = [];
  try {
    candidateRooms = roomId
      ? rawPrepare(`
        SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size
        FROM collab_rooms cr
        WHERE cr.room_id = ?
          AND (cr.room_log_reconcile_needed = 1 OR EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id AND rl.file_synced != 1))
        ORDER BY cr.room_id ASC
      `).all(roomId)
      : rawPrepare(`
        SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size
        FROM collab_rooms cr
        WHERE cr.room_log_reconcile_needed = 1
           OR EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id AND rl.file_synced != 1)
        ORDER BY cr.room_id ASC
      `).all();
    if (checkMissingFiles) {
      const seen = new Set(candidateRooms.map((r) => r.room_id));
      const logRooms = roomId
        ? rawPrepare(`
          SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size
          FROM collab_rooms cr
          WHERE cr.room_id = ?
            AND EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id)
          ORDER BY cr.room_id ASC
        `).all(roomId)
        : rawPrepare(`
          SELECT DISTINCT cr.room_id, cr.room_dir, cr.room_log_last_size
          FROM collab_rooms cr
          WHERE EXISTS (SELECT 1 FROM room_log rl WHERE rl.room_id = cr.room_id)
          ORDER BY cr.room_id ASC
        `).all();
      const scanDbId = getDbInstanceId(db);
      for (const r of logRooms) {
        if (seen.has(r.room_id)) continue;
        try {
          const rDir = safeRoomRealDir(r.room_dir);
          if (rDir) {
            const st = evaluateRoomLogSyncState(rawPrepare, r, rDir, scanDbId);
            if (st.needsReconcile || st.needsScan) {
              candidateRooms.push(r);
              seen.add(r.room_id);
            }
          }
        } catch (scanErr) {
          failedRooms.add(r.room_id);
          errors.push({ room_id: r.room_id, error: scanErr });
        }
      }
    }
    if (candidateRooms.length === 0) {
      if (!bestEffort && errors.length > 0) throw errors[0].error;
      return { synced: 0, failed_rooms: [...failedRooms], errors };
    }
  } catch (err) {
    if (bestEffort) return { synced: 0, failed_rooms: roomId ? [roomId] : [], errors: [{ room_id: roomId, error: err }] };
    throw err;
  }

  SYNCING_ROOM_DBS.add(db);
  let synced = 0;
  const MAX_DIR_RETRIES = 4;
  try {
    const myDbId = getDbInstanceId(db);

    for (const cand of candidateRooms) {
      let targetDir = null;
      try {
        targetDir = safeRoomRealDir(cand.room_dir);
      } catch (dirErr) {
        failedRooms.add(cand.room_id);
        errors.push({ room_id: cand.room_id, error: dirErr });
        continue;
      }
      if (!targetDir) {
        failedRooms.add(cand.room_id);
        continue;
      }

      let finishedRoom = false;
      for (let attempt = 0; attempt < MAX_DIR_RETRIES; attempt += 1) {
        let retryDir = null;
        try {
          withRoomFileLock(targetDir, '.ROOM-LOG.md.lock', () => {
            const roomSnap = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
            if (!roomSnap) return;
            const snapRealDir = safeRoomRealDir(roomSnap.room_dir);
            if (!snapRealDir) {
              failedRooms.add(cand.room_id);
              return;
            }
            if (!sameCanonicalDir(snapRealDir, targetDir)) {
              retryDir = snapRealDir;
              return;
            }

            // Phase A: reconcile under physical lock before Hub DB transaction
            let phaseAState = null;
            let suffixScanNeedsReconcile = false;
            if (checkMissingFiles) {
              phaseAState = evaluateRoomLogSyncState(rawPrepare, roomSnap, targetDir, myDbId);
              if (Number(roomSnap.room_log_reconcile_needed || 0) !== 1 && !phaseAState.needsReconcile && phaseAState.needsScan) {
                const scanRes = grownSuffixHasConflictingOwnTag(
                  rawPrepare,
                  cand.room_id,
                  targetDir,
                  myDbId,
                  path.join(targetDir, 'ROOM-LOG.md'),
                  phaseAState.scanFromSize,
                  phaseAState.currentSize,
                );
                if (scanRes.conflict) {
                  suffixScanNeedsReconcile = true;
                } else if (phaseAState.savedAnchor && scanRes.verifiedEnd > phaseAState.scanFromSize && scanRes.tailSha256) {
                  try {
                    rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
                      `room_log_verified_scan:${cand.room_id}`,
                      JSON.stringify({
                        size: scanRes.verifiedEnd,
                        fileGen: phaseAState.fileGen,
                        anchorSize: phaseAState.savedAnchor.size,
                        anchorTailSha256: phaseAState.savedAnchor.tailSha256,
                        tailOffset: scanRes.tailOffset,
                        tailLen: scanRes.tailLen,
                        tailSha256: scanRes.tailSha256,
                      }),
                      new Date().toISOString(),
                    );
                  } catch {}
                }
              }
            }
            const hasMissingOrGenMismatch = Boolean(checkMissingFiles && (phaseAState?.needsReconcile || suffixScanNeedsReconcile));
            if (Number(roomSnap.room_log_reconcile_needed || 0) === 1 || hasMissingOrGenMismatch) {
              let startedRecTx = false;
              try {
                rawExec('BEGIN IMMEDIATE;');
                startedRecTx = true;
                const freshRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
                if (!freshRoom) {
                  rawExec('COMMIT;');
                  startedRecTx = false;
                  return;
                }
                const freshRealDir = safeRoomRealDir(freshRoom.room_dir);
                if (!freshRealDir) {
                  rawExec('COMMIT;');
                  startedRecTx = false;
                  failedRooms.add(cand.room_id);
                  return;
                }
                if (!sameCanonicalDir(freshRealDir, targetDir)) {
                  rawExec('ROLLBACK;');
                  startedRecTx = false;
                  retryDir = freshRealDir;
                  return;
                }
                const explicitReconcile = Number(freshRoom.room_log_reconcile_needed || 0) === 1;
                let freshNeedsReconcile = explicitReconcile;
                if (!freshNeedsReconcile && checkMissingFiles && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? LIMIT 1').get(cand.room_id))) {
                  const stFresh = evaluateRoomLogSyncState(rawPrepare, freshRoom, targetDir, myDbId);
                  if (stFresh.needsReconcile) {
                    freshNeedsReconcile = true;
                  } else if (stFresh.needsScan) {
                    const scanRes = grownSuffixHasConflictingOwnTag(
                      rawPrepare,
                      cand.room_id,
                      targetDir,
                      myDbId,
                      path.join(targetDir, 'ROOM-LOG.md'),
                      stFresh.scanFromSize,
                      stFresh.currentSize,
                    );
                    freshNeedsReconcile = scanRes.conflict;
                  }
                }
                if (freshNeedsReconcile) {
                  const res = reconcileRoomLogFileAtomicallyLocked(rawPrepare, freshRoom, targetDir, myDbId, {
                    allowHeaderlessAdopt: !explicitReconcile,
                  });
                  if (res.ok) {
                    synced += Number(res.syncedCount || 0);
                  } else {
                    failedRooms.add(cand.room_id);
                  }
                }
                rawExec('COMMIT;');
                startedRecTx = false;
              } catch (recErr) {
                if (startedRecTx) {
                  try { rawExec('ROLLBACK;'); } catch {}
                }
                failedRooms.add(cand.room_id);
                errors.push({ room_id: cand.room_id, error: recErr });
                return;
              }
            }

            // Phase B: sync unsynced room_log rows under physical lock
            if (failedRooms.has(cand.room_id) || retryDir) return;
            const hasUnsyncedRoom = rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced != 1 LIMIT 1').get(cand.room_id);
            if (!hasUnsyncedRoom) return;

            const roomSnap2 = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
            if (!roomSnap2) return;
            const snap2RealDir = safeRoomRealDir(roomSnap2.room_dir);
            if (!snap2RealDir) {
              failedRooms.add(cand.room_id);
              return;
            }
            if (!sameCanonicalDir(snap2RealDir, targetDir)) {
              retryDir = snap2RealDir;
              return;
            }

            const logPath = path.join(targetDir, 'ROOM-LOG.md');
            if (!pathExistsNoFollow(logPath)) {
              const hasSyncedHistory = rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(cand.room_id);
              if (hasSyncedHistory) {
                let startedMissTx = false;
                try {
                  rawExec('BEGIN IMMEDIATE;');
                  startedMissTx = true;
                  const txRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
                  if (!txRoom) {
                    rawExec('COMMIT;');
                    startedMissTx = false;
                    return;
                  }
                  const txRealDir = safeRoomRealDir(txRoom.room_dir);
                  if (!txRealDir) {
                    rawExec('COMMIT;');
                    startedMissTx = false;
                    failedRooms.add(cand.room_id);
                    return;
                  }
                  if (!sameCanonicalDir(txRealDir, targetDir)) {
                    rawExec('ROLLBACK;');
                    startedMissTx = false;
                    retryDir = txRealDir;
                    return;
                  }
                  const res = reconcileRoomLogFileAtomicallyLocked(rawPrepare, txRoom, targetDir, myDbId);
                  if (res.ok) {
                    synced += Number(res.syncedCount || 0);
                  } else {
                    failedRooms.add(cand.room_id);
                  }
                  rawExec('COMMIT;');
                  startedMissTx = false;
                  return;
                } catch (missErr) {
                  if (startedMissTx) {
                    try { rawExec('ROLLBACK;'); } catch {}
                  }
                  failedRooms.add(cand.room_id);
                  errors.push({ room_id: cand.room_id, error: missErr });
                  return;
                }
              }
              try {
                fs.writeFileSync(logPath, buildRoomLogHeaderMarkdown({ name: roomSnap2.name || cand.room_id }), { encoding: 'utf8', flag: 'wx' });
              } catch (hdrErr) {
                if (hdrErr?.code !== 'EEXIST') throw hdrErr;
              }
            }
            const lst = fs.lstatSync(logPath);
            if (lst.isSymbolicLink()) {
              failedRooms.add(cand.room_id);
              errors.push({ room_id: cand.room_id, error: new Error('Security rule: ROOM-LOG.md must not be a symlink') });
              return;
            }

            // Check physical size, generation, and head/tail anchor WHILE HOLDING PHYSICAL LOCK and BEFORE BEGIN IMMEDIATE
            const insp = inspectRoomLogHeaderAndAnchor(rawPrepare, cand.room_id, logPath);
            const fileGen = insp.fileGen;
            const dbLastSyncedSize = Number(roomSnap2.room_log_last_size || 0);
            const genKey = `room_log_gen:${cand.room_id}`;
            const anchorKey = `room_log_anchor:${cand.room_id}`;
            const dbGenRaw = rawPrepare('SELECT value FROM hub_meta WHERE key = ?').get(genKey)?.value;
            const dbLastGen = typeof dbGenRaw === 'string' ? dbGenRaw : '';
            const shrankBeforeAppend = dbLastSyncedSize > 0 && insp.currentSize < dbLastSyncedSize;
            const genChangedBeforeAppend = fileGen !== dbLastGen;
            const anchorMismatchBeforeAppend = !insp.anchorMatches;
            const missingAnchorBeforeAppend = !insp.savedAnchor;
            const zeroBaselineBeforeAppend = dbLastSyncedSize <= 0;
            const maybeNeedHistoryReconcile = genChangedBeforeAppend
              || shrankBeforeAppend
              || anchorMismatchBeforeAppend
              || missingAnchorBeforeAppend
              || zeroBaselineBeforeAppend;
            const needsHistoryReconcile = maybeNeedHistoryReconcile
              && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(cand.room_id));
            if (needsHistoryReconcile) {
              rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ? AND room_dir = ?')
                .run(cand.room_id, roomSnap2.room_dir);
            } else if (dbLastSyncedSize > 0 && (shrankBeforeAppend || genChangedBeforeAppend || anchorMismatchBeforeAppend)) {
              rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0 WHERE room_id = ? AND room_dir = ? AND room_log_last_size = ?')
                .run(cand.room_id, roomSnap2.room_dir, dbLastSyncedSize);
            }
            if (needsHistoryReconcile) {
              let startedGenTx = false;
              try {
                rawExec('BEGIN IMMEDIATE;');
                startedGenTx = true;
                const txRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
                if (!txRoom) {
                  rawExec('COMMIT;');
                  startedGenTx = false;
                  return;
                }
                const txRealDir = safeRoomRealDir(txRoom.room_dir);
                if (!txRealDir) {
                  rawExec('COMMIT;');
                  startedGenTx = false;
                  failedRooms.add(cand.room_id);
                  return;
                }
                if (!sameCanonicalDir(txRealDir, targetDir)) {
                  rawExec('ROLLBACK;');
                  startedGenTx = false;
                  retryDir = txRealDir;
                  return;
                }
                const res = reconcileRoomLogFileAtomicallyLocked(rawPrepare, txRoom, targetDir, myDbId);
                if (res.ok) {
                  synced += Number(res.syncedCount || 0);
                } else {
                  failedRooms.add(cand.room_id);
                }
                rawExec('COMMIT;');
                startedGenTx = false;
                return;
              } catch (genErr) {
                if (startedGenTx) {
                  try { rawExec('ROLLBACK;'); } catch {}
                }
                failedRooms.add(cand.room_id);
                errors.push({ room_id: cand.room_id, error: genErr });
                return;
              }
            }

            let startedAppTx = false;
            try {
              rawExec('BEGIN IMMEDIATE;');
              startedAppTx = true;
              const txRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
              if (!txRoom) {
                rawExec('COMMIT;');
                startedAppTx = false;
                return;
              }
              const txRealDir = safeRoomRealDir(txRoom.room_dir);
              if (!txRealDir) {
                rawExec('COMMIT;');
                startedAppTx = false;
                failedRooms.add(cand.room_id);
                return;
              }
              if (!sameCanonicalDir(txRealDir, targetDir)) {
                rawExec('ROLLBACK;');
                startedAppTx = false;
                retryDir = txRealDir;
                return;
              }

              const effectiveLastSyncedSize = Number(txRoom.room_log_last_size || 0);
              const rows = rawPrepare(`
                SELECT id, room_id, actor, kind, message, created_at, file_synced, is_system_init
                FROM room_log
                WHERE room_id = ? AND file_synced != 1
                ORDER BY id ASC
              `).all(cand.room_id);

              if (rows.length === 0) {
                rawExec('COMMIT;');
                startedAppTx = false;
                return;
              }

              const exactBatchBytes = rows.reduce((sum, r) => sum + Buffer.byteLength(
                formatTaggedRoomLogLine({
                  dbId: myDbId,
                  id: Number(r.id),
                  createdAt: r.created_at,
                  actor: r.actor,
                  kind: r.kind,
                  message: r.message,
                }),
                'utf8',
              ) + 2, 0);
              const checkHeadSystemInit = rows.some((r) => Number(r.is_system_init) === 1);

              const st = initRoomLogTailState(targetDir, myDbId, {
                exactBatchBytes,
                lastSyncedSize: effectiveLastSyncedSize,
                checkHeadSystemInit,
              });
              if (!st.ok) {
                failedRooms.add(cand.room_id);
                rawExec('ROLLBACK;');
                startedAppTx = false;
                return;
              }

              const hasOwnTagConflict = hasConflictingObservedOwnTags(rawPrepare, cand.room_id, targetDir, st.observedOwnTags)
                || hasConflictingObservedOwnTags(rawPrepare, cand.room_id, targetDir, st.grownOwnTags, { disallowOwnSynced: true });
              if (hasOwnTagConflict) {
                rawExec('ROLLBACK;');
                startedAppTx = false;
                rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ? AND room_dir = ?')
                  .run(cand.room_id, txRoom.room_dir);
                let startedConflictTx = false;
                try {
                  rawExec('BEGIN IMMEDIATE;');
                  startedConflictTx = true;
                  const conflictRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(cand.room_id);
                  if (conflictRoom) {
                    const cDir = safeRoomRealDir(conflictRoom.room_dir);
                    if (!cDir) {
                      failedRooms.add(cand.room_id);
                    } else if (!sameCanonicalDir(cDir, targetDir)) {
                      rawExec('ROLLBACK;');
                      startedConflictTx = false;
                      retryDir = cDir;
                      return;
                    } else {
                      const res = reconcileRoomLogFileAtomicallyLocked(rawPrepare, conflictRoom, targetDir, myDbId);
                      if (res.ok) synced += Number(res.syncedCount || 0);
                      else failedRooms.add(cand.room_id);
                    }
                  }
                  rawExec('COMMIT;');
                  startedConflictTx = false;
                } catch (conflictErr) {
                  if (startedConflictTx) {
                    try { rawExec('ROLLBACK;'); } catch {}
                  }
                  failedRooms.add(cand.room_id);
                  errors.push({ room_id: cand.room_id, error: conflictErr });
                }
                return;
              }

              const markSyncedStmt = rawPrepare('UPDATE room_log SET file_synced = 1 WHERE id = ?');
              const updateSizeStmt = rawPrepare('UPDATE collab_rooms SET room_log_last_size = ? WHERE room_id = ?');
              const upsertMetaStmt = rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)');

              let roomFailed = false;
              let syncedInBatch = 0;
              const appendedChunks = [];
              for (const row of rows) {
                const numericId = Number(row.id);
                const expectedBody = formatLegacyRoomLogLine({
                  createdAt: row.created_at,
                  actor: row.actor,
                  kind: row.kind,
                  message: row.message,
                });
                if (st.presentById.get(numericId)?.has(expectedBody)) {
                  markSyncedStmt.run(row.id);
                  synced += 1;
                  syncedInBatch += 1;
                  continue;
                }
                if (Number(row.is_system_init) === 1 && st.hasUntaggedSystemInit) {
                  markSyncedStmt.run(row.id);
                  synced += 1;
                  syncedInBatch += 1;
                  continue;
                }
                try {
                  const taggedLine = formatTaggedRoomLogLine({
                    dbId: myDbId,
                    id: numericId,
                    createdAt: row.created_at,
                    actor: row.actor,
                    kind: row.kind,
                    message: row.message,
                  });
                  const prefix = st.needsLeadingNewline ? '\n' : '';
                  const lineText = `${prefix}${taggedLine}\n`;
                  fs.appendFileSync(st.logPath, lineText, 'utf8');
                  appendedChunks.push(Buffer.from(lineText, 'utf8'));
                  st.needsLeadingNewline = false;
                  let bodies = st.presentById.get(numericId);
                  if (!bodies) {
                    bodies = new Set();
                    st.presentById.set(numericId, bodies);
                  }
                  bodies.add(expectedBody);
                  markSyncedStmt.run(row.id);
                  synced += 1;
                  syncedInBatch += 1;
                } catch (writeErr) {
                  failedRooms.add(cand.room_id);
                  errors.push({ room_id: cand.room_id, log_id: row.id, error: writeErr });
                  roomFailed = true;
                  break;
                }
              }
              let updatedMeta = false;
              if ((!roomFailed || syncedInBatch > 0) && fs.existsSync(st.logPath)) {
                try {
                  const actualFinalSize = Number(fs.statSync(st.logPath).size || 0);
                  const nowIso = new Date().toISOString();
                  let nextAnchor = computeUpdatedAnchorInMemory({
                    logPath: st.logPath,
                    prevHeadBuf: st.tailStartOffset === 0
                      ? st.rawTailBuf.subarray(0, Math.min(st.rawTailBuf.length, ROOM_LOG_ANCHOR_BYTES))
                      : insp.headBuf,
                    prevTailBuf: st.rawTailBuf,
                    prevSize: st.fileSize,
                    appendedChunks,
                  });
                  if (actualFinalSize > 0 && (!nextAnchor || nextAnchor.size !== actualFinalSize)) {
                    nextAnchor = computeRoomLogAnchorFromFile(st.logPath);
                  }
                  updateSizeStmt.run(actualFinalSize, cand.room_id);
                  upsertMetaStmt.run(genKey, fileGen, nowIso);
                  if (nextAnchor) {
                    upsertMetaStmt.run(anchorKey, JSON.stringify(nextAnchor), nowIso);
                  } else {
                    rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(anchorKey);
                  }
                  rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_verified_scan:${cand.room_id}`);
                  updatedMeta = true;
                } catch {
                  updatedMeta = false;
                }
              }
              if (syncedInBatch > 0) {
                if (!updatedMeta) {
                  rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ?').run(cand.room_id);
                  rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(anchorKey);
                  rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(`room_log_verified_scan:${cand.room_id}`);
                } else if (roomFailed) {
                  rawPrepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(cand.room_id);
                }
              }
              rawExec('COMMIT;');
              startedAppTx = false;
            } catch (txErr) {
              if (startedAppTx) {
                try { rawExec('ROLLBACK;'); } catch {}
                startedAppTx = false;
              }
              failedRooms.add(cand.room_id);
              errors.push({ room_id: cand.room_id, error: txErr });
            }
          });
        } catch (lockOrIoErr) {
          failedRooms.add(cand.room_id);
          errors.push({ room_id: cand.room_id, error: lockOrIoErr });
          finishedRoom = true;
          break;
        }
        if (!retryDir) {
          finishedRoom = true;
          break;
        }
        targetDir = retryDir;
      }
      if (!finishedRoom) {
        failedRooms.add(cand.room_id);
        errors.push({ room_id: cand.room_id, error: new Error('Room directory changed repeatedly during log sync') });
      }
    }
  } finally {
    SYNCING_ROOM_DBS.delete(db);
  }
  if (!bestEffort && errors.length > 0) {
    throw errors[0].error;
  }
  return { synced, failed_rooms: [...failedRooms], errors };
}

function checkDirClaimsFileNeedsSync(prep, myDbId, targetDir, dirRoomIds, nowIso) {
  const claimsPath = path.join(targetDir, 'CLAIMS.md');
  if (!pathExistsNoFollow(claimsPath)) {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < dirRoomIds.length; i += CHUNK_SIZE) {
      const chunk = dirRoomIds.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '?').join(', ');
      if (prep(`SELECT 1 FROM room_claims WHERE room_id IN (${ph}) LIMIT 1`).get(...chunk)) {
        return true;
      }
    }
    return false;
  }
  const st = fs.lstatSync(claimsPath);
  if (st.isSymbolicLink() || !st.isFile()) return false;
  const expectedOwnActiveByTag = new Map();
  const CHUNK_SIZE = 400;
  for (let i = 0; i < dirRoomIds.length; i += CHUNK_SIZE) {
    const chunk = dirRoomIds.slice(i, i + CHUNK_SIZE);
    const ph = chunk.map(() => '?').join(', ');
    const activeRows = prep(`
      SELECT claim_id, path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims
      WHERE room_id IN (${ph}) AND status = 'active' AND lease_expires_at > ?
    `).all(...chunk, nowIso);
    for (const c of activeRows) {
      const safeId = String(c.claim_id || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (!safeId) continue;
      const rawOwnerTag = c.task_scope ? `${c.owner_agent} (${c.task_scope})` : String(c.owner_agent || '');
      const expectedPathGlob = unwrapMarkdownCodeSpan(formatMarkdownCodeSpan(c.path_glob)) ?? String(c.path_glob || '');
      const expectedOwnerTag = unwrapMarkdownCodeSpan(formatMarkdownCodeSpan(rawOwnerTag)) ?? rawOwnerTag;
      expectedOwnActiveByTag.set(`${myDbId}:${safeId}`, {
        pathGlob: expectedPathGlob,
        ownerTag: expectedOwnerTag,
        expiresAt: String(c.lease_expires_at || '').trim(),
        notes: cleanClaimNotes(c.notes),
      });
    }
  }
  const claimsText = fs.readFileSync(claimsPath, 'utf8');
  const presentOwnActiveByTag = new Map();
  for (const rawLine of claimsText.split(/\r?\n/)) {
    const parsed = parseClaimsTableRow(rawLine);
    if (!parsed || parsed.status !== 'active' || parsed.originDbId !== myDbId || !parsed.originClaimId) continue;
    const tag = `${parsed.originDbId}:${parsed.originClaimId}`;
    if (presentOwnActiveByTag.has(tag)) return true;
    presentOwnActiveByTag.set(tag, parsed);
  }
  if (presentOwnActiveByTag.size !== expectedOwnActiveByTag.size) return true;
  for (const [expectedTag, exp] of expectedOwnActiveByTag.entries()) {
    const present = presentOwnActiveByTag.get(expectedTag);
    if (!present) return true;
    if (
      present.pathGlob !== exp.pathGlob
      || present.ownerTag !== exp.ownerTag
      || present.expiresAt !== exp.expiresAt
      || present.cleanNotes !== exp.notes
    ) {
      return true;
    }
  }
  return false;
}

function syncDirtyClaimsMarkdownFiles(db, roomId = null, { bestEffort = true, checkMissingFiles = false } = {}) {
  if (!db || db.isOpen === false || db.isTransaction) return 0;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const dirtyRooms = [];
  const seenDirKeys = new Set();
  let sameDirIndex = null;
  let firstError = null;
  try {
    if (roomId) {
      const targetRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(roomId);
      if (targetRoom) {
        const rDir = safeRoomRealDir(targetRoom.room_dir);
        if (rDir) {
          recordRoomCanonicalDir(rawPrepare, targetRoom.room_id, targetRoom.room_dir, rDir);
          const dirRoomIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, targetRoom.room_id, rDir, { includeSelf: true });
          let hasDirty = Number(targetRoom.claims_file_dirty || 0) === 1;
          if (!hasDirty && dirRoomIds.length > 1) {
            const CHUNK_SIZE = 400;
            for (let i = 0; i < dirRoomIds.length; i += CHUNK_SIZE) {
              const chunk = dirRoomIds.slice(i, i + CHUNK_SIZE);
              const ph = chunk.map(() => '?').join(', ');
              if (rawPrepare(`SELECT 1 FROM collab_rooms WHERE room_id IN (${ph}) AND claims_file_dirty = 1 LIMIT 1`).get(...chunk)) {
                hasDirty = true;
                break;
              }
            }
          }
          if (!hasDirty && checkMissingFiles) {
            const myDbId = getDbInstanceId(db);
            hasDirty = checkDirClaimsFileNeedsSync(rawPrepare, myDbId, rDir, dirRoomIds, new Date().toISOString());
          }
          if (hasDirty) {
            dirtyRooms.push(targetRoom);
            seenDirKeys.add(canonicalDirKey(rDir));
          }
        }
      }
    } else {
      const rawDirtyRooms = rawPrepare('SELECT * FROM collab_rooms WHERE claims_file_dirty = 1').all();
      for (const dr of rawDirtyRooms) {
        let dKey = '';
        try {
          const rDir = safeRoomRealDir(dr.room_dir);
          if (rDir) {
            recordRoomCanonicalDir(rawPrepare, dr.room_id, dr.room_dir, rDir);
            dKey = canonicalDirKey(rDir);
          }
        } catch {}
        if (dKey) {
          if (seenDirKeys.has(dKey)) continue;
          seenDirKeys.add(dKey);
        }
        dirtyRooms.push(dr);
      }
      if (dirtyRooms.length > 0 || checkMissingFiles) {
        sameDirIndex = buildSameDirRoomsIndex(rawPrepare);
      }
      if (checkMissingFiles) {
        const myDbId = getDbInstanceId(db);
        const claimRooms = rawPrepare('SELECT * FROM collab_rooms cr WHERE EXISTS (SELECT 1 FROM room_claims rc WHERE rc.room_id = cr.room_id)').all();
        const nowIso = new Date().toISOString();
        for (const r of claimRooms) {
          try {
            const rDir = safeRoomRealDir(r.room_dir);
            if (!rDir) continue;
            const wroteCanon = recordRoomCanonicalDir(rawPrepare, r.room_id, r.room_dir, rDir);
            sameDirIndex?.recordCanonical(r.room_id, r.room_dir, rDir, { prep: rawPrepare, expectSingleBump: wroteCanon });
            const dKey = canonicalDirKey(rDir);
            if (seenDirKeys.has(dKey)) continue;
            const dirRoomIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, r.room_id, rDir, { includeSelf: true }, sameDirIndex);
            if (checkDirClaimsFileNeedsSync(rawPrepare, myDbId, rDir, dirRoomIds, nowIso)) {
              dirtyRooms.push(r);
              seenDirKeys.add(dKey);
            }
          } catch (scanErr) {
            if (!firstError) firstError = scanErr;
          }
        }
      }
    }
  } catch (err) {
    if (bestEffort) return 0;
    throw err;
  }
  let updated = 0;
  for (const room of dirtyRooms) {
    try {
      if (syncClaimsMarkdownFile(db, room, { sameDirIndex })) updated += 1;
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }
  if (!bestEffort && firstError) throw firstError;
  return updated;
}

function flushCommittedRoomFiles(db) {
  if (!db || db.isOpen === false || db.isTransaction) return;
  const unsub = ROOM_TX_UNSUBS.get(db);
  if (unsub) {
    ROOM_TX_UNSUBS.delete(db);
    try { unsub(); } catch {}
  }
  flushPendingMemoryExports(db, { bestEffort: true });
  flushPendingRoomScaffolds(db, null, { bestEffort: true });
  flushPendingOrphanDirCleanups(db, null, { bestEffort: true });
  syncCommittedRoomLogsToFile(db, null, { bestEffort: true });
  syncDirtyClaimsMarkdownFiles(db, null, { bestEffort: true });
}

function ensureRoomTxSettledHook(db) {
  if (!db || ROOM_TX_UNSUBS.has(db)) return;
  const unsub = onDbTransactionSettled(db, () => flushCommittedRoomFiles(db));
  ROOM_TX_UNSUBS.set(db, unsub);
}

function syncClaimsMarkdownFile(db, room, { sameDirIndex = null } = {}) {
  if (db?.isTransaction) {
    if (room?.room_id) {
      db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(room.room_id);
    }
    ensureRoomTxSettledHook(db);
    return false;
  }
  if (!db || db.isOpen === false || SYNCING_ROOM_CLAIMS_DBS.has(db)) {
    return false;
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  const preRoom = room?.room_dir
    ? room
    : (room?.room_id ? rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(room.room_id) : null);
  let targetDir = safeRoomRealDir(preRoom?.room_dir);
  if (!targetDir) return false;

  const myDbId = getDbInstanceId(db);
  SYNCING_ROOM_CLAIMS_DBS.add(db);
  let startedTx = false;
  let tmp = null;
  const MAX_DIR_RETRIES = 4;
  try {
    for (let attempt = 0; attempt < MAX_DIR_RETRIES; attempt += 1) {
      let retryDir = null;
      const outcome = withRoomFileLock(targetDir, '.CLAIMS.md.lock', () => {
        rawExec('BEGIN IMMEDIATE;');
        startedTx = true;
        const freshRoom = preRoom?.room_id
          ? rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?').get(preRoom.room_id)
          : preRoom;
        if (!freshRoom) {
          rawExec('COMMIT;');
          startedTx = false;
          return { done: true, result: false };
        }
        const verifiedDir = safeRoomRealDir(freshRoom.room_dir);
        if (!verifiedDir) {
          rawExec('COMMIT;');
          startedTx = false;
          return { done: true, result: false };
        }
        if (!sameCanonicalDir(verifiedDir, targetDir)) {
          rawExec('ROLLBACK;');
          startedTx = false;
          retryDir = verifiedDir;
          return { done: false };
        }
        const activeSameDirIndex = (sameDirIndex && attempt === 0 && freshRoom.room_dir === preRoom?.room_dir)
          ? sameDirIndex.refreshIfStale(rawPrepare)
          : buildSameDirRoomsIndex(rawPrepare);
        const target = path.join(targetDir, 'CLAIMS.md');
        let existingClaimsText = '';
        if (pathExistsNoFollow(target)) {
          const targetStat = fs.lstatSync(target);
          if (targetStat.isSymbolicLink()) {
            throw new Error('Security rule: CLAIMS.md must not be a symlink');
          }
          if (targetStat.isFile()) {
            existingClaimsText = fs.readFileSync(target, 'utf8');
          }
        }
        const content = renderClaimsMarkdown(db, freshRoom, rawPrepare, {
          existingClaimsText,
          dbId: myDbId,
          realDir: targetDir,
          sameDirIndex: activeSameDirIndex,
        });
        tmp = path.join(targetDir, `.CLAIMS.md.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
        fs.writeFileSync(tmp, content, 'utf8');
        fs.renameSync(tmp, target);
        tmp = null;
        if (freshRoom?.room_id) {
          const wroteCanon = recordRoomCanonicalDir(rawPrepare, freshRoom.room_id, freshRoom.room_dir, targetDir);
          activeSameDirIndex.recordCanonical(freshRoom.room_id, freshRoom.room_dir, targetDir, {
            prep: rawPrepare,
            expectSingleBump: wroteCanon,
          });
          const dirRoomIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, freshRoom.room_id, targetDir, { includeSelf: true }, activeSameDirIndex);
          const clearDirtyStmt = rawPrepare('UPDATE collab_rooms SET claims_file_dirty = 0 WHERE room_id = ?');
          for (const rid of dirRoomIds) {
            clearDirtyStmt.run(rid);
            pruneResolvedLegacyClaimSigsTx(rawPrepare, rid, content);
          }
          pruneResolvedDirMovedLegacyClaimSigsTx(rawPrepare, targetDir, content);
        }
        rawExec('COMMIT;');
        startedTx = false;
        return { done: true, result: true };
      });
      if (outcome?.done) return Boolean(outcome.result);
      if (!retryDir) return false;
      targetDir = retryDir;
    }
    throw new Error('Room directory changed repeatedly during claims sync');
  } catch (err) {
    if (tmp) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    if (startedTx) {
      try { rawExec('ROLLBACK;'); } catch {}
      startedTx = false;
    }
    throw err;
  } finally {
    if (startedTx) {
      try { rawExec('ROLLBACK;'); } catch {}
    }
    SYNCING_ROOM_CLAIMS_DBS.delete(db);
  }
}

function buildAgentsPointerMarkdown({ name }) {
  return [
    `# Shared Collaboration Room Rules (${name})`,
    '',
    '1. Read `COLLAB-ROOM.md` for goals and agent ownership zones.',
    '2. Acquire/check `CLAIMS.md` (`collab_room claim`) before editing any shared file.',
    '3. Stage drafts in `inbox/<agent>/` and promote via `collab_room promote`.',
    '4. Append completed handoffs and decisions via `collab_room log` (`ROOM-LOG.md`).',
    '',
  ].join('\n');
}

function buildClaudePointerMarkdown() {
  return '@AGENTS.md\n\nBefore editing shared files, review `COLLAB-ROOM.md`, `CLAIMS.md`, and `ROOM-LOG.md`.\n';
}

function buildRoomLogHeaderMarkdown({ name }) {
  return `# Room Activity Log (Append-Only) — ${name}\n\n`;
}

function buildInitialRoomLogMarkdown({ name, goal, createdAt }) {
  return [
    `# Room Activity Log (Append-Only) — ${name}`,
    '',
    `- \`${createdAt}\` [collab-hub] (init) **Room Initialized**: ${goal || 'Multi-agent collaborative engineering workspace'}`,
    '',
  ].join('\n');
}

function launchDetachedApp(executable, args, cwd) {
  return new Promise((resolve) => {
    let bin = executable;
    let finalArgs = args;
    if (process.platform === 'darwin' && executable.endsWith('.app')) {
      bin = '/usr/bin/open';
      finalArgs = ['-a', executable, ...args];
    }
    let settled = false;
    let child;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      done({ launched: Boolean(child?.pid), pid: child?.pid || null });
    }, 1500);
    try {
      child = spawn(bin, finalArgs, {
        cwd,
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
      });
      child.once('error', (err) => {
        done({ launched: false, error: String(err.code || err.message || err) });
      });
      child.once('spawn', () => {
        try { child.unref(); } catch {}
        done({ launched: true, pid: child.pid || null });
      });
    } catch (err) {
      done({ launched: false, error: String(err.message || err) });
    }
  });
}

export function findRoomForProjectDir(db, projectDir) {
  if (!db || !projectDir) return null;
  try {
    const raw = String(projectDir).trim();
    if (!raw) return null;
    const norm = (p) => {
      try {
        const s = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
        return process.platform === 'win32' ? s.toLowerCase().replaceAll('\\', '/') : s;
      } catch {
        return String(p).toLowerCase().replaceAll('\\', '/');
      }
    };
    const target = norm(raw);
    const rooms = db.prepare('SELECT * FROM collab_rooms').all();
    for (const r of rooms) {
      if (norm(r.room_dir) === target) return r;
    }
    const wt = db.prepare('SELECT repo_dir FROM worktrees WHERE LOWER(REPLACE(worktree_path, \'\\\', \'/\')) = ?').get(String(raw).toLowerCase().replaceAll('\\', '/'));
    if (wt?.repo_dir) {
      const repoNorm = norm(wt.repo_dir);
      for (const r of rooms) {
        if (norm(r.room_dir) === repoNorm) return r;
      }
    }
  } catch { /* best-effort */ }
  return null;
}

export function tryLogProjectRoom(db, projectDir, { actor = 'collab-hub', kind = 'note', message } = {}) {
  try {
    const room = findRoomForProjectDir(db, projectDir);
    if (!room || !message) return null;
    return appendRoomLog(db, { roomId: room.room_id, actor, kind, message });
  } catch {
    return null;
  }
}

function resolveRoomRow(db, roomIdOrName) {
  const key = String(roomIdOrName || '').trim();
  if (!key) throw new Error('room_id or room name is required');
  const row = db.prepare('SELECT * FROM collab_rooms WHERE room_id = ? OR name = ?').get(key, key)
    || findRoomForProjectDir(db, key);
  if (!row) throw new Error(`Collab room not found: ${key}`);
  return row;
}

function collectRoomLegacyClaimSigItems(prep, roomId, nowMs = Date.now()) {
  const byKey = new Map();
  const addItem = (sig, exp = '') => {
    if (typeof sig !== 'string' || !sig) return;
    if (!byKey.has(sig)) byKey.set(sig, { sig, exp: String(exp || '') });
  };
  const rows = prep('SELECT path_glob, owner_agent, task_scope, lease_expires_at, notes FROM room_claims WHERE room_id = ?').all(roomId);
  for (const r of rows) {
    const exp = String(r.lease_expires_at || '').trim();
    for (const sig of collectClaimLegacySignatures(r.path_glob, r.owner_agent, r.task_scope, exp, r.notes)) {
      addItem(sig, exp);
    }
  }
  const ingestStored = (item) => {
    if (!item || typeof item.sig !== 'string' || !item.sig) return;
    const expMs = Date.parse(String(item.exp || ''));
    if (Number.isFinite(expMs) && expMs <= nowMs) return;
    for (const expanded of expandStoredLegacySignature(item.sig)) {
      addItem(expanded, item.exp || '');
    }
  };
  const legacyRaw = prep('SELECT value FROM hub_meta WHERE key = ?').get(`room_claim_legacy_sigs:${roomId}`)?.value;
  if (typeof legacyRaw === 'string' && legacyRaw) {
    try {
      const parsed = JSON.parse(legacyRaw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) ingestStored(item);
      }
    } catch {}
  }
  const { prefix, upper } = claimLegacySigPrefixRange(roomId);
  for (const row of prep('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper)) {
    if (!row?.key?.startsWith(prefix) || typeof row.value !== 'string' || !row.value) continue;
    try { ingestStored(JSON.parse(row.value)); } catch {}
  }
  return [...byKey.values()];
}

function enqueueOrphanDirCleanupTx(prep, {
  roomId, priorRealDir, logPending = false, claimsPending = false, legacySigs = [], now = new Date().toISOString(),
}) {
  if (!prep || !roomId || !priorRealDir || (!logPending && !claimsPending)) return;
  const priorCanon = canonicalDirKey(priorRealDir);
  const key = `room_orphan_cleanup:${roomId}:${canonicalDirHash16(priorRealDir)}`;
  let mergedLog = Boolean(logPending);
  let mergedClaims = Boolean(claimsPending);
  const sigSet = new Set((Array.isArray(legacySigs) ? legacySigs : []).filter((s) => typeof s === 'string' && s));
  const existing = prep('SELECT value FROM hub_meta WHERE key = ?').get(key)?.value;
  if (typeof existing === 'string' && existing) {
    try {
      const prev = JSON.parse(existing);
      if (prev && prev.prior_canon === priorCanon) {
        mergedLog = mergedLog || Boolean(prev.log_pending);
        mergedClaims = mergedClaims || Boolean(prev.claims_pending);
        if (Array.isArray(prev.legacy_sigs)) {
          for (const s of prev.legacy_sigs) {
            if (typeof s === 'string' && s) sigSet.add(s);
          }
        }
      }
    } catch {}
  }
  if (!mergedLog && !mergedClaims) return;
  prep('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
    key,
    JSON.stringify({
      room_id: roomId,
      prior_dir: priorRealDir,
      prior_canon: priorCanon,
      log_pending: mergedLog,
      claims_pending: mergedClaims,
      legacy_sigs: [...sigSet],
      created_at: now,
    }),
    now,
  );
}

function flushPendingOrphanDirCleanups(db, roomId = null, { bestEffort = true } = {}) {
  if (!db || db.isOpen === false || db.isTransaction || FLUSHING_ORPHAN_CLEANUP_DBS.has(db)) return 0;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  const range = roomId
    ? { prefix: `room_orphan_cleanup:${roomId}:`, upper: `room_orphan_cleanup:${roomId};` }
    : { prefix: 'room_orphan_cleanup:', upper: 'room_orphan_cleanup;' };

  let myDbId = '';
  let rows = [];
  try {
    myDbId = getDbInstanceId(db);
    rows = rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(range.prefix, range.upper);
  } catch (initErr) {
    if (bestEffort) return 0;
    throw initErr;
  }
  if (rows.length === 0) return 0;

  FLUSHING_ORPHAN_CLEANUP_DBS.add(db);
  let processed = 0;
  let firstError = null;
  try {
    for (const row of rows) {
      try {
        if (!row?.key?.startsWith(range.prefix) || typeof row.value !== 'string' || !row.value) continue;
        let rec = null;
        try {
          rec = JSON.parse(row.value);
        } catch {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
          continue;
        }
        const movedRoomId = rec?.room_id;
        const priorDir = rec?.prior_dir;
        if (!movedRoomId || !priorDir) {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
          continue;
        }
        const isStillUnboundFromPrior = (dirOrCanon) => {
          const cur = rawPrepare('SELECT room_dir FROM collab_rooms WHERE room_id = ?').get(movedRoomId);
          if (!cur?.room_dir) return true;
          const targetCanon = canonicalDirKey(dirOrCanon);
          if (canonicalDirKey(cur.room_dir) === targetCanon) return false;
          try {
            const curReal = safeRoomRealDir(cur.room_dir);
            if (curReal && canonicalDirKey(curReal) === targetCanon) return false;
          } catch {}
          return true;
        };

        if (!isStillUnboundFromPrior(rec.prior_canon || priorDir)) {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
          continue;
        }

        let safePriorDir = null;
        try {
          const lst = fs.lstatSync(priorDir);
          if (lst.isSymbolicLink() || !lst.isDirectory()) {
            const dirTypeErr = new Error(`Security rule: prior room directory must not be a symlink or non-directory (${priorDir})`);
            if (!firstError) firstError = dirTypeErr;
            continue;
          }
          safePriorDir = fs.realpathSync(priorDir);
        } catch (dirErr) {
          // Offline, unmounted, or temporarily inaccessible priorDir must remain pending and retryable.
          if (!firstError) firstError = dirErr;
          continue;
        }
        if (!safePriorDir) continue;
        if (!isStillUnboundFromPrior(safePriorDir)) {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
          continue;
        }

        // If sibling room(s) still share safePriorDir, hand off atomically across SQLite tables before removing pending marker.
        let handedOffToSiblings = false;
        const initialSiblings = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, movedRoomId, safePriorDir, { includeSelf: false });
        if (initialSiblings.length > 0) {
          let startedHandoffTx = false;
          rawExec('BEGIN IMMEDIATE;');
          startedHandoffTx = true;
          try {
            if (!isStillUnboundFromPrior(safePriorDir)) {
              rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
              rawExec('COMMIT;');
              startedHandoffTx = false;
              continue;
            }
            const siblingsStillInPrior = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, movedRoomId, safePriorDir, { includeSelf: false });
            if (siblingsStillInPrior.length > 0) {
              const nowIso = new Date().toISOString();
              const markSibStmt = rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1, claims_file_dirty = 1 WHERE room_id = ?');
              const delMetaStmt = rawPrepare('DELETE FROM hub_meta WHERE key IN (?, ?)');
              for (const sibId of siblingsStillInPrior) {
                markSibStmt.run(sibId);
                delMetaStmt.run(`room_log_anchor:${sibId}`, `room_log_verified_scan:${sibId}`);
              }
              if (Array.isArray(rec.legacy_sigs) && rec.legacy_sigs.length > 0) {
                recordMovedDirLegacyClaimSigsTx(
                  rawPrepare,
                  safePriorDir,
                  rec.legacy_sigs.map((sig) => ({ sig, exp: '' })),
                  nowIso,
                );
              }
              rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
              rawExec('COMMIT;');
              startedHandoffTx = false;
              handedOffToSiblings = true;
            } else {
              rawExec('COMMIT;');
              startedHandoffTx = false;
            }
          } catch (handoffErr) {
            if (startedHandoffTx) {
              try { rawExec('ROLLBACK;'); } catch {}
            }
            throw handoffErr;
          }
        }
        if (handedOffToSiblings) {
          processed += 1;
          continue;
        }

        let logPending = Boolean(rec.log_pending);
        let claimsPending = Boolean(rec.claims_pending);

        if (logPending) {
          if (!myDbId) {
            logPending = false;
          } else {
            try {
              const movedLogRows = rawPrepare('SELECT id, actor, kind, message, created_at FROM room_log WHERE room_id = ?').all(movedRoomId);
              const movedLogIds = new Set(movedLogRows.map((r) => Number(r.id)));
              const logPath = path.join(safePriorDir, 'ROOM-LOG.md');
              if (movedLogIds.size === 0 || !pathExistsNoFollow(logPath)) {
                logPending = false;
              } else {
                const lst = fs.lstatSync(logPath);
                if (lst.isSymbolicLink() || !lst.isFile()) {
                  logPending = false;
                } else {
                  let hasUnterminatedTail = false;
                  let archivedAny = false;
                  withRoomFileLock(safePriorDir, '.ROOM-LOG.md.lock', () => {
                    if (!isStillUnboundFromPrior(safePriorDir) || !pathExistsNoFollow(logPath)) return;
                    const st2 = fs.lstatSync(logPath);
                    if (st2.isSymbolicLink() || !st2.isFile()) return;
                    const rawBuf = fs.readFileSync(logPath);
                    if (rawBuf.length === 0) return;
                    const lastNlIdx = rawBuf.lastIndexOf(0x0a);
                    const terminatedPrefixBuf = lastNlIdx >= 0 ? rawBuf.subarray(0, lastNlIdx + 1) : Buffer.alloc(0);
                    const unterminatedTailBuf = lastNlIdx >= 0
                      ? (lastNlIdx < rawBuf.length - 1 ? rawBuf.subarray(lastNlIdx + 1) : Buffer.alloc(0))
                      : rawBuf;
                    const newlyArchivedIds = new Set();
                    if (terminatedPrefixBuf.length > 0) {
                      const lines = terminatedPrefixBuf.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
                      let changed = false;
                      const out = lines.map((line) => {
                        const trimmed = line.replace(/[ \t\r]+$/, '');
                        const parsed = parseTaggedRoomLogLine(trimmed);
                        if (parsed && parsed.dbId === myDbId && movedLogIds.has(parsed.id)) {
                          changed = true;
                          newlyArchivedIds.add(parsed.id);
                          return `${parsed.body} <!-- room_log_archived:${myDbId}:${parsed.id} -->`;
                        }
                        return line;
                      });
                      if (changed) {
                        const prefixOutBuf = Buffer.from(`${out.join('\n')}\n`, 'utf8');
                        const finalOutBuf = unterminatedTailBuf.length > 0
                          ? Buffer.concat([prefixOutBuf, unterminatedTailBuf])
                          : prefixOutBuf;
                        const tmp = path.join(safePriorDir, `.ROOM-LOG.md.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
                        try {
                          fs.writeFileSync(tmp, finalOutBuf);
                          fs.renameSync(tmp, logPath);
                        } catch (err) {
                          try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
                          throw err;
                        }
                        archivedAny = true;
                      }
                    }
                    if (unterminatedTailBuf.length > 0) {
                      const remainingUnarchivedRows = movedLogRows.filter((r) => !newlyArchivedIds.has(Number(r.id)));
                      if (isPotentialMovedRoomLogPrefix(unterminatedTailBuf, remainingUnarchivedRows, myDbId, movedLogRows)) {
                        hasUnterminatedTail = true;
                      }
                    }
                  }, { timeoutMs: 500 });
                  if (!hasUnterminatedTail) {
                    logPending = false;
                    processed += 1;
                  } else if (archivedAny) {
                    processed += 1;
                  }
                }
              }
            } catch (logErr) {
              if (!firstError) firstError = logErr;
            }
          }
        }

        if (claimsPending) {
          try {
            const movedClaimIds = new Set(
              rawPrepare('SELECT claim_id FROM room_claims WHERE room_id = ?')
                .all(movedRoomId)
                .map((r) => String(r.claim_id || '').replace(/[^a-zA-Z0-9._-]/g, ''))
                .filter(Boolean),
            );
            const legacySigSet = new Set();
            if (Array.isArray(rec.legacy_sigs)) {
              for (const rawSig of rec.legacy_sigs) {
                for (const expanded of expandStoredLegacySignature(rawSig)) {
                  legacySigSet.add(expanded);
                }
              }
            }
            const claimsPath = path.join(safePriorDir, 'CLAIMS.md');
            if ((movedClaimIds.size === 0 && legacySigSet.size === 0) || !pathExistsNoFollow(claimsPath)) {
              claimsPending = false;
            } else {
              const lst = fs.lstatSync(claimsPath);
              if (lst.isSymbolicLink() || !lst.isFile()) {
                claimsPending = false;
              } else {
                withRoomFileLock(safePriorDir, '.CLAIMS.md.lock', () => {
                  if (!isStillUnboundFromPrior(safePriorDir) || !pathExistsNoFollow(claimsPath)) return;
                  const st2 = fs.lstatSync(claimsPath);
                  if (st2.isSymbolicLink() || !st2.isFile()) return;
                  const raw = fs.readFileSync(claimsPath, 'utf8');
                  if (!raw) return;
                  const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
                  let changed = false;
                  const kept = [];
                  for (const line of lines) {
                    const p = parseClaimsTableRow(line);
                    if (p) {
                      const originMatch = Boolean(myDbId && p.originDbId === myDbId && p.originClaimId && movedClaimIds.has(p.originClaimId));
                      const exactSig = !p.originDbId
                        ? `${safeClaimMatchKey(p.pathGlob, p.ownerTag)}\0${p.expiresAt}\0${cleanClaimNotes(p.cleanNotes)}`
                        : '';
                      const legacyMatch = Boolean(!p.originDbId && legacySigSet.has(exactSig));
                      if (originMatch || legacyMatch) {
                        changed = true;
                        continue;
                      }
                    }
                    kept.push(line);
                  }
                  if (changed) {
                    const sepIdx = kept.findIndex((l) => l.trim() === '|---|---|---|---|---|');
                    if (sepIdx >= 0) {
                      const hasDataRows = kept.slice(sepIdx + 1).some((l) => l.trim().startsWith('|'));
                      if (!hasDataRows) {
                        kept.splice(sepIdx + 1, 0, '| `ROOM-LOG.md` | `collab-hub` | — | append-only | No active exclusive path claims |');
                      }
                    }
                    const tmp = path.join(safePriorDir, `.CLAIMS.md.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
                    try {
                      fs.writeFileSync(tmp, `${kept.join('\n')}\n`, 'utf8');
                      fs.renameSync(tmp, claimsPath);
                    } catch (err) {
                      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
                      throw err;
                    }
                  }
                }, { timeoutMs: 500 });
                claimsPending = false;
                processed += 1;
              }
            }
          } catch (claimsErr) {
            if (!firstError) firstError = claimsErr;
          }
        }

        if (!logPending && !claimsPending) {
          rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
        } else if (logPending !== Boolean(rec.log_pending) || claimsPending !== Boolean(rec.claims_pending)) {
          rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
            row.key,
            JSON.stringify({
              ...rec,
              log_pending: logPending,
              claims_pending: claimsPending,
            }),
            new Date().toISOString(),
          );
        }
      } catch (rowErr) {
        if (!firstError) firstError = rowErr;
      }
    }
  } finally {
    FLUSHING_ORPHAN_CLEANUP_DBS.delete(db);
  }
  if (!bestEffort && firstError) throw firstError;
  return processed;
}

const ACCEPTED_SCAFFOLD_FILES = new Set(['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md']);

function acceptedScaffoldMetaKey(roomId, dirPath) {
  return `room_accepted_scaffold:${roomId}:${canonicalDirHash16(dirPath)}`;
}

function readAcceptedScaffoldRecord(prep, roomId, dirPath) {
  if (!prep || !roomId || !dirPath) return {};
  try {
    const row = prep('SELECT value FROM hub_meta WHERE key = ?').get(acceptedScaffoldMetaKey(roomId, dirPath));
    if (!row?.value) return {};
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!ACCEPTED_SCAFFOLD_FILES.has(k)) continue;
      if (Array.isArray(v)) {
        out[k] = v.filter((x) => typeof x === 'string' && x.length > 0);
      } else if (typeof v === 'string' && v.length > 0) {
        out[k] = [v];
      }
    }
    return out;
  } catch {
    return {};
  }
}

function recordAcceptedSiblingScaffoldHashTx(prep, roomId, dirPath, fname, bodyOrHash, { isHash = false, now = new Date().toISOString() } = {}) {
  if (!prep || !roomId || !dirPath || !ACCEPTED_SCAFFOLD_FILES.has(fname)) return false;
  if (typeof bodyOrHash !== 'string' || !bodyOrHash) return false;
  const hashHex = isHash ? bodyOrHash : sha256Hex(Buffer.from(bodyOrHash, 'utf8'));
  const key = acceptedScaffoldMetaKey(roomId, dirPath);
  const rec = readAcceptedScaffoldRecord(prep, roomId, dirPath);
  const curList = Array.isArray(rec[fname]) ? rec[fname] : [];
  if (curList.includes(hashHex)) return false;
  curList.push(hashHex);
  rec[fname] = curList;
  prep(`
    INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(rec), now);
  return true;
}

function matchesAcceptedSiblingScaffoldHash(prep, roomId, dirPath, fname, existingBody) {
  if (!prep || !roomId || !dirPath || !ACCEPTED_SCAFFOLD_FILES.has(fname) || typeof existingBody !== 'string') return false;
  const rec = readAcceptedScaffoldRecord(prep, roomId, dirPath);
  const hashes = rec[fname];
  if (!Array.isArray(hashes) || hashes.length === 0) return false;
  const bodyHash = sha256Hex(Buffer.from(existingBody, 'utf8'));
  return hashes.includes(bodyHash);
}

function buildRoomScaffoldFingerprints(roomRow, dirPath) {
  if (!roomRow || !dirPath) return {};
  const roomName = roomRow.name || roomRow.room_id || '';
  let roomAgents = ['agy', 'codex', 'claude', 'dsh', 'muse'];
  try {
    const parsed = JSON.parse(roomRow.agents_json || '[]');
    if (Array.isArray(parsed)) roomAgents = parsed;
  } catch {}
  const charter = buildCharterMarkdown({
    name: roomName,
    goal: roomRow.goal ?? '',
    roomDir: dirPath,
    agents: roomAgents,
    createdAt: roomRow.created_at || '',
  });
  const agentsMd = buildAgentsPointerMarkdown({ name: roomName });
  const claudeMd = buildClaudePointerMarkdown();
  return {
    'COLLAB-ROOM.md': sha256Hex(Buffer.from(charter, 'utf8')),
    'AGENTS.md': sha256Hex(Buffer.from(agentsMd, 'utf8')),
    'CLAUDE.md': sha256Hex(Buffer.from(claudeMd, 'utf8')),
  };
}

function readOnDiskScaffoldHashes(dirPath) {
  const hashes = {};
  const unreadable = new Set();
  if (!dirPath) return { hashes, unreadable };
  for (const fname of ACCEPTED_SCAFFOLD_FILES) {
    const fpath = path.join(dirPath, fname);
    try {
      const lst = fs.lstatSync(fpath);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      hashes[fname] = sha256Hex(fs.readFileSync(fpath));
    } catch (err) {
      if (err?.code !== 'ENOENT') unreadable.add(fname);
    }
  }
  return { hashes, unreadable };
}

function flushPendingRoomScaffolds(db, roomId = null, { bestEffort = true, onlyToken = null } = {}) {
  const emptyRes = { materialized: 0, filesWritten: [], gitInitialized: false, errors: [] };
  if (!db || db.isOpen === false || db.isTransaction || FLUSHING_ROOM_SCAFFOLDS_DBS.has(db)) {
    return emptyRes;
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  let rows = [];
  try {
    rows = roomId
      ? rawPrepare('SELECT key, value FROM hub_meta WHERE key = ?').all(`room_pending_scaffold:${roomId}`)
      : rawPrepare("SELECT key, value FROM hub_meta WHERE key >= 'room_pending_scaffold:' AND key < 'room_pending_scaffold;'").all();
  } catch (initErr) {
    if (bestEffort) return emptyRes;
    throw initErr;
  }
  if (rows.length === 0) return emptyRes;

  FLUSHING_ROOM_SCAFFOLDS_DBS.add(db);
  let materialized = 0;
  let lastWritten = [];
  let lastGitInit = false;
  let firstError = null;
  const scaffoldErrors = [];
  try {
    const deleteExact = rawPrepare('DELETE FROM hub_meta WHERE key = ? AND value = ?');
    const readPendingStmt = rawPrepare('SELECT value FROM hub_meta WHERE key = ?');
    const readRoomStmt = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?');
    const readTokenStmt = rawPrepare('SELECT value FROM hub_meta WHERE key = ?');
    const readCreateResStmt = rawPrepare('SELECT value FROM hub_meta WHERE key = ?');
    const insertEventStmt = rawPrepare(`
      INSERT INTO events (task_id, event_type, actor, payload_json, created_at)
      VALUES (NULL, 'room.scaffolded', 'collab-hub', ?, ?)
    `);
    const upsertMetaStmt = rawPrepare(`
      INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);

    const matchesSameDirSiblingScaffold = (fname, existingBody, roomIdVal, matDirPath) => {
      try {
        const sibIds = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, roomIdVal, matDirPath, { includeSelf: false });
        for (const sibId of sibIds) {
          const sibRow = readRoomStmt.get(sibId);
          if (!sibRow) continue;
          const sibName = sibRow.name || sibId;
          if (fname === 'AGENTS.md') {
            if (existingBody === buildAgentsPointerMarkdown({ name: sibName })) return true;
            continue;
          }
          if (fname === 'CLAUDE.md') {
            if (existingBody === buildClaudePointerMarkdown()) return true;
            continue;
          }
          if (fname === 'COLLAB-ROOM.md') {
            let sibAgents = ['agy', 'codex', 'claude', 'dsh', 'muse'];
            try {
              const parsed = JSON.parse(sibRow.agents_json || '[]');
              if (Array.isArray(parsed)) sibAgents = parsed;
            } catch {}
            const sibCharter = buildCharterMarkdown({
              name: sibName,
              goal: sibRow.goal ?? '',
              roomDir: matDirPath,
              agents: sibAgents,
              createdAt: sibRow.created_at || '',
            });
            if (existingBody === sibCharter) return true;
          }
        }
      } catch {}
      return false;
    };

    const loadMergedResult = (roomIdVal, opToken) => {
      const writtenSet = new Set();
      let gitInit = false;
      try {
        const resRow = readCreateResStmt.get(`room_create_result:${roomIdVal}`);
        if (resRow?.value) {
          const parsed = JSON.parse(resRow.value);
          if (!opToken || parsed?.token === opToken) {
            if (Array.isArray(parsed?.files_written)) {
              for (const f of parsed.files_written) writtenSet.add(String(f));
            }
            gitInit = Boolean(parsed?.git_initialized);
          }
        }
      } catch {}
      return { writtenSet, gitInit };
    };

    const persistMergedResultTx = (roomIdVal, opToken, writtenSet, gitInitVal) => {
      upsertMetaStmt.run(
        `room_create_result:${roomIdVal}`,
        JSON.stringify({
          token: opToken || '',
          files_written: [...writtenSet],
          git_initialized: Boolean(gitInitVal),
        }),
        new Date().toISOString(),
      );
    };

    const checkStillCurrent = (rowKey, rowVal, recObj) => {
      const curPending = readPendingStmt.get(rowKey);
      if (!curPending || curPending.value !== rowVal) {
        return { current: false, supersededByNewPending: Boolean(curPending && curPending.value !== rowVal), committed: null };
      }
      const committed = readRoomStmt.get(recObj.room_id);
      const tokenRow = readTokenStmt.get(`room_create_token:${recObj.room_id}`);
      const dirIsRealRoom = Boolean(committed && sameCanonicalDir(committed.room_dir, recObj.room_dir));
      const tokenSuperseded = Boolean(recObj.create_op_token && tokenRow?.value && tokenRow.value !== recObj.create_op_token);
      if (!committed || !dirIsRealRoom || tokenSuperseded) {
        return { current: false, supersededByNewPending: false, committed };
      }
      return { current: true, supersededByNewPending: false, committed };
    };

    const myDbId = getDbInstanceId(db);

    for (const row of rows) {
      if (!row?.key?.startsWith('room_pending_scaffold:') || typeof row.value !== 'string' || !row.value) continue;
      let rec = null;
      try {
        rec = JSON.parse(row.value);
      } catch {
        try { deleteExact.run(row.key, row.value); } catch {}
        continue;
      }
      if (!rec?.room_id || !rec?.room_dir) {
        try { deleteExact.run(row.key, row.value); } catch {}
        continue;
      }
      if (onlyToken && rec.create_op_token !== onlyToken) {
        continue;
      }

      try {
        // Phase 1 (BEGIN IMMEDIATE, ZERO file locks): serialize dir creation & atomic scaffold publish
        // against concurrent room moves in other connections/workers, preserving lock order.
        let phase1Active = false;
        let startedPhase1Tx = false;
        let matDir = '';
        let committedName = rec.room_id;
        let committedCharter = '';
        let writtenSet = new Set();
        let gitInit = false;
        try {
          rawExec('BEGIN IMMEDIATE;');
          startedPhase1Tx = true;
          const st1 = checkStillCurrent(row.key, row.value, rec);
          if (!st1.current) {
            if (!st1.supersededByNewPending) {
              deleteExact.run(row.key, row.value);
              rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, rec.room_dir));
            }
            rawExec('COMMIT;');
            startedPhase1Tx = false;
            continue;
          }
          const committed = st1.committed;
          let safeRoot = '';
          if (rec.root_abs) {
            safeRoot = fs.realpathSync(rec.root_abs);
            assertWithinRoot(path.resolve(rec.room_dir), safeRoot);
          }
          fs.mkdirSync(rec.room_dir, { recursive: true });
          const dirStat = fs.lstatSync(rec.room_dir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new Error('Security rule: room path must be a regular directory (symlinks/junctions are forbidden).');
          }
          matDir = fs.realpathSync(rec.room_dir);
          if (safeRoot) {
            const relMat = path.relative(safeRoot, matDir);
            if (relMat.startsWith('..') || path.isAbsolute(relMat)) {
              throw new Error(`Path must stay strictly inside allowed root (${safeRoot})`);
            }
          }

          const merged1 = loadMergedResult(rec.room_id, rec.create_op_token);
          writtenSet = merged1.writtenSet;
          gitInit = merged1.gitInit;

          let committedAgents = ['agy', 'codex', 'claude', 'dsh', 'muse'];
          try {
            const parsedAgents = JSON.parse(committed.agents_json || '[]');
            if (Array.isArray(parsedAgents)) committedAgents = parsedAgents;
          } catch {}
          committedName = committed.name || rec.room_id;
          committedCharter = buildCharterMarkdown({
            name: committedName,
            goal: committed.goal ?? '',
            roomDir: matDir,
            agents: committedAgents,
            createdAt: committed.created_at || rec.created_at || new Date().toISOString(),
          });
          const scaffoldSpecs = [
            { fname: 'COLLAB-ROOM.md', body: committedCharter, hadBefore: rec.had_charter_before },
            ...(rec.write_agent_pointers === false ? [] : [
              { fname: 'AGENTS.md', body: buildAgentsPointerMarkdown({ name: committedName }), hadBefore: rec.had_agents_before },
              { fname: 'CLAUDE.md', body: buildClaudePointerMarkdown(), hadBefore: rec.had_claude_before },
            ]),
          ];
          const pendingSameDirSibs = [];
          for (const sibId of findSameDirRoomIdsNoUnrelatedStat(rawPrepare, rec.room_id, matDir, { includeSelf: false })) {
            const sibPendingRow = readPendingStmt.get(`room_pending_scaffold:${sibId}`);
            if (!sibPendingRow?.value) continue;
            try {
              const parsedSibPending = JSON.parse(sibPendingRow.value);
              if (parsedSibPending?.room_dir && sameCanonicalDir(parsedSibPending.room_dir, matDir)) {
                pendingSameDirSibs.push(sibId);
              }
            } catch {}
          }
          for (const { fname, body, hadBefore } of scaffoldSpecs) {
            if (writeFileExclusiveAtomic(matDir, fname, body)) {
              writtenSet.add(fname);
              for (const sibId of pendingSameDirSibs) {
                recordAcceptedSiblingScaffoldHashTx(rawPrepare, sibId, matDir, fname, body);
              }
            } else if (hadBefore === true) {
              // Genuine pre-existing user file prior to createCollabRoom; preserve verbatim.
            } else {
              const existingBody = fs.readFileSync(path.join(matDir, fname), 'utf8');
              if (existingBody === body) {
                if (hadBefore === false) writtenSet.add(fname);
              } else if (matchesSameDirSiblingScaffold(fname, existingBody, rec.room_id, matDir)) {
                // Same-dir sibling room already materialized the shared scaffold file cleanly; remember fingerprint in case sibling relocates.
                recordAcceptedSiblingScaffoldHashTx(rawPrepare, rec.room_id, matDir, fname, existingBody);
              } else if (matchesAcceptedSiblingScaffoldHash(rawPrepare, rec.room_id, matDir, fname, existingBody)) {
                // Accepted fingerprint from a sibling room that later moved away.
              } else {
                throw new Error(
                  `ROOM_SCAFFOLD_CONFLICT: existing ${fname} in ${matDir} does not match committed scaffold content (had_before=${String(hadBefore)}); preserving file and keeping room_pending_scaffold`,
                );
              }
            }
          }
          const inboxDir = path.join(matDir, 'inbox');
          fs.mkdirSync(inboxDir, { recursive: true });
          if (fs.lstatSync(inboxDir).isSymbolicLink()) {
            throw new Error('Security rule: room inbox must not be a symlink');
          }
          try { writeFileExclusiveAtomic(inboxDir, '.gitkeep', ''); } catch (gitkeepErr) {
            if (gitkeepErr?.message?.startsWith('EXCLUSIVE_PUBLISH_UNSUPPORTED')) throw gitkeepErr;
          }

          if (rec.create_git_repo) {
            const gitDirPath = path.join(matDir, '.git');
            if (!pathExistsNoFollow(gitDirPath)) {
              try {
                execFileSync('git', ['init', '-b', 'main'], {
                  cwd: matDir,
                  encoding: 'utf8',
                  windowsHide: true,
                  timeout: 5000,
                });
                gitInit = isValidGitWorkTree(matDir);
              } catch { /* git optional */ }
            } else if (rec.had_git_before === false) {
              try {
                const gst = fs.lstatSync(gitDirPath);
                if (!gst.isSymbolicLink() && gst.isDirectory() && isValidGitWorkTree(matDir)) {
                  gitInit = true;
                }
              } catch {}
            }
          }
          persistMergedResultTx(rec.room_id, rec.create_op_token, writtenSet, gitInit);
          rawExec('COMMIT;');
          startedPhase1Tx = false;
          phase1Active = true;
        } catch (p1Err) {
          if (startedPhase1Tx) {
            try { rawExec('ROLLBACK;'); } catch {}
            startedPhase1Tx = false;
          }
          throw p1Err;
        }
        if (!phase1Active) continue;

        // Phase 2 (outside Phase 1 TX; acquires .CLAIMS.md.lock / .ROOM-LOG.md.lock BEFORE BEGIN IMMEDIATE)
        const st2 = checkStillCurrent(row.key, row.value, rec);
        if (!st2.current) continue;

        const claimsPath = path.join(matDir, 'CLAIMS.md');
        let needsClaimsSync = false;
        if (!pathExistsNoFollow(claimsPath)) {
          let abortedBySupersede = false;
          withRoomFileLock(matDir, '.CLAIMS.md.lock', () => {
            let startedClaimsTx = false;
            try {
              rawExec('BEGIN IMMEDIATE;');
              startedClaimsTx = true;
              const stC = checkStillCurrent(row.key, row.value, rec);
              if (!stC.current) {
                abortedBySupersede = true;
                rawExec('COMMIT;');
                startedClaimsTx = false;
                return;
              }
              if (!pathExistsNoFollow(claimsPath)) {
                const initialClaimsBody = renderClaimsMarkdown(db, stC.committed, rawPrepare, { dbId: myDbId, realDir: matDir });
                try {
                  fs.writeFileSync(claimsPath, initialClaimsBody, { encoding: 'utf8', flag: 'wx' });
                  if (!rec.dir_changed) {
                    rawPrepare('UPDATE collab_rooms SET claims_file_dirty = 0 WHERE room_id = ?').run(rec.room_id);
                  } else {
                    needsClaimsSync = true;
                  }
                  if (!rec.had_claims_before) writtenSet.add('CLAIMS.md');
                } catch (writeErr) {
                  if (writeErr?.code === 'EEXIST') {
                    needsClaimsSync = true;
                  } else {
                    try { if (pathExistsNoFollow(claimsPath)) fs.unlinkSync(claimsPath); } catch {}
                    throw writeErr;
                  }
                }
              } else {
                needsClaimsSync = true;
              }
              rawExec('COMMIT;');
              startedClaimsTx = false;
            } catch (cErr) {
              if (startedClaimsTx) {
                try { rawExec('ROLLBACK;'); } catch {}
                startedClaimsTx = false;
              }
              throw cErr;
            }
          });
          if (abortedBySupersede) continue;
        } else if (rec.dir_changed || rec.needs_missing_file_reconcile || Number(st2.committed.claims_file_dirty || 0) === 1) {
          needsClaimsSync = true;
        } else if (!rec.had_claims_before) {
          const lstClaims = fs.lstatSync(claimsPath);
          if (lstClaims.isSymbolicLink() || !lstClaims.isFile()) {
            throw new Error('Security rule: CLAIMS.md must not be a symlink or non-file');
          }
          const existingClaimsText = fs.readFileSync(claimsPath, 'utf8');
          if (!existingClaimsText.includes('|---|---|---|---|---|')) {
            needsClaimsSync = true;
          }
        }

        if (needsClaimsSync) {
          const stBeforeClaimsSync = checkStillCurrent(row.key, row.value, rec);
          if (!stBeforeClaimsSync.current) continue;
          syncClaimsMarkdownFile(db, stBeforeClaimsSync.committed);
          if (!rec.had_claims_before && pathExistsNoFollow(claimsPath)) {
            writtenSet.add('CLAIMS.md');
          }
        }

        if (!checkStillCurrent(row.key, row.value, rec).current) continue;
        const roomLogPath = path.join(matDir, 'ROOM-LOG.md');
        const needLogMissingCheck = !pathExistsNoFollow(roomLogPath)
          && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(rec.room_id));
        syncCommittedRoomLogsToFile(db, rec.room_id, { bestEffort: false, checkMissingFiles: needLogMissingCheck });
        if (!rec.had_room_log_before && pathExistsNoFollow(roomLogPath)) {
          writtenSet.add('ROOM-LOG.md');
        }

        if (rec.dir_changed && Array.isArray(rec.prior_sibling_room_ids) && rec.prior_sibling_room_ids.length > 0) {
          for (const sibId of rec.prior_sibling_room_ids) {
            syncCommittedRoomLogsToFile(db, sibId, { bestEffort: true });
            syncDirtyClaimsMarkdownFiles(db, sibId, { bestEffort: true, checkMissingFiles: true });
          }
        }
        flushPendingOrphanDirCleanups(db, rec.room_id, { bestEffort: true });

        // Phase 3: final non-superseded verification & atomic completion commit
        const stBeforeP3 = checkStillCurrent(row.key, row.value, rec);
        if (!stBeforeP3.current) continue;
        const charterPath = path.join(matDir, 'COLLAB-ROOM.md');
        if (!pathExistsNoFollow(charterPath) || !pathExistsNoFollow(claimsPath) || !pathExistsNoFollow(roomLogPath)) {
          throw new Error(`Room scaffold verification incomplete for ${rec.room_id}`);
        }
        const charterLst = fs.lstatSync(charterPath);
        const claimsLst = fs.lstatSync(claimsPath);
        const logLst = fs.lstatSync(roomLogPath);
        if (
          charterLst.isSymbolicLink() || !charterLst.isFile()
          || claimsLst.isSymbolicLink() || !claimsLst.isFile()
          || logLst.isSymbolicLink() || !logLst.isFile()
        ) {
          throw new Error(`Room scaffold contains symlink or non-file artifact for ${rec.room_id}`);
        }
        if (rec.had_charter_before !== true) {
          const existingCharterBody = fs.readFileSync(charterPath, 'utf8');
          if (
            existingCharterBody !== committedCharter
            && !matchesSameDirSiblingScaffold('COLLAB-ROOM.md', existingCharterBody, rec.room_id, matDir)
            && !matchesAcceptedSiblingScaffoldHash(rawPrepare, rec.room_id, matDir, 'COLLAB-ROOM.md', existingCharterBody)
          ) {
            throw new Error(
              `ROOM_SCAFFOLD_CONFLICT: COLLAB-ROOM.md content mismatch in ${matDir}; preserving file and keeping room_pending_scaffold`,
            );
          }
        }
        if (!rec.had_claims_before && !fs.readFileSync(claimsPath, 'utf8').includes('|---|---|---|---|---|')) {
          throw new Error(`Room claims file CLAIMS.md incomplete for ${rec.room_id}`);
        }

        let completedThisRow = false;
        let finalRoomName = stBeforeP3.committed?.name || committedName;
        let scaffoldEventId = 0;
        let scaffoldPayloadObj = null;
        let scaffoldPayloadJson = '';
        let scaffoldEventAt = '';
        let startedPhase3Tx = false;
        try {
          rawExec('BEGIN IMMEDIATE;');
          startedPhase3Tx = true;
          const st3 = checkStillCurrent(row.key, row.value, rec);
          if (st3.current) {
            finalRoomName = st3.committed?.name || finalRoomName;
            const finalMerged = loadMergedResult(rec.room_id, rec.create_op_token);
            for (const f of finalMerged.writtenSet) writtenSet.add(f);
            gitInit = gitInit || finalMerged.gitInit;
            scaffoldPayloadObj = {
              room_id: rec.room_id,
              room_name: finalRoomName,
              room_dir: matDir,
              create_op_token: rec.create_op_token || '',
              files_written: [...writtenSet],
              git_initialized: gitInit,
            };
            scaffoldPayloadJson = JSON.stringify(scaffoldPayloadObj);
            scaffoldEventAt = new Date().toISOString();
            const evIns = insertEventStmt.run(scaffoldPayloadJson, scaffoldEventAt);
            if (Number(evIns?.changes || 0) !== 1 || Number(evIns?.lastInsertRowid || 0) <= 0) {
              throw new Error(
                `ROOM_SCAFFOLD_EVENT_NOT_INSERTED: failed to persist room.scaffolded event for ${rec.room_id} (changes=${Number(evIns?.changes || 0)})`,
              );
            }
            scaffoldEventId = Number(evIns.lastInsertRowid);
            persistMergedResultTx(rec.room_id, rec.create_op_token, writtenSet, gitInit);
            deleteExact.run(row.key, row.value);
            rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, matDir));
            completedThisRow = true;
          } else if (!st3.supersededByNewPending) {
            deleteExact.run(row.key, row.value);
            rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, matDir));
          }
          rawExec('COMMIT;');
          startedPhase3Tx = false;
        } catch (p3Err) {
          if (startedPhase3Tx) {
            try { rawExec('ROLLBACK;'); } catch {}
            startedPhase3Tx = false;
          }
          throw p3Err;
        }

        if (completedThisRow) {
          if (scaffoldEventId > 0) {
            db.__committedEventTip = Math.max(Number(db.__committedEventTip || 0), scaffoldEventId);
          }
          publishCommittedBusEvent(db, {
            eventType: 'room.scaffolded',
            payload: {
              id: scaffoldEventId,
              task_id: null,
              actor: 'collab-hub',
              payload: scaffoldPayloadObj,
              created_at: scaffoldEventAt,
              source_pid: process.pid,
            },
            rawPayloadJson: scaffoldPayloadJson,
            verifyPersisted: false,
          });
          materialized += 1;
          lastWritten = [...writtenSet];
          lastGitInit = gitInit;
        }
      } catch (matErr) {
        if (!firstError) firstError = matErr;
        scaffoldErrors.push({ room_id: rec.room_id, error: matErr.message });
        console.error(`[collab-hub] room scaffold warning (${rec.room_id}): ${matErr.message}`);
      }
    }
  } finally {
    FLUSHING_ROOM_SCAFFOLDS_DBS.delete(db);
  }
  if (!bestEffort && firstError) throw firstError;
  return { materialized, filesWritten: lastWritten, gitInitialized: lastGitInit, errors: scaffoldErrors };
}

/**
 * Create (or preview) a shared multi-agent collaboration room folder, register it in SQLite
 * `collab_rooms`, initialize dual-layer `CLAIMS.md`/`ROOM-LOG.md`/`inbox/`, and optionally
 * register CLI agents & launch discovered apps.
 */
export async function createCollabRoom(db, {
  name,
  goal = '',
  projectDir = null,
  writeAgentPointers = true,
  agents = ['agy', 'codex', 'claude', 'dsh', 'muse'],
  createGitRepo = true,
  autoRegisterClis = [],
  launchApps = [],
  confirmed = false,
  workspaceRoot = WORKSPACE_ROOT,
  discoverDeps = {},
} = {}) {
  const cleanName = String(name || '').trim();
  if (!ROOM_NAME_RE.test(cleanName)) {
    throw new Error('Invalid room name: use 2-49 alphanumeric, dot, dash, or underscore characters');
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Workspace root does not exist: ${resolvedRoot}`);
  }
  const rootAbs = fs.realpathSync.native(resolvedRoot);
  let roomDir;
  if (projectDir && String(projectDir).trim()) {
    const resolvedProj = resolveProjectDir(String(projectDir).trim(), { requireSubdir: false, workspaceRoot: resolvedRoot, extraRoots: [] });
    roomDir = path.resolve(resolvedProj.windows);
    const relProj = path.relative(rootAbs, roomDir);
    if (relProj.startsWith('..') || path.isAbsolute(relProj)) {
      throw new Error(`Security rule: project_dir must stay inside allowed workspace root (${rootAbs})`);
    }
  } else {
    roomDir = path.resolve(rootAbs, cleanName);
    assertWithinRoot(roomDir, rootAbs);
  }

  if (fs.existsSync(roomDir)) {
    const lst = fs.lstatSync(roomDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error('Security rule: room path must be a regular directory (symlinks/junctions are forbidden).');
    }
    const realExisting = fs.realpathSync(roomDir);
    const relReal = path.relative(rootAbs, realExisting);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error(`Path must stay strictly inside allowed root (${rootAbs})`);
    }
  }

  const discovery = await discoverLocalAgents(db, discoverDeps);
  const cliById = new Map((discovery.cli_agents || []).filter((c) => c.found).map((c) => [c.id, c]));
  const appById = new Map((discovery.desktop_apps || []).filter((a) => a.found).map((a) => [a.id, a]));

  const requestedClis = Array.isArray(autoRegisterClis) ? autoRegisterClis.map(String) : [];
  const requestedApps = Array.isArray(launchApps) ? launchApps.map(String) : [];

  const cliPlan = requestedClis.map((id) => {
    const found = cliById.get(id);
    return found
      ? { id, found: true, already_registered: found.already_registered, path: found.path, registration: found.suggested_registration }
      : { id, found: false, reason: 'CLI not detected on this host' };
  });

  const launchPlan = requestedApps.map((id) => {
    const found = appById.get(id);
    if (!found) return { id, found: false, reason: 'Desktop app not detected on this host' };
    const args = typeof found.launch_args === 'function'
      ? found.launch_args(roomDir)
      : (id === 'windows-terminal' ? ['-d', roomDir] : (id === 'claude-desktop' ? [] : [roomDir]));
    return { id, name: found.name, found: true, executable: found.path, args };
  });

  const targetFiles = writeAgentPointers === false
    ? ['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md']
    : ['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md', 'CLAIMS.md', 'ROOM-LOG.md'];
  const filesPlan = targetFiles.map((file) => ({
    file,
    action: fs.existsSync(path.join(roomDir, file)) ? 'skip_exists' : 'write',
  }));

  if (confirmed !== true) {
    return {
      ok: true,
      dry_run: true,
      room_name: cleanName,
      room_dir: roomDir,
      already_exists: fs.existsSync(roomDir),
      create_git_repo: Boolean(createGitRepo),
      files_plan: filesPlan,
      files_to_write: filesPlan.filter((f) => f.action === 'write').map((f) => f.file),
      cli_registration_plan: cliPlan,
      app_launch_plan: launchPlan,
      available_clis: [...cliById.keys()],
      available_apps: [...appById.keys()],
      hint: 'Pass confirmed=true to create the room directory, register selected CLIs, and launch selected apps.',
    };
  }

  const dirExistedBefore = fs.existsSync(roomDir);
  const parentRealDir = dirExistedBefore ? null : fs.realpathSync(path.dirname(roomDir));
  const realRoomDir = dirExistedBefore
    ? fs.realpathSync(roomDir)
    : path.join(parentRealDir, path.basename(roomDir));
  const relFinal = path.relative(rootAbs, realRoomDir);
  if (relFinal.startsWith('..') || path.isAbsolute(relFinal)) {
    throw new Error(`Path must stay strictly inside allowed root (${rootAbs})`);
  }

  const createdAt = new Date().toISOString();
  const roomId = `room_${cleanName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
  const createOpToken = randomUUID().replaceAll('-', '');
  const hadCharterBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, 'COLLAB-ROOM.md')) : false;
  const hadAgentsBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, 'AGENTS.md')) : false;
  const hadClaudeBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, 'CLAUDE.md')) : false;
  const hadClaimsBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, 'CLAIMS.md')) : false;
  const hadRoomLogBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, 'ROOM-LOG.md')) : false;
  const hadGitBefore = dirExistedBefore ? pathExistsNoFollow(path.join(realRoomDir, '.git')) : false;

  // Register room + initial log entry (and inside outer TX, agent/memory/event rows) atomically BEFORE filesystem materialization.
  const rawExec = db.__origExec || db.exec.bind(db);
  const useInitTx = !db.isTransaction;
  const spRoom = useInitTx ? '' : `sp_room_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let startedInitTx = false;
  let activeSavepoint = false;
  let insertedUnsyncedInit = false;
  let dirChanged = false;
  let needsMissingFileReconcile = false;
  let priorRealDir = null;
  let effectiveRoomId = roomId;
  let effectiveName = cleanName;
  let effectiveAgents = agents;
  let effectiveCharter = buildCharterMarkdown({ name: cleanName, goal, roomDir: realRoomDir, agents, createdAt });
  const priorSiblingRoomIds = [];
  const registeredClis = [];
  const launchedApps = [];
  if (useInitTx) {
    db.exec('BEGIN IMMEDIATE;');
    startedInitTx = true;
  } else {
    rawExec(`SAVEPOINT ${spRoom};`);
    activeSavepoint = true;
  }
  try {
    const priorRoom = db.prepare('SELECT room_id, name, room_dir, goal, agents_json, created_at FROM collab_rooms WHERE room_id = ? OR name = ?').get(roomId, cleanName);
    effectiveRoomId = priorRoom?.room_id || roomId;
    priorRealDir = priorRoom?.room_dir ? (safeRoomRealDir(priorRoom.room_dir) || priorRoom.room_dir) : null;
    dirChanged = Boolean(priorRealDir && !sameCanonicalDir(priorRealDir, realRoomDir));
    const dirChangedFlag = dirChanged ? 1 : 0;

    let effHadCharterBefore = hadCharterBefore;
    let effHadAgentsBefore = hadAgentsBefore;
    let effHadClaudeBefore = hadClaudeBefore;
    let effHadClaimsBefore = hadClaimsBefore;
    let effHadRoomLogBefore = hadRoomLogBefore;
    let effHadGitBefore = hadGitBefore;
    const existingPendingRow = db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${effectiveRoomId}`);
    if (existingPendingRow?.value) {
      try {
        const prevPending = JSON.parse(existingPendingRow.value);
        if (prevPending?.room_dir && sameCanonicalDir(prevPending.room_dir, realRoomDir)) {
          if (prevPending.had_charter_before !== true) effHadCharterBefore = prevPending.had_charter_before;
          if (prevPending.had_agents_before !== true) effHadAgentsBefore = prevPending.had_agents_before;
          if (prevPending.had_claude_before !== true) effHadClaudeBefore = prevPending.had_claude_before;
          if (prevPending.had_claims_before !== true) effHadClaimsBefore = prevPending.had_claims_before;
          if (prevPending.had_room_log_before !== true) effHadRoomLogBefore = prevPending.had_room_log_before;
          if (prevPending.had_git_before !== true) effHadGitBefore = prevPending.had_git_before;
        }
      } catch {}
    }

    const hasOwnClaims = Boolean(db.prepare('SELECT 1 FROM room_claims WHERE room_id = ? LIMIT 1').get(effectiveRoomId));
    const hasOwnLogs = Boolean(db.prepare('SELECT 1 FROM room_log WHERE room_id = ? LIMIT 1').get(effectiveRoomId));
    const markClaimsDirtyFlag = (!effHadClaimsBefore || (dirChanged && hasOwnClaims)) ? 1 : 0;

    db.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        room_dir = excluded.room_dir,
        goal = CASE WHEN excluded.goal != '' THEN excluded.goal ELSE collab_rooms.goal END,
        agents_json = excluded.agents_json,
        room_log_last_size = CASE WHEN ? = 1 THEN 0 ELSE collab_rooms.room_log_last_size END,
        room_log_reconcile_needed = CASE WHEN ? = 1 THEN 1 ELSE collab_rooms.room_log_reconcile_needed END,
        claims_file_dirty = CASE WHEN ? = 1 THEN 1 ELSE collab_rooms.claims_file_dirty END,
        updated_at = excluded.updated_at
    `).run(roomId, cleanName, realRoomDir, String(goal || ''), JSON.stringify(agents), markClaimsDirtyFlag, createdAt, createdAt, dirChangedFlag, dirChangedFlag, markClaimsDirtyFlag);

    recordRoomCanonicalDir(db.prepare.bind(db), effectiveRoomId, realRoomDir, realRoomDir, createdAt);
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      `room_create_token:${effectiveRoomId}`,
      createOpToken,
      createdAt,
    );
    db.prepare('DELETE FROM hub_meta WHERE key = ?').run(
      `room_orphan_cleanup:${effectiveRoomId}:${canonicalDirHash16(realRoomDir)}`,
    );

    if (dirChanged) {
      db.prepare('DELETE FROM hub_meta WHERE key IN (?, ?)').run(
        `room_log_anchor:${effectiveRoomId}`,
        `room_log_verified_scan:${effectiveRoomId}`,
      );
      if (priorRealDir) {
        const movedLegacySigItems = collectRoomLegacyClaimSigItems(db.prepare.bind(db), effectiveRoomId);
        const foundSiblings = findSameDirRoomIdsNoUnrelatedStat(db.prepare.bind(db), effectiveRoomId, priorRealDir, { includeSelf: false });
        for (const sibId of foundSiblings) {
          priorSiblingRoomIds.push(sibId);
          db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1, claims_file_dirty = 1 WHERE room_id = ?').run(sibId);
          db.prepare('DELETE FROM hub_meta WHERE key IN (?, ?)').run(
            `room_log_anchor:${sibId}`,
            `room_log_verified_scan:${sibId}`,
          );
        }
        if (priorSiblingRoomIds.length > 0) {
          if (movedLegacySigItems.length > 0) {
            recordMovedDirLegacyClaimSigsTx(db.prepare.bind(db), priorRealDir, movedLegacySigItems, createdAt);
          }
          const pendingSiblingsAtPriorDir = [];
          for (const sibId of priorSiblingRoomIds) {
            const sibPendingRaw = db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${sibId}`)?.value;
            if (!sibPendingRaw) continue;
            let sibPendingObj = null;
            try { sibPendingObj = JSON.parse(sibPendingRaw); } catch {}
            if (sibPendingObj?.room_dir && sameCanonicalDir(sibPendingObj.room_dir, priorRealDir)) {
              pendingSiblingsAtPriorDir.push(sibId);
            }
          }
          if (pendingSiblingsAtPriorDir.length > 0) {
            const priorAccepted = readAcceptedScaffoldRecord(db.prepare.bind(db), effectiveRoomId, priorRealDir);
            const priorOwnHashes = buildRoomScaffoldFingerprints(priorRoom, priorRealDir);
            const diskScaffold = readOnDiskScaffoldHashes(priorRealDir);
            for (const sibId of pendingSiblingsAtPriorDir) {
              for (const fname of ACCEPTED_SCAFFOLD_FILES) {
                const diskHash = diskScaffold.hashes[fname];
                if (diskHash) {
                  const acceptedList = Array.isArray(priorAccepted[fname]) ? priorAccepted[fname] : [];
                  if (priorOwnHashes[fname] === diskHash || acceptedList.includes(diskHash)) {
                    recordAcceptedSiblingScaffoldHashTx(db.prepare.bind(db), sibId, priorRealDir, fname, diskHash, { isHash: true, now: createdAt });
                  }
                } else if (diskScaffold.unreadable.has(fname)) {
                  if (priorOwnHashes[fname]) {
                    recordAcceptedSiblingScaffoldHashTx(db.prepare.bind(db), sibId, priorRealDir, fname, priorOwnHashes[fname], { isHash: true, now: createdAt });
                  }
                  for (const hashVal of (priorAccepted[fname] || [])) {
                    recordAcceptedSiblingScaffoldHashTx(db.prepare.bind(db), sibId, priorRealDir, fname, hashVal, { isHash: true, now: createdAt });
                  }
                }
              }
            }
          }
        } else {
          enqueueOrphanDirCleanupTx(db.prepare.bind(db), {
            roomId: effectiveRoomId,
            priorRealDir,
            logPending: hasOwnLogs,
            claimsPending: hasOwnClaims || movedLegacySigItems.length > 0,
            legacySigs: movedLegacySigItems.map((x) => x.sig),
            now: createdAt,
          });
        }
        db.prepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(effectiveRoomId, priorRealDir));
      }
    }

    const existingInit = db.prepare('SELECT id FROM room_log WHERE room_id = ? AND is_system_init = 1 LIMIT 1').get(effectiveRoomId);
    needsMissingFileReconcile = Boolean(existingInit && !effHadRoomLogBefore);
    if (needsMissingFileReconcile) {
      db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ?').run(effectiveRoomId);
      if (hasOwnClaims && !effHadClaimsBefore) {
        db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(effectiveRoomId);
      }
    }
    if (!existingInit) {
      const initIns = db.prepare(`
        INSERT OR IGNORE INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init)
        VALUES (?, 'collab-hub', 'init', ?, ?, 0, 1)
      `).run(effectiveRoomId, `Room initialized: ${goal || cleanName}`, createdAt);
      if (Number(initIns.changes || 0) > 0) {
        insertedUnsyncedInit = true;
      }
    }

    const persistedRoom = db.prepare('SELECT name, goal, agents_json, created_at FROM collab_rooms WHERE room_id = ?').get(effectiveRoomId);
    if (persistedRoom) {
      effectiveName = persistedRoom.name || cleanName;
      try {
        const parsedEffAgents = JSON.parse(persistedRoom.agents_json || '[]');
        if (Array.isArray(parsedEffAgents)) effectiveAgents = parsedEffAgents;
      } catch {}
      effectiveCharter = buildCharterMarkdown({
        name: effectiveName,
        goal: persistedRoom.goal ?? String(goal || ''),
        roomDir: realRoomDir,
        agents: effectiveAgents,
        createdAt: persistedRoom.created_at || createdAt,
      });
    }

    for (const item of cliPlan) {
      if (!item.found || item.already_registered || !item.registration) continue;
      const reg = item.registration;
      registerAgent(db, {
        agentId: reg.agent_id,
        name: reg.name,
        driver: reg.driver,
        roles: reg.roles,
        config: reg.config,
      });
      registeredClis.push(reg.agent_id);
    }
    writeMemoryNote(db, {
      project: effectiveName,
      slug: 'collab-room-charter',
      title: `Shared Collab Room: ${effectiveName}`,
      author: 'collab-hub',
      tags: ['room', 'workspace', ...effectiveAgents.slice(0, 6)],
      content: effectiveCharter,
    });
    const createdEvId = logEvent(db, {
      eventType: 'room.created',
      actor: 'collab-hub',
      payload: {
        room_id: effectiveRoomId,
        room_name: effectiveName,
        room_dir: realRoomDir,
        create_git_repo: Boolean(createGitRepo),
        scaffold_status: 'pending',
        registered_clis: registeredClis,
      },
    });
    if (!(Number(createdEvId) > 0)) {
      throw new Error(
        `ROOM_CREATED_EVENT_NOT_INSERTED: failed to persist room.created audit event for ${effectiveRoomId}`,
      );
    }
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      `room_pending_scaffold:${effectiveRoomId}`,
      JSON.stringify({
        room_id: effectiveRoomId,
        room_dir: realRoomDir,
        root_abs: rootAbs,
        create_op_token: createOpToken,
        write_agent_pointers: writeAgentPointers !== false,
        create_git_repo: Boolean(createGitRepo),
        dir_changed: dirChanged,
        needs_missing_file_reconcile: needsMissingFileReconcile,
        had_charter_before: effHadCharterBefore,
        had_agents_before: effHadAgentsBefore,
        had_claude_before: effHadClaudeBefore,
        had_claims_before: effHadClaimsBefore,
        had_room_log_before: effHadRoomLogBefore,
        had_git_before: effHadGitBefore,
        prior_sibling_room_ids: priorSiblingRoomIds,
        created_at: createdAt,
      }),
      createdAt,
    );

    if (startedInitTx) {
      db.exec('COMMIT;');
      startedInitTx = false;
    } else if (activeSavepoint) {
      rawExec(`RELEASE SAVEPOINT ${spRoom};`);
      activeSavepoint = false;
    }
  } catch (txErr) {
    if (startedInitTx) {
      try { db.exec('ROLLBACK;'); } catch {}
      startedInitTx = false;
    } else if (activeSavepoint) {
      try { rawExec(`ROLLBACK TO SAVEPOINT ${spRoom};`); } catch {}
      try { rawExec(`RELEASE SAVEPOINT ${spRoom};`); } catch {}
      activeSavepoint = false;
    }
    throw txErr;
  } finally {
    if (startedInitTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
  }

  let filesWritten = [];
  let gitInitialized = false;

  if (useInitTx && !db.isTransaction) {
    const matRes = flushPendingRoomScaffolds(db, effectiveRoomId, { bestEffort: false, onlyToken: createOpToken });
    if (matRes.materialized > 0) {
      filesWritten = matRes.filesWritten;
      gitInitialized = matRes.gitInitialized;
    } else {
      try {
        const resRow = (db.__origPrepare || db.prepare.bind(db))('SELECT value FROM hub_meta WHERE key = ?').get(`room_create_result:${effectiveRoomId}`);
        if (resRow?.value) {
          const parsedRes = JSON.parse(resRow.value);
          if (parsedRes?.token === createOpToken) {
            filesWritten = Array.isArray(parsedRes.files_written) ? parsedRes.files_written.map(String) : [];
            gitInitialized = Boolean(parsedRes.git_initialized);
          }
        }
      } catch {}
    }

    for (const item of launchPlan) {
      if (!item.found || !item.executable) continue;
      const resLaunch = await launchDetachedApp(item.executable, item.args, realRoomDir);
      launchedApps.push({ id: item.id, ...resLaunch });
    }
    if (launchedApps.length > 0) {
      logEvent(db, {
        eventType: 'room.apps_launched',
        actor: 'collab-hub',
        payload: {
          room_id: effectiveRoomId,
          room_name: effectiveName,
          launched_apps: launchedApps,
        },
      });
    }
  } else {
    ensureRoomTxSettledHook(db);
  }

  return {
    ok: true,
    dry_run: false,
    room_id: effectiveRoomId,
    room_name: cleanName,
    room_dir: realRoomDir,
    files_written: filesWritten,
    files_plan: filesPlan,
    git_initialized: gitInitialized,
    registered_clis: registeredClis,
    launched_apps: launchedApps,
    available_clis: [...cliById.keys()],
    available_apps: [...appById.keys()],
  };
}

export function listCollabRooms(db, { skipExpire = false } = {}) {
  try {
    const nowIso = new Date().toISOString();
    if (!skipExpire) expireStaleClaimsTx(db, null, nowIso);
    const rooms = db.prepare('SELECT * FROM collab_rooms ORDER BY updated_at DESC').all();
    return rooms.map((r) => {
      let agents = [];
      try { agents = JSON.parse(r.agents_json || '[]'); } catch { agents = []; }
      const activeClaims = Number(db.prepare(
        "SELECT COUNT(*) AS c FROM room_claims WHERE room_id = ? AND status = 'active' AND (lease_expires_at IS NULL OR lease_expires_at > ?)",
      ).get(r.room_id, nowIso)?.c || 0);
      const logCount = Number(db.prepare('SELECT COUNT(*) AS c FROM room_log WHERE room_id = ?').get(r.room_id)?.c || 0);
      return {
        room_id: r.room_id,
        name: r.name,
        room_dir: r.room_dir,
        goal: r.goal || '',
        agents,
        active_claims: activeClaims,
        log_entries: logCount,
        dir_exists: fs.existsSync(r.room_dir),
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });
  } catch {
    return [];
  }
}

export function getRoomStatus(db, roomIdOrName, { readOnly = false } = {}) {
  const room = resolveRoomRow(db, roomIdOrName);
  let scaffoldError = '';
  if (!readOnly && !db.isTransaction) {
    const scaffoldRes = flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
    if (scaffoldRes?.errors?.length > 0) {
      scaffoldError = scaffoldRes.errors[0].error || 'ROOM_SCAFFOLD_ERROR';
    }
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const realDir = safeRoomRealDir(room.room_dir);
  if (!readOnly && realDir && !db.isTransaction) {
    recordRoomCanonicalDir(rawPrepare, room.room_id, room.room_dir, realDir);
  }
  const sameDirRoomIds = realDir
    ? findSameDirRoomIdsNoUnrelatedStat(rawPrepare, room.room_id, realDir, { includeSelf: true })
    : [room.room_id];
  const expiredCount = readOnly ? 0 : expireStaleClaimsTx(db, sameDirRoomIds);
  if (!readOnly) {
    if (!db.isTransaction) {
      syncDirtyClaimsMarkdownFiles(db, room.room_id, { bestEffort: true, checkMissingFiles: true });
      syncCommittedRoomLogsToFile(db, room.room_id, { bestEffort: true, checkMissingFiles: true });
      flushPendingOrphanDirCleanups(db, room.room_id, { bestEffort: true });
    } else if (expiredCount > 0) {
      syncClaimsMarkdownFile(db, room);
    }
  }
  const nowIso = new Date().toISOString();
  const rawActiveClaims = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active' ORDER BY updated_at DESC, claim_id ASC").all(room.room_id);
  const activeClaims = [];
  const effectiveExpired = [];
  for (const c of rawActiveClaims) {
    if (readOnly && c.lease_expires_at && c.lease_expires_at <= nowIso) {
      effectiveExpired.push({ ...c, status: 'expired' });
    } else {
      activeClaims.push(c);
    }
  }
  const inactiveClaims = [
    ...effectiveExpired,
    ...db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status != 'active' ORDER BY updated_at DESC, claim_id ASC LIMIT 60").all(room.room_id),
  ].slice(0, 60);
  const claims = [...activeClaims, ...inactiveClaims];
  const logs = db.prepare('SELECT * FROM room_log WHERE room_id = ? ORDER BY id DESC LIMIT 30').all(room.room_id);
  const inboxFiles = [];
  if (realDir) {
    const inboxRoot = path.join(realDir, 'inbox');
    if (fs.existsSync(inboxRoot)) {
      for (const agentEnt of fs.readdirSync(inboxRoot, { withFileTypes: true })) {
        if (!agentEnt.isDirectory() || agentEnt.isSymbolicLink()) continue;
        const aDir = path.join(inboxRoot, agentEnt.name);
        for (const fEnt of fs.readdirSync(aDir, { withFileTypes: true })) {
          if (fEnt.isFile() && !fEnt.isSymbolicLink()) {
            inboxFiles.push({ agent: agentEnt.name, rel_path: fEnt.name });
          }
        }
      }
    }
  }
  let agents = [];
  try { agents = JSON.parse(room.agents_json || '[]'); } catch { agents = []; }
  return {
    room_id: room.room_id,
    name: room.name,
    room_dir: room.room_dir,
    goal: room.goal || '',
    agents,
    claims,
    active_claims: claims.filter((c) => c.status === 'active'),
    logs,
    inbox_files: inboxFiles,
    expired_reclaimed: expiredCount,
    ...(scaffoldError ? { scaffold_error: scaffoldError } : {}),
  };
}

export function appendRoomLog(db, { roomId, actor = 'collab-hub', kind = 'note', message }) {
  const room = resolveRoomRow(db, roomId);
  const msg = String(message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 600);
  if (!msg) throw new Error('Room log message is required');
  const safeActor = String(actor || 'collab-hub').replace(/[^a-z0-9._-]/gi, '').slice(0, 32) || 'collab-hub';
  const safeKind = String(kind || 'note').replace(/[^a-z0-9._-]/gi, '').slice(0, 24) || 'note';
  const now = new Date().toISOString();

  const ins = db.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES (?, ?, ?, ?, ?, 0, 0)').run(
    room.room_id, safeActor, safeKind, msg, now,
  );
  const logId = Number(ins.lastInsertRowid);
  db.prepare('UPDATE collab_rooms SET updated_at = ? WHERE room_id = ?').run(now, room.room_id);

  if (db.isTransaction) {
    ensureRoomTxSettledHook(db);
  } else {
    flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
    syncCommittedRoomLogsToFile(db, room.room_id, { bestEffort: true });
    flushPendingOrphanDirCleanups(db, room.room_id, { bestEffort: true });
  }
  logEvent(db, { eventType: 'room.logged', actor: safeActor, payload: { room_id: room.room_id, kind: safeKind, message: msg.slice(0, 120) } });
  return { id: logId, room_id: room.room_id, actor: safeActor, kind: safeKind, message: msg, created_at: now };
}

function normalizeTaskScope(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48);
}

function isSameLeaseOwner(claim, ownerAgent, scope = '') {
  return claim.owner_agent === ownerAgent && String(claim.task_scope || '') === String(scope || '');
}

export function claimRoomPath(db, {
  roomId, pathGlob, ownerAgent, taskScope = '', ttlMinutes = 30, notes = '',
} = {}) {
  const room = resolveRoomRow(db, roomId);
  const cleanPath = normalizeClaimPath(pathGlob);
  const cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) throw new Error(`Invalid owner_agent "${ownerAgent}"`);
  const cleanScope = normalizeTaskScope(taskScope);
  const ttl = Math.max(1, Math.min(24 * 60, Number(ttlMinutes) || 30));
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttl * 60000).toISOString();
  let claimId = null;

  db.exec('BEGIN IMMEDIATE;');
  try {
    expireStaleClaimsTx(db, room.room_id, now);
    const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(room.room_id);
    for (const c of actives) {
      if (!isSameLeaseOwner(c, cleanOwner, cleanScope) && claimsOverlap(c.path_glob, cleanPath)) {
        const holder = c.task_scope ? `${c.owner_agent}#${c.task_scope}` : c.owner_agent;
        throw new Error(`CLAIM_CONFLICT: "${cleanPath}" overlaps active lease on "${c.path_glob}" held by "${holder}" until ${c.lease_expires_at}.`);
      }
    }
    const targetKey = canonicalRoomPath(cleanPath);
    const mine = actives.find((c) => isSameLeaseOwner(c, cleanOwner, cleanScope) && canonicalRoomPath(c.path_glob) === targetKey);
    if (mine) {
      claimId = mine.claim_id;
      recordSupersededLegacyClaimSigTx(db, room.room_id, mine, now);
      db.prepare('UPDATE room_claims SET lease_expires_at = ?, notes = ?, updated_at = ? WHERE claim_id = ?')
        .run(expiresAt, String(notes || mine.notes || '').slice(0, 200), now, claimId);
    } else {
      claimId = `clm_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
      db.prepare(`
        INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
      `).run(claimId, room.room_id, cleanPath, cleanOwner, cleanScope, expiresAt, String(notes || '').slice(0, 200), now, now);
    }
    db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, room.room_id);
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  if (!db.isTransaction) {
    flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
  }
  syncClaimsMarkdownFile(db, room);
  const scopeNote = cleanScope ? ` [${cleanScope}]` : '';
  appendRoomLog(db, { roomId: room.room_id, actor: cleanOwner, kind: 'claim', message: `Claimed \`${cleanPath}\`${scopeNote} for ${ttl}m (until ${expiresAt})` });
  return db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(claimId);
}

export function renewRoomClaim(db, { claimId, ownerAgent, taskScope = null, ttlMinutes = 30 } = {}) {
  const cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) {
    throw new Error('owner_agent is required to renew a room claim');
  }
  const hasScope = taskScope !== null && taskScope !== undefined;
  const cleanScope = hasScope ? normalizeTaskScope(taskScope) : null;
  const now = new Date().toISOString();
  const useLocalTx = !db.isTransaction;
  let startedTx = false;
  let room;
  let updatedRow;
  if (useLocalTx) {
    db.exec('BEGIN IMMEDIATE;');
    startedTx = true;
  }
  try {
    const row = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(String(claimId || ''));
    if (!row) throw new Error(`Claim not found: ${claimId}`);
    if (row.status !== 'active') throw new Error(`Cannot renew non-active claim (${row.status})`);
    if (row.owner_agent !== cleanOwner || (hasScope && String(row.task_scope || '') !== cleanScope)) {
      const holder = row.task_scope ? `${row.owner_agent}#${row.task_scope}` : row.owner_agent;
      throw new Error(`CLAIM_CONFLICT: Only owner "${holder}" may renew claim ${claimId}`);
    }
    room = resolveRoomRow(db, row.room_id);
    const ttl = Math.max(1, Math.min(24 * 60, Number(ttlMinutes) || 30));
    const expiresAt = new Date(Date.now() + ttl * 60000).toISOString();
    recordSupersededLegacyClaimSigTx(db, room.room_id, row, now);
    db.prepare('UPDATE room_claims SET lease_expires_at = ?, updated_at = ? WHERE claim_id = ?').run(expiresAt, now, row.claim_id);
    db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, room.room_id);
    updatedRow = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id);
    if (startedTx) {
      db.exec('COMMIT;');
      startedTx = false;
    }
  } finally {
    if (startedTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
  }
  syncClaimsMarkdownFile(db, room);
  return updatedRow;
}

export function releaseRoomClaim(db, { claimId = null, roomId = null, pathGlob = null, ownerAgent, taskScope = null, expectedNotes = null } = {}) {
  const cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) {
    throw new Error('owner_agent is required to release a room claim');
  }
  const hasScope = taskScope !== null && taskScope !== undefined;
  const cleanScope = hasScope ? normalizeTaskScope(taskScope) : null;
  const hasExpectedNotes = expectedNotes !== null && expectedNotes !== undefined && (!Array.isArray(expectedNotes) || expectedNotes.length > 0);
  const allowedNotesList = hasExpectedNotes
    ? [...new Set((Array.isArray(expectedNotes) ? expectedNotes : [expectedNotes]).map((n) => String(n ?? '').slice(0, 200)))]
    : [];
  const now = new Date().toISOString();
  const useLocalTx = !db.isTransaction;
  let startedTx = false;
  let room = null;
  let releasedRow = null;
  let earlyReturn = null;
  if (useLocalTx) {
    db.exec('BEGIN IMMEDIATE;');
    startedTx = true;
  }
  try {
    let row = null;
    if (claimId) {
      row = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(String(claimId));
    } else if (roomId && pathGlob) {
      const targetRoom = resolveRoomRow(db, roomId);
      const cleanKey = canonicalRoomPath(pathGlob);
      const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(targetRoom.room_id);
      if (hasScope) {
        row = actives.find((c) => isSameLeaseOwner(c, cleanOwner, cleanScope) && canonicalRoomPath(c.path_glob) === cleanKey)
          || actives.find((c) => canonicalRoomPath(c.path_glob) === cleanKey)
          || null;
      } else {
        row = actives.find((c) => c.owner_agent === cleanOwner && canonicalRoomPath(c.path_glob) === cleanKey)
          || actives.find((c) => canonicalRoomPath(c.path_glob) === cleanKey)
          || null;
      }
    }
    if (!row) throw new Error('Matching active room claim not found');
    if (row.owner_agent !== cleanOwner || (hasScope && String(row.task_scope || '') !== cleanScope)) {
      const holder = row.task_scope ? `${row.owner_agent}#${row.task_scope}` : row.owner_agent;
      throw new Error(`CLAIM_CONFLICT: claim ${row.claim_id} is owned by "${holder}", not "${hasScope && cleanScope ? `${cleanOwner}#${cleanScope}` : cleanOwner}"`);
    }
    if (hasExpectedNotes && !allowedNotesList.includes(String(row.notes || ''))) {
      earlyReturn = { ...row, released: false, skipped: 'generation_mismatch' };
    } else {
      room = resolveRoomRow(db, row.room_id);
      let upd;
      if (!hasExpectedNotes) {
        upd = db.prepare("UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active'")
          .run(now, row.claim_id);
      } else if (allowedNotesList.length === 1) {
        upd = db.prepare("UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active' AND notes = ?")
          .run(now, row.claim_id, allowedNotesList[0]);
      } else {
        const placeholders = allowedNotesList.map(() => '?').join(', ');
        upd = db.prepare(`UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active' AND notes IN (${placeholders})`)
          .run(now, row.claim_id, ...allowedNotesList);
      }
      if (Number(upd.changes || 0) === 0) {
        earlyReturn = { ...(db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id) || row), released: false, skipped: 'already_changed' };
      } else {
        db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, room.room_id);
        releasedRow = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id);
      }
    }
    if (startedTx) {
      db.exec('COMMIT;');
      startedTx = false;
    }
  } finally {
    if (startedTx) {
      try { db.exec('ROLLBACK;'); } catch {}
    }
  }
  if (earlyReturn) return earlyReturn;
  syncClaimsMarkdownFile(db, room);
  const scopeNote = releasedRow.task_scope ? ` [${releasedRow.task_scope}]` : '';
  appendRoomLog(db, { roomId: room.room_id, actor: releasedRow.owner_agent, kind: 'release', message: `Released \`${releasedRow.path_glob}\`${scopeNote}` });
  return releasedRow;
}

export function reconcileStaleClaimsInAllRooms(db) {
  const now = new Date().toISOString();
  const expired = expireStaleClaimsTx(db, null, now);
  let roomsUpdated = 0;
  if (!db.isTransaction) {
    flushPendingMemoryExports(db, { bestEffort: true });
  flushPendingRoomScaffolds(db, null, { bestEffort: true });
    flushPendingOrphanDirCleanups(db, null, { bestEffort: true });
    roomsUpdated = syncDirtyClaimsMarkdownFiles(db, null, { bestEffort: true, checkMissingFiles: true });
    syncCommittedRoomLogsToFile(db, null, { bestEffort: true, checkMissingFiles: true });
  } else if (expired > 0) {
    for (const room of db.prepare('SELECT * FROM collab_rooms').all()) {
      try { if (syncClaimsMarkdownFile(db, room)) roomsUpdated += 1; } catch {}
    }
  }
  return { expired, rooms_updated: roomsUpdated, checked_at: now };
}

function assertNoSymlinkSegments(relPath, baseRealDir) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  let cur = baseRealDir;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Security rule: symlink segment forbidden inside room (${seg})`);
      }
      assertWithinRoot(fs.realpathSync(cur), baseRealDir);
    }
  }
  return cur;
}

/**
 * Safely promote a staged file from `inbox/<agent>/<relPath>` into the shared room root.
 * Checks canonical path jails & intermediate symlink segments, scans bytes for inline secrets,
 * holds `BEGIN IMMEDIATE` across active lease check + atomic write/rename, and requires `confirmed === true`.
 */
export function promoteInboxFile(db, {
  roomId, agent, relPath, destRelPath = null, taskScope = '', confirmed = false, approvalId = null,
} = {}) {
  const room = resolveRoomRow(db, roomId);
  const cleanAgent = String(agent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanAgent)) throw new Error(`Invalid agent "${agent}"`);
  const cleanScope = normalizeTaskScope(taskScope);
  const realDir = safeRoomRealDir(room.room_dir);
  if (!realDir) throw new Error(`Room directory missing on disk: ${room.room_dir}`);

  const srcRel = normalizeClaimPath(relPath);
  const dstRel = normalizeClaimPath(destRelPath || srcRel);
  const inboxRoot = path.join(realDir, 'inbox');
  if (!fs.existsSync(inboxRoot) || fs.lstatSync(inboxRoot).isSymbolicLink()) {
    throw new Error('Security rule: room inbox root missing or symlinked');
  }
  const inboxAgentRoot = path.join(inboxRoot, cleanAgent);
  if (!fs.existsSync(inboxAgentRoot) || fs.lstatSync(inboxAgentRoot).isSymbolicLink()) {
    throw new Error(`Staged agent inbox directory missing or symlinked: inbox/${cleanAgent}`);
  }
  const realInboxAgentRoot = fs.realpathSync(inboxAgentRoot);
  assertWithinRoot(realInboxAgentRoot, realDir);

  const srcAbs = assertNoSymlinkSegments(srcRel, realInboxAgentRoot);
  assertWithinRoot(srcAbs, realInboxAgentRoot);
  if (!fs.existsSync(srcAbs)) throw new Error(`Staged inbox file not found: inbox/${cleanAgent}/${srcRel}`);
  const srcLstat = fs.lstatSync(srcAbs);
  if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) {
    throw new Error('Security rule: inbox promote source must be a regular non-symlink file');
  }

  const buf = fs.readFileSync(srcAbs);
  if (bufferHasInlineSecret(buf)) {
    throw new Error(`Security rule: inline secret detected in inbox/${cleanAgent}/${srcRel}; refusing promotion.`);
  }
  const contentSha256 = createHash('sha256').update(buf).digest('hex');

  const dstLower = dstRel.toLowerCase();
  if (
    dstLower === '.git' || dstLower.startsWith('.git/')
    || dstLower === 'inbox' || dstLower.startsWith('inbox/')
    || ['collab-room.md', 'claims.md', 'room-log.md'].includes(dstLower)
  ) {
    throw new Error(`Security rule: disallowed promote destination "${dstRel}"`);
  }
  const dstAbs = assertNoSymlinkSegments(dstRel, realDir);
  assertWithinRoot(dstAbs, realDir);
  if (fs.existsSync(dstAbs) && fs.lstatSync(dstAbs).isSymbolicLink()) {
    throw new Error(`Security rule: destination "${dstRel}" is a symlink`);
  }

  if (confirmed !== true) {
    expireStaleClaimsTx(db, room.room_id);
    const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(room.room_id);
    for (const c of actives) {
      if (!isSameLeaseOwner(c, cleanAgent, cleanScope) && claimsOverlap(c.path_glob, dstRel)) {
        const holder = c.task_scope ? `${c.owner_agent}#${c.task_scope}` : c.owner_agent;
        throw new Error(`CLAIM_CONFLICT: "${dstRel}" is claimed by "${holder}" until ${c.lease_expires_at}.`);
      }
    }
    return {
      ok: true,
      dry_run: true,
      room_id: room.room_id,
      source: `inbox/${cleanAgent}/${srcRel}`,
      destination: dstRel,
      bytes: buf.length,
      destination_exists: fs.existsSync(dstAbs),
      hint: 'Pass confirmed=true to promote this staged file into the shared room directory.',
    };
  }

  const promoteGate = evaluateExecutionGates(db, {
    actionType: 'inbox_promote',
    member: cleanAgent,
    role: 'implementer',
    projectDir: realDir,
    title: dstRel,
    prompt: `promote inbox/${cleanAgent}/${srcRel} -> ${dstRel}`,
    reservePaths: [srcRel, dstRel],
    approvalId,
    extra: {
      room_id: room.room_id,
      task_scope: cleanScope,
      content_sha256: contentSha256,
      bytes: buf.length,
    },
  });
  if (promoteGate.decision === 'deny') {
    throw Object.assign(
      new Error(`EXECUTION_BRAKE_DENIED: ${promoteGate.reason}`),
      { code: promoteGate.code || 'EXECUTION_BRAKE_DENIED', gate: promoteGate },
    );
  }
  if (promoteGate.decision === 'require_approval') {
    const approval = createApprovalRequest(db, {
      actionType: 'inbox_promote',
      riskLevel: promoteGate.matched_brake?.risk_level || 'high',
      actor: cleanAgent,
      member: cleanAgent,
      projectDir: realDir,
      summary: `Promote inbox/${cleanAgent}/${srcRel} -> ${dstRel}`,
      payloadSha256: promoteGate.payload_sha256,
      payloadPreview: {
        room_id: room.room_id,
        agent: cleanAgent,
        source: `inbox/${cleanAgent}/${srcRel}`,
        destination: dstRel,
        bytes: buf.length,
      },
      resumePayload: {
        roomId: room.room_id,
        agent: cleanAgent,
        relPath: srcRel,
        destRelPath: dstRel,
        taskScope: cleanScope,
        confirmed: true,
      },
      matchedBrakeId: promoteGate.matched_brake?.brake_id || null,
    });
    throw Object.assign(
      new Error(`APPROVAL_REQUIRED: ${promoteGate.reason} (approval_id=${approval.approval_id})`),
      { code: 'APPROVAL_REQUIRED', approval, gate: promoteGate },
    );
  }

  db.exec('BEGIN IMMEDIATE;');
  let tmpDst = null;
  try {
    if (promoteGate.consume_approval && approvalId) {
      consumeApprovalTx(db, { approvalId, expectedActionType: 'inbox_promote', expectedPayloadSha256: promoteGate.payload_sha256 });
    }
    expireStaleClaimsTx(db, room.room_id);
    const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(room.room_id);
    for (const c of actives) {
      if (!isSameLeaseOwner(c, cleanAgent, cleanScope) && claimsOverlap(c.path_glob, dstRel)) {
        const holder = c.task_scope ? `${c.owner_agent}#${c.task_scope}` : c.owner_agent;
        throw new Error(`CLAIM_CONFLICT: "${dstRel}" is claimed by "${holder}" until ${c.lease_expires_at}.`);
      }
    }
    assertNoSymlinkSegments(dstRel, realDir);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    assertWithinRootOrSelf(fs.realpathSync(path.dirname(dstAbs)), realDir);
    tmpDst = path.join(path.dirname(dstAbs), `.promote.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpDst, buf);
    fs.renameSync(tmpDst, dstAbs);
    tmpDst = null;
    db.exec('COMMIT;');
  } catch (err) {
    if (tmpDst) { try { fs.unlinkSync(tmpDst); } catch {} }
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }

  appendRoomLog(db, {
    roomId: room.room_id,
    actor: cleanAgent,
    kind: 'promote',
    message: `Promoted \`inbox/${cleanAgent}/${srcRel}\` → \`${dstRel}\` (${buf.length} bytes)`,
  });

  return {
    ok: true,
    dry_run: false,
    room_id: room.room_id,
    source: `inbox/${cleanAgent}/${srcRel}`,
    destination: dstRel,
    bytes: buf.length,
  };
}

const MAX_STAGE_BYTES = 256 * 1024;

/**
 * Stage a deliverable file into `inbox/<agent>/<relPath>` inside a Shared Room with strict
 * path-jail, non-symlink checks, 256 KB cap, and inline-secret blocking (enabling Cloud/HTTP
 * agents to stage deliverables over MCP before confirmed promotion).
 */
export function stageInboxFile(db, {
  roomId,
  agent,
  relPath,
  content,
  overwrite = true,
} = {}) {
  const room = resolveRoomRow(db, roomId);
  const cleanAgent = String(agent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanAgent)) throw new Error(`Invalid agent "${agent}"`);
  if (typeof content !== 'string') throw new Error('content string is required to stage an inbox file');
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_STAGE_BYTES) {
    throw new Error(`Staged content exceeds ${MAX_STAGE_BYTES} byte limit`);
  }
  if (bufferHasInlineSecret(buf)) {
    throw new Error(`Security rule: inline secret detected while staging inbox/${cleanAgent}/${relPath}; refusing write.`);
  }

  const realDir = safeRoomRealDir(room.room_dir);
  if (!realDir) throw new Error(`Room directory missing on disk: ${room.room_dir}`);
  const inboxRoot = path.join(realDir, 'inbox');
  if (fs.existsSync(inboxRoot) && fs.lstatSync(inboxRoot).isSymbolicLink()) {
    throw new Error('Security rule: room inbox root must not be a symlink');
  }
  fs.mkdirSync(inboxRoot, { recursive: true });
  const inboxAgentRoot = path.join(inboxRoot, cleanAgent);
  if (fs.existsSync(inboxAgentRoot) && fs.lstatSync(inboxAgentRoot).isSymbolicLink()) {
    throw new Error(`Security rule: inbox/${cleanAgent} must not be a symlink`);
  }
  fs.mkdirSync(inboxAgentRoot, { recursive: true });
  const realAgentRoot = fs.realpathSync(inboxAgentRoot);
  assertWithinRoot(realAgentRoot, realDir);

  const srcRel = normalizeClaimPath(relPath);
  const dstAbs = assertNoSymlinkSegments(srcRel, realAgentRoot);
  assertWithinRoot(dstAbs, realAgentRoot);
  if (fs.existsSync(dstAbs)) {
    if (fs.lstatSync(dstAbs).isSymbolicLink()) {
      throw new Error(`Security rule: destination inbox/${cleanAgent}/${srcRel} is a symlink`);
    }
    if (!overwrite) {
      throw new Error(`Staged inbox file already exists: inbox/${cleanAgent}/${srcRel}`);
    }
  }

  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  assertWithinRootOrSelf(fs.realpathSync(path.dirname(dstAbs)), realAgentRoot);
  const tmp = path.join(path.dirname(dstAbs), `.stage.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dstAbs);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }

  appendRoomLog(db, {
    roomId: room.room_id,
    actor: cleanAgent,
    kind: 'stage',
    message: `Staged \`inbox/${cleanAgent}/${srcRel}\` (${buf.length} bytes)`,
  });

  return {
    ok: true,
    room_id: room.room_id,
    agent: cleanAgent,
    staged_path: `inbox/${cleanAgent}/${srcRel}`,
    bytes: buf.length,
  };
}
