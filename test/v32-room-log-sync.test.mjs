/**
 * CollabHub v3.2 — Codex Rounds 8/9–20/21 Adversarial Remediations:
 * Cross-process mail/room lease guards, token-verified Mail recovery, outer TX defer &
 * SAVEPOINT rollback, ROOM-LOG.md & CLAIMS.md atomic sync, legacy room upgrades,
 * multi-byte CJK batch crash recovery, and physical lock deadline/backoff.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { claimApprovalForExecutionTx, deleteExecutionBrake } from '../src/approval-gates.mjs';
import { getDbInstanceId, logEvent, onDbTransactionSettled } from '../src/db.mjs';
import { listAssets, recordEvidenceReceipt, upsertAsset } from '../src/dual-graph.mjs';
import {
  cancelTask, dispatchBackgroundTask, pollBackgroundTask, reconcilePreSendDispatchRollbacks,
} from '../src/executors.mjs';
import { findMailReservationsByToken, releaseMailPaths, reserveMailPaths } from '../src/mail-sync.mjs';
import { registerAgent } from '../src/registry.mjs';
import { recordImprovementItem } from '../src/self-evolution.mjs';
import { getRoomStatus } from '../src/workspace-room.mjs';
import { reconcileWorktreeMerge } from '../src/worktree.mjs';
import {
  DB_MODULE_HREF, ROOM_MODULE_HREF, activeClaimCountDb, approvalStatus, approveGatedDispatch,
  assertFileOccurrences, assertOccurrences, assertOrderedTokens, claimApprovalToken, claimPath,
  cleanupCount, countEvents, countRows, countUnsyncedLogs, createRoom, deferred, dshTask,
  getDeadPid, getRoomRow, gitExec, initGitRepo, insertRawRoom,
  logRoom, logSynced, measureFileReads, mockMailRpc, okMailDeps, openRoom, readText, realpath,
  runNodeModule, saveGate, seedAgents, seedRoomLogs, setupReviewedWorktree, sleepMs,
  spawnLockHolder, spawnNodeModule, spawnRoomAppender, taskState, waitForFile, withFsErrorOnce,
  withTempTrigger, withTestScope, writeText, wtRow,
} from './v32-helpers.mjs';

const EVENT_BUS_HREF = new URL('../src/event-bus.mjs', import.meta.url).href;
const NOOP_DISC_EXPR = '{ probeLocalEndpoint: async (e) => ({ ...e, reachable: false, models: [] }), locateBinary: async () => null }';
const regCli = (db, agentId, name = agentId) => registerAgent(db, { agentId, name, roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });

function seedLegacyRoomDb(s, dbPath, { roomId, name, roomDir, goal, createdAt, updatedAt, withR17Cols = false, rows = [] }) {
  const raw = s.openRawDb(dbPath);
  raw.exec(withR17Cols ? `
    CREATE TABLE collab_rooms (room_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, room_dir TEXT NOT NULL, goal TEXT, agents_json TEXT NOT NULL DEFAULT '[]', claims_file_dirty INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE room_log (id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note', message TEXT NOT NULL, created_at TEXT NOT NULL, file_synced INTEGER NOT NULL DEFAULT 0);
  ` : `
    CREATE TABLE collab_rooms (room_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, room_dir TEXT NOT NULL, goal TEXT, agents_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE room_log (id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note', message TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  if (withR17Cols) {
    raw.prepare("INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, claims_file_dirty, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', 0, ?, ?)").run(roomId, name, roomDir, goal, createdAt, updatedAt);
    const ins = raw.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced) VALUES (?, ?, ?, ?, ?, 1)');
    for (const [actor, kind, message, ts] of rows) ins.run(roomId, actor, kind, message, ts);
  } else {
    raw.prepare("INSERT INTO collab_rooms (room_id, name, room_dir, goal, agents_json, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', ?, ?)").run(roomId, name, roomDir, goal, createdAt, updatedAt);
    const ins = raw.prepare('INSERT INTO room_log (room_id, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?)');
    for (const [actor, kind, message, ts] of rows) ins.run(roomId, actor, kind, message, ts);
  }
  s.closeRawDb(raw);
}

test('v3.2 Codex Round 8/9 Adversarial Remediations (10 Fixes)', () => withTestScope('collabhub-r8-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. R8-P1-1: cancelTask only releases room_claim rows belonging to that task's dispatch generation
  const r8RoomProj = s.mkProj('r8-room-proj');
  await createRoom(db, { name: 'r8-room', projectDir: r8RoomProj, workspaceRoot: tmp.ws });
  const r8Send = (id) => dispatchBackgroundTask(
    db, dshTask(id, r8RoomProj, `Room lease check ${id}`, { batchId: 'r8_room_batch', reservePaths: ['notes.md'] }),
    okMailDeps(tmp, { releaseMailPaths: async () => ({ synced: true }), callBaton: async (tool) => (tool === 'dsh_cancel' ? { ok: true } : { run_id: `run-${id}` }) }),
  );
  const taskA = await r8Send('r8_room_a');
  const taskB = await r8Send('r8_room_b');
  assert.equal(taskA.meta.room_claims[0].claim_id, taskB.meta.room_claims[0].claim_id);
  assert.equal(activeClaimCountDb(db), 1);

  await cancelTask(db, taskA.task_id, { reason: 'done A', force: true }, { callBaton: async () => ({ ok: true }) });
  assert.equal(taskState(db, 'r8_room_b'), 'running');
  assert.equal(activeClaimCountDb(db), 1);
  await cancelTask(db, taskB.task_id, { reason: 'done B', force: true }, { callBaton: async () => ({ ok: true }) });
  assert.equal(activeClaimCountDb(db), 0);

  // 2. R8-P1-2: Cross-process path-only mail cleanup fails closed while live PID is releasing
  const r8RaceDbPath = s.dbPath('r8-xp-mail.sqlite');
  const r8MailProj = s.mkProj('r8-xp-mail-proj');
  const raceDb = s.openDb(r8RaceDbPath);
  let finishOldMailRelease;
  try {
    raceDb.exec('CREATE TABLE r8_mail_state (gen INTEGER); INSERT INTO r8_mail_state VALUES (1);');
    seedAgents(raceDb);
    const itemRace = recordImprovementItem(raceDb, { title: 'R8 cross-process mail gate', category: 'reliability' });
    saveGate(raceDb, 'r8_xp_gate');
    const raceInput = dshTask('r8_xp_mail', r8MailProj, 'Cross-process path-only release vs retry', { reservePaths: ['notes.md'], upgradeItemId: itemRace.item_id });
    const raceAprId = await approveGatedDispatch(raceDb, raceInput, { workspaceRoot: tmp.ws });

    let relCall = 0;
    await withTempTrigger(
      raceDb, 'r8_fail_p2_xp', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'r8 p2 abort'); END;",
      () => assert.rejects(
        () => dispatchBackgroundTask(raceDb, { ...raceInput, approvalId: raceAprId }, okMailDeps(tmp, {
          releaseMailPaths: async () => { relCall += 1; if (relCall === 1) return { synced: false }; await new Promise((res) => { finishOldMailRelease = res; }); raceDb.exec('UPDATE r8_mail_state SET gen = 0;'); return { synced: true }; },
          callBaton: async () => ({ run_id: 'should-not-run' }),
        })),
        /r8 p2 abort/,
      ),
    );

    reconcilePreSendDispatchRollbacks(raceDb);
    await new Promise((r) => setImmediate(r));
    assert.equal(typeof finishOldMailRelease, 'function');

    const childCode = [
      "import { openHubDb } from './src/db.mjs';",
      "import { dispatchBackgroundTask } from './src/executors.mjs';",
      'const db = openHubDb(process.env.FIX_DB);',
      'const inp = JSON.parse(process.env.FIX_INPUT);',
      "try { const out = await dispatchBackgroundTask(db, inp, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => { db.exec('UPDATE r8_mail_state SET gen = 2;'); return { synced: true, has_conflicts: false }; }, releaseMailPaths: async () => ({ synced: false }), callBaton: async () => ({ run_id: 'child-ok' }) }); console.log('OK:' + out.state); }",
      "catch (e) { console.log('ERR:' + (e.code || e.message)); } finally { db.close(); }",
    ].join(' ');
    const childEnv = { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: r8RaceDbPath, FIX_DB: r8RaceDbPath, FIX_WS: tmp.ws, FIX_INPUT: JSON.stringify({ ...raceInput, approvalId: raceAprId }) };
    const blockedRun = runNodeModule(childCode, { env: childEnv });
    assert.equal(blockedRun.status, 0, blockedRun.stderr);
    assert.equal(blockedRun.stdout.trim(), 'ERR:MAIL_LEASE_RELEASE_IN_FLIGHT');
    assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 1);
    assert.equal(approvalStatus(raceDb, raceAprId), 'approved');
    assert.equal(countRows(raceDb, 'SELECT COUNT(*) AS n FROM tasks'), 0);

    finishOldMailRelease();
    await sleepMs(25);
    assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 0);
    assert.equal(cleanupCount(raceDb), 0);

    const unblockedRun = runNodeModule(childCode, { env: childEnv });
    assert.equal(unblockedRun.status, 0, unblockedRun.stderr);
    assert.equal(unblockedRun.stdout.trim(), 'OK:running');
    assert.equal(raceDb.prepare('SELECT gen FROM r8_mail_state').get().gen, 2);
  } finally { if (finishOldMailRelease) finishOldMailRelease(); }

  // 3. R8-P1-3: Dashboard DB relay skips polling while write DB has an open transaction
  const relayDb = s.openDb(':memory:');
  const dash = await s.startServer(relayDb);
  let relaySeen = 0;
  const offRelay = s.onBus((ev) => { if (ev.type === 'r8.relay.rb' || ev.type === 'r8.relay.ok') relaySeen += 1; });
  relayDb.exec('BEGIN;');
  logEvent(relayDb, { eventType: 'r8.relay.rb', actor: 'test', payload: { n: 1 } });
  await sleepMs(600);
  assert.equal(relayDb.isTransaction, true);
  assert.equal(relaySeen, 0);
  relayDb.exec('ROLLBACK;');
  assert.equal(countEvents(relayDb, 'r8.relay.rb'), 0);
  assert.equal(relaySeen, 0);
  logEvent(relayDb, { eventType: 'r8.relay.ok', actor: 'test', payload: { n: 2 } });
  assert.equal(relaySeen, 1);
  offRelay();
  await dash.close();

  // 4. R8-P1-4: Reverse Unicode migration (lowercase 'équipe' scanned before uppercase 'Équipe')
  const r8Now = new Date().toISOString();
  db.prepare(`
    INSERT INTO asset_nodes (asset_id, project, asset_key, kind, name, ref_path, parent_asset_id, scope_status, meta_json, created_at, updated_at)
    VALUES ('ast_legacy_eq_rev', 'Équipe', 'équipe::module::main.mjs', 'module', 'main.mjs', 'main.mjs', NULL, 'in_scope', '{}', ?, ?)
  `).run(r8Now, r8Now);
  const lowUpsert = upsertAsset(db, { project: 'équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
  assert.equal(lowUpsert.project, 'équipe');
  assert.notEqual(lowUpsert.asset_id, 'ast_legacy_eq_rev');
  const upUpsert = upsertAsset(db, { project: 'Équipe', kind: 'module', name: 'main.mjs', refPath: 'main.mjs' });
  assert.equal(upUpsert.project, 'Équipe');
  assert.equal(upUpsert.asset_id, 'ast_legacy_eq_rev');
  assert.equal(listAssets(db, { project: 'équipe' }).assets.length, 1);
  assert.equal(listAssets(db, { project: 'Équipe' }).assets.length, 1);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM asset_nodes WHERE ref_path = 'main.mjs'"), 2);

  // 5 & 10. R8-P1-5 & R8-P2-5: Poll-before-reconcile & dead-child durable mail_lease cleanup
  const runDeadPreSendChild = async (dbPath, taskId, projDir) => {
    const dbInit = s.openDb(dbPath);
    dbInit.exec('CREATE TABLE IF NOT EXISTS r8_child_mail (held INTEGER); DELETE FROM r8_child_mail; INSERT INTO r8_child_mail VALUES (0);');
    seedAgents(dbInit);
    saveGate(dbInit, `gate_${taskId}`);
    const childInp = dshTask(taskId, projDir, `Child exit inside reserveMailPaths (${taskId})`, { reservePaths: ['notes.md'] });
    const aprId = await approveGatedDispatch(dbInit, childInp, { workspaceRoot: tmp.ws });
    s.closeDb(dbInit);
    const crashScript = `
      import { openHubDb } from './src/db.mjs';
      import { dispatchBackgroundTask } from './src/executors.mjs';
      const db = openHubDb(process.env.FIX_DB);
      const inp = JSON.parse(process.env.FIX_INPUT);
      await dispatchBackgroundTask(db, inp, {
        workspaceRoot: process.env.FIX_WS,
        reserveMailPaths: async () => { db.exec('UPDATE r8_child_mail SET held = 1;'); process.exit(74); },
        callBaton: async () => { throw new Error('never send'); },
      });
    `;
    const cr = runNodeModule(crashScript, { env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: dbPath, FIX_DB: dbPath, FIX_WS: tmp.ws, FIX_INPUT: JSON.stringify({ ...childInp, approvalId: aprId }) } });
    assert.equal(cr.status, 74, cr.stderr);
    return aprId;
  };

  const pollCrashDbPath = s.dbPath('r8-poll-crash.sqlite');
  const pollCrashAprId = await runDeadPreSendChild(pollCrashDbPath, 'r8_poll_dead_pre', s.mkProj('r8-dead-poll-proj'));
  const pollCrashDb = s.openDb(pollCrashDbPath);
  const polledDead = await pollBackgroundTask(pollCrashDb, 'r8_poll_dead_pre', { waitSec: 0 });
  assert.equal(polledDead.state, 'rolled_back');
  assert.equal(polledDead.error_code, 'PRE_SEND_OWNER_DEAD');
  assert.equal(approvalStatus(pollCrashDb, pollCrashAprId), 'approved');
  assert.equal(countRows(pollCrashDb, "SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r8_poll_dead_pre'"), 0);
  assert.equal(countRows(pollCrashDb, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE task_id = 'r8_poll_dead_pre' AND kind = 'mail_lease'"), 1);

  let observedRelIds = null;
  const recAfterPoll = reconcilePreSendDispatchRollbacks(pollCrashDb, {
    findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [12] }),
    releaseMailPaths: async (arg) => { observedRelIds = arg.reservationIds; pollCrashDb.exec('UPDATE r8_child_mail SET held = 0;'); return { synced: true }; },
  });
  assert.equal(recAfterPoll.pending.includes('r8_poll_dead_pre'), true);
  await sleepMs(20);
  assert.deepEqual(observedRelIds, [12]);
  assert.equal(pollCrashDb.prepare('SELECT held FROM r8_child_mail').get().held, 0);
  assert.equal(cleanupCount(pollCrashDb, 'r8_poll_dead_pre'), 0);

  const recCrashDbPath = s.dbPath('r8-rec-crash.sqlite');
  const recCrashAprId = await runDeadPreSendChild(recCrashDbPath, 'r8_rec_dead_pre', s.mkProj('r8-dead-rec-proj'));
  const recCrashDb = s.openDb(recCrashDbPath);
  let recRelIds = null;
  const recFirst = reconcilePreSendDispatchRollbacks(recCrashDb, {
    findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [15] }),
    releaseMailPaths: async (arg) => { recRelIds = arg.reservationIds; recCrashDb.exec('UPDATE r8_child_mail SET held = 0;'); return { synced: true }; },
  });
  assert.equal(recFirst.compensated.some((c) => c.task_id === 'r8_rec_dead_pre'), true);
  assert.equal(approvalStatus(recCrashDb, recCrashAprId), 'approved');
  assert.equal(countRows(recCrashDb, "SELECT COUNT(*) AS n FROM tasks WHERE task_id = 'r8_rec_dead_pre'"), 0);
  await sleepMs(20);
  assert.deepEqual(recRelIds, [15]);
  assert.equal(recCrashDb.prepare('SELECT held FROM r8_child_mail').get().held, 0);
  assert.equal(cleanupCount(recCrashDb, 'r8_rec_dead_pre'), 0);

  // 6 & 9. R8-P2-1 & R8-P2-4: Structured repo/baseRef receipt match + worktree.merged event deferring cleanup
  const r8Repo = s.mkProj('r8-merge-repo');
  writeText(path.join(r8Repo, 'README.md'), 'init\n');
  const r8Author = { email: 'test@example.com', name: 'Test' };
  initGitRepo(r8Repo, { ...r8Author, message: 'init main' });
  const { sha: wtR8Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r8_merge', file: 'R8.md', content: 'r8 content\n', commitMsg: 'r8 branch commit', repoDir: r8Repo, gitAuthor: r8Author });

  const releaseBranchReceipt = recordEvidenceReceipt(db, {
    project: path.basename(r8Repo), taskId: 'wt_r8_merge', kind: 'git_diff', actor: 'test',
    summary: 'Prior merge into release branch', commandOrRef: `git merge --no-ff ${wtR8Sha}`,
    exitCode: 0, payloadText: 'Previously merged into refs/heads/release',
  });
  gitExec(r8Repo, ['merge', '--no-ff', wtR8Sha, '-m', 'merge into main']);

  const deferredEvClean = await withTempTrigger(
    db, 'r8_blk_merged_ev', "BEFORE INSERT ON events WHEN NEW.event_type = 'worktree.merged' BEGIN SELECT RAISE(ABORT, 'blk_merged_event'); END;",
    () => reconcileWorktreeMerge(db, { taskId: 'wt_r8_merge', cleanup: true }),
  );
  assert.equal(deferredEvClean.worktree_state, 'merged');
  assert.equal(deferredEvClean.cleaned, false);
  assert.ok(deferredEvClean.receipt_id);
  assert.notEqual(deferredEvClean.receipt_id, releaseBranchReceipt.receipt_id);
  assert.match(deferredEvClean.cleanup_warning || '', /worktree\.merged/);
  assert.equal(wtRow(db, 'wt_r8_merge').state, 'merged');
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM events WHERE task_id = 'wt_r8_merge' AND event_type = 'worktree.merged'"), 0);

  const finalEvClean = reconcileWorktreeMerge(db, { taskId: 'wt_r8_merge', cleanup: true });
  assert.equal(finalEvClean.worktree_state, 'cleaned');
  assert.equal(finalEvClean.cleaned, true);
  assert.equal(finalEvClean.receipt_id, deferredEvClean.receipt_id);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM events WHERE task_id = 'wt_r8_merge' AND event_type = 'worktree.merged'"), 1);
  assert.equal(countRows(db, "SELECT COUNT(*) AS n FROM evidence_receipts WHERE task_id = 'wt_r8_merge'"), 2);

  // 7 & 8. R8-P2-2 & R8-P2-3: db.close() flushes committed TX1 events; payload mutation never alters emitted snapshot
  const closeDbPath = s.dbPath('r8-close-outbox.sqlite');
  const seenOutbox = [];
  const offOutbox = s.onBus((ev) => { if (['r8.close.tx1', 'r8.close.uncommitted', 'r8.mut.snapshot'].includes(ev.type)) seenOutbox.push(ev); });
  let closeDb = s.openDb(closeDbPath);
  const mutablePayload = { stage: 'queued' };
  closeDb.exec('BEGIN;');
  logEvent(closeDb, { eventType: 'r8.mut.snapshot', actor: 'test', payload: mutablePayload });
  mutablePayload.stage = 'done';
  closeDb.exec('COMMIT;');
  assert.equal(JSON.parse(closeDb.prepare("SELECT payload_json FROM events WHERE event_type = 'r8.mut.snapshot'").get().payload_json).stage, 'queued');
  assert.equal(seenOutbox.find((e) => e.type === 'r8.mut.snapshot')?.payload?.stage, 'queued');

  closeDb.exec('BEGIN;');
  logEvent(closeDb, { eventType: 'r8.close.tx1', actor: 'test', payload: { ok: 1 } });
  try { closeDb.exec('COMMIT; BEGIN; SELECT * FROM missing_r8_tbl;'); } catch {}
  s.closeDb(closeDb);
  assert.equal(seenOutbox.filter((e) => e.type === 'r8.close.tx1').length, 1);

  closeDb = s.openDb(closeDbPath);
  assert.equal(countEvents(closeDb, 'r8.close.tx1'), 1);
  closeDb.exec('BEGIN;');
  logEvent(closeDb, { eventType: 'r8.close.uncommitted', actor: 'test', payload: { ok: 0 } });
  s.closeDb(closeDb);
  assert.equal(seenOutbox.filter((e) => e.type === 'r8.close.uncommitted').length, 0);

  closeDb = s.openDb(closeDbPath);
  assert.equal(countEvents(closeDb, 'r8.close.uncommitted'), 0);
  offOutbox();
}));

test('v3.2 Codex Round 9/10 Adversarial Remediations (8 Fixes)', () => withTestScope('collabhub-r10-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. R9-P1-1: Write-lock failure on releasePreSendLeases placeholder skips path-only release
  const r9LockDbPath = s.dbPath('r9-placeholder-lock.sqlite');
  const r9LockProj = s.mkProj('r9-lock-proj');
  const lockDb = s.openDb(r9LockDbPath);
  const lockWriter = s.openRawDb(r9LockDbPath);
  seedAgents(lockDb);
  lockDb.exec('PRAGMA busy_timeout = 15;');
  let extHeld = 0;
  let pathRelCalls = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(lockDb, dshTask('r9_lock_skip', r9LockProj, 'Write-lock blocks placeholder', { reservePaths: ['notes.md'] }), {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => { extHeld = 1; lockWriter.exec('BEGIN IMMEDIATE;'); return { synced: true, has_conflicts: false }; },
      releaseMailPaths: async () => { pathRelCalls += 1; extHeld = 0; return { synced: true }; },
      callBaton: async () => ({ run_id: 'should-not-run' }),
    }),
    /database is locked/i,
  );
  assert.equal(pathRelCalls, 0);
  assert.equal(extHeld, 1);

  lockWriter.exec('ROLLBACK;');
  reconcilePreSendDispatchRollbacks(lockDb, { releaseMailPaths: async () => { pathRelCalls += 1; extHeld = 0; return { synced: true }; } });
  await sleepMs(25);
  assert.equal(pathRelCalls, 1);
  assert.equal(extHeld, 0);
  assert.equal(cleanupCount(lockDb), 0);

  // 2. R9-P1-2: Non-terminal recoverable states (needs_input) protect Mail lease from stale cleanup
  const r9NiProj = s.mkProj('r9-needs-input-proj');
  let niMailGen = 0;
  let niRelCalls = 0;
  const itemNi = recordImprovementItem(db, { title: 'R9 needs_input fixture', category: 'reliability' });
  const brakeNi = saveGate(db, 'r9_ni_gate');
  const niInput = dshTask('r9_ni_task', r9NiProj, 'Needs input lease protection', { reservePaths: ['ni.md'], upgradeItemId: itemNi.item_id });
  const niAprId = await approveGatedDispatch(db, niInput, { workspaceRoot: tmp.ws });

  await withTempTrigger(
    db, 'r9_fail_ni', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'r9 ni abort'); END;",
    () => assert.rejects(() => dispatchBackgroundTask(db, { ...niInput, approvalId: niAprId }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => { niMailGen = 1; return { synced: true, has_conflicts: false }; },
      releaseMailPaths: async () => ({ synced: false }),
    }), /r9 ni abort/),
  );

  assert.equal((await dispatchBackgroundTask(db, { ...niInput, approvalId: niAprId }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => { niMailGen = 2; return { synced: true, has_conflicts: false }; },
    callBaton: async () => ({ run_id: 'run-ni-2' }),
  })).state, 'running');
  assert.equal((await pollBackgroundTask(db, 'r9_ni_task', { waitSec: 0 }, { callBaton: async () => ({ state: 'needs_input', needs_input_reason: 'confirm edit' }) })).state, 'needs_input');

  const niRelDeps = { releaseMailPaths: async () => { niRelCalls += 1; niMailGen = 0; return { synced: true }; } };
  reconcilePreSendDispatchRollbacks(db, niRelDeps);
  await sleepMs(20);
  assert.equal(niRelCalls, 0);
  assert.equal(niMailGen, 2);

  db.prepare("UPDATE tasks SET state = 'completed' WHERE task_id = 'r9_ni_task'").run();
  reconcilePreSendDispatchRollbacks(db, niRelDeps);
  await sleepMs(20);
  assert.equal(niRelCalls, 1);
  assert.equal(niMailGen, 0);
  deleteExecutionBrake(db, brakeNi.brake_id);

  // 3. R9-P1-3: SSE /api/events/stream Last-Event-ID never replays uncommitted TX events
  for (const useFileDb of [false, true]) {
    const sseDb = s.openDb(useFileDb ? s.dbPath('r9-sse-file.sqlite') : ':memory:');
    const sseSrv = await s.startServer(sseDb, { dispatchDeps: { workspaceRoot: tmp.ws, extraRoots: [tmp.wts] } });
    logEvent(sseDb, { eventType: 'r9.sse.base', actor: 'test', payload: { seq: 1 } });
    sseDb.exec('BEGIN;');
    logEvent(sseDb, { eventType: 'r9.sse.uncommitted', actor: 'test', payload: { seq: 2 } });
    const stream = sseSrv.sse({ lastEventId: 'e1-l0' });
    await sleepMs(120);
    sseDb.exec('ROLLBACK;');
    await sleepMs(80);
    const collected = stream.buffer();
    stream.close();
    assert.equal(collected.includes('r9.sse.uncommitted'), false);
    assert.equal(countEvents(sseDb, 'r9.sse.uncommitted'), 0);
    await sseSrv.close();
  }

  // 4. R9-P1-4: Token-verified Mail recovery never clobbers unrelated lease #7
  const r9PreMailProj = s.mkProj('r9-pre-mail-proj');
  const deadPid = await getDeadPid();
  const aprPre = claimApprovalToken(db, {
    actionType: 'task_dispatch', projectDir: r9PreMailProj, summary: 'r9 pre-reserve death',
    payloadSha256: createHash('sha256').update('r9_pre_death', 'utf8').digest('hex'),
  });
  const nowPre = new Date().toISOString();
  const insPreTask = db.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, mail_reserve_attempted, meta_json, created_at, updated_at)
    VALUES (?, ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', ?, ?, ?, ?, ?)
  `);
  const preMeta = JSON.stringify({ pre_send_pending: true, pre_send_pid: deadPid, reserve_paths: ['notes.md'], claimed_approval_id: aprPre.approval_id });

  insPreTask.run('r9_dead_before_reserve', r9PreMailProj, 'tok-before-res', 0, preMeta, nowPre, nowPre);
  let preResCalls = 0;
  const preRec = reconcilePreSendDispatchRollbacks(db, { releaseMailPaths: async () => { preResCalls += 1; return { synced: true }; } });
  await sleepMs(20);
  assert.equal(preRec.compensated.some((c) => c.task_id === 'r9_dead_before_reserve'), true);
  assert.equal(preResCalls, 0);
  assert.equal(cleanupCount(db), 0);
  assert.equal(approvalStatus(db, aprPre.approval_id), 'approved');

  claimApprovalForExecutionTx(db, { approvalId: aprPre.approval_id, expectedActionType: 'task_dispatch', expectedPayloadSha256: aprPre.payload_sha256 });
  insPreTask.run('r9_dead_in_reserve', r9PreMailProj, 'tok-in-res', 1, preMeta, nowPre, nowPre);
  const activeExternalLeases = new Set([7, 12]);
  let inResPathCalls = 0;
  assert.equal((await pollBackgroundTask(db, 'r9_dead_in_reserve', { waitSec: 0 })).state, 'rolled_back');
  assert.equal(db.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r9_dead_in_reserve'").get().require_token_verify, 1);

  reconcilePreSendDispatchRollbacks(db, { findMailReservationsByToken: async () => ({ verified: false, reason: 'mail_offline' }), releaseMailPaths: async () => { inResPathCalls += 1; return { synced: true }; } });
  await sleepMs(20);
  assert.equal(inResPathCalls, 0);
  assert.equal(activeExternalLeases.has(7), true);
  assert.equal(cleanupCount(db, 'r9_dead_in_reserve'), 1);

  let releasedArg = null;
  reconcilePreSendDispatchRollbacks(db, {
    findMailReservationsByToken: async ({ dispatchToken }) => { assert.equal(dispatchToken, 'tok-in-res'); return { verified: true, reservation_ids: [12] }; },
    releaseMailPaths: async (arg) => { releasedArg = arg; for (const id of arg.reservationIds || []) activeExternalLeases.delete(id); return { synced: true }; },
  });
  await sleepMs(20);
  assert.equal(releasedArg?.requireReservationIds, true);
  assert.deepEqual(releasedArg?.reservationIds, [12]);
  assert.equal(activeExternalLeases.has(7), true);
  assert.equal(activeExternalLeases.has(12), false);
  assert.equal(cleanupCount(db, 'r9_dead_in_reserve'), 0);

  const rpc9 = mockMailRpc(s, {
    slug: 'r9-tok-proj',
    getList: () => [
      { id: 7, agent_name: 'SilverWolf', path_pattern: 'notes.md', reason: 'CollabHub task other #tok-other' },
      { id: 12, agent_name: 'SilverWolf', path_pattern: 'notes.md', reason: 'CollabHub task r9 #tok-match-9' },
    ],
  });
  const foundTok = await findMailReservationsByToken({ projectDir: path.join(tmp.ws, 'r9-tok-proj'), member: 'dsh', dispatchToken: 'tok-match-9' });
  assert.equal(foundTok.verified, true);
  assert.deepEqual(foundTok.reservation_ids, [12]);
  const emptyGuardRes = await releaseMailPaths({ projectDir: path.join(tmp.ws, 'r9-tok-proj'), member: 'dsh', paths: ['notes.md'], reservationIds: [], requireReservationIds: true });
  rpc9.restore();
  assert.equal(emptyGuardRes.synced, false);
  assert.equal(emptyGuardRes.reason, 'reservation_ids_required');

  // 5. R9-P2-1: Legacy baseline room_claims note ('Task <id>') releases on cancel
  const r9LegProj = s.mkProj('r9-leg-room-proj');
  await createRoom(db, { name: 'r9-leg-room', projectDir: r9LegProj, workspaceRoot: tmp.ws });
  const legA = await dispatchBackgroundTask(
    db, dshTask('r9_leg_a', r9LegProj, 'Legacy room note A', { batchId: 'r9_leg_batch', reservePaths: ['legacy.md'] }),
    okMailDeps(tmp, { callBaton: async () => ({ run_id: 'run-leg-a' }) }),
  );
  db.prepare('UPDATE room_claims SET notes = ? WHERE claim_id = ?').run(`Task ${legA.task_id}`, legA.meta.room_claims[0].claim_id);
  await cancelTask(db, legA.task_id, { reason: 'legacy cancel', force: true }, { callBaton: async () => ({ ok: true }) });
  assert.equal(db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(legA.meta.room_claims[0].claim_id).status, 'released');

  // 6 & 7. R9-P2-2 & R9-P2-3: Exact line-1 marker match & strict repo/event match across same-basename repos
  const r9Repo1 = path.join(s.mkProj('repo-one'), 'shared-app');
  const r9Repo2 = path.join(s.mkProj('repo-two'), 'shared-app');
  fs.mkdirSync(r9Repo1, { recursive: true });
  writeText(path.join(r9Repo1, 'README.md'), 'init\n');
  const r9Author = { email: 'test@example.com', name: 'Test' };
  initGitRepo(r9Repo1, { ...r9Author, message: 'init main' });

  const { wt: wtR9, sha: wtR9Sha } = setupReviewedWorktree(db, tmp, { taskId: 'wt_r9_dup', file: 'R9.md', content: 'r9\n', commitMsg: 'r9 commit', repoDir: r9Repo1, gitAuthor: r9Author });
  gitExec(r9Repo1, ['merge', '--no-ff', wtR9Sha, '-m', 'merge into repo1 main']);

  const realRcp1 = reconcileWorktreeMerge(db, { taskId: 'wt_r9_dup', cleanup: true });
  assert.equal(realRcp1.worktree_state, 'cleaned');
  const realRcp1Row = db.prepare('SELECT payload_text, command_or_ref FROM evidence_receipts WHERE receipt_id = ?').get(realRcp1.receipt_id);
  const markerLine = String(realRcp1Row.payload_text).split(/\r?\n/, 1)[0];

  gitExec(tmp.ws, ['clone', '--quiet', '--bare', '--no-hardlinks', r9Repo1, r9Repo2]);
  db.prepare("UPDATE worktrees SET repo_dir = ?, state = 'active' WHERE task_id = 'wt_r9_dup'").run(r9Repo2);
  const r9Repo2Posix = realpath(r9Repo2).replaceAll('\\', '/').replace(/\/+$/, '');
  const r9Repo2Norm = process.platform === 'win32' ? r9Repo2Posix.toLowerCase() : r9Repo2Posix;
  const repo2RealMarker = markerLine.replace(/repo=[0-9a-f]+/, `repo=${createHash('sha256').update(r9Repo2Norm, 'utf8').digest('hex').slice(0, 24)}`);
  const bodyOnlyReceipt = recordEvidenceReceipt(db, { project: 'shared-app', taskId: 'wt_r9_dup', kind: 'git_diff', actor: 'test', summary: 'Body-only forged marker', commandOrRef: realRcp1Row.command_or_ref, exitCode: 0, payloadText: `forged body header\n${repo2RealMarker}` });
  db.prepare("INSERT INTO events (task_id, event_type, actor, payload_json, created_at) VALUES ('wt_r9_dup', 'worktree.merged', 'test', ?, ?)").run(JSON.stringify({ branch: wtR9.branch_name }), new Date().toISOString());

  const recRepo2 = reconcileWorktreeMerge(db, { taskId: 'wt_r9_dup', cleanup: true });
  assert.equal(recRepo2.worktree_state, 'cleaned');
  assert.notEqual(recRepo2.receipt_id, realRcp1.receipt_id);
  assert.notEqual(recRepo2.receipt_id, bodyOnlyReceipt.receipt_id);
  const repo2Evs = db.prepare("SELECT payload_json FROM events WHERE task_id = 'wt_r9_dup' AND event_type = 'worktree.merged'").all();
  assert.equal(repo2Evs.some((e) => { const p = JSON.parse(e.payload_json || '{}'); return p.receipt_id === recRepo2.receipt_id && p.base_ref === 'main' && p.head_sha === wtR9Sha; }), true);

  // 8. R9-P2-4: Dashboard DB relay uses hubBus.publish so throwing subscriber 1 does not starve subscriber 2
  const isoDb = s.openDb(':memory:');
  const isoDash = await s.startServer(isoDb);
  let sub1Calls = 0;
  let sub2Calls = 0;
  const off1 = s.onBus((ev) => { if (ev.type === 'r9.relay.isolation') { sub1Calls += 1; throw new Error('subscriber 1 boom'); } });
  const off2 = s.onBus((ev) => { if (ev.type === 'r9.relay.isolation') sub2Calls += 1; });
  isoDb.prepare("INSERT INTO events (event_type, actor, payload_json, created_at) VALUES ('r9.relay.isolation', 'test', '{}', ?)").run(new Date().toISOString());
  await sleepMs(2500);
  assert.equal(sub1Calls, 1);
  assert.equal(sub2Calls, 1);
  off1();
  off2();
  await isoDash.close();
}));

test('v3.2 Codex Round 10/11 Adversarial Remediations (8 Fixes)', () => withTestScope('collabhub-r10-11-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. R10-P1-1: reconcilePreSendDispatchRollbacks never writes/dispatches inside caller TX
  const r10TxDbPath = s.dbPath('r10-tx-rec.sqlite');
  const r10TxDb = s.openDb(r10TxDbPath);
  const extConn = s.openRawDb(r10TxDbPath);
  const r10TxProj = s.mkProj('r10-tx-proj');
  r10TxDb.prepare(`
    INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at)
    VALUES ('mail:r10-tx-tok', 'r10_tx_task', 'r10-tx-tok', 'mail_lease', ?, 'dsh', '["notes.md"]', '[555]', ?)
  `).run(r10TxProj, new Date().toISOString());

  let relCallsInTx = 0;
  let observedTxFlag = null;
  let observedExtPid = null;
  const getExtPid = () => extConn.prepare("SELECT in_flight_pid FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'").get()?.in_flight_pid ?? null;
  r10TxDb.exec('BEGIN IMMEDIATE;');
  const recInTx = reconcilePreSendDispatchRollbacks(r10TxDb, {
    releaseMailPaths: async () => { relCallsInTx += 1; observedTxFlag = r10TxDb.isTransaction; observedExtPid = getExtPid(); return { synced: true }; },
  });
  await sleepMs(20);
  assert.equal(recInTx.pending.includes('r10_tx_task'), true);
  assert.equal(getExtPid(), null);
  r10TxDb.exec('ROLLBACK;');
  await sleepMs(20);
  assert.equal(relCallsInTx, 0);

  reconcilePreSendDispatchRollbacks(r10TxDb, {
    releaseMailPaths: async (arg) => { relCallsInTx += 1; observedTxFlag = r10TxDb.isTransaction; observedExtPid = getExtPid(); assert.deepEqual(arg.reservationIds, [555]); return { synced: true }; },
  });
  await sleepMs(25);
  assert.equal(relCallsInTx, 1);
  assert.equal(observedTxFlag, false);
  assert.equal(observedExtPid, process.pid);
  assert.equal(countRows(r10TxDb, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-tx-tok'"), 0);

  // 2. R10-P1-2: Strict Mail reservation verification (owner + exact token + positive int ID)
  let mockList = [];
  const rpc10 = mockMailRpc(s, { slug: 'r10-tok-proj', getList: () => mockList });
  const q = { projectDir: path.join(tmp.ws, 'r10-tok-proj'), member: 'dsh', dispatchToken: 'tok-exact' };
  mockList = [{ id: 41, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }];
  const rOk = await findMailReservationsByToken(q);
  assert.equal(rOk.verified, true);
  assert.deepEqual(rOk.reservation_ids, [41]);
  for (const bad of [
    [{ id: 42, reason: 'CollabHub task t #tok-exact' }],
    [{ agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }],
    [{ id: 0, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact' }],
  ]) {
    mockList = bad;
    assert.equal((await findMailReservationsByToken(q)).verified, false);
  }
  mockList = [{ id: 43, agent_name: 'SilverWolf', reason: 'CollabHub task t #tok-exact-other' }];
  const rPrefix = await findMailReservationsByToken(q);
  rpc10.restore();
  assert.equal(rPrefix.verified, true);
  assert.deepEqual(rPrefix.reservation_ids, []);

  // 3. R10-P1-3: Confirmed zero-granted conflict skips release; unknown granted fails closed via token
  const r10ConfProj = s.mkProj('r10-conf-proj');
  let unrelatedHeld = 1;
  let zeroConfRelCalls = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(db, dshTask('r10_zero_grant_conf', r10ConfProj, 'Confirmed zero grant conflict', { reservePaths: ['shared.md'] }), {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
      releaseMailPaths: async () => { zeroConfRelCalls += 1; unrelatedHeld = 0; return { synced: true }; },
    }),
    /File reservation conflict/,
  );
  assert.equal(zeroConfRelCalls, 0);
  assert.equal(unrelatedHeld, 1);
  assert.equal(cleanupCount(db, 'r10_zero_grant_conf'), 0);

  let unkRelCalls = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(db, dshTask('r10_unk_grant_conf', r10ConfProj, 'Unknown grant conflict', { reservePaths: ['shared.md'] }), {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted_known: false, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
      findMailReservationsByToken: async () => ({ verified: false, reason: 'mail_offline' }),
      releaseMailPaths: async () => { unkRelCalls += 1; return { synced: true }; },
    }),
    /File reservation conflict/,
  );
  assert.equal(unkRelCalls, 0);
  assert.equal(db.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r10_unk_grant_conf'").get()?.require_token_verify, 1);
  let releasedVerifiedIds = null;
  reconcilePreSendDispatchRollbacks(db, {
    findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [808] }),
    releaseMailPaths: async (arg) => { releasedVerifiedIds = arg.reservationIds; return { synced: true }; },
  });
  await sleepMs(25);
  assert.deepEqual(releasedVerifiedIds, [808]);
  assert.equal(cleanupCount(db, 'r10_unk_grant_conf'), 0);

  // 4. R10-P1-4: Pre-v3.2 schema upgrade backfills legacy cleanup/pending rows for token verification
  const migDbPath = s.dbPath('r10-legacy-mig.sqlite');
  const r10MigProj = s.mkProj('r10-mig-proj');
  let migDb = s.openDb(migDbPath);
  seedAgents(migDb);
  const migDeadPid = await getDeadPid();
  const migNow = new Date().toISOString();
  migDb.prepare(`
    INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at)
    VALUES ('mail:r10-mig-clean', 'r10_mig_old_clean', 'r10-mig-clean', 'mail_lease', ?, 'dsh', '["mig.md"]', '[]', ?)
  `).run(r10MigProj, migNow);
  migDb.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, meta_json, created_at, updated_at)
    VALUES ('r10_mig_old_task', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'r10-mig-task-tok', ?, ?, ?)
  `).run(r10MigProj, JSON.stringify({ pre_send_pending: true, pre_send_pid: migDeadPid, reserve_paths: ['mig2.md'] }), migNow, migNow);
  migDb.exec('ALTER TABLE pre_send_lease_cleanups DROP COLUMN require_token_verify; ALTER TABLE tasks DROP COLUMN mail_reserve_attempted;');
  s.closeDb(migDb);

  migDb = s.openDb(migDbPath);
  assert.equal(migDb.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r10-mig-clean'").get().require_token_verify, 1);
  assert.equal(migDb.prepare("SELECT mail_reserve_attempted FROM tasks WHERE task_id = 'r10_mig_old_task'").get().mail_reserve_attempted, 1);

  const tokenLookedUp = [];
  const releasedByMig = [];
  reconcilePreSendDispatchRollbacks(migDb, {
    findMailReservationsByToken: async ({ dispatchToken }) => { tokenLookedUp.push(dispatchToken); return { verified: true, reservation_ids: dispatchToken === 'r10-mig-task-tok' ? [91] : [] }; },
    releaseMailPaths: async (arg) => { releasedByMig.push(...(arg.reservationIds || [])); return { synced: true }; },
  });
  await sleepMs(35);
  assert.equal(tokenLookedUp.includes('r10-mig-clean'), true);
  assert.equal(tokenLookedUp.includes('r10-mig-task-tok'), true);
  assert.deepEqual(releasedByMig, [91]);
  assert.equal(cleanupCount(migDb), 0);

  // 5, 7, 8. R10-P1-5, R10-P2-2, R10-P2-3: Committed GET /api/events, initial :memory: SSE replay, shutdown cleanup
  const sseMemDb = s.openDb(':memory:');
  const sseSrv = await s.startServer(sseMemDb, { dispatchDeps: { workspaceRoot: tmp.ws } });
  try {
    logEvent(sseMemDb, { eventType: 'r10.events.base', actor: 'test', payload: { ok: 1 } });
    sseMemDb.exec('BEGIN;');
    logEvent(sseMemDb, { eventType: 'r10.events.uncommitted', actor: 'test', payload: { uncommitted: 1 } });
    const evJson = (await sseSrv.raw('/api/events?limit=80')).json;
    assert.equal(evJson.events.some((e) => e.event_type === 'r10.events.base'), true);
    assert.equal(evJson.events.some((e) => e.event_type === 'r10.events.uncommitted'), false);
    sseMemDb.exec('ROLLBACK;');

    sseMemDb.exec('BEGIN;');
    const initStream = sseSrv.sse();
    await initStream.waitConnected();
    logEvent(sseMemDb, { eventType: 'r10.sse.init.delta', actor: 'test', payload: { v: 2 } });
    assert.equal(initStream.buffer().includes('r10.sse.init.delta'), false);
    sseMemDb.exec('COMMIT;');
    await sleepMs(80);
    assert.equal(initStream.buffer().includes('r10.sse.init.delta'), true);
    initStream.close();

    sseMemDb.exec('BEGIN;');
    const waitStream = sseSrv.sse();
    let waitReqErr = null;
    waitStream.req.on('error', (err) => { waitReqErr = err; });
    await waitStream.waitConnected();
    const shutStart = Date.now();
    await sseSrv.close(10);
    assert.equal(Date.now() - shutStart < 400, true);
    assert.equal(waitReqErr, null);
    sseMemDb.exec('ROLLBACK;');
    waitStream.close();
  } finally {
    try { if (sseMemDb.isTransaction) sseMemDb.exec('ROLLBACK;'); } catch {}
    await sseSrv.close(10);
  }

  // 6. R10-P2-1: Task cancelled right after Phase 1 aborts BEFORE calling reserveMailPaths
  const r10CancelProj = s.mkProj('r10-cancel-proj');
  const brkCancel = saveGate(db, 'r10_cancel_gate');
  const cancelInp = dshTask('r10_cancel_pre_reserve', r10CancelProj, 'Cancel before reserveMailPaths', { reservePaths: ['cancel.md'] });
  const cancelAprId = await approveGatedDispatch(db, cancelInp, { workspaceRoot: tmp.ws });
  let preReserveCalls = 0;
  const offCancel = s.onBus((ev) => {
    if (ev.type === 'approval.executing' && ev.payload?.approval_id === cancelAprId) {
      cancelTask(db, 'r10_cancel_pre_reserve', { force: true, reason: 'cancelled between phase1 and reserve' });
    }
  });
  const cancelledOut = await dispatchBackgroundTask(db, { ...cancelInp, approvalId: cancelAprId }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => { preReserveCalls += 1; return { synced: true, granted: [{ id: 777 }], granted_known: true, has_conflicts: false }; },
    callBaton: async () => { throw new Error('must never call baton'); },
  });
  offCancel();
  deleteExecutionBrake(db, brkCancel.brake_id);
  assert.equal(preReserveCalls, 0);
  assert.equal(cancelledOut.state, 'cancelled');
  assert.equal(approvalStatus(db, cancelAprId), 'approved');
  assert.equal(cleanupCount(db, 'r10_cancel_pre_reserve'), 0);
}));

test('v3.2 Codex Round 11/12 Adversarial Remediations (6 Fixes)', () => withTestScope('collabhub-r11-12-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. R11-P1-1: Already-migrated R10 schema + whitespace '[ ]' + pretty meta_json + interrupted migration retry
  const migPath = s.dbPath('r11-mig-retry.sqlite');
  const migProj = s.mkProj('r11-mig-proj');
  let migDb = s.openDb(migPath);
  seedAgents(migDb);
  const deadPid = await getDeadPid();
  const migNow = new Date().toISOString();
  migDb.prepare(`
    INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, require_token_verify, created_at)
    VALUES ('mail:r11-ws-clean', 'r11_old_clean', 'r11-ws-clean', 'mail_lease', ?, 'dsh', '["m.md"]', '[  ]', 0, ?)
  `).run(migProj, migNow);
  migDb.prepare(`
    INSERT INTO tasks (task_id, project_dir, member, role, channel, title, prompt, state, dispatch_token, mail_reserve_attempted, meta_json, created_at, updated_at)
    VALUES ('r11_pretty_task', ?, 'dsh', 'tester', 'dsh-baton', 't', 'p', 'dispatching', 'r11-pretty-tok', 0, ?, ?, ?)
  `).run(migProj, JSON.stringify({ pre_send_pending: true, pre_send_pid: deadPid, reserve_paths: ['p.md'] }, null, 2), migNow, migNow);
  migDb.exec("DELETE FROM schema_migrations WHERE migration_id IN ('v320_r12_mail_lease_verify_backfill', 'v320_r13_mail_lease_verify_backfill'); CREATE TRIGGER r11_abort_mig BEFORE UPDATE ON pre_send_lease_cleanups BEGIN SELECT RAISE(ABORT, 'mig_interrupted'); END;");
  s.closeDb(migDb);

  assert.throws(() => s.openDb(migPath), /mig_interrupted/);
  const rawConn = s.openRawDb(migPath);
  rawConn.exec('DROP TRIGGER r11_abort_mig;');
  s.closeRawDb(rawConn);

  migDb = s.openDb(migPath);
  assert.equal(migDb.prepare("SELECT require_token_verify FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r11-ws-clean'").get().require_token_verify, 1);
  assert.equal(migDb.prepare("SELECT mail_reserve_attempted FROM tasks WHERE task_id = 'r11_pretty_task'").get().mail_reserve_attempted, 1);

  const lookups = [];
  const releasedIds = [];
  reconcilePreSendDispatchRollbacks(migDb, {
    findMailReservationsByToken: async ({ dispatchToken }) => { lookups.push(dispatchToken); return { verified: true, reservation_ids: dispatchToken === 'r11-pretty-tok' ? [501] : [] }; },
    releaseMailPaths: async (arg) => { releasedIds.push(...(arg.reservationIds || [])); return { synced: true }; },
  });
  await sleepMs(30);
  assert.equal(lookups.includes('r11-ws-clean'), true);
  assert.equal(lookups.includes('r11-pretty-tok'), true);
  assert.deepEqual(releasedIds, [501]);
  assert.equal(cleanupCount(migDb), 0);

  // 2 & 5. R11-P1-2 & R11-P2-3: :memory: db.prepare('BEGIN').run() update isolation + 'COMMIT; BEGIN' SSE/events continuity
  const memDb = s.openDb(':memory:');
  const memSrv = await s.startServer(memDb, { dispatchDeps: { workspaceRoot: tmp.ws } });
  try {
    const anchorId = logEvent(memDb, { eventType: 'fixture.anchor', actor: 'test', payload: { v: 1 } });
    memDb.prepare('BEGIN').run();
    memDb.prepare("UPDATE events SET event_type = 'dirty.mutated' WHERE id = ?").run(anchorId);
    const evDuringUpdate = (await memSrv.raw('/api/events?limit=80')).json;
    assert.equal(evDuringUpdate.events.some((e) => e.event_type === 'fixture.anchor'), true);
    assert.equal(evDuringUpdate.events.some((e) => e.event_type === 'dirty.mutated'), false);
    memDb.prepare('ROLLBACK').run();

    memDb.exec('BEGIN;');
    logEvent(memDb, { eventType: 'r11.tx1.delta', actor: 'test', payload: { tx: 1 } });
    memDb.exec('COMMIT; BEGIN');
    assert.equal((await memSrv.raw('/api/events?limit=80')).json.events.some((e) => e.event_type === 'r11.tx1.delta'), true);

    const tx2Stream = memSrv.sse();
    await tx2Stream.waitConnected();
    assert.equal(tx2Stream.buffer().includes('r11.tx1.delta'), false);
    logEvent(memDb, { eventType: 'r11.tx2.after_connect', actor: 'test', payload: { tx: 2 } });
    memDb.exec('COMMIT;');
    await sleepMs(80);
    assert.equal(tx2Stream.buffer().includes('r11.tx1.delta'), false);
    assert.equal(tx2Stream.buffer().includes('r11.tx2.after_connect'), true);
    tx2Stream.close();
  } finally {
    try { if (memDb.isTransaction) memDb.exec('ROLLBACK;'); } catch {}
    await memSrv.close();
  }

  // 3. R11-P2-1: Mixed partial-ID grant triggers token lookup and releases ALL active IDs [41, 42]
  const r11Proj = s.mkProj('r11-mixed-proj');
  const heldMixed = new Set([41, 42]);
  let mixedLookups = 0;
  await assert.rejects(
    () => dispatchBackgroundTask(db, dshTask('r11_mixed_grant', r11Proj, 'Mixed partial ID grant', { reservePaths: ['a.mjs', 'b.mjs'] }), {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41, path: 'a.mjs' }, { path_pattern: 'b.mjs' }], has_conflicts: true, conflicts: [{ reason: 'overlap' }] }),
      findMailReservationsByToken: async () => { mixedLookups += 1; return { verified: true, reservation_ids: [41, 42] }; },
      releaseMailPaths: async (arg) => { assert.equal(arg.requireReservationIds, true); for (const id of arg.reservationIds || []) heldMixed.delete(id); return { synced: true }; },
    }),
    /File reservation conflict/,
  );
  assert.equal(mixedLookups, 1);
  assert.equal(heldMixed.size, 0);
  assert.equal(cleanupCount(db, 'r11_mixed_grant'), 0);

  // 4. R11-P2-2: Lost file_reservation_paths ACK triggers token recovery instead of dropping lease
  const rpcLost = mockMailRpc(s, {
    slug: 'r11-lost-ack',
    onCall: (m) => { if (m.params?.name === 'file_reservation_paths') throw new Error('fixture ACK lost after grant'); },
  });
  const brkLost = saveGate(db, 'r11_lost_ack_gate');
  const lostItem = recordImprovementItem(db, { title: 'R11 lost ACK', category: 'reliability' });
  const lostInp = dshTask('r11_lost_ack_task', r11Proj, 'Lost ACK recovery', { reservePaths: ['lost.mjs'], upgradeItemId: lostItem.item_id });
  try {
    const directLost = await reserveMailPaths({ projectDir: r11Proj, member: 'dsh', paths: ['lost.mjs'], reason: 'test' });
    assert.equal(directLost.synced, false);
    assert.equal(directLost.attempted, true);

    const lostAprId = await approveGatedDispatch(db, lostInp, { workspaceRoot: tmp.ws });
    let lostRelCalls = 0;
    let lostReleasedIds = null;
    await withTempTrigger(
      db, 'r11_fail_lost', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'lost p2 abort'); END;",
      () => assert.rejects(
        () => dispatchBackgroundTask(db, { ...lostInp, approvalId: lostAprId }, {
          workspaceRoot: tmp.ws, reserveMailPaths,
          findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [41] }),
          releaseMailPaths: async (arg) => { lostRelCalls += 1; lostReleasedIds = arg.reservationIds; return { synced: lostRelCalls > 1 }; },
        }),
        /lost p2 abort/,
      ),
    );
    assert.equal(lostRelCalls, 1);
    assert.deepEqual(lostReleasedIds, [41]);
    assert.equal(cleanupCount(db, 'r11_lost_ack_task'), 1);

    reconcilePreSendDispatchRollbacks(db);
    await sleepMs(25);
    assert.equal(lostRelCalls, 2);
    assert.equal(cleanupCount(db, 'r11_lost_ack_task'), 0);
  } finally {
    rpcLost.restore();
    deleteExecutionBrake(db, brkLost.brake_id);
  }

  // 6. R11-P3-1: Unsafe integer IDs rejected symmetrically in both numeric and string forms
  let unsafeIdVal = 9007199254740993;
  const rpcUnsafe = mockMailRpc(s, { slug: 'r11-unsafe-proj', getList: () => [{ id: unsafeIdVal, agent_name: 'SilverWolf', reason: 't #tok-safe-int' }] });
  const safeQ = { projectDir: path.join(tmp.ws, 'r11-unsafe-proj'), member: 'dsh', dispatchToken: 'tok-safe-int' };
  unsafeIdVal = 9007199254740992;
  assert.equal((await findMailReservationsByToken(safeQ)).verified, false);
  unsafeIdVal = '9007199254740993';
  assert.equal((await findMailReservationsByToken(safeQ)).verified, false);
  unsafeIdVal = 41;
  const validRes = await findMailReservationsByToken(safeQ);
  rpcUnsafe.restore();
  assert.equal(validRes.verified, true);
  assert.deepEqual(validRes.reservation_ids, [41]);
}));

test('v3.2 Codex Round 12/13 Adversarial Remediations (5 Fixes)', () => withTestScope('collabhub-r12-13-', async (s) => {
  const { tmp } = s;
  const db = s.openDb(':memory:');
  seedAgents(db);

  // 1. R12-P1-1: generic-cli & openai-http terminal paths reuse grant classification, token verify & retry ledger
  const r12Proj = s.mkProj('r12-driver-proj');
  registerAgent(db, { agentId: 'r12http', name: 'R12Http', roles: ['tester'], driver: 'openai-http', config: { base_url: 'http://127.0.0.1:1/v1', model: 'fixture' } });
  regCli(db, 'r12cli', 'R12Cli');

  // (a) openai-http + allowLeaseConflict: true + granted: [] -> zero releaseMailPaths calls
  let heldZero = true;
  let zeroRelCalls = 0;
  const httpZeroOut = await dispatchBackgroundTask(db, {
    taskId: 'r12_http_zero', member: 'r12http', role: 'tester', projectDir: r12Proj,
    prompt: 'Zero grant allowConflict test', reservePaths: ['a.mjs'], allowLeaseConflict: true, injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }),
    releaseMailPaths: async () => { zeroRelCalls += 1; heldZero = false; return { synced: true }; },
    runOpenAiHttp: async () => ({ id: 'resp-zero', content: 'ok', model: 'fixture', usage: {} }),
  });
  assert.equal(httpZeroOut.state, 'completed');
  assert.equal(zeroRelCalls, 0);
  assert.equal(heldZero, true);
  assert.equal(cleanupCount(db, 'r12_http_zero'), 0);

  // (b) generic-cli + mixed partial grant [{id: 41}, {path: 'b'}] -> looks up via token and releases BOTH [41, 42]
  const heldMixed = new Set([41, 42]);
  let mixedLookups = 0;
  const cliMixedOut = await dispatchBackgroundTask(db, {
    taskId: 'r12_cli_mixed', member: 'r12cli', role: 'tester', projectDir: r12Proj,
    prompt: 'Mixed partial grant CLI test', reservePaths: ['a.mjs', 'b.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41, path: 'a.mjs' }, { path_pattern: 'b.mjs' }], has_conflicts: false, conflicts: [] }),
    findMailReservationsByToken: async () => { mixedLookups += 1; return { verified: true, reservation_ids: [41, 42] }; },
    releaseMailPaths: async (arg) => { assert.equal(arg.requireReservationIds, true); for (const id of arg.reservationIds || []) heldMixed.delete(id); return { synced: true }; },
    runGenericCli: async () => ({ stdout: 'done', exitCode: 0 }),
  });
  assert.equal(cliMixedOut.state, 'completed');
  assert.equal(mixedLookups, 1);
  assert.equal(heldMixed.size, 0);
  assert.equal(cleanupCount(db, 'r12_cli_mixed'), 0);

  // (c) openai-http + lost ACK { synced: false, attempted: true } + failed first release -> durable retry frees lease [91]
  let lostHeld = true;
  let lostRelCalls = 0;
  const httpLostOut = await dispatchBackgroundTask(db, {
    taskId: 'r12_http_lost_ack', member: 'r12http', role: 'tester', projectDir: r12Proj,
    prompt: 'Lost ACK completed HTTP test', reservePaths: ['lost.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: false, attempted: true, reason: 'ack timeout' }),
    findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [91] }),
    releaseMailPaths: async (arg) => {
      lostRelCalls += 1;
      assert.deepEqual(arg.reservationIds, [91]);
      assert.equal(arg.requireReservationIds, true);
      if (lostRelCalls === 1) return { synced: false };
      lostHeld = false;
      return { synced: true };
    },
    runOpenAiHttp: async () => ({ id: 'resp-lost', content: 'ok', model: 'fixture', usage: {} }),
  });
  assert.equal(httpLostOut.state, 'completed');
  assert.equal(lostRelCalls, 1);
  assert.equal(lostHeld, true);
  assert.equal(cleanupCount(db, 'r12_http_lost_ack'), 1);
  reconcilePreSendDispatchRollbacks(db);
  await sleepMs(25);
  assert.equal(lostRelCalls, 2);
  assert.equal(lostHeld, false);
  assert.equal(cleanupCount(db, 'r12_http_lost_ack'), 0);

  // 2. R12-P2-1: Uncertain lost-ACK retains cleanup row when first token lookup returns empty before remote grants
  const r12Brk = saveGate(db, 'r12_ack_win_gate');
  const r12Item = recordImprovementItem(db, { title: 'R12 uncertain ACK window', category: 'reliability' });
  const ackInp = dshTask('r12_ack_recheck', r12Proj, 'Delayed remote materialization', { reservePaths: ['delay.mjs'], upgradeItemId: r12Item.item_id });
  const ackAprId = await approveGatedDispatch(db, ackInp, { workspaceRoot: tmp.ws });

  let materialized = false;
  let ackLookups = 0;
  let ackReleased = false;
  const ackFind = async () => { ackLookups += 1; return { verified: true, reservation_ids: materialized ? [41] : [] }; };
  const ackRelease = async (arg) => { assert.deepEqual(arg.reservationIds, [41]); ackReleased = true; return { synced: true }; };
  await withTempTrigger(
    db, 'r12_fail_ack', "BEFORE UPDATE OF linked_task_id ON improvement_items BEGIN SELECT RAISE(ABORT, 'ack p2 abort'); END;",
    () => assert.rejects(() => dispatchBackgroundTask(db, { ...ackInp, approvalId: ackAprId }, {
      workspaceRoot: tmp.ws,
      reserveMailPaths: async () => ({ synced: false, attempted: true, reason: 'mock timeout' }),
      findMailReservationsByToken: ackFind, releaseMailPaths: ackRelease,
    }), /ack p2 abort/),
  );
  assert.equal(ackLookups, 1);
  assert.equal(ackReleased, false);
  assert.equal(cleanupCount(db, 'r12_ack_recheck'), 1);

  reconcilePreSendDispatchRollbacks(db, { findMailReservationsByToken: ackFind, releaseMailPaths: ackRelease });
  await sleepMs(25);
  assert.equal(ackLookups, 2);
  assert.equal(ackReleased, false);
  assert.equal(cleanupCount(db, 'r12_ack_recheck'), 1);

  materialized = true;
  reconcilePreSendDispatchRollbacks(db, { findMailReservationsByToken: ackFind, releaseMailPaths: ackRelease });
  await sleepMs(25);
  assert.equal(ackLookups, 3);
  assert.equal(ackReleased, true);
  assert.equal(cleanupCount(db, 'r12_ack_recheck'), 0);
  deleteExecutionBrake(db, r12Brk.brake_id);

  // 3. R12-P2-2: Legacy partial-ID cleanup row '[41]' migrates to require_token_verify=1 & unions [41, 42]
  const partDbPath = s.dbPath('r12-partial-id.sqlite');
  let partDb = s.openDb(partDbPath);
  partDb.prepare(`INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, require_token_verify, created_at) VALUES ('mail:r12-part-tok', 'r12_part_task', 'r12-part-tok', 'mail_lease', ?, 'dsh', '["x.md"]', '[41]', 0, ?)`).run(r12Proj, new Date().toISOString());
  partDb.exec("DELETE FROM schema_migrations WHERE migration_id = 'v320_r13_mail_lease_verify_backfill';");
  s.closeDb(partDb);

  partDb = s.openDb(partDbPath);
  const partRow = partDb.prepare("SELECT require_token_verify, reservation_ids_json FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r12-part-tok'").get();
  assert.equal(partRow.require_token_verify, 1);
  assert.equal(partRow.reservation_ids_json, '[41]');
  let partRelIds = null;
  reconcilePreSendDispatchRollbacks(partDb, { findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [41, 42] }), releaseMailPaths: async (arg) => { partRelIds = arg.reservationIds; return { synced: true }; } });
  await sleepMs(25);
  assert.deepEqual(partRelIds, [41, 42]);
  assert.equal(countRows(partDb, "SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = 'mail:r12-part-tok'"), 0);

  // 4 & 5. R12-P2-3 & R12-P2-4: StatementSync.iterate().next() TX delivery/SSE + comment-safe trigger DDL in exec
  const iterDb = s.openDb(':memory:');
  const iterSrv = await s.startServer(iterDb, { dispatchDeps: { workspaceRoot: tmp.ws } });
  let busHits = 0;
  const offIter = s.onBus((e) => { if (e.type === 'r12.iter.event') busHits += 1; });
  try {
    iterDb.exec('CREATE TABLE r12_base(n INTEGER); CREATE TABLE r12_audit(n INTEGER);');
    iterDb.exec('BEGIN; CREATE /* fixture instrumentation */ TRIGGER r12_trig AFTER INSERT ON r12_base BEGIN INSERT INTO r12_audit VALUES (new.n); END; COMMIT;');
    assert.equal(iterDb.isTransaction, false);
    iterDb.prepare('INSERT INTO r12_base VALUES (42)').run();
    assert.equal(iterDb.prepare('SELECT n FROM r12_audit').get()?.n, 42);

    const beginIter = iterDb.prepare('BEGIN').iterate();
    assert.equal(iterDb.isTransaction, false);
    beginIter.next();
    assert.equal(iterDb.isTransaction, true);

    const iterStream = iterSrv.sse();
    await iterStream.waitConnected();
    logEvent(iterDb, { eventType: 'r12.iter.event', actor: 'test', payload: { ok: 1 } });
    assert.equal(busHits, 0);
    assert.equal(iterStream.buffer().includes('r12.iter.event'), false);

    const commitIter = iterDb.prepare('COMMIT').iterate();
    assert.equal(iterDb.isTransaction, true);
    commitIter.next();
    assert.equal(iterDb.isTransaction, false);
    assert.equal(busHits, 1);
    await sleepMs(60);
    assert.equal(iterStream.buffer().includes('r12.iter.event'), true);
    iterStream.close();
  } finally {
    offIter();
    try { if (iterDb.isTransaction) iterDb.exec('ROLLBACK;'); } catch {}
    await iterSrv.close();
  }
}));

