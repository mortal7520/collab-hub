/**
 * CollabHub v9.0 — Room Scaffolds, Orphan Dir Cleanup & Tx-Settled Flush (`src/room-scaffolds.mjs`)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { flushPendingMemoryExports, getDbInstanceId, onDbTransactionSettled, publishCommittedBusEvent } from './db.mjs';
import { nowIso, safeJsonParse, sha256Hex } from './kernel/util.mjs';
import {
  assertWithinRoot, canonicalDirHash16, canonicalDirKey, isValidGitWorkTree, pathExistsNoFollow,
  safeRoomRealDir, sameCanonicalDir, withRoomFileLock, writeAtomicTemp, writeFileExclusiveAtomic,
} from './room-lock.mjs';
import {
  ACCEPTED_SCAFFOLD_FILES, buildAgentsPointerMarkdown, buildCharterMarkdown, buildClaudePointerMarkdown,
  cleanClaimNotes, expandStoredLegacySignature, findSameDirRoomIdsNoUnrelatedStat, isPotentialMovedRoomLogPrefix,
  parseClaimsTableRow, parseTaggedRoomLogLine, recordMovedDirLegacyClaimSigsTx, registerRoomTxSettledHook,
  renderClaimsMarkdown, safeClaimMatchKey, syncClaimsMarkdownFile, syncCommittedRoomLogsToFile,
  syncDirtyClaimsMarkdownFiles,
} from './room-sync.mjs';

const ROOM_TX_UNSUBS = new WeakMap();
const FLUSHING_ORPHAN_CLEANUP_DBS = new WeakSet();
const FLUSHING_ROOM_SCAFFOLDS_DBS = new WeakSet();

export function enqueueOrphanDirCleanupTx(prep, { roomId, priorRealDir, logPending = false, claimsPending = false, legacySigs = [], now = nowIso() }) {
  if (!prep || !roomId || !priorRealDir || (!logPending && !claimsPending)) return;
  const priorCanon = canonicalDirKey(priorRealDir);
  const key = `room_orphan_cleanup:${roomId}:${canonicalDirHash16(priorRealDir)}`;
  let mergedLog = Boolean(logPending);
  let mergedClaims = Boolean(claimsPending);
  const sigSet = new Set((Array.isArray(legacySigs) ? legacySigs : []).filter((s) => typeof s === 'string' && s));
  const prev = safeJsonParse(prep('SELECT value FROM hub_meta WHERE key = ?').get(key)?.value, null);
  if (prev?.prior_canon === priorCanon) {
    mergedLog ||= Boolean(prev.log_pending);
    mergedClaims ||= Boolean(prev.claims_pending);
    for (const s of (Array.isArray(prev.legacy_sigs) ? prev.legacy_sigs : [])) if (typeof s === 'string' && s) sigSet.add(s);
  }
  if (!mergedLog && !mergedClaims) return;
  prep('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
    key, JSON.stringify({ room_id: roomId, prior_dir: priorRealDir, prior_canon: priorCanon, log_pending: mergedLog, claims_pending: mergedClaims, legacy_sigs: [...sigSet], created_at: now }), now,
  );
}

export function flushPendingOrphanDirCleanups(db, roomId = null, { bestEffort = true } = {}) {
  if (!db || db.isOpen === false || db.isTransaction || FLUSHING_ORPHAN_CLEANUP_DBS.has(db)) return 0;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  const prefix = roomId ? `room_orphan_cleanup:${roomId}:` : 'room_orphan_cleanup:';
  const upper = roomId ? `room_orphan_cleanup:${roomId};` : 'room_orphan_cleanup;';
  let myDbId = '';
  let rows = [];
  try { myDbId = getDbInstanceId(db); rows = rawPrepare('SELECT key, value FROM hub_meta WHERE key >= ? AND key < ?').all(prefix, upper); }
  catch (initErr) { if (bestEffort) return 0; throw initErr; }
  if (rows.length === 0) return 0;

  FLUSHING_ORPHAN_CLEANUP_DBS.add(db);
  let processed = 0;
  let firstError = null;
  try {
    for (const row of rows) {
      try {
        if (!row?.key?.startsWith(prefix) || !row.value) continue;
        const rec = safeJsonParse(row.value, null);
        if (!rec?.room_id || !rec?.prior_dir) { rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key); continue; }
        const movedRoomId = rec.room_id;
        const priorDir = rec.prior_dir;
        const isStillUnbound = (dirOrCanon) => {
          const cur = rawPrepare('SELECT room_dir FROM collab_rooms WHERE room_id = ?').get(movedRoomId);
          if (!cur?.room_dir) return true;
          const tc = canonicalDirKey(dirOrCanon);
          if (canonicalDirKey(cur.room_dir) === tc) return false;
          try { const cr = safeRoomRealDir(cur.room_dir); if (cr && canonicalDirKey(cr) === tc) return false; } catch { /* ignore */ }
          return true;
        };
        if (!isStillUnbound(rec.prior_canon || priorDir)) { rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key); continue; }
        let safePriorDir = null;
        try {
          const lst = fs.lstatSync(priorDir);
          if (lst.isSymbolicLink() || !lst.isDirectory()) { firstError ||= new Error(`Security rule: prior room directory must not be a symlink or non-directory (${priorDir})`); continue; }
          safePriorDir = fs.realpathSync(priorDir);
        } catch (dirErr) { firstError ||= dirErr; continue; }
        if (!isStillUnbound(safePriorDir)) { rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key); continue; }

        let handedOff = false;
        if (findSameDirRoomIdsNoUnrelatedStat(rawPrepare, movedRoomId, safePriorDir, { includeSelf: false }).length > 0) {
          let startedH = false;
          rawExec('BEGIN IMMEDIATE;'); startedH = true;
          try {
            if (!isStillUnbound(safePriorDir)) { rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key); rawExec('COMMIT;'); startedH = false; continue; }
            const sibs = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, movedRoomId, safePriorDir, { includeSelf: false });
            if (sibs.length > 0) {
              const markSib = rawPrepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1, claims_file_dirty = 1 WHERE room_id = ?');
              const delMeta = rawPrepare('DELETE FROM hub_meta WHERE key IN (?, ?)');
              for (const sibId of sibs) { markSib.run(sibId); delMeta.run(`room_log_anchor:${sibId}`, `room_log_verified_scan:${sibId}`); }
              if (Array.isArray(rec.legacy_sigs) && rec.legacy_sigs.length > 0) recordMovedDirLegacyClaimSigsTx(rawPrepare, safePriorDir, rec.legacy_sigs.map((sig) => ({ sig, exp: '' })), nowIso());
              rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
              handedOff = true;
            }
            rawExec('COMMIT;'); startedH = false;
          } catch (e) { if (startedH) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } } throw e; }
        }
        if (handedOff) { processed += 1; continue; }

        let logPending = Boolean(rec.log_pending);
        let claimsPending = Boolean(rec.claims_pending);
        if (logPending) {
          if (!myDbId) logPending = false;
          else {
            try {
              const movedLogRows = rawPrepare('SELECT id, actor, kind, message, created_at FROM room_log WHERE room_id = ?').all(movedRoomId);
              const movedLogIds = new Set(movedLogRows.map((r) => Number(r.id)));
              const logPath = path.join(safePriorDir, 'ROOM-LOG.md');
              if (movedLogIds.size === 0 || !pathExistsNoFollow(logPath) || fs.lstatSync(logPath).isSymbolicLink() || !fs.lstatSync(logPath).isFile()) logPending = false;
              else {
                let hasUnterm = false;
                let archivedAny = false;
                withRoomFileLock(safePriorDir, '.ROOM-LOG.md.lock', () => {
                  if (!isStillUnbound(safePriorDir) || !pathExistsNoFollow(logPath)) return;
                  const st2 = fs.lstatSync(logPath);
                  if (st2.isSymbolicLink() || !st2.isFile()) return;
                  const rawBuf = fs.readFileSync(logPath);
                  if (rawBuf.length === 0) return;
                  const lastNl = rawBuf.lastIndexOf(0x0a);
                  const termBuf = lastNl >= 0 ? rawBuf.subarray(0, lastNl + 1) : Buffer.alloc(0);
                  const untermBuf = lastNl >= 0 ? (lastNl < rawBuf.length - 1 ? rawBuf.subarray(lastNl + 1) : Buffer.alloc(0)) : rawBuf;
                  const newlyArchived = new Set();
                  if (termBuf.length > 0) {
                    let changed = false;
                    const out = termBuf.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/).map((line) => {
                      const p = parseTaggedRoomLogLine(line);
                      if (p && p.dbId === myDbId && movedLogIds.has(p.id)) { changed = true; newlyArchived.add(p.id); return `${p.body} <!-- room_log_archived:${myDbId}:${p.id} -->`; }
                      return line;
                    });
                    if (changed) {
                      const prefixOut = Buffer.from(`${out.join('\n')}\n`, 'utf8');
                      writeAtomicTemp(safePriorDir, logPath, '.ROOM-LOG.md', untermBuf.length > 0 ? Buffer.concat([prefixOut, untermBuf]) : prefixOut);
                      archivedAny = true;
                    }
                  }
                  if (untermBuf.length > 0 && isPotentialMovedRoomLogPrefix(untermBuf, movedLogRows.filter((r) => !newlyArchived.has(Number(r.id))), myDbId, movedLogRows)) hasUnterm = true;
                }, { timeoutMs: 500 });
                if (!hasUnterm) { logPending = false; processed += 1; } else if (archivedAny) processed += 1;
              }
            } catch (logErr) { firstError ||= logErr; }
          }
        }
        if (claimsPending) {
          try {
            const movedClaimIds = new Set(rawPrepare('SELECT claim_id FROM room_claims WHERE room_id = ?').all(movedRoomId).map((r) => String(r.claim_id || '').replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean));
            const legacySigSet = new Set((Array.isArray(rec.legacy_sigs) ? rec.legacy_sigs : []).flatMap(expandStoredLegacySignature));
            const claimsPath = path.join(safePriorDir, 'CLAIMS.md');
            if ((movedClaimIds.size === 0 && legacySigSet.size === 0) || !pathExistsNoFollow(claimsPath) || fs.lstatSync(claimsPath).isSymbolicLink() || !fs.lstatSync(claimsPath).isFile()) claimsPending = false;
            else {
              withRoomFileLock(safePriorDir, '.CLAIMS.md.lock', () => {
                if (!isStillUnbound(safePriorDir) || !pathExistsNoFollow(claimsPath)) return;
                const st2 = fs.lstatSync(claimsPath);
                if (st2.isSymbolicLink() || !st2.isFile()) return;
                const raw = fs.readFileSync(claimsPath, 'utf8');
                if (!raw) return;
                let changed = false;
                const kept = [];
                for (const line of raw.replace(/\r?\n$/, '').split(/\r?\n/)) {
                  const p = parseClaimsTableRow(line);
                  if (p) {
                    const origMatch = Boolean(myDbId && p.originDbId === myDbId && p.originClaimId && movedClaimIds.has(p.originClaimId));
                    const legMatch = !p.originDbId && legacySigSet.has(`${safeClaimMatchKey(p.pathGlob, p.ownerTag)}\0${p.expiresAt}\0${cleanClaimNotes(p.cleanNotes)}`);
                    if (origMatch || legMatch) { changed = true; continue; }
                  }
                  kept.push(line);
                }
                if (changed) {
                  const sepIdx = kept.findIndex((l) => l.trim() === '|---|---|---|---|---|');
                  if (sepIdx >= 0 && !kept.slice(sepIdx + 1).some((l) => l.trim().startsWith('|'))) {
                    kept.splice(sepIdx + 1, 0, '| `ROOM-LOG.md` | `collab-hub` | — | append-only | No active exclusive path claims |');
                  }
                  writeAtomicTemp(safePriorDir, claimsPath, '.CLAIMS.md', `${kept.join('\n')}\n`);
                }
              }, { timeoutMs: 500 });
              claimsPending = false;
              processed += 1;
            }
          } catch (claimsErr) { firstError ||= claimsErr; }
        }
        if (!logPending && !claimsPending) rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(row.key);
        else if (logPending !== Boolean(rec.log_pending) || claimsPending !== Boolean(rec.claims_pending)) {
          rawPrepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(row.key, JSON.stringify({ ...rec, log_pending: logPending, claims_pending: claimsPending }), nowIso());
        }
      } catch (rowErr) { firstError ||= rowErr; }
    }
  } finally { FLUSHING_ORPHAN_CLEANUP_DBS.delete(db); }
  if (!bestEffort && firstError) throw firstError;
  return processed;
}

