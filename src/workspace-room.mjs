/**
 * CollabHub v9.0 — Living Shared Collaboration Rooms (`collab_rooms`, `room_claims`, `room_log`)
 * Dual-layer atomic SQLite lease engine + workspace file sync (`room-sync.mjs`) + OS lock (`room-lock.mjs`).
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx } from './approval-gates.mjs';
import { WORKSPACE_ROOT, resolveProjectDir } from './config.mjs';
import { flushPendingMemoryExports, logEvent } from './db.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { makeError, nowIso, runInTx, safeJsonParse } from './kernel/util.mjs';
import { writeMemoryNote } from './memory.mjs';
import { registerAgent } from './registry.mjs';
import {
  ROOM_NAME_RE, SAFE_AGENT_RE, assertNoSymlinkSegments, assertWithinRoot, canonicalDirHash16,
  canonicalRoomPath, claimsOverlap, normalizeClaimPath, pathExistsNoFollow,
  publishGuardedRoomBuffer, safeRoomRealDir, sameCanonicalDir,
} from './room-lock.mjs';
import {
  ACCEPTED_SCAFFOLD_FILES, buildCharterMarkdown, collectRoomLegacyClaimSigItems, expireStaleClaimsTx,
  findSameDirRoomIdsNoUnrelatedStat, recordMovedDirLegacyClaimSigsTx, recordRoomCanonicalDir,
  recordSupersededLegacyClaimSigTx, syncClaimsMarkdownFile, syncCommittedRoomLogsToFile, syncDirtyClaimsMarkdownFiles,
} from './room-sync.mjs';
import {
  acceptedScaffoldMetaKey, buildRoomScaffoldFingerprints, enqueueOrphanDirCleanupTx, ensureRoomTxSettledHook,
  flushPendingOrphanDirCleanups, flushPendingRoomScaffolds, readAcceptedScaffoldRecord, readOnDiskScaffoldHashes,
  recordAcceptedSiblingScaffoldHashTx,
} from './room-scaffolds.mjs';
import { bufferHasInlineSecret } from './skills-hub.mjs';

function launchDetachedApp(executable, args, cwd) {
  return new Promise((resolve) => {
    const isMacApp = process.platform === 'darwin' && executable.endsWith('.app');
    const bin = isMacApp ? '/usr/bin/open' : executable;
    const finalArgs = isMacApp ? ['-a', executable, ...args] : args;
    let settled = false, child;
    const done = (payload) => { if (!settled) { settled = true; clearTimeout(timer); resolve(payload); } };
    const timer = setTimeout(() => done({ launched: Boolean(child?.pid), pid: child?.pid || null }), 1500);
    try {
      child = spawn(bin, finalArgs, { cwd, detached: true, stdio: 'ignore', shell: false, windowsHide: false });
      child.once('error', (err) => done({ launched: false, error: String(err.code || err.message || err) }));
      child.once('spawn', () => { try { child.unref(); } catch { /* ignore */ } done({ launched: true, pid: child.pid || null }); });
    } catch (err) { done({ launched: false, error: String(err.message || err) }); }
  });
}

export function findRoomForProjectDir(db, projectDir) {
  if (!db || !projectDir) return null;
  try {
    const raw = String(projectDir).trim();
    if (!raw) return null;
    const norm = (p) => {
      try {
        const s = fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p);
        return process.platform === 'win32' ? s.toLowerCase().replaceAll('\\', '/') : s;
      } catch { return String(p).toLowerCase().replaceAll('\\', '/'); }
    };
    const target = norm(raw);
    const rooms = db.prepare('SELECT * FROM collab_rooms').all();
    for (const r of rooms) if (norm(r.room_dir) === target) return r;
    const worktreeByPath = db.prepare("SELECT repo_dir FROM worktrees WHERE LOWER(REPLACE(worktree_path, '\\', '/')) = ?");
    const pathKey = (v) => v.toLowerCase().replaceAll('\\', '/');
    const rawKey = pathKey(raw), targetKey = pathKey(target);
    let wt = worktreeByPath.get(rawKey) || (targetKey !== rawKey ? worktreeByPath.get(targetKey) : null);
    if (!wt && /[^\x00-\x7F]/.test(rawKey + targetKey)) {
      for (const cand of db.prepare('SELECT repo_dir, worktree_path FROM worktrees').iterate()) {
        const k = pathKey(cand.worktree_path);
        if (k === rawKey || k === targetKey) { wt = cand; break; }
      }
    }
    if (wt?.repo_dir) {
      const repoNorm = norm(wt.repo_dir);
      for (const r of rooms) if (norm(r.room_dir) === repoNorm) return r;
    }
  } catch { /* best-effort */ }
  return null;
}

export function tryLogProjectRoom(db, projectDir, { actor = 'collab-hub', kind = 'note', message } = {}) {
  try {
    const room = findRoomForProjectDir(db, projectDir);
    return (room && message) ? appendRoomLog(db, { roomId: room.room_id, actor, kind, message }) : null;
  } catch { return null; }
}

function resolveRoomRow(db, roomIdOrName) {
  const key = String(roomIdOrName || '').trim();
  if (!key) throw new Error('room_id or room name is required');
  const row = db.prepare('SELECT * FROM collab_rooms WHERE room_id = ? OR name = ?').get(key, key) || findRoomForProjectDir(db, key);
  if (!row) throw new Error(`Collab room not found: ${key}`);
  return row;
}

