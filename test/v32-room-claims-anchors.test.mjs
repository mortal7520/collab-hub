/**
 * CollabHub v3.2.0 — Room claims reconciliation, legacy signature cleanup, ROOM-LOG anchors,
 * hot-backup fork isolation, stuck-pattern Unicode parity, and scan-watermark tests (Rounds 27–35).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  deleteExecutionBrake, evaluateExecutionGates, listExecutionBrakes, saveExecutionBrake,
} from '../src/approval-gates.mjs';
import { getDbInstanceId } from '../src/db.mjs';
import { createHotBackup } from '../src/doctor.mjs';
import { claimIntent, upsertExplorationNode } from '../src/dual-graph.mjs';
import { detectStuckPatterns } from '../src/stuck-detector.mjs';
import {
  appendRoomLog, claimRoomPath, getRoomStatus, reconcileStaleClaimsInAllRooms,
  releaseRoomClaim, renewRoomClaim,
} from '../src/workspace-room.mjs';
import {
  GEN_HEADER_RE, activeClaimCount, assertFileOccurrences, assertIncludesAll, assertOccurrences,
  assertOrderedTokens, canonKey, claimPath, claimsTable, collectUnrelatedRealpathHits,
  countOccurrences, countRenamesOn, countRows, countUnsyncedLogs, createRoom, delMeta,
  dropLinesWith, getMeta, getRoomRow, insertRawTask, logRoom, measureFileReads, openRoom,
  openSharedPair, readText, realpath, seedRoomLogs, setMeta, stripClaimOrigins, withFsErrorOnce,
  withTestScope, writeText,
} from './v32-helpers.mjs';

test('v3.2 Codex Round 27/28 Adversarial Remediations (5 P2 Fixes)', () => withTestScope('r28-', async (s) => {
  // R27 P2-1: Untagged foreign active claim preserved even if other DB released same path/owner/scope
  const p1 = await openSharedPair(s, 'r28-p21', 'r28-untagged-collision', 'proj-r28-p21');
  const relTarget = claimPath(p1.dbA, p1.rA.room_id, 'src/shared-target.mjs', 'codex', { taskScope: 's1', ttlMinutes: 10, notes: 'historical A' });
  releaseRoomClaim(p1.dbA, { claimId: relTarget.claim_id, ownerAgent: 'codex', taskScope: 's1' });
  claimPath(p1.dbB, p1.rB.room_id, 'src/shared-target.mjs', 'codex', { taskScope: 's1', ttlMinutes: 45, notes: 'historical A' });
  stripClaimOrigins(p1.claimsPath);
  p1.dbA.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
  s.closeDb(p1.dbA);

  const db1AUp = s.openDb(p1.dbAPath);
  getRoomStatus(db1AUp, p1.rA.room_id);
  const claims1AfterUpgrade = readText(p1.claimsPath);
  assert.ok(claims1AfterUpgrade.includes('`src/shared-target.mjs` | `codex (s1)`'));
  assert.equal(activeClaimCount(claims1AfterUpgrade), 1, 'untagged foreign active claim must survive DB A upgrade');

  const cOtherA = claimRoomPath(db1AUp, { roomId: p1.rA.room_id, pathGlob: 'src/other-a.mjs', ownerAgent: 'claude', ttlMinutes: 20 });
  releaseRoomClaim(db1AUp, { claimId: cOtherA.claim_id, ownerAgent: 'claude' });
  const claims1AfterRewrite = readText(p1.claimsPath);
  assert.equal(
    claims1AfterRewrite.split(/\r?\n/).filter((l) => l.includes('`src/shared-target.mjs`') && l.includes('| active |')).length,
    1,
    'untagged foreign active claim must survive DB A CLAIMS.md rewrite',
  );
  assert.equal(getRoomStatus(p1.dbB, p1.rB.room_id).active_claims.length, 1);

  // R27 P2-2: Valid path_glob containing backticks round-trips across DBs with 0 rewrite loops
  const p2 = await openSharedPair(s, 'r28-p22', 'r28-backtick-paths', 'proj-r28-p22-backticks');
  const backtickPath = 'src/tpl`v1``a.mjs';
  claimRoomPath(p2.dbA, { roomId: p2.rA.room_id, pathGlob: backtickPath, ownerAgent: 'codex', ttlMinutes: 35 });
  claimRoomPath(p2.dbB, { roomId: p2.rB.room_id, pathGlob: 'src/other-x.mjs', ownerAgent: 'claude', ttlMinutes: 35 });
  const claims2Text = readText(p2.claimsPath);
  assert.ok(claims2Text.includes(backtickPath), 'backtick claim path must survive foreign DB CLAIMS.md rewrite');
  assert.equal(activeClaimCount(claims2Text), 2);
  assert.equal(countRenamesOn(s, p2.claimsPath, () => {
    getRoomStatus(p2.dbA, p2.rA.room_id);
    getRoomStatus(p2.dbA, p2.rA.room_id);
    getRoomStatus(p2.dbB, p2.rB.room_id);
  }), 0, 'checkMissingFiles must parse backtick path claim_origin cleanly without rewrite loop');

  // R27 P2-3: 61+ active claims all projected in CLAIMS.md with 0 rewrite loop
  const p3 = await openRoom(s, 'r28-p23.sqlite', 'r28-61-active-claims', 'proj-r28-p23-61claims');
  for (let i = 0; i < 61; i += 1) {
    claimPath(p3.db, p3.roomId, `src/mod_${String(i).padStart(2, '0')}.mjs`, i % 2 === 0 ? 'codex' : 'claude', { ttlMinutes: 40 });
  }
  const claims3Text = readText(p3.claimsPath);
  assert.equal(activeClaimCount(claims3Text), 61, 'all 61 active claims must be rendered in CLAIMS.md');
  assert.ok(claims3Text.includes('src/mod_00.mjs'));
  assert.ok(claims3Text.includes('src/mod_60.mjs'));
  assert.equal(countRenamesOn(s, p3.claimsPath, () => {
    assert.equal(getRoomStatus(p3.db, p3.roomId).active_claims.length, 61);
    assert.equal(getRoomStatus(p3.db, p3.roomId).active_claims.length, 61);
  }), 0, 'getRoomStatus must not rewrite CLAIMS.md repeatedly when 61+ active claims exist');

  // R27 P2-4: Multi-DB deleted ROOM-LOG.md restores BOTH DB A & DB B with 0 ping-pong
  const p4 = await openSharedPair(s, 'r28-p24', 'r28-multi-log-restore', 'proj-r28-p24-multilog');
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'decision', message: 'r28_hist_a1' });
  appendRoomLog(p4.dbB, { roomId: p4.rB.room_id, actor: 'claude', kind: 'decision', message: 'r28_hist_b1' });
  fs.unlinkSync(p4.logPath);
  getRoomStatus(p4.dbA, p4.rA.room_id);
  assertFileOccurrences(p4.logPath, 'r28_hist_a1', 1);

  getRoomStatus(p4.dbB, p4.rB.room_id);
  assertFileOccurrences(p4.logPath, ['r28_hist_a1', 'r28_hist_b1']);

  assert.equal(countRenamesOn(s, p4.logPath, () => {
    getRoomStatus(p4.dbA, p4.rA.room_id);
    getRoomStatus(p4.dbB, p4.rB.room_id);
    getRoomStatus(p4.dbA, p4.rA.room_id);
  }), 0, 'alternating getRoomStatus calls must adopt generation without ping-pong rewrites');

  fs.unlinkSync(p4.logPath);
  getRoomStatus(p4.dbA, p4.rA.room_id);
  appendRoomLog(p4.dbB, { roomId: p4.rB.room_id, actor: 'claude', kind: 'decision', message: 'r28_hist_b2' });
  assertFileOccurrences(p4.logPath, ['r28_hist_a1', 'r28_hist_b1', 'r28_hist_b2']);

  // R27 P2-5: Per-room EBUSY error in reconcileStaleClaimsInAllRooms does not block healthy Room B
  const db5 = s.openDb(s.dbPath('r28-p25.sqlite'));
  const proj5A = s.mkProj('proj-r28-p25-a');
  const proj5B = s.mkProj('proj-r28-p25-b');
  const r5A = await createRoom(db5, { name: 'r28-fault-room-a', projectDir: proj5A, workspaceRoot: s.tmp.ws });
  const r5B = await createRoom(db5, { name: 'r28-fault-room-b', projectDir: proj5B, workspaceRoot: s.tmp.ws });
  appendRoomLog(db5, { roomId: r5A.room_id, actor: 'codex', kind: 'note', message: 'r28_room_a_log' });
  claimRoomPath(db5, { roomId: r5A.room_id, pathGlob: 'src/a.mjs', ownerAgent: 'codex', ttlMinutes: 30 });
  appendRoomLog(db5, { roomId: r5B.room_id, actor: 'claude', kind: 'note', message: 'r28_room_b_log' });
  claimRoomPath(db5, { roomId: r5B.room_id, pathGlob: 'src/b.mjs', ownerAgent: 'claude', ttlMinutes: 30 });

  const log5A = path.join(realpath(proj5A), 'ROOM-LOG.md');
  const claims5A = path.join(realpath(proj5A), 'CLAIMS.md');
  const log5B = path.join(realpath(proj5B), 'ROOM-LOG.md');
  const claims5B = path.join(realpath(proj5B), 'CLAIMS.md');
  for (const f of [log5A, claims5A, log5B, claims5B]) fs.unlinkSync(f);

  const faultyTargets5A = new Set([path.resolve(log5A), path.resolve(claims5A)]);
  const origLstat = fs.lstatSync;
  const restoreLstat = s.patch(fs, 'lstatSync', (targetPath, ...rest) => {
    if (faultyTargets5A.has(path.resolve(String(targetPath)))) {
      throw Object.assign(new Error('EBUSY: simulated Room A lstat EBUSY'), { code: 'EBUSY' });
    }
    return origLstat.call(fs, targetPath, ...rest);
  });
  try { reconcileStaleClaimsInAllRooms(db5); } finally { restoreLstat(); }

  assert.equal(fs.existsSync(log5B), true, 'healthy Room B ROOM-LOG.md must recover despite Room A EBUSY');
  assert.ok(readText(log5B).includes('r28_room_b_log'));
  assert.equal(fs.existsSync(claims5B), true, 'healthy Room B CLAIMS.md must recover despite Room A EBUSY');
  assert.ok(readText(claims5B).includes('src/b.mjs'));

  reconcileStaleClaimsInAllRooms(db5);
  assert.equal(fs.existsSync(log5A), true);
  assert.ok(readText(log5A).includes('r28_room_a_log'));
  assert.equal(fs.existsSync(claims5A), true);
  assert.ok(readText(claims5A).includes('src/a.mjs'));
}));

test('v3.2 Codex Round 28/29 Adversarial Remediations (4 P2 Fixes)', () => withTestScope('r29-', async (s) => {
  // R28 P2-1: Identical lease_expires_at untagged foreign row with different notes is preserved
  const p1 = await openSharedPair(s, 'r29-p21', 'r29-same-exp-notes', 'proj-r29-p21');
  const fixedExp = '2099-01-01T00:00:00.000Z';
  const c1A = claimPath(p1.dbA, p1.rA.room_id, 'src/same-exp.mjs', 'codex', { taskScope: 's1', ttlMinutes: 30, notes: 'note_A' });
  const c1B = claimPath(p1.dbB, p1.rB.room_id, 'src/same-exp.mjs', 'codex', { taskScope: 's1', ttlMinutes: 30, notes: 'note_B' });
  p1.dbA.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run(fixedExp, c1A.claim_id);
  p1.dbB.prepare('UPDATE room_claims SET lease_expires_at = ? WHERE claim_id = ?').run(fixedExp, c1B.claim_id);

  writeText(p1.claimsPath, claimsTable('r29-same-exp-notes', [
    `| \`src/same-exp.mjs\` | \`codex (s1)\` | ${fixedExp} | active | note_A <!-- claim_origin:${getDbInstanceId(p1.dbA)}:${c1A.claim_id} --> |`,
    `| \`src/same-exp.mjs\` | \`codex (s1)\` | ${fixedExp} | active | note_B |`,
  ]));
  const other1A = claimRoomPath(p1.dbA, { roomId: p1.rA.room_id, pathGlob: 'src/other-1a.mjs', ownerAgent: 'claude', ttlMinutes: 30 });
  releaseRoomClaim(p1.dbA, { claimId: other1A.claim_id, ownerAgent: 'claude' });
  const claims1After = readText(p1.claimsPath);
  assert.ok(claims1After.includes('note_A'), 'DB A own claim with note_A must stay active');
  assert.ok(claims1After.includes('note_B'), 'untagged foreign claim with same expiry but note_B must survive');
  assert.equal(activeClaimCount(claims1After), 2);

  // R28 P2-2: Upgrade + renewRoomClaim/re-claim then releaseRoomClaim leaves 0 ghost active rows
  const p2a = await openRoom(s, 'r29-p22a.sqlite', 'r29-renew-release-legacy', 'proj-r29-p22a');
  const c2a = claimRoomPath(p2a.db, { roomId: p2a.roomId, pathGlob: 'src/renew-legacy.mjs', ownerAgent: 'codex', ttlMinutes: 15, notes: 'initial 15m' });
  stripClaimOrigins(p2a.claimsPath);
  p2a.db.prepare("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r26_room_log_reconcile', 'v320_r27_claims_origin_backfill')").run();
  s.closeDb(p2a.db);

  const db2aUp = s.openDb(p2a.dbPath);
  renewRoomClaim(db2aUp, { claimId: c2a.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
  assert.equal(activeClaimCount(readText(p2a.claimsPath)), 1, 'renew after upgrade must replace untagged row cleanly without duplicating');
  assert.equal(getMeta(db2aUp, `room_claim_legacy_sigs:${p2a.roomId}`), undefined);
  releaseRoomClaim(db2aUp, { claimId: c2a.claim_id, ownerAgent: 'codex' });
  assert.equal(getRoomStatus(db2aUp, p2a.roomId).active_claims.length, 0);
  assert.equal(activeClaimCount(readText(p2a.claimsPath)), 0, 'release after renew must leave 0 ghost active rows');

  const p2b = await openRoom(s, 'r29-p22b.sqlite', 'r29-reclaim-legacy', 'proj-r29-p22b');
  const c2b = claimRoomPath(p2b.db, { roomId: p2b.roomId, pathGlob: 'src/reclaim-legacy.mjs', ownerAgent: 'claude', ttlMinutes: 10, notes: 'first notes' });
  stripClaimOrigins(p2b.claimsPath);
  claimRoomPath(p2b.db, { roomId: p2b.roomId, pathGlob: 'src/reclaim-legacy.mjs', ownerAgent: 'claude', ttlMinutes: 50, notes: 'updated notes' });
  assert.equal(activeClaimCount(readText(p2b.claimsPath)), 1);
  releaseRoomClaim(p2b.db, { claimId: c2b.claim_id, ownerAgent: 'claude' });
  assert.equal(activeClaimCount(readText(p2b.claimsPath)), 0);

  // R28 P2-3: Same-generation ROOM-LOG.md truncation before direct appendRoomLog restores deleted synced row
  const p3 = await openRoom(s, 'r29-p23.sqlite', 'r29-same-gen-shrink', 'proj-r29-p23');
  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'decision', message: 'r29_synced_row_1' });
  fs.unlinkSync(p3.logPath);
  getRoomStatus(p3.db, p3.roomId);

  const fullLog3 = readText(p3.logPath);
  assert.match(fullLog3.split(/\r?\n/)[0], GEN_HEADER_RE);
  dropLinesWith(p3.logPath, 'r29_synced_row_1');
  assert.ok(fs.statSync(p3.logPath).size < Buffer.byteLength(fullLog3, 'utf8'));

  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'claude', kind: 'decision', message: 'r29_appended_row_2' });
  getRoomStatus(p3.db, p3.roomId);
  assertFileOccurrences(p3.logPath, ['r29_synced_row_1', 'r29_appended_row_2']);
  assert.equal(countRows(p3.db, 'SELECT COUNT(*) AS n FROM room_log WHERE room_id = ?', p3.roomId), 3);
  assert.equal(countUnsyncedLogs(p3.db, p3.roomId), 0);

  // R28 P2-4: Out-of-order tagged rows on disk trigger ordered rewrite instead of adopting wrong order
  const p4 = await openRoom(s, 'r29-p24.sqlite', 'r29-row-order-check', 'proj-r29-p24');
  appendRoomLog(p4.db, { roomId: p4.roomId, actor: 'codex', kind: 'note', message: 'r29_order_first' });
  appendRoomLog(p4.db, { roomId: p4.roomId, actor: 'claude', kind: 'note', message: 'r29_order_second' });
  const lines4 = readText(p4.logPath).replace(/\r?\n$/, '').split(/\r?\n/);
  const idxFirst = lines4.findIndex((l) => l.includes('r29_order_first'));
  const idxSecond = lines4.findIndex((l) => l.includes('r29_order_second'));
  assert.ok(idxFirst >= 0 && idxSecond > idxFirst);
  const swappedLines = [...lines4];
  [swappedLines[idxFirst], swappedLines[idxSecond]] = [lines4[idxSecond], lines4[idxFirst]];
  if (/^<!-- room_log_gen:/.test(swappedLines[0])) swappedLines[0] = '<!-- room_log_gen:deadbeef01234567 -->';
  else swappedLines.unshift('<!-- room_log_gen:deadbeef01234567 -->');
  writeText(p4.logPath, `${swappedLines.join('\n')}\n`);

  getRoomStatus(p4.db, p4.roomId);
  const reorderedText = readText(p4.logPath);
  assert.ok(reorderedText.indexOf('r29_order_first') < reorderedText.indexOf('r29_order_second'), 'out-of-order tagged rows must be rewritten in ascending SQLite ID order');
  assert.equal(getRoomRow(p4.db, p4.roomId)?.room_log_reconcile_needed, 0);
  assert.equal(countRenamesOn(s, p4.logPath, () => getRoomStatus(p4.db, p4.roomId)), 0, 'subsequent getRoomStatus after ordered rewrite must perform 0 renames');
}));

test('v3.2 Codex Round 29/30 Adversarial Remediations (4 P2 Fixes)', () => withTestScope('r30-', async (s) => {
  // R29 P2-1: Notes with space at char 80 & pre-R27 leading spaces leave 0 ghost active rows
  const p1 = await openRoom(s, 'r30-p21.sqlite', 'r30-note-80-space', 'proj-r30-p21');
  const c1 = claimRoomPath(p1.db, { roomId: p1.roomId, pathGlob: 'src/note80.mjs', ownerAgent: 'codex', ttlMinutes: 15, notes: `${'a'.repeat(79)} b` });
  const c1b = claimRoomPath(p1.db, { roomId: p1.roomId, pathGlob: 'src/lead80.mjs', ownerAgent: 'claude', ttlMinutes: 15, notes: `   ${'x'.repeat(80)}` });
  writeText(p1.claimsPath, claimsTable('r30-note-80-space', [
    `| \`src/note80.mjs\` | \`codex\` | ${c1.lease_expires_at} | active | ${'a'.repeat(79)} |`,
    `| \`src/lead80.mjs\` | \`claude\` | ${c1b.lease_expires_at} | active | ${'x'.repeat(77)} |`,
  ]));
  renewRoomClaim(p1.db, { claimId: c1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
  renewRoomClaim(p1.db, { claimId: c1b.claim_id, ownerAgent: 'claude', ttlMinutes: 45 });
  assert.equal(activeClaimCount(readText(p1.claimsPath)), 2);
  releaseRoomClaim(p1.db, { claimId: c1.claim_id, ownerAgent: 'codex' });
  releaseRoomClaim(p1.db, { claimId: c1b.claim_id, ownerAgent: 'claude' });
  assert.equal(getRoomStatus(p1.db, p1.roomId).active_claims.length, 0);
  assert.equal(activeClaimCount(readText(p1.claimsPath)), 0, '80-char space & pre-R27 leading space notes must leave 0 ghost rows');

  // R29 P2-2: 257 legacy untagged claims renewed in one outer TX leave 0 ghost active rows
  const p2 = await openRoom(s, 'r30-p22.sqlite', 'r30-batch-257-renew', 'proj-r30-p22');
  const claims2 = [];
  for (let i = 0; i < 257; i += 1) {
    claims2.push(claimPath(p2.db, p2.roomId, `src/batch_${String(i).padStart(3, '0')}.mjs`, 'codex', { ttlMinutes: 15, notes: `batch_${i}` }));
  }
  stripClaimOrigins(p2.claimsPath);
  p2.db.exec('BEGIN;');
  try {
    for (const c of claims2) renewRoomClaim(p2.db, { claimId: c.claim_id, ownerAgent: 'codex', ttlMinutes: 50 });
    p2.db.exec('COMMIT;');
  } catch (err) {
    try { p2.db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
  assert.equal(activeClaimCount(readText(p2.claimsPath)), 257, 'all 257 untagged claims must replace cleanly with no 256 cap loss');

  releaseRoomClaim(p2.db, { claimId: claims2[0].claim_id, ownerAgent: 'codex' });
  const afterReleaseFirst = readText(p2.claimsPath);
  assert.equal(getRoomStatus(p2.db, p2.roomId).active_claims.length, 256);
  assert.equal(activeClaimCount(afterReleaseFirst), 256);
  assert.equal(afterReleaseFirst.split(/\r?\n/).some((l) => l.includes('src/batch_000.mjs') && l.includes('| active |')), false, 'first released claim out of 257 batch must not stay active');

  // R29 P2-3: Same-gen truncation + direct appendRoomLog with renameSync EBUSY retains gap flag and heals on retry
  const p3 = await openRoom(s, 'r30-p23.sqlite', 'r30-ebusy-shrink-flag', 'proj-r30-p23');
  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'decision', message: 'r30_old_synced' });
  fs.unlinkSync(p3.logPath);
  getRoomStatus(p3.db, p3.roomId);
  dropLinesWith(p3.logPath, 'r30_old_synced');

  const ebusyRenameOnce = await withFsErrorOnce(
    s, 'renameSync', (_from, to) => path.resolve(String(to)) === path.resolve(p3.logPath),
    Object.assign(new Error('EBUSY: simulated reconcile rename EBUSY'), { code: 'EBUSY' }),
    () => logRoom(p3.db, p3.roomId, 'r30_new_after_ebusy', { actor: 'claude', kind: 'decision' }),
  );
  assert.equal(ebusyRenameOnce, true);
  const meta3Mid = getRoomRow(p3.db, p3.roomId);
  assert.equal(meta3Mid?.room_log_last_size, 0);
  assert.equal(meta3Mid?.room_log_reconcile_needed, 1, 'failed reconcile after size invalidation must persist room_log_reconcile_needed=1');
  s.closeDb(p3.db);

  const db3Reopen = s.openDb(p3.dbPath);
  getRoomStatus(db3Reopen, p3.roomId);
  assertFileOccurrences(p3.logPath, ['r30_old_synced', 'r30_new_after_ebusy']);
  assert.equal(getRoomRow(db3Reopen, p3.roomId)?.room_log_reconcile_needed, 0);
  assert.equal(countUnsyncedLogs(db3Reopen, p3.roomId), 0);

  // R29 P2-4: Reordering out-of-order DB A rows preserves interleaved DB B order (A2 B1 A1 B2 -> A1 B1 A2 B2)
  const p4 = await openSharedPair(s, 'r30-p24', 'r30-interleaved-reorder', 'proj-r30-p24');
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: 'r30_inter_A1' });
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: 'r30_inter_A2' });
  appendRoomLog(p4.dbB, { roomId: p4.rB.room_id, actor: 'claude', kind: 'note', message: 'r30_inter_B1' });
  appendRoomLog(p4.dbB, { roomId: p4.rB.room_id, actor: 'claude', kind: 'note', message: 'r30_inter_B2' });

  const origLines4 = readText(p4.logPath).replace(/\r?\n$/, '').split(/\r?\n/);
  const findLine = (tok) => origLines4.find((l) => l.includes(tok));
  const initA = origLines4.find((l) => l.includes('(init)') && l.includes(getDbInstanceId(p4.dbA)));
  const initB = origLines4.find((l) => l.includes('(init)') && l.includes(getDbInstanceId(p4.dbB)));
  assert.ok(initA && findLine('r30_inter_A1') && findLine('r30_inter_A2') && findLine('r30_inter_B1') && findLine('r30_inter_B2'));

  writeText(p4.logPath, [
    '<!-- room_log_gen:cafebabe01234567 -->',
    '# Room Activity Log (Append-Only) — r30-interleaved-reorder',
    '',
    initA,
    ...(initB && initB !== initA ? [initB] : []),
    findLine('r30_inter_A2'),
    findLine('r30_inter_B1'),
    findLine('r30_inter_A1'),
    findLine('r30_inter_B2'),
    '',
  ].join('\n'));

  getRoomStatus(p4.dbA, p4.rA.room_id);
  assertOrderedTokens(readText(p4.logPath), ['r30_inter_A1', 'r30_inter_B1', 'r30_inter_A2', 'r30_inter_B2']);
  assert.equal(countRenamesOn(s, p4.logPath, () => getRoomStatus(p4.dbB, p4.rB.room_id)), 0, 'DB B must adopt ordered result with 0 rewrites');
}));

test('v3.2 Codex Round 30/31 Adversarial Remediations (4 P2 + 1 P3 Fixes)', () => withTestScope('r31-', async (s) => {
  // 1. R30 P2-1: Codepoint-safe 80-char claim note truncation + legacy \uFFFD disk row matching
  const p1 = await openRoom(s, 'r31-surrogate.sqlite', 'r31-surrogate', 'proj-r31-surrogate');
  const surrogateNote = `${'a'.repeat(79)}🙂`;
  const clm1 = claimRoomPath(p1.db, { roomId: p1.roomId, pathGlob: 'src/surrogate.js', ownerAgent: 'codex', ttlMinutes: 30, notes: surrogateNote });
  const rendered1 = readText(p1.claimsPath);
  assert.ok(rendered1.includes(surrogateNote), 'full surrogate emoji note should be preserved intact');
  assert.equal(rendered1.includes('\uFFFD'), false, 'must not split surrogate pair into U+FFFD');
  renewRoomClaim(p1.db, { claimId: clm1.claim_id, ownerAgent: 'codex', ttlMinutes: 45 });
  releaseRoomClaim(p1.db, { claimId: clm1.claim_id, ownerAgent: 'codex' });
  assert.equal(/\|\s*active\s*\|/i.test(readText(p1.claimsPath)), false, 'released surrogate claim must leave 0 active rows');

  const clm1b = claimRoomPath(p1.db, { roomId: p1.roomId, pathGlob: 'src/legacy-surrogate.js', ownerAgent: 'codex', ttlMinutes: 35, notes: surrogateNote });
  const beforeInject1b = readText(p1.claimsPath).replace(/\r?\n$/, '');
  writeText(p1.claimsPath, `${beforeInject1b}\n| \`src/legacy-surrogate.js\` | \`codex\` | ${clm1b.lease_expires_at} | active | ${'a'.repeat(79)}\uFFFD |\n`);
  renewRoomClaim(p1.db, { claimId: clm1b.claim_id, ownerAgent: 'codex', ttlMinutes: 60 });
  assert.equal(readText(p1.claimsPath).includes(`${'a'.repeat(79)}\uFFFD`), false, 'renewing claim should strip pre-R31 split-surrogate untagged row');
  releaseRoomClaim(p1.db, { claimId: clm1b.claim_id, ownerAgent: 'codex' });
  assert.equal(/\|\s*active\s*\|/i.test(readText(p1.claimsPath)), false);

  // 2. R30 P2-2: Re-normalize pre-R31 trailing-space hub_meta signatures & preserve foreign rows
  const p2 = await openRoom(s, 'r31-r29-sigs.sqlite', 'r31-r29-sigs', 'proj-r31-r29-sigs');
  const clm2 = claimRoomPath(p2.db, { roomId: p2.roomId, pathGlob: 'src/keep.js', ownerAgent: 'codex', ttlMinutes: 25, notes: 'renewed note' });
  const oldExp2 = new Date(Date.now() + 90 * 60000).toISOString();
  const trimmedNote79 = 'x'.repeat(79);
  writeText(p2.claimsPath, [
    readText(p2.claimsPath).replace(/\r?\n$/, ''),
    `| \`src/keep.js\` | \`codex\` | ${oldExp2} | active | ${trimmedNote79} |`,
    '| `other/foreign.js` | `claude` | 2099-01-01T00:00:00.000Z | active | genuine foreign claim |',
    '',
  ].join('\n'));
  setMeta(p2.db, `room_claim_legacy_sigs:${p2.roomId}`, [
    { sig: `src/keep.js\x00codex\x00${oldExp2}\x00${trimmedNote79} `, exp: oldExp2 },
    { sig: 'src/keep.js\x00codex\x002020-01-01T00:00:00.000Z\x00expired', exp: '2020-01-01T00:00:00.000Z' },
  ]);
  p2.db.prepare('UPDATE collab_rooms SET claims_file_dirty = 1 WHERE room_id = ?').run(p2.roomId);
  getRoomStatus(p2.db, p2.roomId);

  const claimsAfter2 = readText(p2.claimsPath);
  assert.equal(claimsAfter2.includes(oldExp2), false, 'R29 trailing-space legacy sig must strip ghost row');
  assert.ok(claimsAfter2.includes(clm2.claim_id), 'live tagged claim must stay rendered');
  assert.ok(claimsAfter2.includes('other/foreign.js'), 'genuine foreign untagged row must remain preserved');
  assert.equal(getMeta(p2.db, `room_claim_legacy_sigs:${p2.roomId}`), undefined, 'resolved & expired legacy signature array should be deleted after CLAIMS.md resolution');

  // 3. R30 P2-3: Zero-baseline recovery with existing file_synced = 1 history
  const p3 = await openRoom(s, 'r31-zero-base.sqlite', 'r31-zero-base', 'proj-r31-zero-base');
  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r31_hist_1' });
  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r31_hist_2' });
  dropLinesWith(p3.logPath, 'r31_hist_2');
  getRoomStatus(p3.db, p3.roomId);
  const genLine3 = readText(p3.logPath).split(/\r?\n/)[0];
  assert.match(genLine3, GEN_HEADER_RE);

  writeText(p3.logPath, `${genLine3}\n# Room Activity Log (Append-Only) — r31-zero-base\n\n`);
  p3.db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?').run(p3.roomId);
  delMeta(p3.db, `room_log_anchor:${p3.roomId}`);

  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r31_after_zero_base' });
  const healed3a = readText(p3.logPath);
  assertOccurrences(healed3a, ['r31_hist_1', 'r31_hist_2', 'r31_after_zero_base']);
  assert.ok(healed3a.indexOf('r31_hist_1') < healed3a.indexOf('r31_hist_2'));
  assert.ok(healed3a.indexOf('r31_hist_2') < healed3a.indexOf('r31_after_zero_base'));
  assert.ok(getRoomRow(p3.db, p3.roomId).room_log_last_size > 0);

  const genLine3b = readText(p3.logPath).split(/\r?\n/)[0];
  dropLinesWith(p3.logPath, 'r31_hist_2');
  assert.equal(readText(p3.logPath).split(/\r?\n/)[0], genLine3b);
  p3.db.prepare('UPDATE collab_rooms SET room_log_last_size = 0, room_log_reconcile_needed = 0 WHERE room_id = ?').run(p3.roomId);
  delMeta(p3.db, `room_log_anchor:${p3.roomId}`);
  getRoomStatus(p3.db, p3.roomId);
  assertFileOccurrences(p3.logPath, 'r31_hist_2', 1);

  // 4. R30 P2-4: Same-gen shrink masked by foreign append beyond prior size
  const p4 = await openSharedPair(s, 'r31-shrink', 'r31-masked-shrink', 'proj-r31-masked-shrink');
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: 'r31_base_A0' });
  dropLinesWith(p4.logPath, 'r31_base_A0');
  getRoomStatus(p4.dbA, p4.rA.room_id);
  getRoomStatus(p4.dbB, p4.rB.room_id);

  // Part 4A (small)
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: `r31_drop_small_${'S'.repeat(60)}` });
  const sizeBeforeShrinkA = getRoomRow(p4.dbA, p4.rA.room_id).room_log_last_size;
  const genBefore4A = readText(p4.logPath).split(/\r?\n/)[0];
  dropLinesWith(p4.logPath, 'r31_drop_small_');
  assert.ok(fs.statSync(p4.logPath).size < sizeBeforeShrinkA);
  seedRoomLogs(p4.dbB, p4.rB.room_id, 6, { actor: 'claude', prefix: 'r31_b_mask1', padLen: 80, padChar: 'M' });
  assert.ok(fs.statSync(p4.logPath).size > sizeBeforeShrinkA + 300);
  assert.equal(readText(p4.logPath).split(/\r?\n/)[0], genBefore4A, 'same gen preserved across foreign masking appends');

  getRoomStatus(p4.dbA, p4.rA.room_id);
  const healed4A = readText(p4.logPath);
  assertOccurrences(healed4A, 'r31_drop_small_', 1);
  for (let i = 0; i < 6; i += 1) assert.equal(countOccurrences(healed4A, `r31_b_mask1_${i}_`), 1, 'foreign masking rows must be preserved');

  // Part 4B (>900B, tail anchor outside head 512B)
  getRoomStatus(p4.dbB, p4.rB.room_id);
  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: `r31_drop_tail_${'T'.repeat(70)}` });
  const sizeBeforeShrinkB = getRoomRow(p4.dbA, p4.rA.room_id).room_log_last_size;
  assert.ok(sizeBeforeShrinkB > 900);
  const genBefore4B = readText(p4.logPath).split(/\r?\n/)[0];
  dropLinesWith(p4.logPath, 'r31_drop_tail_');
  assert.ok(fs.statSync(p4.logPath).size < sizeBeforeShrinkB);
  seedRoomLogs(p4.dbB, p4.rB.room_id, 5, { actor: 'claude', prefix: 'r31_b_mask2', padLen: 90, padChar: 'N' });
  assert.ok(fs.statSync(p4.logPath).size > sizeBeforeShrinkB + 200);
  assert.equal(readText(p4.logPath).split(/\r?\n/)[0], genBefore4B);

  appendRoomLog(p4.dbA, { roomId: p4.rA.room_id, actor: 'codex', kind: 'note', message: 'r31_after_masked_shrink' });
  const healed4B = readText(p4.logPath);
  assertOccurrences(healed4B, ['r31_drop_tail_', 'r31_after_masked_shrink']);
  for (let i = 0; i < 5; i += 1) assert.equal(countOccurrences(healed4B, `r31_b_mask2_${i}_`), 1);
  assert.equal(countRenamesOn(s, p4.logPath, () => getRoomStatus(p4.dbB, p4.rB.room_id)), 0, 'DB B must adopt reconciled file with 0 rewrites');

  // 5. R30 P3-1: O(1) per-renewal hub_meta storage & clean post-commit purge
  const p5 = await openRoom(s, 'r31-o1-lsig.sqlite', 'r31-o1-lsig', 'proj-r31-o1-lsig');
  const clm5 = claimRoomPath(p5.db, { roomId: p5.roomId, pathGlob: 'src/batch.js', ownerAgent: 'codex', ttlMinutes: 20, notes: 'batch renewal O(1) check' });
  p5.db.exec('BEGIN IMMEDIATE;');
  try {
    for (let i = 0; i < 300; i += 1) renewRoomClaim(p5.db, { claimId: clm5.claim_id, ownerAgent: 'codex', ttlMinutes: 21 + i });
    const lsigRows = p5.db.prepare('SELECT key, length(value) AS len FROM hub_meta WHERE key >= ? AND key < ?')
      .all(`room_claim_lsig:${p5.roomId}:`, `room_claim_lsig:${p5.roomId};`);
    assert.equal(lsigRows.length, 300, 'each distinct superseded sig should have its own O(1) key');
    const maxLen = lsigRows.reduce((m, r) => Math.max(m, Number(r.len || 0)), 0);
    assert.ok(maxLen < 400, `each per-sig hub_meta row must stay small (<400B, got ${maxLen})`);
    assert.equal(getMeta(p5.db, `room_claim_legacy_sigs:${p5.roomId}`), undefined, 'monolithic room_claim_legacy_sigs array must not be written by batch renewals');
    p5.db.exec('COMMIT;');
  } catch (e) {
    try { p5.db.exec('ROLLBACK;'); } catch {}
    throw e;
  }
  assert.equal(countRows(p5.db, 'SELECT COUNT(*) AS n FROM hub_meta WHERE key >= ? AND key < ?', `room_claim_lsig:${p5.roomId}:`, `room_claim_lsig:${p5.roomId};`), 0, 'all resolved room_claim_lsig:* rows must be deleted on post-commit CLAIMS.md sync');
  releaseRoomClaim(p5.db, { claimId: clm5.claim_id, ownerAgent: 'codex' });
  assert.equal(/\|\s*active\s*\|/i.test(readText(p5.claimsPath)), false);
}));

test('v3.2 Codex Round 31/32 Adversarial Remediations (4 P2 Fixes)', () => withTestScope('r32-', async (s) => {
  // 1. R31 P2-1: Anchorless upgraded pre-R31 DBs backfill anchor & catch masked shrink
  const p1 = await openSharedPair(s, 'r32-up', 'r32-anchor-upgrade', 'proj-r32-anchor-upgrade');
  appendRoomLog(p1.dbA, { roomId: p1.rA.room_id, actor: 'codex', kind: 'note', message: 'r32_up_seed' });
  dropLinesWith(p1.logPath, 'r32_up_seed');
  getRoomStatus(p1.dbA, p1.rA.room_id);
  getRoomStatus(p1.dbB, p1.rB.room_id);

  appendRoomLog(p1.dbA, { roomId: p1.rA.room_id, actor: 'codex', kind: 'note', message: `r32_up_drop1_${'U'.repeat(60)}` });
  delMeta(p1.dbA, `room_log_anchor:${p1.rA.room_id}`);
  assert.equal(countRenamesOn(s, p1.logPath, () => getRoomStatus(p1.dbA, p1.rA.room_id)), 0, 'establishing missing anchor on intact file needs 0 rewrites');
  assert.ok(getMeta(p1.dbA, `room_log_anchor:${p1.rA.room_id}`), 'getRoomStatus must backfill missing room_log_anchor on upgraded DB');

  const size1A = getRoomRow(p1.dbA, p1.rA.room_id).room_log_last_size;
  const gen1A = readText(p1.logPath).split(/\r?\n/)[0];
  dropLinesWith(p1.logPath, 'r32_up_drop1_');
  assert.ok(fs.statSync(p1.logPath).size < size1A);
  seedRoomLogs(p1.dbB, p1.rB.room_id, 6, { actor: 'claude', prefix: 'r32_b_mask', padLen: 85, padChar: 'M' });
  assert.ok(fs.statSync(p1.logPath).size > size1A + 300);
  assert.equal(readText(p1.logPath).split(/\r?\n/)[0], gen1A);
  getRoomStatus(p1.dbA, p1.rA.room_id);
  assertFileOccurrences(p1.logPath, 'r32_up_drop1_', 1);

  // Subcase 1B: Direct appendRoomLog on anchorless pre-R31 DB
  getRoomStatus(p1.dbB, p1.rB.room_id);
  appendRoomLog(p1.dbA, { roomId: p1.rA.room_id, actor: 'codex', kind: 'note', message: `r32_up_drop2_${'V'.repeat(70)}` });
  const size1B = getRoomRow(p1.dbA, p1.rA.room_id).room_log_last_size;
  delMeta(p1.dbA, `room_log_anchor:${p1.rA.room_id}`);
  dropLinesWith(p1.logPath, 'r32_up_drop2_');
  seedRoomLogs(p1.dbB, p1.rB.room_id, 5, { actor: 'claude', prefix: 'r32_b_mask2', padLen: 90, padChar: 'N' });
  assert.ok(fs.statSync(p1.logPath).size > size1B + 200);
  appendRoomLog(p1.dbA, { roomId: p1.rA.room_id, actor: 'codex', kind: 'note', message: 'r32_direct_append_healed' });
  assertFileOccurrences(p1.logPath, ['r32_up_drop2_', 'r32_direct_append_healed']);
  assert.ok(getMeta(p1.dbA, `room_log_anchor:${p1.rA.room_id}`));

  // 2. R31 P2-2: Partial batch write commits prefix anchor + reconcile_needed = 1
  const p2 = await openRoom(s, 'r32-partial.sqlite', 'r32-partial-batch', 'proj-r32-partial-batch');
  const origAppend = fs.appendFileSync;
  const origStat = fs.statSync;
  const preBatchContent2 = readText(p2.logPath);
  const preBatchSize2 = fs.statSync(p2.logPath).size;

  p2.db.exec('BEGIN IMMEDIATE;');
  appendRoomLog(p2.db, { roomId: p2.roomId, actor: 'codex', kind: 'note', message: 'r32_partial_row_1' });
  appendRoomLog(p2.db, { roomId: p2.roomId, actor: 'codex', kind: 'note', message: 'r32_partial_row_2' });
  const rApp1 = s.patch(fs, 'appendFileSync', function failSecond(p, d, o) {
    if (path.resolve(String(p)) === path.resolve(p2.logPath) && String(d).includes('r32_partial_row_2')) {
      throw Object.assign(new Error('Simulated EBUSY on second batch row'), { code: 'EBUSY' });
    }
    return origAppend.call(this, p, d, o);
  });
  try { p2.db.exec('COMMIT;'); } finally { rApp1(); }

  const prefixSize2 = fs.statSync(p2.logPath).size;
  assert.ok(prefixSize2 > preBatchSize2, 'first batch row must have appended to disk');
  const partialRoomRow2 = getRoomRow(p2.db, p2.roomId);
  assert.equal(partialRoomRow2.room_log_last_size, prefixSize2, 'room_log_last_size must match committed prefix');
  assert.equal(partialRoomRow2.room_log_reconcile_needed, 1, 'partial failure must persist room_log_reconcile_needed=1');
  assert.equal(JSON.parse(getMeta(p2.db, `room_log_anchor:${p2.roomId}`)).size, prefixSize2, 'anchor must track committed prefix size rather than lagging');

  writeText(p2.logPath, preBatchContent2);
  getRoomStatus(p2.db, p2.roomId);
  const recovered2 = readText(p2.logPath);
  assertOccurrences(recovered2, ['r32_partial_row_1', 'r32_partial_row_2']);
  assert.ok(recovered2.indexOf('r32_partial_row_1') < recovered2.indexOf('r32_partial_row_2'));
  assert.equal(countUnsyncedLogs(p2.db, p2.roomId), 0);

  const preFallbackContent2 = readText(p2.logPath);
  p2.db.exec('BEGIN IMMEDIATE;');
  appendRoomLog(p2.db, { roomId: p2.roomId, actor: 'codex', kind: 'note', message: 'r32_partial_row_3' });
  appendRoomLog(p2.db, { roomId: p2.roomId, actor: 'codex', kind: 'note', message: 'r32_partial_row_4' });
  const rApp2 = s.patch(fs, 'appendFileSync', function failFourth(p, d, o) {
    if (path.resolve(String(p)) === path.resolve(p2.logPath) && String(d).includes('r32_partial_row_4')) {
      throw Object.assign(new Error('Simulated EBUSY on 4th row'), { code: 'EBUSY' });
    }
    return origAppend.call(this, p, d, o);
  });
  const rStat2 = s.patch(fs, 'statSync', function failStat(p, o) {
    if (path.resolve(String(p)) === path.resolve(p2.logPath)) {
      throw Object.assign(new Error('Simulated EIO on statSync'), { code: 'EIO' });
    }
    return origStat.call(this, p, o);
  });
  try { p2.db.exec('COMMIT;'); } finally { rApp2(); rStat2(); }
  const fallbackState2 = getRoomRow(p2.db, p2.roomId);
  assert.equal(fallbackState2.room_log_last_size, 0);
  assert.equal(fallbackState2.room_log_reconcile_needed, 1);
  assert.equal(getMeta(p2.db, `room_log_anchor:${p2.roomId}`), undefined);
  writeText(p2.logPath, preFallbackContent2);
  getRoomStatus(p2.db, p2.roomId);
  assertFileOccurrences(p2.logPath, ['r32_partial_row_3', 'r32_partial_row_4']);

  // 3. R31 P2-3: Hot-backup fork prevents two bodies sharing one db_instance_id:id
  const p3 = await openRoom(s, 'r32-orig.sqlite', 'r32-hot-backup', 'proj-r32-hot-backup');
  appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r32_before_backup' });
  const sharedDbId3 = getDbInstanceId(p3.db);
  const backup = createHotBackup(p3.db, { backupDir: path.join(s.tmp.root, 'backups'), keepLast: 5 });
  const origMsg3 = appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r32_orig_diverged_3' });
  s.closeDb(p3.db);

  const db3Restored = s.openDb(backup.backup_path);
  assert.equal(getDbInstanceId(db3Restored), sharedDbId3);
  const restoredMsg3 = appendRoomLog(db3Restored, { roomId: p3.roomId, actor: 'claude', kind: 'note', message: 'r32_restored_authoritative_3' });
  assert.equal(restoredMsg3.id, origMsg3.id);

  const logAfterFork3 = readText(p3.logPath);
  const tag3 = `<!-- room_log_id:${sharedDbId3}:${restoredMsg3.id} -->`;
  assertOccurrences(logAfterFork3, [tag3, 'r32_restored_authoritative_3']);
  assert.ok(logAfterFork3.includes(`r32_orig_diverged_3 <!-- room_log_archived:${sharedDbId3}:${origMsg3.id} -->`), 'diverged prior line should be archived cleanly rather than keeping conflicting tag');
  assert.equal(getRoomRow(db3Restored, p3.roomId).room_log_reconcile_needed, 0);

  writeText(p3.logPath, [
    logAfterFork3.replace(/\r?\n$/, ''),
    `- \`2026-11-29T19:00:00.000Z\` [codex] (note) r32_colliding_dup_3 ${tag3}`,
    `- \`2026-11-29T19:00:01.000Z\` [codex] (note) r32_orphaned_own_99 <!-- room_log_id:${sharedDbId3}:99 -->`,
    '- `2026-11-29T19:00:02.000Z` [claude] (note) r32_foreign_keep_99 <!-- room_log_id:0123456789abcdef:99 -->',
    '',
  ].join('\n'));
  db3Restored.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(p3.roomId);
  getRoomStatus(db3Restored, p3.roomId);
  const cleaned3 = readText(p3.logPath);
  assertOccurrences(cleaned3, { [tag3]: 1, [`<!-- room_log_id:${sharedDbId3}:99 -->`]: 0 });
  assert.ok(cleaned3.includes(`r32_orphaned_own_99 <!-- room_log_archived:${sharedDbId3}:99 -->`));
  assert.ok(cleaned3.includes('r32_foreign_keep_99 <!-- room_log_id:0123456789abcdef:99 -->'), 'foreign tags must remain untouched');
  assert.equal(countRenamesOn(s, p3.logPath, () => getRoomStatus(db3Restored, p3.roomId)), 0, 'clean reconciled log with archived diverged history must adopt with 0 rewrites');

  // 4. R31 P2-4: detectStuckPatterns + approval-gates Unicode & full-path parity
  const db4 = s.openDb(s.dbPath('r32-stuck-unicode.sqlite'));
  const dirEquipeAscii = path.join(s.tmp.ws, 'Equipe');
  const dirEquipeAccent = path.join(s.tmp.ws, 'Équipe');
  const dirAsciiPrimary = path.join(s.tmp.ws, 'ascii-proj');
  const dirAsciiSibling = path.join(s.tmp.ws, 'other-parent', 'ascii-proj');
  const nowIso4 = new Date().toISOString();
  const withinWinIso4 = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const staleIso4 = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const insCompleted4 = db4.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, created_at, updated_at)
    VALUES (?, ?, 'claude', 'implementer', 'claude-cli', 'OK', 'OK', 'completed', ?, ?)
  `);
  db4.exec('BEGIN IMMEDIATE;');
  for (let i = 0; i < 405; i += 1) insCompleted4.run(`t_eq_ascii_${i}`, dirEquipeAscii, nowIso4, nowIso4);
  const insFailed4 = db4.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, error_code, error_message, created_at, updated_at)
    VALUES (?, ?, ?, 'implementer', 'desktop-native', ?, ?, 'failed', ?, ?, ?, ?)
  `);
  for (let i = 1; i <= 3; i += 1) {
    insFailed4.run(`t_eq_acc_${i}`, dirEquipeAccent, 'codex', 'Accent Work', 'Accent Prompt', 'ERR_ACCENT', 'Boom', withinWinIso4, withinWinIso4);
    insFailed4.run(`t_asc_1_${i}`, dirAsciiPrimary, 'dsh', `Ascii1 ${i}`, `P1 ${i}`, 'ERR_ASCII_1', 'Fail1', withinWinIso4, withinWinIso4);
    insFailed4.run(`t_asc_2_${i}`, dirAsciiSibling, 'claude', `Ascii2 ${i}`, `P2 ${i}`, 'ERR_ASCII_2', 'Fail2', withinWinIso4, withinWinIso4);
  }
  db4.exec('COMMIT;');
  insertRawTask(db4, { taskId: 't_eq_run_1', projectDir: dirEquipeAccent, member: 'codex', channel: 'desktop-native', title: 'Running', prompt: 'Running', state: 'running', now: nowIso4 });
  insertRawTask(db4, { taskId: 't_asc_stall_1', projectDir: dirAsciiPrimary, member: 'dsh', role: 'tester', title: 'Stalled', prompt: 'Stalled', state: 'running', now: staleIso4 });

  const intentAsc = upsertExplorationNode(db4, { missionId: 'mis_r32_asc', project: 'ascii-proj', kind: 'intent', title: 'ASCII intent churn' });
  for (let i = 0; i < 3; i += 1) claimIntent(db4, { nodeId: intentAsc.node_id, ownerAgent: 'dsh', ttlMinutes: 10 });

  for (const qProj of ['Équipe', 'équipe', 'E\u0301quipe', dirEquipeAccent]) {
    const rep = detectStuckPatterns(db4, { project: qProj });
    assert.equal(rep.stuck, true, `query "${qProj}" should detect stuck patterns`);
    const errPat = rep.patterns.find((p) => p.type === 'repeated_error_loop' && p.signature === 'ERR_ACCENT');
    assert.ok(errPat, `query "${qProj}" should find ERR_ACCENT loop`);
    assert.equal(errPat.count, 3);
  }
  assert.equal(detectStuckPatterns(db4, { project: 'Equipe' }).stuck, false, 'ASCII "Equipe" must not match accented "Équipe"');

  const fullPathRep = detectStuckPatterns(db4, { project: dirAsciiPrimary });
  assert.equal(fullPathRep.stuck, true);
  const fullTypes = new Set(fullPathRep.patterns.map((p) => p.type));
  for (const t of ['repeated_error_loop', 'silent_stall', 'intent_churn']) assert.ok(fullTypes.has(t));
  assert.equal(fullPathRep.patterns.some((p) => p.signature === 'ERR_ASCII_2'), false, 'full-path filter must exclude sibling project sharing the same basename');

  for (const [cfg, code] of [
    [{ name: 'R32 Stuck', kind: 'stuck_brake', scopeProject: 'Équipe', targetPattern: '*', effect: 'deny' }, 'STUCK_BRAKE_DENIED'],
    [{ name: 'R32 Fanout', kind: 'fanout_brake', scopeProject: 'équipe', threshold: 1, effect: 'deny' }, 'FANOUT_BRAKE_DENIED'],
    [{ name: 'R32 Retry', kind: 'retry_brake', scopeProject: 'Équipe', threshold: 3, effect: 'deny' }, 'RETRY_BRAKE_DENIED'],
  ]) {
    const br = saveExecutionBrake(db4, cfg);
    assert.equal(evaluateExecutionGates(db4, { actionType: 'task_dispatch', member: 'codex', projectDir: dirEquipeAccent, title: 'x', prompt: 'x' }).code, code);
    deleteExecutionBrake(db4, br.brake_id);
  }
}));

test('v3.2 Codex Round 32/33 Adversarial Remediations (4 P2 + 2 P3 Fixes)', () => withTestScope('r33-', async (s) => {
  // 1. R32 P2-1: Full-batch success followed by final statSync EBUSY clears stale size/anchor
  const p1 = await openRoom(s, 'r33-stat-err.sqlite', 'r33-stat-err', 'proj-r33-single-stat-err');
  const preContent1 = readText(p1.logPath);
  const preSize1 = fs.statSync(p1.logPath).size;
  const origAppend = fs.appendFileSync;
  const origStat = fs.statSync;
  let sawAppend1 = false;
  const rApp1 = s.patch(fs, 'appendFileSync', function spyAppend(p, d, o) {
    if (path.resolve(String(p)) === path.resolve(p1.logPath) && String(d).includes('r33_single_row_stat_fail')) sawAppend1 = true;
    return origAppend.call(this, p, d, o);
  });
  const rStat1 = s.patch(fs, 'statSync', function failFinalStat(p, o) {
    if (sawAppend1 && path.resolve(String(p)) === path.resolve(p1.logPath)) {
      throw Object.assign(new Error('Simulated final EBUSY on statSync'), { code: 'EBUSY' });
    }
    return origStat.call(this, p, o);
  });
  try {
    appendRoomLog(p1.db, { roomId: p1.roomId, actor: 'codex', kind: 'note', message: 'r33_single_row_stat_fail' });
  } finally { rApp1(); rStat1(); }

  assert.equal(sawAppend1, true);
  assert.ok(fs.statSync(p1.logPath).size > preSize1);
  const rowAfterStatErr = getRoomRow(p1.db, p1.roomId);
  assert.equal(rowAfterStatErr.room_log_last_size, 0, 'stale pre-batch baseline must be cleared on final metadata failure');
  assert.equal(rowAfterStatErr.room_log_reconcile_needed, 1, 'reconcile_needed=1 must be persisted on final metadata failure');
  assert.equal(getMeta(p1.db, `room_log_anchor:${p1.roomId}`), undefined);

  writeText(p1.logPath, preContent1);
  getRoomStatus(p1.db, p1.roomId);
  assertFileOccurrences(p1.logPath, 'r33_single_row_stat_fail', 1);
  assert.equal(countUnsyncedLogs(p1.db, p1.roomId), 0);

  // 2. R32 P2-2: Hot-backup cross-room global ID reuse archives conflicting own tag
  const db2Orig = s.openDb(s.dbPath('r33-fork-orig.sqlite'));
  const proj2A = s.mkProj('proj-r33-fork-a');
  const proj2B = s.mkProj('proj-r33-fork-b');
  const r2A = await createRoom(db2Orig, { name: 'r33-fork-a', projectDir: proj2A, workspaceRoot: s.tmp.ws });
  const r2B = await createRoom(db2Orig, { name: 'r33-fork-b', projectDir: proj2B, workspaceRoot: s.tmp.ws });
  const logPath2A = path.join(realpath(proj2A), 'ROOM-LOG.md');
  const logPath2B = path.join(realpath(proj2B), 'ROOM-LOG.md');
  const sharedDbId2 = getDbInstanceId(db2Orig);
  const bak2 = createHotBackup(db2Orig, { backupDir: path.join(s.tmp.root, 'backups-r33'), keepLast: 5 });

  const origA = appendRoomLog(db2Orig, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_orig_roomA_before_restore' });
  s.closeDb(db2Orig);

  const db2Rest1 = s.openDb(bak2.backup_path);
  assert.equal(getDbInstanceId(db2Rest1), sharedDbId2);
  const restB = appendRoomLog(db2Rest1, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r33_restored_roomB_takes_id' });
  assert.equal(restB.id, origA.id);
  const restA = appendRoomLog(db2Rest1, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_restored_roomA_next_id' });
  assert.ok(restA.id > restB.id);

  const content2A = readText(logPath2A);
  assertOccurrences(content2A, { [`<!-- room_log_id:${sharedDbId2}:${origA.id} -->`]: 0, [`<!-- room_log_id:${sharedDbId2}:${restA.id} -->`]: 1 });
  assert.ok(content2A.includes(`r33_orig_roomA_before_restore <!-- room_log_archived:${sharedDbId2}:${origA.id} -->`));
  assertFileOccurrences(logPath2B, `<!-- room_log_id:${sharedDbId2}:${restB.id} -->`, 1);

  // Subcase 2B: getRoomStatus(restoredDb, roomA) without prior append on A also archives collision
  const bak2b = createHotBackup(db2Rest1, { backupDir: path.join(s.tmp.root, 'backups-r33-b'), keepLast: 5 });
  const origA2 = appendRoomLog(db2Rest1, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r33_orig_roomA_sub2' });
  s.closeDb(db2Rest1);

  const db2Rest2 = s.openDb(bak2b.backup_path);
  const restB2 = appendRoomLog(db2Rest2, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r33_restored_roomB_takes_sub2' });
  assert.equal(restB2.id, origA2.id);
  getRoomStatus(db2Rest2, r2A.room_id);
  const content2A2 = readText(logPath2A);
  assertOccurrences(content2A2, `<!-- room_log_id:${sharedDbId2}:${origA2.id} -->`, 0);
  assert.ok(content2A2.includes(`r33_orig_roomA_sub2 <!-- room_log_archived:${sharedDbId2}:${origA2.id} -->`));

  // 3, 4, 5. R32 P2-3, P2-4 & R32 P3-1: intent_claimed starvation, sibling dir disambiguation & listExecutionBrakes Unicode parity
  const db3 = s.openDb(s.dbPath('r33-stuck-gates.sqlite'));
  const parentAEquipe = path.join(s.tmp.ws, 'parent-a', 'Équipe');
  const parentBEquipe = path.join(s.tmp.ws, 'parent-b', 'Équipe');
  const targetChurnProj = 'target-churn-r33';

  const targetIntent = upsertExplorationNode(db3, { missionId: 'mis_r33_churn', project: targetChurnProj, kind: 'intent', title: 'Target intent under high noise' });
  for (let i = 0; i < 3; i += 1) claimIntent(db3, { nodeId: targetIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });
  const noisyIntent = upsertExplorationNode(db3, { missionId: 'mis_r33_noise', project: 'other-noisy-r33', kind: 'intent', title: 'Noisy unrelated intent' });

  const baseMs = Date.now() + 1000;
  const insEv3 = db3.prepare('INSERT INTO events (event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?)');
  db3.exec('BEGIN IMMEDIATE;');
  for (let i = 0; i < 450; i += 1) {
    insEv3.run('graph.intent_claimed', 'claude', JSON.stringify({ node_id: noisyIntent.node_id, mission_id: 'mis_r33_noise' }), new Date(baseMs + i).toISOString());
  }
  db3.exec('COMMIT;');

  const targetChurnPat = detectStuckPatterns(db3, { project: targetChurnProj }).patterns.find((p) => p.type === 'intent_churn' && p.node_id === targetIntent.node_id);
  assert.ok(targetChurnPat, 'target intent_churn must not be drowned out by >400 newer events in other projects');
  assert.equal(targetChurnPat.count, 3);

  const nowIso3 = new Date().toISOString();
  insertRawTask(db3, { taskId: 't_r33_sib_linked', projectDir: parentAEquipe, member: 'codex', channel: 'desktop-native', title: 'Sib A', prompt: 'Sib A', state: 'completed', now: nowIso3 });
  const linkedSibIntent = upsertExplorationNode(db3, { missionId: 'mis_r33_sib1', project: 'Équipe', kind: 'intent', title: 'Sibling A linked intent', linkedTaskId: 't_r33_sib_linked' });
  const metaSibIntent = upsertExplorationNode(db3, { missionId: 'mis_r33_sib2', project: 'Équipe', kind: 'intent', title: 'Sibling A meta intent' });
  db3.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, meta_json, created_at, updated_at)
    VALUES ('t_r33_sib_meta', ?, 'codex', 'implementer', 'desktop-native', 'Sib A Meta', 'Sib A Meta', 'completed', ?, ?, ?)
  `).run(parentAEquipe, JSON.stringify({ intent_id: metaSibIntent.node_id }), nowIso3, nowIso3);

  for (let i = 0; i < 3; i += 1) {
    claimIntent(db3, { nodeId: linkedSibIntent.node_id, ownerAgent: 'codex', ttlMinutes: 10 });
    claimIntent(db3, { nodeId: metaSibIntent.node_id, ownerAgent: 'claude', ttlMinutes: 10 });
  }
  const sibARep = detectStuckPatterns(db3, { project: parentAEquipe });
  assert.equal(sibARep.stuck, true);
  assert.ok(sibARep.patterns.some((p) => p.type === 'intent_churn' && p.node_id === linkedSibIntent.node_id));
  assert.ok(sibARep.patterns.some((p) => p.type === 'intent_churn' && p.node_id === metaSibIntent.node_id));
  assert.equal(detectStuckPatterns(db3, { project: parentBEquipe }).stuck, false, 'sibling parentB/Équipe must NOT inherit parentA/Équipe basename intents');

  const accBrake = saveExecutionBrake(db3, { name: 'R33 Accent List', kind: 'risk_gate', scopeProject: 'Équipe', targetPattern: '*', effect: 'require_approval' });
  for (const q of ['Équipe', 'équipe', 'E\u0301quipe', parentAEquipe]) {
    const listed = listExecutionBrakes(db3, { project: q });
    assert.equal(listed.length, 1, `listExecutionBrakes({ project: "${q}" }) must match Équipe`);
    assert.equal(listed[0].brake_id, accBrake.brake_id);
  }
  assert.equal(listExecutionBrakes(db3, { project: 'Equipe' }).length, 0);

  // 6. R32 P3-2: Intact headerless ROOM-LOG.md backfills anchor with 0 rewrites
  const p6 = await openSharedPair(s, 'r33-hl', 'r33-hl-adopt', 'proj-r33-headerless-adopt');
  appendRoomLog(p6.dbA, { roomId: p6.rA.room_id, actor: 'codex', kind: 'note', message: `r33_hl_row_${'H'.repeat(60)}` });
  assert.equal(/^<!-- room_log_gen:/.test(readText(p6.logPath)), false, 'cleanly created file starts headerless');

  delMeta(p6.dbA, `room_log_anchor:${p6.rA.room_id}`);
  assert.equal(countRenamesOn(s, p6.logPath, () => getRoomStatus(p6.dbA, p6.rA.room_id)), 0, 'intact headerless file must adopt with 0 rewrites during anchor backfill');
  assert.ok(getMeta(p6.dbA, `room_log_anchor:${p6.rA.room_id}`), 'room_log_anchor must be backfilled on headerless adoption');

  const size6Before = getRoomRow(p6.dbA, p6.rA.room_id).room_log_last_size;
  dropLinesWith(p6.logPath, 'r33_hl_row_');
  seedRoomLogs(p6.dbB, p6.rB.room_id, 6, { actor: 'claude', prefix: 'r33_hl_mask', padLen: 85, padChar: 'M' });
  assert.ok(fs.statSync(p6.logPath).size > size6Before + 200);
  getRoomStatus(p6.dbA, p6.rA.room_id);
  assertFileOccurrences(p6.logPath, 'r33_hl_row_', 1);
}));

test('v3.2 Codex Round 33/34 Adversarial Remediations (3 P2 + 2 P3 Fixes)', () => withTestScope('r34-', async (s) => {
  // 1. R33 P2-1: Same-DB multiple rooms sharing projectDir preserve each other's rows cleanly
  const proj1 = s.mkProj('proj-r34-shared-dir');
  const proj1c = s.mkProj('proj-r34-other-dir');
  const db1 = s.openDb(s.dbPath('r34-shared-dir.sqlite'));
  const db1Id = getDbInstanceId(db1);
  const r1A = await createRoom(db1, { name: 'r34-sib-a', projectDir: proj1, workspaceRoot: s.tmp.ws });
  const r1B = await createRoom(db1, { name: 'r34-sib-b', projectDir: proj1, workspaceRoot: s.tmp.ws });
  const msg1A = appendRoomLog(db1, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r34_sib_room_A' });
  const msg1B = appendRoomLog(db1, { roomId: r1B.room_id, actor: 'claude', kind: 'note', message: 'r34_sib_room_B' });
  const logPath1 = path.join(realpath(proj1), 'ROOM-LOG.md');

  assert.equal(countRenamesOn(s, logPath1, () => {
    for (let i = 0; i < 4; i += 1) getRoomStatus(db1, i % 2 === 0 ? r1A.room_id : r1B.room_id);
  }), 0, 'alternating status checks on same-DB shared-dir rooms must rewrite 0 times');
  const logAfterAlt1 = readText(logPath1);
  assert.equal(logAfterAlt1.includes('room_log_archived'), false, 'valid sibling rows in shared dir must never be archived');
  assertOccurrences(logAfterAlt1, [`<!-- room_log_id:${db1Id}:${msg1A.id} -->`, `<!-- room_log_id:${db1Id}:${msg1B.id} -->`]);

  const r1C = await createRoom(db1, { name: 'r34-other-dir', projectDir: proj1c, workspaceRoot: s.tmp.ws });
  const bak1 = createHotBackup(db1, { backupDir: path.join(s.tmp.root, 'bak-r34-1'), keepLast: 5 });
  const origAExtra = appendRoomLog(db1, { roomId: r1A.room_id, actor: 'codex', kind: 'note', message: 'r34_cross_dir_orig_A' });
  s.closeDb(db1);

  const db1Rest = s.openDb(bak1.backup_path);
  const restC = appendRoomLog(db1Rest, { roomId: r1C.room_id, actor: 'claude', kind: 'note', message: 'r34_cross_dir_takes_id' });
  assert.equal(restC.id, origAExtra.id);
  getRoomStatus(db1Rest, r1A.room_id);
  const logAfterCross1 = readText(logPath1);
  assertOccurrences(logAfterCross1, `<!-- room_log_id:${db1Id}:${origAExtra.id} -->`, 0);
  assert.ok(logAfterCross1.includes(`r34_cross_dir_orig_A <!-- room_log_archived:${db1Id}:${origAExtra.id} -->`));

  // 2. R33 P2-2: Unicode U+2028 / U+2029 parse cleanly without duplicating IDs or missing fork collisions
  const proj2 = s.mkProj('proj-r34-u2028');
  const proj2B = s.mkProj('proj-r34-u2028-b');
  const db2 = s.openDb(s.dbPath('r34-u2028.sqlite'));
  const db2Id = getDbInstanceId(db2);
  const r2 = await createRoom(db2, { name: 'r34-u2028', projectDir: proj2, workspaceRoot: s.tmp.ws });
  const r2B = await createRoom(db2, { name: 'r34-u2028-b', projectDir: proj2B, workspaceRoot: s.tmp.ws });
  const logPath2 = path.join(realpath(proj2), 'ROOM-LOG.md');
  const u2028Msg = appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r34_ls_\u2028_ps_\u2029_payload' });
  const uTag2 = `<!-- room_log_id:${db2Id}:${u2028Msg.id} -->`;
  for (let i = 0; i < 2; i += 1) {
    db2.prepare('UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = ?').run(r2.room_id);
    getRoomStatus(db2, r2.room_id);
    assertFileOccurrences(logPath2, uTag2, 1);
  }
  const bak2 = createHotBackup(db2, { backupDir: path.join(s.tmp.root, 'bak-r34-2'), keepLast: 5 });
  const uForkMsg = appendRoomLog(db2, { roomId: r2.room_id, actor: 'codex', kind: 'note', message: 'r34_fork_u2028_\u2028_orig' });
  s.closeDb(db2);

  const db2Rest = s.openDb(bak2.backup_path);
  const bSteal2 = appendRoomLog(db2Rest, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r34_b_steal_u2028_id' });
  assert.equal(bSteal2.id, uForkMsg.id);
  getRoomStatus(db2Rest, r2.room_id);
  const logAfterFork2 = readText(logPath2);
  assertOccurrences(logAfterFork2, `<!-- room_log_id:${db2Id}:${uForkMsg.id} -->`, 0);
  assert.ok(logAfterFork2.includes(`r34_fork_u2028_\u2028_orig <!-- room_log_archived:${db2Id}:${uForkMsg.id} -->`));

  // 3. R33 P2-3: >1000 sibling same-basename candidates must not starve target project
  const db3 = s.openDb(s.dbPath('r34-team-pag.sqlite'));
  const parentATeam = path.join(s.tmp.ws, 'sib-a', 'Team');
  const parentBTeam = path.join(s.tmp.ws, 'sib-b', 'Team');
  const baseMs3 = Date.now() - 10000;
  const oldIso3 = new Date(baseMs3).toISOString();
  insertRawTask(db3, { taskId: 't_r34_team_a', projectDir: parentATeam, member: 'codex', channel: 'desktop-native', title: 'Team A', prompt: 'Team A', state: 'completed', now: oldIso3 });
  insertRawTask(db3, { taskId: 't_r34_team_b', projectDir: parentBTeam, member: 'claude', channel: 'claude-cli', title: 'Team B', prompt: 'Team B', state: 'completed', now: oldIso3 });

  const intentTeamA = upsertExplorationNode(db3, { missionId: 'mis_r34_team_a', project: 'Team', kind: 'intent', title: 'Older Team A intent', linkedTaskId: 't_r34_team_a' });
  for (let i = 0; i < 3; i += 1) claimIntent(db3, { nodeId: intentTeamA.node_id, ownerAgent: 'codex', ttlMinutes: 10 });

  const insExp3 = db3.prepare(`
    INSERT INTO exploration_nodes (node_id, mission_id, project, kind, title, status, linked_task_id, meta_json, created_at, updated_at)
    VALUES (?, 'mis_r34_team_b', 'Team', 'intent', ?, 'open', 't_r34_team_b', '{}', ?, ?)
  `);
  db3.exec('BEGIN IMMEDIATE;');
  for (let i = 0; i < 1050; i += 1) {
    const ts = new Date(baseMs3 + 5000 + Math.floor(i / 10)).toISOString();
    insExp3.run(`node_r34_b_${String(i).padStart(4, '0')}`, `Noisy Team B ${i}`, ts, ts);
  }
  db3.exec('COMMIT;');

  const foundTeamA = detectStuckPatterns(db3, { project: parentATeam }).patterns.find((p) => p.type === 'intent_churn' && p.node_id === intentTeamA.node_id);
  assert.ok(foundTeamA, 'keyset pagination must find Team A intent behind 1050 newer sibling Team B intents');
  assert.equal(foundTeamA.count, 3);
  assert.equal(detectStuckPatterns(db3, { project: parentBTeam }).patterns.some((p) => p.node_id === intentTeamA.node_id), false, 'Team B query must still exclude Team A intent');

  // 4. R33 P3-1: Identical verbatim duplicate tagged row coalesces on getRoomStatus & appendRoomLog
  const p4 = await openRoom(s, 'r34-dup.sqlite', 'r34-dup', 'proj-r34-verbatim-dup');
  const db4Id = getDbInstanceId(p4.db);
  const targetMsg4 = appendRoomLog(p4.db, { roomId: p4.roomId, actor: 'codex', kind: 'note', message: 'r34_dup_victim_row' });
  seedRoomLogs(p4.db, p4.roomId, 15, { prefix: 'r34_pad', padLen: 400, padChar: 'P', tx: true });
  assert.ok(fs.statSync(p4.logPath).size > 6000);

  const dupTag4 = `<!-- room_log_id:${db4Id}:${targetMsg4.id} -->`;
  const victimLine4 = readText(p4.logPath).split(/\r?\n/).find((l) => l.includes(dupTag4));
  assert.ok(victimLine4);

  fs.appendFileSync(p4.logPath, `${victimLine4}\n`, 'utf8');
  assertFileOccurrences(p4.logPath, dupTag4, 2);
  getRoomStatus(p4.db, p4.roomId);
  assertFileOccurrences(p4.logPath, dupTag4, 1);

  fs.appendFileSync(p4.logPath, `${victimLine4}\n`, 'utf8');
  appendRoomLog(p4.db, { roomId: p4.roomId, actor: 'claude', kind: 'note', message: 'r34_after_verbatim_dup' });
  assertFileOccurrences(p4.logPath, [dupTag4, 'r34_after_verbatim_dup']);

  // 5. R33 P3-2: Read-only getRoomStatus persists verified scan watermark on >100KB shared log
  const p5 = await openSharedPair(s, 'r34-wm', 'r34-scan-wm', 'proj-r34-scan-watermark');
  const db5AId = getDbInstanceId(p5.dbA);
  getRoomStatus(p5.dbA, p5.rA.room_id);
  seedRoomLogs(p5.dbB, p5.rB.room_id, 180, { actor: 'claude', prefix: 'r34_wm_grow', padLen: 550, padChar: 'G', tx: true });
  assert.ok(fs.statSync(p5.logPath).size > 100000);

  const call1 = measureFileReads(s, p5.logPath, () => getRoomStatus(p5.dbA, p5.rA.room_id));
  const call2 = measureFileReads(s, p5.logPath, () => getRoomStatus(p5.dbA, p5.rA.room_id));
  const call3 = measureFileReads(s, p5.logPath, () => getRoomStatus(p5.dbA, p5.rA.room_id));
  assert.ok(call1.readBytes > 100000, 'first observer pass should scan newly grown >100KB suffix once');
  assert.equal(call1.renames, 0);
  assert.equal(call1.readFileCalls, 0);
  for (const [label, c] of [['2nd', call2], ['3rd', call3]]) {
    assert.ok(c.readBytes <= 4096, `${label} steady check must be bounded <=4096B (got ${c.readBytes})`);
    assert.equal(c.readFileCalls, 0);
    assert.equal(c.renames, 0);
  }

  const aInitTag5 = `<!-- room_log_id:${db5AId}:1 -->`;
  const aInitLine5 = readText(p5.logPath).split(/\r?\n/).find((l) => l.includes(aInitTag5));
  assert.ok(aInitLine5);
  fs.appendFileSync(p5.logPath, `${aInitLine5}\n`, 'utf8');
  getRoomStatus(p5.dbA, p5.rA.room_id);
  assertFileOccurrences(p5.logPath, aInitTag5, 1);
}));

test('v3.2 Codex Round 34/35 Adversarial Remediations (2 P2 + 2 P3 Fixes)', () => withTestScope('collabhub-v32-r35-', async (s) => {
  // 1. R34 P2-1: CLAIMS.md preserves same-DB sibling rooms sharing projectDir
  const proj1 = s.mkProj('proj-r35-claims-shared');
  const db1 = s.openDb(s.dbPath('r35-p21.sqlite'));
  const db1Foreign = s.openDb(s.dbPath('r35-p21-foreign.sqlite'));
  const r1A = await createRoom(db1, { name: 'r35-shared-a', projectDir: proj1, workspaceRoot: s.tmp.ws });
  const r1B = await createRoom(db1, { name: 'r35-shared-b', projectDir: proj1, workspaceRoot: s.tmp.ws });
  const r1F = await createRoom(db1Foreign, { name: 'r35-shared-foreign', projectDir: proj1, workspaceRoot: s.tmp.ws });
  const claimsPath1 = path.join(realpath(proj1), 'CLAIMS.md');

  claimRoomPath(db1, { roomId: r1A.room_id, ownerAgent: 'codex', pathGlob: 'src/alpha.mjs' });
  claimRoomPath(db1, { roomId: r1B.room_id, ownerAgent: 'claude', pathGlob: 'src/beta.mjs' });
  claimRoomPath(db1Foreign, { roomId: r1F.room_id, ownerAgent: 'dsh', pathGlob: 'src/foreign.mjs' });

  assertIncludesAll(readText(claimsPath1), ['src/alpha.mjs', 'src/beta.mjs', 'src/foreign.mjs']);

  assert.equal(countRenamesOn(s, claimsPath1, () => {
    getRoomStatus(db1, r1A.room_id);
    getRoomStatus(db1, r1B.room_id);
    getRoomStatus(db1, r1A.room_id);
  }), 0, 'alternating getRoomStatus across same-dir siblings must perform 0 CLAIMS.md rewrites');
  assertIncludesAll(readText(claimsPath1), ['src/alpha.mjs', 'src/beta.mjs', 'src/foreign.mjs']);

  fs.unlinkSync(claimsPath1);
  getRoomStatus(db1, r1A.room_id);
  const restoredClaims1 = readText(claimsPath1);
  assert.ok(restoredClaims1.includes('src/alpha.mjs'));
  assert.ok(restoredClaims1.includes('src/beta.mjs'));

  releaseRoomClaim(db1, { roomId: r1A.room_id, pathGlob: 'src/alpha.mjs', ownerAgent: 'codex' });
  const afterReleaseClaims1 = readText(claimsPath1);
  assert.ok(afterReleaseClaims1.includes('src/beta.mjs'));
  assert.match(afterReleaseClaims1, /`src\/alpha\.mjs` \| `codex` \| [^|]+ \| released \|/);

  // 2. R34 P2-2: Rebinding B off shared dir1 archives B tags & strips B claims from dir1
  const dir1 = s.mkProj('proj-r35-rebind-1');
  const dir2 = s.mkProj('proj-r35-rebind-2');
  const db2 = s.openDb(s.dbPath('r35-p22.sqlite'));
  const db2Id = getDbInstanceId(db2);
  const r2A = await createRoom(db2, { name: 'r35-rebind-a', projectDir: dir1, workspaceRoot: s.tmp.ws });
  const r2B = await createRoom(db2, { name: 'r35-rebind-b', projectDir: dir1, workspaceRoot: s.tmp.ws });
  const bRow = appendRoomLog(db2, { roomId: r2B.room_id, actor: 'claude', kind: 'note', message: 'r35_b_moved_log' });
  seedRoomLogs(db2, r2A.room_id, 32, { prefix: 'r35_a_pad', padLen: 200, padChar: 'A', tx: true });
  claimRoomPath(db2, { roomId: r2A.room_id, ownerAgent: 'codex', pathGlob: 'src/stay.mjs' });
  claimRoomPath(db2, { roomId: r2B.room_id, ownerAgent: 'claude', pathGlob: 'src/move.mjs' });

  const realDir1 = realpath(dir1);
  const realDir2 = realpath(dir2);
  const dir1LogPath = path.join(realDir1, 'ROOM-LOG.md');
  const dir2LogPath = path.join(realDir2, 'ROOM-LOG.md');
  const bLiveTag = `<!-- room_log_id:${db2Id}:${bRow.id} -->`;
  const bArchivedTag = `<!-- room_log_archived:${db2Id}:${bRow.id} -->`;

  await createRoom(db2, { name: 'r35-rebind-b', projectDir: dir2, workspaceRoot: s.tmp.ws });
  assertFileOccurrences(dir1LogPath, { [bLiveTag]: 0, [bArchivedTag]: 1, r35_a_pad_31: 1 });
  assertFileOccurrences(dir2LogPath, bLiveTag, 1);

  const dir1ClaimsAfterRebind = readText(path.join(realDir1, 'CLAIMS.md'));
  const dir2ClaimsAfterRebind = readText(path.join(realDir2, 'CLAIMS.md'));
  assert.ok(dir1ClaimsAfterRebind.includes('src/stay.mjs'));
  assert.equal(dir1ClaimsAfterRebind.includes('src/move.mjs'), false, 'old shared dir CLAIMS.md must drop moved claim');
  assert.ok(dir2ClaimsAfterRebind.includes('src/move.mjs'));
  assert.equal(dir2ClaimsAfterRebind.includes('src/stay.mjs'), false);

  getRoomStatus(db2, r2A.room_id);
  appendRoomLog(db2, { roomId: r2A.room_id, actor: 'codex', kind: 'note', message: 'r35_a_after_b_move' });
  assertFileOccurrences(dir1LogPath, { [bLiveTag]: 0, [bArchivedTag]: 1, r35_a_after_b_move: 1 });

  const dirSolo1 = s.mkProj('proj-r35-solo-1');
  const dirSolo2 = s.mkProj('proj-r35-solo-2');
  const rSolo = await createRoom(db2, { name: 'r35-solo-move', projectDir: dirSolo1, workspaceRoot: s.tmp.ws });
  const soloRow = appendRoomLog(db2, { roomId: rSolo.room_id, actor: 'codex', kind: 'note', message: 'r35_solo_moved' });
  claimRoomPath(db2, { roomId: rSolo.room_id, ownerAgent: 'codex', pathGlob: 'src/solo-move.mjs' });
  await createRoom(db2, { name: 'r35-solo-move', projectDir: dirSolo2, workspaceRoot: s.tmp.ws });
  assertFileOccurrences(path.join(realpath(dirSolo1), 'ROOM-LOG.md'), {
    [`<!-- room_log_id:${db2Id}:${soloRow.id} -->`]: 0,
    [`<!-- room_log_archived:${db2Id}:${soloRow.id} -->`]: 1,
  });
  assert.equal(readText(path.join(realpath(dirSolo1), 'CLAIMS.md')).includes('src/solo-move.mjs'), false);
  assertFileOccurrences(path.join(realpath(dirSolo2), 'ROOM-LOG.md'), `<!-- room_log_id:${db2Id}:${soloRow.id} -->`, 1);

  // 3. R34 P3-1: Split-write trailing half-line cannot advance verified scan watermark past newline
  const p3 = await openRoom(s, 'r35-p31.sqlite', 'r35-split', 'proj-r35-split-line');
  const db3Id = getDbInstanceId(p3.db);
  const target3 = appendRoomLog(p3.db, { roomId: p3.roomId, actor: 'codex', kind: 'note', message: 'r35_split_victim_row' });
  seedRoomLogs(p3.db, p3.roomId, 15, { prefix: 'r35_pad', padLen: 400, padChar: 'S', tx: true });
  const dupTag3 = `<!-- room_log_id:${db3Id}:${target3.id} -->`;
  const victimLine3 = readText(p3.logPath).split(/\r?\n/).find((l) => l.includes(dupTag3));
  assert.ok(victimLine3);

  const cutAt = Math.max(10, victimLine3.indexOf('<!-- room_log_id:') - 8);
  const half1 = victimLine3.slice(0, cutAt);
  const half2 = `${victimLine3.slice(cutAt)}\n`;

  fs.appendFileSync(p3.logPath, half1, 'utf8');
  getRoomStatus(p3.db, p3.roomId);
  assert.equal(getMeta(p3.db, `room_log_verified_scan:${p3.roomId}`), undefined);
  fs.appendFileSync(p3.logPath, half2, 'utf8');
  getRoomStatus(p3.db, p3.roomId);
  assertFileOccurrences(p3.logPath, dupTag3, 1);

  const foreignLines = `${Array.from({ length: 160 }, (_, idx) => `- \`2026-11-29T00:00:00.000Z\` [foreign] (note) f_${idx}_${'F'.repeat(600)}`).join('\n')}\n`;
  fs.appendFileSync(p3.logPath, foreignLines + half1, 'utf8');
  getRoomStatus(p3.db, p3.roomId);
  const rawScan3 = getMeta(p3.db, `room_log_verified_scan:${p3.roomId}`);
  assert.ok(rawScan3, 'complete 100KB foreign suffix before trailing half-line should record bounded scan watermark');
  const parsedScan3 = JSON.parse(rawScan3);
  assert.equal(parsedScan3.size, fs.statSync(p3.logPath).size - Buffer.byteLength(half1, 'utf8'));
  assert.equal(fs.readFileSync(p3.logPath)[parsedScan3.size - 1], 0x0a);

  fs.appendFileSync(p3.logPath, half2, 'utf8');
  getRoomStatus(p3.db, p3.roomId);
  assertFileOccurrences(p3.logPath, dupTag3, 1);

  // 4. R34 P3-2: Zero realpathSync calls on 80 unrelated rooms during appendRoomLog / claimRoomPath / reconcile
  const db4 = s.openDb(s.dbPath('r35-p32.sqlite'));
  const projTarget = s.mkProj('proj-r35-target');
  const targetRoom = await createRoom(db4, { name: 'r35-target', projectDir: projTarget, workspaceRoot: s.tmp.ws });
  const targetLogPath = path.join(realpath(projTarget), 'ROOM-LOG.md');

  const unrelatedDirs = new Set();
  for (let i = 0; i < 80; i += 1) {
    const tag = String(i).padStart(2, '0');
    const uDir = s.mkProj(`proj-r35-unrel-${tag}`);
    await createRoom(db4, { name: `r35-unrel-${tag}`, projectDir: uDir, workspaceRoot: s.tmp.ws });
    unrelatedDirs.add(canonKey(realpath(uDir)));
  }

  const unrelatedHits = collectUnrelatedRealpathHits(s, unrelatedDirs, () => {
    appendRoomLog(db4, { roomId: targetRoom.room_id, actor: 'codex', kind: 'note', message: 'r35_zero_unrelated_realpath' });
    claimRoomPath(db4, { roomId: targetRoom.room_id, ownerAgent: 'codex', pathGlob: 'src/zero-scan.mjs' });
    fs.unlinkSync(targetLogPath);
    getRoomStatus(db4, targetRoom.room_id);
    assert.ok(fs.existsSync(targetLogPath));
  });
  assert.deepEqual(unrelatedHits, [], 'normal append/claim/reconcile must perform 0 realpathSync calls on 80 unrelated rooms');
}));
