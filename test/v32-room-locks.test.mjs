/**
 * CollabHub v3.2.0 — Room file-lock, cross-process barrier, reap-guard, EBUSY recovery,
 * re-bind lock migration, and shared-room claims reconciliation regression tests (Rounds 21–27).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { getDbInstanceId, isProcessAlive } from '../src/db.mjs';
import {
  appendRoomLog, claimRoomPath, getRoomStatus, reconcileStaleClaimsInAllRooms, releaseRoomClaim,
} from '../src/workspace-room.mjs';
import {
  DB_MODULE_HREF, GEN_HEADER_RE, GEN_INLINE_RE, ROOM_MODULE_HREF, assertExists,
  assertFileOccurrences, assertOccurrences, claimsTable, countOccurrences,
  countUnsyncedLogs, createRoom, dropLinesWith, getMeta, getRoomRow, insertRawRoom, logRoom,
  openRoom, readText, realpath, runNodeModule, runWorkerModule, seedRoomLogs, sleepMs,
  spawnCrashOnRoomAppend, spawnLockHolder, spawnNodeModule, spawnRoomAppender, stripClaimOrigins,
  waitExit, withFsErrorOnce, withTestScope, writeText,
} from './v32-helpers.mjs';

function spawnCrashOnRename({ dbPath, roomId, logPath, exitCode = 3 }) {
  return runNodeModule(`
    import fs from 'node:fs';
    import path from 'node:path';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { getRoomStatus } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const target = path.resolve(${JSON.stringify(logPath)});
    const origRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      origRename.call(fs, from, to);
      if (path.resolve(String(to)) === target) process.exit(${exitCode});
    };
    const db = openHubDb(${JSON.stringify(dbPath)});
    getRoomStatus(db, ${JSON.stringify(roomId)});
  `);
}

function regrowViaSecondaryDb(s, dbPath, {
  roomId, name, roomDir, count = 45, prefix, padLen = 950, padChar = 'y', reconcileFirst = false,
}) {
  const db = s.openDb(dbPath);
  insertRawRoom(db, { roomId, name, roomDir, reconcileNeeded: reconcileFirst ? 1 : 0 });
  if (reconcileFirst) getRoomStatus(db, roomId);
  seedRoomLogs(db, roomId, count, { actor: 'claude', prefix, padLen, padChar });
  s.closeDb(db);
}

function spawnSleeper(s, code = 'setInterval(() => {}, 1000);') {
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', windowsHide: true });
  s.trackChild(child);
  return {
    child,
    pid: child.pid,
    waitExit: () => waitExit(child).finally(() => s.untrackChild(child)),
    killAndWait: async () => {
      if (child.exitCode === null) {
        const p = new Promise((r) => child.once('exit', r));
        child.kill();
        await p;
      }
      s.untrackChild(child);
    },
  };
}

function verifyRecoveredSingleRow(s, dbPath, roomId, logPath, marker) {
  const db = s.openDb(dbPath);
  getRoomStatus(db, roomId);
  assertFileOccurrences(logPath, marker, 1);
  assert.equal(countUnsyncedLogs(db, roomId), 0);
  return db;
}

test('v3.2 Codex Round 21/22/23 Adversarial Remediations (4 P2 Fixes)', () => withTestScope('r23-', async (s) => {
  // R22 P2-1: Cross-process proceeds immediately when A released lock under unlinkSync EPERM / open AV handle
  const r1 = await openRoom(s, 'r23-p21-a.sqlite', 'r23-crossproc-release', 'proj-r23-p21');
  const db1BPath = s.dbPath('r23-p21-b.sqlite');
  const avHandle = s.openFd(r1.lockDbPath, 'r');
  const origUnlink = fs.unlinkSync;
  const restoreUnlink1 = s.patch(fs, 'unlinkSync', (targetPath, ...rest) => {
    if (String(targetPath).includes('.ROOM-LOG.md.lock')) {
      throw Object.assign(new Error('EPERM: simulated permanent AV unlink block'), { code: 'EPERM' });
    }
    return origUnlink.call(fs, targetPath, ...rest);
  });

  appendRoomLog(r1.db, { roomId: r1.roomId, actor: 'codex', kind: 'note', message: 'r23_p21_a_idle' });
  const db1B = s.openDb(db1BPath);
  insertRawRoom(db1B, { roomId: r1.roomId, name: 'r23-crossproc-release', roomDir: r1.dir });
  s.closeDb(db1B);

  const tStartB = Date.now();
  const procBRes = spawnRoomAppender({
    dbPath: db1BPath, roomId: r1.roomId, actor: 'claude', message: 'r23_p21_b_fast', sync: true,
  });
  const procBMs = Date.now() - tStartB;
  assert.equal(procBRes.status, 0, `Process B stderr: ${procBRes.stderr}`);
  assert.ok(procBMs < 2500, `Process B must acquire immediately without waiting 8s, took ${procBMs}ms`);
  assertFileOccurrences(r1.logPath, ['r23_p21_a_idle', 'r23_p21_b_fast']);
  restoreUnlink1();
  s.closeFd(avHandle);

  // R22 P2-2: Same-PID Node worker_threads MUST NOT evict active main-thread lock >30s
  const r2 = await openRoom(s, 'r23-p22.sqlite', 'r23-worker-threads', 'proj-r23-p22');
  s.closeDb(r2.db);

  const mainHolder = s.openRawDb(r2.lockDbPath);
  mainHolder.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  const aged45s = new Date(Date.now() - 45000);
  fs.utimesSync(r2.lockDbPath, aged45s, aged45s);

  const worker = runWorkerModule(`
    import { parentPort, workerData } from 'node:worker_threads';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(workerData.dbPath);
    try {
      appendRoomLog(db, { roomId: workerData.roomId, actor: 'claude', kind: 'note', message: 'r23_worker_row_preserved' });
      parentPort.postMessage({ ok: true, pid: process.pid });
    } catch (err) {
      parentPort.postMessage({ ok: false, error: String(err?.stack || err) });
    } finally { db.close(); }
  `, { dbPath: r2.dbPath, roomId: r2.roomId }, { scope: s });

  await sleepMs(450);
  assert.equal(worker.isDone(), false, 'same-PID Worker must block while main thread holds lock even if mtime >45s');
  assert.equal(readText(r2.logPath).includes('r23_worker_row_preserved'), false);

  fs.appendFileSync(r2.logPath, '> main_thread_held_line\n', 'utf8');
  s.closeRawDb(mainHolder);

  const wRes = await worker.promise;
  await worker.terminate();
  assert.equal(wRes.ok, true, `worker error: ${wRes.error}`);
  assert.equal(wRes.pid, process.pid);
  assertFileOccurrences(r2.logPath, ['> main_thread_held_line', 'r23_worker_row_preserved']);

  // R22 P2-3: Crash holder killed -> competing children finish with zero .reap/.guard TOCTOU files
  const crashHolder = await spawnLockHolder(r2.lockDbPath, { scope: s });
  await crashHolder.killAndWait();

  const racers = ['racer_1', 'racer_2'].map((tag) => spawnRoomAppender({
    dbPath: r2.dbPath, roomId: r2.roomId, message: tag, scope: s,
  }).wait);
  for (const rr of await Promise.all(racers)) assert.equal(rr.code, 0, `racer stderr: ${rr.stderr}`);
  assertFileOccurrences(r2.logPath, ['racer_1', 'racer_2']);
  assertExists(r2.dir, ['.ROOM-LOG.md.lock.reap', '.ROOM-LOG.md.lock.reap.guard'], false);

  // R22 P2-4A: Shrink after outer query & before physical lock + crash before COMMIT + regrowth >30KB
  const db4BPath = s.dbPath('r23-p24a-b.sqlite');
  const r4a = await openRoom(s, 'r23-p24a-a.sqlite', 'r23-lock-race-shrink', 'proj-r23-p24a');
  seedRoomLogs(r4a.db, r4a.roomId, 40, { prefix: 'seed4a', padLen: 900 });
  const baseline4a = Number(getRoomRow(r4a.db, r4a.roomId)?.room_log_last_size || 0);
  assert.ok(baseline4a > 21729, `expected baseline4a > 21729, got ${baseline4a}`);
  s.closeDb(r4a.db);

  const lockBlocker = s.openRawDb(r4a.lockDbPath);
  lockBlocker.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  const crashMarker4a = 'row_a_shrink_during_lock_wait';
  const child4a = spawnCrashOnRoomAppend({
    dbPath: r4a.dbPath, roomId: r4a.roomId, logPath: r4a.logPath, marker: crashMarker4a, hookRename: true, scope: s,
  });
  await sleepMs(350);
  writeText(r4a.logPath, '# Collab Room: r23-lock-race-shrink\n\n- shrunk-after-outer-precheck\n');
  assert.ok(fs.statSync(r4a.logPath).size < 400);
  s.closeRawDb(lockBlocker);

  const child4aRes = await child4a.wait;
  assert.equal(child4aRes.code, 2, `child4a stderr: ${child4aRes.stderr}`);
  assertFileOccurrences(r4a.logPath, crashMarker4a, 1);

  const inspect4a = s.openDb(r4a.dbPath);
  assert.equal(getRoomRow(inspect4a, r4a.roomId)?.room_log_last_size, 0);
  s.closeDb(inspect4a);

  regrowViaSecondaryDb(s, db4BPath, { roomId: r4a.roomId, name: 'r23-lock-race-shrink', roomDir: r4a.dir, prefix: 'regrow4a' });
  assert.ok(fs.statSync(r4a.logPath).size > 30000);
  verifyRecoveredSingleRow(s, r4a.dbPath, r4a.roomId, r4a.logPath, crashMarker4a);

  // R22 P2-4B: Shift-left reconcile epoch bump detects shifted row even when size stays > baseline
  const db4bBPath = s.dbPath('r23-p24b-b.sqlite');
  const r4b = await openRoom(s, 'r23-p24b-a.sqlite', 'r23-epoch-shift-left', 'proj-r23-p24b');
  seedRoomLogs(r4b.db, r4b.roomId, 40, { prefix: 'seed4b', padLen: 900 });
  s.closeDb(r4b.db);

  const crashMarker4b = 'row_a_shift_left_epoch';
  const child4bRes = spawnCrashOnRoomAppend({
    dbPath: r4b.dbPath, roomId: r4b.roomId, logPath: r4b.logPath, marker: crashMarker4b, sync: true,
  });
  assert.equal(child4bRes.status, 2, `child4b stderr: ${child4bRes.stderr}`);

  regrowViaSecondaryDb(s, db4bBPath, {
    roomId: r4b.roomId, name: 'r23-epoch-shift-left', roomDir: r4b.dir, prefix: 'regrow4b', reconcileFirst: true,
  });
  assert.ok(fs.statSync(r4b.logPath).size > 30000);
  verifyRecoveredSingleRow(s, r4b.dbPath, r4b.roomId, r4b.logPath, crashMarker4b);
}));

test('v3.2 Codex Round 23/24 Adversarial Remediations (3 P2 + 1 P3 Fixes)', () => withTestScope('r24-', async (s) => {
  // R23 P2-1: Post-renameSync crash during rebuild still prevents duplicate after >30KB regrowth
  const db1APath = s.dbPath('r24-p21-a.sqlite');
  const db1CPath = s.dbPath('r24-p21-c.sqlite');
  const r1 = await openRoom(s, 'r24-p21-b.sqlite', 'r24-renamesync-gen', 'proj-r24-p21');
  s.closeDb(r1.db);

  const db1A = s.openDb(db1APath);
  insertRawRoom(db1A, { roomId: r1.roomId, name: 'r24-renamesync-gen', roomDir: r1.dir });
  seedRoomLogs(db1A, r1.roomId, 40, { prefix: 'seedA', padLen: 900 });
  const base1A = Number(getRoomRow(db1A, r1.roomId)?.room_log_last_size || 0);
  assert.ok(base1A > 21729, `expected base1A > 21729, got ${base1A}`);
  s.closeDb(db1A);

  const crashRes1A = spawnCrashOnRoomAppend({ dbPath: db1APath, roomId: r1.roomId, logPath: r1.logPath, marker: 'r24_p21_row', sync: true });
  assert.equal(crashRes1A.status, 2, `crashRes1A stderr: ${crashRes1A.stderr}`);

  dropLinesWith(r1.logPath, 'seedA_');
  const db1BPrep = s.openDb(r1.dbPath);
  db1BPrep.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r1.roomId);
  s.closeDb(db1BPrep);

  const crashRes1B = spawnCrashOnRename({ dbPath: r1.dbPath, roomId: r1.roomId, logPath: r1.logPath });
  assert.equal(crashRes1B.status, 3, `crashRes1B stderr: ${crashRes1B.stderr}`);
  const afterCrash1B = readText(r1.logPath);
  assert.match(afterCrash1B, GEN_INLINE_RE);
  assertOccurrences(afterCrash1B, 'r24_p21_row', 1);

  regrowViaSecondaryDb(s, db1CPath, { roomId: r1.roomId, name: 'r24-renamesync-gen', roomDir: r1.dir, prefix: 'grow1C' });
  assert.ok(fs.statSync(r1.logPath).size > 30000);

  const rec1A = verifyRecoveredSingleRow(s, db1APath, r1.roomId, r1.logPath, 'r24_p21_row');
  assert.match(String(getMeta(rec1A, `room_log_gen:${r1.roomId}`) || ''), /^[a-f0-9]{16}$/);

  // R23 P2-2: Room re-bound dirA -> dirB while writer waits on dirA physical lock (Log & Claims)
  const dirB = s.mkProj('proj-r24-p22-b');
  const r2a = await openRoom(s, 'r24-p22-log.sqlite', 'r24-rebind-log', 'proj-r24-p22-a');

  const blockerLogA = s.openRawDb(r2a.lockDbPath);
  blockerLogA.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  const childLogRebind = spawnRoomAppender({ dbPath: r2a.dbPath, roomId: r2a.roomId, message: 'r24_moved_to_dir_b', scope: s });

  for (let i = 0; i < 100 && countUnsyncedLogs(r2a.db, r2a.roomId) === 0; i += 1) await sleepMs(50);
  await sleepMs(150);
  await createRoom(r2a.db, { name: 'r24-rebind-log', projectDir: dirB, workspaceRoot: s.tmp.ws });
  const realDirB = realpath(dirB);
  s.closeRawDb(blockerLogA);

  const logRebindRes = await childLogRebind.wait;
  assert.equal(logRebindRes.code, 0, `log rebind stderr: ${logRebindRes.stderr}`);
  assert.equal(readText(r2a.logPath).includes('r24_moved_to_dir_b'), false);
  assertFileOccurrences(path.join(realDirB, 'ROOM-LOG.md'), 'r24_moved_to_dir_b', 1);
  assert.equal(countUnsyncedLogs(r2a.db, r2a.roomId), 0);

  // Claims re-bind check
  const dirB2 = s.mkProj('proj-r24-claims-b');
  const rCA = await openRoom(s, 'r24-p22-claims.sqlite', 'r24-rebind-claims', 'proj-r24-claims-a');
  const realDirB2 = realpath(dirB2);
  const lockClaimsA2 = path.join(rCA.dir, '.CLAIMS.md.lock.db');
  const lockClaimsB2 = path.join(realDirB2, '.CLAIMS.md.lock.db');
  for (const p of [lockClaimsA2, lockClaimsB2]) {
    const initLock = s.openRawDb(p);
    initLock.exec('PRAGMA journal_mode = PERSIST; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL DEFAULT 0); INSERT OR IGNORE INTO _lock (id) VALUES (1); COMMIT;');
    s.closeRawDb(initLock);
  }

  const holdClaimsA2 = s.openRawDb(lockClaimsA2);
  holdClaimsA2.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  const childClaims = spawnNodeModule(`
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { claimRoomPath } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(rCA.dbPath)});
    try { claimRoomPath(db, { roomId: ${JSON.stringify(rCA.roomId)}, ownerAgent: 'codex', pathGlob: 'src/rebound.mjs' }); }
    finally { db.close(); }
  `, { scope: s });

  for (let i = 0; i < 100 && !getRoomRow(rCA.db, rCA.roomId)?.claims_file_dirty; i += 1) await sleepMs(50);
  await sleepMs(150);
  await createRoom(rCA.db, { name: 'r24-rebind-claims', projectDir: dirB2, workspaceRoot: s.tmp.ws });
  const holdClaimsB2 = s.openRawDb(lockClaimsB2);
  holdClaimsB2.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  const claimsB2Path = path.join(realDirB2, 'CLAIMS.md');
  writeText(claimsB2Path, '# SENTINEL_B2_PROTECTED\n');
  s.closeRawDb(holdClaimsA2);

  await sleepMs(400);
  assert.equal(childClaims.child.exitCode, null, 'Claims writer must re-acquire Dir B2 lock instead of writing while Dir B2 lock is held');
  assert.equal(readText(claimsB2Path), '# SENTINEL_B2_PROTECTED\n');

  s.closeRawDb(holdClaimsB2);
  const claimsRes = await childClaims.wait;
  assert.equal(claimsRes.code, 0, `claims rebind stderr: ${claimsRes.stderr}`);
  assert.ok(readText(claimsB2Path).includes('src/rebound.mjs'));
  assert.equal(getRoomRow(rCA.db, rCA.roomId)?.claims_file_dirty, 0);

  // R23 P2-3 & P3-1: Live legacy R22 .lock coexistence + dead legacy reap + PERSIST on subsequent connection
  const r3 = await openRoom(s, 'r24-p23.sqlite', 'r24-legacy-persist', 'proj-r24-p23');
  s.closeDb(r3.db);

  const sleeperLegacy = spawnSleeper(s);
  writeText(r3.legacyLock, JSON.stringify({ pid: sleeperLegacy.pid, token: 'legacy-r22-live' }));

  const childWaitLegacy = spawnRoomAppender({ dbPath: r3.dbPath, roomId: r3.roomId, actor: 'claude', message: 'r24_waited_legacy', scope: s });
  await sleepMs(400);
  assert.equal(childWaitLegacy.child.exitCode, null, 'R24 writer must yield while live legacy R22 .lock holder is alive');
  assert.equal(readText(r3.logPath).includes('r24_waited_legacy'), false);

  await sleeperLegacy.killAndWait();
  const legacyRes = await childWaitLegacy.wait;
  assert.equal(legacyRes.code, 0, `legacy wait stderr: ${legacyRes.stderr}`);
  assertFileOccurrences(r3.logPath, 'r24_waited_legacy', 1);
  assert.equal(fs.existsSync(r3.legacyLock), false, 'dead legacy .lock barrier should be reaped and cleaned upon release');

  // P3-1: Verify subsequent lock DB connection enforces PRAGMA journal_mode = PERSIST
  const observedJournalModes = [];
  const origPrepare = DatabaseSync.prototype.prepare;
  const restorePrepare = s.patch(DatabaseSync.prototype, 'prepare', function patchedPrepare(sql) {
    const stmt = origPrepare.call(this, sql);
    if (String(sql).trim().toUpperCase() === 'PRAGMA JOURNAL_MODE = PERSIST;') {
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        const res = origGet(...args);
        observedJournalModes.push(String(res?.journal_mode || '').toLowerCase());
        return res;
      };
    }
    return stmt;
  });
  const db3Follow = s.openDb(r3.dbPath);
  appendRoomLog(db3Follow, { roomId: r3.roomId, actor: 'codex', kind: 'note', message: 'r24_p31_persist_verified' });
  restorePrepare();
  assert.ok(observedJournalModes.length >= 1, 'subsequent lock connection must execute PRAGMA journal_mode = PERSIST');
  assert.equal(observedJournalModes.every((m) => m === 'persist'), true);
  assert.equal(countUnsyncedLogs(db3Follow, r3.roomId), 0);
}));

test('v3.2 Codex Round 24/25 Adversarial Remediations (3 P2 Fixes)', () => withTestScope('r25-', async (s) => {
  // R24 P2-1: Long header (>600 UTF-8 bytes) keeps <!-- room_log_gen:... --> on line 0 across crash + >36KB regrowth
  const db1APath = s.dbPath('r25-p21-a.sqlite');
  const db1CPath = s.dbPath('r25-p21-c.sqlite');
  const r1 = await openRoom(s, 'r25-p21-b.sqlite', 'r25-long-header-gen', 'proj-r25-p21');
  s.closeDb(r1.db);

  writeText(r1.logPath, `# ${'长标题并发验证'.repeat(30)}\n\n`); // >600 UTF-8 bytes

  const db1A = s.openDb(db1APath);
  insertRawRoom(db1A, { roomId: r1.roomId, name: 'r25-long-header-gen', roomDir: r1.dir });
  seedRoomLogs(db1A, r1.roomId, 40, { prefix: 'seed25', padLen: 900 });
  assert.ok(Number(getRoomRow(db1A, r1.roomId)?.room_log_last_size || 0) > 22000);
  s.closeDb(db1A);

  const crashA = spawnCrashOnRoomAppend({ dbPath: db1APath, roomId: r1.roomId, logPath: r1.logPath, marker: 'r25_long_title_row', sync: true });
  assert.equal(crashA.status, 2, `crashA stderr: ${crashA.stderr}`);

  dropLinesWith(r1.logPath, 'seed25_');
  const db1BPrep = s.openDb(r1.dbPath);
  db1BPrep.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r1.roomId);
  s.closeDb(db1BPrep);

  const crashB = spawnCrashOnRename({ dbPath: r1.dbPath, roomId: r1.roomId, logPath: r1.logPath });
  assert.equal(crashB.status, 3, `crashB stderr: ${crashB.stderr}`);
  const afterB = readText(r1.logPath);
  assert.match(afterB.split(/\r?\n/)[0], GEN_HEADER_RE);
  assert.equal(countOccurrences(afterB, '长标题并发验证'), 30);

  regrowViaSecondaryDb(s, db1CPath, {
    roomId: r1.roomId, name: 'r25-long-header-gen', roomDir: r1.dir, count: 55, prefix: 'grow25', padChar: 'z',
  });
  assert.ok(fs.statSync(r1.logPath).size > 36000);
  verifyRecoveredSingleRow(s, db1APath, r1.roomId, r1.logPath, 'r25_long_title_row');

  // R24 P2-2: Bidirectional legacy mutex (R25 holds first -> R22 blocked) + unlinkSync EPERM fallback
  const r2 = await openRoom(s, 'r25-p22.sqlite', 'r25-bidir-mutex', 'proj-r25-p22');
  s.closeDb(r2.db);

  const slowR25 = spawnNodeModule(`
    import fs from 'node:fs';
    import path from 'node:path';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const target = path.resolve(${JSON.stringify(r2.logPath)});
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const origAppend = fs.appendFileSync;
    fs.appendFileSync = (p, d, o) => {
      if (path.resolve(String(p)) === target && String(d).includes('r25_holds_legacy_first')) {
        console.log('INSIDE_LOCK');
        Atomics.wait(sleepBuf, 0, 0, 450);
      }
      return origAppend.call(fs, p, d, o);
    };
    const db = openHubDb(${JSON.stringify(r2.dbPath)});
    try { appendRoomLog(db, { roomId: ${JSON.stringify(r2.roomId)}, actor: 'codex', kind: 'note', message: 'r25_holds_legacy_first' }); }
    finally { db.close(); }
  `, { scope: s });
  await new Promise((resolve, reject) => {
    let out = '';
    slowR25.child.stdout.on('data', (d) => { out += String(d); if (out.includes('INSIDE_LOCK')) resolve(); });
    slowR25.child.once('exit', (c) => reject(new Error(`slowR25 exited early ${c}`)));
  });

  assert.throws(() => fs.openSync(r2.legacyLock, 'wx'), { code: 'EEXIST' });
  const barrierJson = JSON.parse(readText(r2.legacyLock));
  assert.equal(barrierJson.pid, slowR25.child.pid);
  assert.equal(barrierJson.protocol, 'v3.2-sqlite');

  const slowRes = await slowR25.wait;
  assert.equal(slowRes.code, 0, `slowR25 stderr: ${slowRes.stderr}`);
  assert.equal(fs.existsSync(r2.legacyLock), false, 'barrier should unlink cleanly on normal release');

  const db2A = s.openDb(r2.dbPath);
  const origUnlink = fs.unlinkSync;
  const restoreUnlink2 = s.patch(fs, 'unlinkSync', (p, ...rest) => {
    if (String(p).includes('.ROOM-LOG.md.lock')) {
      throw Object.assign(new Error('EPERM: simulated release barrier pin'), { code: 'EPERM' });
    }
    return origUnlink.call(fs, p, ...rest);
  });
  appendRoomLog(db2A, { roomId: r2.roomId, actor: 'codex', kind: 'note', message: 'r25_eperm_released_fallback' });
  restoreUnlink2();

  const relMeta = JSON.parse(readText(r2.legacyLock));
  assert.equal(relMeta.pid, 0);
  assert.equal(relMeta.released, true);
  assert.ok(Date.now() - fs.statSync(r2.legacyLock).mtimeMs > 30000);
  const tNext = Date.now();
  appendRoomLog(db2A, { roomId: r2.roomId, actor: 'claude', kind: 'note', message: 'r25_reclaims_released_barrier' });
  assert.ok(Date.now() - tNext < 2000);
  assert.equal(fs.existsSync(r2.legacyLock), false);

  for (const suffix of ['', '.reap']) {
    const target = r2.legacyLock + suffix;
    writeText(r2.legacyLock, JSON.stringify({ pid: 0, token: 'released-main', released: true }));
    if (suffix) writeText(target, JSON.stringify({ pid: 0, token: 'released-reap', released: true }));
    const origRead = fs.readFileSync;
    let blockedUnlink = false;
    let blockedVerification = false;
    const rU = s.patch(fs, 'unlinkSync', (candidate, ...args) => {
      if (candidate === target && !blockedUnlink) {
        blockedUnlink = true;
        throw Object.assign(new Error('Simulated sharing denial during stale-lock removal'), { code: 'EPERM' });
      }
      return origUnlink.call(fs, candidate, ...args);
    });
    const rR = s.patch(fs, 'readFileSync', (candidate, ...args) => {
      const body = origRead.call(fs, candidate, ...args);
      if (candidate === target && blockedUnlink && !blockedVerification && String(body).includes(`"pid":${process.pid},`)) {
        blockedVerification = true;
        throw Object.assign(new Error('Simulated temporary verification read failure'), { code: 'EBUSY' });
      }
      return body;
    });
    const marker = `r25_recovery_after_busy_verification_${suffix ? 'reap' : 'main'}`;
    try {
      appendRoomLog(db2A, { roomId: r2.roomId, actor: 'codex', kind: 'note', message: marker });
    } finally { rU(); rR(); }
    assert.ok(blockedUnlink && blockedVerification);
    assert.equal(fs.existsSync(r2.legacyLock), false);
    assert.equal(fs.existsSync(`${r2.legacyLock}.reap`), false);
    assertFileOccurrences(r2.logPath, marker, 1);
  }

  // R24 P2-3: Re-binding room_dir to a fresh empty folder projects full history & claims cleanly
  const dirEmptyNew = s.mkProj('proj-r25-new-empty');
  const r3 = await openRoom(s, 'r25-p23.sqlite', 'r25-rebind-empty', 'proj-r25-old', { goal: 'carry full history' });
  appendRoomLog(r3.db, { roomId: r3.roomId, actor: 'codex', kind: 'decision', message: 'r25_hist_decision_1' });
  appendRoomLog(r3.db, { roomId: r3.roomId, actor: 'claude', kind: 'decision', message: 'r25_hist_decision_2' });
  claimRoomPath(r3.db, { roomId: r3.roomId, ownerAgent: 'codex', pathGlob: 'src/carried.mjs' });

  await createRoom(r3.db, { name: 'r25-rebind-empty', goal: 'carry full history', projectDir: dirEmptyNew, workspaceRoot: s.tmp.ws });
  const realNew = realpath(dirEmptyNew);
  const newLogPath = path.join(realNew, 'ROOM-LOG.md');
  getRoomStatus(r3.db, r3.roomId);
  assert.equal(fs.existsSync(newLogPath), true, 're-binding to empty dir must project ROOM-LOG.md immediately');
  const logAfterMove = readText(newLogPath);
  assert.ok(logAfterMove.includes('# Room Activity Log'));
  assertOccurrences(logAfterMove, ['Room initialized: carry full history', 'r25_hist_decision_1', 'r25_hist_decision_2']);
  assert.match(logAfterMove.split(/\r?\n/)[0], GEN_HEADER_RE);
  assert.ok(readText(path.join(realNew, 'CLAIMS.md')).includes('src/carried.mjs'));

  appendRoomLog(r3.db, { roomId: r3.roomId, actor: 'dsh', kind: 'decision', message: 'r25_hist_decision_3' });
  assertFileOccurrences(newLogPath, ['Room initialized: carry full history', 'r25_hist_decision_1', 'r25_hist_decision_2', 'r25_hist_decision_3']);
  assert.equal(countUnsyncedLogs(r3.db, r3.roomId), 0);
}));

test('v3.2 Codex Round 25/26 Adversarial Remediations (4 P2 Fixes)', () => withTestScope('r26-', async (s) => {
  const origOpen = fs.openSync;
  const origUnlink = fs.unlinkSync;
  const origRead = fs.readFileSync;

  // R25 P2-1: Stale legacy .lock reap uses .reap generation check -> 0 unlinks against successor
  const r1 = await openRoom(s, 'r26-p21.sqlite', 'r26-reap-successor', 'proj-r26-p21');
  const reapLock1 = `${r1.legacyLock}.reap`;
  const sleeper1 = spawnSleeper(s, 'setTimeout(() => process.exit(0), 220);');
  writeText(r1.legacyLock, JSON.stringify({ pid: 999999, token: 'dead-gen-r26' }));

  let swappedOnce = false;
  let unlinksAgainstLiveSuccessor = 0;
  const rOpen1 = s.patch(fs, 'openSync', (targetPath, flags, mode) => {
    const fd = origOpen.call(fs, targetPath, flags, mode);
    if (!swappedOnce && path.resolve(String(targetPath)) === path.resolve(reapLock1) && flags === 'wx') {
      swappedOnce = true;
      writeText(r1.legacyLock, JSON.stringify({ pid: sleeper1.pid, token: 'live-successor-r26' }));
    }
    return fd;
  });
  const rUnlink1 = s.patch(fs, 'unlinkSync', (targetPath, ...rest) => {
    if (path.resolve(String(targetPath)) === path.resolve(r1.legacyLock) && isProcessAlive(sleeper1.pid)) {
      try { if (origRead.call(fs, r1.legacyLock, 'utf8').includes('live-successor-r26')) unlinksAgainstLiveSuccessor += 1; } catch {}
    }
    return origUnlink.call(fs, targetPath, ...rest);
  });
  try {
    appendRoomLog(r1.db, { roomId: r1.roomId, actor: 'codex', kind: 'note', message: 'r26_p21_safe_reap' });
  } finally { rOpen1(); rUnlink1(); }
  await sleeper1.waitExit();
  assert.equal(swappedOnce, true);
  assert.equal(unlinksAgainstLiveSuccessor, 0, 'stale legacy reap must never unlink newly swapped live successor');
  assertFileOccurrences(r1.logPath, 'r26_p21_safe_reap', 1);
  assert.equal(countUnsyncedLogs(r1.db, r1.roomId), 0);

  // R25 P2-2: Single transient readFileSync EBUSY during releaseBarrierTokenFile must NOT strand PID
  const r2 = await openRoom(s, 'r26-p22.sqlite', 'r26-release-ebusy', 'proj-r26-p22');
  const injectedReadEbusy = await withFsErrorOnce(
    s, 'readFileSync', (targetPath) => path.resolve(String(targetPath)) === path.resolve(r2.legacyLock),
    Object.assign(new Error('EBUSY: simulated single transient read EBUSY on release'), { code: 'EBUSY' }),
    () => logRoom(r2.db, r2.roomId, 'r26_ebusy_rel_1'),
  );
  assert.equal(injectedReadEbusy, true);
  assert.equal(fs.existsSync(r2.legacyLock), false, 'retry after transient EBUSY must clean up .lock before releasing .lock.db');
  s.closeDb(r2.db);

  const tChildStart = Date.now();
  const res2Child = spawnRoomAppender({ dbPath: r2.dbPath, roomId: r2.roomId, actor: 'claude', message: 'r26_ebusy_rel_2', sync: true });
  assert.equal(res2Child.status, 0, `child append stderr: ${res2Child.stderr}`);
  assert.ok(Date.now() - tChildStart < 2500, 'next writer must finish without 8s stall after transient release EBUSY');
  assertFileOccurrences(r2.logPath, ['r26_ebusy_rel_1', 'r26_ebusy_rel_2']);

  // R25 P2-3: Pre-R26 DB with R24 crashed long-header file (gen >512B) heals cleanly on upgrade
  const r3 = await openRoom(s, 'r26-p23-old.sqlite', 'r26-upgrade-longgen', 'proj-r26-p23');
  const db3InstanceId = getDbInstanceId(r3.db);
  const r3Ts = '2026-11-29T17:00:00.000Z';
  const r3RowId = Number(r3.db.prepare(`
    INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init)
    VALUES (?, 'codex', 'note', 'r26_r24_longgen_crashed', ?, 0, 0)
  `).run(r3.roomId, r3Ts).lastInsertRowid);
  r3.db.prepare('UPDATE collab_rooms SET room_log_last_size = 22500, room_log_reconcile_needed = 0 WHERE room_id = ?').run(r3.roomId);
  r3.db.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").run();
  s.closeDb(r3.db);

  const longTitleR24 = `# ${'存量长标题偏移超过五一二字节测试'.repeat(25)}`;
  const foreignGrowth = Array.from({ length: 40 }, (_, i) => `- \`2026-11-29T17:01:00.000Z\` [claude] (note) fgrow_${i}_${'k'.repeat(900)}`).join('\n');
  writeText(r3.logPath, [
    longTitleR24,
    '<!-- room_log_gen:0123456789abcdef -->',
    `- \`${r3Ts}\` [codex] (note) r26_r24_longgen_crashed <!-- room_log_id:${db3InstanceId}:${r3RowId} -->`,
    foreignGrowth,
    '',
  ].join('\n'));
  assert.ok(Buffer.byteLength(longTitleR24, 'utf8') > 600);
  assert.ok(fs.statSync(r3.logPath).size > 35000);

  const db3Upgraded = s.openDb(r3.dbPath);
  assert.equal(Boolean(db3Upgraded.prepare("SELECT 1 FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").get()), true);
  getRoomStatus(db3Upgraded, r3.roomId);
  const log3After = readText(r3.logPath);
  assertOccurrences(log3After, 'r26_r24_longgen_crashed', 1);
  assert.match(log3After.split(/\r?\n/)[0], GEN_HEADER_RE);
  assert.equal(countUnsyncedLogs(db3Upgraded, r3.roomId), 0);

  // R25 P2-4: Pre-R26 already-moved DB projects missing history on upgrade + runtime missing-file self-heal
  const dir4MovedEmpty = s.mkProj('proj-r26-p24-moved-empty');
  const r4 = await openRoom(s, 'r26-p24.sqlite', 'r26-moved-unprojected', 'proj-r26-p24-old');
  appendRoomLog(r4.db, { roomId: r4.roomId, actor: 'codex', kind: 'decision', message: 'r26_old_decision_pre_upgrade' });
  const realMovedEmpty = realpath(dir4MovedEmpty);
  r4.db.prepare('UPDATE collab_rooms SET room_dir = ?, room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?').run(realMovedEmpty, r4.roomId);
  r4.db.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r26_room_log_reconcile'").run();
  s.closeDb(r4.db);

  const db4Up = s.openDb(r4.dbPath);
  await createRoom(db4Up, { name: 'r26-moved-unprojected', projectDir: realMovedEmpty, workspaceRoot: s.tmp.ws });
  getRoomStatus(db4Up, r4.roomId);
  appendRoomLog(db4Up, { roomId: r4.roomId, actor: 'claude', kind: 'decision', message: 'r26_new_decision_post_upgrade' });

  const movedLogPath = path.join(realMovedEmpty, 'ROOM-LOG.md');
  assertFileOccurrences(movedLogPath, ['Room initialized:', 'r26_old_decision_pre_upgrade', 'r26_new_decision_post_upgrade']);
  assert.equal(countUnsyncedLogs(db4Up, r4.roomId), 0);

  fs.unlinkSync(movedLogPath);
  appendRoomLog(db4Up, { roomId: r4.roomId, actor: 'dsh', kind: 'decision', message: 'r26_after_runtime_delete' });
  assertFileOccurrences(movedLogPath, ['Room initialized:', 'r26_old_decision_pre_upgrade', 'r26_new_decision_post_upgrade', 'r26_after_runtime_delete']);
}));

test('v3.2 Codex Round 26/27 Adversarial Remediations (3 P2 + 1 P3 Fixes)', () => withTestScope('r27-', async (s) => {
  const origOpen = fs.openSync;
  const origUnlink = fs.unlinkSync;
  const origRead = fs.readFileSync;

  // R26 P2-1a: Reaping stale .reap uses .reap.guard -> 0 unlinks against live .reap successor
  const r1a = await openRoom(s, 'r27-p21a.sqlite', 'r27-reap-guard-race', 'proj-r27-p21a');
  const reapLock1a = `${r1a.legacyLock}.reap`;
  const reapGuard1a = `${reapLock1a}.guard`;
  const sleeper1a = spawnSleeper(s, 'setTimeout(() => process.exit(0), 260);');
  writeText(r1a.legacyLock, JSON.stringify({ pid: 999999, token: 'dead-main-r27a' }));
  writeText(reapLock1a, JSON.stringify({ pid: 999998, token: 'dead-reap-r27a' }));

  let swappedReapOnce = false;
  let unlinksAgainstLiveReap = 0;
  const rOpen1a = s.patch(fs, 'openSync', (targetPath, flags, mode) => {
    const fd = origOpen.call(fs, targetPath, flags, mode);
    if (!swappedReapOnce && path.resolve(String(targetPath)) === path.resolve(reapGuard1a) && flags === 'wx') {
      swappedReapOnce = true;
      writeText(reapLock1a, JSON.stringify({ pid: sleeper1a.pid, token: 'live-reap-successor-r27' }));
    }
    return fd;
  });
  const rUnlink1a = s.patch(fs, 'unlinkSync', (targetPath, ...rest) => {
    if (path.resolve(String(targetPath)) === path.resolve(reapLock1a) && isProcessAlive(sleeper1a.pid)) {
      try { if (origRead.call(fs, reapLock1a, 'utf8').includes('live-reap-successor-r27')) unlinksAgainstLiveReap += 1; } catch {}
    }
    return origUnlink.call(fs, targetPath, ...rest);
  });
  try {
    appendRoomLog(r1a.db, { roomId: r1a.roomId, actor: 'codex', kind: 'note', message: 'r27_p21_reap_guard_safe' });
  } finally { rOpen1a(); rUnlink1a(); }
  await sleeper1a.waitExit();
  assert.equal(swappedReapOnce, true);
  assert.equal(unlinksAgainstLiveReap, 0, '.reap.guard must prevent unlinking swapped live .reap successor');
  assertFileOccurrences(r1a.logPath, 'r27_p21_reap_guard_safe', 1);
  assert.equal(countUnsyncedLogs(r1a.db, r1a.roomId), 0);

  // R26 P2-1b: Stale .reap.guard is taken over via open fd without unlinking path
  const r1b = await openRoom(s, 'r27-p21b.sqlite', 'r27-stale-guard-fd', 'proj-r27-p21b');
  const reapLock1b = `${r1b.legacyLock}.reap`;
  const reapGuard1b = `${reapLock1b}.guard`;
  writeText(r1b.legacyLock, JSON.stringify({ pid: 999997, token: 'dead-main-r27b' }));
  writeText(reapLock1b, JSON.stringify({ pid: 999996, token: 'dead-reap-r27b' }));
  writeText(reapGuard1b, JSON.stringify({ pid: 999995, token: 'dead-guard-r27b' }));

  let unlinksOfDeadGuard = 0;
  const rUnlink1b = s.patch(fs, 'unlinkSync', (targetPath, ...rest) => {
    if (path.resolve(String(targetPath)) === path.resolve(reapGuard1b)) {
      try { if (origRead.call(fs, reapGuard1b, 'utf8').includes('dead-guard-r27b')) unlinksOfDeadGuard += 1; } catch {}
    }
    return origUnlink.call(fs, targetPath, ...rest);
  });
  try {
    appendRoomLog(r1b.db, { roomId: r1b.roomId, actor: 'claude', kind: 'note', message: 'r27_p21_fd_guard_takeover' });
  } finally { rUnlink1b(); }
  assert.equal(unlinksOfDeadGuard, 0, 'stale .reap.guard takeover must use open fd without unlinking predecessor token');
  assertFileOccurrences(r1b.logPath, 'r27_p21_fd_guard_takeover', 1);
  assert.equal(countUnsyncedLogs(r1b.db, r1b.roomId), 0);

  // R26 P2-2: Sustained >2.6s readFileSync EBUSY on barrier release recovers via capped backoff
  const r2 = await openRoom(s, 'r27-p22.sqlite', 'r27-sustained-ebusy', 'proj-r27-p22');
  const ebusyUntil = Date.now() + 2700;
  let ebusyReadHits = 0;
  const rRead2 = s.patch(fs, 'readFileSync', (targetPath, ...rest) => {
    if (path.resolve(String(targetPath)) === path.resolve(r2.legacyLock) && Date.now() < ebusyUntil) {
      ebusyReadHits += 1;
      throw Object.assign(new Error('EBUSY: simulated 2.7s read block on release'), { code: 'EBUSY' });
    }
    return origRead.call(fs, targetPath, ...rest);
  });
  try {
    appendRoomLog(r2.db, { roomId: r2.roomId, actor: 'codex', kind: 'note', message: 'r27_sustained_ebusy_1' });
    assert.ok(ebusyReadHits >= 6, 'initial sync release retries must hit EBUSY');
    assert.equal(fs.existsSync(r2.legacyLock), true, 'lock file should still exist during sustained EBUSY');
    const waitUntil = ebusyUntil + 900;
    while (fs.existsSync(r2.legacyLock) && Date.now() < waitUntil) await sleepMs(40);
    assert.equal(fs.existsSync(r2.legacyLock), false, 'capped-backoff retry must clean up .lock after >2.6s EBUSY ends');
  } finally { rRead2(); }
  s.closeDb(r2.db);

  const tChild2Start = Date.now();
  const res2Child = spawnRoomAppender({ dbPath: r2.dbPath, roomId: r2.roomId, actor: 'claude', message: 'r27_sustained_ebusy_2', sync: true });
  assert.equal(res2Child.status, 0, `child append stderr: ${res2Child.stderr}`);
  assert.ok(Date.now() - tChild2Start < 2500, 'next writer must finish without 8s stall after >2.6s EBUSY recovery');
  assertFileOccurrences(r2.logPath, ['r27_sustained_ebusy_1', 'r27_sustained_ebusy_2']);

  // R26 P2-3: Multi-DB shared room preserves foreign active claims on upgrade & writes; owning DB self-heals
  const rY = await openRoom(s, 'r27-p23-dby.sqlite', 'r27-shared-claims', 'proj-r27-p23-shared');
  const dbXPath = s.dbPath('r27-p23-dbx.sqlite');
  const dbYInstanceId = getDbInstanceId(rY.db);
  const claimY = claimRoomPath(rY.db, { roomId: rY.roomId, pathGlob: 'src/db-y/*', ownerAgent: 'codex', ttlMinutes: 40, notes: 'held by DB Y' });
  assert.ok(readText(rY.claimsPath).includes('src/db-y/*'));
  stripClaimOrigins(rY.claimsPath);

  const dbX = s.openDb(dbXPath);
  const rX = await createRoom(dbX, { name: 'r27-shared-claims', projectDir: rY.proj, workspaceRoot: s.tmp.ws });
  appendRoomLog(dbX, { roomId: rX.room_id, actor: 'claude', kind: 'note', message: 'r27_dbx_log_only' });
  dbX.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
  s.closeDb(dbX);

  const dbXUp = s.openDb(dbXPath);
  assert.equal(getRoomRow(dbXUp, rX.room_id)?.claims_file_dirty, 0);
  getRoomStatus(dbXUp, rX.room_id);
  const claimsAfterDbXUpgrade = readText(rY.claimsPath);
  assert.ok(claimsAfterDbXUpgrade.includes('src/db-y/*'), 'log-only DB X upgrade must preserve DB Y active claim');
  assert.ok(claimsAfterDbXUpgrade.includes('| active |'));

  const claimX = claimRoomPath(dbXUp, { roomId: rX.room_id, pathGlob: 'src/db-x/*', ownerAgent: 'claude', ttlMinutes: 30 });
  const claimsWhileBothActive = readText(rY.claimsPath);
  assert.ok(claimsWhileBothActive.includes('src/db-y/*'));
  assert.ok(claimsWhileBothActive.includes('src/db-x/*'));

  releaseRoomClaim(dbXUp, { claimId: claimX.claim_id, ownerAgent: 'claude' });
  const claimsAfterDbXRelease = readText(rY.claimsPath);
  assert.ok(claimsAfterDbXRelease.includes('`src/db-y/*` | `codex`'), 'DB X releasing own claim must keep DB Y active claim');
  assert.ok(claimsAfterDbXRelease.includes('| active |'));
  assert.ok(claimsAfterDbXRelease.includes('`src/db-x/*`'));

  writeText(rY.claimsPath, claimsTable('r27-shared-claims', [
    '| `ROOM-LOG.md` | `collab-hub` | — | append-only | No active exclusive path claims |',
  ]));
  assert.equal(getRoomRow(rY.db, rY.roomId)?.claims_file_dirty, 0);
  getRoomStatus(rY.db, rY.roomId);
  const claimsHealedByY = readText(rY.claimsPath);
  assert.ok(claimsHealedByY.includes('`src/db-y/*` | `codex`'));
  assert.ok(claimsHealedByY.includes(`<!-- claim_origin:${dbYInstanceId}:${claimY.claim_id} -->`));

  // R26 P3-1: getRoomStatus & reconcileStaleClaimsInAllRooms restore deleted ROOM-LOG.md when all rows file_synced=1
  const r4 = await openRoom(s, 'r27-p31.sqlite', 'r27-missing-log-status', 'proj-r27-p31-missing', {
    goal: 'restore deleted ROOM-LOG without append',
  });
  appendRoomLog(r4.db, { roomId: r4.roomId, actor: 'codex', kind: 'decision', message: 'r27_p31_d1' });
  appendRoomLog(r4.db, { roomId: r4.roomId, actor: 'claude', kind: 'decision', message: 'r27_p31_d2' });
  assert.equal(countUnsyncedLogs(r4.db, r4.roomId), 0);
  assert.equal(getRoomRow(r4.db, r4.roomId)?.room_log_reconcile_needed, 0);

  fs.unlinkSync(r4.logPath);
  assert.equal(fs.existsSync(r4.logPath), false);

  getRoomStatus(r4.db, r4.roomId);
  assert.equal(fs.existsSync(r4.logPath), true, 'getRoomStatus must immediately restore missing ROOM-LOG.md');
  const restoredByStatus = readText(r4.logPath);
  assert.match(restoredByStatus.split(/\r?\n/)[0], GEN_HEADER_RE);
  assertOccurrences(restoredByStatus, ['Room initialized: restore deleted ROOM-LOG without append', 'r27_p31_d1', 'r27_p31_d2']);

  fs.unlinkSync(r4.logPath);
  reconcileStaleClaimsInAllRooms(r4.db);
  assert.equal(fs.existsSync(r4.logPath), true, 'reconcileStaleClaimsInAllRooms must immediately restore missing ROOM-LOG.md');
  assertFileOccurrences(r4.logPath, ['r27_p31_d1', 'r27_p31_d2']);
  assert.equal(countUnsyncedLogs(r4.db, r4.roomId), 0);
}));
