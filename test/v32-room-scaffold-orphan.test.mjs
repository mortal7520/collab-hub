/**
 * CollabHub v3.2.0 — Room scaffold transactions, savepoints, orphan-dir cleanup,
 * atomic multi-sibling handoff, and claims field-drift tests (Rounds 35–37).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { MEMORY_DIR } from '../src/config.mjs';
import { getDbInstanceId } from '../src/db.mjs';
import { writeMemoryNote } from '../src/memory.mjs';
import { getRoomStatus, reconcileStaleClaimsInAllRooms } from '../src/workspace-room.mjs';
import {
  assertExists, assertFileOccurrences, assertIncludesAll, canonKey, claimPath, claimsTable,
  collectUnrelatedRealpathHits, countMeta, countOccurrences, countRoomScans, countRows,
  createTrackedRoom, getMeta, getRoomRow, logRoom, readText, realpath, seedClaimRooms,
  seedRoomLogs, setMeta, withFsErrorOnce, withTempTrigger, withTestScope, writeText,
} from './v32-helpers.mjs';

test('v3.2 Codex Round 35/36 Adversarial Remediations (6 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-v32-r36-', async (s) => {
  const origRename = fs.renameSync;

  // 1. R35 P2-1: Shared-dir B-only missing CLAIMS.md & B-expired queried via A
  const dir1 = s.mkProj('proj-r36-p21');
  const db1 = s.openDb(s.dbPath('r36-p21.sqlite'));
  const r1A = await createTrackedRoom(s, db1, { name: 'r36-p21-a', projectDir: dir1 });
  const r1B = await createTrackedRoom(s, db1, { name: 'r36-p21-b', projectDir: dir1 });
  const claimsPath1 = path.join(realpath(dir1), 'CLAIMS.md');

  const claim1B = claimPath(db1, r1B.room_id, 'src/b-only.mjs', 'claude');
  assert.ok(readText(claimsPath1).includes('src/b-only.mjs'));

  fs.unlinkSync(claimsPath1);
  assert.equal(fs.existsSync(claimsPath1), false);
  getRoomStatus(db1, r1A.room_id);
  assert.equal(fs.existsSync(claimsPath1), true, 'getRoomStatus(A) must recreate deleted shared CLAIMS.md even when only sibling B holds claims');
  assert.ok(readText(claimsPath1).includes('src/b-only.mjs'));

  claimPath(db1, r1A.room_id, 'src/a-live.mjs');
  db1.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run('2020-01-01T00:00:00.000Z', claim1B.claim_id);
  getRoomStatus(db1, r1A.room_id);
  const claimsAfterExp1 = readText(claimsPath1);
  assert.match(claimsAfterExp1, /`src\/a-live\.mjs` \| `codex` \| [^|]+ \| active \|/);
  assert.equal(/`src\/b-only\.mjs` \| `claude` \| [^|]+ \| active \|/.test(claimsAfterExp1), false, 'expired sibling claim must no longer render active when querying A');
  assert.match(claimsAfterExp1, /`src\/b-only\.mjs` \| `claude` \| [^|]+ \| expired \|/);

  // 2. R35 P2-2: Sole-room rebind with transient EBUSY recovers durably across DB reopen & retry
  const [dir2a, dir2b, dir2c, dir2d] = ['a', 'b', 'c', 'd'].map((k) => s.mkProj(`proj-r36-p22-${k}`));
  const db2Path = s.dbPath('r36-p22.sqlite');
  const db2 = s.openDb(db2Path);
  const db2Id = getDbInstanceId(db2);
  const r2 = await createTrackedRoom(s, db2, { name: 'r36-p22-solo', projectDir: dir2a });
  const log2 = logRoom(db2, r2.room_id, 'r36_ebusy_log_entry');
  claimPath(db2, r2.room_id, 'src/ebusy-claim.mjs');
  const dir2aLogPath = path.join(realpath(dir2a), 'ROOM-LOG.md');
  const dir2bLogPath = path.join(realpath(dir2b), 'ROOM-LOG.md');
  const dir2aClaimsPath = path.join(realpath(dir2a), 'CLAIMS.md');
  const dir2bClaimsPath = path.join(realpath(dir2b), 'CLAIMS.md');

  const ebusyThrown = await withFsErrorOnce(
    s, 'renameSync', (_from, to) => path.resolve(String(to)) === path.resolve(dir2aLogPath),
    Object.assign(new Error('EBUSY: simulated transient lock'), { code: 'EBUSY' }),
    () => createTrackedRoom(s, db2, { name: 'r36-p22-solo', projectDir: dir2b }),
  );
  assert.equal(ebusyThrown, true);
  assert.equal(readText(dir2aClaimsPath).includes('src/ebusy-claim.mjs'), false);
  assert.ok(readText(dir2bClaimsPath).includes('src/ebusy-claim.mjs'));
  assertFileOccurrences(dir2aLogPath, `<!-- room_log_id:${db2Id}:${log2.id} -->`, 1);
  const pendingRows2 = db2.prepare("SELECT key, value FROM hub_meta WHERE key LIKE 'room_orphan_cleanup:%'").all();
  assert.equal(pendingRows2.length, 1);
  assert.equal(JSON.parse(pendingRows2[0].value).log_pending, true);
  assert.equal(JSON.parse(pendingRows2[0].value).claims_pending, false);
  s.closeDb(db2);

  const db2Reopen = s.openDb(db2Path);
  getRoomStatus(db2Reopen, r2.room_id);
  assertFileOccurrences(dir2aLogPath, {
    [`<!-- room_log_id:${db2Id}:${log2.id} -->`]: 0,
    [`<!-- room_log_archived:${db2Id}:${log2.id} -->`]: 1,
  });
  assertFileOccurrences(dir2bLogPath, `<!-- room_log_id:${db2Id}:${log2.id} -->`, 1);
  assert.equal(countMeta(db2Reopen, 'room_orphan_cleanup:%', { like: true }), 0);

  const r2c = await createTrackedRoom(s, db2Reopen, { name: 'r36-p22-claims-retry', projectDir: dir2c });
  claimPath(db2Reopen, r2c.room_id, 'src/ebusy-claims-retry.mjs');
  const dir2cClaimsPath = path.join(realpath(dir2c), 'CLAIMS.md');
  const ebusyClaimsThrown = await withFsErrorOnce(
    s, 'renameSync', (_from, to) => path.resolve(String(to)) === path.resolve(dir2cClaimsPath),
    Object.assign(new Error('EBUSY: claims rename retry'), { code: 'EBUSY' }),
    () => createTrackedRoom(s, db2Reopen, { name: 'r36-p22-claims-retry', projectDir: dir2d }),
  );
  assert.equal(ebusyClaimsThrown, true);
  assert.ok(readText(dir2cClaimsPath).includes('src/ebusy-claims-retry.mjs'));
  await createTrackedRoom(s, db2Reopen, { name: 'r36-p22-claims-retry', projectDir: dir2d });
  assert.equal(readText(dir2cClaimsPath).includes('src/ebusy-claims-retry.mjs'), false);
  assert.equal(countMeta(db2Reopen, 'room_orphan_cleanup:%', { like: true }), 0);

  // 3. R35 P2-3: SQLite trigger rejecting room_dir update leaks 0 files in target dir
  const [dir3a, dir3b] = ['a', 'b'].map((k) => s.mkProj(`proj-r36-p23-${k}`));
  const db3 = s.openDb(s.dbPath('r36-p23.sqlite'));
  const r3 = await createTrackedRoom(s, db3, { name: 'r36-trig', projectDir: dir3a });
  claimPath(db3, r3.room_id, 'src/no-leak.mjs');
  await withTempTrigger(db3, 'r36_block_room_dir_rebind', "BEFORE UPDATE OF room_dir ON collab_rooms BEGIN SELECT RAISE(ABORT, 'blocked_rebind_trigger'); END;", async () => {
    await assert.rejects(() => createTrackedRoom(s, db3, { name: 'r36-trig', projectDir: dir3b }), /blocked_rebind_trigger/);
  });
  const [realDir3a, realDir3b] = [realpath(dir3a), realpath(dir3b)];
  assertExists(realDir3b, ['CLAIMS.md', 'COLLAB-ROOM.md', 'ROOM-LOG.md'], false);
  assert.equal(getRoomRow(db3, r3.room_id)?.room_dir, realDir3a);
  assert.ok(readText(path.join(realDir3a, 'CLAIMS.md')).includes('src/no-leak.mjs'));

  // 4. R35 P2-4: createCollabRoom inside an open caller transaction (ROLLBACK & COMMIT)
  const [dir4a, dir4b] = ['a', 'b'].map((k) => s.mkProj(`proj-r36-p24-${k}`));
  const dir4Fresh = path.join(realpath(s.tmp.ws), 'r36-tx-fresh-rb');
  const db4 = s.openDb(s.dbPath('r36-p24.sqlite'));
  const db4Id = getDbInstanceId(db4);
  const r4 = await createTrackedRoom(s, db4, { name: 'r36-tx', projectDir: dir4a });
  const r4Log = logRoom(db4, r4.room_id, 'r36_tx_moved_log');
  claimPath(db4, r4.room_id, 'src/tx-claim.mjs');
  const [realDir4a, realDir4b] = [realpath(dir4a), realpath(dir4b)];

  db4.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db4, { name: 'r36-tx-fresh-rb', goal: 'fresh rollback' });
  await createTrackedRoom(s, db4, { name: 'r36-tx', goal: 'rebind rollback', projectDir: dir4b });
  assert.equal(fs.existsSync(path.join(realDir4b, 'CLAIMS.md')), false, 'files must not be materialized before outer TX commits');
  assert.equal(fs.existsSync(path.join(dir4Fresh, 'CLAIMS.md')), false);
  db4.exec('ROLLBACK;');
  assertExists(realDir4b, ['CLAIMS.md', 'ROOM-LOG.md'], false);
  assert.equal(fs.existsSync(dir4Fresh), false, 'rolled-back brand-new room dir must be removed cleanly');
  assert.equal(fs.existsSync(path.join(MEMORY_DIR, 'r36-tx-fresh-rb', 'collab-room-charter.md')), false);
  assert.equal(countRows(db4, "SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r36-tx-fresh-rb'"), 0);
  assert.ok(readText(path.join(realDir4a, 'CLAIMS.md')).includes('src/tx-claim.mjs'));

  db4.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db4, { name: 'r36-tx', goal: 'rebind commit goal', projectDir: dir4b });
  assert.equal(fs.existsSync(path.join(realDir4b, 'CLAIMS.md')), false);
  db4.exec('COMMIT;');
  assert.ok(readText(path.join(realDir4b, 'CLAIMS.md')).includes('src/tx-claim.mjs'));
  assert.equal(readText(path.join(realDir4a, 'CLAIMS.md')).includes('src/tx-claim.mjs'), false);
  assertFileOccurrences(path.join(realDir4b, 'ROOM-LOG.md'), `<!-- room_log_id:${db4Id}:${r4Log.id} -->`, 1);
  assertFileOccurrences(path.join(realDir4a, 'ROOM-LOG.md'), {
    [`<!-- room_log_id:${db4Id}:${r4Log.id} -->`]: 0,
    [`<!-- room_log_archived:${db4Id}:${r4Log.id} -->`]: 1,
  });
  assert.ok(readText(path.join(MEMORY_DIR, 'r36-tx', 'collab-room-charter.md')).includes('rebind commit goal'));

  // 5. R35 P2-5: Rebinding room holding untagged legacy claim strips old dir (shared & orphan)
  const [dir5a, dir5b, dir5c, dir5d] = ['shared-1', 'shared-2', 'solo-1', 'solo-2'].map((n) => s.mkProj(`proj-r36-p25-${n}`));
  const db5 = s.openDb(s.dbPath('r36-p25.sqlite'));
  const r5A = await createTrackedRoom(s, db5, { name: 'r36-leg-stay', projectDir: dir5a });
  const r5B = await createTrackedRoom(s, db5, { name: 'r36-leg-move', projectDir: dir5a });
  claimPath(db5, r5A.room_id, 'src/legacy-stay.mjs');
  claimPath(db5, r5B.room_id, 'src/legacy-shared.mjs', 'claude');
  const dir5aClaimsPath = path.join(realpath(dir5a), 'CLAIMS.md');
  writeText(dir5aClaimsPath, readText(dir5aClaimsPath).replace(/\s*<!--\s*claim_origin:[^>]+-->/g, '').replace(/[ \t]+\|/g, ' |'));
  await createTrackedRoom(s, db5, { name: 'r36-leg-move', projectDir: dir5b });
  const dir5aAfter = readText(dir5aClaimsPath);
  assert.ok(dir5aAfter.includes('src/legacy-stay.mjs'));
  assert.equal(dir5aAfter.includes('src/legacy-shared.mjs'), false, 'shared dir must strip untagged legacy claim of moved sibling');
  assert.ok(readText(path.join(realpath(dir5b), 'CLAIMS.md')).includes('src/legacy-shared.mjs'));

  const r5S = await createTrackedRoom(s, db5, { name: 'r36-leg-solo', projectDir: dir5c });
  claimPath(db5, r5S.room_id, 'src/legacy-solo.mjs');
  const dir5cClaimsPath = path.join(realpath(dir5c), 'CLAIMS.md');
  writeText(
    dir5cClaimsPath,
    `${readText(dir5cClaimsPath).replace(/\s*<!--\s*claim_origin:[^>]+-->/g, '').replace(/[ \t]+\|/g, ' |').trimEnd()}\n| \`src/foreign-untagged.mjs\` | \`external\` | 2099-01-01T00:00:00.000Z | active | foreign note |\n`,
  );
  await createTrackedRoom(s, db5, { name: 'r36-leg-solo', projectDir: dir5d });
  const dir5cAfter = readText(dir5cClaimsPath);
  assert.equal(dir5cAfter.includes('src/legacy-solo.mjs'), false, 'orphan dir must strip untagged legacy claim of moved room');
  assert.ok(dir5cAfter.includes('src/foreign-untagged.mjs'), 'orphan dir cleanup must keep unrelated foreign untagged claim');
  assert.ok(readText(path.join(realpath(dir5d), 'CLAIMS.md')).includes('src/legacy-solo.mjs'));

  // 6. R35 P2-6: Unterminated split comment temporarily equal to tagged row must wait for newline
  const proj6 = s.mkProj('proj-r36-p26');
  const db6 = s.openDb(s.dbPath('r36-p26.sqlite'));
  const db6Id = getDbInstanceId(db6);
  const r6 = await createTrackedRoom(s, db6, { name: 'r36-p26-tail', projectDir: proj6 });
  const logPath6 = path.join(realpath(proj6), 'ROOM-LOG.md');
  const target6 = logRoom(db6, r6.room_id, 'r36_tail_victim');
  seedRoomLogs(db6, r6.room_id, 15, { prefix: 'r36_pad', padLen: 400, padChar: 'T', tx: true });
  const victimLine6 = readText(logPath6).split(/\r?\n/).find((l) => l.includes(`<!-- room_log_id:${db6Id}:${target6.id} -->`));
  assert.ok(victimLine6);

  let renames6 = 0;
  const rRen6 = s.patch(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === path.resolve(logPath6)) renames6 += 1;
    return origRename.call(fs, from, to);
  });
  try {
    fs.appendFileSync(logPath6, victimLine6, 'utf8');
    getRoomStatus(db6, r6.room_id);
    assert.equal(renames6, 0, 'unterminated trailing line must not trigger premature rewrite');

    const fullHumanComment = `${victimLine6} -- human explanatory note`;
    fs.appendFileSync(logPath6, ' -- human explanatory note\n', 'utf8');
    getRoomStatus(db6, r6.room_id);
    const afterComment6 = readText(logPath6);
    assert.equal(countOccurrences(afterComment6, fullHumanComment), 1, 'completed human note must stay completely intact');
    assert.equal(afterComment6.split(/\r?\n/).filter((l) => l.trimEnd() === victimLine6).length, 1, 'original canonical tagged line must remain unique');

    fs.appendFileSync(logPath6, victimLine6, 'utf8');
    const renamesBeforeNl = renames6;
    getRoomStatus(db6, r6.room_id);
    assert.equal(renames6, renamesBeforeNl, 'unterminated exact duplicate must wait for newline termination');
    fs.appendFileSync(logPath6, '\n', 'utf8');
    getRoomStatus(db6, r6.room_id);
    const afterExactDup6 = readText(logPath6);
    assert.equal(afterExactDup6.split(/\r?\n/).filter((l) => l.trimEnd() === victimLine6).length, 1, 'terminated duplicate must coalesce back to 1');
    assert.equal(countOccurrences(afterExactDup6, fullHumanComment), 1, 'completed human note must still stay intact');
  } finally { rRen6(); }

  // 7. R35 P3-1: Deleting CLAIMS.md with 80 unrelated active-claim rooms triggers 0 realpathSync calls on unrelated dirs
  const db7 = s.openDb(s.dbPath('r36-p31.sqlite'));
  const proj7Target = s.mkProj('proj-r36-target-claims');
  const target7 = await createTrackedRoom(s, db7, { name: 'r36-claims-target', projectDir: proj7Target });
  claimPath(db7, target7.room_id, 'src/target-p31.mjs');
  const { dirSet: unrelatedDirs7 } = await seedClaimRooms(s, db7, {
    count: 80, namePrefix: 'r36-u', projPrefix: 'proj-r36-u', pathPrefix: 'u', pad2: true,
  });
  const targetClaimsPath7 = path.join(realpath(proj7Target), 'CLAIMS.md');
  fs.unlinkSync(targetClaimsPath7);
  const hits7 = collectUnrelatedRealpathHits(s, unrelatedDirs7, () => {
    getRoomStatus(db7, target7.room_id);
    assert.ok(readText(targetClaimsPath7).includes('src/target-p31.mjs'));
  });
  assert.deepEqual(hits7, [], 'restoring deleted CLAIMS.md must perform 0 realpathSync calls on 80 unrelated active-claim rooms');
}));

test('v3.2 Codex Round 36/37 Adversarial Remediations (7 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r37-', async (s) => {
  const db = s.openDb(s.tmp.dbPath);
  const origLstat = fs.lstatSync;
  const origRename = fs.renameSync;

  // 1. R36 P2-6: writeMemoryNote atomic SAVEPOINT + pre-commit mkdir elimination + field-level export guard
  const memRoot = path.join(s.tmp.root, 'isolated-mem');
  const restoreIso = s.patch(Date.prototype, 'toISOString', () => '2026-11-30T00:00:00.000Z');
  try {
    db.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(db, {
      project: 'r37-mem-abort', slug: 'rolled-back', title: 'Aborted Note',
      tags: ['abort'], author: 'codex', content: 'must not touch disk before commit', memoryDir: memRoot,
    });
    assert.equal(fs.existsSync(path.join(memRoot, 'r37-mem-abort')), false, 'writeMemoryNote must not create projDir before transaction commits');
    db.exec('ROLLBACK;');
    assert.equal(fs.existsSync(path.join(memRoot, 'r37-mem-abort')), false);
    assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r37-mem-abort'"), 0);

    db.exec('BEGIN IMMEDIATE;');
    writeMemoryNote(db, { project: 'r37-mem-win', slug: 'same-ms', title: 'Stale Title', tags: ['old'], author: 'codex', content: 'stale body', memoryDir: memRoot });
    writeMemoryNote(db, { project: 'r37-mem-win', slug: 'same-ms', title: 'Winner Title', tags: ['new'], author: 'claude', content: 'winner body', memoryDir: memRoot });
    db.exec('COMMIT;');
    const winMd = readText(path.join(memRoot, 'r37-mem-win', 'same-ms.md'));
    assertIncludesAll(winMd, ['title: "Winner Title"', 'author: "claude"', 'tags: "new"', 'winner body']);
    assert.equal(winMd.includes('Stale Title'), false);

    db.exec('BEGIN IMMEDIATE; SAVEPOINT caller_mem_sp;');
    writeMemoryNote(db, { project: 'r37-mem-win', slug: 'same-ms', title: 'Savepoint Rolled Title', tags: ['bad'], author: 'dsh', content: 'rolled body', memoryDir: memRoot });
    writeMemoryNote(db, { project: 'r37-mem-win', slug: 'ghost-note', title: 'Ghost', content: 'ghost body', memoryDir: memRoot });
    db.exec('ROLLBACK TO SAVEPOINT caller_mem_sp; RELEASE SAVEPOINT caller_mem_sp; COMMIT;');
    const stillWinMd = readText(path.join(memRoot, 'r37-mem-win', 'same-ms.md'));
    assert.ok(stillWinMd.includes('Winner Title'));
    assert.equal(stillWinMd.includes('Savepoint Rolled Title'), false);
    assert.equal(fs.existsSync(path.join(memRoot, 'r37-mem-win', 'ghost-note.md')), false);
  } finally { restoreIso(); }

  // 2. R36 P2-1: checkDirClaimsFileNeedsSync detects field drift & duplicate own active tags even when dirty=0
  const p21Dir = s.mkProj('r37-p21');
  const r21 = await createTrackedRoom(s, db, { name: 'r37-p21', projectDir: p21Dir, goal: 'P2-1 claims field drift detection' });
  const c21 = claimPath(db, r21.room_id, 'src/alpha.mjs', 'codex', { taskScope: 'scopeA', notes: 'authoritative note', ttlSeconds: 3600 });
  const claims21Path = path.join(realpath(p21Dir), 'CLAIMS.md');
  const cleanClaims21 = readText(claims21Path);
  assert.ok(cleanClaims21.includes('src/alpha.mjs'));
  assert.equal(getRoomRow(db, r21.room_id).claims_file_dirty, 0);

  writeText(
    claims21Path,
    cleanClaims21.replace('`src/alpha.mjs`', '`src/stale.mjs`').replace('`codex (scopeA)`', '`claude (other)`').replace('authoritative note', 'stale drifted note'),
  );
  reconcileStaleClaimsInAllRooms(db);
  const repaired21 = readText(claims21Path);
  assertIncludesAll(repaired21, ['`src/alpha.mjs`', '`codex (scopeA)`', 'authoritative note']);
  assert.equal(repaired21.includes('`src/stale.mjs`'), false);

  const originTag21 = `claim_origin:${getDbInstanceId(db)}:${c21.claim_id}`;
  const activeLine21 = repaired21.split(/\r?\n/).find((l) => l.includes(originTag21));
  assert.ok(activeLine21);
  writeText(claims21Path, `${repaired21}${activeLine21}\n`);
  reconcileStaleClaimsInAllRooms(db);
  assert.equal(readText(claims21Path).split(/\r?\n/).filter((l) => l.includes(originTag21)).length, 1, 'duplicate active own claim row must be repaired back to 1 row');

  // 3. R36 P3-1: Single-pass same-dir index + dirty-room dir dedup across 85 unrelated claim rooms
  const sharedScaleDir = s.mkProj('r37-scale-shared');
  const hostScale = await createTrackedRoom(s, db, { name: 'r37-scale-host', projectDir: sharedScaleDir, goal: 'Scale host' });
  const sibScale = await createTrackedRoom(s, db, { name: 'r37-scale-sib', projectDir: sharedScaleDir, goal: 'Scale sibling' });
  claimPath(db, hostScale.room_id, 'src/shared-host.mjs');
  claimPath(db, sibScale.room_id, 'src/shared-sib.mjs', 'claude');
  const { dirSet: unrelatedScaleDirs } = await seedClaimRooms(s, db, {
    count: 85, namePrefix: 'r37-u', pathPrefix: 'u', goalPrefix: 'Scale unrelated',
  });

  db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id IN (?, ?)').run(hostScale.room_id, sibScale.room_id);
  const sharedClaimsPath = path.join(realpath(sharedScaleDir), 'CLAIMS.md');
  let sharedClaimsRenameCount = 0;
  const perDirRealpathCounts = new Map();
  const rRp37 = s.patchRealpath((p) => {
    const key = canonKey(p);
    if (unrelatedScaleDirs.has(key)) perDirRealpathCounts.set(key, (perDirRealpathCounts.get(key) || 0) + 1);
  });
  const rRen37 = s.patch(fs, 'renameSync', (fromP, toP) => {
    if (path.resolve(String(toP)).toLowerCase() === path.resolve(sharedClaimsPath).toLowerCase()) sharedClaimsRenameCount += 1;
    return origRename.call(fs, fromP, toP);
  });
  let scans37;
  try {
    scans37 = countRoomScans(s, db, () => reconcileStaleClaimsInAllRooms(db));
  } finally { rRen37(); rRp37(); }
  assert.equal(sharedClaimsRenameCount, 1, 'same-dir dirty sibling rooms must deduplicate CLAIMS.md write to 1 rename');
  assert.ok(scans37.fullRoomScans <= 4, `expected O(1) full collab_rooms index build across 85+ rooms, saw ${scans37.fullRoomScans}`);
  for (const [dirKey, cnt] of perDirRealpathCounts.entries()) {
    assert.ok(cnt <= 2, `unrelated dir ${dirKey} realpathSync count must stay O(1) (<=2 across claims+logs passes), got ${cnt}`);
  }

  fs.unlinkSync(sharedClaimsPath);
  const singleHits = collectUnrelatedRealpathHits(s, unrelatedScaleDirs, () => {
    getRoomStatus(db, hostScale.room_id);
    assert.ok(readText(sharedClaimsPath).includes('src/shared-host.mjs'));
  });
  assert.deepEqual(singleHits, [], 'single-room getRoomStatus must perform 0 realpathSync calls on 85 unrelated dirs');

  // 4. R36 P2-7: Reconcile preserves unterminated partial EOF bytes verbatim & bounds baseline at last \n
  const p27Dir = s.mkProj('r37-p27');
  const r27 = await createTrackedRoom(s, db, { name: 'r37-p27', projectDir: p27Dir, goal: 'P2-7 unterminated tail' });
  logRoom(db, r27.room_id, 'row one complete', { kind: 'handoff' });
  const log27Path = path.join(realpath(p27Dir), 'ROOM-LOG.md');
  const partialTailBuf = Buffer.from('- `2026-11-30T00:00:01.000Z` [ext-agent] (note) 半截中文未换行', 'utf8');
  fs.appendFileSync(log27Path, partialTailBuf);
  db.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES (?, ?, ?, ?, ?, 0, 0)')
    .run(r27.room_id, 'claude', 'decision', 'row two reconciled', '2026-11-30T00:00:02.000Z');
  db.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r27.room_id);
  getRoomStatus(db, r27.room_id);

  const bufAfterReconcile = fs.readFileSync(log27Path);
  assert.ok(bufAfterReconcile.length > partialTailBuf.length);
  assert.equal(bufAfterReconcile.subarray(bufAfterReconcile.length - partialTailBuf.length).equals(partialTailBuf), true, 'unterminated trailing bytes must be preserved byte-for-byte without synthesized newline');
  assert.notEqual(bufAfterReconcile[bufAfterReconcile.length - 1], 0x0a);
  const prefixEnd27 = bufAfterReconcile.length - partialTailBuf.length;
  assert.equal(bufAfterReconcile[prefixEnd27 - 1], 0x0a, 'reconciled prefix right before partial tail must end with \\n');
  assert.equal(Number(getRoomRow(db, r27.room_id).room_log_last_size), prefixEnd27, 'room_log_last_size must stop at last complete \\n before partial tail');
  assert.equal(JSON.parse(getMeta(db, `room_log_anchor:${r27.room_id}`)).size, prefixEnd27);
  assertIncludesAll(bufAfterReconcile.subarray(0, prefixEnd27).toString('utf8'), ['row one complete', 'row two reconciled']);

  fs.appendFileSync(log27Path, Buffer.from('完成\n', 'utf8'));
  logRoom(db, r27.room_id, 'row three after external line completed', { kind: 'handoff' });
  assertIncludesAll(readText(log27Path), ['半截中文未换行完成', 'row three after external line completed']);

  // 5. R36 P2-2 & P2-3: flushPendingOrphanDirCleanups offline retry + partial row isolation + atomic multi-sibling handoff
  const [priorDirA, movedDirA, priorIsoDir, movedIsoDir] = ['prior', 'moved', 'iso', 'iso2'].map((k) => s.mkProj(`r37-orph-${k}`));
  const rOrph = await createTrackedRoom(s, db, { name: 'r37-orph-prior', projectDir: priorDirA, goal: 'Orphan offline retry' });
  logRoom(db, rOrph.room_id, 'orphan log entry');
  claimPath(db, rOrph.room_id, 'src/orph.mjs');

  const rIso = await createTrackedRoom(s, db, { name: 'r37-orph-iso', projectDir: priorIsoDir, goal: 'Row isolation peer' });
  claimPath(db, rIso.room_id, 'src/iso.mjs', 'claude');

  const [priorRealA, priorRealIso] = [realpath(priorDirA), realpath(priorIsoDir)];
  db.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db, { name: 'r37-orph-prior', projectDir: movedDirA, goal: 'Orphan offline retry moved' });
  await createTrackedRoom(s, db, { name: 'r37-orph-iso', projectDir: movedIsoDir, goal: 'Row isolation moved' });
  const rLs1 = s.patch(fs, 'lstatSync', (p, opt) => {
    if (path.resolve(String(p)).toLowerCase() === priorRealA.toLowerCase()) {
      throw Object.assign(new Error('EACCES: simulated offline priorDir'), { code: 'EACCES' });
    }
    return origLstat.call(fs, p, opt);
  });
  try {
    db.exec('COMMIT;');
    assert.equal(countMeta(db, `room_orphan_cleanup:${rOrph.room_id}:%`, { like: true }), 1);
    assert.equal(countMeta(db, `room_orphan_cleanup:${rIso.room_id}:%`, { like: true }), 0);
    assert.equal(readText(path.join(priorRealIso, 'CLAIMS.md')).includes('src/iso.mjs'), false);
  } finally {
    if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
    rLs1();
  }

  const priorLogA = path.join(priorRealA, 'ROOM-LOG.md');
  const rLs2 = s.patch(fs, 'lstatSync', (p, opt) => {
    if (path.resolve(String(p)).toLowerCase() === path.resolve(priorLogA).toLowerCase()) {
      throw Object.assign(new Error('EACCES: log locked'), { code: 'EACCES' });
    }
    return origLstat.call(fs, p, opt);
  });
  try {
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(readText(path.join(priorRealA, 'CLAIMS.md')).includes('src/orph.mjs'), false);
    const partialRow = db.prepare('SELECT value FROM hub_meta WHERE key LIKE ?').get(`room_orphan_cleanup:${rOrph.room_id}:%`);
    assert.ok(partialRow);
    const parsedPartial = JSON.parse(partialRow.value);
    assert.equal(parsedPartial.log_pending, true);
    assert.equal(parsedPartial.claims_pending, false);
  } finally { rLs2(); }

  const orphanUnterminatedTail = Buffer.from('- `2026-11-30T00:05:00Z` [ext] (note) 半截未换行的尾部', 'utf8');
  fs.appendFileSync(priorLogA, orphanUnterminatedTail);
  reconcileStaleClaimsInAllRooms(db);
  assert.equal(countMeta(db, `room_orphan_cleanup:${rOrph.room_id}:%`, { like: true }), 1);
  const archivedLogBuf = fs.readFileSync(priorLogA);
  assert.ok(archivedLogBuf.toString('utf8').includes('room_log_archived:'));
  assert.equal(archivedLogBuf.subarray(archivedLogBuf.length - orphanUnterminatedTail.length).equals(orphanUnterminatedTail), true);
  assert.notEqual(archivedLogBuf[archivedLogBuf.length - 1], 0x0a);
  fs.appendFileSync(priorLogA, Buffer.from('\n', 'utf8'));
  reconcileStaleClaimsInAllRooms(db);
  assert.equal(countMeta(db, `room_orphan_cleanup:${rOrph.room_id}:%`, { like: true }), 0);

  // R36 P2-3: Atomic multi-sibling handoff + single-pass cleanup convergence
  const sibShareDir = s.mkProj('r37-sib-share');
  const sibMovedDst = s.mkProj('r37-sib-moved-dst');
  const rSibMoved = await createTrackedRoom(s, db, { name: 'r37-sib-moved', projectDir: sibShareDir });
  const movedRealSibDir = realpath(sibShareDir);
  const sibLegacyClaimsPath = path.join(movedRealSibDir, 'CLAIMS.md');
  writeText(sibLegacyClaimsPath, claimsTable('r37-sib-moved', [
    '| `src/sib-leg.mjs` | `codex` | 2027-01-01T00:00:00Z | active | note |',
  ]));

  db.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db, { name: 'r37-sib-moved', projectDir: sibMovedDst });
  const rLs3 = s.patch(fs, 'lstatSync', (p, opt) => {
    if (path.resolve(String(p)).toLowerCase() === movedRealSibDir.toLowerCase()) {
      throw Object.assign(new Error('ENOENT: offline during commit flush'), { code: 'ENOENT' });
    }
    return origLstat.call(fs, p, opt);
  });
  try { db.exec('COMMIT;'); } finally {
    if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
    rLs3();
  }

  const nowIsoSib = '2026-11-30T01:00:00.000Z';
  s.trackMem('r37-sib-1', 'r37-sib-2');
  db.prepare(`
    INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, room_log_last_size, room_log_reconcile_needed, claims_file_dirty, created_at, updated_at)
    VALUES (?, ?, ?, '', '["codex"]', 123, 0, 0, ?, ?), (?, ?, ?, '', '["claude"]', 456, 0, 0, ?, ?)
  `).run('room_r37-sib-1', 'r37-sib-1', movedRealSibDir, nowIsoSib, nowIsoSib, 'room_r37-sib-2', 'r37-sib-2', movedRealSibDir, nowIsoSib, nowIsoSib);
  const priorCanonSib = canonKey(movedRealSibDir);
  const sibKey = `room_orphan_cleanup:${rSibMoved.room_id}:${createHash('sha256').update(priorCanonSib, 'utf8').digest('hex').slice(0, 16)}`;
  setMeta(db, sibKey, {
    room_id: rSibMoved.room_id, prior_dir: movedRealSibDir, prior_canon: priorCanonSib,
    log_pending: true, claims_pending: true,
    legacy_sigs: ['src/sib-leg.mjs\x00codex\x002027-01-01T00:00:00Z\x00note'],
    created_at: nowIsoSib,
  }, nowIsoSib);

  await withTempTrigger(db, 'tmp_abort_orphan_del', `BEFORE DELETE ON hub_meta WHEN OLD.key = '${sibKey}' BEGIN SELECT RAISE(ABORT, 'inject handoff abort'); END;`, () => {
    reconcileStaleClaimsInAllRooms(db);
    assert.equal(countMeta(db, sibKey), 1);
    for (const [id, sz] of [['room_r37-sib-1', 123], ['room_r37-sib-2', 456]]) {
      const st = getRoomRow(db, id);
      assert.equal(st.claims_file_dirty, 0);
      assert.equal(st.room_log_reconcile_needed, 0);
      assert.equal(st.room_log_last_size, sz);
    }
    assert.equal(countMeta(db, 'room_dir_moved_legacy_sig:%', { like: true }), 0);
    assert.ok(readText(sibLegacyClaimsPath).includes('src/sib-leg.mjs'));
  });

  reconcileStaleClaimsInAllRooms(db);
  assert.equal(countMeta(db, sibKey), 0);
  assert.equal(readText(sibLegacyClaimsPath).includes('src/sib-leg.mjs'), false);
  for (const [id, oldSz] of [['room_r37-sib-1', 123], ['room_r37-sib-2', 456]]) {
    const st = getRoomRow(db, id);
    assert.equal(st.claims_file_dirty, 0);
    assert.equal(st.room_log_reconcile_needed, 0);
    assert.notEqual(st.room_log_last_size, oldSz);
  }

  // 6. R36 P2-4 & P2-5: createCollabRoom outer-TX SAVEPOINT + createOpToken + zero pre-commit dir + committed-row charter
  const p24FailDir = path.join(s.tmp.ws, 'r37-p24-fail');
  await withTempTrigger(db, 'tmp_abort_room_mem', "BEFORE INSERT ON memory_notes WHEN NEW.project = 'r37-p24-fail' BEGIN SELECT RAISE(ABORT, 'inject room memory_notes fail'); END;", async () => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      await assert.rejects(
        () => createTrackedRoom(s, db, { name: 'r37-p24-fail', goal: 'Must fully roll back inside outer TX', agents: ['codex'], writeAgentPointers: true }),
        /inject room memory_notes fail/,
      );
      db.exec('COMMIT;');
      assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM collab_rooms WHERE name = 'r37-p24-fail'"), 0);
      assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r37-p24-fail'"), 0);
      assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM memory_notes WHERE project = 'r37-p24-fail'"), 0);
      assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM hub_meta WHERE key LIKE 'room_canon_dir:room_r37-p24-fail%' OR key LIKE 'room_create_token:room_r37-p24-fail%'"), 0);
      assert.equal(fs.existsSync(p24FailDir), false, 'aborted/failed createCollabRoom must not pre-create target room dir');
    } finally {
      if (db.isTransaction) { try { db.exec('ROLLBACK;'); } catch {} }
    }
  });

  const p25SpDir = s.mkProj('r37-p25-sp');
  db.exec('BEGIN IMMEDIATE; SAVEPOINT sp_p25;');
  await createTrackedRoom(s, db, { name: 'r37-p25-sp', projectDir: p25SpDir, goal: 'Rolled Back Pre-Savepoint Goal', agents: ['dsh'] });
  db.exec('ROLLBACK TO SAVEPOINT sp_p25; RELEASE SAVEPOINT sp_p25;');
  await createTrackedRoom(s, db, { name: 'r37-p25-sp', projectDir: p25SpDir, goal: 'Committed Winner Goal', agents: ['claude'] });
  db.exec('COMMIT;');
  const charterSp = readText(path.join(p25SpDir, 'COLLAB-ROOM.md'));
  assertIncludesAll(charterSp, ['Committed Winner Goal', '`claude`']);
  assert.equal(charterSp.includes('Rolled Back Pre-Savepoint Goal'), false);

  const p25OverDir = s.mkProj('r37-p25-over');
  db.exec('BEGIN IMMEDIATE;');
  await createTrackedRoom(s, db, { name: 'r37-p25-over', projectDir: p25OverDir, goal: 'Superseded First Goal', agents: ['codex'] });
  await createTrackedRoom(s, db, { name: 'r37-p25-over', projectDir: p25OverDir, goal: 'Latest Committed Second Goal', agents: ['muse'] });
  db.exec('COMMIT;');
  const charterOver = readText(path.join(p25OverDir, 'COLLAB-ROOM.md'));
  assertIncludesAll(charterOver, ['Latest Committed Second Goal', '`muse`']);
  assert.equal(charterOver.includes('Superseded First Goal'), false);
}));