export async function createCollabRoom(db, {
  name, goal = '', projectDir = null, writeAgentPointers = true,
  agents = ['agy', 'codex', 'claude', 'dsh', 'muse'], createGitRepo = true,
  autoRegisterClis = [], launchApps = [], confirmed = false, workspaceRoot = WORKSPACE_ROOT, discoverDeps = {},
} = {}) {
  const cleanName = String(name || '').trim();
  if (!ROOM_NAME_RE.test(cleanName)) throw new Error('Invalid room name: use 2-49 alphanumeric, dot, dash, or underscore characters');
  const resolvedRoot = path.resolve(workspaceRoot);
  if (!fs.existsSync(resolvedRoot)) throw new Error(`Workspace root does not exist: ${resolvedRoot}`);
  const rootAbs = fs.realpathSync.native(resolvedRoot);
  let roomDir;
  if (projectDir && String(projectDir).trim()) {
    roomDir = path.resolve(resolveProjectDir(String(projectDir).trim(), { requireSubdir: false, workspaceRoot: resolvedRoot, extraRoots: [] }).windows);
    const relProj = path.relative(rootAbs, roomDir);
    if (relProj.startsWith('..') || path.isAbsolute(relProj)) throw new Error(`Security rule: project_dir must stay inside allowed workspace root (${rootAbs})`);
  } else {
    roomDir = path.resolve(rootAbs, cleanName);
    assertWithinRoot(roomDir, rootAbs);
  }
  if (fs.existsSync(roomDir)) {
    const lst = fs.lstatSync(roomDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error('Security rule: room path must be a regular directory (symlinks/junctions are forbidden).');
    const relReal = path.relative(rootAbs, fs.realpathSync(roomDir));
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw new Error(`Path must stay strictly inside allowed root (${rootAbs})`);
  }

  const discovery = await discoverLocalAgents(db, discoverDeps);
  const cliById = new Map((discovery.cli_agents || []).filter((c) => c.found).map((c) => [c.id, c]));
  const appById = new Map((discovery.desktop_apps || []).filter((a) => a.found).map((a) => [a.id, a]));
  const cliPlan = (Array.isArray(autoRegisterClis) ? autoRegisterClis.map(String) : []).map((id) => {
    const found = cliById.get(id);
    return found ? { id, found: true, already_registered: found.already_registered, path: found.path, registration: found.suggested_registration } : { id, found: false, reason: 'CLI not detected on this host' };
  });
  const launchPlan = (Array.isArray(launchApps) ? launchApps.map(String) : []).map((id) => {
    const found = appById.get(id);
    if (!found) return { id, found: false, reason: 'Desktop app not detected on this host' };
    const args = typeof found.launch_args === 'function' ? found.launch_args(roomDir) : (id === 'windows-terminal' ? ['-d', roomDir] : (id === 'claude-desktop' ? [] : [roomDir]));
    return { id, name: found.name, found: true, executable: found.path, args };
  });
  const targetFiles = writeAgentPointers === false ? ['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md'] : ['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md', 'CLAIMS.md', 'ROOM-LOG.md'];
  const filesPlan = targetFiles.map((file) => ({ file, action: fs.existsSync(path.join(roomDir, file)) ? 'skip_exists' : 'write' }));

  if (confirmed !== true) {
    return {
      ok: true, dry_run: true, room_name: cleanName, room_dir: roomDir, already_exists: fs.existsSync(roomDir),
      create_git_repo: Boolean(createGitRepo), files_plan: filesPlan, files_to_write: filesPlan.filter((f) => f.action === 'write').map((f) => f.file),
      cli_registration_plan: cliPlan, app_launch_plan: launchPlan, available_clis: [...cliById.keys()], available_apps: [...appById.keys()],
      hint: 'Pass confirmed=true to create the room directory, register selected CLIs, and launch selected apps.',
    };
  }

  const dirExistedBefore = fs.existsSync(roomDir);
  const realRoomDir = dirExistedBefore ? fs.realpathSync(roomDir) : path.join(fs.realpathSync(path.dirname(roomDir)), path.basename(roomDir));
  const relFinal = path.relative(rootAbs, realRoomDir);
  if (relFinal.startsWith('..') || path.isAbsolute(relFinal)) throw new Error(`Path must stay strictly inside allowed root (${rootAbs})`);

  const createdAt = nowIso(), roomId = `room_${cleanName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`, createOpToken = randomUUID().replaceAll('-', '');
  const hadBefore = (f) => dirExistedBefore && pathExistsNoFollow(path.join(realRoomDir, f));
  const had = {
    charter: hadBefore('COLLAB-ROOM.md'), agents: hadBefore('AGENTS.md'), claude: hadBefore('CLAUDE.md'),
    claims: hadBefore('CLAIMS.md'), roomLog: hadBefore('ROOM-LOG.md'), git: hadBefore('.git'),
  };

  const rawExec = db.__origExec || db.exec.bind(db), useInitTx = !db.isTransaction;
  const spRoom = useInitTx ? '' : `sp_room_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let startedInitTx = false, activeSavepoint = false, effectiveRoomId = roomId, effectiveName = cleanName, effectiveAgents = agents;
  let effectiveCharter = buildCharterMarkdown({ name: cleanName, goal, roomDir: realRoomDir, agents, createdAt });
  const priorSiblingRoomIds = [], registeredClis = [], launchedApps = [];

  if (useInitTx) { db.exec('BEGIN IMMEDIATE;'); startedInitTx = true; }
  else { rawExec(`SAVEPOINT ${spRoom};`); activeSavepoint = true; }
  try {
    const priorRoom = db.prepare('SELECT room_id, name, room_dir, goal, agents_json, created_at FROM collab_rooms WHERE room_id = ? OR name = ?').get(roomId, cleanName);
    effectiveRoomId = priorRoom?.room_id || roomId;
    const priorRealDir = priorRoom?.room_dir ? (safeRoomRealDir(priorRoom.room_dir) || priorRoom.room_dir) : null;
    const dirChanged = Boolean(priorRealDir && !sameCanonicalDir(priorRealDir, realRoomDir));
    const dirChangedFlag = dirChanged ? 1 : 0;

    const prevPending = safeJsonParse(db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${effectiveRoomId}`)?.value, null);
    if (prevPending?.room_dir && sameCanonicalDir(prevPending.room_dir, realRoomDir)) {
      if (prevPending.had_charter_before !== true) had.charter = prevPending.had_charter_before;
      if (prevPending.had_agents_before !== true) had.agents = prevPending.had_agents_before;
      if (prevPending.had_claude_before !== true) had.claude = prevPending.had_claude_before;
      if (prevPending.had_claims_before !== true) had.claims = prevPending.had_claims_before;
      if (prevPending.had_room_log_before !== true) had.roomLog = prevPending.had_room_log_before;
      if (prevPending.had_git_before !== true) had.git = prevPending.had_git_before;
    }

    const hasOwnClaims = Boolean(db.prepare('SELECT 1 FROM room_claims WHERE room_id = ? LIMIT 1').get(effectiveRoomId));
    const hasOwnLogs = Boolean(db.prepare('SELECT 1 FROM room_log WHERE room_id = ? LIMIT 1').get(effectiveRoomId));
    const markClaimsDirtyFlag = (!had.claims || (dirChanged && hasOwnClaims)) ? 1 : 0;

    db.prepare(`
      INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        room_dir = excluded.room_dir, goal = CASE WHEN excluded.goal != '' THEN excluded.goal ELSE collab_rooms.goal END,
        agents_json = excluded.agents_json, room_log_last_size = CASE WHEN ? = 1 THEN 0 ELSE collab_rooms.room_log_last_size END,
        room_log_reconcile_needed = CASE WHEN ? = 1 THEN 1 ELSE collab_rooms.room_log_reconcile_needed END,
        claims_file_dirty = CASE WHEN ? = 1 THEN 1 ELSE collab_rooms.claims_file_dirty END, updated_at = excluded.updated_at
    `).run(roomId, cleanName, realRoomDir, String(goal || ''), JSON.stringify(agents), markClaimsDirtyFlag, createdAt, createdAt, dirChangedFlag, dirChangedFlag, markClaimsDirtyFlag);

    const prep = db.prepare.bind(db);
    recordRoomCanonicalDir(prep, effectiveRoomId, realRoomDir, realRoomDir, createdAt);
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(`room_create_token:${effectiveRoomId}`, createOpToken, createdAt);
    db.prepare('DELETE FROM hub_meta WHERE key = ?').run(`room_orphan_cleanup:${effectiveRoomId}:${canonicalDirHash16(realRoomDir)}`);

    if (dirChanged && priorRealDir) {
      db.prepare('DELETE FROM hub_meta WHERE key IN (?, ?)').run(`room_log_anchor:${effectiveRoomId}`, `room_log_verified_scan:${effectiveRoomId}`);
      const movedLegacySigItems = collectRoomLegacyClaimSigItems(prep, effectiveRoomId);
      for (const sibId of findSameDirRoomIdsNoUnrelatedStat(prep, effectiveRoomId, priorRealDir, { includeSelf: false })) {
        priorSiblingRoomIds.push(sibId);
        db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1, claims_file_dirty = 1 WHERE room_id = ?').run(sibId);
        db.prepare('DELETE FROM hub_meta WHERE key IN (?, ?)').run(`room_log_anchor:${sibId}`, `room_log_verified_scan:${sibId}`);
      }
      if (priorSiblingRoomIds.length > 0) {
        if (movedLegacySigItems.length > 0) recordMovedDirLegacyClaimSigsTx(prep, priorRealDir, movedLegacySigItems, createdAt);
        const pendingSibs = priorSiblingRoomIds.filter((sibId) => {
          const obj = safeJsonParse(db.prepare('SELECT value FROM hub_meta WHERE key = ?').get(`room_pending_scaffold:${sibId}`)?.value, null);
          return Boolean(obj?.room_dir && sameCanonicalDir(obj.room_dir, priorRealDir));
        });
        if (pendingSibs.length > 0) {
          const priorAccepted = readAcceptedScaffoldRecord(prep, effectiveRoomId, priorRealDir);
          const priorOwnHashes = buildRoomScaffoldFingerprints(priorRoom, priorRealDir);
          const diskScaffold = readOnDiskScaffoldHashes(priorRealDir);
          for (const sibId of pendingSibs) {
            for (const fname of ACCEPTED_SCAFFOLD_FILES) {
              const diskHash = diskScaffold.hashes[fname];
              if (diskHash) {
                if (priorOwnHashes[fname] === diskHash || (priorAccepted[fname] || []).includes(diskHash)) {
                  recordAcceptedSiblingScaffoldHashTx(prep, sibId, priorRealDir, fname, diskHash, { isHash: true, now: createdAt });
                }
              } else if (diskScaffold.unreadable.has(fname)) {
                if (priorOwnHashes[fname]) recordAcceptedSiblingScaffoldHashTx(prep, sibId, priorRealDir, fname, priorOwnHashes[fname], { isHash: true, now: createdAt });
                for (const h of (priorAccepted[fname] || [])) recordAcceptedSiblingScaffoldHashTx(prep, sibId, priorRealDir, fname, h, { isHash: true, now: createdAt });
              }
            }
          }
        }
      } else {
        enqueueOrphanDirCleanupTx(prep, { roomId: effectiveRoomId, priorRealDir, logPending: hasOwnLogs, claimsPending: hasOwnClaims || movedLegacySigItems.length > 0, legacySigs: movedLegacySigItems.map((x) => x.sig), now: createdAt });
      }
      db.prepare('DELETE FROM hub_meta WHERE key = ?').run(acceptedScaffoldMetaKey(effectiveRoomId, priorRealDir));
    }

    const existingInit = db.prepare('SELECT id FROM room_log WHERE room_id = ? AND is_system_init = 1 LIMIT 1').get(effectiveRoomId);
    const needsMissingFileReconcile = Boolean(existingInit && !had.roomLog);
    if (needsMissingFileReconcile) {
      db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 1 WHERE room_id = ?').run(effectiveRoomId);
      if (hasOwnClaims && !had.claims) db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(effectiveRoomId);
    }
    if (!existingInit) {
      db.prepare("INSERT OR IGNORE INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES (?, 'collab-hub', 'init', ?, ?, 0, 1)")
        .run(effectiveRoomId, `Room initialized: ${goal || cleanName}`, createdAt);
    }

    const persistedRoom = db.prepare('SELECT name, goal, agents_json, created_at FROM collab_rooms WHERE room_id = ?').get(effectiveRoomId);
    if (persistedRoom) {
      effectiveName = persistedRoom.name || cleanName;
      const parsedEff = safeJsonParse(persistedRoom.agents_json, null);
      if (Array.isArray(parsedEff)) effectiveAgents = parsedEff;
      effectiveCharter = buildCharterMarkdown({ name: effectiveName, goal: persistedRoom.goal ?? String(goal || ''), roomDir: realRoomDir, agents: effectiveAgents, createdAt: persistedRoom.created_at || createdAt });
    }

    for (const item of cliPlan) {
      if (!item.found || item.already_registered || !item.registration) continue;
      const reg = item.registration;
      registerAgent(db, { agentId: reg.agent_id, name: reg.name, driver: reg.driver, roles: reg.roles, config: reg.config });
      registeredClis.push(reg.agent_id);
    }
    writeMemoryNote(db, { project: effectiveName, slug: 'collab-room-charter', title: `Shared Collab Room: ${effectiveName}`, author: 'collab-hub', tags: ['room', 'workspace', ...effectiveAgents.slice(0, 6)], content: effectiveCharter });
    const createdEvId = logEvent(db, {
      eventType: 'room.created', actor: 'collab-hub',
      payload: { room_id: effectiveRoomId, room_name: effectiveName, room_dir: realRoomDir, create_git_repo: Boolean(createGitRepo), scaffold_status: 'pending', registered_clis: registeredClis },
    });
    if (!(Number(createdEvId) > 0)) throw new Error(`ROOM_CREATED_EVENT_NOT_INSERTED: failed to persist room.created audit event for ${effectiveRoomId}`);
    db.prepare('INSERT OR REPLACE INTO hub_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      `room_pending_scaffold:${effectiveRoomId}`,
      JSON.stringify({
        room_id: effectiveRoomId, room_dir: realRoomDir, root_abs: rootAbs, create_op_token: createOpToken,
        write_agent_pointers: writeAgentPointers !== false, create_git_repo: Boolean(createGitRepo),
        dir_changed: dirChanged, needs_missing_file_reconcile: needsMissingFileReconcile,
        had_charter_before: had.charter, had_agents_before: had.agents, had_claude_before: had.claude,
        had_claims_before: had.claims, had_room_log_before: had.roomLog, had_git_before: had.git,
        prior_sibling_room_ids: priorSiblingRoomIds, created_at: createdAt,
      }),
      createdAt,
    );

    if (startedInitTx) { db.exec('COMMIT;'); startedInitTx = false; }
    else if (activeSavepoint) { rawExec(`RELEASE SAVEPOINT ${spRoom};`); activeSavepoint = false; }
  } catch (txErr) {
    if (startedInitTx) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } startedInitTx = false; }
    else if (activeSavepoint) { try { rawExec(`ROLLBACK TO SAVEPOINT ${spRoom}; RELEASE SAVEPOINT ${spRoom};`); } catch { /* ignore */ } activeSavepoint = false; }
    throw txErr;
  } finally { if (startedInitTx) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } } }

  let filesWritten = [], gitInitialized = false;
  if (useInitTx && !db.isTransaction) {
    const matRes = flushPendingRoomScaffolds(db, effectiveRoomId, { bestEffort: false, onlyToken: createOpToken });
    if (matRes.materialized > 0) { filesWritten = matRes.filesWritten; gitInitialized = matRes.gitInitialized; }
    else {
      const parsedRes = safeJsonParse((db.__origPrepare || db.prepare.bind(db))('SELECT value FROM hub_meta WHERE key = ?').get(`room_create_result:${effectiveRoomId}`)?.value, null);
      if (parsedRes?.token === createOpToken) {
        filesWritten = Array.isArray(parsedRes.files_written) ? parsedRes.files_written.map(String) : [];
        gitInitialized = Boolean(parsedRes.git_initialized);
      }
    }
    for (const item of launchPlan) {
      if (!item.found || !item.executable) continue;
      launchedApps.push({ id: item.id, ...(await launchDetachedApp(item.executable, item.args, realRoomDir)) });
    }
    if (launchedApps.length > 0) {
      logEvent(db, { eventType: 'room.apps_launched', actor: 'collab-hub', payload: { room_id: effectiveRoomId, room_name: effectiveName, launched_apps: launchedApps } });
    }
  } else ensureRoomTxSettledHook(db);

  return {
    ok: true, dry_run: false, room_id: effectiveRoomId, room_name: cleanName, room_dir: realRoomDir,
    files_written: filesWritten, files_plan: filesPlan, git_initialized: gitInitialized,
    registered_clis: registeredClis, launched_apps: launchedApps, available_clis: [...cliById.keys()], available_apps: [...appById.keys()],
  };
}

