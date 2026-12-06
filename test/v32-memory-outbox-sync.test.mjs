/**
 * CollabHub v3.2.0 — Memory note export outbox, multi-connection/worker concurrency,
 * room scaffold outbox recovery, and topology-rev scaling tests (Rounds 37–39).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { getDbInstanceId, onDbTransactionSettled } from '../src/db.mjs';
import { listMemoryNotes, writeMemoryNote } from '../src/memory.mjs';
import { getRoomStatus, reconcileStaleClaimsInAllRooms } from '../src/workspace-room.mjs';
import {
  DB_MODULE_HREF, MEM_MODULE_HREF, ROOM_MODULE_HREF, assertExists, assertIncludesAll,
  canonKey, claimPath, countMeta, countRoomScans, countRows, createTrackedRoom, getRoomRow,
  latestEventPayload, logRoom, readText, realpath, runWithUnrelatedWriteLock, runWorkerUntilExit,
  seedClaimRooms, waitForFile, withFsErrorOnce, withTempTrigger, withTestScope, writeText,
} from './v32-helpers.mjs';

function injectSiblingOnRealpath(s, dbWatch, dbOther, targetDir, { roomId, name, claimId, pathGlob, notes, ts }) {
  const realTarget = realpath(targetDir);
  const origRp = fs.realpathSync;
  let injected = false;
  const restore = s.patch(fs, 'realpathSync', function injectBetween(p, opt) {
    const res = origRp.call(fs, p, opt);
    if (!injected && !dbWatch.isTransaction && canonKey(p) === canonKey(targetDir)) {
      injected = true;
      dbOther.exec('BEGIN IMMEDIATE;');
      dbOther.prepare(`
        INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at)
        VALUES (?, ?, ?, '', '["dsh"]', 1, ?, ?)
      `).run(roomId, name, realTarget, ts, ts);
      dbOther.prepare(`
        INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, '', ?, 'active', ?, ?, ?)
      `).run(claimId, roomId, pathGlob, 'dsh', '2027-01-01T00:00:00Z', notes, ts, ts);
      dbOther.exec('COMMIT;');
    }
    return res;
  });
  return { restore, wasInjected: () => injected, realTarget };
}

async function withPartialEnospc(s, matchPath, errMsg, fn) {
  const origWrite = fs.writeFileSync;
  let triggered = false;
  const restore = s.patch(fs, 'writeFileSync', (p, data, opts) => {
    const sPath = String(p || '');
    if (!triggered && matchPath(sPath)) {
      triggered = true;
      origWrite.call(fs, p, '# Par', 'utf8');
      throw Object.assign(new Error(errMsg), { code: 'ENOSPC' });
    }
    return origWrite.call(fs, p, data, opts);
  });
  try { await fn(); } finally { restore(); }
  return triggered;
}

test('v3.2 Codex Round 37/38 Adversarial Remediations (5 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r38-', async (s) => {
  const db = s.openDb(s.tmp.dbPath);

  // 1. R37 P2-1: Cross-connection writeMemoryNote Markdown export serialization + parity
  const dbB = s.openDb(s.tmp.dbPath);
  const memDir38 = path.join(s.tmp.root, 'r38-mem');
  let unsubEarly = null;
  unsubEarly = onDbTransactionSettled(db, () => {
    if (unsubEarly) { try { unsubEarly(); } catch {} unsubEarly = null; }
    writeMemoryNote(dbB, {
      project: 'r38-p21', slug: 'shared-note', title: 'Second Title', tags: ['v2'],
      author: 'claude', content: 'second revision', memoryDir: memDir38,
    });
  });
  db.exec('BEGIN IMMEDIATE;');
  writeMemoryNote(db, {
    project: 'r38-p21', slug: 'shared-note', title: 'First Title', tags: ['v1'],
    author: 'codex', content: 'first revision', memoryDir: memDir38,
  });
  db.exec('COMMIT;');
  const finalMd38 = readText(path.join(memDir38, 'r38-p21', 'shared-note.md'));
  assert.equal(db.prepare("SELECT content FROM memory_notes WHERE project = 'r38-p21' AND slug = 'shared-note'").get().content, 'second revision');
  assertIncludesAll(finalMd38, ['second revision', 'Second Title']);
  assert.equal(finalMd38.includes('first revision'), false, 'stale export from Conn A must not overwrite second revision');

  const workerDone = runWorkerUntilExit(s, `
    import { workerData } from 'node:worker_threads';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { writeMemoryNote } from ${JSON.stringify(MEM_MODULE_HREF)};
    const wdb = openHubDb(workerData.dbPath);
    try {
      for (let i = 0; i < 8; i += 1) {
        writeMemoryNote(wdb, {
          project: 'r38-race', slug: 'concurrent-note', title: 'Worker Rev ' + i,
          author: 'codex', content: 'worker-rev-' + i, memoryDir: workerData.memDir,
        });
      }
    } finally { wdb.close(); }
  `, { dbPath: s.tmp.dbPath, memDir: memDir38 });
  for (let i = 0; i < 8; i += 1) {
    writeMemoryNote(db, {
      project: 'r38-race', slug: 'concurrent-note', title: `Main Rev ${i}`,
      author: 'claude', content: `main-rev-${i}`, memoryDir: memDir38,
    });
  }
  await workerDone;
  const raceRow = db.prepare("SELECT title, content FROM memory_notes WHERE project = 'r38-race' AND slug = 'concurrent-note'").get();
  const raceMd = readText(path.join(memDir38, 'r38-race', 'concurrent-note.md'));
  assert.ok(raceMd.includes(raceRow.content), `exported Markdown (${raceMd}) must match final SQLite content (${raceRow.content})`);
  assert.ok(raceMd.includes(JSON.stringify(raceRow.title)));
  s.closeDb(dbB);

  // 2. R37 P2-2: 7-byte short unterminated own tag at EOF on move keeps log_pending=true until completed
  const [p22PriorDir, p22NewDir] = [s.mkProj('r38-p22-prior'), s.mkProj('r38-p22-new')];
  const r22 = await createTrackedRoom(s, db, { name: 'r38-p22-src', projectDir: p22PriorDir, goal: 'R37 P2-2 partial tail pending retain' });
  const l22First = logRoom(db, r22.room_id, 'complete first line');
  const l22Second = logRoom(db, r22.room_id, 'truncated second line', { actor: 'claude', kind: 'handoff' });
  const p22LogPath = path.join(realpath(p22PriorDir), 'ROOM-LOG.md');
  const fullLogText22 = readText(p22LogPath);
  const myDbId22 = getDbInstanceId(db);
  const secondTagLine = fullLogText22.split(/\r?\n/).find((l) => l.includes(`<!-- room_log_id:${myDbId22}:${l22Second.id} -->`));
  assert.ok(secondTagLine);
  const linesWithoutLast = fullLogText22.replace(/\r?\n$/, '').split(/\r?\n/).slice(0, -1);
  const cutPoint = secondTagLine.length - 7;
  const [partialPrefix7, missingSuffix7] = [secondTagLine.slice(0, cutPoint), secondTagLine.slice(cutPoint)];
  writeText(p22LogPath, `${linesWithoutLast.join('\n')}\n${partialPrefix7}`);

  await createTrackedRoom(s, db, { name: 'r38-p22-src', projectDir: p22NewDir, goal: 'Moved cleanly' });
  const pending22 = db.prepare('SELECT value FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${r22.room_id}:%`);
  assert.ok(pending22, 'pending orphan cleanup must NOT be deleted while unterminated trailing bytes remain');
  assert.equal(JSON.parse(pending22.value).log_pending, true);
  const afterMovePriorBuf = fs.readFileSync(p22LogPath);
  assert.ok(afterMovePriorBuf.toString('utf8').includes(`room_log_archived:${myDbId22}:${l22First.id}`));
  assert.equal(afterMovePriorBuf.subarray(afterMovePriorBuf.length - Buffer.byteLength(partialPrefix7, 'utf8')).toString('utf8'), partialPrefix7);
  assert.notEqual(afterMovePriorBuf[afterMovePriorBuf.length - 1], 0x0a);

  fs.appendFileSync(p22LogPath, `${missingSuffix7}\n`, 'utf8');
  reconcileStaleClaimsInAllRooms(db);
  assert.equal(countMeta(db, `room_orphan_cleanup:${r22.room_id}:%`, { like: true }), 0);
  const finishedPriorText = readText(p22LogPath);
  assert.ok(finishedPriorText.includes(`room_log_archived:${myDbId22}:${l22Second.id}`));
  assert.equal(finishedPriorText.includes(`room_log_id:${myDbId22}:${l22Second.id}`), false);

  // 3. R37 P2-3: Standalone createCollabRoom commits collab_rooms/room_log/registerAgent/memory_notes/events atomically
  const p23Dir = path.join(s.tmp.ws, 'r38-p23-stand');
  await withTempTrigger(db, 'tmp_abort_standalone_mem', "BEFORE INSERT ON memory_notes WHEN NEW.project = 'r38-p23-stand' BEGIN SELECT RAISE(ABORT, 'inject standalone memory fail'); END;", async () => {
    await assert.rejects(
      () => createTrackedRoom(s, db, { name: 'r38-p23-stand', goal: 'Standalone atomic abort', agents: ['codex'], writeAgentPointers: true }),
      /inject standalone memory fail/,
    );
  });
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r38-p23-stand'"), 0);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r38-p23-stand'"), 0);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r38-p23-stand'"), 0);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM events WHERE event_type = 'room.created' AND payload_json LIKE '%r38-p23-stand%'"), 0);
  assert.equal(countMeta(db, 'room_%:room_r38-p23-stand%', { like: true }), 0);
  assert.equal(fs.existsSync(p23Dir), false);

  // 4. R37 P2-4: Outer TX rollback never rmdirSyncs an empty dir created by another caller mid-TX
  const p24ExtDir = path.join(s.tmp.ws, 'r38-p24-ext');
  assert.equal(fs.existsSync(p24ExtDir), false);
  db.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db, { name: 'r38-p24-ext', goal: 'External dir safety on rollback', agents: ['codex'] });
  assert.equal(fs.existsSync(p24ExtDir), false);
  fs.mkdirSync(p24ExtDir);
  db.exec('ROLLBACK;');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r38-p24-ext'"), 0);
  assert.equal(fs.existsSync(p24ExtDir), true, 'rollback must NEVER delete an empty directory created externally');

  // 5. R37 P2-5: Durable room_pending_scaffold outbox recovers across DB reopen after transient EBUSY
  const p25StatusDir = path.join(s.tmp.ws, 'r38-p25-status');
  const p25RecDir = path.join(s.tmp.ws, 'r38-p25-reconcile');
  db.exec('BEGIN IMMEDIATE;');
  const r25A = await createTrackedRoom(s, db, { name: 'r38-p25-status', goal: 'Recover via getRoomStatus', agents: ['codex'] });
  const r25B = await createTrackedRoom(s, db, { name: 'r38-p25-reconcile', goal: 'Recover via reconcileStaleClaimsInAllRooms', agents: ['claude'] });
  const origMkdir = fs.mkdirSync;
  const rMk = s.patch(fs, 'mkdirSync', (p, opts) => {
    const low = canonKey(p);
    if (low === canonKey(p25StatusDir) || low === canonKey(p25RecDir)) {
      throw Object.assign(new Error('EBUSY: simulated transient lock'), { code: 'EBUSY' });
    }
    return origMkdir.call(fs, p, opts);
  });
  try { db.exec('COMMIT;'); } finally { rMk(); }
  assert.equal(fs.existsSync(p25StatusDir), false);
  assert.equal(fs.existsSync(p25RecDir), false);
  assert.equal(countMeta(db, 'room_pending_scaffold:room_r38-p25-%', { like: true }), 2);
  s.closeDb(db);

  const dbReopen = s.openDb(s.tmp.dbPath);
  getRoomStatus(dbReopen, r25A.room_id);
  assert.ok(readText(path.join(p25StatusDir, 'COLLAB-ROOM.md')).includes('Recover via getRoomStatus'));
  assertExists(p25StatusDir, ['CLAIMS.md', 'ROOM-LOG.md', 'inbox']);
  assert.equal(countMeta(dbReopen, `room_pending_scaffold:${r25A.room_id}`), 0);
  assert.equal(countMeta(dbReopen, `room_pending_scaffold:${r25B.room_id}`), 1);

  reconcileStaleClaimsInAllRooms(dbReopen);
  assert.ok(readText(path.join(p25RecDir, 'COLLAB-ROOM.md')).includes('Recover via reconcileStaleClaimsInAllRooms'));
  assertExists(p25RecDir, ['CLAIMS.md', 'ROOM-LOG.md']);
  assert.equal(countMeta(dbReopen, 'room_pending_scaffold:room_r38-p25-%', { like: true }), 0);

  // 6. R37 P3-1: 80 dirty active-claim dirs reuse shared sameDirIndex (O(1) scans) & refresh via PRAGMA data_version
  const { roomIds: dirtyRoomIds80, placeholders: ph80 } = await seedClaimRooms(s, dbReopen, {
    count: 80, namePrefix: 'r38-d', pathPrefix: 'd', goalPrefix: 'Dirty batch room', markDirty: true,
  });
  const scans38 = countRoomScans(s, dbReopen, () => reconcileStaleClaimsInAllRooms(dbReopen));
  assert.ok(scans38.fullRoomScans <= 2, `expected <=2 full collab_rooms scans for 80 dirty dirs, got ${scans38.fullRoomScans}`);
  assert.ok(scans38.canonRangeScans <= 2, `expected <=2 canon_dir range scans for 80 dirty dirs, got ${scans38.canonRangeScans}`);
  assert.equal(countRows(dbReopen, `SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN (${ph80}) AND claims_file_dirty = 1`, ...dirtyRoomIds80), 0);

  const [dvDirA, dvDirB] = [s.mkProj('r38-dv-a'), s.mkProj('r38-dv-b')];
  const dvA = await createTrackedRoom(s, dbReopen, { name: 'r38-dv-a', projectDir: dvDirA });
  const dvB = await createTrackedRoom(s, dbReopen, { name: 'r38-dv-b', projectDir: dvDirB });
  claimPath(dbReopen, dvA.room_id, 'src/dva.mjs');
  claimPath(dbReopen, dvB.room_id, 'src/dvb.mjs', 'claude');
  dbReopen.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(dvA.room_id, dvB.room_id);

  const dbConn2 = s.openDb(s.tmp.dbPath);
  s.trackMem('r38-dv-sib');
  const inj38 = injectSiblingOnRealpath(s, dbReopen, dbConn2, dvDirB, {
    roomId: 'room_r38-dv-sib', name: 'r38-dv-sib', claimId: 'clm_dv_sib',
    pathGlob: 'src/dv-sib.mjs', notes: 'mid-sweep sib', ts: '2026-11-30T02:00:00.000Z',
  });
  try { reconcileStaleClaimsInAllRooms(dbReopen); } finally { inj38.restore(); }
  assert.equal(inj38.wasInjected(), true);
  assertIncludesAll(readText(path.join(inj38.realTarget, 'CLAIMS.md')), ['src/dvb.mjs', 'src/dv-sib.mjs']);
  assert.equal(getRoomRow(dbReopen, 'room_r38-dv-sib').claims_file_dirty, 0);
}));

test('v3.2 Codex Round 38/39 Adversarial Remediations (3 P2 + 3 P3 Fixes)', () => withTestScope('collabhub-r39-', async (s) => {
  // 1. R38 P2-1: Unrelated write-lock contention between commit & export recovers on reopen AND listMemoryNotes
  const db = s.openDb(s.tmp.dbPath);
  const dbLock = s.openDb(s.tmp.dbPath);
  const memDir39 = path.join(s.tmp.root, 'memory-r39');
  writeMemoryNote(db, { project: 'r39-p21', slug: 'lock-note', title: 'Old Title', author: 'codex', content: 'old-version', memoryDir: memDir39 });
  const lockNotePath = path.join(memDir39, 'r39-p21', 'lock-note.md');
  assert.ok(readText(lockNotePath).includes('old-version'));

  db.exec('PRAGMA busy_timeout = 40;');
  const acquired = runWithUnrelatedWriteLock(db, dbLock, 'test.unrelated_lock', () => {
    writeMemoryNote(db, { project: 'r39-p21', slug: 'lock-note', title: 'Latest Title', author: 'claude', content: 'latest-version', memoryDir: memDir39 });
  });
  assert.equal(acquired, true);
  assert.equal(db.prepare("SELECT content FROM memory_notes WHERE project = 'r39-p21' AND slug = 'lock-note'").get().content, 'latest-version');
  assert.ok(readText(lockNotePath).includes('old-version'), 'disk .md stays at old-version while export hit SQLITE_BUSY');
  assert.equal(readText(lockNotePath).includes('latest-version'), false);
  assert.equal(countMeta(db, 'memory_note_pending_export:%', { like: true }) >= 1, true, 'pending memory export marker must persist in hub_meta across SQLITE_BUSY');
  dbLock.exec('COMMIT;');
  s.closeDb(dbLock);
  s.closeDb(db);

  const dbReopened = s.openDb(s.tmp.dbPath);
  assertIncludesAll(readText(lockNotePath), ['latest-version', 'Latest Title']);
  assert.equal(countMeta(dbReopened, 'memory_note_pending_export:%', { like: true }), 0);

  writeMemoryNote(dbReopened, { project: 'r39-p21', slug: 'read-heal-note', title: 'Read Heal v1', author: 'codex', content: 'read-v1', memoryDir: memDir39 });
  const readHealPath = path.join(memDir39, 'r39-p21', 'read-heal-note.md');
  const dbLock2 = s.openDb(s.tmp.dbPath);
  dbReopened.exec('PRAGMA busy_timeout = 40;');
  runWithUnrelatedWriteLock(dbReopened, dbLock2, 'test.unrelated_lock_2', () => {
    writeMemoryNote(dbReopened, { project: 'r39-p21', slug: 'read-heal-note', title: 'Read Heal v2', author: 'agy', content: 'read-v2', memoryDir: memDir39 });
  });
  assert.ok(readText(readHealPath).includes('read-v1'));
  dbLock2.exec('COMMIT;');
  s.closeDb(dbLock2);
  dbReopened.exec('PRAGMA busy_timeout = 8000;');
  assert.equal(listMemoryNotes(dbReopened, { project: 'r39-p21' }).length, 2);
  assert.ok(readText(readHealPath).includes('read-v2'), 'listMemoryNotes must heal pending export without requiring DB reopen');
  assert.equal(countMeta(dbReopened, 'memory_note_pending_export:%', { like: true }), 0);

  // 2. R38 P2-2: ENOSPC partial write on COLLAB-ROOM.md / CLAIMS.md never leaves '# Par'; pre-existing charter preserved
  const p22EnospcDir = s.mkProj('r39-p22-enospc');
  const injectedEnospcCharter = await withPartialEnospc(
    s, (p) => p.startsWith(p22EnospcDir) && p.includes('COLLAB-ROOM.md'), 'ENOSPC: no space left on device',
    () => assert.rejects(
      () => createTrackedRoom(s, dbReopened, { name: 'r39-p22-enospc', projectDir: p22EnospcDir, goal: 'Full recovery goal after ENOSPC', writeAgentPointers: true }),
      /ENOSPC/,
    ),
  );
  assert.equal(injectedEnospcCharter, true);
  assert.equal(fs.existsSync(path.join(p22EnospcDir, 'COLLAB-ROOM.md')), false, 'truncated # Par must never remain published at COLLAB-ROOM.md');
  assert.equal(fs.readdirSync(p22EnospcDir).some((n) => n.includes('.tmp.')), false, 'temporary file from failed writeFileExclusiveAtomic must be cleaned up');
  assert.equal(countMeta(dbReopened, 'room_pending_scaffold:room_r39-p22-enospc'), 1);

  assert.equal(getRoomStatus(dbReopened, 'r39-p22-enospc').room_id, 'room_r39-p22-enospc');
  assert.ok(readText(path.join(p22EnospcDir, 'COLLAB-ROOM.md')).includes('Full recovery goal after ENOSPC'));
  assertExists(p22EnospcDir, ['AGENTS.md', 'CLAUDE.md', 'CLAIMS.md', 'ROOM-LOG.md']);
  assert.equal(countMeta(dbReopened, 'room_pending_scaffold:room_r39-p22-enospc'), 0);

  const p22CustomDir = s.mkProj('r39-p22-custom');
  const customCharterBody = '# My Custom Charter\nDo not overwrite user prose.\n';
  writeText(path.join(p22CustomDir, 'COLLAB-ROOM.md'), customCharterBody);
  await createTrackedRoom(s, dbReopened, { name: 'r39-p22-custom', projectDir: p22CustomDir, goal: 'Should not clobber existing charter' });
  assert.equal(readText(path.join(p22CustomDir, 'COLLAB-ROOM.md')), customCharterBody);

  const p22ClaimsDir = s.mkProj('r39-p22-claims');
  const injectedClaimsCrash = await withPartialEnospc(
    s, (p) => p.startsWith(p22ClaimsDir) && p.endsWith('CLAIMS.md'), 'ENOSPC claims',
    () => assert.rejects(
      () => createTrackedRoom(s, dbReopened, { name: 'r39-p22-claims', projectDir: p22ClaimsDir, goal: 'Claims crash recovery room' }),
      /ENOSPC claims/,
    ),
  );
  assert.equal(injectedClaimsCrash, true);
  writeText(path.join(p22ClaimsDir, 'CLAIMS.md'), '# Par');
  getRoomStatus(dbReopened, 'r39-p22-claims');
  const healedClaimsText = readText(path.join(p22ClaimsDir, 'CLAIMS.md'));
  assert.ok(healedClaimsText.includes('|---|---|---|---|---|'), 'truncated CLAIMS.md must heal to full table');
  assert.equal(healedClaimsText.includes('# Par'), false);
  assert.equal(countMeta(dbReopened, 'room_pending_scaffold:room_r39-p22-claims'), 0);

  // 3. R38 P2-3: Paused flushPendingRoomScaffolds vs concurrent createCollabRoom move never recreates oldDir
  const p23OldDir = path.join(s.tmp.ws, 'r39-p23-race');
  const p23NewDir = s.mkProj('r39-p23-new');
  await withFsErrorOnce(
    s, 'mkdirSync', (p) => path.resolve(String(p)) === path.resolve(p23OldDir),
    Object.assign(new Error('EBUSY simulated crash'), { code: 'EBUSY' }),
    () => assert.rejects(
      () => createTrackedRoom(s, dbReopened, { name: 'r39-p23-race', goal: 'Initial oldDir goal', writeAgentPointers: true }),
      /EBUSY simulated crash/,
    ),
  );
  assert.equal(fs.existsSync(p23OldDir), false);
  assert.equal(countMeta(dbReopened, 'room_pending_scaffold:room_r39-p23-race'), 1);

  const p23PausedFlag = path.join(s.tmp.root, 'p23-paused.flag');
  const p23MovedFlag = path.join(s.tmp.root, 'p23-moved.flag');
  const p23WorkerDone = runWorkerUntilExit(s, `
    import fs from 'node:fs';
    import { workerData } from 'node:worker_threads';
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { getRoomStatus } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const wdb = openHubDb(workerData.dbPath);
    const origPrep = wdb.__origPrepare;
    let pausedOnce = false;
    wdb.__origPrepare = function wrapPendingRead(sql) {
      const stmt = origPrep.call(this, sql);
      if (!pausedOnce && typeof sql === 'string' && sql.includes('SELECT key, value FROM hub_meta WHERE key = ?')) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          const res = origAll(...args);
          if (!pausedOnce && String(args[0] || '') === 'room_pending_scaffold:room_r39-p23-race') {
            pausedOnce = true;
            fs.writeFileSync(workerData.pausedFlag, '1', 'utf8');
            const deadline = Date.now() + 8000;
            while (!fs.existsSync(workerData.movedFlag) && Date.now() < deadline) sleepSync(15);
          }
          return res;
        };
      }
      return stmt;
    };
    try { getRoomStatus(wdb, 'r39-p23-race'); }
    finally { wdb.__origPrepare = origPrep; wdb.close(); }
  `, { dbPath: s.tmp.dbPath, pausedFlag: p23PausedFlag, movedFlag: p23MovedFlag });

  assert.equal(await waitForFile(p23PausedFlag), true);
  await createTrackedRoom(s, dbReopened, { name: 'r39-p23-race', projectDir: p23NewDir, goal: 'Migrated safely to newDir', writeAgentPointers: true });
  writeText(p23MovedFlag, '1');
  await p23WorkerDone;

  assert.equal(fs.existsSync(p23OldDir), false, 'paused scaffold worker must NEVER recreate superseded oldDir');
  assert.equal(realpath(getRoomRow(dbReopened, 'room_r39-p23-race').room_dir), realpath(p23NewDir));
  assert.ok(readText(path.join(p23NewDir, 'COLLAB-ROOM.md')).includes('Migrated safely to newDir'));
  assertExists(p23NewDir, ['CLAIMS.md', 'ROOM-LOG.md']);

  // 4. R38 P3-1: 80 dirty dirs + 80 concurrent heartbeats from dbHb stay <= 2 full scans AND detect real room insert
  const { roomIds: dirty80Ids, placeholders: ph39 } = await seedClaimRooms(s, dbReopened, {
    count: 80, namePrefix: 'r39-d', pathPrefix: 'r39', goalPrefix: 'R39 Dirty dir', markDirty: true,
  });

  const dbHb = s.openDb(s.tmp.dbPath);
  let heartbeatsFired = 0;
  const origExecHb = dbReopened.__origExec;
  const rExec39 = s.patch(dbReopened, '__origExec', function fireHb(sql) {
    if (String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE;' && heartbeatsFired < 80) {
      heartbeatsFired += 1;
      const nowHb = new Date().toISOString();
      dbHb.prepare(`
        INSERT INTO member_status (member, channel, state, detail, checked_at)
        VALUES ('codex', 'desktop-native', 'online', ?, ?)
        ON CONFLICT(member) DO UPDATE SET detail = excluded.detail, checked_at = excluded.checked_at
      `).run(`hb-${heartbeatsFired}`, nowHb);
      dbHb.prepare('INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES (NULL, ?, ?, ?, ?)').run(
        'member.heartbeat', 'codex', JSON.stringify({ n: heartbeatsFired }), nowHb,
      );
    }
    return origExecHb.call(this, sql);
  });
  let scans39;
  try { scans39 = countRoomScans(s, dbReopened, () => reconcileStaleClaimsInAllRooms(dbReopened)); } finally { rExec39(); }
  assert.equal(heartbeatsFired, 80);
  assert.ok(scans39.fullRoomScans <= 2, `expected <=2 full collab_rooms scans even with ${heartbeatsFired} concurrent heartbeats, got ${scans39.fullRoomScans}`);
  assert.ok(scans39.canonRangeScans <= 2, `expected <=2 canon_dir range scans with concurrent heartbeats, got ${scans39.canonRangeScans}`);
  assert.equal(countRows(dbReopened, `SELECT COUNT(*) AS n FROM collab_rooms WHERE room_id IN (${ph39}) AND claims_file_dirty = 1`, ...dirty80Ids), 0);

  const [dvDirA39, dvDirB39] = [s.mkProj('r39-dv-a'), s.mkProj('r39-dv-b')];
  const dvA39 = await createTrackedRoom(s, dbReopened, { name: 'r39-dv-a', projectDir: dvDirA39 });
  const dvB39 = await createTrackedRoom(s, dbReopened, { name: 'r39-dv-b', projectDir: dvDirB39 });
  claimPath(dbReopened, dvA39.room_id, 'src/dva39.mjs');
  claimPath(dbReopened, dvB39.room_id, 'src/dvb39.mjs', 'claude');
  dbReopened.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(dvA39.room_id, dvB39.room_id);

  s.trackMem('r39-dv-sib');
  const inj39 = injectSiblingOnRealpath(s, dbReopened, dbHb, dvDirB39, {
    roomId: 'room_r39-dv-sib', name: 'r39-dv-sib', claimId: 'clm_dv39_sib',
    pathGlob: 'src/dv39-sib.mjs', notes: 'topo trigger sib', ts: '2026-11-30T03:00:00.000Z',
  });
  try { reconcileStaleClaimsInAllRooms(dbReopened); } finally { inj39.restore(); }
  assert.equal(inj39.wasInjected(), true);
  assert.ok(readText(path.join(inj39.realTarget, 'CLAIMS.md')).includes('src/dv39-sib.mjs'), 'room_dir_topology_rev trigger must invalidate index on real collab_rooms insert');

  // 5. R38 P3-2: Ordinary human unterminated EOF note in old ROOM-LOG.md retires log_pending immediately
  for (const [name, msg, actor, tail, checkArchive] of [
    ['r39-p32', 'before human closing note', 'codex', '> Human closing note', true],
    ['r39-p32-bullet', 'before plain bullet', 'claude', '- plain human bullet', false],
  ]) {
    const priorDir = s.mkProj(`${name}-prior`);
    const newDir = s.mkProj(`${name}-new`);
    const rm = await createTrackedRoom(s, dbReopened, { name, projectDir: priorDir });
    logRoom(dbReopened, rm.room_id, msg, { actor });
    const logP = path.join(realpath(priorDir), 'ROOM-LOG.md');
    fs.appendFileSync(logP, tail, 'utf8');
    await createTrackedRoom(s, dbReopened, { name, projectDir: newDir });
    const afterText = readText(logP);
    if (checkArchive) assert.ok(afterText.includes('<!-- room_log_archived:'), 'tagged lines before human note must be archived');
    assert.ok(afterText.endsWith(tail), 'unterminated human note must be preserved verbatim at EOF');
    assert.equal(countMeta(dbReopened, `room_orphan_cleanup:room_${name}%`, { like: true }), 0);
  }

  const [p32PartPrior, p32PartNew] = [s.mkProj('r39-p32-part-prior'), s.mkProj('r39-p32-part-new')];
  const r32Part = await createTrackedRoom(s, dbReopened, { name: 'r39-p32-partial', projectDir: p32PartPrior });
  const r32PartRow = logRoom(dbReopened, r32Part.room_id, 'partial managed prefix row');
  const p32PartLogPath = path.join(realpath(p32PartPrior), 'ROOM-LOG.md');
  const p32PartLines = readText(p32PartLogPath).replace(/\r?\n$/, '').split(/\r?\n/);
  writeText(p32PartLogPath, `${p32PartLines.slice(0, -1).join('\n')}\n- \`${r32PartRow.created_at}\` [codex]`);
  await createTrackedRoom(s, dbReopened, { name: 'r39-p32-partial', projectDir: p32PartNew });
  assert.equal(countMeta(dbReopened, 'room_orphan_cleanup:room_r39-p32-partial%', { like: true }), 1);

  // 6. R38 P3-3: immutable room.created + room.scaffolded git_initialized: true + listener-flushed return parity
  const p33GitDir = s.mkProj('r39-p33-git');
  const res33Git = await createTrackedRoom(s, dbReopened, {
    name: 'r39-p33-git', projectDir: p33GitDir, goal: 'Git audit parity', createGitRepo: true, writeAgentPointers: true,
  });
  assert.equal(res33Git.git_initialized, true);
  assert.equal(fs.existsSync(path.join(p33GitDir, '.git')), true);
  for (const f of ['COLLAB-ROOM.md', 'CLAIMS.md', 'ROOM-LOG.md']) assert.ok(res33Git.files_written.includes(f));
  assert.equal(latestEventPayload(dbReopened, 'room.created', res33Git.room_id)?.scaffold_status, 'pending');
  assert.equal(latestEventPayload(dbReopened, 'room.scaffolded', res33Git.room_id)?.git_initialized, true, 'events room.scaffolded must record git_initialized: true');

  const p33HookDir = s.mkProj('r39-p33-hook');
  let listenerFlushed = false;
  const offBus = s.onBus((ev) => {
    if (ev?.type === 'room.created' && ev?.payload?.room_name === 'r39-p33-hook') {
      listenerFlushed = true;
      getRoomStatus(dbReopened, ev.payload.room_id);
    }
  });
  const res33Hook = await createTrackedRoom(s, dbReopened, {
    name: 'r39-p33-hook', projectDir: p33HookDir, goal: 'Listener early flush return parity', createGitRepo: true, writeAgentPointers: true,
  });
  offBus();
  assert.equal(listenerFlushed, true);
  assert.equal(res33Hook.git_initialized, true, 'createCollabRoom must still return git_initialized: true when listener flushed scaffold');
  for (const f of ['COLLAB-ROOM.md', 'AGENTS.md', 'CLAUDE.md', 'CLAIMS.md', 'ROOM-LOG.md']) assert.ok(res33Hook.files_written.includes(f));
  assert.equal(latestEventPayload(dbReopened, 'room.scaffolded', res33Hook.room_id)?.git_initialized, true);
}));