export const acceptedScaffoldMetaKey = (roomId, dirPath) => `room_accepted_scaffold:${roomId}:${canonicalDirHash16(dirPath)}`;

export function readAcceptedScaffoldRecord(prep, roomId, dirPath) {
  if (!prep || !roomId || !dirPath) return {};
  const parsed = safeJsonParse(prep('SELECT value FROM hub_meta WHERE key = ?').get(acceptedScaffoldMetaKey(roomId, dirPath))?.value, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!ACCEPTED_SCAFFOLD_FILES.has(k)) continue;
    if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string' && x.length > 0);
    else if (typeof v === 'string' && v.length > 0) out[k] = [v];
  }
  return out;
}

export function recordAcceptedSiblingScaffoldHashTx(prep, roomId, dirPath, fname, bodyOrHash, { isHash = false, now = nowIso() } = {}) {
  if (!prep || !roomId || !dirPath || !ACCEPTED_SCAFFOLD_FILES.has(fname) || typeof bodyOrHash !== 'string' || !bodyOrHash) return false;
  const hashHex = isHash ? bodyOrHash : sha256Hex(Buffer.from(bodyOrHash, 'utf8'));
  const rec = readAcceptedScaffoldRecord(prep, roomId, dirPath);
  const curList = Array.isArray(rec[fname]) ? rec[fname] : [];
  if (curList.includes(hashHex)) return false;
  rec[fname] = [...curList, hashHex];
  prep('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(acceptedScaffoldMetaKey(roomId, dirPath), JSON.stringify(rec), now);
  return true;
}

const matchesAcceptedSiblingScaffoldHash = (prep, roomId, dirPath, fname, existingBody) =>
  Boolean(prep && roomId && dirPath && ACCEPTED_SCAFFOLD_FILES.has(fname) && typeof existingBody === 'string'
    && (readAcceptedScaffoldRecord(prep, roomId, dirPath)[fname] || []).includes(sha256Hex(Buffer.from(existingBody, 'utf8'))));

export function buildRoomScaffoldFingerprints(roomRow, dirPath) {
  if (!roomRow || !dirPath) return {};
  const roomName = roomRow.name || roomRow.room_id || '';
  const parsedAgents = safeJsonParse(roomRow.agents_json, null);
  const roomAgents = Array.isArray(parsedAgents) ? parsedAgents : ['agy', 'codex', 'claude', 'dsh', 'muse'];
  return {
    'COLLAB-ROOM.md': sha256Hex(Buffer.from(buildCharterMarkdown({ name: roomName, goal: roomRow.goal ?? '', roomDir: dirPath, agents: roomAgents, createdAt: roomRow.created_at || '' }), 'utf8')),
    'AGENTS.md': sha256Hex(Buffer.from(buildAgentsPointerMarkdown({ name: roomName }), 'utf8')),
    'CLAUDE.md': sha256Hex(Buffer.from(buildClaudePointerMarkdown(), 'utf8')),
  };
}

export function readOnDiskScaffoldHashes(dirPath) {
  const hashes = {};
  const unreadable = new Set();
  if (!dirPath) return { hashes, unreadable };
  for (const fname of ACCEPTED_SCAFFOLD_FILES) {
    try {
      const fpath = path.join(dirPath, fname);
      const lst = fs.lstatSync(fpath);
      if (!lst.isSymbolicLink() && lst.isFile()) hashes[fname] = sha256Hex(fs.readFileSync(fpath));
    } catch (err) { if (err?.code !== 'ENOENT') unreadable.add(fname); }
  }
  return { hashes, unreadable };
}

export function flushPendingRoomScaffolds(db, roomId = null, { bestEffort = true, onlyToken = null } = {}) {
  const emptyRes = { materialized: 0, filesWritten: [], gitInitialized: false, errors: [] };
  if (!db || db.isOpen === false || db.isTransaction || FLUSHING_ROOM_SCAFFOLDS_DBS.has(db)) return emptyRes;
  const rawPrepare = db.__origPrepare || db.prepare.bind(db);
  const rawExec = db.__origExec || db.exec.bind(db);
  let rows = [];
  try {
    rows = roomId
      ? rawPrepare('SELECT key, value FROM hub_meta WHERE key = ?').all(`room_pending_scaffold:${roomId}`)
      : rawPrepare("SELECT key, value FROM hub_meta WHERE key >= 'room_pending_scaffold:' AND key < 'room_pending_scaffold;'").all();
  } catch (initErr) { if (bestEffort) return emptyRes; throw initErr; }
  if (rows.length === 0) return emptyRes;

  FLUSHING_ROOM_SCAFFOLDS_DBS.add(db);
  let materialized = 0;
  let lastWritten = [];
  let lastGitInit = false;
  let firstError = null;
  const scaffoldErrors = [];
  try {
    const deleteExact = rawPrepare('DELETE FROM hub_meta WHERE key = ? AND value = ?');
    const readMeta = rawPrepare('SELECT value FROM hub_meta WHERE key = ?');
    const readRoom = rawPrepare('SELECT * FROM collab_rooms WHERE room_id = ?');
    const insertEvent = rawPrepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, 'room.scaffolded', 'collab-hub', ?, ?)");
    const upsertMeta = rawPrepare('INSERT INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');

    const matchesSameDirSiblingScaffold = (fname, existingBody, roomIdVal, matDirPath) => {
      try {
        for (const sibId of findSameDirRoomIdsNoUnrelatedStat(rawPrepare, roomIdVal, matDirPath, { includeSelf: false })) {
          const sibRow = readRoom.get(sibId);
          if (!sibRow) continue;
          const sibName = sibRow.name || sibId;
          if (fname === 'AGENTS.md' && existingBody === buildAgentsPointerMarkdown({ name: sibName })) return true;
          if (fname === 'CLAUDE.md' && existingBody === buildClaudePointerMarkdown()) return true;
          if (fname === 'COLLAB-ROOM.md') {
            const parsed = safeJsonParse(sibRow.agents_json, null);
            const sibAgents = Array.isArray(parsed) ? parsed : ['agy', 'codex', 'claude', 'dsh', 'muse'];
            if (existingBody === buildCharterMarkdown({ name: sibName, goal: sibRow.goal ?? '', roomDir: matDirPath, agents: sibAgents, createdAt: sibRow.created_at || '' })) return true;
          }
        }
      } catch { /* ignore */ }
      return false;
    };
    const loadMergedResult = (rid, opToken) => {
      const parsed = safeJsonParse(readMeta.get(`room_create_result:${rid}`)?.value, null);
      if (parsed && (!opToken || parsed.token === opToken)) {
        return { writtenSet: new Set((Array.isArray(parsed.files_written) ? parsed.files_written : []).map(String)), gitInit: Boolean(parsed.git_initialized) };
      }
      return { writtenSet: new Set(), gitInit: false };
    };
    const persistMergedResultTx = (rid, opToken, writtenSet, gitInitVal) => upsertMeta.run(
      `room_create_result:${rid}`, JSON.stringify({ token: opToken || '', files_written: [...writtenSet], git_initialized: Boolean(gitInitVal) }), nowIso(),
    );
    const checkStillCurrent = (rowKey, rowVal, recObj) => {
      const cur = readMeta.get(rowKey);
      if (!cur || cur.value !== rowVal) return { current: false, supersededByNewPending: Boolean(cur && cur.value !== rowVal), committed: null };
      const committed = readRoom.get(recObj.room_id);
      const tokenRow = readMeta.get(`room_create_token:${recObj.room_id}`);
      const ok = Boolean(committed && sameCanonicalDir(committed.room_dir, recObj.room_dir) && !(recObj.create_op_token && tokenRow?.value && tokenRow.value !== recObj.create_op_token));
      return { current: ok, supersededByNewPending: false, committed };
    };
    const myDbId = getDbInstanceId(db);

    for (const row of rows) {
      if (!row?.key?.startsWith('room_pending_scaffold:') || !row.value) continue;
      const rec = safeJsonParse(row.value, null);
      if (!rec?.room_id || !rec?.room_dir) { try { deleteExact.run(row.key, row.value); } catch { /* ignore */ } continue; }
      if (onlyToken && rec.create_op_token !== onlyToken) continue;
      try {
        let phase1Active = false, startedP1 = false, matDir = '', committedName = rec.room_id, committedCharter = '', writtenSet = new Set(), gitInit = false;
        try {
          rawExec('BEGIN IMMEDIATE;'); startedP1 = true;
          const st1 = checkStillCurrent(row.key, row.value, rec);
          if (!st1.current) {
            if (!st1.supersededByNewPending) { deleteExact.run(row.key, row.value); rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, rec.room_dir)); }
            rawExec('COMMIT;'); startedP1 = false; continue;
          }
          const committed = st1.committed;
          let safeRoot = '';
          if (rec.root_abs) { safeRoot = fs.realpathSync(rec.root_abs); assertWithinRoot(path.resolve(rec.room_dir), safeRoot); }
          fs.mkdirSync(rec.room_dir, { recursive: true });
          const dirStat = fs.lstatSync(rec.room_dir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('Security rule: room path must be a regular directory (symlinks/junctions are forbidden).');
          matDir = fs.realpathSync(rec.room_dir);
          if (safeRoot) { const relMat = path.relative(safeRoot, matDir); if (relMat.startsWith('..') || path.isAbsolute(relMat)) throw new Error(`Path must stay strictly inside allowed root (${safeRoot})`); }

          ({ writtenSet, gitInit } = loadMergedResult(rec.room_id, rec.create_op_token));
          const parsedAgents = safeJsonParse(committed.agents_json, null);
          const committedAgents = Array.isArray(parsedAgents) ? parsedAgents : ['agy', 'codex', 'claude', 'dsh', 'muse'];
          committedName = committed.name || rec.room_id;
          committedCharter = buildCharterMarkdown({ name: committedName, goal: committed.goal ?? '', roomDir: matDir, agents: committedAgents, createdAt: committed.created_at || rec.created_at || nowIso() });
          const scaffoldSpecs = [
            { fname: 'COLLAB-ROOM.md', body: committedCharter, hadBefore: rec.had_charter_before },
            ...(rec.write_agent_pointers === false ? [] : [
              { fname: 'AGENTS.md', body: buildAgentsPointerMarkdown({ name: committedName }), hadBefore: rec.had_agents_before },
              { fname: 'CLAUDE.md', body: buildClaudePointerMarkdown(), hadBefore: rec.had_claude_before },
            ]),
          ];
          const pendingSibs = findSameDirRoomIdsNoUnrelatedStat(rawPrepare, rec.room_id, matDir, { includeSelf: false }).filter((sibId) => {
            const sp = safeJsonParse(readMeta.get(`room_pending_scaffold:${sibId}`)?.value, null);
            return Boolean(sp?.room_dir && sameCanonicalDir(sp.room_dir, matDir));
          });
          for (const { fname, body, hadBefore } of scaffoldSpecs) {
            if (writeFileExclusiveAtomic(matDir, fname, body)) {
              writtenSet.add(fname);
              for (const sibId of pendingSibs) recordAcceptedSiblingScaffoldHashTx(rawPrepare, sibId, matDir, fname, body);
            } else if (hadBefore !== true) {
              const existingBody = fs.readFileSync(path.join(matDir, fname), 'utf8');
              if (existingBody === body) { if (hadBefore === false) writtenSet.add(fname); }
              else if (matchesSameDirSiblingScaffold(fname, existingBody, rec.room_id, matDir)) recordAcceptedSiblingScaffoldHashTx(rawPrepare, rec.room_id, matDir, fname, existingBody);
              else if (!matchesAcceptedSiblingScaffoldHash(rawPrepare, rec.room_id, matDir, fname, existingBody)) {
                throw new Error(`ROOM_SCAFFOLD_CONFLICT: existing ${fname} in ${matDir} does not match committed scaffold content (had_before=${String(hadBefore)}); preserving file and keeping room_pending_scaffold`);
              }
            }
          }
          const inboxDir = path.join(matDir, 'inbox');
          fs.mkdirSync(inboxDir, { recursive: true });
          if (fs.lstatSync(inboxDir).isSymbolicLink()) throw new Error('Security rule: room inbox must not be a symlink');
          try { writeFileExclusiveAtomic(inboxDir, '.gitkeep', ''); } catch (e) { if (e?.message?.startsWith('EXCLUSIVE_PUBLISH_UNSUPPORTED')) throw e; }

          if (rec.create_git_repo) {
            const gitDirPath = path.join(matDir, '.git');
            if (!pathExistsNoFollow(gitDirPath)) {
              try { execFileSync('git', ['init', '-b', 'main'], { cwd: matDir, encoding: 'utf8', windowsHide: true, timeout: 5000 }); gitInit = isValidGitWorkTree(matDir); } catch { /* git optional */ }
            } else if (rec.had_git_before === false) {
              try { const gst = fs.lstatSync(gitDirPath); if (!gst.isSymbolicLink() && gst.isDirectory() && isValidGitWorkTree(matDir)) gitInit = true; } catch { /* ignore */ }
            }
          }
          persistMergedResultTx(rec.room_id, rec.create_op_token, writtenSet, gitInit);
          rawExec('COMMIT;'); startedP1 = false; phase1Active = true;
        } catch (p1Err) { if (startedP1) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } } throw p1Err; }
        if (!phase1Active) continue;

        const st2 = checkStillCurrent(row.key, row.value, rec);
        if (!st2.current) continue;
        const claimsPath = path.join(matDir, 'CLAIMS.md');
        let needsClaimsSync = false;
        if (!pathExistsNoFollow(claimsPath)) {
          let aborted = false;
          withRoomFileLock(matDir, '.CLAIMS.md.lock', () => {
            let startedC = false;
            try {
              rawExec('BEGIN IMMEDIATE;'); startedC = true;
              const stC = checkStillCurrent(row.key, row.value, rec);
              if (!stC.current) { aborted = true; rawExec('COMMIT;'); startedC = false; return; }
              if (!pathExistsNoFollow(claimsPath)) {
                try {
                  fs.writeFileSync(claimsPath, renderClaimsMarkdown(db, stC.committed, rawPrepare, { dbId: myDbId, realDir: matDir }), { encoding: 'utf8', flag: 'wx' });
                  if (!rec.dir_changed) rawPrepare('UPDATE collab_rooms SET claims_file_dirty = 0 WHERE room_id = ?').run(rec.room_id);
                  else needsClaimsSync = true;
                  if (!rec.had_claims_before) writtenSet.add('CLAIMS.md');
                } catch (wErr) {
                  if (wErr?.code === 'EEXIST') needsClaimsSync = true;
                  else { try { if (pathExistsNoFollow(claimsPath)) fs.unlinkSync(claimsPath); } catch { /* ignore */ } throw wErr; }
                }
              } else needsClaimsSync = true;
              rawExec('COMMIT;'); startedC = false;
            } catch (cErr) { if (startedC) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } } throw cErr; }
          });
          if (aborted) continue;
        } else if (rec.dir_changed || rec.needs_missing_file_reconcile || Number(st2.committed.claims_file_dirty || 0) === 1) {
          needsClaimsSync = true;
        } else if (!rec.had_claims_before) {
          const lstClaims = fs.lstatSync(claimsPath);
          if (lstClaims.isSymbolicLink() || !lstClaims.isFile()) throw new Error('Security rule: CLAIMS.md must not be a symlink or non-file');
          if (!fs.readFileSync(claimsPath, 'utf8').includes('|---|---|---|---|---|')) needsClaimsSync = true;
        }
        if (needsClaimsSync) {
          const stC2 = checkStillCurrent(row.key, row.value, rec);
          if (!stC2.current) continue;
          syncClaimsMarkdownFile(db, stC2.committed);
          if (!rec.had_claims_before && pathExistsNoFollow(claimsPath)) writtenSet.add('CLAIMS.md');
        }
        if (!checkStillCurrent(row.key, row.value, rec).current) continue;
        const roomLogPath = path.join(matDir, 'ROOM-LOG.md');
        const needLogCheck = !pathExistsNoFollow(roomLogPath) && Boolean(rawPrepare('SELECT 1 FROM room_log WHERE room_id = ? AND file_synced = 1 LIMIT 1').get(rec.room_id));
        syncCommittedRoomLogsToFile(db, rec.room_id, { bestEffort: false, checkMissingFiles: needLogCheck });
        if (!rec.had_room_log_before && pathExistsNoFollow(roomLogPath)) writtenSet.add('ROOM-LOG.md');

        if (rec.dir_changed && Array.isArray(rec.prior_sibling_room_ids)) {
          for (const sibId of rec.prior_sibling_room_ids) {
            syncCommittedRoomLogsToFile(db, sibId, { bestEffort: true });
            syncDirtyClaimsMarkdownFiles(db, sibId, { bestEffort: true, checkMissingFiles: true });
          }
        }
        flushPendingOrphanDirCleanups(db, rec.room_id, { bestEffort: true });

        const stBeforeP3 = checkStillCurrent(row.key, row.value, rec);
        if (!stBeforeP3.current) continue;
        const charterPath = path.join(matDir, 'COLLAB-ROOM.md');
        for (const p of [charterPath, claimsPath, roomLogPath]) {
          if (!pathExistsNoFollow(p)) throw new Error(`Room scaffold verification incomplete for ${rec.room_id}`);
          const st = fs.lstatSync(p);
          if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Room scaffold contains symlink or non-file artifact for ${rec.room_id}`);
        }
        if (rec.had_charter_before !== true) {
          const existingCharterBody = fs.readFileSync(charterPath, 'utf8');
          if (existingCharterBody !== committedCharter && !matchesSameDirSiblingScaffold('COLLAB-ROOM.md', existingCharterBody, rec.room_id, matDir) && !matchesAcceptedSiblingScaffoldHash(rawPrepare, rec.room_id, matDir, 'COLLAB-ROOM.md', existingCharterBody)) {
            throw new Error(`ROOM_SCAFFOLD_CONFLICT: COLLAB-ROOM.md content mismatch in ${matDir}; preserving file and keeping room_pending_scaffold`);
          }
        }
        if (!rec.had_claims_before && !fs.readFileSync(claimsPath, 'utf8').includes('|---|---|---|---|---|')) throw new Error(`Room claims file CLAIMS.md incomplete for ${rec.room_id}`);

        let completed = false, scaffoldEventId = 0, scaffoldPayloadObj = null, scaffoldPayloadJson = '', scaffoldEventAt = '', startedP3 = false;
        try {
          rawExec('BEGIN IMMEDIATE;'); startedP3 = true;
          const st3 = checkStillCurrent(row.key, row.value, rec);
          if (st3.current) {
            const finalMerged = loadMergedResult(rec.room_id, rec.create_op_token);
            for (const f of finalMerged.writtenSet) writtenSet.add(f);
            gitInit ||= finalMerged.gitInit;
            scaffoldPayloadObj = { room_id: rec.room_id, room_name: st3.committed?.name || stBeforeP3.committed?.name || committedName, room_dir: matDir, create_op_token: rec.create_op_token || '', files_written: [...writtenSet], git_initialized: gitInit };
            scaffoldPayloadJson = JSON.stringify(scaffoldPayloadObj);
            scaffoldEventAt = nowIso();
            const evIns = insertEvent.run(scaffoldPayloadJson, scaffoldEventAt);
            if (Number(evIns?.changes || 0) !== 1 || Number(evIns?.lastInsertRowid || 0) <= 0) {
              throw new Error(`ROOM_SCAFFOLD_EVENT_NOT_INSERTED: failed to persist room.scaffolded event for ${rec.room_id} (changes=${Number(evIns?.changes || 0)})`);
            }
            scaffoldEventId = Number(evIns.lastInsertRowid);
            persistMergedResultTx(rec.room_id, rec.create_op_token, writtenSet, gitInit);
            deleteExact.run(row.key, row.value);
            rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, matDir));
            completed = true;
          } else if (!st3.supersededByNewPending) {
            deleteExact.run(row.key, row.value);
            rawPrepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(rec.room_id, matDir));
          }
          rawExec('COMMIT;'); startedP3 = false;
        } catch (p3Err) { if (startedP3) { try { rawExec('ROLLBACK;'); } catch { /* ignore */ } } throw p3Err; }

        if (completed) {
          if (scaffoldEventId > 0) db.__committedEventTip = Math.max(Number(db.__committedEventTip || 0), scaffoldEventId);
          publishCommittedBusEvent(db, {
            eventType: 'room.scaffolded',
            payload: { id: scaffoldEventId, task_id: null, actor: 'collab-hub', payload: scaffoldPayloadObj, created_at: scaffoldEventAt, source_pid: process.pid },
            rawPayloadJson: scaffoldPayloadJson, verifyPersisted: false,
          });
          materialized += 1; lastWritten = [...writtenSet]; lastGitInit = gitInit;
        }
      } catch (matErr) {
        firstError ||= matErr;
        scaffoldErrors.push({ room_id: rec.room_id, error: matErr.message });
        console.error(`[collab-hub] room scaffold warning (${rec.room_id}): ${matErr.message}`);
      }
    }
  } finally { FLUSHING_ROOM_SCAFFOLDS_DBS.delete(db); }
  if (!bestEffort && firstError) throw firstError;
  return { materialized, filesWritten: lastWritten, gitInitialized: lastGitInit, errors: scaffoldErrors };
}

export function flushCommittedRoomFiles(db) {
  if (!db || db.isOpen === false || db.isTransaction) return;
  const unsub = ROOM_TX_UNSUBS.get(db);
  if (unsub) { ROOM_TX_UNSUBS.delete(db); try { unsub(); } catch { /* ignore */ } }
  flushPendingMemoryExports(db, { bestEffort: true });
  flushPendingRoomScaffolds(db, null, { bestEffort: true });
  flushPendingOrphanDirCleanups(db, null, { bestEffort: true });
  syncCommittedRoomLogsToFile(db, null, { bestEffort: true });
  syncDirtyClaimsMarkdownFiles(db, null, { bestEffort: true });
}

export function ensureRoomTxSettledHook(db) {
  if (!db || ROOM_TX_UNSUBS.has(db)) return;
  ROOM_TX_UNSUBS.set(db, onDbTransactionSettled(db, () => flushCommittedRoomFiles(db)));
}

registerRoomTxSettledHook(ensureRoomTxSettledHook);