export function listCollabRooms(db, { skipExpire = false } = {}) {
  try {
    const now = nowIso();
    if (!skipExpire) expireStaleClaimsTx(db, null, now);
    return db.prepare('SELECT * FROM collab_rooms ORDER BY updated_at DESC').all().map((r) => ({
      room_id: r.room_id, name: r.name, room_dir: r.room_dir, goal: r.goal || '', agents: safeJsonParse(r.agents_json, []),
      active_claims: Number(db.prepare("SELECT COUNT(*) AS c FROM room_claims WHERE room_id = ? AND status = 'active' AND (lease_expires_at IS NULL OR lease_expires_at > ?)").get(r.room_id, now)?.c || 0),
      log_entries: Number(db.prepare('SELECT COUNT(*) AS c FROM room_log WHERE room_id = ?').get(r.room_id)?.c || 0),
      dir_exists: fs.existsSync(r.room_dir), created_at: r.created_at, updated_at: r.updated_at,
    }));
  } catch { return []; }
}

export function getRoomStatus(db, roomIdOrName, { readOnly = false } = {}) {
  const room = resolveRoomRow(db, roomIdOrName);
  let scaffoldError = '';
  if (!readOnly && !db.isTransaction) {
    const res = flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
    if (res?.errors?.length > 0) scaffoldError = res.errors[0].error || 'ROOM_SCAFFOLD_ERROR';
  }
  const rawPrepare = db.__origPrepare || db.prepare.bind(db), realDir = safeRoomRealDir(room.room_dir);
  if (!readOnly && realDir && !db.isTransaction) recordRoomCanonicalDir(rawPrepare, room.room_id, room.room_dir, realDir);
  const sameDirRoomIds = realDir ? findSameDirRoomIdsNoUnrelatedStat(rawPrepare, room.room_id, realDir, { includeSelf: true }) : [room.room_id];
  const expiredCount = readOnly ? 0 : expireStaleClaimsTx(db, sameDirRoomIds);
  if (!readOnly) {
    if (!db.isTransaction) {
      syncDirtyClaimsMarkdownFiles(db, room.room_id, { bestEffort: true, checkMissingFiles: true });
      syncCommittedRoomLogsToFile(db, room.room_id, { bestEffort: true, checkMissingFiles: true });
      flushPendingOrphanDirCleanups(db, room.room_id, { bestEffort: true });
    } else if (expiredCount > 0) syncClaimsMarkdownFile(db, room);
  }
  const now = nowIso(), activeClaims = [], effectiveExpired = [];
  for (const c of db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active' ORDER BY updated_at DESC, claim_id ASC").all(room.room_id)) {
    if (readOnly && c.lease_expires_at && c.lease_expires_at <= now) effectiveExpired.push({ ...c, status: 'expired' });
    else activeClaims.push(c);
  }
  const inactiveClaims = [...effectiveExpired, ...db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status != 'active' ORDER BY updated_at DESC, claim_id ASC LIMIT 60").all(room.room_id)].slice(0, 60);
  const claims = [...activeClaims, ...inactiveClaims];
  const inboxFiles = [];
  if (realDir && fs.existsSync(path.join(realDir, 'inbox'))) {
    const inboxRoot = path.join(realDir, 'inbox');
    for (const agentEnt of fs.readdirSync(inboxRoot, { withFileTypes: true })) {
      if (!agentEnt.isDirectory() || agentEnt.isSymbolicLink()) continue;
      for (const fEnt of fs.readdirSync(path.join(inboxRoot, agentEnt.name), { withFileTypes: true })) {
        if (fEnt.isFile() && !fEnt.isSymbolicLink()) inboxFiles.push({ agent: agentEnt.name, rel_path: fEnt.name });
      }
    }
  }
  return {
    room_id: room.room_id, name: room.name, room_dir: room.room_dir, goal: room.goal || '', agents: safeJsonParse(room.agents_json, []),
    claims, active_claims: claims.filter((c) => c.status === 'active'),
    logs: db.prepare('SELECT * FROM room_log WHERE room_id = ? ORDER BY id DESC LIMIT 30').all(room.room_id),
    inbox_files: inboxFiles, expired_reclaimed: expiredCount, ...(scaffoldError ? { scaffold_error: scaffoldError } : {}),
  };
}

export function appendRoomLog(db, { roomId, actor = 'collab-hub', kind = 'note', message }) {
  const room = resolveRoomRow(db, roomId);
  const msg = String(message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 600);
  if (!msg) throw new Error('Room log message is required');
  const safeActor = String(actor || 'collab-hub').replace(/[^a-z0-9._-]/gi, '').slice(0, 32) || 'collab-hub';
  const safeKind = String(kind || 'note').replace(/[^a-z0-9._-]/gi, '').slice(0, 24) || 'note';
  const now = nowIso();
  const logId = Number(db.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES (?, ?, ?, ?, ?, 0, 0)').run(room.room_id, safeActor, safeKind, msg, now).lastInsertRowid);
  db.prepare('UPDATE collab_rooms SET updated_at = ? WHERE room_id = ?').run(now, room.room_id);
  if (db.isTransaction) ensureRoomTxSettledHook(db);
  else {
    flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
    syncCommittedRoomLogsToFile(db, room.room_id, { bestEffort: true });
    flushPendingOrphanDirCleanups(db, room.room_id, { bestEffort: true });
  }
  logEvent(db, { eventType: 'room.logged', actor: safeActor, payload: { room_id: room.room_id, kind: safeKind, message: msg.slice(0, 120) } });
  return { id: logId, room_id: room.room_id, actor: safeActor, kind: safeKind, message: msg, created_at: now };
}

const normalizeTaskScope = (raw) => (raw == null ? '' : String(raw).trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48));
const isSameLeaseOwner = (claim, ownerAgent, scope = '') => claim.owner_agent === ownerAgent && String(claim.task_scope || '') === String(scope || '');

export function claimRoomPath(db, { roomId, pathGlob, ownerAgent, taskScope = '', ttlMinutes = 30, notes = '' } = {}) {
  const room = resolveRoomRow(db, roomId), cleanPath = normalizeClaimPath(pathGlob), cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) throw new Error(`Invalid owner_agent "${ownerAgent}"`);
  const cleanScope = normalizeTaskScope(taskScope), ttl = Math.max(1, Math.min(24 * 60, Number(ttlMinutes) || 30));
  const now = nowIso(), expiresAt = new Date(Date.now() + ttl * 60000).toISOString();

  const claimId = runInTx(db, () => {
    expireStaleClaimsTx(db, room.room_id, now);
    const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(room.room_id);
    for (const c of actives) {
      if (!isSameLeaseOwner(c, cleanOwner, cleanScope) && claimsOverlap(c.path_glob, cleanPath)) {
        throw new Error(`CLAIM_CONFLICT: "${cleanPath}" overlaps active lease on "${c.path_glob}" held by "${c.task_scope ? `${c.owner_agent}#${c.task_scope}` : c.owner_agent}" until ${c.lease_expires_at}.`);
      }
    }
    const targetKey = canonicalRoomPath(cleanPath);
    const mine = actives.find((c) => isSameLeaseOwner(c, cleanOwner, cleanScope) && canonicalRoomPath(c.path_glob) === targetKey);
    let id;
    if (mine) {
      id = mine.claim_id;
      recordSupersededLegacyClaimSigTx(db, room.room_id, mine, now);
      db.prepare('UPDATE room_claims SET lease_expires_at = ?, notes = ?, updated_at = ? WHERE claim_id = ?').run(expiresAt, String(notes || mine.notes || '').slice(0, 200), now, id);
    } else {
      id = `clm_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
      db.prepare("INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)")
        .run(id, room.room_id, cleanPath, cleanOwner, cleanScope, expiresAt, String(notes || '').slice(0, 200), now, now);
    }
    db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, room.room_id);
    return id;
  });

  if (!db.isTransaction) flushPendingRoomScaffolds(db, room.room_id, { bestEffort: true });
  syncClaimsMarkdownFile(db, room);
  appendRoomLog(db, { roomId: room.room_id, actor: cleanOwner, kind: 'claim', message: `Claimed \`${cleanPath}\`${cleanScope ? ` [${cleanScope}]` : ''} for ${ttl}m (until ${expiresAt})` });
  return db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(claimId);
}

export function renewRoomClaim(db, { claimId, ownerAgent, taskScope = null, ttlMinutes = 30 } = {}) {
  const cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) throw new Error('owner_agent is required to renew a room claim');
  const hasScope = taskScope !== null && taskScope !== undefined, cleanScope = hasScope ? normalizeTaskScope(taskScope) : null, now = nowIso();
  const { room, updatedRow } = runInTx(db, () => {
    const row = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(String(claimId || ''));
    if (!row) throw new Error(`Claim not found: ${claimId}`);
    if (row.status !== 'active') throw new Error(`Cannot renew non-active claim (${row.status})`);
    if (row.owner_agent !== cleanOwner || (hasScope && String(row.task_scope || '') !== cleanScope)) {
      throw new Error(`CLAIM_CONFLICT: Only owner "${row.task_scope ? `${row.owner_agent}#${row.task_scope}` : row.owner_agent}" may renew claim ${claimId}`);
    }
    const r = resolveRoomRow(db, row.room_id);
    const expiresAt = new Date(Date.now() + Math.max(1, Math.min(24 * 60, Number(ttlMinutes) || 30)) * 60000).toISOString();
    recordSupersededLegacyClaimSigTx(db, r.room_id, row, now);
    db.prepare('UPDATE room_claims SET lease_expires_at = ?, updated_at = ? WHERE claim_id = ?').run(expiresAt, now, row.claim_id);
    db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, r.room_id);
    return { room: r, updatedRow: db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id) };
  });
  syncClaimsMarkdownFile(db, room);
  return updatedRow;
}