test('v3.2 Codex Round 13/14 Adversarial Remediations (4 Fixes)', () => withTestScope('collabhub-r13-14-', async (s) => {
  const { tmp } = s;
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const projA = s.mkProj('r13-crash-proj');

  const runCompletedCrashChild = (dbPath, taskId, extraInput, reserveExpr) => {
    s.closeDb(s.openDb(dbPath));
    const script = [
      "import { openHubDb } from './src/db.mjs';",
      "import { hubBus } from './src/event-bus.mjs';",
      "import { dispatchBackgroundTask } from './src/executors.mjs';",
      "import { registerAgent } from './src/registry.mjs';",
      'const db = openHubDb(process.env.FIX_DB);',
      "registerAgent(db, { agentId: 'r13cli', name: 'R13Cli', roles: ['tester'], driver: 'generic-cli', config: { command: 'node' } });",
      `hubBus.on('hub-event', (ev) => { if (ev.type === 'task.completed' && ev.task_id === ${JSON.stringify(taskId)}) process.exit(0); });`,
      `await dispatchBackgroundTask(db, { taskId: ${JSON.stringify(taskId)}, member: 'r13cli', role: 'tester', projectDir: process.env.FIX_PROJ, prompt: 'crash', reservePaths: ['a.mjs'], injectGuardrails: false, ...${JSON.stringify(extraInput)} }, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => (${reserveExpr}), runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }) });`,
    ].join(' ');
    const res = runNodeModule(script, { cwd: repoRoot, env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: dbPath, FIX_DB: dbPath, FIX_WS: tmp.ws, FIX_PROJ: projA } });
    assert.equal(res.status, 0, res.stderr);
  };

  // 1. R13-P1 (a): Crash inside task.completed listener preserves durable Mail lease cleanup [41]
  const crashDbPath = s.dbPath('r13-crash.sqlite');
  runCompletedCrashChild(crashDbPath, 'r13_crash_completed', {}, '{ synced: true, granted: [{ id: 41 }], has_conflicts: false }');
  const dbA = s.openDb(crashDbPath);
  assert.equal(taskState(dbA, 'r13_crash_completed'), 'completed');
  const rowA = dbA.prepare("SELECT kind, reservation_ids_json, require_token_verify FROM pre_send_lease_cleanups WHERE task_id = 'r13_crash_completed'").get();
  assert.ok(rowA, 'pre_send_lease_cleanups row must commit atomically with terminal completed state');
  assert.equal(rowA.kind, 'mail_lease');
  assert.equal(rowA.reservation_ids_json, '[41]');
  assert.equal(rowA.require_token_verify, 0);
  let recRelA = null;
  reconcilePreSendDispatchRollbacks(dbA, { releaseMailPaths: async (arg) => { recRelA = arg; return { synced: true }; } });
  await sleepMs(25);
  assert.equal(recRelA?.requireReservationIds, true);
  assert.deepEqual(recRelA?.reservationIds, [41]);
  assert.equal(cleanupCount(dbA, 'r13_crash_completed'), 0);

  // 2. R13-P1 (b): External write lock on terminal cleanup + reopen DB preserves [41, 42]
  const lockDbPath = s.dbPath('r13-lock.sqlite');
  const lockDb1 = s.openDb(lockDbPath);
  lockDb1.exec('PRAGMA busy_timeout = 80;');
  regCli(lockDb1, 'r13cli', 'R13Cli');
  const lockerConn = s.openRawDb(lockDbPath);
  lockerConn.exec('PRAGMA busy_timeout = 80;');
  let lockerHeld = false;
  const offLock = s.onBus((ev) => {
    if (ev.type === 'task.completed' && ev.task_id === 'r13_lock_completed' && !lockerHeld) {
      lockerConn.exec('BEGIN IMMEDIATE;');
      lockerHeld = true;
    }
  });
  const lockOut = await dispatchBackgroundTask(lockDb1, {
    taskId: 'r13_lock_completed', member: 'r13cli', role: 'tester', projectDir: projA,
    prompt: 'write lock on terminal lease release', reservePaths: ['a.mjs', 'b.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
    releaseMailPaths: async () => ({ synced: false }),
    runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
  });
  offLock();
  assert.equal(lockOut.state, 'completed');
  assert.equal(lockerHeld, true);
  s.closeDb(lockDb1);
  s.closeRawDb(lockerConn);

  const lockDb2 = s.openDb(lockDbPath);
  assert.equal(taskState(lockDb2, 'r13_lock_completed'), 'completed');
  assert.equal(lockDb2.prepare("SELECT reservation_ids_json FROM pre_send_lease_cleanups WHERE task_id = 'r13_lock_completed'").get()?.reservation_ids_json, '[41,42]');
  let relIdsL = null;
  reconcilePreSendDispatchRollbacks(lockDb2, { releaseMailPaths: async (arg) => { relIdsL = arg.reservationIds; return { synced: true }; } });
  await sleepMs(25);
  assert.deepEqual(relIdsL, [41, 42]);
  assert.equal(cleanupCount(lockDb2, 'r13_lock_completed'), 0);

  // 3. R13-P1 (c): Confirmed zero-grant allowLeaseConflict crash inserts zero cleanup rows
  const zeroDbPath = s.dbPath('r13-zero.sqlite');
  runCompletedCrashChild(zeroDbPath, 'r13_zero_crash', { allowLeaseConflict: true }, "{ synced: true, granted: [], granted_known: true, has_conflicts: true, conflicts: [{ holder: 'other' }] }");
  const dbZ = s.openDb(zeroDbPath);
  assert.equal(taskState(dbZ, 'r13_zero_crash'), 'completed');
  assert.equal(cleanupCount(dbZ, 'r13_zero_crash'), 0);

  // 4. R13-P2-1: Dead dispatcher process in reserveMailPaths sets verify_until on crash recovery
  const deadResDbPath = s.dbPath('r13-dead-res.sqlite');
  const deadDbInit = s.openDb(deadResDbPath);
  seedAgents(deadDbInit);
  saveGate(deadDbInit, 'r13_dead_gate');
  const baseInp = dshTask('r13_dead_reserve', projA, 'exit inside reserveMailPaths', { reservePaths: ['late.mjs'] });
  const deadAprId = await approveGatedDispatch(deadDbInit, baseInp, { workspaceRoot: tmp.ws });
  s.closeDb(deadDbInit);

  const crDead = runNodeModule(
    "import { openHubDb } from './src/db.mjs'; import { dispatchBackgroundTask } from './src/executors.mjs'; const db = openHubDb(process.env.FIX_DB); const inp = JSON.parse(process.env.FIX_INPUT); await dispatchBackgroundTask(db, inp, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => process.exit(74) });",
    { cwd: repoRoot, env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: deadResDbPath, FIX_DB: deadResDbPath, FIX_WS: tmp.ws, FIX_INPUT: JSON.stringify({ ...baseInp, approvalId: deadAprId }) } },
  );
  assert.equal(crDead.status, 74, crDead.stderr);

  const deadRec1 = s.openDb(deadResDbPath);
  let lateRel1 = 0;
  reconcilePreSendDispatchRollbacks(deadRec1, { findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [] }), releaseMailPaths: async () => { lateRel1 += 1; return { synced: true }; } });
  await sleepMs(25);
  assert.equal(lateRel1, 0);
  const retained = deadRec1.prepare("SELECT require_token_verify, verify_until FROM pre_send_lease_cleanups WHERE task_id = 'r13_dead_reserve'").get();
  assert.ok(retained, 'first empty lookup after dispatcher crash must retain row in verify_until window');
  assert.equal(retained.require_token_verify, 1);
  assert.ok(Date.parse(retained.verify_until) > Date.now());
  s.closeDb(deadRec1);

  const deadRec2 = s.openDb(deadResDbPath);
  let lateIds2 = null;
  reconcilePreSendDispatchRollbacks(deadRec2, { findMailReservationsByToken: async () => ({ verified: true, reservation_ids: [63] }), releaseMailPaths: async (arg) => { lateIds2 = arg.reservationIds; return { synced: true }; } });
  await sleepMs(25);
  assert.deepEqual(lateIds2, [63]);
  assert.equal(cleanupCount(deadRec2, 'r13_dead_reserve'), 0);

  // 5 & 6. R13-P2-2 & R13-P2-3: Leading semicolons in prepare/exec TCL + new.end trigger columns
  const semiDb = s.openDb(':memory:');
  const semiSrv = await s.startServer(semiDb, { dispatchDeps: { workspaceRoot: tmp.ws } });
  let semiHits = 0;
  const offSemi = s.onBus((e) => { if (String(e.type).startsWith('r13.semi.')) semiHits += 1; });
  try {
    semiDb.exec(`
      BEGIN;
      CREATE TABLE r13_audit(v INTEGER);
      CREATE TABLE r13_src("end" INTEGER, "case" INTEGER, "begin" INTEGER);
      CREATE /* c */ TRIGGER r13_end_col AFTER INSERT ON r13_src WHEN new."begin" > 0 BEGIN
        INSERT INTO r13_audit SELECT new.end;
        INSERT INTO r13_audit SELECT CASE WHEN new."case" > 0 THEN new.end + 1 ELSE 0 END;
      END;
      INSERT INTO r13_src VALUES (42, 1, 1);
      COMMIT;
    `);
    assert.equal(semiDb.isTransaction, false);
    assert.deepEqual(semiDb.prepare('SELECT v FROM r13_audit ORDER BY rowid ASC').all().map((r) => r.v), [42, 43]);

    logEvent(semiDb, { eventType: 'r13.semi.base', actor: 'test', payload: { seq: 0 } });
    const hitsBeforeLeadBegin = semiHits;
    const beginSemiIter = semiDb.prepare('; BEGIN').iterate();
    assert.equal(semiDb.isTransaction, false);
    beginSemiIter.next();
    assert.equal(semiDb.isTransaction, true);

    const semiStream = semiSrv.sse();
    await semiStream.waitConnected();
    logEvent(semiDb, { eventType: 'r13.semi.delta', actor: 'test', payload: { seq: 1 } });
    assert.equal(semiHits, hitsBeforeLeadBegin);
    assert.equal(semiStream.buffer().includes('r13.semi.delta'), false);

    const restPre = (await semiSrv.raw('/api/events?limit=20')).json;
    assert.equal(restPre.events.some((e) => e.event_type === 'r13.semi.base'), true);
    assert.equal(restPre.events.some((e) => e.event_type === 'r13.semi.delta'), false);

    semiDb.prepare(' ; ; -- lead\n /* block */ ; COMMIT').iterate().next();
    assert.equal(semiDb.isTransaction, false);
    assert.equal(semiHits, hitsBeforeLeadBegin + 1);
    await sleepMs(60);
    assert.equal(semiStream.buffer().includes('r13.semi.delta'), true);
    semiStream.close();

    semiDb.prepare('; BEGIN').iterate().next();
    logEvent(semiDb, { eventType: 'r13.semi.rb', actor: 'test', payload: { seq: 2 } });
    semiDb.prepare(' ; ROLLBACK').iterate().next();
    assert.equal(semiDb.isTransaction, false);
    assert.equal(countEvents(semiDb, 'r13.semi.rb'), 0);
    assert.equal(semiHits, hitsBeforeLeadBegin + 1);
  } finally {
    offSemi();
    try { if (semiDb.isTransaction) semiDb.exec('ROLLBACK;'); } catch {}
    await semiSrv.close();
  }
}));

test('v3.2 Codex Round 14/15 Adversarial Remediations (3 Fixes)', () => withTestScope('collabhub-r14-15-', async (s) => {
  const { tmp } = s;
  const repoRoot = path.resolve(import.meta.dirname, '..');

  // 1 & 2. R14-P1-1 (a,b): Outer caller TX defers Mail release until COMMIT/ROLLBACK & SAVEPOINT rolls back on cleanup failure
  const txProj = s.mkProj('r14-tx-proj');
  const txDbPath = s.dbPath('r14-outer-tx.sqlite');
  const txDb = s.openDb(txDbPath);
  txDb.exec('PRAGMA busy_timeout = 200;');
  seedAgents(txDb);
  regCli(txDb, 'r14cli', 'R14Cli');
  const readerConn = s.openRawDb(txDbPath);
  readerConn.exec('PRAGMA busy_timeout = 200;');

  let rbRelCalls = 0;
  const outRb = await dispatchBackgroundTask(txDb, {
    taskId: 'r14_tx_rb', member: 'r14cli', role: 'tester', projectDir: txProj,
    prompt: 'Outer TX rollback test', reservePaths: ['rb.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
    releaseMailPaths: async () => { rbRelCalls += 1; return { synced: true }; },
    runGenericCli: async () => { txDb.exec('BEGIN;'); return { stdout: 'ok', exitCode: 0 }; },
  });
  assert.equal(outRb.state, 'completed');
  assert.equal(taskState(readerConn, 'r14_tx_rb'), 'running');
  assert.equal(rbRelCalls, 0);
  txDb.exec('ROLLBACK;');
  await sleepMs(30);
  assert.equal(taskState(txDb, 'r14_tx_rb'), 'running');
  assert.equal(cleanupCount(txDb, 'r14_tx_rb'), 0);
  assert.equal(rbRelCalls, 0);

  let cmtRelCalls = 0;
  let cmtRelIds = null;
  const outCmt = await dispatchBackgroundTask(txDb, {
    taskId: 'r14_tx_cmt', member: 'r14cli', role: 'tester', projectDir: txProj,
    prompt: 'Outer TX commit test', reservePaths: ['cmt.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws,
    reserveMailPaths: async () => ({ synced: true, granted: [{ id: 41 }, { id: 42 }], has_conflicts: false }),
    releaseMailPaths: async (arg) => { cmtRelCalls += 1; cmtRelIds = arg.reservationIds; assert.equal(arg.requireReservationIds, true); return { synced: true }; },
    runGenericCli: async () => { txDb.exec('BEGIN;'); return { stdout: 'ok', exitCode: 0 }; },
  });
  assert.equal(outCmt.state, 'completed');
  assert.equal(taskState(readerConn, 'r14_tx_cmt'), 'running');
  assert.equal(cmtRelCalls, 0);
  txDb.exec('COMMIT;');
  await sleepMs(40);
  assert.equal(taskState(readerConn, 'r14_tx_cmt'), 'completed');
  assert.equal(cmtRelCalls, 1);
  assert.deepEqual(cmtRelIds, [41, 42]);
  assert.equal(cleanupCount(txDb, 'r14_tx_cmt'), 0);

  const dshSp = await dispatchBackgroundTask(txDb, {
    taskId: 'r14_sp_dsh', member: 'dsh', role: 'tester', projectDir: txProj,
    prompt: 'Savepoint rollback on cleanup failure', reservePaths: ['sp.mjs'], injectGuardrails: false,
  }, { workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 51 }], has_conflicts: false }), callBaton: async () => ({ run_id: 'r14-run-sp' }) });
  assert.equal(dshSp.state, 'running');
  await withTempTrigger(
    txDb, 'r14_fail_cleanup', "BEFORE INSERT ON pre_send_lease_cleanups WHEN NEW.task_id = 'r14_sp_dsh' BEGIN SELECT RAISE(ABORT, 'r14 cleanup fail'); END;",
    async () => {
      txDb.exec('BEGIN;');
      await assert.rejects(() => pollBackgroundTask(txDb, 'r14_sp_dsh', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', result: 'ok' }) }), /r14 cleanup fail/);
      txDb.exec('COMMIT;');
    },
  );
  assert.equal(taskState(txDb, 'r14_sp_dsh'), 'running');
  assert.equal(cleanupCount(txDb, 'r14_sp_dsh'), 0);

  // 3. R14-P1-2: Concurrent recovery vs task process never double-releases or deletes in-flight claim
  const raceDb = s.openDb(':memory:');
  regCli(raceDb, 'r14cli', 'R14Cli');
  const helperChild = s.trackChild(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { windowsHide: true }));
  const remotePid = helperChild.pid;

  const markRemoteOnComplete = (taskId, tok) => s.onBus((ev) => {
    if (ev.type === 'task.completed' && ev.task_id === taskId) {
      raceDb.prepare('UPDATE pre_send_lease_cleanups SET in_flight_pid = ?, in_flight_at = ?, in_flight_token = ? WHERE task_id = ?').run(remotePid, new Date().toISOString(), tok, taskId);
    }
  });

  // (a) known_ids claimed by remote alive PID
  let remoteIdsCalls = 0;
  const offA = markRemoteOnComplete('r14_race_ids', 'tok-remote-r14');
  const outIdsRace = await dispatchBackgroundTask(raceDb, {
    taskId: 'r14_race_ids', member: 'r14cli', role: 'tester', projectDir: txProj,
    prompt: 'Remote PID in_flight known_ids race', reservePaths: ['race-ids.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 71 }, { id: 72 }], has_conflicts: false }),
    releaseMailPaths: async () => { remoteIdsCalls += 1; return { synced: true }; }, runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
  });
  offA();
  assert.equal(outIdsRace.state, 'completed');
  assert.equal(remoteIdsCalls, 0);
  const keptRow = raceDb.prepare("SELECT in_flight_pid, in_flight_token FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_ids'").get();
  assert.equal(keptRow?.in_flight_pid, remotePid);
  assert.equal(keptRow?.in_flight_token, 'tok-remote-r14');
  raceDb.prepare("UPDATE pre_send_lease_cleanups SET in_flight_pid = NULL, in_flight_at = NULL, in_flight_token = NULL WHERE task_id = 'r14_race_ids'").run();
  reconcilePreSendDispatchRollbacks(raceDb);
  await sleepMs(25);
  assert.equal(remoteIdsCalls, 1);
  assert.equal(cleanupCount(raceDb, 'r14_race_ids'), 0);

  // (b) Same-process paused recovery -> awaits existing in-flight release (1 call total)
  let sameCalls = 0;
  const pausedRec = deferred();
  const recEntered = deferred();
  const offB = s.onBus((ev) => {
    if (ev.type === 'task.completed' && ev.task_id === 'r14_race_same') {
      reconcilePreSendDispatchRollbacks(raceDb, {
        releaseMailPaths: async (arg) => { sameCalls += 1; assert.deepEqual(arg.reservationIds, [81]); recEntered.resolve(); await pausedRec.promise; return { synced: true }; },
      });
    }
  });
  const taskDispatchPromise = dispatchBackgroundTask(raceDb, {
    taskId: 'r14_race_same', member: 'r14cli', role: 'tester', projectDir: txProj,
    prompt: 'Paused recovery vs task process race', reservePaths: ['race-same.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 81 }], has_conflicts: false }),
    releaseMailPaths: async () => { sameCalls += 1; return { synced: true }; }, runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
  });
  await recEntered.promise;
  await sleepMs(25);
  assert.equal(sameCalls, 1);
  assert.equal(cleanupCount(raceDb, 'r14_race_same'), 1);
  pausedRec.resolve();
  await taskDispatchPromise;
  offB();
  assert.equal(sameCalls, 1);
  assert.equal(cleanupCount(raceDb, 'r14_race_same'), 0);

  // (c) legacy_path_only claimed by live remote PID -> keeps placeholder & blocks overlapping dispatch
  let legTaskRelCalls = 0;
  const offC = markRemoteOnComplete('r14_race_leg', 'tok-legacy-r14');
  const outLegRace = await dispatchBackgroundTask(raceDb, {
    taskId: 'r14_race_leg', member: 'r14cli', role: 'tester', projectDir: txProj,
    prompt: 'Legacy path_only in_flight race', reservePaths: ['shared-leg.mjs'], injectGuardrails: false,
  }, {
    workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, has_conflicts: false }),
    releaseMailPaths: async () => { legTaskRelCalls += 1; return { synced: true }; }, runGenericCli: async () => ({ stdout: 'ok', exitCode: 0 }),
  });
  offC();
  assert.equal(outLegRace.state, 'completed');
  assert.equal(legTaskRelCalls, 0);
  assert.equal(raceDb.prepare("SELECT in_flight_token FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_leg'").get()?.in_flight_token, 'tok-legacy-r14');
  await assert.rejects(() => dispatchBackgroundTask(raceDb, { taskId: 'r14_blocked_by_inflight', member: 'r14cli', role: 'tester', projectDir: txProj, prompt: 'Should be blocked', reservePaths: ['shared-leg.mjs'], injectGuardrails: false }, { workspaceRoot: tmp.ws }), /MAIL_LEASE_RELEASE_IN_FLIGHT/);
  raceDb.prepare("DELETE FROM pre_send_lease_cleanups WHERE task_id = 'r14_race_leg'").run();

  // 4. R14-P2: Legacy Room claim ('Task <id>') recovers on terminal crash while protecting subsequent holders
  const legRoom = await openRoom(s, 'r14-leg-room.sqlite', 'r14-leg-room', 'r14-leg-room-proj');
  regCli(legRoom.db, 'r14cli', 'R14Cli');
  s.closeDb(legRoom.db);

  const legCrashScript = [
    "import { openHubDb } from './src/db.mjs';",
    "import { hubBus } from './src/event-bus.mjs';",
    "import { dispatchBackgroundTask } from './src/executors.mjs';",
    'const db = openHubDb(process.env.FIX_DB);',
    "hubBus.on('hub-event', (ev) => { if (ev.type === 'task.completed' && ev.task_id === 'r14_leg_crash') process.exit(0); });",
    "await dispatchBackgroundTask(db, { taskId: 'r14_leg_crash', member: 'r14cli', role: 'tester', projectDir: process.env.FIX_PROJ, prompt: 'legacy room claim crash', reservePaths: ['leg.mjs'], injectGuardrails: false }, { workspaceRoot: process.env.FIX_WS, reserveMailPaths: async () => ({ synced: false, has_conflicts: false }), runGenericCli: async () => { db.prepare(\"UPDATE room_claims SET notes = 'Task r14_leg_crash' WHERE notes LIKE 'Task r14_leg_crash #%'\").run(); return { stdout: 'ok', exitCode: 0 }; } });",
  ].join(' ');
  const crLeg = runNodeModule(legCrashScript, { cwd: repoRoot, env: { ...process.env, COLLAB_HUB_APP_ROOT: tmp.root, COLLAB_HUB_DB_PATH: legRoom.dbPath, FIX_DB: legRoom.dbPath, FIX_WS: tmp.ws, FIX_PROJ: legRoom.proj } });
  assert.equal(crLeg.status, 0, crLeg.stderr);

  const legRoomRec = s.openDb(legRoom.dbPath);
  assert.equal(taskState(legRoomRec, 'r14_leg_crash'), 'completed');
  const legCleanup = legRoomRec.prepare("SELECT kind, expected_notes, claim_id FROM pre_send_lease_cleanups WHERE task_id = 'r14_leg_crash'").get();
  assert.equal(legCleanup?.kind, 'room_claim');
  assert.equal(legCleanup?.expected_notes, 'Task r14_leg_crash');
  reconcilePreSendDispatchRollbacks(legRoomRec);
  assert.equal(legRoomRec.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(legCleanup.claim_id)?.status, 'released');
  assert.equal(cleanupCount(legRoomRec, 'r14_leg_crash'), 0);

  const roomRow = legRoomRec.prepare('SELECT room_id FROM room_claims WHERE claim_id = ?').get(legCleanup.claim_id);
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 600000).toISOString();
  legRoomRec.prepare(`INSERT INTO room_claims (claim_id, room_id, path_glob, owner_agent, task_scope, lease_expires_at, status, notes, created_at, updated_at) VALUES ('clm-r14-next', ?, 'next.mjs', 'other_agent', 'other_scope', ?, 'active', 'Task other_task', ?, ?)`).run(roomRow.room_id, expIso, nowIso, nowIso);
  legRoomRec.prepare(`INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, claim_id, task_scope, expected_notes, created_at) VALUES ('room:legacy:r14_stale_leg:clm-r14-next', 'r14_stale_leg', '', 'room_claim', '', 'r14cli', 'clm-r14-next', 'orig_scope', 'Task r14_stale_leg', ?)`).run(nowIso);
  reconcilePreSendDispatchRollbacks(legRoomRec);
  assert.equal(legRoomRec.prepare("SELECT status FROM room_claims WHERE claim_id = 'clm-r14-next'").get()?.status, 'active');
  assert.equal(cleanupCount(legRoomRec, 'r14_stale_leg'), 0);
}));