export function releaseRoomClaim(db, { claimId = null, roomId = null, pathGlob = null, ownerAgent, taskScope = null, expectedNotes = null } = {}) {
  const cleanOwner = String(ownerAgent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanOwner)) throw new Error('owner_agent is required to release a room claim');
  const hasScope = taskScope !== null && taskScope !== undefined, cleanScope = hasScope ? normalizeTaskScope(taskScope) : null;
  const hasExpectedNotes = expectedNotes !== null && expectedNotes !== undefined && (!Array.isArray(expectedNotes) || expectedNotes.length > 0);
  const allowedNotes = hasExpectedNotes ? [...new Set((Array.isArray(expectedNotes) ? expectedNotes : [expectedNotes]).map((n) => String(n ?? '').slice(0, 200)))] : [];
  const now = nowIso();

  const res = runInTx(db, () => {
    let row = null;
    if (claimId) row = db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(String(claimId));
    else if (roomId && pathGlob) {
      const targetRoom = resolveRoomRow(db, roomId), cleanKey = canonicalRoomPath(pathGlob);
      const actives = db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(targetRoom.room_id);
      row = (hasScope ? actives.find((c) => isSameLeaseOwner(c, cleanOwner, cleanScope) && canonicalRoomPath(c.path_glob) === cleanKey)
        : actives.find((c) => c.owner_agent === cleanOwner && canonicalRoomPath(c.path_glob) === cleanKey))
        || actives.find((c) => canonicalRoomPath(c.path_glob) === cleanKey) || null;
    }
    if (!row) throw new Error('Matching active room claim not found');
    if (row.owner_agent !== cleanOwner || (hasScope && String(row.task_scope || '') !== cleanScope)) {
      throw new Error(`CLAIM_CONFLICT: claim ${row.claim_id} is owned by "${row.task_scope ? `${row.owner_agent}#${row.task_scope}` : row.owner_agent}", not "${hasScope && cleanScope ? `${cleanOwner}#${cleanScope}` : cleanOwner}"`);
    }
    if (hasExpectedNotes && !allowedNotes.includes(String(row.notes || ''))) return { earlyReturn: { ...row, released: false, skipped: 'generation_mismatch' } };
    const r = resolveRoomRow(db, row.room_id);
    const upd = !hasExpectedNotes
      ? db.prepare("UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active'").run(now, row.claim_id)
      : allowedNotes.length === 1
        ? db.prepare("UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active' AND notes = ?").run(now, row.claim_id, allowedNotes[0])
        : db.prepare(`UPDATE room_claims SET status = 'released', updated_at = ? WHERE claim_id = ? AND status = 'active' AND notes IN (${allowedNotes.map(() => '?').join(', ')})`).run(now, row.claim_id, ...allowedNotes);
    if (Number(upd.changes || 0) === 0) return { earlyReturn: { ...(db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id) || row), released: false, skipped: 'already_changed' } };
    db.prepare('UPDATE collab_rooms SET updated_at = ?, claims_file_dirty = 1 WHERE room_id = ?').run(now, r.room_id);
    return { room: r, releasedRow: db.prepare('SELECT * FROM room_claims WHERE claim_id = ?').get(row.claim_id) };
  });
  if (res.earlyReturn) return res.earlyReturn;
  syncClaimsMarkdownFile(db, res.room);
  appendRoomLog(db, { roomId: res.room.room_id, actor: res.releasedRow.owner_agent, kind: 'release', message: `Released \`${res.releasedRow.path_glob}\`${res.releasedRow.task_scope ? ` [${res.releasedRow.task_scope}]` : ''}` });
  return res.releasedRow;
}

export function reconcileStaleClaimsInAllRooms(db) {
  const now = nowIso(), expired = expireStaleClaimsTx(db, null, now);
  let roomsUpdated = 0;
  if (!db.isTransaction) {
    flushPendingMemoryExports(db, { bestEffort: true });
    flushPendingRoomScaffolds(db, null, { bestEffort: true });
    flushPendingOrphanDirCleanups(db, null, { bestEffort: true });
    roomsUpdated = syncDirtyClaimsMarkdownFiles(db, null, { bestEffort: true, checkMissingFiles: true });
    syncCommittedRoomLogsToFile(db, null, { bestEffort: true, checkMissingFiles: true });
  } else if (expired > 0) {
    for (const room of db.prepare('SELECT * FROM collab_rooms').all()) {
      try { if (syncClaimsMarkdownFile(db, room)) roomsUpdated += 1; } catch { /* ignore */ }
    }
  }
  return { expired, rooms_updated: roomsUpdated, checked_at: now };
}

export function promoteInboxFile(db, { roomId, agent, relPath, destRelPath = null, taskScope = '', confirmed = false, approvalId = null } = {}) {
  const room = resolveRoomRow(db, roomId), cleanAgent = String(agent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanAgent)) throw new Error(`Invalid agent "${agent}"`);
  const cleanScope = normalizeTaskScope(taskScope), realDir = safeRoomRealDir(room.room_dir);
  if (!realDir) throw new Error(`Room directory missing on disk: ${room.room_dir}`);
  const srcRel = normalizeClaimPath(relPath), dstRel = normalizeClaimPath(destRelPath || srcRel);
  const inboxRoot = path.join(realDir, 'inbox');
  if (!fs.existsSync(inboxRoot) || fs.lstatSync(inboxRoot).isSymbolicLink()) throw new Error('Security rule: room inbox root missing or symlinked');
  const inboxAgentRoot = path.join(inboxRoot, cleanAgent);
  if (!fs.existsSync(inboxAgentRoot) || fs.lstatSync(inboxAgentRoot).isSymbolicLink()) throw new Error(`Staged agent inbox directory missing or symlinked: inbox/${cleanAgent}`);
  const realInboxAgentRoot = fs.realpathSync(inboxAgentRoot);
  assertWithinRoot(realInboxAgentRoot, realDir);

  const srcAbs = assertNoSymlinkSegments(srcRel, realInboxAgentRoot);
  assertWithinRoot(srcAbs, realInboxAgentRoot);
  if (!fs.existsSync(srcAbs)) throw new Error(`Staged inbox file not found: inbox/${cleanAgent}/${srcRel}`);
  const srcLstat = fs.lstatSync(srcAbs);
  if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) throw new Error('Security rule: inbox promote source must be a regular non-symlink file');
  const buf = fs.readFileSync(srcAbs);
  if (bufferHasInlineSecret(buf)) throw new Error(`Security rule: inline secret detected in inbox/${cleanAgent}/${srcRel}; refusing promotion.`);

  const dstLower = dstRel.toLowerCase();
  if (dstLower === '.git' || dstLower.startsWith('.git/') || dstLower === 'inbox' || dstLower.startsWith('inbox/') || ['collab-room.md', 'claims.md', 'room-log.md'].includes(dstLower)) {
    throw new Error(`Security rule: disallowed promote destination "${dstRel}"`);
  }
  const dstAbs = assertNoSymlinkSegments(dstRel, realDir);
  assertWithinRoot(dstAbs, realDir);
  if (fs.existsSync(dstAbs) && fs.lstatSync(dstAbs).isSymbolicLink()) throw new Error(`Security rule: destination "${dstRel}" is a symlink`);

  const checkConflicts = () => {
    expireStaleClaimsTx(db, room.room_id);
    for (const c of db.prepare("SELECT * FROM room_claims WHERE room_id = ? AND status = 'active'").all(room.room_id)) {
      if (!isSameLeaseOwner(c, cleanAgent, cleanScope) && claimsOverlap(c.path_glob, dstRel)) {
        throw new Error(`CLAIM_CONFLICT: "${dstRel}" is claimed by "${c.task_scope ? `${c.owner_agent}#${c.task_scope}` : c.owner_agent}" until ${c.lease_expires_at}.`);
      }
    }
  };
  if (confirmed !== true) {
    checkConflicts();
    return { ok: true, dry_run: true, room_id: room.room_id, source: `inbox/${cleanAgent}/${srcRel}`, destination: dstRel, bytes: buf.length, destination_exists: fs.existsSync(dstAbs), hint: 'Pass confirmed=true to promote this staged file into the shared room directory.' };
  }

  const contentSha256 = createHash('sha256').update(buf).digest('hex');
  const promoteGate = evaluateExecutionGates(db, {
    actionType: 'inbox_promote', member: cleanAgent, role: 'implementer', projectDir: realDir,
    title: dstRel, prompt: `promote inbox/${cleanAgent}/${srcRel} -> ${dstRel}`, reservePaths: [srcRel, dstRel], approvalId,
    extra: { room_id: room.room_id, task_scope: cleanScope, content_sha256: contentSha256, bytes: buf.length },
  });
  if (promoteGate.decision === 'deny') throw makeError(promoteGate.code || 'EXECUTION_BRAKE_DENIED', `EXECUTION_BRAKE_DENIED: ${promoteGate.reason}`, { gate: promoteGate });
  if (promoteGate.decision === 'require_approval') {
    const approval = createApprovalRequest(db, {
      actionType: 'inbox_promote', riskLevel: promoteGate.matched_brake?.risk_level || 'high', actor: cleanAgent, member: cleanAgent, projectDir: realDir,
      summary: `Promote inbox/${cleanAgent}/${srcRel} -> ${dstRel}`, payloadSha256: promoteGate.payload_sha256,
      payloadPreview: { room_id: room.room_id, agent: cleanAgent, source: `inbox/${cleanAgent}/${srcRel}`, destination: dstRel, bytes: buf.length },
      resumePayload: { roomId: room.room_id, agent: cleanAgent, relPath: srcRel, destRelPath: dstRel, taskScope: cleanScope, confirmed: true },
      matchedBrakeId: promoteGate.matched_brake?.brake_id || null,
    });
    throw makeError('APPROVAL_REQUIRED', `APPROVAL_REQUIRED: ${promoteGate.reason} (approval_id=${approval.approval_id})`, { approval, gate: promoteGate });
  }

  const claimedPromoteApproval = runInTx(db, () => {
    checkConflicts();
    if (promoteGate.consume_approval && approvalId) {
      claimApprovalForExecutionTx(db, { approvalId, expectedActionType: 'inbox_promote', expectedPayloadSha256: promoteGate.payload_sha256 });
      return true;
    }
    return false;
  });

  try { publishGuardedRoomBuffer({ rootDir: realDir, dstRel, dstAbs, buf, overwrite: true, prefix: '.promote' }); }
  catch (pubErr) {
    if (claimedPromoteApproval && approvalId) { try { runInTx(db, () => releaseClaimedApprovalTx(db, { approvalId })); } catch { /* best-effort */ } }
    throw pubErr;
  }
  if (claimedPromoteApproval && approvalId) runInTx(db, () => finalizeApprovalExecutionTx(db, { approvalId }));

  appendRoomLog(db, { roomId: room.room_id, actor: cleanAgent, kind: 'promote', message: `Promoted \`inbox/${cleanAgent}/${srcRel}\` → \`${dstRel}\` (${buf.length} bytes)` });
  return { ok: true, dry_run: false, room_id: room.room_id, source: `inbox/${cleanAgent}/${srcRel}`, destination: dstRel, bytes: buf.length };
}