test('v3.2 Codex Round 15/16 Adversarial Remediations (2 Fixes)', () => withTestScope('collabhub-r15-16-', async (s) => {
  const { tmp } = s;
  const roomProj = s.mkProj('r15-reenter-room');

  // 1. R15-P1: Synchronous onDbTransactionSettled re-entrancy on Mail claim COMMIT never double-releases
  for (const [label, idsJson] of [['known_ids', '[41]'], ['legacy_path_only', '[]']]) {
    const db = s.openDb(':memory:');
    seedAgents(db);
    let unsub = null;
    let resumeRelease = null;
    try {
      const cleanId = `mail:r15-re-${label}`;
      db.prepare(`INSERT INTO pre_send_lease_cleanups (clean_id, task_id, dispatch_token, kind, project_dir, member, paths_json, reservation_ids_json, created_at) VALUES (?, ?, ?, 'mail_lease', ?, 'dsh', '["reenter.mjs"]', ?, '2026-01-01T00:00:00.000Z')`).run(cleanId, `r15_re_${label}`, `r15-re-${label}`, roomProj, idsJson);
      let calls = 0;
      let nested = 0;
      const entered = deferred();
      const pause = deferred();
      resumeRelease = pause.resolve;
      const dep = {
        releaseMailPaths: async (arg) => {
          calls += 1;
          if (label === 'known_ids') { assert.deepEqual(arg.reservationIds, [41]); assert.equal(arg.requireReservationIds, true); }
          entered.resolve();
          await pause.promise;
          return { synced: true };
        },
      };
      unsub = onDbTransactionSettled(db, () => {
        if (!db.prepare('SELECT in_flight_token FROM pre_send_lease_cleanups WHERE clean_id = ?').get(cleanId)?.in_flight_token) return;
        unsub();
        unsub = null;
        nested += 1;
        reconcilePreSendDispatchRollbacks(db, dep);
      });

      reconcilePreSendDispatchRollbacks(db, dep);
      await entered.promise;
      await new Promise((r) => setImmediate(r));
      assert.equal(nested, 1);
      assert.equal(calls, 1, `re-entrant COMMIT hook must not trigger a second release for ${label}`);
      assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = ?', cleanId), 1);

      let overlapPromise = null;
      let overlapReserveCalls = 0;
      let overlapDone = false;
      if (label === 'legacy_path_only') {
        overlapPromise = dispatchBackgroundTask(db, { taskId: 'r15_overlap_blk', member: 'dsh', role: 'tester', projectDir: roomProj, prompt: 'Overlapping dispatch must wait', reservePaths: ['reenter.mjs'], injectGuardrails: false }, {
          workspaceRoot: tmp.ws,
          reserveMailPaths: async () => { overlapReserveCalls += 1; return { synced: true, has_conflicts: false }; },
          callBaton: async () => ({ run_id: 'r15-overlap-ok' }),
        }).then((res) => { overlapDone = true; return res; });
        await sleepMs(25);
        assert.equal(overlapDone, false);
        assert.equal(overlapReserveCalls, 0);
      }
      resumeRelease();
      resumeRelease = null;
      if (overlapPromise) {
        assert.equal((await overlapPromise).state, 'running');
        assert.equal(overlapReserveCalls, 1);
      } else {
        await sleepMs(25);
      }
      assert.equal(calls, 1);
      assert.equal(countRows(db, 'SELECT COUNT(*) AS n FROM pre_send_lease_cleanups WHERE clean_id = ?', cleanId), 0);
    } finally {
      if (resumeRelease) resumeRelease();
      if (unsub) unsub();
    }
  }

  // 2. R15-P2: ROOM-LOG.md & CLAIMS.md never leak uncommitted or rolled-back TX mutations
  const r15Db = s.openDb(':memory:');
  seedAgents(r15Db);
  await createRoom(r15Db, { name: 'r15-room-tx', projectDir: roomProj, workspaceRoot: tmp.ws });
  const dshTask = await dispatchBackgroundTask(r15Db, {
    taskId: 'r15_room_log_tx', member: 'dsh', role: 'tester', projectDir: roomProj,
    prompt: 'Verify ROOM-LOG.md outer TX consistency', reservePaths: ['log-tx.mjs'], injectGuardrails: false,
  }, { workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 92 }], has_conflicts: false }), callBaton: async () => ({ run_id: 'run-r15-room' }) });
  assert.equal(dshTask.state, 'running');

  const logPath = path.join(roomProj, 'ROOM-LOG.md');
  const claimsPath = path.join(roomProj, 'CLAIMS.md');
  const preRollLog = readText(logPath);
  assert.equal(readText(claimsPath).includes('log-tx.mjs'), true);

  // (a) Outer TX ROLLBACK
  r15Db.exec('BEGIN;');
  assert.equal((await pollBackgroundTask(r15Db, 'r15_room_log_tx', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', final_text: 'done' }) })).state, 'completed');
  assert.equal(readText(logPath), preRollLog, 'ROOM-LOG.md must not append before outer COMMIT');
  r15Db.exec('ROLLBACK;');
  assert.equal(taskState(r15Db, 'r15_room_log_tx'), 'running');
  assert.equal(r15Db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(dshTask.meta.room_claims[0].claim_id)?.status, 'active');
  assert.equal(countRows(r15Db, "SELECT COUNT(*) AS n FROM room_log WHERE message LIKE '%r15_room_log_tx%' AND kind = 'completed'"), 0);
  assert.equal(readText(logPath), preRollLog, 'ROOM-LOG.md must have 0 completion lines after ROLLBACK');
  const claimsAfterRollback = readText(claimsPath);
  assert.equal(claimsAfterRollback.includes('| active |'), true);
  assert.equal(claimsAfterRollback.includes('| released |'), false);

  // (b) Outer TX COMMIT
  r15Db.exec('BEGIN;');
  await pollBackgroundTask(r15Db, 'r15_room_log_tx', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', final_text: 'done' }) });
  assert.equal(readText(logPath), preRollLog);
  r15Db.exec('COMMIT;');
  assert.equal(taskState(r15Db, 'r15_room_log_tx'), 'completed');
  assert.equal(r15Db.prepare('SELECT status FROM room_claims WHERE claim_id = ?').get(dshTask.meta.room_claims[0].claim_id)?.status, 'released');
  assert.equal(countRows(r15Db, "SELECT COUNT(*) AS n FROM room_log WHERE message LIKE '%r15_room_log_tx%' AND kind = 'completed'"), 1);
  assert.equal(readText(logPath).split(/\r?\n/).filter((l) => l.includes('r15_room_log_tx') && l.includes('(completed)')).length, 1);
  const claimsAfterCommit = readText(claimsPath);
  assert.equal(claimsAfterCommit.includes('| released |'), true);
  assert.equal(claimsAfterCommit.includes('| active |'), false);

  // (c) Inner SAVEPOINT rollback inside committed outer TX
  r15Db.exec('BEGIN; SAVEPOINT r15_sp;');
  logRoom(r15Db, 'r15-room-tx', 'savepoint_undone', { actor: 'dsh' });
  r15Db.exec('ROLLBACK TO SAVEPOINT r15_sp; RELEASE SAVEPOINT r15_sp;');
  logRoom(r15Db, 'r15-room-tx', 'savepoint_kept', { actor: 'dsh' });
  r15Db.exec('COMMIT;');
  const spLog = readText(logPath);
  assert.equal(spLog.includes('savepoint_undone'), false);
  assert.equal(spLog.includes('savepoint_kept'), true);
}));

test('v3.2 Codex Round 16/17 Adversarial Remediations (3 P2 Fixes)', () => withTestScope('collabhub-r16-', async (s) => {
  const { tmp } = s;
  const r16 = await openRoom(s, 'r16.db', 'r16-room-proj', 'r16-room-proj');
  seedAgents(r16.db);
  assert.equal(Number(r16.db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'init'").get()?.file_synced), 1);

  // 1. R16-P2-1: Inner savepoint rollback + same-ms identical retry across 24 transactions -> 24 DB rows & 24 Markdown lines
  const fixedPayload = 'savepoint_same_ms_retry';
  for (let i = 0; i < 24; i += 1) {
    r16.db.exec('BEGIN; SAVEPOINT sp_dup;');
    logRoom(r16.db, 'r16-room-proj', fixedPayload, { actor: 'dsh' });
    r16.db.exec('ROLLBACK TO SAVEPOINT sp_dup; RELEASE SAVEPOINT sp_dup;');
    logRoom(r16.db, 'r16-room-proj', fixedPayload, { actor: 'dsh' });
    r16.db.exec('COMMIT;');
  }
  assert.equal(countRows(r16.db, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r16-room-proj' AND message = ?", fixedPayload), 24);
  assert.equal(countRows(r16.db, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r16-room-proj' AND message = ? AND file_synced = 1", fixedPayload), 24);
  const spLines = readText(r16.logPath).split(/\r?\n/).filter((l) => l.includes(fixedPayload));
  assert.equal(spLines.length, 24, `expected 24 lines after 24 savepoint retries, got ${spLines.length}`);
  assert.equal(readText(r16.logPath).split(/\r?\n/).filter((l) => l.includes('(init)')).length, 1);

  // 2a. R16-P2-2a: Transient EBUSY mid-batch pauses remaining rows at file_synced=0 and preserves exact order on catch-up
  const faultedEbusy = await withFsErrorOnce(
    s, 'appendFileSync', (targetPath, data) => String(targetPath).endsWith('ROOM-LOG.md') && String(data).includes('ebusy_fail_2'),
    Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }),
    () => {
      r16.db.exec('BEGIN;');
      for (const m of ['ebusy_ok_1', 'ebusy_fail_2', 'ebusy_after_3']) logRoom(r16.db, 'r16-room-proj', m, { actor: 'dsh' });
      r16.db.exec('COMMIT;');
    },
  );
  assert.equal(faultedEbusy, true);
  assertFileOccurrences(r16.logPath, { ebusy_ok_1: 1, ebusy_fail_2: 0, ebusy_after_3: 0 });
  assert.equal(logSynced(r16.db, 'ebusy_ok_1'), 1);
  assert.equal(logSynced(r16.db, 'ebusy_fail_2'), 0);
  assert.equal(logSynced(r16.db, 'ebusy_after_3'), 0);

  logRoom(r16.db, 'r16-room-proj', 'ebusy_next_4', { actor: 'dsh' });
  const ebusyOrder = ['ebusy_ok_1', 'ebusy_fail_2', 'ebusy_after_3', 'ebusy_next_4'];
  assertOrderedTokens(readText(r16.logPath), ebusyOrder);
  for (const m of ebusyOrder) assert.equal(logSynced(r16.db, m), 1);

  // 3. R16-P2-3: Outer TX DSH completion COMMIT writes (completed) before (release), matching SQLite room_log.id order
  await dispatchBackgroundTask(r16.db, {
    taskId: 'r16_order_tx', member: 'dsh', role: 'tester', projectDir: r16.proj,
    prompt: 'Verify ROOM-LOG.md completed -> release ordering', reservePaths: ['order-tx.mjs'], injectGuardrails: false,
  }, { workspaceRoot: tmp.ws, reserveMailPaths: async () => ({ synced: true, granted: [{ id: 93 }], has_conflicts: false }), callBaton: async () => ({ run_id: 'run-r16-order' }) });
  r16.db.exec('BEGIN;');
  assert.equal((await pollBackgroundTask(r16.db, 'r16_order_tx', { waitSec: 0 }, { callBaton: async () => ({ state: 'completed', final_text: 'done' }) })).state, 'completed');
  r16.db.exec('COMMIT;');

  const compRow = r16.db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'completed' AND message LIKE '%r16_order_tx%'").get();
  const relRow = r16.db.prepare("SELECT id, file_synced FROM room_log WHERE room_id = 'room_r16-room-proj' AND kind = 'release' AND message LIKE '%order-tx.mjs%'").get();
  assert.ok(compRow && relRow && compRow.file_synced === 1 && relRow.file_synced === 1 && compRow.id < relRow.id);
  const orderedLines = readText(r16.logPath).split(/\r?\n/);
  const compLineIdx = orderedLines.findIndex((l) => l.includes('(completed)') && l.includes('r16_order_tx'));
  const relLineIdx = orderedLines.findIndex((l) => l.includes('(release)') && l.includes('order-tx.mjs'));
  assert.ok(compLineIdx >= 0 && relLineIdx >= 0 && compLineIdx < relLineIdx);

  // 2b. R16-P2-2b: Subprocess process.exit(0) inside committed room.logged event never loses entry across reopen
  const crRoom = await openRoom(s, 'r16-crash.db', 'r16-crash-room', 'r16-crash-room');
  s.closeDb(crRoom.db);

  const childRes = runNodeModule(`
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { hubBus } from ${JSON.stringify(EVENT_BUS_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(crRoom.dbPath)});
    hubBus.on('hub-event', (ev) => { if (ev.type === 'room.logged' && ev.payload?.message === 'crash_in_room_logged') { process.stdout.write('EXITED_ON_ROOM_LOGGED\\n'); process.exit(0); } });
    db.exec('BEGIN;');
    appendRoomLog(db, { roomId: 'r16-crash-room', actor: 'dsh', kind: 'note', message: 'crash_in_room_logged' });
    db.exec('COMMIT;');
  `);
  assert.equal(childRes.status, 0, `child failed: ${childRes.stderr}`);
  assert.equal(childRes.stdout.includes('EXITED_ON_ROOM_LOGGED'), true);

  assert.equal(readText(crRoom.logPath).includes('crash_in_room_logged'), false);
  const reopenedDb = s.openDb(crRoom.dbPath);
  const crashedRow = reopenedDb.prepare("SELECT id, file_synced FROM room_log WHERE message = 'crash_in_room_logged'").get();
  assert.ok(crashedRow && crashedRow.file_synced === 0);
  logRoom(reopenedDb, 'r16-crash-room', 'post_reopen_after_crash', { actor: 'dsh' });
  assertOrderedTokens(readText(crRoom.logPath), ['crash_in_room_logged', 'post_reopen_after_crash']);
  assert.equal(logSynced(reopenedDb, 'crash_in_room_logged'), 1);
  assert.equal(logSynced(reopenedDb, 'post_reopen_after_crash'), 1);

  // Legacy pre-file_synced DB upgrade backfills historical rows without duplicating on append
  const legacyDbPath = s.dbPath('r16-legacy.db');
  const legacyRoomDir = s.mkProj('r16-legacy-room');
  const legacyInitAt = new Date().toISOString();
  writeText(path.join(legacyRoomDir, 'ROOM-LOG.md'), `# Room Activity Log (Append-Only) — r16-legacy-room\n\n- \`${legacyInitAt}\` [collab-hub] (init) **Room Initialized**: legacy\n- \`${legacyInitAt}\` [collab-hub] (note) legacy_already_written\n`);
  seedLegacyRoomDb(s, legacyDbPath, { roomId: 'room_r16-legacy-room', name: 'r16-legacy-room', roomDir: legacyRoomDir, goal: 'legacy', createdAt: legacyInitAt, updatedAt: legacyInitAt, rows: [['collab-hub', 'note', 'legacy_already_written', legacyInitAt]] });

  const upgradedDb = s.openDb(legacyDbPath);
  assert.equal(logSynced(upgradedDb, 'legacy_already_written'), 2);
  logRoom(upgradedDb, 'r16-legacy-room', 'after_legacy_upgrade', { actor: 'dsh' });
  assert.equal(logSynced(upgradedDb, 'legacy_already_written'), 1);
  assertFileOccurrences(path.join(legacyRoomDir, 'ROOM-LOG.md'), ['legacy_already_written', 'after_legacy_upgrade']);
}));

test('v3.2 Codex Round 17/18 Adversarial Remediations (3 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r17-', async (s) => {
  const { tmp } = s;

  // 1. R17-P2-1: Cross-process CLAIMS.md read-render-rename-clear-dirty serialization
  const readyFlag = path.join(tmp.root, 'child-a-before-rename.flag');
  const race = await openRoom(s, 'r17-race.db', 'r17-race-room', 'r17-race-room');
  const initialClaimId = claimPath(race.db, 'r17-race-room', 'race-file.mjs', 'dsh').claim_id;
  s.closeDb(race.db);

  const childA = spawnNodeModule(`
    import fs from 'node:fs';
    const origRename = fs.renameSync;
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    let paused = false;
    fs.renameSync = function patchedRename(src, dst) {
      if (!paused && String(dst).endsWith('CLAIMS.md')) { paused = true; fs.writeFileSync(${JSON.stringify(readyFlag)}, '1', 'utf8'); sleep(250); }
      return origRename.call(this, src, dst);
    };
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { releaseRoomClaim } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(race.dbPath)});
    try { releaseRoomClaim(db, { claimId: ${JSON.stringify(initialClaimId)}, ownerAgent: 'dsh' }); } finally { db.close(); }
  `, { scope: s });
  assert.equal(await waitForFile(readyFlag), true, 'Child A should pause before renameSync');
  const childB = spawnNodeModule(`
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { claimRoomPath } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(race.dbPath)});
    try { claimRoomPath(db, { roomId: 'r17-race-room', pathGlob: 'race-file.mjs', ownerAgent: 'codex' }); } finally { db.close(); }
  `, { scope: s });
  const [resA, resB] = await Promise.all([childA.wait, childB.wait]);
  assert.equal(resA.code, 0, `childA failed: ${resA.stderr}`);
  assert.equal(resB.code, 0, `childB failed: ${resB.stderr}`);

  const verifyRaceDb = s.openDb(race.dbPath);
  const activeRaceClaims = verifyRaceDb.prepare("SELECT owner_agent FROM room_claims WHERE room_id = 'room_r17-race-room' AND path_glob = 'race-file.mjs' AND status = 'active'").all();
  assert.equal(activeRaceClaims.length, 1);
  assert.equal(activeRaceClaims[0].owner_agent, 'codex');
  assert.equal(getRoomRow(verifyRaceDb, 'room_r17-race-room')?.claims_file_dirty, 0);
  const claimsAfterRace = readText(race.claimsPath);
  assert.equal(claimsAfterRace.includes('`codex`') && claimsAfterRace.includes('| active |'), true);
  assert.equal(getRoomStatus(verifyRaceDb, 'r17-race-room').active_claims.length, 1);
  assert.equal(readText(race.claimsPath).includes('| active |'), true);

  // 4. R17-P3: Repeated createCollabRoom does not create duplicate init records
  await createRoom(verifyRaceDb, { name: 'r17-race-room', projectDir: race.proj, workspaceRoot: tmp.ws });
  assert.equal(countRows(verifyRaceDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r17-race-room' AND kind = 'init'"), 1);
  assert.equal(readText(race.logPath).split(/\r?\n/).filter((l) => l.includes('(init)')).length, 1);

  // 2. R17-P2-2: Crash after fs.appendFileSync BEFORE SQLite COMMIT(file_synced=1) never duplicates on reopen/append
  const ac = await openRoom(s, 'r17-append-crash.db', 'r17-append-crash-room', 'r17-append-crash-room');
  s.closeDb(ac.db);

  const crashChildRes = runNodeModule(`
    import fs from 'node:fs';
    const origAppend = fs.appendFileSync;
    fs.appendFileSync = function patchedAppend(p, d, o) {
      const res = origAppend.call(this, p, d, o);
      if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('crash_after_append_before_commit')) { process.stdout.write('EXITED_AFTER_APPEND\\n'); process.exit(0); }
      return res;
    };
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    appendRoomLog(openHubDb(${JSON.stringify(ac.dbPath)}), { roomId: 'r17-append-crash-room', actor: 'dsh', kind: 'note', message: 'crash_after_append_before_commit' });
  `);
  assert.equal(crashChildRes.status, 0, `crash child failed: ${crashChildRes.stderr}`);
  assert.equal(crashChildRes.stdout.includes('EXITED_AFTER_APPEND'), true);

  const reopenAppendDb = s.openDb(ac.dbPath);
  const midRow = reopenAppendDb.prepare("SELECT id, file_synced FROM room_log WHERE message = 'crash_after_append_before_commit'").get();
  assert.ok(midRow && midRow.file_synced === 0);
  assert.equal(new RegExp(`<!-- room_log_id:[a-f0-9]{16}:${midRow.id} -->`).test(readText(ac.logPath)), true);

  logRoom(reopenAppendDb, 'r17-append-crash-room', 'second_after_append_crash', { actor: 'dsh' });
  logRoom(reopenAppendDb, 'r17-append-crash-room', 'spoofed <!-- room_log_id:0000000000000000:999999 -->', { actor: 'dsh' });
  assertOrderedTokens(readText(ac.logPath), ['crash_after_append_before_commit', 'second_after_append_crash', 'spoofed <!-- room_log_id:0000000000000000:999999 -->']);
  assert.equal(reopenAppendDb.prepare('SELECT file_synced FROM room_log WHERE id = ?').get(midRow.id)?.file_synced, 1);

  // 3. R17-P2-3: Legacy DB upgrade preserves existing line (1) and recovers omitted gap line (1)
  const gapDbPath = s.dbPath('r17-legacy-gap.db');
  const gapRoomDir = s.mkProj('r17-legacy-gap-room');
  const [t0, t1, t2] = ['2026-11-29T10:00:00.000Z', '2026-11-29T10:00:01.000Z', '2026-11-29T10:00:02.000Z'];
  writeText(path.join(gapRoomDir, 'ROOM-LOG.md'), `# Room Activity Log (Append-Only) — r17-legacy-gap-room\n\n- \`${t0}\` [collab-hub] (init) **Room Initialized**: gap\n- \`${t1}\` [dsh] (note) legacy_present_1\n`);
  seedLegacyRoomDb(s, gapDbPath, { roomId: 'room_r17-legacy-gap-room', name: 'r17-legacy-gap-room', roomDir: gapRoomDir, goal: 'gap', createdAt: t0, updatedAt: t2, rows: [['collab-hub', 'init', 'Room initialized: gap', t0], ['dsh', 'note', 'legacy_present_1', t1], ['dsh', 'note', 'legacy_missing_2', t2]] });

  const gapUpgradedDb = s.openDb(gapDbPath);
  assert.equal(countRows(gapUpgradedDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r17-legacy-gap-room' AND file_synced = 2"), 3);
  logRoom(gapUpgradedDb, 'r17-legacy-gap-room', 'post_upgrade_3', { actor: 'dsh' });
  assertOrderedTokens(readText(path.join(gapRoomDir, 'ROOM-LOG.md')), ['(init)', 'legacy_present_1', 'legacy_missing_2', 'post_upgrade_3']);
  assert.equal(countUnsyncedLogs(gapUpgradedDb, 'room_r17-legacy-gap-room'), 0);
}));

test('v3.2 Codex Round 18/19 Adversarial Remediations (3 P2 + 2 P3 Fixes)', () => withTestScope('collabhub-r18-', async (s) => {
  const { tmp } = s;

  // 1. R18-P2-1: Pre-existing R17 DB that already had file_synced=1 still reconciles missing entries on R19 upgrade
  const r17DbPath = s.dbPath('r18-from-r17.db');
  const r17RoomDir = s.mkProj('r18-from-r17-room');
  const [rt0, rt1, rt2] = ['2026-11-29T11:00:00.000Z', '2026-11-29T11:00:01.000Z', '2026-11-29T11:00:02.000Z'];
  writeText(path.join(r17RoomDir, 'ROOM-LOG.md'), `# Room Activity Log (Append-Only) — r18-from-r17-room\n\n- \`${rt0}\` [collab-hub] (init) **Room Initialized**: r17\n- \`${rt1}\` [dsh] (note) r17_present_1\n`);
  seedLegacyRoomDb(s, r17DbPath, { roomId: 'room_r18-from-r17-room', name: 'r18-from-r17-room', roomDir: r17RoomDir, goal: 'r17', createdAt: rt0, updatedAt: rt2, withR17Cols: true, rows: [['collab-hub', 'init', 'Room initialized: r17', rt0], ['dsh', 'note', 'r17_present_1', rt1], ['dsh', 'note', 'r17_missing_2', rt2]] });

  const upgradedR17Db = s.openDb(r17DbPath);
  assert.equal(getRoomRow(upgradedR17Db, 'room_r18-from-r17-room')?.room_log_reconcile_needed, 1);
  logRoom(upgradedR17Db, 'r18-from-r17-room', 'r17_new_3', { actor: 'dsh' });
  assertOrderedTokens(readText(path.join(r17RoomDir, 'ROOM-LOG.md')), ['r17_present_1', 'r17_missing_2', 'r17_new_3']);
  assert.equal(getRoomRow(upgradedR17Db, 'room_r18-from-r17-room')?.room_log_reconcile_needed, 0);
  assert.equal(countUnsyncedLogs(upgradedR17Db, 'room_r18-from-r17-room'), 0);

  // 2. R18-P2-2: Middle gap between A and C rebuilds atomically preserving headers & human notes
  const midGapDbPath = s.dbPath('r18-mid-gap.db');
  const midGapDir = s.mkProj('r18-mid-gap-room');
  const [mt0, mt1, mt2, mt3] = ['2026-11-29T12:00:00.000Z', '2026-11-29T12:00:01.000Z', '2026-11-29T12:00:02.000Z', '2026-11-29T12:00:03.000Z'];
  writeText(path.join(midGapDir, 'ROOM-LOG.md'), ['# Room Activity Log (Append-Only) — r18-mid-gap-room', '', `- \`${mt0}\` [collab-hub] (init) **Room Initialized**: midgap`, `- \`${mt1}\` [dsh] (note) mid_gap_A`, '> Human mid note preserved', `- \`${mt3}\` [dsh] (note) mid_gap_C`, '> Human tail note preserved', ''].join('\n'));
  seedLegacyRoomDb(s, midGapDbPath, { roomId: 'room_r18-mid-gap-room', name: 'r18-mid-gap-room', roomDir: midGapDir, goal: 'midgap', createdAt: mt0, updatedAt: mt3, rows: [['collab-hub', 'init', 'Room initialized: midgap', mt0], ['dsh', 'note', 'mid_gap_A', mt1], ['dsh', 'note', 'mid_gap_B', mt2], ['dsh', 'note', 'mid_gap_C', mt3]] });

  const upgradedMidDb = s.openDb(midGapDbPath);
  logRoom(upgradedMidDb, 'r18-mid-gap-room', 'mid_gap_D', { actor: 'dsh' });
  assertOrderedTokens(readText(path.join(midGapDir, 'ROOM-LOG.md')), ['# Room Activity Log (Append-Only) — r18-mid-gap-room', 'mid_gap_A', '> Human mid note preserved', 'mid_gap_B', 'mid_gap_C', '> Human tail note preserved', 'mid_gap_D']);
  assert.equal(countUnsyncedLogs(upgradedMidDb, 'room_r18-mid-gap-room'), 0);

  // 3. R18-P2-3: Two independent DBs mounting the same room dir do not collide on numeric id=2
  const sharedDir = s.mkProj('r18-shared-room');
  const db1 = s.openDb(s.dbPath('r18-db1.db'));
  const db2 = s.openDb(s.dbPath('r18-db2.db'));
  assert.notEqual(getDbInstanceId(db1), getDbInstanceId(db2));
  await createRoom(db1, { name: 'r18-shared-room', projectDir: sharedDir, workspaceRoot: tmp.ws });
  const e1 = logRoom(db1, 'r18-shared-room', 'msg_from_db1');
  await createRoom(db2, { name: 'r18-shared-room', projectDir: sharedDir, workspaceRoot: tmp.ws });
  const e2 = logRoom(db2, 'r18-shared-room', 'msg_from_db2', { actor: 'dsh' });
  assert.equal(e1.id, 2);
  assert.equal(e2.id, 2);
  const sharedContent = readText(path.join(sharedDir, 'ROOM-LOG.md'));
  assertOccurrences(sharedContent, ['msg_from_db1', 'msg_from_db2']);
  assert.equal(sharedContent.includes(`<!-- room_log_id:${getDbInstanceId(db1)}:2 -->`), true);
  assert.equal(sharedContent.includes(`<!-- room_log_id:${getDbInstanceId(db2)}:2 -->`), true);
  assert.equal(db1.prepare('SELECT file_synced FROM room_log WHERE id = 2').get()?.file_synced, 1);
  assert.equal(db2.prepare('SELECT file_synced FROM room_log WHERE id = 2').get()?.file_synced, 1);

  // 4. R18-P3-1: Concurrent createCollabRoom across 2 processes produces exact 1 init row & 1 init line
  const concDbPath = s.dbPath('r18-conc-init.db');
  const concRoomDir = s.mkProj('r18-conc-init-room');
  const concReadyFlag = path.join(tmp.root, 'conc-init-ready.flag');
  s.closeDb(s.openDb(concDbPath));
  const concA = spawnNodeModule(`
    import fs from 'node:fs';
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { createCollabRoom } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(concDbPath)});
    const origWrite = fs.writeFileSync;
    let signaled = false;
    fs.writeFileSync = function patchedWrite(p, d, o) {
      const r = origWrite.call(this, p, d, o);
      if (!signaled && String(p).endsWith('CLAIMS.md')) { signaled = true; origWrite.call(this, ${JSON.stringify(concReadyFlag)}, '1', 'utf8'); sleep(200); }
      return r;
    };
    try { await createCollabRoom(db, { name: 'r18-conc-init', projectDir: ${JSON.stringify(concRoomDir)}, workspaceRoot: ${JSON.stringify(tmp.ws)}, confirmed: true, createGitRepo: false, writeAgentPointers: false, discoverDeps: ${NOOP_DISC_EXPR} }); }
    finally { fs.writeFileSync = origWrite; db.close(); }
  `, { scope: s });
  assert.equal(await waitForFile(concReadyFlag), true);
  const concB = spawnNodeModule(`
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { createCollabRoom } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(concDbPath)});
    try { await createCollabRoom(db, { name: 'r18-conc-init', projectDir: ${JSON.stringify(concRoomDir)}, workspaceRoot: ${JSON.stringify(tmp.ws)}, confirmed: true, createGitRepo: false, writeAgentPointers: false, discoverDeps: ${NOOP_DISC_EXPR} }); }
    finally { db.close(); }
  `, { scope: s });
  const [resCA, resCB] = await Promise.all([concA.wait, concB.wait]);
  assert.equal(resCA.code, 0, `concA failed: ${resCA.stderr}`);
  assert.equal(resCB.code, 0, `concB failed: ${resCB.stderr}`);
  const concCheckDb = s.openDb(concDbPath);
  assert.equal(countRows(concCheckDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r18-conc-init' AND kind = 'init'"), 1);
  assert.equal(readText(path.join(concRoomDir, 'ROOM-LOG.md')).split(/\r?\n/).filter((l) => l.includes('(init)')).length, 1);

  // 5. R18-P3-2: Steady-state appends use bounded tail reads (0 full readFileSync calls) on large ROOM-LOG.md
  const perf = await openRoom(s, 'r18-tail-perf.db', 'r18-tail-perf', 'r18-tail-perf-room');
  fs.appendFileSync(perf.logPath, `- \`2026-11-29T09:00:00.000Z\` [dsh] (note) ${'X'.repeat(180)}\n`.repeat(600), 'utf8');
  assert.ok(fs.statSync(perf.logPath).size > 120000);
  logRoom(perf.db, 'r18-tail-perf', 'warmup_after_pad', { actor: 'dsh' });

  const perfStats = measureFileReads(s, perf.logPath, () => {
    for (let k = 0; k < 64; k += 1) logRoom(perf.db, 'r18-tail-perf', `tail_perf_${k}`, { actor: 'dsh' });
  });
  assert.equal(perfStats.readFileCalls, 0, 'steady-state appendRoomLog must never full-read ROOM-LOG.md');
  assert.ok(perfStats.readBytes <= 64 * 4096, `expected bounded tail read <= 262144 bytes, got ${perfStats.readBytes}`);
  const finalPerf = readText(perf.logPath);
  for (let k = 0; k < 64; k += 1) assert.equal(finalPerf.includes(`tail_perf_${k}`), true);
  assert.equal(countUnsyncedLogs(perf.db, 'room_r18-tail-perf'), 0);
}));

test('v3.2 Codex Round 19/20 Adversarial Remediations (1 P1 + 3 P2 + 1 P3 Fixes)', () => withTestScope('collabhub-r19-', async (s) => {
  const { tmp } = s;

  // 1. R19-P1: Upgrade preserves user-recorded kind='init' rows via is_system_init partial unique index
  const userInitDbPath = s.dbPath('r19-user-init.db');
  const userInitRoomDir = s.mkProj('r19-user-init-room');
  const [ut0, ut1] = ['2026-11-29T13:00:00.000Z', '2026-11-29T13:00:01.000Z'];
  writeText(path.join(userInitRoomDir, 'ROOM-LOG.md'), `# Room Activity Log (Append-Only) — r19-user-init-room\n\n- \`${ut0}\` [collab-hub] (init) **Room Initialized**: p1\n- \`${ut1}\` [qa] (init) qa_env_init\n`);
  seedLegacyRoomDb(s, userInitDbPath, { roomId: 'room_r19-user-init-room', name: 'r19-user-init-room', roomDir: userInitRoomDir, goal: 'p1', createdAt: ut0, updatedAt: ut1, rows: [['collab-hub', 'init', 'Room initialized: p1', ut0], ['qa', 'init', 'qa_env_init', ut1]] });

  const upgradedUserInitDb = s.openDb(userInitDbPath);
  const initRows = upgradedUserInitDb.prepare("SELECT actor, kind, message, is_system_init FROM room_log WHERE room_id = 'room_r19-user-init-room' ORDER BY id ASC").all();
  assert.equal(initRows.length, 2);
  assert.equal(initRows[0].is_system_init, 1);
  assert.equal(initRows[1].actor, 'qa');
  assert.equal(initRows[1].message, 'qa_env_init');
  assert.equal(initRows[1].is_system_init, 0);

  logRoom(upgradedUserInitDb, 'r19-user-init-room', 'qa_second_init', { actor: 'qa', kind: 'init' });
  await createRoom(upgradedUserInitDb, { name: 'r19-user-init-room', projectDir: userInitRoomDir, workspaceRoot: tmp.ws });
  const finalUiRows = upgradedUserInitDb.prepare("SELECT message, is_system_init, file_synced FROM room_log WHERE room_id = 'room_r19-user-init-room' ORDER BY id ASC").all();
  assert.equal(finalUiRows.length, 3);
  assert.equal(finalUiRows.filter((r) => r.is_system_init === 1).length, 1);
  assert.equal(finalUiRows.every((r) => r.file_synced === 1), true);
  const uiContent = readText(path.join(userInitRoomDir, 'ROOM-LOG.md'));
  assert.equal(uiContent.includes('qa_env_init'), true);
  assert.equal(uiContent.includes('qa_second_init'), true);

  // 2. R19-P2-1: Cross-DB rebuild + concurrent append share room physical lock so no committed append is overwritten
  const crossDbA = s.dbPath('r19-cross-a.db');
  const crossDbB = s.dbPath('r19-cross-b.db');
  const crossDir = s.mkProj('r19-cross-room');
  const crossReadyFlag = path.join(tmp.root, 'r19-cross-a-before-rename.flag');
  const seedA = s.openDb(crossDbA);
  const seedB = s.openDb(crossDbB);
  await createRoom(seedA, { name: 'r19-cross-room', projectDir: crossDir, workspaceRoot: tmp.ws });
  logRoom(seedA, 'r19-cross-room', 'dbA_before_reconcile');
  await createRoom(seedB, { name: 'r19-cross-room', projectDir: crossDir, workspaceRoot: tmp.ws });
  seedA.prepare("UPDATE collab_rooms SET room_log_reconcile_needed = 1 WHERE room_id = 'room_r19-cross-room'").run();
  s.closeDb(seedA);
  s.closeDb(seedB);

  const crossA = spawnNodeModule(`
    import fs from 'node:fs';
    const origRename = fs.renameSync;
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    let paused = false;
    fs.renameSync = function patchedRename(src, dst) {
      if (!paused && String(dst).endsWith('ROOM-LOG.md')) { paused = true; fs.writeFileSync(${JSON.stringify(crossReadyFlag)}, '1', 'utf8'); sleep(250); }
      return origRename.call(this, src, dst);
    };
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(crossDbA)});
    try { appendRoomLog(db, { roomId: 'r19-cross-room', actor: 'codex', kind: 'note', message: 'dbA_during_reconcile' }); } finally { db.close(); }
  `, { scope: s });
  assert.equal(await waitForFile(crossReadyFlag), true);
  const crossB = spawnRoomAppender({ dbPath: crossDbB, roomId: 'r19-cross-room', actor: 'dsh', message: 'dbB_concurrent_append', scope: s });
  const [resCA, resCB] = await Promise.all([crossA.wait, crossB.wait]);
  assert.equal(resCA.code, 0, `crossA failed: ${resCA.stderr}`);
  assert.equal(resCB.code, 0, `crossB failed: ${resCB.stderr}`);

  assertFileOccurrences(path.join(crossDir, 'ROOM-LOG.md'), ['dbA_before_reconcile', 'dbA_during_reconcile', 'dbB_concurrent_append']);
  assert.equal(countUnsyncedLogs(s.openDb(crossDbA), 'room_r19-cross-room'), 0);
  assert.equal(logSynced(s.openDb(crossDbB), 'dbB_concurrent_append'), 1);

  // 3. R19-P2-2: Multi-byte CJK batch (24 x 588 Han chars ~45 KB) crash before COMMIT recovers exact 24 lines
  const cjk = await openRoom(s, 'r19-cjk.db', 'r19-cjk-room', 'r19-cjk-room');
  s.closeDb(cjk.db);

  const cjkRes = runNodeModule(`
    import fs from 'node:fs';
    const origAppend = fs.appendFileSync;
    let writes = 0;
    fs.appendFileSync = function patchedAppend(p, d, o) {
      const res = origAppend.call(this, p, d, o);
      if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('汉汉汉')) { writes += 1; if (writes === 24) { process.stdout.write('EXITED_AT_24TH_CJK\\n'); process.exit(0); } }
      return res;
    };
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { appendRoomLog } from ${JSON.stringify(ROOM_MODULE_HREF)};
    const db = openHubDb(${JSON.stringify(cjk.dbPath)});
    const prefixBody = '汉'.repeat(580);
    db.exec('BEGIN;');
    for (let i = 0; i < 24; i += 1) appendRoomLog(db, { roomId: 'r19-cjk-room', actor: 'dsh', kind: 'note', message: 'CJK_' + String(i).padStart(2, '0') + '_' + prefixBody });
    db.exec('COMMIT;');
  `);
  assert.equal(cjkRes.status, 0, `cjk child failed: ${cjkRes.stderr}`);
  assert.equal(cjkRes.stdout.includes('EXITED_AT_24TH_CJK'), true);

  const reopenCjkDb = s.openDb(cjk.dbPath);
  assert.equal(countRows(reopenCjkDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-cjk-room' AND message LIKE 'CJK_%' AND file_synced = 0"), 24);
  logRoom(reopenCjkDb, 'r19-cjk-room', 'after_cjk_crash', { actor: 'dsh' });
  const cjkContent = readText(cjk.logPath);
  const cjkMatchedLines = cjkContent.split(/\r?\n/).filter((l) => l.includes('CJK_') && l.includes('汉汉汉'));
  assert.equal(cjkMatchedLines.length, 24, `expected exact 24 CJK lines after recovery, got ${cjkMatchedLines.length}`);
  assertOccurrences(cjkContent, 'after_cjk_crash', 1);
  assert.equal(countUnsyncedLogs(reopenCjkDb, 'room_r19-cjk-room'), 0);

  // 4. R19-P2-3: Reconcile coalesces identifiable duplicate copies of the same persistent row while preserving human notes
  const dupDbPath = s.dbPath('r19-dup-merge.db');
  const dupDir = s.mkProj('r19-dup-room');
  const [dt0, dt1] = ['2026-11-29T14:00:00.000Z', '2026-11-29T14:00:01.000Z'];
  writeText(path.join(dupDir, 'ROOM-LOG.md'), ['# Room Activity Log (Append-Only) — r19-dup-room', '', `- \`${dt0}\` [collab-hub] (init) **Room Initialized**: dupmerge`, `- \`${dt1}\` [dsh] (note) legacy_dup_target <!-- room_log_id:2 -->`, `- \`${dt1}\` [dsh] (note) legacy_dup_target <!-- room_log_id:2 -->`, `- \`${dt1}\` [dsh] (note) legacy_dup_target`, '> Operator manual remark preserved', ''].join('\n'));
  seedLegacyRoomDb(s, dupDbPath, { roomId: 'room_r19-dup-room', name: 'r19-dup-room', roomDir: dupDir, goal: 'dupmerge', createdAt: dt0, updatedAt: dt1, rows: [['collab-hub', 'init', 'Room initialized: dupmerge', dt0], ['dsh', 'note', 'legacy_dup_target', dt1]] });

  const upgradedDupDb = s.openDb(dupDbPath);
  logRoom(upgradedDupDb, 'r19-dup-room', 'after_dup_merge', { actor: 'dsh' });
  assertFileOccurrences(path.join(dupDir, 'ROOM-LOG.md'), ['legacy_dup_target', '> Operator manual remark preserved', 'after_dup_merge']);
  assert.equal(getRoomRow(upgradedDupDb, 'room_r19-dup-room')?.room_log_reconcile_needed, 0);

  // 5. R19-P3: Retry after room_log insert failure in createCollabRoom yields exact 1 SQLite init row & 1 ROOM-LOG.md (init) line
  const retryInitDb = s.openDb(s.dbPath('r19-retry-init.db'));
  const retryInitDir = s.mkProj('r19-retry-init-room');
  await withTempTrigger(
    retryInitDb, 'block_room_init_once', "BEFORE INSERT ON room_log WHEN NEW.is_system_init = 1 BEGIN SELECT RAISE(ABORT, 'injected_init_fail'); END;",
    () => assert.rejects(() => createRoom(retryInitDb, { name: 'r19-retry-init', projectDir: retryInitDir, workspaceRoot: tmp.ws }), /injected_init_fail/),
  );
  assert.equal(countRows(retryInitDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-retry-init' AND is_system_init = 1"), 0);
  assert.equal(fs.existsSync(path.join(retryInitDir, 'ROOM-LOG.md')), false);

  await createRoom(retryInitDb, { name: 'r19-retry-init', projectDir: retryInitDir, workspaceRoot: tmp.ws });
  assert.equal(countRows(retryInitDb, "SELECT COUNT(*) AS n FROM room_log WHERE room_id = 'room_r19-retry-init' AND is_system_init = 1 AND file_synced = 1"), 1);
  assert.equal(readText(path.join(retryInitDir, 'ROOM-LOG.md')).split(/\r?\n/).filter((l) => l.includes('(init)')).length, 1);
}));

test('v3.2 Codex Round 20/21 Adversarial Remediations (1 P1 + 3 P2 Fixes)', () => withTestScope('collabhub-r20-', async (s) => {
  const { tmp } = s;

  // 1 & 2. R20-P1 & R20-P2-1: Blocked physical lock deadline/backoff & live holder PID >45s never evicted prematurely
  const lk = await openRoom(s, 'r20-lock-eperm.db', 'r20-lock-eperm', 'r20-lock-eperm-room');
  assert.equal(fs.existsSync(lk.lockDbPath), true, 'init sync must materialize .ROOM-LOG.md.lock.db');

  const blockerDb = s.openRawDb(lk.lockDbPath);
  blockerDb.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  let nowCalls = 0;
  let fakeNow = Date.now();
  const restoreNow = s.patch(Date, 'now', () => { nowCalls += 1; if (nowCalls > 2) fakeNow += 2800; return fakeNow; });
  logRoom(lk.db, 'r20-lock-eperm', 'blocked_by_eperm_lock', { actor: 'dsh' });
  restoreNow();
  s.closeRawDb(blockerDb);
  assert.ok(nowCalls >= 3 && nowCalls <= 15, `expected bounded deadline checks before 8s timeout, got ${nowCalls}`);
  assert.equal(lk.db.isTransaction, false);
  assert.equal(logSynced(lk.db, 'blocked_by_eperm_lock'), 0);

  logRoom(lk.db, 'r20-lock-eperm', 'recovered_after_eperm', { actor: 'dsh' });
  assert.equal(logSynced(lk.db, 'blocked_by_eperm_lock'), 1);
  assert.equal(logSynced(lk.db, 'recovered_after_eperm'), 1);

  const sleeper = await spawnLockHolder(lk.lockDbPath, { scope: s });
  const pastDate = new Date(Date.now() - 45000);
  fs.utimesSync(lk.lockDbPath, pastDate, pastDate);
  const waiting = spawnRoomAppender({ dbPath: lk.dbPath, roomId: 'r20-lock-eperm', actor: 'codex', message: 'waited_for_alive_45s', scope: s });
  await sleepMs(350);
  assert.equal(waiting.child.exitCode, null, 'alive lock >45s mtime must not be evicted');
  assert.equal(readText(lk.logPath).includes('waited_for_alive_45s'), false);

  await sleeper.killAndWait();
  const resWait = await waiting.wait;
  assert.equal(resWait.code, 0, `waitingChild failed: ${resWait.stderr}`);
  assertFileOccurrences(lk.logPath, 'waited_for_alive_45s', 1);
  assert.equal(fs.existsSync(path.join(lk.dir, '.ROOM-LOG.md.lock.reap')), false);

  // 3. R20-P2-2: DB that already recorded R19 migration still coalesces duplicate rows via v320_r20_room_log_reconcile
  const r19DoneDbPath = s.dbPath('r20-from-r19.db');
  const r19DoneDir = s.mkProj('r20-from-r19-room');
  const seedR19Db = s.openDb(r19DoneDbPath);
  const r19DbId = getDbInstanceId(seedR19Db);
  const [rt0, rt1] = ['2026-11-29T15:00:00.000Z', '2026-11-29T15:00:01.000Z'];
  seedR19Db.exec('BEGIN IMMEDIATE;');
  insertRawRoom(seedR19Db, { roomId: 'room_r20-from-r19-room', name: 'r20-from-r19-room', roomDir: r19DoneDir, goal: 'r20', agentsJson: '[]', now: rt0 });
  seedR19Db.prepare("INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES ('room_r20-from-r19-room', 'collab-hub', 'init', 'Room initialized: r20', ?, 1, 1)").run(rt0);
  seedR19Db.prepare("INSERT INTO room_log (room_id, actor, kind, message, created_at, file_synced, is_system_init) VALUES ('room_r20-from-r19-room', 'dsh', 'note', 'dup_r19_persisted', ?, 1, 0)").run(rt1);
  seedR19Db.prepare("DELETE FROM schema_migrations WHERE migration_id = 'v320_r20_room_log_reconcile'").run();
  seedR19Db.prepare("INSERT OR REPLACE INTO schema_migrations (migration_id, applied_at) VALUES ('v320_r19_room_log_reconcile', ?)").run(rt1);
  seedR19Db.exec('COMMIT;');
  writeText(path.join(r19DoneDir, 'ROOM-LOG.md'), ['# Room Activity Log (Append-Only) — r20-from-r19-room', '', `- \`${rt0}\` [collab-hub] (init) **Room Initialized**: r20`, `- \`${rt1}\` [dsh] (note) dup_r19_persisted <!-- room_log_id:2 -->`, `- \`${rt1}\` [dsh] (note) dup_r19_persisted <!-- room_log_id:${r19DbId}:2 -->`, '> Keep manual note across R20', ''].join('\n'));
  s.closeDb(seedR19Db);

  const r20Upgraded = s.openDb(r19DoneDbPath);
  assert.equal(Boolean(r20Upgraded.prepare("SELECT 1 FROM schema_migrations WHERE migration_id = 'v320_r20_room_log_reconcile'").get()), true);
  assert.equal(getRoomRow(r20Upgraded, 'room_r20-from-r19-room')?.room_log_reconcile_needed, 1);
  logRoom(r20Upgraded, 'r20-from-r19-room', 'post_r20_dedup', { actor: 'dsh' });
  assertFileOccurrences(path.join(r19DoneDir, 'ROOM-LOG.md'), ['dup_r19_persisted', '> Keep manual note across R20', 'post_r20_dedup']);
  assert.equal(getRoomRow(r20Upgraded, 'room_r20-from-r19-room')?.room_log_reconcile_needed, 0);

  // 4. R20-P2-3: First-sync crash (room_log_last_size === 0) + foreign DB growth >4KB does not duplicate DB A's row
  const firstDbAPath = s.dbPath('r20-first-a.db');
  const firstDbBPath = s.dbPath('r20-first-b.db');
  const firstRoomDir = s.mkProj('r20-first-room');
  s.closeDb(s.openDb(firstDbAPath));

  const firstChildRes = runNodeModule(`
    import fs from 'node:fs';
    const origAppend = fs.appendFileSync;
    fs.appendFileSync = function patchedAppend(p, d, o) {
      const r = origAppend.call(this, p, d, o);
      if (String(p).endsWith('ROOM-LOG.md') && String(d).includes('Room initialized:')) { process.stdout.write('EXITED_FIRST_INIT_APPEND\\n'); process.exit(0); }
      return r;
    };
    import { openHubDb } from ${JSON.stringify(DB_MODULE_HREF)};
    import { createCollabRoom } from ${JSON.stringify(ROOM_MODULE_HREF)};
    await createCollabRoom(openHubDb(${JSON.stringify(firstDbAPath)}), { name: 'r20-first-room', projectDir: ${JSON.stringify(firstRoomDir)}, workspaceRoot: ${JSON.stringify(tmp.ws)}, confirmed: true, createGitRepo: false, writeAgentPointers: false, discoverDeps: ${NOOP_DISC_EXPR} });
  `);
  assert.equal(firstChildRes.status, 0, `firstChild failed: ${firstChildRes.stderr}`);
  assert.equal(firstChildRes.stdout.includes('EXITED_FIRST_INIT_APPEND'), true);

  const foreignB = s.openDb(firstDbBPath);
  await createRoom(foreignB, { name: 'r20-first-room', projectDir: firstRoomDir, workspaceRoot: tmp.ws });
  seedRoomLogs(foreignB, 'r20-first-room', 45, { prefix: 'foreign_push', padLen: 160, padChar: 'Y' });
  assert.ok(fs.statSync(path.join(firstRoomDir, 'ROOM-LOG.md')).size > 8000);
  s.closeDb(foreignB);

  const reopenFirstA = s.openDb(firstDbAPath);
  const aInst = getDbInstanceId(reopenFirstA);
  assert.equal(getRoomRow(reopenFirstA, 'room_r20-first-room')?.room_log_last_size, 0);
  assert.equal(reopenFirstA.prepare("SELECT file_synced FROM room_log WHERE room_id = 'room_r20-first-room' AND is_system_init = 1").get()?.file_synced, 0);
  logRoom(reopenFirstA, 'r20-first-room', 'dbA_after_foreign_growth', { actor: 'dsh' });
  assertFileOccurrences(path.join(firstRoomDir, 'ROOM-LOG.md'), [`<!-- room_log_id:${aInst}:1 -->`, 'dbA_after_foreign_growth']);
  assert.ok(getRoomRow(reopenFirstA, 'room_r20-first-room')?.room_log_last_size > 8000);
  assert.equal(countUnsyncedLogs(reopenFirstA, 'room_r20-first-room'), 0);
}));