export function stageInboxFile(db, { roomId, agent, relPath, content, overwrite = true } = {}) {
  const room = resolveRoomRow(db, roomId), cleanAgent = String(agent || '').trim();
  if (!SAFE_AGENT_RE.test(cleanAgent)) throw new Error(`Invalid agent "${agent}"`);
  if (typeof content !== 'string') throw new Error('content string is required to stage an inbox file');
  const buf = Buffer.from(content, 'utf8'), MAX_STAGE_BYTES = 256 * 1024;
  if (buf.length > MAX_STAGE_BYTES) throw new Error(`Staged content exceeds ${MAX_STAGE_BYTES} byte limit`);
  if (bufferHasInlineSecret(buf)) throw new Error(`Security rule: inline secret detected while staging inbox/${cleanAgent}/${relPath}; refusing write.`);
  const realDir = safeRoomRealDir(room.room_dir);
  if (!realDir) throw new Error(`Room directory missing on disk: ${room.room_dir}`);
  const inboxRoot = path.join(realDir, 'inbox');
  if (fs.existsSync(inboxRoot) && fs.lstatSync(inboxRoot).isSymbolicLink()) throw new Error('Security rule: room inbox root must not be a symlink');
  fs.mkdirSync(inboxRoot, { recursive: true });
  const inboxAgentRoot = path.join(inboxRoot, cleanAgent);
  if (fs.existsSync(inboxAgentRoot) && fs.lstatSync(inboxAgentRoot).isSymbolicLink()) throw new Error(`Security rule: inbox/${cleanAgent} must not be a symlink`);
  fs.mkdirSync(inboxAgentRoot, { recursive: true });
  const realAgentRoot = fs.realpathSync(inboxAgentRoot);
  assertWithinRoot(realAgentRoot, realDir);
  const srcRel = normalizeClaimPath(relPath), dstAbs = assertNoSymlinkSegments(srcRel, realAgentRoot);
  assertWithinRoot(dstAbs, realAgentRoot);
  if (fs.existsSync(dstAbs)) {
    if (fs.lstatSync(dstAbs).isSymbolicLink()) throw new Error(`Security rule: destination inbox/${cleanAgent}/${srcRel} is a symlink`);
    if (!overwrite) throw new Error(`Staged inbox file already exists: inbox/${cleanAgent}/${srcRel}`);
  }
  publishGuardedRoomBuffer({ rootDir: realAgentRoot, dstRel: srcRel, dstAbs, buf, overwrite, prefix: '.stage', conflictMsg: `Staged inbox file already exists: inbox/${cleanAgent}/${srcRel}` });
  appendRoomLog(db, { roomId: room.room_id, actor: cleanAgent, kind: 'stage', message: `Staged \`inbox/${cleanAgent}/${srcRel}\` (${buf.length} bytes)` });
  return { ok: true, room_id: room.room_id, agent: cleanAgent, staged_path: `inbox/${cleanAgent}/${srcRel}`, bytes: buf.length };
}
